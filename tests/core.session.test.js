import test from "node:test";
import assert from "node:assert/strict";

import { createAgent } from "../src/core/session.js";
import { defineTool } from "../src/core/tools.js";
import { validateEnvelope } from "../src/contracts/envelope.js";
import { AgentKitError } from "../src/contracts/errors.js";
import { createFakeProvider, tinyPng } from "./helpers.js";

const echo = defineTool({
  name: "echo",
  description: "echoes",
  parameters: { type: "object", properties: { value: { type: "string" } }, required: ["value"], additionalProperties: false },
  handler: async ({ value }) => `echo:${value}`,
});

function buildAgent(script, options = {}) {
  const provider = createFakeProvider({ script, ...options.provider });
  const agent = createAgent({ provider, tools: [echo], ...options.agent });
  return { agent, provider };
}

test("session: envelope v2 with text block; the returned value is the committed one (D-02)", async () => {
  const { agent, provider } = buildAgent([{ text: "respuesta final", toolCalls: [] }]);
  const session = agent.createSession({ id: "s1", system: "sistema" });
  const result = await session.send({ messageId: "u-1", text: "hola" });
  validateEnvelope(result);
  assert.equal(result.version, 2);
  assert.equal(result.status, "completed");
  assert.ok(result.messageId.startsWith("assistant-")); // generated, opaque
  assert.deepEqual(result.content, [{ type: "text", text: "respuesta final" }]);
  assert.equal(result.scopeId, "s1");
  assert.equal(result.inReplyTo, "u-1");
  // Committed values match the returned envelope exactly (D-02): no silent divergence.
  const state = session.exportState();
  const last = state.session.history.at(-1);
  assert.equal(last.messageId, result.messageId);
  assert.equal(last.role, "assistant");
  assert.equal(last.status, result.status);
  assert.equal(last.text, result.content[0].text);
  assert.equal(provider.calls[0].messages[0].text, "sistema");
});

test("session: concurrent send is rejected (D-01)", async () => {
  const { agent } = buildAgent([{ text: "lento", toolCalls: [] }]);
  const session = agent.createSession();
  const first = session.send({ text: "uno" });
  await assert.rejects(() => session.send({ text: "dos" }), (error) => error instanceof AgentKitError && error.code === "SESSION_CONCURRENT");
  await first;
});

test("session: tool loop runs inside a turn and metadata is bounded", async () => {
  const { agent } = buildAgent([
    { text: "", toolCalls: [{ id: "c1", name: "echo", arguments: { value: "x" } }] },
    { text: "hecho", toolCalls: [] },
  ]);
  const session = agent.createSession();
  const result = await session.send({ text: "usa la tool" });
  assert.equal(result.status, "completed");
  assert.equal(result.toolExecutions.length, 1);
  assert.equal(result.toolExecutions[0].ok, true);
  assert.equal(result.toolExecutions[0].args, undefined); // metadata-only by default
});

test("session: needs_input + explicit resume via replyToMessageId; expired question warns (D-03)", async () => {
  const { agent } = buildAgent([
    { text: "", toolCalls: [{ id: "c1", name: "ask_user", arguments: { text: "¿Qué ciudad?", options: ["Quito"] } }] },
    { text: "El pronóstico para Quito es…", toolCalls: [] },
  ]);
  const session = agent.createSession();
  const first = await session.send({ text: "pronóstico" });
  assert.equal(first.status, "needs_input");
  const question = first.content.find((b) => b.type === "question");
  assert.equal(question.text, "¿Qué ciudad?");
  assert.equal(session.pendingQuestion()?.messageId, first.messageId);

  const second = await session.send({ messageId: "u-2", text: "Quito", replyToMessageId: first.messageId });
  assert.equal(second.status, "completed");
  // The assistant reply references the user message that triggered it (§11.1).
  assert.equal(second.inReplyTo, "u-2");
  assert.equal(session.pendingQuestion(), null);
  assert.ok(!second.warnings.some((w) => w.code === "QUESTION_EXPIRED"));
});

test("session: a message that does not answer the pending question closes it with a warning", async () => {
  const { agent } = buildAgent([
    { text: "", toolCalls: [{ id: "c1", name: "ask_user", arguments: { text: "¿Cuál?" } }] },
    { text: "ok", toolCalls: [] },
  ]);
  const session = agent.createSession();
  const first = await session.send({ text: "pregunta" });
  const second = await session.send({ text: "otra cosa" });
  assert.ok(second.warnings.some((w) => w.code === "QUESTION_EXPIRED"));
  assert.equal(session.pendingQuestion(), null);
  assert.ok(first);
});

test("session: two sessions stay isolated (no history or index contamination)", async () => {
  const { agent } = buildAgent([{ text: "respuesta", toolCalls: [] }]);
  const a = agent.createSession({ id: "a" });
  const b = agent.createSession({ id: "b" });
  await a.send({ messageId: "a-1", text: "pregunta A" });
  await b.send({ messageId: "b-1", text: "pregunta B" });
  const stateA = a.exportState();
  const stateB = b.exportState();
  assert.equal(stateA.session.history.length, 2);
  assert.equal(stateB.session.history.length, 2);
  assert.ok(stateA.session.history.every((e) => e.messageId !== "b-1"));
  assert.ok(stateB.session.history.every((e) => e.messageId !== "a-1"));
});

test("session: attachments to a non-vision model are omitted with an explicit warning (D-07)", async () => {
  const { agent } = buildAgent([{ text: "sin imagen", toolCalls: [] }], {
    provider: { capabilities: { vision: false, toolCalling: true } },
  });
  const session = agent.createSession();
  const result = await session.send({ text: "mira esto", attachments: [{ data: tinyPng(), mimeType: "image/png", name: "x.png" }] });
  const warning = result.warnings.find((w) => w.code === "CAPABILITY_UNSUPPORTED");
  assert.ok(warning);
  assert.match(warning.message, /omitted/);
});

test("session: image reaches a vision-capable provider", async () => {
  const { agent, provider } = buildAgent([{ text: "veo azul", toolCalls: [] }], {
    provider: { capabilities: { vision: true, toolCalling: true } },
  });
  const session = agent.createSession();
  const result = await session.send({ text: "¿qué color?", attachments: [{ data: tinyPng(), mimeType: "image/png", name: "x.png" }] });
  assert.equal(result.status, "completed");
  const sent = provider.calls[0].messages.at(-1);
  assert.equal(sent.images.length, 1);
  assert.equal(sent.images[0].mimeType, "image/png");
});

test("session: export/import round-trip; state and history are mutually exclusive (D-10)", async () => {
  const { agent } = buildAgent([{ text: "r1", toolCalls: [] }, { text: "r2", toolCalls: [] }]);
  const session = agent.createSession({ id: "s", scopeId: "conv" });
  await session.send({ messageId: "u1", text: "p1" });
  await session.send({ messageId: "u2", text: "p2", replyToMessageId: "u1" });
  const state = session.exportState();
  assert.equal(state.kind, "agentkit.session-state");
  assert.equal(state.version, 2);

  const { createAgent: freshAgentFactory } = await import("../src/core/session.js");
  const provider2 = createFakeProvider({ script: [{ text: "r3", toolCalls: [] }] });
  const agent2 = freshAgentFactory({ provider: provider2, tools: [echo] });
  const restored = agent2.createSession({ state });
  assert.equal(restored.exportState().session.history.length, 4);
  const followup = await restored.send({ messageId: "u3", text: "p3" });
  assert.equal(followup.status, "completed");
  const sent = provider2.calls[0].messages;
  assert.ok(sent.some((m) => m.role === "user" && m.text === "p1"));

  assert.throws(
    () => agent2.createSession({ state, history: [{ role: "user", text: "x" }] }),
    (error) => error.code === "STATE_AND_HISTORY",
  );
});

test("session: setProvider rejects mid-turn (D-04) and updates capabilities", async () => {
  const { agent, provider } = buildAgent([{ text: "lento", toolCalls: [] }]);
  const session = agent.createSession();
  const inFlight = session.send({ text: "uno" });
  await assert.rejects(() => session.setProvider(provider), (error) => error.code === "PROVIDER_BUSY");
  await inFlight;

  const { createOpenAICompatibleProvider } = await import("../src/index.js");
  const openai = createOpenAICompatibleProvider({ baseUrl: "http://localhost:9/v1", model: "other", capabilities: { vision: true, toolCalling: true, contextWindow: 4096 } });
  const caps = await session.setProvider(openai);
  assert.equal(caps.vision.value, "supported");
  assert.equal(caps.vision.source, "host-override");
  assert.equal(session.capabilities().contextWindow.value, 4096);
});

test("session: oversized attachment is rejected before any provider call", async () => {
  const { agent, provider } = buildAgent([{ text: "no", toolCalls: [] }]);
  const session = agent.createSession();
  await assert.rejects(
    () => session.send({ text: "mira", attachments: [{ data: Buffer.alloc(30 * 1024 * 1024), mimeType: "image/png" }] }),
    (error) => error.code === "INPUT_TOO_LARGE",
  );
  assert.equal(provider.calls.length, 0);
});

test("session: imported history is validated — tool role entries are rejected (D-06)", () => {
  const { agent } = buildAgent([{ text: "x", toolCalls: [] }]);
  // createSession is synchronous: throws are asserted with assert.throws.
  assert.throws(
    () => agent.createSession({ history: [{ role: "tool", text: "leak" }] }),
    (error) => error.code === "HISTORY_INVALID",
  );
  assert.throws(
    () => agent.createSession({ history: [{ role: "user", text: "a" }, { role: "user", text: "b", messageId: "imported-0" }] }),
    (error) => error.code === "HISTORY_INVALID",
  );
});

test("session: very short final text warns RESPONSE_TOO_SHORT when limit > text length", async () => {
  const { agent } = buildAgent([{ text: "ok", toolCalls: [] }]);
  const session = agent.createSession({ limits: { minResponseTextChars: 5 } });
  const result = await session.send({ messageId: "u-1", text: "dime algo largo" });
  assert.equal(result.status, "completed");
  assert.ok(result.warnings.some((w) => w.code === "RESPONSE_TOO_SHORT"), `expected RESPONSE_TOO_SHORT warning, got: ${JSON.stringify(result.warnings)}`);
  const warning = result.warnings.find((w) => w.code === "RESPONSE_TOO_SHORT");
  assert.match(warning.message, /too short/);
  assert.equal(warning.details?.chars, 2);
});

test("session: default minResponseTextChars=1 does not warn on normal short text", async () => {
  const { agent } = buildAgent([{ text: "ok", toolCalls: [] }]);
  const session = agent.createSession();
  const result = await session.send({ messageId: "u-1", text: "dime algo" });
  assert.equal(result.status, "completed");
  assert.ok(!result.warnings.some((w) => w.code === "RESPONSE_TOO_SHORT"), `unexpected RESPONSE_TOO_SHORT warning: ${JSON.stringify(result.warnings)}`);
});

test("session: minResponseTextChars=0 disables the check", async () => {
  const { agent } = buildAgent([{ text: "ok", toolCalls: [] }]);
  const session = agent.createSession({ limits: { minResponseTextChars: 0 } });
  const result = await session.send({ messageId: "u-1", text: "dime algo" });
  assert.equal(result.status, "completed");
  assert.ok(!result.warnings.some((w) => w.code === "RESPONSE_TOO_SHORT"), `unexpected RESPONSE_TOO_SHORT warning: ${JSON.stringify(result.warnings)}`);
});

test("session: normal length text does not warn RESPONSE_TOO_SHORT", async () => {
  const { agent } = buildAgent([{ text: "Esta es una respuesta completa y suficientemente larga para no activar el warning.", toolCalls: [] }]);
  const session = agent.createSession({ limits: { minResponseTextChars: 50 } });
  const result = await session.send({ messageId: "u-1", text: "dime algo" });
  assert.equal(result.status, "completed");
  assert.ok(!result.warnings.some((w) => w.code === "RESPONSE_TOO_SHORT"), `unexpected RESPONSE_TOO_SHORT warning: ${JSON.stringify(result.warnings)}`);
});

test("session: audit pruning reports AUDIT_TRUNCATED instead of dropping silently (B11)", async () => {
  const { agent } = buildAgent([
    { text: "r1", toolCalls: [] },
    { text: "r2", toolCalls: [] },
    { text: "r3", toolCalls: [] },
    { text: "r4", toolCalls: [] },
    { text: "r5", toolCalls: [] },
  ], { agent: { limits: { maxAuditMessages: 2 } } });
  const session = agent.createSession();
  for (let i = 1; i <= 4; i += 1) {
    await session.send({ messageId: `u-${i}`, text: `pregunta ${i}` });
  }
  for (let i = 1; i <= 4; i += 1) {
    assert.equal(session.markMessage(`u-${i}`, { q: 1 }), true);
  }
  const result = await session.send({ messageId: "u-5", text: "siguiente" });
  const warning = result.warnings.find((w) => w.code === "AUDIT_TRUNCATED");
  assert.ok(warning, `expected AUDIT_TRUNCATED, got ${JSON.stringify(result.warnings)}`);
  assert.equal(warning.details.dropped, 2);
  assert.equal(session.exportState().session.auditDroppedCount, 2);
});

test("session: sessionUsage y auditDroppedCount sobreviven a export/import (B14)", async () => {
  const { agent } = buildAgent(
    [{ text: "r1" }, { text: "r2" }],
    { agent: { limits: { maxTurnsPerSession: 2, maxAuditMessages: 1 } } },
  );
  const session = agent.createSession({ id: "s-b14" });
  await session.send({ messageId: "u-1", text: "uno" });
  await session.send({ messageId: "u-2", text: "dos" });
  for (let i = 1; i <= 2; i += 1) session.markMessage(`u-${i}`, { q: 1 });
  const state = session.exportState();
  assert.equal(state.session.sessionUsage.turns, 2);
  assert.equal(state.session.auditDroppedCount, 1);

  const restored = agent.createSession({ state });
  assert.equal(restored.exportState().session.sessionUsage.turns, 2);
  assert.equal(restored.exportState().session.auditDroppedCount, 1);

  // La cuota restaurada se agota: el turno siguiente falla antes del provider.
  const blocked = await restored.send({ messageId: "u-3", text: "tres" });
  assert.equal(blocked.status, "failed");
  assert.equal(blocked.error.code, "SESSION_LIMIT_TURNS");
  assert.equal(restored.exportState().session.sessionUsage.turns, 3);
});

test("session: #effectiveBudget serializa los esquemas una vez por turno (B15)", async () => {
  let serializations = 0;
  const parameters = {
    type: "object",
    properties: {},
    additionalProperties: false,
    toJSON() { serializations += 1; return { type: "object" }; },
  };
  const instrumented = defineTool({
    name: "instrumented",
    description: "cuenta serializaciones del esquema",
    parameters,
    handler: async () => "ok",
  });
  const provider = createFakeProvider({
    script: [
      { text: "", toolCalls: [{ id: "c1", name: "instrumented", arguments: {} }] },
      { text: "r1" },
      { text: "", toolCalls: [{ id: "c2", name: "instrumented", arguments: {} }] },
      { text: "r2" },
    ],
  });
  const agent = createAgent({ provider, tools: [instrumented], context: { numCtx: 4096, numPredict: 256 } });
  const session = agent.createSession();
  await session.send({ messageId: "u-1", text: "uno" });
  await session.send({ messageId: "u-2", text: "dos" });
  assert.equal(serializations, 2, "un esquema por turno, no uno por llamada a #effectiveBudget");
});

test("session: artifact response does not warn RESPONSE_TOO_SHORT even with short text", async () => {
  const artifactTool = defineTool({
    name: "make_file",
    description: "crea un archivo",
    parameters: { type: "object", properties: { name: { type: "string" } }, required: ["name"], additionalProperties: false },
    output: "artifact",
    handler: async ({ name }) => ({ filename: name, mimeType: "text/plain", bytes: Buffer.from("contenido") }),
  });
  const { agent } = buildAgent([{ text: "listo", toolCalls: [{ id: "c1", name: "make_file", arguments: { name: "a.txt" } }] }, { text: "ok", toolCalls: [] }]);
  const session = agent.createSession({ tools: [artifactTool, echo], limits: { minResponseTextChars: 5 } });
  const result = await session.send({ messageId: "u-1", text: "crea un archivo" });
  assert.equal(result.status, "completed");
  assert.ok(!result.warnings.some((w) => w.code === "RESPONSE_TOO_SHORT"), `unexpected RESPONSE_TOO_SHORT warning: ${JSON.stringify(result.warnings)}`);
});

test("session: el tope de adjuntos por mensaje recorta por número y avisa una sola vez", async () => {
  const { agent, provider } = buildAgent([{ text: "veo muchas", toolCalls: [] }], {
    provider: { capabilities: { vision: true, toolCalling: true } },
  });
  const session = agent.createSession();
  const many = Array.from({ length: 50 }, (_, i) => ({ data: tinyPng(), mimeType: "image/png", name: `f${i}.png` }));
  const result = await session.send({ text: "mira", attachments: many });

  const warning = result.warnings.find((w) => w.code === "ATTACHMENTS_TRUNCATED");
  assert.ok(warning, "debe avisar del recorte");
  assert.equal(warning.details.kept, 8, "se quedan maxAttachmentsPerMessage");
  assert.equal(warning.details.dropped, 42);
  assert.equal(result.warnings.filter((w) => w.code === "ATTACHMENTS_TRUNCATED").length, 1, "un warning, no 42");
  const userMessage = provider.calls.at(-1).messages.find((m) => m.role === "user");
  assert.equal(userMessage.images.length, 8, "solo viajan los aceptados");
});

test("session: el tope de bytes por mensaje recorta aunque cada adjunto quepa", async () => {
  const { agent } = buildAgent([{ text: "ok", toolCalls: [] }], {
    provider: { capabilities: { vision: true, toolCalling: true } },
  });
  const session = agent.createSession();
  // 4 × 12 MB = 48 MB > 40 MB por mensaje, pero cada uno < 20 MB (el tope por adjunto)
  const big = () => Buffer.alloc(12 * 1024 * 1024, 1);
  const result = await session.send({
    text: "mira",
    attachments: [1, 2, 3, 4].map((i) => ({ data: big(), mimeType: "image/png", name: `b${i}.png` })),
  });
  const warning = result.warnings.find((w) => w.code === "ATTACHMENTS_TRUNCATED");
  assert.ok(warning);
  assert.equal(warning.details.kept, 3);
  assert.equal(warning.details.dropped, 1);
});

test("session: por debajo de los topes no se recorta nada", async () => {
  const { agent } = buildAgent([{ text: "ok", toolCalls: [] }], {
    provider: { capabilities: { vision: true, toolCalling: true } },
  });
  const result = await agent.createSession().send({
    text: "mira",
    attachments: [{ data: tinyPng(), mimeType: "image/png", name: "a.png" }],
  });
  assert.equal(result.warnings.filter((w) => w.code === "ATTACHMENTS_TRUNCATED").length, 0);
});

test("session: responder al questionId del bloque reanuda la pregunta (no solo al messageId)", async () => {
  // El adaptador renderiza el bloque `question` y guarda su `questionId`; es el id
  // que tiene delante. Antes solo valía el `messageId` del envelope que lo
  // contiene, así que responder al id publicado caducaba la pregunta.
  const { agent } = buildAgent([
    { text: "", toolCalls: [{ id: "c1", name: "ask_user", arguments: { text: "¿Cuál?", options: ["A", "B"] } }] },
    { text: "elegido", toolCalls: [] },
  ], { provider: { capabilities: { vision: false, toolCalling: true, contextWindow: 8192 } } });
  const session = agent.createSession({ id: "q1" });
  const first = await session.send({ messageId: "u-1", text: "hazlo" });
  assert.equal(first.status, "needs_input");
  const question = first.content.find((block) => block.type === "question");
  assert.ok(question?.questionId);

  const second = await session.send({ messageId: "u-2", text: "la A", replyToMessageId: question.questionId });
  assert.equal(second.status, "completed");
  assert.deepEqual((second.warnings ?? []).map((w) => w.code), [], "no debe caducar la pregunta");
});

test("session: las imágenes se recortan cuando no caben en la ventana y se avisa", async () => {
  // 8 imágenes × visionTokensPerImage no caben en 4096 tokens de ventana.
  const { agent, provider } = buildAgent([{ text: "veo algo", toolCalls: [] }], {
    provider: { capabilities: { vision: true, toolCalling: true } },
    agent: { context: { numCtx: 4096, numPredict: 512 } },
  });
  const images = Array.from({ length: 8 }, (_, i) => ({ data: tinyPng(), mimeType: "image/png", name: `f${i}.png` }));
  const result = await agent.createSession().send({ text: "mira", attachments: images });

  const warning = result.warnings.find((w) => w.code === "CONTEXT_IMAGES_OVER_BUDGET");
  assert.ok(warning, "debe avisar del recorte por contexto");
  assert.ok(warning.details.kept < 8);
  assert.equal(warning.details.dropped, 8 - warning.details.kept);
  assert.equal(warning.details.visionTokensPerImage, 576);
  const userMessage = provider.calls.at(-1).messages.filter((m) => m.role === "user").at(-1);
  assert.equal(userMessage.images.length, warning.details.kept, "solo viajan las que caben");
});

test("session: con ventana amplia o coste bajo las imágenes pasan enteras", async () => {
  const withBigWindow = buildAgent([{ text: "ok", toolCalls: [] }], {
    provider: { capabilities: { vision: true, toolCalling: true } },
    agent: { context: { numCtx: 32768 } },
  });
  const many = Array.from({ length: 8 }, (_, i) => ({ data: tinyPng(), mimeType: "image/png", name: `f${i}.png` }));
  const wide = await withBigWindow.agent.createSession().send({ text: "mira", attachments: many });
  assert.equal(wide.warnings.filter((w) => w.code === "CONTEXT_IMAGES_OVER_BUDGET").length, 0);

  // Coste por imagen barato: 8 × 40 tokens caben de sobra en 4096.
  const cheap = buildAgent([{ text: "ok", toolCalls: [] }], {
    provider: { capabilities: { vision: true, toolCalling: true } },
    agent: { context: { numCtx: 4096 }, limits: { visionTokensPerImage: 40 } },
  });
  const out = await cheap.agent.createSession().send({ text: "mira", attachments: many });
  assert.equal(out.warnings.filter((w) => w.code === "CONTEXT_IMAGES_OVER_BUDGET").length, 0);
});

test("session: sin ventana conocida no se recortan imágenes (no hay con qué calcularlo)", async () => {
  const { agent, provider } = buildAgent([{ text: "ok", toolCalls: [] }], {
    provider: { capabilities: { vision: true, toolCalling: true } },
  });
  const many = Array.from({ length: 8 }, (_, i) => ({ data: tinyPng(), mimeType: "image/png", name: `f${i}.png` }));
  const result = await agent.createSession().send({ text: "mira", attachments: many });
  assert.equal(result.warnings.filter((w) => w.code === "CONTEXT_IMAGES_OVER_BUDGET").length, 0);
  const userMessage = provider.calls.at(-1).messages.filter((m) => m.role === "user").at(-1);
  assert.equal(userMessage.images.length, 8);
});

test("session: retainAttachmentBytes honra el flag en exportState (base64); por defecto los bytes se eliminan", async () => {
  const png = tinyPng();
  const base = { provider: { capabilities: { vision: true, toolCalling: true } } };

  // Default (false): solo metadatos — los bytes jamás salen del proceso.
  const plain = buildAgent([{ text: "ok", toolCalls: [] }], base).agent.createSession({ id: "s" });
  await plain.send({ messageId: "u-1", text: "mira", attachments: [{ data: png, mimeType: "image/png", name: "x.png" }] });
  const plainState = plain.exportState();
  const plainAtt = plainState.session.history.flatMap((e) => e.attachments ?? []);
  assert.equal(plainAtt.length, 1);
  assert.equal("bytesBase64" in plainAtt[0], false);
  assert.equal("bytes" in plainAtt[0], false);

  // Opt-in (true): el host invitó los bytes — viajan como bytesBase64.
  const keeping = buildAgent([{ text: "ok", toolCalls: [] }], {
    ...base,
    agent: { limits: { retainAttachmentBytes: true } },
  }).agent.createSession({ id: "s2" });
  await keeping.send({ messageId: "u-1", text: "mira", attachments: [{ data: png, mimeType: "image/png", name: "x.png" }] });
  const keptState = keeping.exportState();
  const keptAtt = keptState.session.history.flatMap((e) => e.attachments ?? []);
  assert.equal(keptAtt.length, 1);
  assert.equal(keptAtt[0].bytesBase64, png.toString("base64"));
  assert.equal(keptAtt[0].sha256.length, 64);
});

// ---- H1/H4/H5 del informe de calidad del bot (2026-12-13) ----

test("session: requireTool filtra el menú a la tool exigida y el modelo la llama", async () => {
  const { agent, provider } = buildAgent([
    { text: "", toolCalls: [{ name: "echo", arguments: { value: "x" } }] },
    { text: "echo:x listo", toolCalls: [] },
  ], { provider: { capabilities: { vision: true, toolCalling: true } } });
  const session = agent.createSession({ id: "s" });
  const result = await session.send({ messageId: "u-1", text: "usa echo", requireTool: "echo" });
  assert.equal(result.status, "completed");
  assert.equal(result.content[0].text, "echo:x listo");
  // Primera ronda: SOLO la tool exigida (ni ask_user) — un menú de uno es lo
  // que hace llamar a los modelos pequeños.
  assert.deepEqual(provider.calls[0].tools, ["echo"]);
  // Tras cumplir la exigencia, el menú vuelve a ser completo.
  assert.ok(provider.calls[1].tools.length > 1);
  assert.equal(result.warnings.some((w) => w.code === "REQUIRE_TOOL_UNMET"), false);
});

test("session: requireTool incumplida → un aviso inyectado, un reintento y REQUIRE_TOOL_UNMET", async () => {
  const { agent, provider } = buildAgent([
    { text: "prefiero no usar herramientas", toolCalls: [] },
    { text: "sigo prefiriendo no usarlas", toolCalls: [] },
  ], { provider: { capabilities: { vision: true, toolCalling: true } } });
  const session = agent.createSession({ id: "s" });
  const result = await session.send({ messageId: "u-1", text: "usa echo", requireTool: "echo" });
  assert.equal(result.status, "completed");
  assert.ok(result.warnings.some((w) => w.code === "REQUIRE_TOOL_UNMET"));
  assert.equal(result.statusReason, "require_tool_unmet");
  assert.equal(result.statusDetail?.reason, "require_tool_unmet");
  assert.equal(provider.calls.length, 2, "llamada original + UN reintento con aviso");
  assert.equal(provider.calls[1].messages.at(-1).role, "system");
  assert.match(provider.calls[1].messages.at(-1).text, /echo/);
  assert.match(result.content[0].text, /sigo prefiriendo/, "vale el texto del modelo");
});

test("session: requireTool con nombre no registrado falla temprano con INPUT_INVALID", async () => {
  const { agent } = buildAgent([{ text: "ok", toolCalls: [] }]);
  const session = agent.createSession({ id: "s" });
  await assert.rejects(
    () => session.send({ messageId: "u-1", text: "hola", requireTool: "no_existe" }),
    (error) => error.code === "INPUT_INVALID",
  );
});

test("session: finalAnswerWithoutTools redacta la respuesta final SIN menú de tools (H5)", async () => {
  const script = [
    { text: "", toolCalls: [{ name: "echo", arguments: { value: "dato" } }] },
    { text: "El resultado es dato", toolCalls: [] },
  ];
  const caps = { vision: true, toolCalling: true };

  // Legacy (D-08): al desactivar el final sin tools, el turno termina con el
  // texto de la llamada que pidió la tool (""). El default es K9 (true).
  const plainRun = buildAgent(script, { provider: { capabilities: caps }, agent: { limits: { maxToolRounds: 1, finalAnswerWithoutTools: false } } });
  const plainResult = await plainRun.agent.createSession({ id: "s1" }).send({ messageId: "u-1", text: "ejecuta" });
  assert.equal(plainRun.provider.calls.length, 1);
  assert.equal(plainResult.content[0]?.text ?? "", "");
  assert.ok(plainResult.warnings.some((w) => w.code === "EMPTY_RESPONSE"));

  // Con el flag: una llamada final SIN tools redacta con lo obtenido.
  const finalRun = buildAgent(script, { provider: { capabilities: caps }, agent: { limits: { maxToolRounds: 1, finalAnswerWithoutTools: true } } });
  const finalResult = await finalRun.agent.createSession({ id: "s2" }).send({ messageId: "u-1", text: "ejecuta" });
  assert.equal(finalRun.provider.calls.length, 2);
  assert.deepEqual(finalRun.provider.calls[1].tools, [], "la llamada final no ofrece tools");
  assert.equal(finalResult.content[0].text, "El resultado es dato");
  assert.ok(finalResult.warnings.some((w) => w.code === "TOOL_LIMIT_ROUNDS"), "sigue marcado como parcial");
});

test("session: ATTACHMENTS_TRUNCATED identifica qué cayó y contra qué límite (H4)", async () => {
  const { agent } = buildAgent([{ text: "ok", toolCalls: [] }], {
    provider: { capabilities: { vision: true, toolCalling: true } },
    agent: { limits: { maxAttachmentsPerMessage: 1 } },
  });
  const session = agent.createSession({ id: "s" });
  const result = await session.send({
    messageId: "u-1",
    text: "dos imágenes",
    attachments: [
      { data: tinyPng(), mimeType: "image/png", name: "frame-1.png" },
      { data: tinyPng(), mimeType: "image/png", name: "frame-2.png" },
    ],
  });
  const warning = result.warnings.find((w) => w.code === "ATTACHMENTS_TRUNCATED");
  assert.ok(warning);
  assert.equal(warning.details.dropped, 1);
  assert.equal(warning.details.reason, "maxAttachmentsPerMessage");
  assert.deepEqual(warning.details.droppedNames, ["frame-2.png"]);
});

test("session: requireToolRounds:2 mantiene el menú filtrado hasta cumplir; cumplir tarde no deja aviso", async () => {
  const probe = defineTool({
    name: "probe",
    description: "probe",
    parameters: { type: "object", properties: {} },
    handler: async () => "probe-ok",
  });
  const provider = createFakeProvider({
    script: [
      // Ronda 0 (menú filtrado a probe): el modelo usa echo igualmente.
      { text: "", toolCalls: [{ name: "echo", arguments: { value: "x" } }] },
      // Ronda 1: aún no cumplió y la ventana sigue abierta → menú filtrado.
      { text: "", toolCalls: [{ name: "probe", arguments: {} }] },
      { text: "listo", toolCalls: [] },
    ],
  });
  const agent = createAgent({ provider, tools: [echo, probe] });
  const session = agent.createSession({ id: "s" });
  const result = await session.send({ messageId: "u-1", text: "usa probe", requireTool: "probe", requireToolRounds: 2 });
  assert.equal(result.status, "completed");
  assert.deepEqual(provider.calls[0].tools, ["probe"]);
  assert.deepEqual(provider.calls[1].tools, ["probe"], "sin cumplir, sigue filtrado");
  assert.ok(provider.calls[2].tools.includes("echo"), "tras cumplir, menú completo");
  assert.deepEqual(result.toolExecutions.map((t) => t.tool), ["echo", "probe"]);
  assert.equal(result.warnings.some((w) => w.code === "REQUIRE_TOOL_UNMET"), false);
});

test("session: si la ronda final sin tools falla, se aplica D-08 (el texto previo manda)", async () => {
  const script = [
    { text: "", toolCalls: [{ name: "echo", arguments: { value: "dato" } }] },
    new Error("provider boom"),
  ];
  const { agent } = buildAgent(script, {
    provider: { capabilities: { vision: true, toolCalling: true } },
    agent: { limits: { maxToolRounds: 1, finalAnswerWithoutTools: true, providerRetries: 0 } },
  });
  const result = await agent.createSession({ id: "s" }).send({ messageId: "u-1", text: "ejecuta" });
  assert.equal(result.status, "completed");
  assert.equal(result.content[0]?.text ?? "", "", "sin texto inventado");
  assert.ok(result.warnings.some((w) => w.code === "TOOL_LIMIT_ROUNDS"));
});

test("session: texto de solo espacios cuenta como vacío (EMPTY_RESPONSE y sin bloque inútil)", async () => {
  for (const blank of ["\n", " ", "\n\n\t "]) {
    const { agent } = buildAgent([
      { text: blank, toolCalls: [{ name: "echo", arguments: { value: "x" } }] },
      { text: blank, toolCalls: [] },
    ], { agent: { limits: { maxToolRounds: 2 } } });
    const result = await agent.createSession({ id: "s" }).send({ messageId: "u-1", text: "hola" });
    assert.equal(result.status, "completed");
    assert.equal(result.content.some((b) => b.type === "text"), false, `sin bloque de texto para ${JSON.stringify(blank)}`);
    assert.ok(result.warnings.some((w) => w.code === "EMPTY_RESPONSE"), `EMPTY_RESPONSE para ${JSON.stringify(blank)}`);
  }
});
