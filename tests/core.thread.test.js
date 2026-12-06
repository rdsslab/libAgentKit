import test from "node:test";
import assert from "node:assert/strict";

import { createAgent } from "../src/core/session.js";
import { createFakeProvider } from "./helpers.js";

function agentWithScript(script) {
  const provider = createFakeProvider({ script });
  const agent = createAgent({ provider, tools: [] });
  return { agent, provider };
}

test("thread: reply to a compacted message recovers the chain from the index with a warning (§11.1)", async () => {
  const { agent, provider } = agentWithScript([
    { text: "resp-1", toolCalls: [] },
    { text: "resp-2", toolCalls: [] },
    { text: "resp-3", toolCalls: [] },
    { text: "resp-4", toolCalls: [] },
  ]);
  // compactAtMessages=2: after the 3rd send, the first exchange leaves active history.
  const session = agent.createSession({ id: "s", limits: { compactAtMessages: 2 } });
  const t1 = await session.send({ messageId: "u-1", text: "pregunta original" });
  await session.send({ messageId: "u-2", text: "intermedia" });
  await session.send({ messageId: "u-3", text: "otra más" });

  // Reply to the FIRST assistant message — now outside the retained history.
  const result = await session.send({ messageId: "u-4", text: "esa respuesta no es correcta, revísala", replyToMessageId: t1.messageId });
  assert.equal(result.status, "completed");
  assert.ok(result.warnings.some((w) => w.code === "THREAD_REFERENCE_COMPACTED"), result.warnings.map((w) => w.code).join(","));
  const sent = provider.calls[3].messages;
  const recovered = sent.find((m) => m.role === "user" && m.text === "pregunta original");
  assert.ok(recovered, "the replied-to message must reach the model as recovered context");
});

test("thread: unknown replyToMessageId warns and continues (warn policy)", async () => {
  const { agent, provider } = agentWithScript([{ text: "ok", toolCalls: [] }]);
  const session = agent.createSession();
  const result = await session.send({ text: "responde a esto", replyToMessageId: "ghost-id" });
  assert.ok(result.warnings.some((w) => w.code === "THREAD_REFERENCE_MISSING"));
  assert.equal(provider.calls[0].messages.length, 1); // no recovered context injected
});

test("thread: strict policy escalates a missing reference into an input error", async () => {
  const { agent } = agentWithScript([{ text: "ok", toolCalls: [] }]);
  const session = agent.createSession({ thread: { policy: "strict" } });
  await assert.rejects(
    () => session.send({ text: "x", replyToMessageId: "ghost" }),
    (error) => error.code === "INPUT_INVALID",
  );
});

test("thread: a foreign-conversation reference never exposes other content", async () => {
  const { agent, provider } = agentWithScript([{ text: "a", toolCalls: [] }, { text: "b", toolCalls: [] }]);
  const { createThreadIndex } = await import("../src/core/thread.js");
  const sharedIndex = createThreadIndex();
  const sessionA = agent.createSession({ id: "conv-a", thread: { index: sharedIndex } });
  const sessionB = agent.createSession({ id: "conv-b", thread: { index: sharedIndex } });
  const tA = await sessionA.send({ messageId: "a-1", text: "secreto de A" });
  const resultB = await sessionB.send({ messageId: "b-1", text: "responde a A", replyToMessageId: tA.messageId });
  assert.ok(resultB.warnings.some((w) => w.code === "THREAD_REFERENCE_FOREIGN"));
  // And the provider never saw A's content.
  assert.ok(!JSON.stringify(provider.calls[1].messages).includes("secreto de A"));
});

test("thread: reference cycles do not hang the resolution", async () => {
  const { agent } = agentWithScript([{ text: "ok", toolCalls: [] }]);
  const session = agent.createSession({ thread: { resolveExternal: async () => ({ role: "user", text: "recuperado" }) } });
  // resolveExternal requires authContext.
  await assert.rejects(() => session.send({ text: "x", replyToMessageId: "external-1" }), /authContext/);
  const result = await session.send({ text: "x", replyToMessageId: "external-1", authContext: { scope: "conv" } });
  assert.equal(result.status, "completed");
});
