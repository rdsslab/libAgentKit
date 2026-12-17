import test from "node:test";
import assert from "node:assert/strict";

import { createAgent } from "../src/core/session.js";
import { createRuntime } from "../src/runtime/runtime.js";
import { defineTool } from "../src/core/tools.js";
import { createFakeProvider } from "./helpers.js";

/**
 * Issue #23 (capa de decisión parametrizada): `intentBackend`
 *   "decision" — provider con decide() (/v1/systemone: tev1, laya, d1-omni).
 *   "chat"     — provider con chat() + prompt v2; SIN intentProvider el modelo
 *                de producción hace las dos tareas.
 *   "off"      — sin pasada (el harness/host rutea como decida).
 * Default derivado (compat 1.18.0): provider presente → "chat"; ausente → "off".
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

function fakeDecisionProvider(choices) {
  const calls = [];
  let i = 0;
  return {
    id: "fake-decision",
    model: "decision-fake",
    calls,
    capabilities: () => ({}),
    async decide({ state, questions, timeoutMs }) {
      calls.push({ state, questions, timeoutMs });
      const choice = Array.isArray(choices) ? choices[Math.min(i, choices.length - 1)] : choices;
      i += 1;
      return { intent: { type: "choice", choice, probabilities: { NONE: 0.1 }, confidence: 0.9 } };
    },
    async chat() { throw new Error("decision providers don't chat"); },
  };
}

// ---------------------------------------------------------------------------
// Backend "decision"
// ---------------------------------------------------------------------------

test('backend "decision": decide() recibe las preguntas medidas y el state; fuerza la tool', async () => {
  const provider = createFakeProvider({ script: [{ text: "ok" }], model: "prod" });
  const classifier = fakeDecisionProvider("FILE");
  const agent = createAgent({
    provider,
    tools: TOOLS(),
    intentProvider: classifier,
    intentBackend: "decision",
  });
  const r = await agent.createSession({ id: "s" }).send({ messageId: "u1", text: "crea un archivo con hola" });
  assert.equal(r.status, "completed");
  assert.deepEqual(provider.calls[0].tools, ["create_file"], "FILE → create_file forzado");
  // La pasada 1 lleva el payload medido: state = texto del usuario, questions
  // con las cuatro opciones, timeout acotado.
  assert.equal(classifier.calls.length, 1);
  assert.equal(classifier.calls[0].state, "crea un archivo con hola");
  assert.deepEqual(Object.keys(classifier.calls[0].questions.intent.criteria).sort(), ["CALC", "FILE", "NONE", "SEARCH"]);
  assert.equal(classifier.calls[0].timeoutMs, 30_000);
});

test('backend "decision": choice fuera de esquema → NONE (fallback seguro), sin warning de fallo', async () => {
  const provider = createFakeProvider({ script: [{ text: "ok" }], model: "prod" });
  const classifier = fakeDecisionProvider("banana");
  const agent = createAgent({ provider, tools: TOOLS(), intentProvider: classifier, intentBackend: "decision" });
  const r = await agent.createSession({ id: "s" }).send({ messageId: "u1", text: "hola" });
  assert.ok(provider.calls[0].tools.includes("calculator"), "sin forzado");
  assert.ok(!r.warnings.some((w) => w.code === "INTENT_CLASSIFY_FAILED"), "fuera de esquema no es fallo");
});

test('backend "decision": decide() caído → INTENT_CLASSIFY_FAILED + turno sin forzado', async () => {
  const provider = createFakeProvider({ script: [{ text: "ok" }], model: "prod" });
  const down = {
    id: "fake-down",
    model: "decision-fake",
    capabilities: () => ({}),
    async decide() { throw new Error("connection refused"); },
    async chat() { throw new Error("no chat"); },
  };
  const agent = createAgent({ provider, tools: TOOLS(), intentProvider: down, intentBackend: "decision" });
  const r = await agent.createSession({ id: "s" }).send({ messageId: "u1", text: "hola" });
  assert.equal(r.status, "completed");
  assert.ok(r.warnings.some((w) => w.code === "INTENT_CLASSIFY_FAILED"));
  assert.ok(provider.calls[0].tools.includes("calculator"), "sin forzado");
});

test('backend "decision" por config: createOllamaProvider + /v1/systemone end-to-end', async () => {
  const systemOneBodies = [];
  const fetchImpl = async (url, init) => {
    assert.ok(String(url).endsWith("/v1/systemone"), `url: ${url}`);
    systemOneBodies.push(JSON.parse(init.body));
    return new Response(
      JSON.stringify({ answers: { intent: { choice: "SEARCH", probabilities: { SEARCH: 0.95 }, confidence: 0.9 } } }),
      { status: 200 },
    );
  };
  const provider = createFakeProvider({ script: [{ text: "ok" }], model: "prod" });
  const agent = createAgent({
    provider,
    tools: TOOLS(),
    intentProvider: { provider: "ollama", baseUrl: "http://fake", model: "tev1:0.8b", fetchImpl },
    intentBackend: "decision",
  });
  await agent.createSession({ id: "s" }).send({ messageId: "u1", text: "busca en internet la versión de node" });
  assert.equal(systemOneBodies.length, 1);
  assert.equal(systemOneBodies[0].model, "tev1:0.8b");
  assert.equal(systemOneBodies[0].state, "busca en internet la versión de node");
  assert.deepEqual(provider.calls[0].tools, ["web_search"], "SEARCH → web_search forzado");
});

// ---------------------------------------------------------------------------
// Backend "chat" (con provider dedicado y con el modelo propio)
// ---------------------------------------------------------------------------

test('backend "chat" SIN intentProvider: el modelo de producción hace las dos tareas', async () => {
  // El script alimenta las dos pasadas: 1ª = clasificador (devuelve "FILE"),
  // 2ª = turno real (menú ya filtrado a create_file).
  const provider = createFakeProvider({ script: [{ text: "FILE" }, { text: "ok" }], model: "prod" });
  const agent = createAgent({ provider, tools: TOOLS(), intentBackend: "chat" });
  const r = await agent.createSession({ id: "s" }).send({ messageId: "u1", text: "crea un archivo con hola" });
  assert.equal(r.status, "completed");
  // Pasada 1: chat del provider propio con el prompt v2 medido.
  assert.match(provider.calls[0].messages[0].text, /Elige la herramienta/);
  assert.equal(provider.calls[0].messages[1].text, "crea un archivo con hola");
  // Pasada 2: forzado.
  assert.deepEqual(provider.calls[1].tools, ["create_file"]);
});

test('backend "chat" con intentProvider dedicado: clasifica el provider, no el de producción', async () => {
  const provider = createFakeProvider({ script: [{ text: "ok" }], model: "prod" });
  const classifier = createFakeProvider({ script: [{ text: "SEARCH" }], model: "classifier" });
  const agent = createAgent({ provider, tools: TOOLS(), intentProvider: classifier, intentBackend: "chat" });
  await agent.createSession({ id: "s" }).send({ messageId: "u1", text: "busca el clima" });
  // La clasificación (prompt v2) fue AL provider clasificador, no al de
  // producción: ninguna llamada de producción lleva el prompt de classify.
  assert.equal(classifier.calls.length, 1);
  assert.match(classifier.calls[0].messages[0].text, /Elige la herramienta/);
  assert.ok(!provider.calls.some((c) => c.messages[0]?.text?.includes("Elige la herramienta")));
  // El turno va con el menú filtrado a la tool de la intención.
  assert.ok(provider.calls.length >= 1);
  assert.deepEqual(provider.calls[0].tools, ["web_search"]);
});

// ---------------------------------------------------------------------------
// Backend "off" y validaciones
// ---------------------------------------------------------------------------

test('backend "off": sin pasada aunque haya provider; intents:"auto" lo rechaza', async () => {
  const provider = createFakeProvider({ script: [{ text: "ok" }], model: "prod" });
  const classifier = fakeDecisionProvider("FILE");
  const agent = createAgent({ provider, tools: TOOLS(), intentProvider: classifier, intentBackend: "off" });
  const session = agent.createSession({ id: "s" });
  await session.send({ messageId: "u1", text: "crea un archivo" });
  assert.equal(classifier.calls.length, 0, "sin pasada de clasificación");
  assert.ok(provider.calls[0].tools.includes("calculator"), "menú completo");
  await assert.rejects(
    () => session.send({ messageId: "u2", text: "hola", intents: "auto" }),
    /requires an intentProvider/,
  );
});

test("validaciones de intentBackend", () => {
  const provider = createFakeProvider({ script: [{ text: "ok" }] });
  const chatOnly = { id: "c", model: "m", capabilities: () => ({}), async chat() { return { text: "NONE", toolCalls: [] }; } };
  // Sin chat() para probar la validación del backend "chat" de verdad.
  const decideOnlyNoChat = { id: "d", model: "m", capabilities: () => ({}), async decide() { return {}; } };
  assert.throws(() => createAgent({ provider, tools: [], intentBackend: "decision" }), /requires an intentProvider/);
  assert.throws(() => createAgent({ provider, tools: [], intentProvider: chatOnly, intentBackend: "decision" }), /decide\(\)/);
  assert.throws(() => createAgent({ provider, tools: [], intentProvider: decideOnlyNoChat, intentBackend: "chat" }), /chat\(\)/);
  assert.throws(() => createAgent({ provider, tools: [], intentBackend: "yes" }), /intentBackend must be/);
  // "chat" sin provider es válido (self-classification).
  assert.doesNotThrow(() => createAgent({ provider, tools: [], intentBackend: "chat" }));
});

test("default derivado (compat 1.18.0): provider presente → chat; ausente → off", async () => {
  // intentProvider presente sin backend explícito: se deriva "chat" (prompt v2).
  const prod = createFakeProvider({ script: [{ text: "ok" }], model: "prod" });
  const classifier = createFakeProvider({ script: [{ text: "NONE" }], model: "classifier" });
  const agent = createAgent({ provider: prod, tools: TOOLS(), intentProvider: classifier });
  await agent.createSession({ id: "s" }).send({ messageId: "u1", text: "hola" });
  assert.equal(classifier.calls.length, 1, "pasada 1 al provider clasificador");
  assert.match(classifier.calls[0].messages[0].text, /Elige la herramienta/);
  // Sin provider ni backend: sin pasada (histórico 1.18.0-).
  const bare = createFakeProvider({ script: [{ text: "ok" }], model: "prod" });
  const agent2 = createAgent({ provider: bare, tools: TOOLS() });
  await agent2.createSession({ id: "s2" }).send({ messageId: "u1", text: "hola" });
  assert.equal(bare.calls.length, 1, "una sola llamada: sin clasificador");
});

test("runtime: intentBackend e intentProvider atraviesan", async () => {
  const provider = createFakeProvider({ script: [{ text: "ok" }], model: "prod" });
  const classifier = fakeDecisionProvider("CALC");
  const runtime = createRuntime({
    provider,
    tools: TOOLS(),
    intentProvider: classifier,
    intentBackend: "decision",
  });
  try {
    const out = await runtime.send({ scopeId: "s", messageId: "u1", text: "cuanto es 2+2" });
    assert.equal(out.envelope.status, "completed");
    assert.equal(classifier.calls.length, 1);
    assert.deepEqual(provider.calls[0].tools, ["calculator"], "CALC → calculator forzado");
  } finally {
    await runtime.close();
  }
});