import test from "node:test";
import assert from "node:assert/strict";

import { createCreateFileTool } from "../tools/create-file/index.js";
import { createArtifact } from "../src/core/artifacts.js";
import { executeTool } from "../src/core/tools.js";
import { resolveLimits } from "../src/core/limits.js";

const limits = resolveLimits({});
const tool = createCreateFileTool();

test("create_file: produces an artifact request with explicit MIME from kind", async () => {
  const execution = await executeTool(tool, {
    filename: "notas.md",
    kind: "markdown",
    content_text: "# Notas\n\nContenido.",
  }, {}, limits);
  assert.equal(execution.ok, true);
  assert.equal(execution.format, "artifact");
  assert.equal(execution.value.mimeType, "text/markdown");
  assert.equal(execution.value.bytes.byteLength, Buffer.byteLength("# Notas\n\nContenido."));
});

test("create_file: JSON content is validated before creating the artifact", async () => {
  const good = await executeTool(tool, { filename: "data.json", kind: "json", content_text: '{"ok":true}' }, {}, limits);
  assert.equal(good.ok, true);
  const bad = await executeTool(tool, { filename: "data.json", kind: "json", content_text: "{no json" }, {}, limits);
  assert.equal(bad.ok, false);
  assert.match(bad.error.message, /invalid JSON/);
});

test("create_file: binary via base64; empty content rejected", async () => {
  const binary = await executeTool(tool, { filename: "img.png", kind: "binary", content_base64: "aGk=" }, {}, limits);
  assert.equal(binary.value.bytes.byteLength, 2);
  const empty = await executeTool(tool, { filename: "x.txt", kind: "text", content_text: "" }, {}, limits);
  assert.equal(empty.ok, false);
});

test("create_file: the artifact the loop would build has real size and sha256", async () => {
  const execution = await executeTool(tool, { filename: "../evil.py", kind: "python", content_text: "print('x')" }, {}, limits);
  const descriptor = createArtifact(
    { filename: execution.value.filename, mimeType: execution.value.mimeType, data: execution.value.bytes },
    { limits },
  );
  assert.equal(descriptor.filename, "__evil.py"); // sanitized: no traversal
  assert.equal(descriptor.mimeType, "text/x-python");
  assert.equal(descriptor.checksum.algorithm, "sha256");
  assert.match(descriptor.checksum.value, /^[0-9a-f]{64}$/);
});
