/**
 * `create_file` tool (production-optional, outside the core). Produces a
 * real artifact through the core contract (src/core/artifacts.js): versioned
 * descriptor, sanitized filename, explicit MIME, real size and sha256 from
 * the bytes. The library reports CREATION — delivery is always confirmed by
 * the consumer (v2 §6). Small artifacts travel inline; large ones use the
 * chunked protocol the session emits.
 */

import { defineTool } from "../../src/core/tools.js";

export const CREATE_FILE_TOOL_NAME = "create_file";

const MIME_BY_KIND = {
  text: "text/plain",
  markdown: "text/markdown",
  json: "application/json",
  csv: "text/csv",
  html: "text/html",
  python: "text/x-python",
  javascript: "text/javascript",
  binary: "application/octet-stream",
};

/**
 * @param {object} [options]
 * @param {object} [options.limits] session limits (defaults are applied by the
 *   loop when the tool runs inside a turn; standalone callers must pass them).
 */
export function createCreateFileTool({ name = CREATE_FILE_TOOL_NAME } = {}) {
  return defineTool({
    name,
    description:
      "Create a file artifact with exact bytes (text or base64 binary). The file is NOT delivered " +
      "to the user here: the consumer application receives it through the artifact protocol.",
    parameters: {
      type: "object",
      properties: {
        filename: { type: "string", minLength: 1, maxLength: 200, description: "Desired file name (it will be sanitized)." },
        kind: {
          type: "string",
          enum: Object.keys(MIME_BY_KIND),
          description: "Content kind; determines the explicit MIME type.",
        },
        content_text: { type: "string", maxLength: 512 * 1024, description: "Text content (UTF-8)." },
        content_base64: { type: "string", maxLength: 1024 * 1024, description: "Binary content as base64 (for kind=binary)." },
      },
      required: ["filename", "kind"],
      additionalProperties: false,
    },
    output: "artifact",
    idempotent: true,
    annotations: { readOnly: false, destructive: false, openWorld: false },
    resource: (args) => String(args?.filename ?? ""),
    handler: async (args) => {
      const kind = String(args.kind);
      const mimeType = MIME_BY_KIND[kind] ?? "application/octet-stream";
      let bytes;
      if (typeof args.content_base64 === "string" && args.content_base64.length > 0) {
        bytes = Buffer.from(args.content_base64, "base64");
      } else if (typeof args.content_text === "string") {
        bytes = Buffer.from(args.content_text, "utf8");
      } else {
        throw new Error("provide content_text or content_base64");
      }
      if (bytes.byteLength === 0) throw new Error("content is empty");
      if (args.kind === "json") {
        try {
          JSON.parse(bytes.toString("utf8"));
        } catch {
          throw new Error("invalid JSON: the content does not parse; fix it and retry");
        }
      }
      return {
        filename: String(args.filename),
        mimeType,
        bytes,
      };
    },
  });
}
