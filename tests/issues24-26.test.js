import test from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";

import { createAgent } from "../src/core/session.js";
import { createRuntime } from "../src/runtime/runtime.js";
import { createOllamaProvider } from "../src/providers/ollama.js";
import { defineTool } from "../src/core/tools.js";
import { createFakeProvider } from "./helpers.js";

/**
 * Issues #24 / #25 / #26 (release 1.20.0):
 *  #24 — la pasada de clasificación manda think:false POR LLAMADA (top-level en
 *        Ollama) y el contenido vacío del clasificador deja rastro
 *        (INTENT_CLASSIFY_EMPTY) en vez de un NONE silencioso.
 *  #25 — forzado SECUENCIAL multi-tool (send({ requireTools }) + keywords que
 *        recolectan todas las intenciones) y el envelope dice QUÉ se forzó y
 *        POR QUÉ (statusDetail de REQUIRE_TOOL_UNMET).
 *  #26 — budget ACUMULADO de ejecuciones de tools por turno
 *        (limits.maxToolExecutionsPerTurn): los reintentos de recuperación ya
 *        no lo multiplican; agotado → TOOL_BUDGET_EXHAUSTED + statusReason
 *        tool_budget; toolExecutions se acumula entre intentos.
 */

function simpleTool(name) {
  return defineTool({
    name,
    description: name,
    parameters: { type: "object", properties: { x: { type: "string" } }, additionalProperties: false },
    handler: async () => "ok",
  });
}

const TOOLS = () => [simpleTool("create_file"), simpleTool("calculator"), simpleTool("web_search")];

const toolCall = (name) => ({ toolCalls: [{ id: `c_${name}`, name, arguments: { x: "1" } }] });
const text = (t) => ({ text: t });

// ---------------------------------------------------------------------------
// #24 — think:false por llamada
// ---------------------------------------------------------------------------

test("#24: ollama manda think top-level POR LLAMADA (y lo omite si no se pide)", async () => {
  const requests = [];
  const server = createServer((request, response) => {
    let raw = "";
    request.on("data", (chunk) => { raw += chunk; });
    request.on("end", () => {
      requests.push(raw ? JSON.parse(raw) : null);
      response.writeHead(200, { "content-type": "application/json" });
      response.end(JSON.stringify({ model: "fake", message: { role: "assistant", content: "NONE" }, done: true }));
    });
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  try {
    const baseUrl = `http://127.0.0.1:${server.address().port}`;
    const provider = createOllamaProvider({ baseUrl, model: "fake" });
    // think:false explícito (la pasada de clasificación del router).
    await provider.chat({ messages: [{ role: "user", text: "hola" }], tools: [], think: false });
    assert.equal(requests.at(-1).think, false, "top-level, NO dentro de options");
    assert.equal(requests.at(-1).options?.think, undefined);
    // think:true explícito.
    await provider.chat({ messages: [{ role: "user", text: "hola" }], tools: [], think: true });
    assert.equal(requests.at(-1).think, true);
    // Sin pedir: la clave NO viaja (el servidor conserva su default).
    await provider.chat({ messages: [{ role: "user", text: "hola" }], tools: [] });
    assert.equal("think" in requests.at(-1), false);
  } finally {
    server.close();
  }
});

function recordingClassifier(label) {
  const calls = [];
  return {
    id: "fake-classifier",
    model: "classifier-fake",
    calls,
    capabilities: () => ({}),
    async chat({ messages, tools, timeoutMs, think }) {
      calls.push({ messages: structuredClone(messages), tools, timeoutMs, think });
      return { text: label, toolCalls: [], usage: null };
    },
  };
}

test("#24: la pasada de clasificación lleva think:false; la pasada 2 no lo pisa", async () => {
  const provider = createFakeProvider({ script: [text("ok")], model: "prod" });
  const classifier = recordingClassifier("FILE");
  const agent = createAgent({ provider, tools: TOOLS(), intentProvider: classifier });
  await agent.createSession({ id: "s" }).send({ messageId: "u1", text: "crea un archivo" });
  assert.equal(classifier.calls[0].think, false, "híbridos sin think:false devuelven content vacío");
  assert.equal(provider.calls[0].think, undefined, "el turno real no fuerza think");
});

test("#24: self-classification (chat sin intentProvider) también Clasifica con think:false", async () => {
  const provider = createFakeProvider({ script: [text("FILE"), text("ok")], model: "prod" });
  const agent = createAgent({ provider, tools: TOOLS(), intentBackend: "chat" });
  await agent.createSession({ id: "s" }).send({ messageId: "u1", text: "crea un archivo" });
  assert.equal(provider.calls[0].think, false, "pasada 1: clasificación");
  assert.equal(provider.calls[1].think, undefined, "pasada 2: turno real");
});

test("#24: contenido vacío del clasificador → INTENT_CLASSIFY_EMPTY (no NONE silencioso)", async () => {
  const provider = createFakeProvider({ script: [text("ok")], model: "prod" });
  const classifier = recordingClassifier("");
  const agent = createAgent({ provider, tools: TOOLS(), intentProvider: classifier });
  const r = await agent.createSession({ id: "s" }).send({ messageId: "u1", text: "hola" });
  assert.equal(r.status, "completed", "el turno sigue: el fallback es no forzar");
  const w = r.warnings.find((x) => x.code === "INTENT_CLASSIFY_EMPTY");
  assert.ok(w, "el vacío deja rastro en el envelope");
  assert.equal(w.details.backend, "chat");
  assert.ok(provider.calls[0].tools.includes("calculator"), "sin forzado");
});

test("#24: NONE legítimo NO dispara INTENT_CLASSIFY_EMPTY", async () => {
  const provider = createFakeProvider({ script: [text("ok")], model: "prod" });
  const classifier = recordingClassifier("NONE");
  const agent = createAgent({ provider, tools: TOOLS(), intentProvider: classifier });
  const r = await agent.createSession({ id: "s" }).send({ messageId: "u1", text: "hola" });
  assert.ok(!r.warnings.some((x) => x.code === "INTENT_CLASSIFY_EMPTY"));
  assert.ok(!r.warnings.some((x) => x.code === "INTENT_CLASSIFY_FAILED"));
});

test("#24: backend decision con choice vacío → INTENT_CLASSIFY_EMPTY", async () => {
  const provider = createFakeProvider({ script: [text("ok")], model: "prod" });
  const decision = {
    id: "fake-decision",
    model: "decision-fake",
    capabilities: () => ({}),
    async decide() { return { intent: { type: "choice", choice: "", probabilities: {}, confidence: 0 } }; },
    async chat() { throw new Error("no chat"); },
  };
  const agent = createAgent({ provider, tools: TOOLS(), intentProvider: decision, intentBackend: "decision" });
  const r = await agent.createSession({ id: "s" }).send({ messageId: "u1", text: "hola" });
  const w = r.warnings.find((x) => x.code === "INTENT_CLASSIFY_EMPTY");
  assert.ok(w);
  assert.equal(w.details.backend, "decision");
});

// ---------------------------------------------------------------------------
// #25 — forzado secuencial multi-tool + envelope transparente
// ---------------------------------------------------------------------------

test("#25: requireTools fuerza EN SECUENCIA (menú conmuta tool a tool)", async () => {
  const provider = createFakeProvider({ script: [toolCall("web_search"), toolCall("create_file"), text("listo")] });
  const agent = createAgent({ provider, tools: TOOLS() });
  const r = await agent.createSession({ id: "s" }).send({
    messageId: "u1",
    text: "busca y crea",
    requireTools: ["web_search", "create_file"],
  });
  assert.equal(r.status, "completed");
  assert.deepEqual(provider.calls[0].tools, ["web_search"], "ronda 1: menú filtrado a la primera");
  assert.deepEqual(provider.calls[1].tools, ["create_file"], "ronda 2: la primera cumplida → la segunda");
  assert.ok(provider.calls[2].tools.includes("calculator"), "ronda 3: todas cumplidas → menú completo");
  assert.ok(!r.warnings.some((w) => w.code === "REQUIRE_TOOL_UNMET"));
  assert.equal(r.toolExecutions.filter((e) => e.ok).length, 2);
});

test("#25: nudge POR TOOL; la incumplida se declara con nombres en details", async () => {
  // Ronda 1: texto sin tool call → nudge de web_search; ronda 2: la llama;
  // rondas 3-4: menú [create_file] → texto → nudge → sin nudge restante.
  const provider = createFakeProvider({ script: [text(""), toolCall("web_search"), text("ok")] });
  const agent = createAgent({ provider, tools: TOOLS() });
  const r = await agent.createSession({ id: "s" }).send({
    messageId: "u1",
    text: "haz las dos",
    requireTools: ["web_search", "create_file"],
  });
  const w = r.warnings.find((x) => x.code === "REQUIRE_TOOL_UNMET");
  assert.ok(w);
  assert.deepEqual(w.details.tools, ["web_search", "create_file"]);
  assert.deepEqual(w.details.unmet, ["create_file"], "la cumplido no se reporta");
  // El aviso habla de la(s) tool(s) que faltan, no de todas.
  assert.match(w.message, /"create_file"/);
  assert.ok(!w.message.includes("web_search"));
});

test("#25: statusDetail dice QUÉ se forzó y POR QUÉ (requireTool explícito)", async () => {
  const provider = createFakeProvider({ script: [toolCall("web_search"), text("sin archivo")] });
  const agent = createAgent({ provider, tools: TOOLS() });
  const r = await agent.createSession({ id: "s" }).send({
    messageId: "u1",
    text: "haz las dos",
    requireTools: ["web_search", "create_file"],
  });
  assert.equal(r.statusReason, "require_tool_unmet");
  assert.deepEqual(r.statusDetail, {
    reason: "require_tool_unmet",
    requireTool: "web_search",
    requireTools: ["web_search", "create_file"],
    forcedBy: "requireTool",
    intent: null,
  });
});

test("#25: keywords de doble intención RECOLECTAN las dos tools (turno 311 medido)", async () => {
  const provider = createFakeProvider({ script: [toolCall("web_search"), text("aquí tienes la respuesta")] });
  const agent = createAgent({ provider, tools: TOOLS() });
  const r = await agent.createSession({ id: "s" }).send({
    messageId: "u1",
    text: "Busca en Internet ese producto y genera un archivo de texto con la respuesta",
    intents: ["search", "file"],
  });
  // Las dos tools se exigieron en secuencia (menús conmutados).
  assert.deepEqual(provider.calls[0].tools, ["web_search"]);
  assert.deepEqual(provider.calls[1].tools, ["create_file"]);
  assert.equal(r.statusReason, "require_tool_unmet", "el modelo cumplió solo la mitad");
  assert.deepEqual(r.statusDetail.requireTools, ["web_search", "create_file"]);
  assert.equal(r.statusDetail.forcedBy, "keywordIntents");
  assert.equal(r.statusDetail.intent, "search+file");
  const w = r.warnings.find((x) => x.code === "REQUIRE_TOOL_UNMET");
  assert.deepEqual(w.details.unmet, ["create_file"], "el host sabe EXACTAMENTE qué faltó");
});

test("#25: intentClassifier de una etiqueta convive con el forzado único", async () => {
  const provider = createFakeProvider({ script: [toolCall("web_search"), text("ok")] });
  const classifier = recordingClassifier("SEARCH");
  const agent = createAgent({ provider, tools: TOOLS(), intentProvider: classifier });
  const r = await agent.createSession({ id: "s" }).send({ messageId: "u1", text: "hola" });
  assert.deepEqual(provider.calls[0].tools, ["web_search"]);
  // Sin incumplimiento: el turno respondió → sin statusReason de forzado.
  assert.notEqual(r.statusReason, "require_tool_unmet");
});

test("#25: validación temprana de requireTools", async () => {
  const agent = createAgent({ provider: createFakeProvider({ script: [text("ok")] }), tools: TOOLS() });
  const session = agent.createSession({ id: "s" });
  await assert.rejects(
    () => session.send({ messageId: "u1", text: "hola", requireTools: [] }),
    /non-empty array/,
  );
  await assert.rejects(
    () => session.send({ messageId: "u2", text: "hola", requireTools: ["no_existe"] }),
    /is not a registered tool/,
  );
});

test("#25: el runtime atraviesa requireTools", async () => {
  const provider = createFakeProvider({ script: [toolCall("web_search"), toolCall("create_file"), text("listo")] });
  const runtime = createRuntime({ provider, tools: TOOLS() });
  try {
    const out = await runtime.send({
      scopeId: "s",
      messageId: "u1",
      text: "busca y crea",
      requireTools: ["web_search", "create_file"],
    });
    assert.equal(out.envelope.status, "completed");
    assert.deepEqual(provider.calls[0].tools, ["web_search"]);
    assert.deepEqual(provider.calls[1].tools, ["create_file"]);
  } finally {
    await runtime.close();
  }
});

// ---------------------------------------------------------------------------
// #26 — budget acumulado de ejecuciones de tools por turno
// ---------------------------------------------------------------------------

test("#26: el budget se agota Y los emptyRetries dejan de gastar rondas", async () => {
  // Turno 299-300 medido: reintentos multiplicando el cap. Aquí el budget
  // (3) se gasta en el primer intento y el texto vacío NO dispara reintento.
  const provider = createFakeProvider({
    script: [toolCall("web_search"), toolCall("web_search"), toolCall("web_search"), text("")],
  });
  const agent = createAgent({
    provider,
    tools: TOOLS(),
    limits: { maxToolRounds: 5, maxToolExecutionsPerTurn: 3, emptyRetries: 3 },
  });
  const r = await agent.createSession({ id: "s" }).send({ messageId: "u1", text: "busca el clima" });
  assert.equal(provider.calls.length, 4, "3 ejecuciones + 1 respuesta vacía; SIN reintentos extra");
  const w = r.warnings.find((x) => x.code === "TOOL_BUDGET_EXHAUSTED");
  assert.ok(w);
  assert.deepEqual(w.details, { executions: 3, cap: 3 });
  assert.equal(r.statusReason, "tool_budget", "gana a empty: la causa accionable es el budget");
  assert.equal(r.statusDetail.reason, "tool_budget");
  assert.equal(r.statusDetail.toolExecutionsThisTurn, 3);
  assert.equal(r.statusDetail.toolExecutionsThisAttempt, 3);
  assert.equal(r.statusDetail.cap, 3);
  assert.ok(r.warnings.some((x) => x.code === "EMPTY_RESPONSE"), "el texto vacío sigue contándose");
});

test("#26: con el budget agotado, las llamadas se RECHAZAN dentro del intento", async () => {
  const provider = createFakeProvider({
    script: [toolCall("web_search"), toolCall("web_search"), toolCall("web_search"), text("listo")],
  });
  const agent = createAgent({
    provider,
    tools: TOOLS(),
    limits: { maxToolRounds: 5, maxToolExecutionsPerTurn: 2 },
  });
  const r = await agent.createSession({ id: "s" }).send({ messageId: "u1", text: "busca" });
  assert.equal(r.status, "completed");
  assert.equal(r.content[0].text, "listo", "el turno terminó con texto cuando el modelo cedió");
  const executed = r.toolExecutions.filter((e) => e.ok);
  assert.equal(executed.length, 2);
  const rejected = r.toolExecutions.find((e) => e.error?.code === "TOOL_BUDGET_EXHAUSTED");
  assert.ok(rejected, "la tercera llamada recibe el rechazo con código propio");
  assert.ok(r.warnings.some((x) => x.code === "TOOL_BUDGET_EXHAUSTED"));
});

test("#26: toolExecutions se ACUMULA entre intentos (antes solo el último)", async () => {
  // Attempt 1: 1 ejecución + texto vacío → emptyRetries → attempt 2: 1
  // ejecución + texto final. El envelope muestra las DOS ejecuciones.
  const provider = createFakeProvider({
    script: [toolCall("web_search"), text(""), toolCall("web_search"), text("final")],
  });
  const agent = createAgent({
    provider,
    tools: TOOLS(),
    limits: { maxToolRounds: 5, emptyRetries: 2 },
  });
  const r = await agent.createSession({ id: "s" }).send({ messageId: "u1", text: "busca" });
  assert.equal(r.status, "completed");
  assert.equal(r.content[0].text, "final");
  const executed = r.toolExecutions.filter((e) => e.ok);
  assert.equal(executed.length, 2, "ejecuciones de los DOS intentos, no solo del último");
  assert.ok(!r.warnings.some((x) => x.code === "TOOL_BUDGET_EXHAUSTED"), "sin cap: comportamiento histórico");
});

test("#26: default null = sin budget (histórico); reintentos corren normales", async () => {
  const provider = createFakeProvider({
    script: [toolCall("web_search"), text(""), toolCall("web_search"), text("recuperado")],
  });
  const agent = createAgent({ provider, tools: TOOLS(), limits: { maxToolRounds: 5, emptyRetries: 2 } });
  const r = await agent.createSession({ id: "s" }).send({ messageId: "u1", text: "busca" });
  assert.equal(r.content[0].text, "recuperado");
  assert.notEqual(r.statusReason, "tool_budget");
  assert.ok(r.warnings.some((x) => x.code === "RESPONSE_RETRIED"));
});

test("#26: statusDetail de TOOL_LIMIT lleva los contadores del turno", async () => {
  // Rondas agotadas CON texto final (finalAnswerWithoutTools): los contadores
  // del budget viajan en statusDetail para que el host decida con cifras.
  const provider = createFakeProvider({
    script: [toolCall("web_search"), toolCall("web_search"), toolCall("web_search"), text("resumen final")],
  });
  const agent = createAgent({
    provider,
    tools: TOOLS(),
    limits: { maxToolRounds: 3, maxToolCallsPerTurn: 3, maxToolExecutionsPerTurn: 10, finalAnswerWithoutTools: true },
  });
  const r = await agent.createSession({ id: "s" }).send({ messageId: "u1", text: "busca sin parar" });
  assert.equal(r.statusReason, "tool_limit");
  assert.equal(r.content[0].text, "resumen final");
  assert.equal(r.statusDetail.reason, "tool_limit");
  assert.equal(r.statusDetail.toolExecutionsThisTurn, 3);
  assert.equal(r.statusDetail.toolExecutionsThisAttempt, 3);
  assert.equal(r.statusDetail.cap, 10);
  assert.ok(!r.warnings.some((x) => x.code === "TOOL_BUDGET_EXHAUSTED"), "budget intacto: sin aviso");
});