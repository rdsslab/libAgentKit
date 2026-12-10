import test from "node:test";
import assert from "node:assert/strict";

import { createAgent } from "../src/core/session.js";
import { defineTool } from "../src/core/tools.js";
import { estimateMessagesTokens } from "../src/core/compaction.js";
import { createFakeProvider } from "./helpers.js";

test("budget: large tool result is truncated (head+tail) and marked", async () => {
  const big = defineTool({
    name: "big",
    description: "returns big text",
    parameters: { type: "object", properties: {} },
    handler: async () => "A".repeat(2000) + "MIDDLE" + "B".repeat(2000),
  });
  const provider = createFakeProvider({
    script: [
      { toolCalls: [{ name: "big", arguments: {} }] },
      { text: "listo" },
    ],
  });
  const agent = createAgent({ provider, tools: [big], limits: { maxToolResultBytes: 500, maxToolResultChars: 500 } });
  const session = agent.createSession();
  const out = await session.send({ text: "hazlo" });
  assert.equal(out.status, "completed");
  assert.equal(out.toolExecutions[0].truncated, true);
  const toolMsg = provider.calls[1].messages.find((m) => m.role === "tool");
  assert.ok(toolMsg.text.length <= 500);
  assert.match(toolMsg.text, /\[truncated\]/);
  assert.ok(toolMsg.text.startsWith("AAAA"));
  assert.ok(toolMsg.text.endsWith("BBBB"));
});

test("budget: per-turn tool result total is capped", async () => {
  const big = defineTool({
    name: "big",
    description: "returns big text",
    parameters: { type: "object", properties: {} },
    handler: async () => "X".repeat(800),
  });
  const provider = createFakeProvider({
    script: [
      { toolCalls: [
        { name: "big", arguments: {} },
        { name: "big", arguments: {} },
        { name: "big", arguments: {} },
      ] },
      { text: "ok" },
    ],
  });
  const agent = createAgent({ provider, tools: [big], limits: { maxToolResultBytes: 2000, maxToolResultChars: 2000, maxTurnToolChars: 1000 } });
  const session = agent.createSession();
  const out = await session.send({ text: "hazlo" });
  const toolMsgs = provider.calls[1].messages.filter((m) => m.role === "tool");
  const total = toolMsgs.reduce((n, m) => n + m.text.length, 0);
  assert.ok(total <= 1000);
  assert.ok(toolMsgs.some((m) => m.text.includes("old tool result released")));
  assert.ok(!toolMsgs.some((m) => m.text.includes("resultado antiguo")));
  assert.equal(out.status, "completed");
});

test("budget: CONTEXT_TRUNCATED_SUSPECTED warning when prompt_eval_count is near numCtx", async () => {
  const provider = createFakeProvider({
    script: [{ text: "ok", usage: { inputTokens: 3900, outputTokens: 10 } }],
  });
  const agent = createAgent({ provider, tools: [], context: { numCtx: 4096, numPredict: 256 } });
  const session = agent.createSession();
  const out = await session.send({ text: "hola" });
  assert.ok(out.warnings.some((w) => w.code === "CONTEXT_TRUNCATED_SUSPECTED"));
});

test("budget: auto-compaction activates from derived budget when numCtx is known", async () => {
  const provider = createFakeProvider({
    script: Array.from({ length: 6 }, () => ({ text: "ok" })),
  });
  const agent = createAgent({ provider, tools: [], context: { numCtx: 256, numPredict: 64 } }); // tiny usable budget
  const session = agent.createSession();
  for (let i = 0; i < 4; i++) {
    await session.send({ messageId: `u-${i}`, text: `mensaje ${i} con contenido suficiente para presupuesto` });
  }
  const out = await session.send({ messageId: "u-last", text: "ultimo mensaje" });
  // Either compacted or warned via summary; at least compaction should have happened
  const state = session.exportState();
  assert.ok(state.session.summary || state.session.history.length < 10);
});

test("budget: con un modelo de 32k servido a num_ctx 4096 el presupuesto no se dispara a 12k tokens", async () => {
  // Ollama devuelve context_length = ventana MÁXIMA del modelo; el request va con
  // num_ctx 4096. Antes el presupuesto se calculaba con 32768 y se enviaban ~12k
  // tokens sin compactar: el servidor truncaba en silencio y se perdía el system.
  const provider = createFakeProvider({
    script: [{ text: "ok" }],
    capabilities: { contextWindow: 32768 },
  });
  provider.options = Object.freeze({ num_ctx: 4096 });
  const agent = createAgent({ provider });
  const session = agent.createSession();
  const long = "x".repeat(6000); // ≈1500 tokens por turno
  let maxSent = 0;
  const warnings = new Set();
  for (let i = 0; i < 8; i += 1) {
    const envelope = await session.send({ text: `${i} ${long}` });
    for (const w of envelope.warnings ?? []) warnings.add(w.code);
    maxSent = Math.max(maxSent, estimateMessagesTokens(provider.calls.at(-1).messages));
  }
  assert.ok(maxSent <= 4096, `no debe superar num_ctx del servidor (envió ${maxSent})`);
  assert.ok(warnings.has("SUMMARY_DERIVED"), "debe compactar antes de pasarse");
});

test("budget: sin ninguna fuente de ventana se avisa CONTEXT_UNKNOWN una sola vez", async () => {
  const provider = createFakeProvider({ script: [{ text: "ok" }] });
  const agent = createAgent({ provider });
  const session = agent.createSession();

  const first = await session.send({ text: "uno" });
  assert.ok((first.warnings ?? []).some((w) => w.code === "CONTEXT_UNKNOWN"), "el primer turno avisa");

  const second = await session.send({ text: "dos" });
  assert.ok(!(second.warnings ?? []).some((w) => w.code === "CONTEXT_UNKNOWN"), "no se repite en cada turno");
});

test("budget: context.numCtx explícito silencia CONTEXT_UNKNOWN", async () => {
  const provider = createFakeProvider({ script: [{ text: "ok" }] });
  const agent = createAgent({ provider, context: { numCtx: 8192 } });
  const out = await agent.createSession().send({ text: "uno" });
  assert.ok(!(out.warnings ?? []).some((w) => w.code === "CONTEXT_UNKNOWN"));
});
