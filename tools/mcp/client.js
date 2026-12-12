/**
 * MCP client (production-optional, outside the core).
 *
 * Thin wrapper over the official `@modelcontextprotocol/sdk` client that
 * exposes just what the bridge needs: connect (Streamable HTTP for remote
 * servers — DeepWiki, Microsoft Learn, OpenFusionAPI — or stdio for local
 * executable servers), listTools, callTool and a clean close().
 *
 * Security model (docs/SECURITY.md): the server URL/command is HOST-configured
 * with the same trust level as the provider `baseUrl` — the model never
 * chooses it, so no SSRF guard runs here. Auth `headers` are host secrets:
 * they are never logged and never included in error messages (errors are
 * bounded and redacted by `redactOptions`).
 *
 * This module never imports the bridge (index.js) nor the core: tools only
 * import the core (architecture test §11.7); here even that is unnecessary.
 */

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

export const MCP_DEFAULT_TIMEOUT_MS = 30_000;
const CLIENT_NAME = "libagentkit";
const CLIENT_VERSION = "1.0.0";

/** Keys of the user-facing options that must never appear in an error message. */
const SECRET_KEYS = new Set(["headers", "env"]);

/** Bounded error message that never leaks option secrets (headers/env values). */
function boundedError(message, options = null) {
  let text = String(message ?? "MCP client error");
  if (options && typeof options === "object") {
    for (const key of SECRET_KEYS) {
      const value = options[key];
      if (value === undefined || value === null) continue;
      text = text.split(typeof value === "string" ? value : JSON.stringify(value)).join(`[${key} redacted]`);
    }
  }
  return text.slice(0, 300);
}

/**
 * Build and connect one MCP client session.
 *
 * @param {object} options
 * @param {string} [options.server] logical server name (used by the bridge for
 *   tool naming/permissions; the client only carries it through).
 * @param {string} [options.url] Streamable HTTP endpoint, e.g.
 *   "https://mcp.deepwiki.com/mcp" or "http://127.0.0.1:3000/api/app/mcp/server/prd".
 *   Required unless `command` is given.
 * @param {object} [options.headers] extra HTTP headers for `url` transports
 *   (auth tokens, `X-Org-Id`, …). Host secrets — never logged.
 * @param {string} [options.command] executable of a local stdio MCP server
 *   (e.g. "node" or "npx"). Required unless `url` is given.
 * @param {string[]} [options.args] argv for `command`.
 * @param {object} [options.env] extra env vars for `command` (merged over the
 *   SDK's sanitized default: only PATH/HOME/… style vars are inherited).
 * @param {string} [options.cwd] working directory for `command`.
 * @param {number} [options.timeoutMs] ceiling for the initial handshake AND
 *   the default ceiling for later calls (default 30_000). The bridge passes
 *   the loop's own ceilings on top of this.
 * @returns {Promise<{server: string|null, serverInfo: object|null, instructions: string|null,
 *   listTools: (options?: {signal?: AbortSignal}) => Promise<{tools: object[], nextCursor: string|null}>,
 *   callTool: (name: string, args: object|null, options?: {signal?: AbortSignal}) => Promise<object>,
 *   close: () => Promise<void>}>}
 */
export async function connectMcp(options = {}) {
  if (!options || typeof options !== "object") throw new TypeError("options must be an object");
  const { url, command } = options;
  if ((url ? 1 : 0) + (command ? 1 : 0) !== 1) {
    throw new TypeError("pass exactly one transport: url (Streamable HTTP) or command (stdio)");
  }
  if (url !== undefined && (typeof url !== "string" || !/^https?:\/\//.test(url))) {
    throw new TypeError("url must be an http(s) URL");
  }
  if (command !== undefined && (typeof command !== "string" || command.length === 0)) {
    throw new TypeError("command must be a non-empty string");
  }
  const timeoutMs = options.timeoutMs ?? MCP_DEFAULT_TIMEOUT_MS;
  if (!Number.isInteger(timeoutMs) || timeoutMs <= 0) {
    throw new TypeError("timeoutMs must be a positive integer");
  }
  if (options.headers !== undefined && (options.headers === null || typeof options.headers !== "object" || Array.isArray(options.headers))) {
    throw new TypeError("headers must be an object of string → string");
  }

  let transport;
  if (url) {
    transport = new StreamableHTTPClientTransport(new URL(url), {
      requestInit: { headers: { ...options.headers } },
    });
  } else {
    transport = new StdioClientTransport({
      command,
      args: Array.isArray(options.args) ? [...options.args] : undefined,
      env: options.env ? { ...options.env } : undefined,
      cwd: options.cwd,
    });
  }

  const client = new Client({ name: CLIENT_NAME, version: CLIENT_VERSION });
  // The handshake inherits the ceiling: a server that never answers cannot
  // hang the host's startup (the SDK's own default request timeout is 60 s).
  let connectTimer = null;
  try {
    const connectPromise = client.connect(transport);
    connectPromise.catch(() => {}); // no unhandled rejection when the race loses
    const guard = new Promise((_, reject) => {
      connectTimer = setTimeout(() => reject(new Error(`MCP handshake timed out after ${timeoutMs} ms`)), timeoutMs);
    });
    await Promise.race([connectPromise, guard]);
  } catch (error) {
    clearTimeout(connectTimer);
    try { await transport.close(); } catch { /* already gone */ }
    throw new Error(boundedError(`MCP connect failed: ${error?.message ?? error}`, options));
  }
  clearTimeout(connectTimer);

  const callOptions = (signal) => {
    const opts = { timeout: timeoutMs };
    if (signal) opts.signal = signal;
    return opts;
  };

  return Object.freeze({
    server: typeof options.server === "string" ? options.server : null,
    serverInfo: client.getServerVersion() ?? null,
    instructions: client.getInstructions() ?? null,
    async listTools(listOptions = {}) {
      try {
        const result = await client.listTools({}, callOptions(listOptions?.signal));
        return { tools: result.tools ?? [], nextCursor: result.nextCursor ?? null };
      } catch (error) {
        throw new Error(boundedError(`MCP tools/list failed: ${error?.message ?? error}`, options));
      }
    },
    async callTool(name, args, callOpts = {}) {
      if (typeof name !== "string" || name.length === 0) throw new TypeError("tool name must be a non-empty string");
      try {
        return await client.callTool({ name, arguments: args ?? {} }, undefined, callOptions(callOpts?.signal));
      } catch (error) {
        throw new Error(boundedError(`MCP tools/call failed (${name}): ${error?.message ?? error}`, options));
      }
    },
    async close() {
      try { await client.close(); } catch { /* transport already gone */ }
    },
  });
}
