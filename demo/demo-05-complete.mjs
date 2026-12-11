#!/usr/bin/env node
/**
 * demo-05-complete.mjs — Ejemplo completo: múltiples tools, límites de sesión,
 * eventos, exportación de estado y guardado de artefactos en disco.
 *
 * Ejecutar: node demo/demo-05-complete.mjs
 */
import fs from "node:fs";
import path from "node:path";
import { createAgent, createOllamaProvider } from "../src/index.js";
import { createCalculatorTool } from "../tools/calculator/index.js";
import { createCreateFileTool } from "../tools/create-file/index.js";

const OUT_DIR = path.join(process.cwd(), "demo-output");
fs.mkdirSync(OUT_DIR, { recursive: true });

// Configurable por entorno, para no editar el fichero ni asumir el puerto:
//   OLLAMA_URL=http://127.0.0.1:11500 AGENTKIT_MODEL=demo:3b node demo/demo-01-basic.mjs
const OLLAMA_URL = process.env.OLLAMA_URL ?? "http://127.0.0.1:11434";
const MODEL = process.env.AGENTKIT_MODEL ?? "qwen3.5:0.8b";

const provider = createOllamaProvider({ baseUrl: OLLAMA_URL, model: MODEL });

const agent = createAgent({
  provider,
  tools: [createCalculatorTool(), createCreateFileTool()],
  limits: {
    maxToolRounds: 4,
    maxToolCallsPerTurn: 6,
    timeoutMs: 120_000,
    // Límite operativo de sesión (Paso 3 del plan de producción).
    maxTurnsPerSession: 10,
    maxToolCallsPerSession: 20,
    maxWallClockMsPerSession: 600_000,
  },
});

const events = [];
// onEvent va en el agent o en la sesión, NO en send() (send no lo acepta).
const session = agent.createSession({
  id: "demo-complete-1",
  scopeId: "demo:chat:complete-1",
  system: "Eres un asistente que puede calcular y crear archivos. Usa las herramientas cuando sea necesario.",
  onEvent: (event) => events.push(event),
});

const result = await session.send({
  messageId: "msg-1",
  text:
    "Calcula (2500 * 17) + 345 y crea un archivo resultado.txt con el resultado y un resumen breve. " +
    "Usa calculator para la operación y create_file para guardar el archivo.",
});

console.log("Estado:", result.status);
console.log("Respuesta:", result.content.map((b) => b.text).join("\n"));
console.log("\n--- Herramientas ---");
for (const t of result.toolExecutions) {
  console.log(`  ${t.tool}: ${t.ok ? "ok" : "✖ " + t.error.code} (${t.durationMs} ms)`);
}
console.log("Warnings:", result.warnings.map((w) => w.code).join(", ") || "ninguno");

// Exportar estado y mostrar contadores de sesión.
const state = session.exportState();
console.log("\n--- Uso de sesión (sessionUsage) ---");
console.log(JSON.stringify(state.session.sessionUsage, null, 2));
console.log("Eventos capturados (onEvent):", events.map((e) => e.type).join(", ") || "ninguno");

// Guardar el envelope completo para inspección.
const envelopePath = path.join(OUT_DIR, "envelope-demo-05.json");
fs.writeFileSync(envelopePath, JSON.stringify(result, null, 2), "utf8");
console.log(`\nEnvelope guardado en: ${envelopePath}`);
