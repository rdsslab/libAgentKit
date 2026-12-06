import test from "node:test";
import assert from "node:assert/strict";

import { compactHistory, deterministicSummary, estimateMessagesTokens } from "../src/core/compaction.js";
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

test("compaction: drops oldest, keeps the tail, merges previous summary", async () => {
  const history = Array.from({ length: 10 }, (_, index) => ({ role: "user", text: `m${index} `.repeat(40), messageId: `m-${index}` }));
  const result = await compactHistory({ history, summary: { text: "resumen previo", from: 2 }, maxMessages: 4 });
  assert.equal(result.history.length, 4);
  assert.equal(result.stats.dropped, 6);
  assert.match(result.summary.text, /resumen previo/);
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
