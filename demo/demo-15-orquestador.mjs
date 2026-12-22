#!/usr/bin/env node
/**
 * demo-15-orquestador.mjs — Maestro orquestador + agentes delegados.
 *
 * Muestra el patrón multi-agente que se puede componer HOY con libAgentKit:
 * un agente "maestro" recibe una tarea, llama a la tool `delegar_tarea` y esa
 * tool ejecuta otro AgentSession (con otro modelo/provider) como trabajador.
 *
 * Sin Ollama (guion determinista):
 *   node demo/demo-15-orquestador.mjs
 *
 * Con Ollama real (el maestro y el trabajador usan el mismo modelo por defecto;
 * cambia WORKER_MODEL/ORCH_MODEL para usar modelos distintos):
 *   OLLAMA_URL=http://127.0.0.1:11434 ORCH_MODEL=qwen2.5:3b-instruct WORKER_MODEL=qwen2.5:3b-instruct \
 *     node demo/demo-15-orquestador.mjs --real
 */
import { createAgent, createOllamaProvider } from "../src/index.js";
import { createDelegateTool } from "../tools/delegate/index.js";

const real = process.argv.includes("--real");
const BASE_URL = process.env.OLLAMA_URL ?? "http://127.0.0.1:11434";
const ORCH_MODEL = process.env.ORCH_MODEL ?? process.env.AGENTKIT_MODEL ?? "qwen2.5:3b-instruct";
const WORKER_MODEL = process.env.WORKER_MODEL ?? ORCH_MODEL;

function scriptedProvider(name, script) {
  let i = 0;
  const calls = [];
  const steps = Array.isArray(script) ? script : [script]; // tolera función suelta o array
  return {
    id: `scripted-${name}`,
    model: `scripted-${name}`,
    calls,
    capabilities: async () => ({ vision: { value: false, source: "declared" } }),
    refreshCapabilities: async () => ({}),
    chat: async ({ messages }) => {
      calls.push({ messages: structuredClone(messages) });
      const step = steps[Math.min(i++, steps.length - 1)];
      return typeof step === "function" ? step({ messages }) : step;
    },
  };
}

// --- Trabajador especialista (en real: otro modelo; aquí: guion) ---
const workerProvider = real
  ? createOllamaProvider({ baseUrl: BASE_URL, model: WORKER_MODEL, options: { temperature: 0, num_ctx: 2048, num_predict: 256 } })
  : scriptedProvider("worker", [
      ({ messages }) => {
        const task = [...messages].reverse().find((m) => m.role === "user")?.text ?? "";
        return { text: `Resultado del trabajador: revisé la tarea («${task.slice(0, 80)}») y la respuesta es 42.`, toolCalls: [] };
      },
    ]);

const workerAgent = createAgent({ provider: workerProvider });

// Tool de delegación: el maestro la llama; el handler ejecuta el worker.
const delegar = createDelegateTool({
  name: "delegar_especialista",
  description: "Delega una subtarea a un agente especialista y devuelve su respuesta. Usa esto cuando convenga dividir el trabajo.",
  agent: workerAgent,
  sessionOptions: {
    system: "Eres un agente especialista. Resuelve la subtarea recibida de forma concreta y breve.",
  },
  timeoutMs: 120_000,
});

// --- Maestro orquestador ---
const orchProvider = real
  ? createOllamaProvider({ baseUrl: BASE_URL, model: ORCH_MODEL, options: { temperature: 0, num_ctx: 2048, num_predict: 256 } })
  : scriptedProvider("orchestrator", [
      { text: "", toolCalls: [{ id: "c1", name: "delegar_especialista", arguments: { task: "Calcula y explica brevemente cuál es la respuesta a la pregunta clave." } }] },
      ({ messages }) => {
        const tool = [...messages].reverse().find((m) => m.role === "tool")?.text ?? "";
        return { text: `El especialista respondió. Conclusión integrada: ${tool.slice(0, 160)}`, toolCalls: [] };
      },
    ]);

const maestro = createAgent({
  provider: orchProvider,
  tools: [delegar],
  limits: { maxToolRounds: 4, timeoutMs: 180_000 },
});

const session = maestro.createSession({
  id: "demo-orch-1",
  system: "Eres un agente MAESTRO orquestador. Para resolver la tarea, delega al especialista con delegar_especialista y luego entrega una conclusión integrada.",
});

console.log(`Modo: ${real ? `REAL (orch=${ORCH_MODEL}, worker=${WORKER_MODEL}, ${BASE_URL})` : "SCRIPTED (sin modelo)"}`);
const result = await session.send({ messageId: "u1", text: "Necesito la respuesta a la pregunta clave. Delegua al especialista y dame la conclusión." });

console.log("Estado:", result.status);
console.log("Warnings:", result.warnings.map((w) => w.code).join(", ") || "ninguno");
console.log("\n--- Tools del orquestador ---");
for (const t of result.toolExecutions) {
  console.log(`  ${t.tool} ok=${t.ok} (${t.durationMs} ms, ${t.resultBytes} bytes)`);
}
console.log("\n--- Respuesta final del maestro ---");
console.log(result.content.filter((b) => b.type === "text").map((b) => b.text).join("\n"));
