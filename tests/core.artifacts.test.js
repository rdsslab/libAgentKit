import test from "node:test";
import assert from "node:assert/strict";

import { createArtifact, chunkArtifact, assembleArtifact, sanitizeFilename } from "../src/core/artifacts.js";
import { resolveLimits } from "../src/core/limits.js";

const limits = resolveLimits({ artifacts: { inlineMaxBytes: 64, chunkBytes: 16, maxBytes: 100 } });

test("sanitizeFilename: no traversal, no separators, no leading dots", () => {
  assert.equal(sanitizeFilename("../../etc/passwd"), "____etc_passwd");
  assert.equal(sanitizeFilename("/abs/path/file.txt"), "_abs_path_file.txt");
  assert.equal(sanitizeFilename("..hidden"), "_hidden"); // dots become underscores; no traversal
  assert.equal(sanitizeFilename(""), "artifact.bin");
  assert.equal(sanitizeFilename("a/b/c.png"), "a_b_c.png");
});

test("createArtifact: real size and sha256 from the bytes; inline under budget", () => {
  const bytes = Buffer.from("print('Hola')\n");
  const descriptor = createArtifact({ filename: "script.py", mimeType: "text/x-python", data: bytes }, { limits });
  assert.equal(descriptor.sizeBytes, bytes.byteLength);
  assert.equal(descriptor.transfer.mode, "inline");
  assert.equal(descriptor.checksum.algorithm, "sha256");
  const decoded = Buffer.from(descriptor.content, "base64");
  assert.deepEqual([...decoded], [...bytes]);
  assert.equal(descriptor.filename, "script.py");
});

test("createArtifact: oversize is rejected with ARTIFACT_TOO_LARGE", () => {
  assert.throws(
    () => createArtifact({ filename: "big.bin", mimeType: "application/octet-stream", data: Buffer.alloc(200) }, { limits }),
    /exceeds/,
  );
});

test("createArtifact: empty and MIME-less artifacts are invalid", () => {
  assert.throws(() => createArtifact({ filename: "x", mimeType: "text/plain", data: Buffer.alloc(0) }, { limits }), /empty/);
  assert.throws(() => createArtifact({ filename: "x", mimeType: "", data: Buffer.alloc(4) }, { limits }), /mimeType/);
});

test("chunked protocol: parts decode separately and reassemble byte-exact", () => {
  const bytes = Buffer.from("multibyte: ñándu ✓ — 🦙 fin — texto más largo para superar el inline de 64 bytes");
  const descriptor = createArtifact({ filename: "text.txt", mimeType: "text/plain", data: bytes }, { limits });
  assert.equal(descriptor.transfer.mode, "chunked");
  const events = chunkArtifact(descriptor, bytes);
  assert.equal(events[0].type, "artifact.start");
  assert.equal(events[events.length - 1].type, "artifact.end");
  const parts = events.filter((e) => e.type === "artifact.chunk");
  assert.ok(parts.length > 1);
  // Each part decodes independently — base64 strings are never concatenated.
  const manifest = events[events.length - 1];
  const assembled = assembleArtifact(parts, manifest);
  assert.deepEqual([...assembled.bytes], [...bytes]);
  assert.equal(assembled.report.checksumOk, true);
  assert.equal(assembled.report.duplicates, 0);
  assert.equal(assembled.report.missing.length, 0);
});

test("chunked protocol: duplicates ignored, missing parts and bad checksum detected", () => {
  const bytes = Buffer.alloc(80, 7);
  const descriptor = createArtifact({ filename: "bin.bin", mimeType: "application/octet-stream", data: bytes }, { limits });
  const events = chunkArtifact(descriptor, bytes);
  const parts = events.filter((e) => e.type === "artifact.chunk");
  const manifest = events[events.length - 1];

  const withDuplicate = [...parts, parts[0]];
  const assembled = assembleArtifact(withDuplicate, manifest);
  assert.equal(assembled.report.duplicates, 1);

  assert.throws(() => assembleArtifact(parts.slice(1), manifest), /missing parts/);

  const tampered = { ...manifest, checksum: { algorithm: "sha256", value: "0".repeat(64) } };
  const result = assembleArtifact(parts, tampered);
  assert.equal(result.report.checksumOk, false);

  const wrongTotal = { ...manifest, totalBytes: bytes.byteLength + 1 };
  assert.throws(() => assembleArtifact(parts, wrongTotal), /expected/);
});
