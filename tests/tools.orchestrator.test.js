/**
 * Orquestación multi-agente (D-17): createOrchestrator construye un agente
 * maestro con una tool `delegate_<worker>` por worker. Cada delegación ejecuta
 * una sesión hijo (otro modelo/provider) y devuelve su respuesta como JSON.
 * Regressiona: menú de tools, delegación end-to-end, eventos delegate.*
 * (solo metadatos), workers sin ask_user ni tools propias (profundidad 1) y
 * validación de nombres/duPLICADOS.
 */
import test from "node:test";
import assert from "node:assert/strict";

import { createOrchestrator, createDelegateTool, DELEGATE_TOOL_NAME } from "../src/index.js";
import { createFakeProvider } from "./helpers.js";

const WORKER_A = "investigador";
const WORKER_B = "redactor";

function twoWorkerOrchestrator({ events = [], script } = {}) {
  const workerAProvider = createFakeProvider({ script: [{ text: "investigación: Quito" }] });
  const workerBProvider = createFakeProvider({ script: [{ text: "redacción: entrega lista" }] });
  const orchestratorProvider = createFakeProvider({
    script: script ?? [
      { text: "", toolCalls: [{ id: "c1", name: `delegate_${WORKER_A}`, arguments: { task: "resume Quito" } }] },
      { text: "", toolCalls: [{ id: "c2", name: `delegate_${WORKER_B}`, arguments: { task: "redacta la conclusión" } }] },
      ({ messages }) => {
        const toolMsgs = messages.filter((m) => m.role === "tool").map((m) => m.text).join(" | ");
        return { text: `Conclusión final: ${toolMsgs}`, toolCalls: [] };
      },
    ],
  });
  const agent = createOrchestrator({
    provider: orchestratorProvider,
    workers: [
      { name: WORKER_A, provider: workerAProvider },
      { name: WORKER_B, provider: workerBProvider },
    ],
    onEvent: (event) => events.push(event),
  });
  return { agent, orchestratorProvider, workerAProvider, workerBProvider };
}

test("orchestrator: registra una tool delegate_<worker> por worker y delega end-to-end", async () => {
  const { agent, orchestratorProvider, workerAProvider, workerBProvider } = twoWorkerOrchestrator();
  const session = agent.createSession({ id: "orch-1" });
  const envelope = await session.send({ text: "necesito la respuesta" });

  assert.equal(envelope.status, "completed");
  // El menú del maestro expone las dos tools de delegación (+ ask_user, que el
  // maestro conserva: clarification default true).
  assert.deepEqual(orchestratorProvider.calls[0].tools, [`delegate_${WORKER_A}`, `delegate_${WORKER_B}`, "ask_user"]);
  // Las dos delegaciones se ejecutaron y el worker recibió la subtarea.
  assert.deepEqual(envelope.toolExecutions.map((t) => t.tool), [`delegate_${WORKER_A}`, `delegate_${WORKER_B}`]);
  assert.ok(envelope.toolExecutions.every((t) => t.ok));
  assert.match(workerAProvider.calls[0].messages.at(-1).text, /resume Quito/);
  assert.match(workerBProvider.calls[0].messages.at(-1).text, /redacta la conclusión/);
  // El maestro integró las dos respuestas.
  const finalText = envelope.content.filter((b) => b.type === "text").map((b) => b.text).join("\n");
  assert.match(finalText, /Quito/);
  assert.match(finalText, /entrega lista/);
});

test("orchestrator: workers son stateless (sin tools ni ask_user) — profundidad 1 estructural", async () => {
  const { agent, workerAProvider, workerBProvider } = twoWorkerOrchestrator();
  const session = agent.createSession({ id: "orch-2" });
  await session.send({ text: "tarea" });

  // Un worker con tools (p. ej. ask_user) podría delegar o preguntar: el kit
  // los construye sin tools y sin clarification.
  assert.deepEqual(workerAProvider.calls[0].tools, []);
  assert.deepEqual(workerBProvider.calls[0].tools, []);
  // System prompt por defecto del worker (inglés, política #16).
  const systemMsg = workerAProvider.calls[0].messages.find((m) => m.role === "system");
  assert.match(systemMsg?.text ?? "", /specialist worker/i);
});

test("orchestrator: eventos delegate.started/finished llevan solo metadatos", async () => {
  const events = [];
  const { agent } = twoWorkerOrchestrator({ events });
  const session = agent.createSession({ id: "orch-3" });
  await session.send({ text: "tarea con texto secreto" });

  const started = events.filter((e) => e.type === "delegate.started");
  const finished = events.filter((e) => e.type === "delegate.finished");
  assert.equal(started.length, 2);
  assert.equal(finished.length, 2);
  assert.deepEqual(started.map((e) => e.worker).sort(), [`delegate_${WORKER_A}`, `delegate_${WORKER_B}`].sort());
  for (const event of [...started, ...finished]) {
    // Identidad de la sesión del orquestador en cada evento.
    assert.equal(event.sessionId, "orch-3");
    // Ni el texto de la tarea ni el resultado viajan en el evento.
    assert.ok(!("task" in event));
    assert.ok(!("text" in event));
    assert.ok(!JSON.stringify(event).includes("texto secreto"));
  }
  const finishedA = finished.find((e) => e.worker === `delegate_${WORKER_A}`);
  assert.equal(finishedA.ok, true);
  assert.equal(finishedA.status, "completed");
  assert.ok(Number.isFinite(finishedA.durationMs));
  assert.ok(finishedA.childSessionId);
  assert.ok(finishedA.childMessageId);
});

test("orchestrator: valida workers (nombre inválido, duplicado, falta provider)", () => {
  const provider = createFakeProvider({ script: [{ text: "ok" }] });
  assert.throws(() => createOrchestrator({ provider, workers: [] }), /at least one worker/);
  assert.throws(() => createOrchestrator({ provider, workers: [{ name: "Investador", provider }] }), /invalid tool name/);
  assert.throws(() => createOrchestrator({ provider, workers: [{ name: "a", provider }, { name: "a", provider }] }), /duplicate worker/);
  assert.throws(() => createOrchestrator({ provider, workers: [{ name: "a" }] }), /needs \{ provider \} or \{ agent \}/);
  assert.throws(() => createOrchestrator({ workers: [{ name: "a", provider }] }), /requires a provider/);
});

test("orchestrator: onEvent del host recibe también los eventos del turno", async () => {
  const events = [];
  const workerProvider = createFakeProvider({ script: [{ text: "listo" }] });
  const orchestratorProvider = createFakeProvider({
    script: [
      { text: "", toolCalls: [{ id: "c1", name: "delegate_w", arguments: { task: "t" } }] },
      { text: "fin", toolCalls: [] },
    ],
  });
  const agent = createOrchestrator({ provider: orchestratorProvider, workers: [{ name: "w", provider: workerProvider }], onEvent: (e) => events.push(e) });
  await agent.createSession({ id: "orch-4" }).send({ text: "hola" });
  // Convive con los eventos normales del kit (turn.*, tool.*).
  assert.ok(events.some((e) => e.type === "turn.started"));
  assert.ok(events.some((e) => e.type === "tool.finished" && e.tool === "delegate_w"));
  assert.ok(events.some((e) => e.type === "delegate.finished" && e.worker === "delegate_w"));
});

test("delegate tool standalone: sigue disponible vía tools/delegate y src/index", async () => {
  const { createDelegateTool: fromTools } = await import("../tools/delegate/index.js");
  assert.equal(typeof fromTools, "function");
  assert.equal(fromTools, createDelegateTool); // mismo implementation (re-export)
  assert.equal(DELEGATE_TOOL_NAME, "delegate_task");
  const tool = createDelegateTool({ name: "x", agent: { createSession: () => ({ send: async () => ({ status: "completed", messageId: "m", content: [{ type: "text", text: "ok" }], warnings: [] }), id: "s" }) } });
  const result = await tool.handler({ task: "t" }, {});
  assert.equal(result.ok, true);
  assert.equal(result.text, "ok");
});
