import test from "node:test";
import assert from "node:assert/strict";

import { createAgent } from "../src/core/session.js";
import { createRuntime } from "../src/runtime/runtime.js";
import { createFakeProvider } from "./helpers.js";

/**
 * Issue #30 (hilos nativos): send({ threadId }) con base de contexto compartida
 * + overlay por hilo, y threadClose(threadId) como ciclo de vida. threadId es un
 * string opaco (el host mapea message_thread_id ?? raíz-de-la-cadena ??
 * principal). threadId ausente = comportamiento 1.21.0 exacto.
 */

const provider = (script) => createFakeProvider({ script: script ?? [{ text: "ok" }] });
const textBlock = (envelope) => envelope.content.find((b) => b.type === "text")?.text ?? "";
const threadNote = (call) => call.messages.find((m) => m.role === "system" && /THREAD: this conversation belongs to thread/.test(m.text ?? ""));

// ---------------------------------------------------------------------------
// Compatibilidad: threadId ausente = histórico
// ---------------------------------------------------------------------------

test("#30: sin threadId no hay nota de hilo ni overlays (comportamiento 1.21.0)", async () => {
  const prov = provider();
  const agent = createAgent({ provider: prov, tools: [] });
  const session = agent.createSession({ id: "s" });
  await session.send({ messageId: "u1", text: "hola" });
  assert.ok(!threadNote(prov.calls[0]), "sin nota de hilo");
  const state = session.exportState();
  assert.ok(!state.session.threads, "sin overlays en el estado");
});

// ---------------------------------------------------------------------------
// Commit al overlay + aislamiento entre hilos
// ---------------------------------------------------------------------------

test("#30: el turno con threadId commitea al overlay, la base no se toca", async () => {
  const prov = provider();
  const agent = createAgent({ provider: prov, tools: [] });
  const session = agent.createSession({ id: "s" });
  await session.send({ messageId: "u1", text: "mensaje principal" }); // base
  await session.send({ messageId: "u2", text: "hilo A", threadId: "A" });
  const state = session.exportState();
  assert.equal(state.session.history.length, 2, "la base solo tiene el turno principal");
  assert.ok(state.session.threads?.A, "el hilo A existe en el estado");
  assert.equal(state.session.threads.A.entries.length, 2, "user+assistant del hilo A");
  assert.ok(!state.session.threads.B, "el hilo B no se creó");
});

test("#30: un hilo NO ve los mensajes crudos de OTRO hilo (aislamiento)", async () => {
  const prov = provider([{ text: "base" }, { text: "resp A" }, { text: "resp B" }, { text: "resp C" }]);
  const agent = createAgent({ provider: prov, tools: [] });
  const session = agent.createSession({ id: "s" });
  await session.send({ messageId: "u1", text: "base compartida" });
  await session.send({ messageId: "u2", text: "tema A", threadId: "A" });
  await session.send({ messageId: "u3", text: "tema B", threadId: "B" });
  // Turno en el hilo C: no debe ver los crudos de A ni de B.
  await session.send({ messageId: "u4", text: "tema C", threadId: "C" });
  const callC = prov.calls[3];
  const allText = callC.messages.map((m) => m.text ?? "").join("\n");
  assert.ok(!/tema A/.test(allText), "el hilo C no ve los crudos de A");
  assert.ok(!/tema B/.test(allText), "el hilo C no ve los crudos de B");
  assert.ok(/tema C|base compartida/.test(allText), "ve su propio hilo y/o la base");
});

test("#30: un hilo SÍ ve la base (cruda si no hay resumen — es el fondo compartido)", async () => {
  const prov = provider([{ text: "base" }, { text: "resp hilo" }]);
  const agent = createAgent({ provider: prov, tools: [] });
  const session = agent.createSession({ id: "s" });
  await session.send({ messageId: "u1", text: "recordad que el proyecto es X" });
  await session.send({ messageId: "u2", text: "¿de qué hablamos?", threadId: "A" });
  const callA = prov.calls[1];
  const allText = callA.messages.map((m) => m.text ?? "").join("\n");
  assert.ok(/proyecto es X/.test(allText), "la base (sin resumen aún) entra cruda en el hilo");
});

test("#30: con resumen de base, el hilo ve la base COMO RESUMEN (no cruda)", async () => {
  const prov = provider([{ text: "resp hilo" }]);
  const agent = createAgent({ provider: prov, tools: [] });
  // Sesión con base ya compactada (resumen presente): el hilo ve el resumen.
  const session = agent.createSession({
    id: "s",
    history: [{ messageId: "b1", role: "user", text: "el usuario pidió un informe", attachments: [] }],
    summary: { text: "OBJETIVO: el usuario pidió un informe sobre el clima.", derived: true },
  });
  await session.send({ messageId: "u1", text: "¿qué pedí?", threadId: "A" });
  const call = prov.calls[0];
  const allText = call.messages.map((m) => m.text ?? "").join("\n");
  assert.ok(/informe sobre el clima/.test(allText), "el resumen de base entra");
  // La base cruda (b1) NO debe entrar como mensaje crudo cuando hay resumen.
  const rawUserBase = call.messages.some((m) => m.role === "user" && /pidió un informe/.test(m.text ?? ""));
  assert.equal(rawUserBase, false, "la base cruda no se duplica cuando hay resumen");
});

// ---------------------------------------------------------------------------
// Nota de hilo + orden con la nota de idioma
// ---------------------------------------------------------------------------

test("#30: la nota de hilo se inyecta y va ANTES que la nota de idioma", async () => {
  const prov = provider();
  const agent = createAgent({ provider: prov, tools: [] });
  const session = agent.createSession({ id: "s" });
  await session.send({ messageId: "u1", text: "hilo", threadId: "topic-42", language: "es" });
  const call = prov.calls[0];
  const note = threadNote(call);
  assert.ok(note, "nota de hilo presente");
  assert.match(note.text, /thread "topic-42"/);
  const langIdx = call.messages.findLastIndex((m) => m.role === "system" && /ENTIRE reply in Spanish/.test(m.text ?? ""));
  const noteIdx = call.messages.indexOf(note);
  assert.ok(noteIdx < langIdx, "la nota de hilo va antes que la de idioma (que queda última)");
});

// ---------------------------------------------------------------------------
// threadClose
// ---------------------------------------------------------------------------

test("#30: threadClose pliega el hilo en la base y libera sus crudos", async () => {
  const prov = provider();
  const agent = createAgent({ provider: prov, tools: [] });
  const session = agent.createSession({ id: "s" });
  await session.send({ messageId: "u1", text: "hablemos del proyecto X", threadId: "A" });
  const before = session.exportState();
  assert.equal(before.session.threads.A.entries.length, 2);

  const result = session.threadClose("A");
  assert.equal(result.threadId, "A");
  assert.equal(result.folded, true, "hubo contenido que plegar");
  assert.equal(result.droppedEntries, 2, "los 2 crudos se descartaron");

  const after = session.exportState();
  assert.ok(!after.session.threads?.A, "el hilo ya no existe");
  assert.ok(after.session.summary?.text, "la base tiene resumen");
  assert.match(after.session.summary.text, /Closed thread "A"/, "el plegado queda marcado");
  assert.match(after.session.summary.text, /proyecto X|Closed thread/, "el contenido del hilo se plegó");
});

test("#30: threadClose emite THREAD_CLOSED", async () => {
  const prov = provider();
  const events = [];
  const agent = createAgent({ provider: prov, tools: [], onEvent: (e) => events.push(e) });
  const session = agent.createSession({ id: "s" });
  await session.send({ messageId: "u1", text: "hilo B", threadId: "B" });
  session.threadClose("B");
  const ev = events.find((e) => e.type === "thread.closed");
  assert.ok(ev, "evento thread.closed emitido");
  assert.equal(ev.threadId, "B");
  assert.equal(ev.droppedEntries, 2);
});

test("#30: threadClose sobre hilo inexistente → INPUT_INVALID", () => {
  const agent = createAgent({ provider: provider(), tools: [] });
  const session = agent.createSession({ id: "s" });
  assert.throws(() => session.threadClose("nope"), /does not exist/);
});

test("#30: threadClose devuelve la forma { threadId, folded, droppedEntries, summaryChars }", async () => {
  const agent = createAgent({ provider: provider(), tools: [] });
  const session = agent.createSession({ id: "s" });
  await session.send({ messageId: "u1", text: "hilo", threadId: "V" });
  const result = session.threadClose("V");
  assert.equal(result.threadId, "V");
  assert.equal(typeof result.folded, "boolean");
  assert.ok(Number.isInteger(result.droppedEntries));
  assert.ok(Number.isInteger(result.summaryChars));
});

// ---------------------------------------------------------------------------
// Compactación por hilo
// ---------------------------------------------------------------------------

test("#30: el overlay del hilo compacta con maxHistoryMessages bajo", async () => {
  const prov = provider([{ text: "r1" }, { text: "r2" }, { text: "r3" }]);
  const agent = createAgent({ provider: prov, tools: [], limits: { maxHistoryMessages: 2 } });
  const session = agent.createSession({ id: "s" });
  await session.send({ messageId: "u1", text: "t1", threadId: "A" }); // 2 entries
  await session.send({ messageId: "u2", text: "t2", threadId: "A" }); // 4 entries
  await session.send({ messageId: "u3", text: "t3", threadId: "A" }); // autoCompactThread dispara
  const state = session.exportState();
  const thread = state.session.threads.A;
  assert.ok(thread.summary?.text, "el hilo desarrolló resumen");
  assert.ok(thread.entries.length < 4, "los crudos del hilo se recortaron");
});

// ---------------------------------------------------------------------------
// Persistencia: export/import round-trip
// ---------------------------------------------------------------------------

test("#30: exportState/importState conserva los hilos", async () => {
  const prov = provider();
  const agent = createAgent({ provider: prov, tools: [] });
  const session = agent.createSession({ id: "s" });
  await session.send({ messageId: "u1", text: "base" });
  await session.send({ messageId: "u2", text: "hilo A", threadId: "A" });
  await session.send({ messageId: "u3", text: "hilo B", threadId: "B" });
  const state = session.exportState();
  assert.ok(state.session.threads.A && state.session.threads.B);

  // Reimportar en una sesión nueva.
  const prov2 = provider([{ text: "resp" }]);
  const agent2 = createAgent({ provider: prov2, tools: [] });
  const session2 = agent2.createSession({ id: "s", state });
  const state2 = session2.exportState();
  assert.ok(state2.session.threads.A, "el hilo A sobrevive al round-trip");
  assert.ok(state2.session.threads.B, "el hilo B sobrevive al round-trip");
  assert.equal(state2.session.threads.A.entries.length, state.session.threads.A.entries.length);
});

test("#30: un estado viejo (sin threads) se importa como sesión plana", async () => {
  const state = {
    version: 2,
    kind: "agentkit.session-state",
    session: {
      id: "s",
      history: [{ messageId: "u1", role: "user", text: "hola", at: new Date().toISOString() }],
      toolNames: [],
      limits: {},
    },
  };
  const agent = createAgent({ provider: provider(), tools: [] });
  const session = agent.createSession({ id: "s", state });
  const exported = session.exportState();
  assert.ok(!exported.session.threads, "sin hilos: el estado no los añade");
});

// ---------------------------------------------------------------------------
// Validación + runtime
// ---------------------------------------------------------------------------

test("#30: threadId inválido → INPUT_INVALID", async () => {
  const agent = createAgent({ provider: provider(), tools: [] });
  const session = agent.createSession({ id: "s" });
  await assert.rejects(() => session.send({ messageId: "u1", text: "x", threadId: "" }), /threadId/);
  await assert.rejects(() => session.send({ messageId: "u2", text: "x", threadId: 42 }), /threadId/);
});

test("#30: el runtime atraviesa threadId y expone threadClose", async () => {
  const prov = provider([{ text: "r1" }, { text: "r2" }]);
  const runtime = createRuntime({ provider: prov, tools: [] });
  try {
    await runtime.send({ scopeId: "s", messageId: "u1", text: "hilo", threadId: "A" });
    assert.ok(threadNote(prov.calls[0]), "la nota de hilo viaja vía runtime");
    const result = await runtime.threadClose("s", "A");
    assert.equal(result.threadId, "A");
    assert.equal(result.droppedEntries, 2);
    await assert.rejects(() => runtime.threadClose("s", "A"), /does not exist/);
  } finally {
    await runtime.close();
  }
});

test("#30: hilos paralelos conviven (varios topics de un mismo scope)", async () => {
  const prov = provider([{ text: "a" }, { text: "b" }, { text: "c" }, { text: "d" }]);
  const agent = createAgent({ provider: prov, tools: [] });
  const session = agent.createSession({ id: "s" });
  await session.send({ messageId: "u1", text: "topic 1", threadId: "t1" });
  await session.send({ messageId: "u2", text: "topic 2", threadId: "t2" });
  await session.send({ messageId: "u3", text: "topic 1 otra vez", threadId: "t1" });
  const state = session.exportState();
  assert.equal(state.session.threads.t1.entries.length, 4, "t1 acumula sus 2 turnos");
  assert.equal(state.session.threads.t2.entries.length, 2, "t2 sigue aislado");
});