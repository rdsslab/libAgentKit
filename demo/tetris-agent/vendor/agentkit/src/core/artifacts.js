/**
 * Artifacts (paso 2, §4/§10; v2 §6): a versioned descriptor with sanitized
 * filename, explicit MIME, real size and sha256 computed from the actual
 * bytes. Small artifacts travel inline (base64); large ones use the chunked
 * event protocol. Creating an artifact is NOT delivering it — that is always
 * the host's confirmation.
 */

import { createHash, randomUUID } from "node:crypto";
import { AgentKitError } from "../contracts/errors.js";
import { isValidId } from "./ids.js";

export function sanitizeFilename(name, fallback = "artifact.bin") {
  let value = String(name ?? "")
    .replace(/[\\/]+/g, "_") // no path separators
    .replace(/\.{2,}/g, "_") // no traversal chains
    .replace(/^\.+/, "") // no leading dots (H13 lesson)
    // eslint-disable-next-line no-control-regex
    .replace(/[\x00-\x1f\x7f]/g, "")
    .trim();
  if (value.length === 0) value = fallback;
  if (value.length > 128) value = value.slice(value.length - 128);
  return value;
}

function toBytes(data) {
  if (data instanceof Uint8Array) return data;
  if (data instanceof ArrayBuffer) return new Uint8Array(data);
  if (typeof data === "string") return new Uint8Array(Buffer.from(data, "base64"));
  throw new AgentKitError("ARTIFACT_INVALID", "artifact bytes must be Uint8Array, ArrayBuffer or base64 string");
}

/**
 * Build a versioned artifact descriptor. `inline` when it fits the inline
 * budget, otherwise a chunked plan (content stays out of the envelope).
 */
export function createArtifact({ filename, mimeType, data }, { limits, artifactId = null } = {}) {
  if (!limits) throw new TypeError("createArtifact requires limits");
  const bytes = toBytes(data);
  const sizeBytes = bytes.byteLength;
  if (sizeBytes === 0) throw new AgentKitError("ARTIFACT_INVALID", "artifact is empty (0 bytes)");
  if (sizeBytes > limits.artifacts.maxBytes) {
    throw new AgentKitError(
      "ARTIFACT_TOO_LARGE",
      `artifact exceeds ${limits.artifacts.maxBytes} bytes (${sizeBytes})`,
    );
  }
  if (typeof mimeType !== "string" || mimeType.length === 0) {
    throw new AgentKitError("ARTIFACT_INVALID", "artifact requires an explicit mimeType");
  }
  const id = artifactId ?? `artifact-${randomUUID()}`;
  if (!isValidId(id)) throw new AgentKitError("ARTIFACT_INVALID", `invalid artifactId: ${id}`);
  const checksumValue = createHash("sha256").update(bytes).digest("hex");
  const descriptor = {
    id,
    filename: sanitizeFilename(filename),
    mimeType,
    sizeBytes,
    encoding: "base64",
    checksum: { algorithm: "sha256", value: checksumValue },
    transfer: { mode: sizeBytes <= limits.artifacts.inlineMaxBytes ? "inline" : "chunked" },
  };
  if (descriptor.transfer.mode === "inline") {
    descriptor.content = Buffer.from(bytes).toString("base64");
  } else {
    descriptor.transfer.chunkSize = limits.artifacts.chunkBytes;
  }
  return descriptor;
}

/** Chunk events for the large-artifact protocol (paso 2, §10). */
export function chunkArtifact(descriptor, data) {
  const bytes = toBytes(data);
  const chunkSize = descriptor.transfer.chunkSize ?? 512 * 1024;
  const totalParts = Math.ceil(bytes.byteLength / chunkSize);
  const events = [];
  events.push({
    type: "artifact.start",
    artifactId: descriptor.id,
    filename: descriptor.filename,
    mimeType: descriptor.mimeType,
    totalBytes: bytes.byteLength,
    chunkSize,
  });
  for (let index = 0; index < totalParts; index += 1) {
    const slice = bytes.subarray(index * chunkSize, Math.min((index + 1) * chunkSize, bytes.byteLength));
    events.push({
      type: "artifact.chunk",
      artifactId: descriptor.id,
      index,
      totalParts,
      bytesLength: slice.byteLength,
      encoding: "base64",
      content: Buffer.from(slice).toString("base64"),
    });
  }
  events.push({
    type: "artifact.end",
    artifactId: descriptor.id,
    totalBytes: bytes.byteLength,
    totalParts,
    checksum: { ...descriptor.checksum },
  });
  return events;
}

/**
 * Consumer-side reconstruction (used by hosts and the evaluation runner).
 * Detects duplicates, missing parts, out-of-order arrival and checksum
 * mismatch. Never executes or writes anything — it only verifies and returns
 * bytes plus a diagnostic report.
 */
export function assembleArtifact(parts, manifest, { maxBytes = 512 * 1024 * 1024 } = {}) {
  const report = { duplicates: 0, missing: [], outOfOrder: [], checksumOk: null };
  if (!Array.isArray(parts) || parts.length === 0) {
    throw new AgentKitError("ARTIFACT_INVALID", "no parts to assemble");
  }
  const expectedTotal = manifest?.totalParts ?? null;
  const seen = new Map();
  const ordered = [];
  let lastIndex = -1;
  for (const part of parts) {
    if (!part || typeof part.index !== "number" || !Number.isInteger(part.index) || part.index < 0) {
      throw new AgentKitError("ARTIFACT_INVALID", "part without a valid zero-based index");
    }
    if (seen.has(part.index)) {
      report.duplicates += 1;
      continue;
    }
    if (part.index !== lastIndex + 1) {
      report.outOfOrder.push(part.index);
    }
    seen.set(part.index, part);
    ordered.push(part);
    lastIndex = part.index;
  }
  if (expectedTotal !== null) {
    for (let index = 0; index < expectedTotal; index += 1) {
      if (!seen.has(index)) report.missing.push(index);
    }
  }
  if (report.missing.length > 0) {
    throw new AgentKitError("ARTIFACT_INCOMPLETE", `missing parts: ${report.missing.join(", ")}`);
  }
  const buffers = ordered
    .slice()
    .sort((a, b) => a.index - b.index)
    .map((part) => Buffer.from(part.content ?? "", "base64"));
  const bytes = Buffer.concat(buffers);
  if (bytes.byteLength > maxBytes) {
    throw new AgentKitError("ARTIFACT_TOO_LARGE", `assembled artifact exceeds ${maxBytes} bytes`);
  }
  const digest = createHash("sha256").update(bytes).digest("hex");
  report.checksumOk = manifest?.checksum ? digest === manifest.checksum.value : null;
  if (manifest?.totalBytes != null && bytes.byteLength !== manifest.totalBytes) {
    throw new AgentKitError(
      "ARTIFACT_INCOMPLETE",
      `expected ${manifest.totalBytes} bytes, got ${bytes.byteLength}`,
    );
  }
  return { bytes, checksum: digest, report };
}
