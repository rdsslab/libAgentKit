/**
 * Attachment normalization and capability gating (paso 2, §5/§7, D-07).
 * The core supports images only; documents/audio/video belong to optional
 * modules. Unknown capabilities are never treated as support: attachments are
 * omitted with an explicit warning instead of being sent to fail silently.
 */

import { AgentKitError } from "../contracts/errors.js";
import { sanitizeFilename } from "./artifacts.js";

const SUPPORTED_KINDS = new Set(["image"]);

export function normalizeAttachment(input, limits) {
  if (!input || typeof input !== "object") {
    throw new AgentKitError("INPUT_INVALID", "attachment must be an object");
  }
  const kind = input.kind ?? "image";
  if (!SUPPORTED_KINDS.has(kind)) {
    throw new AgentKitError(
      "INPUT_INVALID",
      `unsupported attachment kind "${kind}" in the core (documents/audio/video belong to optional modules)`,
    );
  }
  const mimeType = typeof input.mimeType === "string" && input.mimeType.length > 0 ? input.mimeType : null;
  if (!mimeType) throw new AgentKitError("INPUT_INVALID", "attachment requires an explicit mimeType");
  if (!mimeType.startsWith("image/")) {
    throw new AgentKitError("INPUT_INVALID", `image attachments require an image/* mimeType, got "${mimeType}"`);
  }
  let bytes;
  if (typeof input.data === "string") {
    bytes = Buffer.from(input.data, "base64");
  } else if (input.data instanceof Uint8Array || input.data instanceof ArrayBuffer) {
    bytes = Buffer.from(input.data instanceof ArrayBuffer ? new Uint8Array(input.data) : input.data);
  } else {
    throw new AgentKitError("INPUT_INVALID", "attachment data must be bytes (Uint8Array/ArrayBuffer) or base64");
  }
  if (bytes.byteLength === 0) throw new AgentKitError("INPUT_INVALID", "attachment is empty");
  if (bytes.byteLength > limits.maxAttachmentBytes) {
    throw new AgentKitError(
      "INPUT_TOO_LARGE",
      `attachment exceeds ${limits.maxAttachmentBytes} bytes (${bytes.byteLength})`,
    );
  }
  return {
    kind,
    mimeType,
    name: sanitizeFilename(input.name ?? "attachment", "attachment"),
    bytes,
    sizeBytes: bytes.byteLength,
  };
}

/**
 * Split normalized attachments into accepted and omitted-with-warning groups
 * based on the effective capabilities (D-07).
 */
export function gateAttachments(normalized, capabilities) {
  const vision = capabilities?.vision?.value ?? "unknown";
  const accepted = [];
  const warnings = [];
  for (const attachment of normalized) {
    if (vision === "supported") {
      accepted.push(attachment);
    } else {
      warnings.push({
        code: "CAPABILITY_UNSUPPORTED",
        message:
          vision === "unsupported"
            ? `attachment "${attachment.name}" omitted: the model does not support vision`
            : `attachment "${attachment.name}" omitted: model vision capability is unknown (not treated as support)`,
        details: { name: attachment.name, mimeType: attachment.mimeType, sizeBytes: attachment.sizeBytes },
      });
    }
  }
  return { accepted, warnings };
}

/** Provider-facing representation (base64 payload per image). */
export function attachmentsToInternal(accepted) {
  return accepted.map((attachment) => ({
    mimeType: attachment.mimeType,
    name: attachment.name,
    // 1.23.1 (opt): si los bytes ya son un Buffer (el camino normal — vienen
    // de normalizeAttachment) se serializan sin copia intermedia; hasta 40 MB
    // por adjunto no merecen un Buffer.from de más por turno.
    dataBase64: (Buffer.isBuffer(attachment.bytes) ? attachment.bytes : Buffer.from(attachment.bytes)).toString("base64"),
  }));
}
