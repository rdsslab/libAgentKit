/**
 * Issue #36: el subset send({ tools }) excluye en silencio `ask_user` del menú
 * del turno. `ask_user` es meta-tool de ACLARACIÓN (no tool de dominio): si está
 * registrada, el subset la incluye siempre. Opt-out: clarification:false (no la
 * registra). Regressiona la exención, que sea llamable a través del subset y el
 * opt-out.
 */
import test from "node:test";
import assert from "node:assert/strict";

import { createAgent } from "../src/core/session.js";
import { defineTool } from "../src/core/tools.js";
import { createFakeProvider } from "./helpers.js";

const echoTool = () => defineTool({
  name: "echo",
  description: "eco de prueba",
  parameters: { type: "object", properties: { value: { type: "string" } }, additionalProperties: false },
  output: "json",
  annotations: { readOnly: true },
  handler: async (args) => ({ echoed: args.value }),
});

test("#36: el subset send({ tools }) incluye ask_user aunque no esté en la lista", async () => {
  const provider = createFakeProvider({ script: [{ text: "ok", toolCalls: [] }] });
  const agent = createAgent({ provider, tools: [echoTool()] });
  const session = agent.createSession({ id: "s" });
  await session.send({ messageId: "u1", text: "hola", tools: ["echo"] });
  // Orden del registro: echo (tool del host) antes que ask_user (la registra la sesión).
  assert.deepEqual(provider.calls[0].tools, ["echo", "ask_user"]);
});

test("#36: ask_user es llamable a través del subset (el turno se pausa, no se rechaza)", async () => {
  const provider = createFakeProvider({
    script: [
      { text: "", toolCalls: [{ id: "c1", name: "ask_user", arguments: { text: "¿Cuál es tu ciudad?" } }] },
      { text: "listo", toolCalls: [] },
    ],
  });
  const agent = createAgent({ provider, tools: [echoTool()] });
  const session = agent.createSession({ id: "s" });
  const r = await session.send({ messageId: "u1", text: "hola", tools: ["echo"] });
  assert.equal(r.status, "needs_input", "ask_user debe ser llamable pese a no estar en el subset");
  const question = r.content.find((b) => b.type === "question");
  assert.equal(question?.text, "¿Cuál es tu ciudad?");
});

test("#36: clarification:false NO registra ask_user → el subset no lo añade (opt-out)", async () => {
  const provider = createFakeProvider({ script: [{ text: "ok", toolCalls: [] }] });
  const agent = createAgent({ provider, tools: [echoTool()], clarification: false });
  const session = agent.createSession({ id: "s" });
  await session.send({ messageId: "u1", text: "hola", tools: ["echo"] });
  assert.deepEqual(provider.calls[0].tools, ["echo"], "sin clarification no hay ask_user que exentar");
});

test("#36: si el subset ya incluye ask_user, no se duplica", async () => {
  const provider = createFakeProvider({ script: [{ text: "ok", toolCalls: [] }] });
  const agent = createAgent({ provider, tools: [echoTool()] });
  const session = agent.createSession({ id: "s" });
  await session.send({ messageId: "u1", text: "hola", tools: ["echo", "ask_user"] });
  const tools = provider.calls[0].tools;
  assert.deepEqual(tools, ["echo", "ask_user"]);
  assert.equal(tools.filter((t) => t === "ask_user").length, 1, "ask_user no debe duplicarse");
});
