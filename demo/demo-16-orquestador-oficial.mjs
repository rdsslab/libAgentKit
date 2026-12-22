#!/usr/bin/env node
/**
 * demo-16-orquestador-oficial.mjs — Orquestación con `createOrchestrator`.
 *
 * Versión "oficial" de demo-15: en vez de montar la tool de delegación a mano,
 * `createOrchestrator` construye el agente maestro con una tool
 * `delegate_<worker>` por trabajador. El maestro delega, los workers responden
 * (otro modelo/provider cada uno) y el maestro integra la conclusión.
 *
 * Sin Ollama (guion determinista):
 *   node demo/demo-16-orquestador-oficial.mjs
 *
 * Con Ollama real:
 *   OLLAMA_URL=http://127.0.0.1:11434 ORCH_MODEL=qwen2.5:3b-instruct \
 *     WORKER_MODEL=qwen2.5:3b-instruct node demo/demo-16-orquestador-oficial.mjs --real
 *
 * Observa los eventos `delegate.started` / `delegate.finished` (solo
 * metadatos: worker, ids del hijo, estado, duración — nunca el texto).
 */
import { createOrchestrator, createOllamaProvider } from "../src/index.js";

const real = process.argv.includes("--real");
const BASE_URL = process.env.OLLAMA_URL ?? "http://127.0.0.1:11434";
const ORCH_MODEL = process.env.ORCH_MODEL ?? process.env.AGENTKIT_MODEL ?? "qwen2.5:3b-instruct";
const WORKER_MODEL = process.env.WORKER_MODEL ?? ORCH_MODEL;

function scriptedProvider(name, script) {
  let i = 0;
  const steps = Array.isArray(script) ? script : [script]; // tolera función suelta o array
  return {
    id: `scripted-${name}`,
    model: `scripted-${name}`,
    capabilities: async () => ({ vision: { value: false, source: "declared" } }),
    refreshCapabilities: async () => ({}),
    chat: async ({ messages }) => {
      const step = steps[Math.min(i++, steps.length - 1)];
      return typeof step === "function" ? step({ messages }) : step;
    },
  };
}

const ollama = (model) => createOllamaProvider({ baseUrl: BASE_URL, model, options: { temperature: 0, num_ctx: 2048, num_predict: 256 }, keep_alive: "5m" });

// --- Workers especialistas (cada uno puede ser otro modelo/provider) ---
const workerProvider = real
  ? ollama(WORKER_MODEL)
  : scriptedProvider("worker", [
      ({ messages }) => {
        const task = [...messages].reverse().find((m) => m.role === "user")?.text ?? "";
        return { text: `Worker: resolví «${task.slice(0, 90)}». Respuesta: 42.`, toolCalls: [] };
      },
    ]);

const orchestratorProvider = real
  ? ollama(ORCH_MODEL)
  : scriptedProvider("orchestrator", [
      { text: "", toolCalls: [{ id: "c1", name: "delegate_investigador", arguments: { task: "Investiga la respuesta a la pregunta clave." } }] },
      { text: "", toolCalls: [{ id: "c2", name: "delegate_redactor", arguments: { task: "Redacta la conclusión final a partir del hallazgo." } }] },
      ({ messages }) => {
        const toolMsgs = messages.filter((m) => m.role === "tool").map((m) => m.text).join(" | ");
        return { text: `Conclusión integrada: ${toolMsgs.slice(0, 240)}`, toolCalls: [] };
      },
    ]);

const events = [];
const maestro = createOrchestrator({
  provider: orchestratorProvider,
  workers: [
    { name: "investigador", provider: workerProvider, system: "Eres un investigador. Resume hallazgos con precisión." },
    { name: "redactor", provider: workerProvider, system: "Eres un redactor. Escribe conclusiones claras y breves." },
  ],
  onEvent: (event) => {
    if (event.type === "delegate.started" || event.type === "delegate.finished") events.push(event);
  },
});

console.log(`Modo: ${real ? `REAL (orch=${ORCH_MODEL}, worker=${WORKER_MODEL}, ${BASE_URL})` : "SCRIPTED (sin modelo)"}`);
const session = maestro.createSession({ id: "demo-orch-oficial-1" });
const result = await session.send({ messageId: "u1", text: "Necesito la respuesta a la pregunta clave. Divide el trabajo, delega a tus especialistas y dame la conclusión." });

console.log("Estado:", result.status);
console.log("Warnings:", result.warnings.map((w) => w.code).join(", ") || "ninguno");
console.log("\n--- Tools del orquestador ---");
for (const t of result.toolExecutions) {
  console.log(`  ${t.tool} ok=${t.ok} (${t.durationMs} ms, ${t.resultBytes} bytes)`);
}
console.log("\n--- Eventos de delegación (solo metadatos) ---");
for (const e of events) {
  console.log(`  ${e.type} worker=${e.worker} status=${e.status ?? "-"} ${e.durationMs != null ? `(${e.durationMs} ms)` : ""}`);
}
console.log("\n--- Respuesta final del maestro ---");
console.log(result.content.filter((b) => b.type === "text").map((b) => b.text).join("\n"));
