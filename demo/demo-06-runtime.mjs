#!/usr/bin/env node
/**
 * demo-06-runtime.mjs — El nivel 1.0: createRuntime en lugar de sesión manual.
 *
 * Muestra lo que un bot real necesita y la sesión sola no da:
 *   - Cola FIFO por scope + semáforo global (mensajes simultáneos).
 *   - Idempotencia por messageId (en caliente y tras reinicio).
 *   - Un agent por conversación con createAgentFor (multi-tenant seguro).
 *   - Persistencia en disco con createFileStore (nombres hasheados, 0o600).
 *
 * Ejecutar: node demo/demo-06-runtime.mjs
 */
import { createRuntime, createFileStore, createOllamaProvider } from "../src/index.js";
import { createCalculatorTool } from "../tools/calculator/index.js";
import fs from "node:fs/promises";
import path from "node:path";
import os from "node:os";

// Configurable por entorno, para no editar el fichero ni asumir el puerto:
//   OLLAMA_URL=http://127.0.0.1:11500 AGENTKIT_MODEL=demo:3b node demo/demo-01-basic.mjs
const OLLAMA_URL = process.env.OLLAMA_URL ?? "http://127.0.0.1:11434";
const MODEL = process.env.AGENTKIT_MODEL ?? "qwen3.5:0.8b";

const provider = createOllamaProvider({ baseUrl: OLLAMA_URL, model: MODEL });

// Store en disco: sobrevive al reinicio del proceso (dedupe incluido).
const dir = await fs.mkdtemp(path.join(os.tmpdir(), "agentkit-demo-runtime-"));

const runtime = createRuntime({
  provider,
  store: createFileStore({ dir }),
  // Default para TODAS las conversaciones:
  system: "Eres un asistente breve. Responde en una sola frase.",
  tools: [createCalculatorTool()],
  // Un agent por conversación: el chat "vip" tiene su propio system prompt.
  // Cada scope recibe instancias de tool propias (cachés no se comparten).
  createAgentFor: (scopeId) => {
    if (scopeId === "demo:chat:vip") return { system: "You always answer in English, one short sentence." };
    return null; // usa el default
  },
  lifecycle: { idleTtlMs: 30 * 60_000, maxSessions: 200 },
  hooks: {
    onTurnStart: ({ scopeId, actorId, messageId, queueDepth }) => {
      console.log(`  [onTurnStart] scope=${scopeId} actor=${actorId} msg=${messageId} cola=${queueDepth}`);
    },
  },
});

// 1) Dos conversaciones aisladas, cada una con su agent (system distinto).
const normal = await runtime.send({
  scopeId: "demo:chat:normal",
  messageId: "msg-normal-1",
  actorId: "demo:user:ana",
  text: "¿Cuánto es 7*6? Usa calculator.",
});
console.log("\n1) normal:", normal.envelope.content.map((b) => b.text).join(" ").slice(0, 90));

const vip = await runtime.send({
  scopeId: "demo:chat:vip",
  messageId: "msg-vip-1",
  actorId: "demo:user:ana",
  text: "¿Cuánto es 7*6? Usa calculator.",
});
console.log("2) vip   :", vip.envelope.content.map((b) => b.text).join(" ").slice(0, 90));

// 2) Idempotencia en caliente: mismo messageId → no se re-ejecuta nada.
const dup = await runtime.send({
  scopeId: "demo:chat:normal",
  messageId: "msg-normal-1",
  text: "reintento idéntico",
});
console.log("3) reintento con el mismo messageId → deduped:", dup.deduped, "(no llamó al modelo)");

// 3) Contexto citado (quoted): efímero, no queda en el historial.
const cited = await runtime.send({
  scopeId: "demo:chat:normal",
  messageId: "msg-normal-2",
  text: "¿Esa respuesta de dónde salió?",
  quoted: { text: "7*6 = 42 (calculadora exacta)", from: "agente" },
});
console.log("4) con quoted:", cited.envelope.content.map((b) => b.text).join(" ").slice(0, 90));

// 4) Persistencia: dos archivos con nombre sha256 (nunca el scopeId en claro).
const files = await fs.readdir(dir);
console.log("5) store  :", files.length, "archivo(s) en", dir);
console.log("   nombres:", files.map((f) => (/^[a-f0-9]{64}\.json$/.test(f) ? "<sha256>.json" : f)).join(", "));

const stats = await runtime.stats();
console.log("6) stats  :", JSON.stringify(stats));
