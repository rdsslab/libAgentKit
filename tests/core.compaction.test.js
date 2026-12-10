import test from "node:test";
import assert from "node:assert/strict";

import { compactHistory, deterministicSummary, carryForward, estimateMessagesTokens } from "../src/core/compaction.js";
import { createAgent } from "../src/core/session.js";
import { createFakeProvider } from "./helpers.js";

test("compaction: deterministic summary keeps roles and truncates honestly", () => {
  const summary = deterministicSummary([
    { role: "user", text: "¿Cuál es la capital de Francia y por qué?" },
    { role: "assistant", text: "París. " + "Detalle ".repeat(50) },
  ]);
  assert.match(summary, /\[user\] ¿Cuál es la capital/);
  assert.match(summary, /\[assistant\] París/);
  assert.ok(summary.length < 1000);
});

test("compaction: drops oldest, keeps the tail, carries objetivo/claves from the previous summary", async () => {
  const history = Array.from({ length: 10 }, (_, index) => ({ role: "user", text: `m${index} `.repeat(40), messageId: `m-${index}` }));
  const previous = {
    text: "OBJETIVO: conservar esto\n\nCLAVES:\n- clave-1\n\nCRONOLOGÍA:\n[user] texto viejo",
    from: 2,
  };
  const result = await compactHistory({ history, summary: previous, maxMessages: 4 });
  assert.equal(result.history.length, 4);
  assert.equal(result.stats.dropped, 6);
  assert.match(result.summary.text, /OBJETIVO: conservar esto/);
  assert.match(result.summary.text, /clave-1/);
  assert.doesNotMatch(result.summary.text, /texto viejo/);
  assert.equal(result.summary.from, 8);
  assert.equal(result.summary.derived, true);
});

test("compaction: never drops everything", async () => {
  const history = [{ role: "user", text: "único", messageId: "m-0" }];
  const result = await compactHistory({ history, maxMessages: 1 });
  assert.equal(result.dropped.length, 0);
});

test("compaction: injected summarizer replaces the flat summary", async () => {
  const history = Array.from({ length: 6 }, (_, index) => ({ role: "user", text: `mensaje ${index}`, messageId: `m-${index}` }));
  const result = await compactHistory({
    history,
    maxMessages: 2,
    summarizer: async (messages) => `resumen inyectado de ${messages.length} mensajes`,
  });
  assert.match(result.summary.text, /resumen inyectado de 4 mensajes/);
});

test("session: auto-compaction triggers by message count and emits a derived-summary warning", async () => {
  const provider = createFakeProvider({ script: [{ text: "ok", toolCalls: [] }] });
  const { createAgent: factory } = await import("../src/core/session.js");
  const agent = factory({ provider, tools: [], limits: { compactAtMessages: 3 } });
  const session = agent.createSession();
  for (let index = 0; index < 4; index += 1) {
    await session.send({ messageId: `u-${index}`, text: `pregunta ${index} con texto suficiente` });
  }
  const state = session.exportState();
  // Auto-compaction runs BEFORE each send, so one committed turn may exceed
  // the bound: history ≤ bound + one turn (2 entries).
  assert.ok(state.session.history.length <= 3 + 2, `history=${state.session.history.length}`);
  const lastSend = await session.send({ messageId: "u-last", text: "una más" });
  assert.ok(lastSend.warnings.some((w) => w.code === "SUMMARY_DERIVED"));
});

test("session: manual compact returns stats and frees dropped entries from active state", async () => {
  const provider = createFakeProvider({ script: [{ text: "ok", toolCalls: [] }] });
  const { createAgent: factory } = await import("../src/core/session.js");
  const agent = factory({ provider, tools: [] });
  const session = agent.createSession({ limits: { compactAtMessages: 4 } });
  for (let index = 0; index < 6; index += 1) {
    await session.send({ messageId: `u-${index}`, text: `mensaje ${index}` });
  }
  const stats = await session.compact({ reason: "manual" });
  // Auto-compaction already ran during the sends (compactAtMessages: 4), so
  // the manual pass starts from the bounded tail and drops two more entries.
  assert.equal(stats.before, 6);
  assert.equal(stats.after, 4);
  assert.equal(stats.dropped, 2);
});

test("compaction: summary stays bounded across many compactions (keeps tail)", async () => {
  let history = [];
  let summary = null;
  for (let i = 0; i < 6; i += 1) {
    history.push({ role: "user", text: `user-${i} ` + "x".repeat(300), messageId: `u-${i}` });
    history.push({ role: "assistant", text: `assistant-${i} ` + "y".repeat(300), messageId: `a-${i}` });
    const r = await compactHistory({ history, summary, maxMessages: 2, summaryMaxChars: 500 });
    history = r.history;
    summary = r.summary;
  }
  assert.ok(summary.text.length <= 500);
  // most recent dropped content should survive in the tail
  assert.match(summary.text, /assistant-4|user-5|assistant-5/);
  assert.doesNotMatch(summary.text, /user-0/);
});

test("session: redacting a compacted message does not resurrect it on the next compaction (B5)", async () => {
  const provider = createFakeProvider({ script: [{ text: "ok1" }, { text: "ok2" }, { text: "ok3" }, { text: "ok4" }] });
  const agent = createAgent({ provider, limits: { compactAtMessages: 2 } });
  const session = agent.createSession({ system: "sys" });
  await session.send({ messageId: "m1", text: "DATO: clave abc123" });
  await session.send({ messageId: "m2", text: "otra" });
  await session.send({ messageId: "m3", text: "mas" });
  await session.compact({ reason: "t" });

  const before = session.exportState();
  assert.ok(!before.session.history.some((m) => m.messageId === "m1"), "m1 ya fue compactado");
  assert.match(before.session.summary.text, /abc123/);

  assert.equal(session.markMessage("m1", { q: 1 }), true);
  await session.compact({ reason: "tras-redaccion" });
  const result = await session.send({ messageId: "m4", text: "sigue" });
  assert.ok(result.warnings.some((w) => w.code === "SUMMARY_REDACTED"));

  const sys = provider.calls.at(-1).messages.filter((m) => m.role === "system").map((m) => m.text).join("\n");
  assert.ok(!sys.includes("abc123"), "el texto redactado no debe reaparecer");
});

test("session: markMessage on an unknown id without a summary returns false (B5)", () => {
  const provider = createFakeProvider({ script: [{ text: "ok" }] });
  const agent = createAgent({ provider });
  const session = agent.createSession();
  assert.equal(session.markMessage("ghost", { q: 1 }), false);
});

test("compaction: empty drop caps an oversized existing summary", async () => {
  const history = [{ role: "user", text: "hola", messageId: "m1" }];
  const r = await compactHistory({ history, summary: { text: "A".repeat(1000), from: 2, derived: true }, maxMessages: 10, summaryMaxChars: 200 });
  assert.equal(r.dropped.length, 0);
  assert.ok(r.summary.text.length <= 200);
  assert.equal(r.summary.truncated, true);
});

test("compaction R-14: structured summary has OBJETIVO, CLAVES and CRONOLOGÍA", () => {
  const summary = deterministicSummary([
    { role: "user", text: "Necesito el reporte de ventas. Mira https://ejemplo.com/ventas y la ruta /data/reportes.csv" },
    { role: "assistant", text: "El total fue 1500 unidades y el id ABC-123." },
    { role: "user", text: "Nunca inventes datos, siempre cita la fuente." },
  ]);
  assert.match(summary, /OBJETIVO: Necesito el reporte de ventas/);
  assert.match(summary, /CLAVES:/);
  assert.match(summary, /https:\/\/ejemplo\.com\/ventas/);
  assert.match(summary, /\/data\/reportes\.csv/);
  assert.match(summary, /1500/);
  assert.match(summary, /Nunca inventes datos/);
  assert.match(summary, /CRONOLOGÍA \(antiguo→reciente; NO continúes esta lista\)/);
  assert.match(summary, /\[assistant\] El total fue 1500/);
});

test("compaction R-14: oversize cuts from the TOP and keeps the newest dropped message", () => {
  const messages = Array.from({ length: 8 }, (_, i) => ({ role: "user", text: `mensaje numero ${i} con texto suficiente para el resumen`, messageId: `m-${i}` }));
  const summary = deterministicSummary(messages, { maxChars: 220 });
  assert.ok(summary.length <= 220 + "…(mensajes antiguos del resumen omitidos — no continúes esta lista)\n".length);
  assert.ok(summary.includes("mensaje numero 7")); // most recent dropped message survives
  assert.ok(!summary.includes("mensaje numero 0")); // oldest is cut
});

test("compaction B19: el OBJETIVO original sobrevive a tres compactaciones", async () => {
  let summary = { text: deterministicSummary([{ role: "user", text: "OBJETIVO ORIGINAL: no lo pierdas nunca" }]), derived: true, from: 0 };
  let history = [];
  for (let i = 0; i < 3; i += 1) {
    history.push({ role: "user", text: `paso ${i}`, messageId: `u-${i}` });
    history.push({ role: "assistant", text: `respuesta ${i}`, messageId: `a-${i}` });
    const result = await compactHistory({ history, summary, maxMessages: 2, summaryMaxChars: 600 });
    history = result.history;
    summary = result.summary;
    assert.match(summary.text, /OBJETIVO ORIGINAL: no lo pierdas nunca/, `compactación ${i + 1}`);
  }
});

test("compaction B19: carryForward conserva OBJETIVO/CLAVES y descarta CRONOLOGÍA", () => {
  const previous = "OBJETIVO: construir el informe\n\nCLAVES:\n- id ABC-123\n- /data/ventas.csv\n\nCRONOLOGÍA (antiguo→reciente; NO continúes esta lista):\n[user] mensaje viejo";
  const carried = carryForward(previous, 500);
  assert.match(carried, /OBJETIVO: construir el informe/);
  assert.match(carried, /id ABC-123/);
  assert.match(carried, /\/data\/ventas\.csv/);
  assert.doesNotMatch(carried, /CRONOLOGÍA/);
  assert.doesNotMatch(carried, /mensaje viejo/);
});

test("compaction B19: el resumen nunca supera summaryMaxChars con arrastre", async () => {
  let history = [];
  let summary = null;
  for (let i = 0; i < 8; i += 1) {
    history.push({ role: "user", text: `OBJETIVO ${i} ` + "z".repeat(200), messageId: `u-${i}` });
    history.push({ role: "assistant", text: `respuesta ${i} ` + "w".repeat(200), messageId: `a-${i}` });
    const result = await compactHistory({ history, summary, maxMessages: 1, summaryMaxChars: 300 });
    history = result.history;
    summary = result.summary;
    assert.ok(summary.text.length <= 300, `compactación ${i + 1}: ${summary.text.length} chars`);
  }
});
