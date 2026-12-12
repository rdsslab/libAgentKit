/**
 * MCP bridge (production-optional, outside the core): maps the tools of one
 * MCP server onto libAgentKit's `defineTool` contract so that a remote MCP
 * server (DeepWiki, Microsoft Learn, OpenFusionAPI…) or a local stdio server
 * is indistinguishable from any native tool for the loop, the registry and
 * the permission system.
 *
 * Mapping (MCP → core):
 *   name            → `{prefix}__{name}` sanitized to TOOL_NAME_RE; prefix
 *                     defaults to the logical server name and ALWAYS applies,
 *                     so a server can never shadow a native or built-in tool
 *                     (ask_user included).
 *   description     → truncated to 2000 chars (defineTool's limit).
 *   inputSchema     → parameters as-is (MCP guarantees a JSON Schema object of
 *                     type "object"; ajv validates model arguments against it).
 *   annotations     → readOnly/destructive/openWorld per the MCP spec defaults
 *                     (destructiveHint defaults to true when readOnlyHint is
 *                     false, so the loop stays conservative without hints);
 *                     idempotentHint → idempotent.
 *   tools/call      → output "text": text content parts joined for the model;
 *                     `isError: true` becomes a structured `{ error }` payload
 *                     (the model reads the reason and may retry) instead of a
 *                     turn-level failure.
 *   resource        → `mcp:{server}:{tool}` for permission rules like
 *                     { tool: "*", resource: "mcp:deepwiki:*", effect: "allow" }.
 *
 * The URL/command and auth headers are HOST-configured (never model-chosen):
 * same trust level as the provider baseUrl. Remote server tools are UNTRUSTED
 * INPUT at the naming level (sanitized) and content level (results are bounded
 * by the loop's result limits, like any other tool output).
 */

import { defineTool, TOOL_NAME_RE } from "../../src/core/tools.js";
import { connectMcp, MCP_DEFAULT_TIMEOUT_MS } from "./client.js";

export { MCP_DEFAULT_TIMEOUT_MS };
export { connectMcp } from "./client.js";

const MAX_DESCRIPTION_CHARS = 2000; // defineTool's limit
const DEFAULT_MAX_TOOLS = 32; // protects the context window from huge servers
const RESERVED_TOOL_NAMES = new Set(["ask_user"]);

/** Server/prefix names become part of tool names: same charset, shorter. */
function sanitizePrefix(raw, fallback) {
  const cleaned = String(raw ?? "")
    .toLowerCase()
    .replace(/[^a-z0-9_]+/g, "_")
    .replace(/^_+|_+$/g, "")
    .slice(0, 20);
  return cleaned.length > 0 ? cleaned : fallback;
}

/** MCP tool names are untrusted input: keep [a-z0-9_], collapse the rest. */
function sanitizeToolName(raw) {
  return String(raw ?? "")
    .toLowerCase()
    .replace(/[^a-z0-9_]+/g, "_")
    .replace(/^_+/, "")
    .slice(0, 120);
}

/**
 * MCP annotations are HINTS (spec: "clients should never make tool use
 * decisions based on ToolAnnotations"). We map them conservatively to the
 * loop's execution policy: unspecified destructiveHint means destructive
 * (no parallelization) unless readOnlyHint says otherwise.
 */
function mapAnnotations(tool) {
  const hints = tool.annotations ?? {};
  const readOnly = hints.readOnlyHint === true;
  return {
    readOnly,
    destructive: readOnly ? false : hints.destructiveHint !== false,
    openWorld: hints.openWorldHint === true,
  };
}

/** Join the textual parts of a CallToolResult for the model. */
function textOfResult(result) {
  const parts = Array.isArray(result?.content) ? result.content : [];
  const texts = [];
  for (const part of parts) {
    if (part?.type === "text" && typeof part.text === "string") {
      texts.push(part.text);
    } else if (part?.type !== "text") {
      // Non-text blocks (images, audio, resource links) are out of scope in
      // v1: announce them honestly instead of dropping them silently.
      texts.push(`[unrepresentable MCP content block: type=${part?.type ?? "unknown"}]`);
    }
  }
  return texts.join("\n");
}

/**
 * Discover one MCP server and map its tools.
 *
 * @param {object} options — same as `connectMcp` (url|command, headers, args,
 *   env, cwd, timeoutMs) plus:
 * @param {string} [options.server] logical server name → name prefix and
 *   permission resource (default "mcp").
 * @param {number} [options.maxTools] registration ceiling (default 32): extra
 *   tools are skipped and reported in warnings.
 * @param {boolean} [options.instructionsInDescription] append the server's
 *   `instructions` field to… nothing by default; reserved for future use.
 * @returns {Promise<{tools: object[], warnings: string[], serverInfo: object|null,
 *   close: () => Promise<void>}>}
 *   The host spreads `tools` into `createAgent({ tools: [...] })` and calls
 *   `close()` on shutdown (stdio transports own a child process).
 */
export async function createMcpTools(options = {}) {
  if (!options || typeof options !== "object") throw new TypeError("options must be an object");
  const maxTools = options.maxTools ?? DEFAULT_MAX_TOOLS;
  if (!Number.isInteger(maxTools) || maxTools <= 0) throw new TypeError("maxTools must be a positive integer");
  const timeoutMs = options.timeoutMs ?? MCP_DEFAULT_TIMEOUT_MS;

  const connection = await connectMcp(options);
  const warnings = [];
  try {
    const { tools: discovered } = await connection.listTools();
    const prefix = sanitizePrefix(options.server ?? connection.server, "mcp");
    const resourceBase = `mcp:${prefix}`;

    const mapped = [];
    const seen = new Map();
    for (const tool of discovered) {
      if (mapped.length >= maxTools) {
        warnings.push(`server "${prefix}": ${discovered.length - maxTools} tool(s) skipped by maxTools=${maxTools}`);
        break;
      }
      const rawName = sanitizeToolName(tool?.name);
      if (rawName.length === 0) {
        warnings.push(`server "${prefix}": tool without a usable name skipped`);
        continue;
      }
      const schema = tool?.inputSchema;
      if (!schema || schema.type !== "object" || typeof schema !== "object" || Array.isArray(schema)) {
        warnings.push(`server "${prefix}": tool "${rawName}" skipped (inputSchema is not a JSON Schema object of type "object")`);
        continue;
      }

      // `{prefix}__{name}` always carries the server, so an MCP server can
      // never collide with a native tool nor shadow ask_user.
      let name = `${prefix}__${rawName}`.slice(0, 64);
      if (RESERVED_TOOL_NAMES.has(name)) name = `${name}_mcp`;
      if (seen.has(name)) {
        const count = seen.get(name) + 1;
        seen.set(name, count);
        name = `${name.slice(0, 60)}_${count}`;
        warnings.push(`server "${prefix}": duplicate tool name "${rawName}" renamed to "${name}"`);
      } else {
        seen.set(name, 1);
      }
      if (!TOOL_NAME_RE.test(name)) {
        // Prefix sanitation plus a non-empty raw name always match; the guard
        // stays for future changes to either sanitizer.
        warnings.push(`server "${prefix}": tool "${rawName}" produced invalid name "${name}" and was skipped`);
        continue;
      }

      const description = (typeof tool.description === "string" && tool.description.trim().length > 0)
        ? tool.description.trim().slice(0, MAX_DESCRIPTION_CHARS)
        : `Tool "${rawName}" of the MCP server "${prefix}" (the server did not provide a description).`;
      const { readOnly, destructive, openWorld } = mapAnnotations(tool);

      mapped.push(defineTool({
        name,
        description,
        parameters: schema,
        output: "text",
        idempotent: tool.annotations?.idempotentHint === true,
        annotations: { readOnly, destructive, openWorld },
        timeoutMs,
        resource: () => `${resourceBase}:${rawName}`,
        handler: async (args, ctx) => {
          // The loop composes its own ceilings (turn timeout + this tool's
          // timeoutMs); the connection's signal carries cancellation through.
          const result = await connection.callTool(rawName, args, { signal: ctx?.signal });
          const text = textOfResult(result);
          if (result?.isError === true) {
            // Tool-level failure: a structured payload the model can read and
            // correct — NOT an exception (which would burn the turn).
            return { error: text.length > 0 ? text : "the MCP server reported an error without details" };
          }
          return text;
        },
      }));
    }

    return Object.freeze({
      tools: Object.freeze(mapped),
      warnings: Object.freeze(warnings),
      serverInfo: connection.serverInfo,
      close: connection.close,
    });
  } catch (error) {
    await connection.close().catch(() => {});
    throw error;
  }
}
