#!/usr/bin/env node
/**
 * demo-02-tools.mjs — Uso de la tool `calculator` para aritmética exacta.
 *
 * Ejecutar: node demo/demo-02-tools.mjs
 */
import { createAgent, createOllamaProvider } from "../src/index.js";
import { createCalculatorTool } from "../tools/calculator/index.js";

const provider = createOllamaProvider({
  baseUrl: "http://127.0.0.1:11434",
  model: "qwen3.5:0.8b",
});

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
