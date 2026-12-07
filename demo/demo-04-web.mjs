#!/usr/bin/env node
/**
 * demo-04-web.mjs — Búsqueda web con SearXNG (web_search + fetch_page).
 *
 * Requiere: SearXNG levantado en http://127.0.0.1:8888 (formato json habilitado).
 * Ejecutar: node demo/demo-04-web.mjs
 */
import { createAgent, createOllamaProvider } from "../src/index.js";
import { createWebSearchTool, searxngSearch } from "../tools/web-search/index.js";
import { createFetchPageTool } from "../tools/web-fetch/index.js";

const provider = createOllamaProvider({
  baseUrl: "http://127.0.0.1:11434",
  model: "qwen3.5:0.8b",
});

const agent = createAgent({
  provider,
  tools: [
    createWebSearchTool({ search: (input) => searxngSearch({ baseUrl: "http://127.0.0.1:8888", ...input }) }),
    createFetchPageTool(),
  ],
  limits: { maxToolRounds: 6, timeoutMs: 300_000 },
});

const session = agent.createSession({
  id: "demo-web-1",
  system: "Busca información en internet usando web_search y fetch_page. Cita siempre la URL fuente.",
});

const result = await session.send({
  messageId: "msg-1",
  text: "Según nodejs.org, ¿cuál es la versión Active LTS actual de Node.js? Cita la URL de la fuente.",
});

console.log("Estado:", result.status);
console.log("Respuesta:", result.content.map((b) => b.text).join("\n"));
console.log("\n--- Herramientas usadas ---");
for (const t of result.toolExecutions) {
  console.log(`  ${t.tool}: ${t.ok ? "ok" : "✖ " + t.error.code} (${t.durationMs} ms)`);
}
console.log("Warnings:", result.warnings.map((w) => w.code).join(", ") || "ninguno");
