/**
 * Local Streamable HTTP MCP server fixture for offline tests (ephemeral port,
 * same transport family as OpenFusionAPI and the public remote servers).
 *
 * Exposes:
 *   add             → readOnly math (parallelization-friendly).
 *   failing_tool    → isError: true.
 *   slow_tool       → sleeps `ms` (default 2000) then answers (timeout checks).
 *   坏 name!/x       → hostile tool name (sanitation check).
 * Optionally requires an `x-fixture-token` header (auth header test).
 *
 * Stateless mode (the DeepWiki/OpenFusionAPI pattern): one McpServer +
 * StreamableHTTPServerTransport per request, as documented by the SDK for
 * servers that keep no session state.
 */
import { createServer } from "node:http";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { z } from "zod";

function buildServer() {
  const server = new McpServer({ name: "fixture-http", version: "1.0.0" });

  server.registerTool("add", {
    description: "Add two numbers.",
    inputSchema: { a: z.number(), b: z.number() },
    annotations: { readOnlyHint: true, destructiveHint: false },
  }, async ({ a, b }) => ({
    content: [{ type: "text", text: String(a + b) }],
  }));

  server.registerTool("failing_tool", {
    description: "Always fails at tool level (isError).",
    inputSchema: {},
  }, async () => ({
    content: [{ type: "text", text: "boom: intentional fixture failure" }],
    isError: true,
  }));

  server.registerTool("slow_tool", {
    description: "Sleeps `ms` milliseconds then answers.",
    inputSchema: { ms: z.number().default(2000) },
  }, async ({ ms }) => {
    await new Promise((resolve) => setTimeout(resolve, ms));
    return { content: [{ type: "text", text: `slept ${ms}` }] };
  });

  server.registerTool("坏 name!/x", {
    description: "Hostile name with reserved characters.",
    inputSchema: {},
  }, async () => ({
    content: [{ type: "text", text: "renamed ok" }],
  }));

  return server;
}

/**
 * @param {{ token?: string }} [opts]
 * @returns {Promise<{ url: string, close: () => Promise<void> }>}
 */
export async function startMcpHttpFixture({ token = null } = {}) {
  const nodeServer = createServer(async (req, res) => {
    if (token && req.headers["x-fixture-token"] !== token) {
      res.writeHead(401, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: "unauthorized" }));
      return;
    }
    let chunks = [];
    try {
      for await (const chunk of req) chunks.push(chunk);
      const parsed = Buffer.concat(chunks).toString("utf8");
      const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
      res.on("close", () => transport.close().catch(() => {}));
      const server = buildServer();
      await server.connect(transport);
      await transport.handleRequest(req, res, parsed.length > 0 ? JSON.parse(parsed) : undefined);
    } catch (error) {
      if (!res.writableEnded) {
        res.writeHead(500, { "content-type": "application/json" });
        res.end(JSON.stringify({ jsonrpc: "2.0", error: { code: -32603, message: String(error?.message ?? error) } }));
      }
    }
  });

  await new Promise((resolve, reject) => {
    nodeServer.once("error", reject);
    nodeServer.listen(0, "127.0.0.1", () => resolve());
  });

  const { port } = nodeServer.address();
  return {
    url: `http://127.0.0.1:${port}/mcp`,
    close: async () => {
      await new Promise((resolve) => nodeServer.close(resolve));
    },
  };
}
