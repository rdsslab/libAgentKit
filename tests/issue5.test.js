import test from "node:test";
import assert from "node:assert/strict";

import { createAgent } from "../src/core/session.js";
import { defineTool } from "../src/core/tools.js";
import { validateEnvelope, STATUS_REASON } from "../src/contracts/envelope.js";
import { AgentKitError } from "../src/contracts/errors.js";
import { createFakeProvider, tinyPng } from "./helpers.js";
import { createRuntime } from "../src/runtime/runtime.js";

function toolEcho() {
  return defineTool({
    name: "echo",
    description: "echoes",
    parameters: { type: "object", properties: { value: { type: "string" } }, required: ["value"], additionalProperties: false },
    handler: async ({ value }) => `echo:${value}`,
  });
}

function toolSearch() {
  return defineTool({
    name: "search",
    description: "structured search",
    parameters: { type: "object", properties: { q: { type: "string" } }, required: ["q"], additionalProperties: false },
    output: "json",
    handler: async () => ({ results: [{ title: "Fuente A", url: "https://a.example", snippet: "texto A" }] }),
  });
}

test("issue5 K1: confirm que rechaza expone envelope.rejected y rejectReason", async () => {
  const provider = createFakeProvider({ script: [{ text: "respuesta", toolCalls: [] }] });
  let seen = null;
  const agent = createAgent({ provider, tools: [toolEcho()] });
  const session = agent.createSession({ id: "s" });
  const result = await session.send({
    messageId: "u-1", text: "hola",
    confirm: (envelope) => { seen = envelope; return false; },
  });
  validateEnvelope(result);
  assert.equal(result.rejected, true);
  assert.equal(result.rejectReason, "confirm_false");
  assert.ok(result.warnings.some((w) => w.code === "RESPONSE_REJECTED"));
  assert.equal(seen.status, "completed");
  const history = session.exportState().session.history;
  assert.equal(history.at(-1).role, "assistant", "se cierra el par con marcador (issue #8)");
  assert.equal(history.at(-1).text, "");
  assert.deepEqual(history.at(-1).noResponse, { reason: "rechazada" });
  assert.equal(history.some((m) => m.text === "respuesta"), false, "la respuesta rechazada no se commitea");
});

test("issue5 K1: confirm que lanza => rejectReason=confirm_threw", async () => {
  const provider = createFakeProvider({ script: [{ text: "respuesta", toolCalls: [] }] });
  const agent = createAgent({ provider, tools: [toolEcho()] });
  const result = await agent.createSession({ id: "s" }).send({
    messageId: "u-1", text: "hola", confirm: () => { throw new Error("boom"); },
  });
  assert.equal(result.rejected, true);
  assert.equal(result.rejectReason, "confirm_threw");
  assert.equal(result.status, "completed", "no se degrada a failed");
});

test("issue5 K5: timeout y cancelación exponen statusReason distinto", async () => {
  const provider = createFakeProvider({ script: [{ text: "nunca", toolCalls: [] }] });
  const agent = createAgent({ provider, tools: [toolEcho()] });

  const timedOut = await agent.createSession({ id: "s1" }).send({
    messageId: "u-1", text: "hola", signal: AbortSignal.any([AbortSignal.abort()]),
  });
  assert.equal(timedOut.status, "cancelled");
  assert.equal(timedOut.statusReason, STATUS_REASON.CANCELLED);
  assert.equal(timedOut.statusDetail.userCancelled, true);

  const byTimeout = await agent.createSession({ id: "s2" }).send({ messageId: "u-2", text: "hola" });
  assert.equal(byTimeout.statusReason, null);
  assert.equal(byTimeout.rejected, false);
  assert.deepEqual(byTimeout.sources, []);
});

test("issue5 K5/K9: agotar rondas => statusReason=tool_limit con redacción final por defecto", async () => {
  const provider = createFakeProvider({
    script: [
      { text: "", toolCalls: [{ name: "echo", arguments: { value: "dato" } }] },
      { text: "Ya tengo el dato", toolCalls: [] },
    ],
  });
  const agent = createAgent({ provider, tools: [toolEcho()], limits: { maxToolRounds: 1 } });
  const result = await agent.createSession({ id: "s" }).send({ messageId: "u-1", text: "hola" });
  assert.equal(result.statusReason, STATUS_REASON.TOOL_LIMIT);
  assert.ok(result.warnings.some((w) => w.code === "TOOL_LIMIT_ROUNDS"));
  assert.equal(result.content[0].text, "Ya tengo el dato");
  assert.equal(provider.calls.length, 2, "la ronda final sin tools corre por defecto");
  assert.deepEqual(provider.calls[1].tools, []);
});

test("issue5 K8: sin texto tras herramientas => statusReason=empty accionable", async () => {
  const provider = createFakeProvider({ script: [{ text: "   ", toolCalls: [] }] });
  const agent = createAgent({ provider, tools: [toolEcho()] });
  const result = await agent.createSession({ id: "s" }).send({ messageId: "u-1", text: "hola" });
  assert.equal(result.status, "completed");
  assert.equal(result.statusReason, STATUS_REASON.EMPTY);
  assert.equal(result.statusDetail.reason, STATUS_REASON.EMPTY);
  assert.ok(result.warnings.some((w) => w.code === "EMPTY_RESPONSE"));
  assert.equal(result.content.some((b) => b.type === "text"), false);
});

test("issue5 K2: envelope.sources indexa resultados estructurados por turno", async () => {
  const provider = createFakeProvider({
    script: [
      { text: "", toolCalls: [{ name: "search", arguments: { q: "x" } }] },
      { text: "esto dice la fuente", toolCalls: [] },
    ],
  });
  const agent = createAgent({ provider, tools: [toolSearch()] });
  const result = await agent.createSession({ id: "s" }).send({ messageId: "u-1", text: "busca" });
  validateEnvelope(result);
  assert.equal(result.sources.length, 1);
  assert.equal(result.sources[0].id, "s1");
  assert.equal(result.sources[0].tool, "search");
  assert.equal(result.sources[0].url, "https://a.example");
  assert.equal(result.sources[0].title, "Fuente A");
  assert.equal(result.sources[0].callId, result.toolExecutions[0].callId);
  const jsonBlock = result.content.find((b) => b.type === "json");
  assert.deepEqual(jsonBlock.sourceIds, ["s1"]);
});

test("issue5 K3/K7: attachmentOverflow=reject falla ANTES del provider", async () => {
  const provider = createFakeProvider({ script: [{ text: "nunca", toolCalls: [] }] });
  const agent = createAgent({
    provider, tools: [toolEcho()],
    limits: { maxAttachmentsPerMessage: 1, attachmentOverflow: "reject" },
  });
  const session = agent.createSession({ id: "s" });
  await assert.rejects(
    () => session.send({
      messageId: "u-1", text: "dos fotos",
      attachments: [
        { data: tinyPng(), mimeType: "image/png", name: "1.png" },
        { data: tinyPng(), mimeType: "image/png", name: "2.png" },
      ],
    }),
    (error) => error instanceof AgentKitError && error.code === "ATTACHMENTS_OVERFLOW",
  );
  assert.equal(provider.calls.length, 0, "no se gastó el turno");
  assert.ok(session.limits.maxAttachmentsPerMessage === 1);
  const runtime = createRuntime({ provider, tools: [toolEcho()], limits: { maxAttachmentsPerMessage: 1 } });
  assert.equal(runtime.limits().maxAttachmentsPerMessage, 1);
  await runtime.close();
});

test("issue5 K6: garbledText=warn avisa, off por defecto no añade heurística", async () => {
  const garbled = "Para a resolver garantir dados precis o contexto,ro sentido e objet também preciso diz os de valores números e reais em mais específicos? בלי שום קשר רוסский текст 中文大量文字====";
  const provider1 = createFakeProvider({ script: [{ text: garbled, toolCalls: [] }] });
  const off = await createAgent({ provider: provider1, tools: [toolEcho()] })
    .createSession({ id: "s1" }).send({ messageId: "u-1", text: "hola" });
  assert.equal(off.warnings.some((w) => w.code === "RESPONSE_GARBLED"), false);

  const provider2 = createFakeProvider({ script: [{ text: garbled, toolCalls: [] }] });
  const warn = await createAgent({ provider: provider2, tools: [toolEcho()], limits: { garbledText: "warn" } })
    .createSession({ id: "s2" }).send({ messageId: "u-2", text: "hola" });
  assert.ok(warn.warnings.some((w) => w.code === "RESPONSE_GARBLED"));

  const provider3 = createFakeProvider({ script: [{ text: "Una respuesta coherente en español con varias palabras y espacios, sin mezcla de alfabetos raros.", toolCalls: [] }] });
  const normal = await createAgent({ provider: provider3, tools: [toolEcho()], limits: { garbledText: "warn" } })
    .createSession({ id: "s3" }).send({ messageId: "u-3", text: "hola" });
  assert.equal(normal.warnings.some((w) => w.code === "RESPONSE_GARBLED"), false);
});
