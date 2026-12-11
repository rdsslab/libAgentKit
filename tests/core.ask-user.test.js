import test from "node:test";
import assert from "node:assert/strict";

import { createAgent } from "../src/core/session.js";
import { defineTool, AskUserSignal } from "../src/core/tools.js";
import { AskUserSignal as SignalFromAskUserModule, createAskUserTool } from "../src/core/ask-user.js";
import { createFakeProvider } from "./helpers.js";

/**
 * `ctx.askUser` para cualquier tool.
 *
 * Antes solo la tool integrada `ask_user` podía pausar el turno: la señal vivía
 * dentro de su módulo y no se exportaba, así que una tool propia que necesitaba
 * un dato (cotizar un envío sin país) no tenía forma pública de preguntarlo.
 * Ahora la señal se exporta y cada handler la recibe lista como `ctx.askUser`.
 */

const toolQuePregunta = (capture = {}) => defineTool({
  name: "cotizar",
  description: "cotiza; pregunta el país si falta",
  parameters: {
    type: "object",
    properties: { pais: { type: "string" } },
    additionalProperties: false,
  },
  output: "json",
  annotations: { readOnly: true },
  handler: async (args, ctx) => {
    capture.tieneAskUser = typeof ctx.askUser === "function";
    if (!args.pais) {
      const respuesta = await ctx.askUser({ text: "¿A qué país?", options: ["Ecuador", "Perú"] });
      return { pais: respuesta?.text ?? "(sin respuesta)", cotizado: true };
    }
    return { pais: args.pais, cotizado: true };
  },
});

test("ask_user: la señal es la misma clase desde los dos módulos", () => {
  assert.equal(AskUserSignal, SignalFromAskUserModule);
  const signal = new AskUserSignal({ text: "¿?" });
  assert.equal(signal.name, "AskUserSignal");
  assert.deepEqual(signal.args, { text: "¿?" });
});

test("ask_user: una tool propia puede pausar el turno con ctx.askUser", async () => {
  const capture = {};
  const provider = createFakeProvider({
    script: [{ toolCalls: [{ id: "c1", name: "cotizar", arguments: {} }] }, { text: "listo" }],
  });
  const session = createAgent({ provider, tools: [toolQuePregunta(capture)] }).createSession({ id: "s", scopeId: "c" });
  const envelope = await session.send({ messageId: "u-1", text: "cotiza" });

  assert.equal(capture.tieneAskUser, true, "el handler debe recibir ctx.askUser");
  assert.equal(envelope.status, "needs_input");
  const question = envelope.content.find((block) => block.type === "question");
  assert.equal(question?.text, "¿A qué país?");
  assert.deepEqual(question?.options, ["Ecuador", "Perú"]);
});

test("ask_user: el turno se reanuda y la tool termina con la respuesta", async () => {
  const provider = createFakeProvider({
    script: [{ toolCalls: [{ id: "c1", name: "cotizar", arguments: {} }] }, { text: "listo" }],
  });
  const session = createAgent({ provider, tools: [toolQuePregunta()] }).createSession({ id: "s", scopeId: "c" });
  const pausado = await session.send({ messageId: "u-1", text: "cotiza" });
  const question = pausado.content.find((block) => block.type === "question");

  const reanudado = await session.send({
    messageId: "u-2",
    text: "A Ecuador",
    replyToMessageId: question.questionId,
  });
  assert.equal(reanudado.status, "completed");
  assert.equal(reanudado.inReplyTo, "u-2");
});

test("ask_user: lanzar la señal a mano también funciona", async () => {
  const manual = defineTool({
    name: "manual",
    description: "pregunta lanzando la señal",
    parameters: { type: "object", properties: {}, additionalProperties: false },
    output: "text",
    handler: async () => { throw new AskUserSignal({ text: "¿y ahora?" }); },
  });
  const provider = createFakeProvider({ script: [{ toolCalls: [{ id: "c1", name: "manual", arguments: {} }] }] });
  const session = createAgent({ provider, tools: [manual] }).createSession({ id: "s" });
  const envelope = await session.send({ messageId: "u-1", text: "hazlo" });
  assert.equal(envelope.status, "needs_input");
  assert.equal(envelope.content.find((block) => block.type === "question")?.text, "¿y ahora?");
});

test("ask_user: registrarla a mano da un error que explica por qué", () => {
  const agent = createAgent({ provider: createFakeProvider({ script: [] }), tools: [] });
  assert.throws(
    () => agent.createSession({ id: "s", tools: [createAskUserTool()] }),
    (error) => {
      assert.match(String(error.message), /duplicate tool name: ask_user/);
      assert.match(String(error.message), /clarification: false/);
      return true;
    },
  );
});
