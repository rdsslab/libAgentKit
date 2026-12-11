import test from "node:test";
import assert from "node:assert/strict";

import { createAgent } from "../src/core/session.js";
import { createRuntime } from "../src/runtime/runtime.js";
import { EVENT_TYPES } from "../src/contracts/events.js";
import { createFakeProvider } from "./helpers.js";

/**
 * Eventos de compactación.
 *
 * Ya se emitían (`compaction.started` / `compaction.finished`), pero salían sin
 * identidad: ni scopeId ni el mensaje que las disparó. Con `compactAtMessages`
 * activo en un bot multi-chat, el adaptador no podía pintar "compactando el
 * contexto…" en el chat correcto. Ahora llevan la misma identidad que el resto y
 * un payload plano (`before`, `after`, `dropped`, `summaryChars`).
 */

const script = Array.from({ length: 40 }, (_, i) => ({ text: `respuesta ${i} ${"relleno ".repeat(6)}` }));

test("compactación: se emiten started y finished con identidad", async () => {
  const events = [];
  const agent = createAgent({ provider: createFakeProvider({ script }), tools: [], onEvent: (event) => events.push(event) });
  const session = agent.createSession({ id: "ses-9", scopeId: "chat-9", limits: { compactAtMessages: 4, maxHistoryMessages: 10 } });
  for (let i = 0; i < 5; i += 1) await session.send({ messageId: `m${i}`, text: `mensaje ${i}` });

  const started = events.filter((event) => event.type === EVENT_TYPES.COMPACTION_STARTED);
  const finished = events.filter((event) => event.type === EVENT_TYPES.COMPACTION_FINISHED);
  assert.ok(started.length > 0, "debe emitirse compaction.started");
  assert.equal(started.length, finished.length, "cada started tiene su finished");

  for (const event of [...started, ...finished]) {
    assert.equal(event.scopeId, "chat-9", `${event.type} sin scopeId`);
    assert.equal(event.sessionId, "ses-9", `${event.type} sin sessionId`);
    assert.ok(event.messageId, `${event.type} sin el mensaje que la disparó`);
    assert.match(String(event.reason), /^auto:/);
  }

  // Orden: siempre started antes que finished, y emparejados por razón.
  let open = null;
  for (const event of events.filter((e) => e.type.startsWith("compaction."))) {
    if (event.type === EVENT_TYPES.COMPACTION_STARTED) {
      assert.equal(open, null, "started sin finished previo");
      open = event;
    } else {
      assert.ok(open, "finished sin started");
      assert.equal(event.reason, open.reason);
      open = null;
    }
  }
});

test("compactación: el finished trae los números planos para la UI", async () => {
  const events = [];
  const agent = createAgent({ provider: createFakeProvider({ script }), tools: [], onEvent: (event) => events.push(event) });
  const session = agent.createSession({ id: "s", scopeId: "c", limits: { compactAtMessages: 4, maxHistoryMessages: 10 } });
  for (let i = 0; i < 5; i += 1) await session.send({ messageId: `m${i}`, text: `mensaje ${i}` });

  const finished = events.find((event) => event.type === EVENT_TYPES.COMPACTION_FINISHED);
  assert.ok(Number.isInteger(finished.before) && Number.isInteger(finished.after));
  assert.ok(finished.dropped > 0);
  assert.ok(finished.before > finished.after, `before=${finished.before} after=${finished.after}`);
  assert.equal(typeof finished.summaryChars, "number");
  assert.equal(typeof finished.truncated, "boolean");
  assert.ok(finished.stats, "se conserva `stats` para quien ya lo consumía");
});

test("compactación: la disparada por tokens también avisa", async () => {
  const events = [];
  const agent = createAgent({
    provider: createFakeProvider({ script: Array.from({ length: 20 }, () => ({ text: "x".repeat(400) })) }),
    tools: [],
    onEvent: (event) => events.push(event),
  });
  const session = agent.createSession({ id: "s", scopeId: "c", limits: { compactAtTokens: 100, maxHistoryMessages: 100 } });
  for (let i = 0; i < 3; i += 1) await session.send({ messageId: `t${i}`, text: "y".repeat(400) });
  const finished = events.find((event) => event.type === EVENT_TYPES.COMPACTION_FINISHED);
  assert.ok(finished, "la compactación por tokens debe emitir eventos");
  assert.equal(finished.reason, "auto:compactAtTokens");
});

test("compactación: la manual avisa sin messageId (no hay turno)", async () => {
  const events = [];
  const agent = createAgent({ provider: createFakeProvider({ script }), tools: [], onEvent: (event) => events.push(event) });
  const session = agent.createSession({ id: "s", scopeId: "c", limits: { maxHistoryMessages: 10 } });
  for (let i = 0; i < 4; i += 1) await session.send({ messageId: `m${i}`, text: `mensaje ${i}` });
  events.length = 0;

  const stats = await session.compact({ reason: "manual" });
  const types = events.map((event) => event.type);
  assert.deepEqual(types, [EVENT_TYPES.COMPACTION_STARTED, EVENT_TYPES.COMPACTION_FINISHED]);
  assert.equal(events[0].reason, "manual");
  assert.equal(stats.dropped >= 0, true);
  assert.equal(events[0].messageId, undefined, "sin turno en curso no se inventa un messageId");
});

test("compactación: a través del runtime llega con scopeId", async () => {
  const events = [];
  const runtime = createRuntime({
    provider: createFakeProvider({ script }),
    tools: [],
    limits: { compactAtMessages: 4, maxHistoryMessages: 10 },
    hooks: { onEvent: (event) => events.push(event) },
  });
  for (let i = 0; i < 5; i += 1) await runtime.send({ scopeId: "chat-R", messageId: `m${i}`, text: `mensaje ${i}` });
  const finished = events.filter((event) => event.type === EVENT_TYPES.COMPACTION_FINISHED);
  assert.ok(finished.length > 0);
  for (const event of finished) assert.equal(event.scopeId, "chat-R");
});
