import test from "node:test";
import assert from "node:assert/strict";

import { createAgent } from "../src/core/session.js";
import { createRuntime } from "../src/runtime/runtime.js";
import { defineTool } from "../src/core/tools.js";
import { kitCapabilities } from "../src/core/capabilities.js";
import { createFakeProvider } from "./helpers.js";

/**
 * Issue #23 (router en dos etapas / "doble llamada"): pasada de clasificación
 * con provider inyectado (`intentProvider`), modo `intentRouting`
 * ("auto" por defecto: omite modelos grandes >3B; "on"/"off" explícitos) y
 * `send({ intents: "auto" | "off" | [...] })`. Defaults históricos sin
 * intentProvider.
 */

function fakeClassifier(label) {
  const calls = [];
  return {
    id: "fake-classifier",
    model: "classifier-fake",
    calls,
    capabilities: () => ({ vision: { value: "unknown" }, toolCalling: { value: "unknown" }, contextWindow: { value: null } }),
    async chat({ messages, tools, timeoutMs }) {
      calls.push({ messages: structuredClone(messages), tools, timeoutMs });
      return { text: label, toolCalls: [], usage: null };
    },
  };
}

function failingClassifier() {
  return {
    id: "fake-classifier-down",
    model: "classifier-fake",
    capabilities: () => ({}),
    async chat() { throw new Error("connection refused"); },
  };
}

function productionProvider({ sizeB = null, model = "prod-model" } = {}) {
  const provider = createFakeProvider({ script: [{ text: "ok" }], model });
  if (sizeB != null) {
    provider.modelInfo = () => ({ parameterSize: `${sizeB}B`, parameterSizeB: sizeB, family: "x", contextLength: 32768 });
  }
  return provider;
}

function simpleTool(name) {
  return defineTool({
    name,
    description: name,
    parameters: { type: "object", properties: { x: { type: "string" } }, additionalProperties: false },
    handler: async () => "ok",
  });
}

const TOOLS = () => [simpleTool("create_file"), simpleTool("calculator"), simpleTool("web_search")];

// ---------------------------------------------------------------------------
// Default: routing ON al inyectar intentProvider (modo "auto")
// ---------------------------------------------------------------------------

test("router: modelo pequeño (1.7B) + intentProvider → clasifica y fuerza create_file", async () => {
  const provider = productionProvider({ sizeB: 1.7 });
  const classifier = fakeClassifier("FILE");
  const agent = createAgent({ provider, tools: TOOLS(), intentProvider: classifier });
  const r = await agent.createSession({ id: "s" }).send({ messageId: "u1", text: "hola" });
  assert.equal(r.status, "completed");
  // Pasada 1: el prompt medido (v2), sin menú de tools, timeout acotado.
  assert.equal(classifier.calls.length, 1);
  assert.match(classifier.calls[0].messages[0].text, /Elige la herramienta/);
  assert.match(classifier.calls[0].messages[0].text, /Si dudas, responde NONE/);
  assert.deepEqual(classifier.calls[0].tools, []);
  assert.equal(classifier.calls[0].timeoutMs, 30_000);
  assert.equal(classifier.calls[0].messages[1].text, "hola");
  // Pasada 2: forzado vía requireTool (menú filtrado).
  assert.deepEqual(provider.calls[0].tools, ["create_file"]);
});

test("router: NONE no fuerza (menú completo)", async () => {
  const provider = productionProvider({ sizeB: 1.7 });
  const classifier = fakeClassifier("NONE");
  const agent = createAgent({ provider, tools: TOOLS(), intentProvider: classifier });
  const r = await agent.createSession({ id: "s" }).send({ messageId: "u1", text: "hola" });
  assert.equal(classifier.calls.length, 1);
  assert.ok(provider.calls[0].tools.includes("calculator"), "sin forzado: menú completo");
  assert.ok(!r.warnings.some((w) => w.code === "INTENT_CLASSIFY_FAILED"));
});

test("router: SEARCH y CALC mapean a sus tools", async () => {
  for (const [label, tool] of [["SEARCH", "web_search"], ["CALC", "calculator"]]) {
    const provider = productionProvider({ sizeB: 1.7 });
    const classifier = fakeClassifier(label);
    const agent = createAgent({ provider, tools: TOOLS(), intentProvider: classifier });
    await agent.createSession({ id: "s" }).send({ messageId: "u1", text: "algo" });
    assert.deepEqual(provider.calls[0].tools, [tool], `mapeo ${label}`);
  }
});

test("router: modo auto omite la pasada para modelos grandes (>3B)", async () => {
  const provider = productionProvider({ sizeB: 8 });
  const classifier = fakeClassifier("FILE");
  const agent = createAgent({ provider, tools: TOOLS(), intentProvider: classifier });
  await agent.createSession({ id: "s" }).send({ messageId: "u1", text: "crea un archivo" });
  assert.equal(classifier.calls.length, 0, "8B maneja bien el menú: sin doble llamada");
  assert.ok(provider.calls[0].tools.includes("calculator"), "menú sin filtrar");
});

test("router: tamaño desconocido → rutear (default true)", async () => {
  const provider = productionProvider({ sizeB: null }); // sin modelInfo
  const classifier = fakeClassifier("FILE");
  const agent = createAgent({ provider, tools: TOOLS(), intentProvider: classifier });
  await agent.createSession({ id: "s" }).send({ messageId: "u1", text: "hola" });
  assert.equal(classifier.calls.length, 1);
  assert.deepEqual(provider.calls[0].tools, ["create_file"]);
});

// ---------------------------------------------------------------------------
// intentRouting: "on" | "off"
// ---------------------------------------------------------------------------

test('router: intentRouting "on" fuerza la pasada aunque el modelo sea grande', async () => {
  const provider = productionProvider({ sizeB: 8 });
  const classifier = fakeClassifier("FILE");
  const agent = createAgent({ provider, tools: TOOLS(), intentProvider: classifier, intentRouting: "on" });
  await agent.createSession({ id: "s" }).send({ messageId: "u1", text: "hola" });
  assert.equal(classifier.calls.length, 1);
  assert.deepEqual(provider.calls[0].tools, ["create_file"]);
});

test('router: intentRouting "off" desactiva todo; intents:"auto" lo rechaza', async () => {
  const provider = productionProvider({ sizeB: 1.7 });
  const classifier = fakeClassifier("FILE");
  const agent = createAgent({ provider, tools: TOOLS(), intentProvider: classifier, intentRouting: "off" });
  const session = agent.createSession({ id: "s" });
  await session.send({ messageId: "u1", text: "hola" });
  assert.equal(classifier.calls.length, 0);
  await assert.rejects(
    () => session.send({ messageId: "u2", text: "hola", intents: "auto" }),
    /intentRouting is 'off'/,
  );
});

test('router: intentRouting inválido → TypeError', () => {
  assert.throws(
    () => createAgent({ provider: productionProvider(), tools: [], intentRouting: "yes" }),
    /intentRouting must be/,
  );
});

// ---------------------------------------------------------------------------
// send({ intents }): "auto" | "off" | keywords (conviven con el router)
// ---------------------------------------------------------------------------

test('send({ intents: "auto" }) sin intentProvider → INPUT_INVALID', async () => {
  const agent = createAgent({ provider: productionProvider(), tools: TOOLS() });
  const session = agent.createSession({ id: "s" });
  await assert.rejects(
    () => session.send({ messageId: "u1", text: "hola", intents: "auto" }),
    /requires an intentProvider/,
  );
});

test('send({ intents: "auto" }) fuerza la pasada incluso con modo auto + modelo grande', async () => {
  const provider = productionProvider({ sizeB: 8 });
  const classifier = fakeClassifier("FILE");
  const agent = createAgent({ provider, tools: TOOLS(), intentProvider: classifier });
  await agent.createSession({ id: "s" }).send({ messageId: "u1", text: "hola", intents: "auto" });
  assert.equal(classifier.calls.length, 1, "el override por turno manda sobre la omisión por tamaño");
  assert.deepEqual(provider.calls[0].tools, ["create_file"]);
});

test('send({ intents: "off" }) desactiva keywords Y clasificador este turno', async () => {
  const provider = productionProvider({ sizeB: 1.7 });
  const classifier = fakeClassifier("FILE");
  const agent = createAgent({ provider, tools: TOOLS(), intentProvider: classifier });
  await agent.createSession({ id: "s" }).send({ messageId: "u1", text: "crea un archivo", intents: "off" });
  assert.equal(classifier.calls.length, 0);
  assert.ok(provider.calls[0].tools.includes("calculator"), "sin forzado de ningún tipo");
});

test("las keywords explícitas bypassan el clasificador", async () => {
  const provider = productionProvider({ sizeB: 1.7 });
  const classifier = fakeClassifier("FILE");
  const agent = createAgent({ provider, tools: TOOLS(), intentProvider: classifier });
  await agent.createSession({ id: "s" }).send({ messageId: "u1", text: "crea un archivo con hola", intents: ["file"] });
  assert.equal(classifier.calls.length, 0, "el host explícito manda: sin pasada 1");
  assert.deepEqual(provider.calls[0].tools, ["create_file"]);
});

test("intents ['calc'] por keyword: aritmética sí, rangos de años no", async () => {
  const provider = productionProvider({ sizeB: 1.7 });
  const agent = createAgent({ provider, tools: TOOLS() });
  const session = agent.createSession({ id: "s" });
  await session.send({ messageId: "u1", text: "cuanto es 17*23+45? usa la calculadora", intents: ["calc"] });
  assert.deepEqual(provider.calls[0].tools, ["calculator"]);
  // El envío forzado genera nudge+reintento (requireToolRounds 2): contar
  // las llamadas DEL SEGUNDO envío, no el índice absoluto.
  const beforeSecond = provider.calls.length;
  await session.send({ messageId: "u2", text: "compara el rango 1990-2000 de la historia", intents: ["calc"] });
  assert.ok(provider.calls[beforeSecond].tools.includes("ask_user"), "un rango de años no es aritmética");
});

// ---------------------------------------------------------------------------
// Fallos del clasificador: fallback seguro NONE
// ---------------------------------------------------------------------------

test("clasificador caído → INTENT_CLASSIFY_FAILED + turno sin forzado", async () => {
  const provider = productionProvider({ sizeB: 1.7 });
  const agent = createAgent({ provider, tools: TOOLS(), intentProvider: failingClassifier() });
  const r = await agent.createSession({ id: "s" }).send({ messageId: "u1", text: "hola" });
  assert.equal(r.status, "completed", "el turno sigue: el fallback seguro es no forzar");
  const w = r.warnings.find((x) => x.code === "INTENT_CLASSIFY_FAILED");
  assert.ok(w);
  assert.equal(w.details.code, "ERROR");
  assert.ok(provider.calls[0].tools.includes("calculator"), "sin forzado");
});

test("salida fuera de esquema → NONE (parseo medido por prefijo)", async () => {
  const provider = productionProvider({ sizeB: 1.7 });
  const classifier = fakeClassifier("JS, aquí tienes una explicación detallada...");
  const agent = createAgent({ provider, tools: TOOLS(), intentProvider: classifier });
  const r = await agent.createSession({ id: "s" }).send({ messageId: "u1", text: "hola" });
  assert.ok(provider.calls[0].tools.includes("calculator"), "fuera de esquema: sin forzado");
  assert.ok(!r.warnings.some((w) => w.code === "INTENT_CLASSIFY_FAILED"), "no es un fallo: es NONE legítimo");
});

// ---------------------------------------------------------------------------
// Runtime + switchModel + capacidades
// ---------------------------------------------------------------------------

test("runtime: intentProvider e intentRouting atraviesan y rutean", async () => {
  const provider = productionProvider({ sizeB: 1.7 });
  const classifier = fakeClassifier("SEARCH");
  const runtime = createRuntime({ provider, tools: TOOLS(), intentProvider: classifier, intentRouting: "on" });
  try {
    await runtime.send({ scopeId: "s", messageId: "u1", text: "hola" });
    assert.equal(classifier.calls.length, 1);
    assert.deepEqual(provider.calls[0].tools, ["web_search"]);
  } finally {
    await runtime.close();
  }
});

test("router: la decisión se re-evalúa por turno (switchModel a modelo grande)", async () => {
  const small = productionProvider({ sizeB: 1.7, model: "small-model" });
  const large = productionProvider({ sizeB: 8, model: "large-model" });
  const classifier = fakeClassifier("FILE");
  const runtime = createRuntime({
    provider: small,
    tools: TOOLS(),
    intentProvider: classifier,
    createProvider: ({ model }) => (model === "large-model" ? large : small),
  });
  try {
    await runtime.send({ scopeId: "s", messageId: "u1", text: "hola" });
    assert.equal(classifier.calls.length, 1, "modelo pequeño: rutear");
    await runtime.switchModel("s", { model: "large-model" });
    await runtime.send({ scopeId: "s", messageId: "u2", text: "hola" });
    assert.equal(classifier.calls.length, 1, "modelo grande: la pasada se omite sin estado extra");
    assert.ok(large.calls[0].tools.includes("calculator"), "menú completo en el grande");
  } finally {
    await runtime.close();
  }
});

test("router: kitCapabilities declara intentsClassifier", () => {
  assert.equal(kitCapabilities().intentsClassifier, true);
});