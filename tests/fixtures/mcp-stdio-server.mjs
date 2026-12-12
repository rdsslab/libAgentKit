/**
 * Local stdio MCP server fixture for offline tests (spawns via StdioClientTransport).
 *
 * Exposes three tools that exercise the bridge:
 *   echo            → returns the arguments as text (normal result).
 *   failing_tool    → returns isError: true (tool-level failure → { error }).
 *   annotated_read  → explicit annotations (readOnly + idempotent mapping).
 */
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";

const server = new McpServer({ name: "fixture-stdio", version: "1.0.0" });

server.registerTool("echo", {
  description: "Return the given message as text.",
  inputSchema: { message: z.string().describe("text to echo") },
}, async ({ message }) => ({
  content: [{ type: "text", text: `echo: ${message}` }],
}));

server.registerTool("failing_tool", {
  description: "Always fails at tool level (isError).",
  inputSchema: {},
}, async () => ({
  content: [{ type: "text", text: "boom: intentional fixture failure" }],
  isError: true,
}));

server.registerTool("annotated_read", {
  description: "A read-only idempotent tool.",
  inputSchema: { query: z.string() },
  annotations: { readOnlyHint: true, idempotentHint: true, destructiveHint: false, openWorldHint: false },
}, async ({ query }) => ({
  content: [{ type: "text", text: `results for ${query}` }],
}));

await server.connect(new StdioServerTransport());
