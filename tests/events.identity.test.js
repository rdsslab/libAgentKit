import test from "node:test";
import assert from "node:assert/strict";

import { createAgent } from "../src/core/session.js";
import { defineTool } from "../src/core/tools.js";
import { createRuntime } from "../src/runtime/runtime.js";
import { EVENT_TYPES } from "../src/contracts/events.js";
import { createFakeProvider } from "./helpers.js";

/**
 * Identidad y ciclo de vida de los eventos.
 *
 * Dos agujeros que rompían el caso de uso real (bot con varios chats):
 *
 *   1. Solo `turn.started`/`turn.completed` llevaban `scopeId`; `tool.*` y
 *      `model.*` salían anónimos, así que el adaptador no sabía a qué chat
 *      mandar la notificación.
 *   2. No había evento de "empieza la ejecución": `tool.requested` es el modelo
 *      pidiendo (puede acabar rechazado) y `tool.executed` es el final. Sin
 *      `tool.started` no se puede abrir un indicador en el momento correcto.
 */

const echo = defineTool({
  name: "buscar_web",
  description: "busca en internet",
  parameters: { type: "object", properties: { q: { type: "string" } }, required: ["q"], additionalProperties: false },
  output: "json",
  annotations: { readOnly: true },
  handler: async ({ q }) => ({ q, hits: 3 }),
});

function sessionWith(events, { script, tools = [echo], limits = {} } = {}) {
  const agent = createAgent({
    provider: createFakeProvider({ script }),
    tools,
    limits,
    onEvent: (event) => events.push(event),
  });
  return agent.createSession({ id: "ses-1", scopeId: "chat-42" });
}

test("eventos: todos llevan scopeId, sessionId y el messageId del turno", async () => {
  const events = [];
  const session = sessionWith(events, {
    script: [{ toolCalls: [{ id: "c1", name: "buscar_web", arguments: { q: "node" } }] }, { text: "listo" }],
  });
  await session.send({ messageId: "u-1", text: "busca" });

  assert.ok(events.length > 3);
  for (const event of events) {
    assert.equal(event.scopeId, "chat-42", `${event.type} sin scopeId`);
    assert.equal(event.sessionId, "ses-1", `${event.type} sin sessionId`);
    assert.ok(event.messageId, `${event.type} sin messageId`);
    assert.ok(event.at, `${event.type} sin timestamp`);
  }
});

test("eventos: tool.started y tool.finished acotan la ejecución", async () => {
  const events = [];
  const session = sessionWith(events, {
    script: [{ toolCalls: [{ id: "c1", name: "buscar_web", arguments: { q: "node" } }] }, { text: "listo" }],
  });
  const envelope = await session.send({ messageId: "u-1", text: "busca" });

  const types = events.map((event) => event.type);
  const started = events.find((event) => event.type === EVENT_TYPES.TOOL_STARTED);
  const finished = events.find((event) => event.type === EVENT_TYPES.TOOL_FINISHED);
  assert.ok(started, `falta tool.started: ${types.join(",")}`);
  assert.ok(finished, `falta tool.finished: ${types.join(",")}`);
  assert.equal(started.tool, "buscar_web");
  assert.equal(started.callId, "c1");
  assert.equal(finished.ok, true);
  assert.equal(finished.callId, "c1");
  assert.ok(finished.durationMs >= 0);

  // El orden importa: requested → started → finished → executed.
  const order = ["tool.requested", "tool.started", "tool.finished", "tool.executed"];
  assert.deepEqual(order.map((type) => types.indexOf(type)), [...order.map((type) => types.indexOf(type))].sort((a, b) => a - b));
  assert.equal(envelope.status, "completed");
});

test("eventos: una tool rechazada no abre indicador (requested + rejected)", async () => {
  const events = [];
  const session = sessionWith(events, {
    script: [{ toolCalls: [{ id: "c1", name: "no-existe", arguments: {} }] }, { text: "sigo" }],
  });
  await session.send({ messageId: "u-1", text: "usa" });
  const types = events.map((event) => event.type);
  assert.ok(types.includes(EVENT_TYPES.TOOL_REJECTED));
  assert.equal(types.includes(EVENT_TYPES.TOOL_STARTED), false, `tipos: ${types.join(",")}`);
  assert.equal(types.includes(EVENT_TYPES.TOOL_FINISHED), false);
});

test("eventos: un lote paralelo emite started para cada tool antes de ejecutar", async () => {
  const events = [];
  const session = sessionWith(events, {
    script: [{
      toolCalls: [
        { id: "c1", name: "a", arguments: {} },
        { id: "c2", name: "b", arguments: {} },
      ],
    }, { text: "listo" }],
    tools: [
      defineTool({
        name: "a", description: "a", parameters: { type: "object", properties: {}, additionalProperties: false },
        output: "json", annotations: { readOnly: true }, handler: async () => ({ a: 1 }),
      }),
      defineTool({
        name: "b", description: "b", parameters: { type: "object", properties: {}, additionalProperties: false },
        output: "json", annotations: { readOnly: true }, handler: async () => ({ b: 2 }),
      }),
    ],
  });
  await session.send({ messageId: "u-1", text: "ambas" });
  const started = events.filter((event) => event.type === EVENT_TYPES.TOOL_STARTED).map((event) => event.callId);
  const finished = events.filter((event) => event.type === EVENT_TYPES.TOOL_FINISHED).map((event) => event.callId);
  assert.deepEqual(started.sort(), ["c1", "c2"]);
  assert.deepEqual(finished.sort(), ["c1", "c2"]);
  assert.equal(events.filter((event) => event.type === EVENT_TYPES.TOOL_BATCH_PARALLEL).length, 1);
  // Todos los `started` deben preceder al primer `finished`.
  const firstFinished = events.findIndex((event) => event.type === EVENT_TYPES.TOOL_FINISHED);
  const lastStarted = events.map((event) => event.type).lastIndexOf(EVENT_TYPES.TOOL_STARTED);
  assert.ok(lastStarted < firstFinished);
});

test("eventos: una tool que falla cierra con ok=false y el código", async () => {
  const events = [];
  const session = sessionWith(events, {
    script: [{ toolCalls: [{ id: "c1", name: "rompe", arguments: {} }] }, { text: "sigo" }],
    tools: [defineTool({
      name: "rompe", description: "rompe", parameters: { type: "object", properties: {}, additionalProperties: false },
      output: "json", handler: async () => { throw new Error("boom"); },
    })],
  });
  await session.send({ messageId: "u-1", text: "usa" });
  const finished = events.find((event) => event.type === EVENT_TYPES.TOOL_FINISHED);
  assert.equal(finished.ok, false);
  assert.equal(finished.code, "TOOL_EXECUTION_ERROR");
});

test("eventos: turn.completed trae inReplyTo (el mensaje del usuario)", async () => {
  const events = [];
  const session = sessionWith(events, { script: [{ text: "hola" }] });
  const envelope = await session.send({ messageId: "u-7", text: "hola" });
  const completed = events.find((event) => event.type === EVENT_TYPES.TURN_COMPLETED);
  assert.equal(completed.inReplyTo, "u-7");
  assert.equal(completed.messageId, envelope.messageId);
});

test("eventos: el runtime reenvía los eventos de la sesión (antes no llegaba ninguno)", async () => {
  const events = [];
  const runtime = createRuntime({
    provider: createFakeProvider({
      script: [{ toolCalls: [{ id: "c1", name: "buscar_web", arguments: { q: "x" } }] }, { text: "listo" }],
    }),
    tools: [echo],
    hooks: { onEvent: (event) => events.push(event) },
  });
  await runtime.send({ scopeId: "chat-99", messageId: "u-1", text: "busca" });
  const types = events.map((event) => event.type);
  assert.ok(types.includes(EVENT_TYPES.TOOL_STARTED), `tipos: ${types.join(",")}`);
  assert.ok(types.includes(EVENT_TYPES.TOOL_FINISHED));
  assert.ok(types.includes(EVENT_TYPES.TURN_STARTED));
  for (const event of events) assert.equal(event.scopeId, "chat-99", `${event.type} sin scopeId`);
});

test("eventos: dos scopes a la vez no se cruzan", async () => {
  const events = [];
  // Proveedor determinista por conversación: la primera vez pide la tool, la
  // segunda contesta. Un script compartido repartiría respuestas entre scopes y
  // el test mediría el reparto, no el enrutado.
  const provider = {
    id: "fake",
    model: "fake",
    capabilities: async () => ({ vision: { value: false, source: "declared" } }),
    refreshCapabilities: async () => ({}),
    chat: async ({ messages }) => {
      const last = messages.at(-1);
      if (last?.role === "user") {
        return { text: "", toolCalls: [{ id: `c-${last.text}`, name: "buscar_web", arguments: { q: last.text } }], usage: null };
      }
      return { text: "fin", toolCalls: [], usage: null };
    },
  };
  const runtime = createRuntime({
    provider,
    tools: [echo],
    queue: { maxConcurrent: 2, maxDepthPerScope: 4 },
    hooks: { onEvent: (event) => events.push(event) },
  });
  await Promise.all([
    runtime.send({ scopeId: "chat-A", messageId: "a1", text: "uno" }),
    runtime.send({ scopeId: "chat-B", messageId: "b1", text: "dos" }),
  ]);
  const started = events.filter((event) => event.type === EVENT_TYPES.TOOL_STARTED);
  assert.equal(started.length, 2);
  const byScope = Object.fromEntries(started.map((event) => [event.scopeId, { messageId: event.messageId, callId: event.callId }]));
  assert.deepEqual(byScope, {
    "chat-A": { messageId: "a1", callId: "c-uno" },
    "chat-B": { messageId: "b1", callId: "c-dos" },
  });
});

test("eventos: un listener que revienta no rompe el turno", async () => {
  const agent = createAgent({
    provider: createFakeProvider({ script: [{ toolCalls: [{ id: "c1", name: "buscar_web", arguments: { q: "x" } }] }, { text: "ok" }] }),
    tools: [echo],
    onEvent: () => { throw new Error("listener roto"); },
  });
  const envelope = await agent.createSession({ id: "s", scopeId: "c" }).send({ messageId: "u-1", text: "hola" });
  assert.equal(envelope.status, "completed");
});
