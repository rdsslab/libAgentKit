import test from "node:test";
import assert from "node:assert/strict";

import { createAgent } from "../src/core/session.js";
import { defineTool } from "../src/core/tools.js";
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
