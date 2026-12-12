import test from "node:test";
import assert from "node:assert/strict";

import { DEFAULT_LIMITS, resolveLimits } from "../src/core/limits.js";
import { resolveModelProfile, suggestLimits, detectHostHints } from "../src/providers/model-profile.js";
import { suggestLimitsForOllamaModel } from "../src/providers/capabilities.js";
import { createBatteriesRuntime, createBatteriesRuntimeAsync, autoLimitsFromProvider } from "../compose/batteries-runtime.js";
import { createOpenAICompatibleProvider } from "../src/providers/openai-compat.js";
import { createAgent } from "../src/core/session.js";

/**
 * Alineación de deadlines y auto-ajuste por modelo/entorno (revisión 1.5).
 *
 * La invariante: el deadline por llamada al proveedor nunca gobierna más que
 * el del turno. Antes, los defaults eran 120 s de turno vs 240 s de proveedor:
 * el segundo jamás disparaba (config fantasma) y los reintentos eran ilusorios.
 */

// ---------------------------------------------------------------------------
// 1. Invariante en resolveLimits (núcleo)
// ---------------------------------------------------------------------------

test("limits: los defaults están alineados (provider <= turno)", () => {
  assert.ok(DEFAULT_LIMITS.providerTimeoutMs <= DEFAULT_LIMITS.timeoutMs,
    `provider ${DEFAULT_LIMITS.providerTimeoutMs} no puede exceder turno ${DEFAULT_LIMITS.timeoutMs}`);
});

test("limits: providerTimeoutMs no explícito SIGUE a timeoutMs", () => {
  const resolved = resolveLimits({ timeoutMs: 600_000 });
  assert.equal(resolved.providerTimeoutMs, 600_000);
});

test("limits: providerTimeoutMs explícito mayor se clampa al turno (config fantasma)", () => {
  const resolved = resolveLimits({ timeoutMs: 120_000, providerTimeoutMs: 240_000 });
  assert.equal(resolved.timeoutMs, 120_000);
  assert.equal(resolved.providerTimeoutMs, 120_000);
});

test("limits: providerTimeoutMs explícito menor se respeta (techo interno)", () => {
  // El patrón de la auditoría: cortar una llamada colgada antes del turno.
  const resolved = resolveLimits({ timeoutMs: 3_000, providerTimeoutMs: 80 });
  assert.equal(resolved.providerTimeoutMs, 80);
});

test("limits: providerTimeoutMs solo, mayor que el default del turno, se clampa", () => {
  const resolved = resolveLimits({ providerTimeoutMs: 240_000 });
  assert.equal(resolved.providerTimeoutMs, resolved.timeoutMs);
});

test("limits: la invariante se cumple para cualquier combinación", () => {
  for (const turn of [1_000, 60_000, 120_000, 600_000]) {
    for (const provider of [1_000, 80, 240_000, 900_000]) {
      const resolved = resolveLimits({ timeoutMs: turn, providerTimeoutMs: provider });
      assert.ok(resolved.providerTimeoutMs <= resolved.timeoutMs,
        `turn=${turn} provider=${provider} → ${resolved.providerTimeoutMs} > ${resolved.timeoutMs}`);
    }
  }
});

// ---------------------------------------------------------------------------
// 2. Perfil por modelo: timeouts derivados y alineados
// ---------------------------------------------------------------------------

test("perfil: timeout por clase de tamaño (evidencia del corpus en CPU-only)", () => {
  const cases = [
    [0.8, "tiny", 240_000],        // imagen 0.8B midió 183 s
    [2, "small", 360_000],         // landing 2B ~300 s
    [4, "medium-cpu", 600_000],    // matemáticas 4B midió 497 s
    [14, "large-cpu", 900_000],
    [null, "safe-default", 360_000],
  ];
  for (const [size, name, expected] of cases) {
    const profile = resolveModelProfile({ parameterSizeB: size });
    assert.equal(profile.name, name);
    assert.equal(profile.limits.timeoutMs, expected, `clase ${name}`);
    assert.equal(profile.limits.providerTimeoutMs, expected, `clase ${name} alineado`);
  }
});

test("perfil: host no CPU-only (GPU/API remota) usa el default rápido", () => {
  const profile = resolveModelProfile({ parameterSizeB: 4, host: { cpuOnly: false } });
  assert.equal(profile.limits.timeoutMs, 120_000);
});

test("perfil: host.timeoutScale escala el timeout derivado (dial de entorno)", () => {
  const profile = resolveModelProfile({ parameterSizeB: 4, host: { cpuOnly: true, timeoutScale: 0.5 } });
  assert.equal(profile.limits.timeoutMs, 300_000);
  assert.ok(profile.notes.some((n) => n.includes("timeoutScale")));
});

test("perfil: el timeout nunca baja del mínimo aunque la escala sea absurda", () => {
  const profile = resolveModelProfile({ parameterSizeB: 0.8, host: { cpuOnly: true, timeoutScale: 0.0001 } });
  assert.ok(profile.limits.timeoutMs >= 30_000);
});

test("suggestLimits: overrides explícitos ganan y el provider sigue al turno", () => {
  assert.deepEqual(
    suggestLimits({ parameterSizeB: 4, overrides: { timeoutMs: 900_000 } }).limits,
    { timeoutMs: 900_000, providerTimeoutMs: 900_000 },
  );
  assert.deepEqual(
    suggestLimits({ parameterSizeB: 4, overrides: { timeoutMs: 900_000, providerTimeoutMs: 300_000 } }).limits,
    { timeoutMs: 900_000, providerTimeoutMs: 300_000 },
  );
  const withRounds = suggestLimits({ parameterSizeB: 4, overrides: { maxToolRounds: 6 } }).limits;
  assert.equal(withRounds.maxToolRounds, 6);
  assert.deepEqual(
    { timeoutMs: withRounds.timeoutMs, providerTimeoutMs: withRounds.providerTimeoutMs },
    { timeoutMs: 600_000, providerTimeoutMs: 600_000 },
  );
});

test("detectHostHints: deriva RAM e hilos del entorno real", () => {
  const hints = detectHostHints();
  assert.equal(hints.cpuOnly, true); // conservador: no es detectable desde Node
  assert.ok(hints.ramGb > 0);
  assert.ok(hints.numThread >= 1);
  assert.equal(hints.timeoutScale, 1);
});

// ---------------------------------------------------------------------------
// 3. suggestLimitsForOllamaModel: detección real → límites, fallo → safe-default
// ---------------------------------------------------------------------------

function ollamaFetch({ parameterSize = "4B", contextLength = 32768 } = {}) {
  return async (url) => {
    if (String(url).includes("/api/tags")) {
      return new Response(JSON.stringify({ models: [{ name: "m", details: { parameter_size: parameterSize, family: "qwen" } }] }), { status: 200 });
    }
    return new Response(JSON.stringify({ model_info: { "qwen.context_length": contextLength } }), { status: 200 });
  };
}

test("ollama: límites derivados del modelo detectado", async () => {
  const profile = await suggestLimitsForOllamaModel({ baseUrl: "http://fake", model: "m", fetchImpl: ollamaFetch() });
  assert.equal(profile.name, "medium-cpu"); // 4B
  assert.deepEqual(profile.limits, { timeoutMs: 600_000, providerTimeoutMs: 600_000 });
  assert.equal(profile.detected.parameterSizeB, 4);
});

test("ollama: endpoint caído cae a safe-default sin lanzar", async () => {
  const profile = await suggestLimitsForOllamaModel({
    baseUrl: "http://fake",
    model: "m",
    fetchImpl: async () => { throw new Error("ECONNREFUSED"); },
  });
  assert.equal(profile.name, "safe-default");
  assert.deepEqual(profile.limits, { timeoutMs: 360_000, providerTimeoutMs: 360_000 });
});

test("ollama: el override explícito del host gana a lo detectado", async () => {
  const profile = await suggestLimitsForOllamaModel({ baseUrl: "http://fake", model: "m", fetchImpl: ollamaFetch(), overrides: { timeoutMs: 1_200_000 } });
  assert.deepEqual(profile.limits, { timeoutMs: 1_200_000, providerTimeoutMs: 1_200_000 });
});

// ---------------------------------------------------------------------------
// 4. Baterías: limits "auto" (sync best-effort y async con detección)
// ---------------------------------------------------------------------------

function fakeOllamaProvider({ parameterSizeB = 4 } = {}) {
  return {
    id: "ollama",
    model: "fake:4b",
    capabilities() { return { vision: { value: "unknown", source: "none" }, toolCalling: { value: "unknown", source: "none" }, contextWindow: { value: null, source: "none" } }; },
    modelInfo() { return { parameterSize: `${parameterSizeB}B`, parameterSizeB, family: "qwen", contextLength: 32768 }; },
    async chat() { return { text: "ok", toolCalls: [], usage: null }; },
  };
}

test("baterías: autoLimitsFromProvider deriva de modelInfo()", () => {
  assert.deepEqual(autoLimitsFromProvider(fakeOllamaProvider({ parameterSizeB: 4 })), { timeoutMs: 600_000, providerTimeoutMs: 600_000 });
});

test("baterías: provider sin modelInfo cae a safe-default", () => {
  const bare = { id: "openai", model: "m", capabilities() { return {}; }, async chat() { return { text: "", toolCalls: [] }; } };
  assert.deepEqual(autoLimitsFromProvider(bare), { timeoutMs: 360_000, providerTimeoutMs: 360_000 });
});

test("baterías: limits 'auto' crea un runtime utilizable", async () => {
  const runtime = createBatteriesRuntime({ provider: fakeOllamaProvider(), tools: [], calculator: false, webSearch: false, fetchPage: false, createFile: false });
  assert.equal(typeof runtime.send, "function");
  await runtime.close({});
});

test("baterías: la variante async refresca capacidades y resuelve límites del modelo", async () => {
  let refreshed = false;
  const provider = fakeOllamaProvider();
  provider.refreshCapabilities = async () => { refreshed = true; };
  const runtime = await createBatteriesRuntimeAsync({ provider, tools: [], calculator: false, webSearch: false, fetchPage: false, createFile: false, limits: "auto" });
  assert.equal(refreshed, true);
  await runtime.close({});
});

test("baterías: la variante async no lanza aunque la detección falle", async () => {
  const provider = fakeOllamaProvider();
  provider.refreshCapabilities = async () => { throw new Error("down"); };
  const runtime = await createBatteriesRuntimeAsync({ provider, tools: [], calculator: false, webSearch: false, fetchPage: false, createFile: false, limits: "auto" });
  await runtime.close({});
});

// ---------------------------------------------------------------------------
// 5. Integración: el turno sigue acotado con la regla de seguimiento
// ---------------------------------------------------------------------------

test("integración: subir timeoutMs no desprotege el turno (provider sigue y el turno manda)", async () => {
  const started = Date.now();
  const provider = createOpenAICompatibleProvider({
    baseUrl: "http://fake/v1",
    model: "m",
    fetchImpl: () => new Promise(() => {}), // nunca responde
  });
  const session = createAgent({ provider, tools: [] })
    .createSession({ id: "s", limits: { timeoutMs: 400, providerRetries: 0 } });
  const envelope = await session.send({ messageId: "m1", text: "hola" });
  assert.ok(["failed", "cancelled"].includes(envelope.status), `status: ${envelope.status}`);
  assert.ok(Date.now() - started < 3_000, "el turno debe liquidarse en torno al deadline, no colgarse");
});
