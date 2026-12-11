#!/usr/bin/env node
/**
 * demo-02-tools.mjs — Uso de la tool `calculator` para aritmética exacta.
 *
 * Ejecutar: node demo/demo-02-tools.mjs
 */
import { createAgent, createOllamaProvider } from "../src/index.js";
import { createCalculatorTool } from "../tools/calculator/index.js";

// Configurable por entorno, para no editar el fichero ni asumir el puerto:
//   OLLAMA_URL=http://127.0.0.1:11500 AGENTKIT_MODEL=demo:3b node demo/demo-01-basic.mjs
const OLLAMA_URL = process.env.OLLAMA_URL ?? "http://127.0.0.1:11434";
const MODEL = process.env.AGENTKIT_MODEL ?? "qwen3.5:0.8b";

const provider = createOllamaProvider({ baseUrl: OLLAMA_URL, model: MODEL });

const agent = createAgent({
  provider,
  tools: [createCalculatorTool()],
  limits: { maxToolRounds: 4, timeoutMs: 120_000 },
});

const session = agent.createSession({
  id: "demo-tools-1",
  system: "Eres un asistente que usa la tool calculator para operaciones matemáticas exactas.",
});

const result = await session.send({
  messageId: "msg-1",
  text: "¿Cuánto es (1234 * 5678) + (98765 / 5)? Usa la herramienta calculator y dime el resultado exacto.",
});

console.log("Estado:", result.status);
console.log("Respuesta:", result.content.map((b) => b.text).join("\n"));
console.log("\n--- Ejecuciones de herramientas ---");
for (const t of result.toolExecutions) {
  console.log(`  ${t.tool}: ${t.ok ? "ok" : "✖ " + t.error.code} (${t.durationMs} ms)`);
}
console.log("Warnings:", result.warnings.map((w) => w.code).join(", ") || "ninguno");
