import test from "node:test";
import assert from "node:assert/strict";

import { createAgent } from "../src/core/session.js";
import { createRuntime } from "../src/runtime/runtime.js";
import { kitCapabilities } from "../src/core/capabilities.js";
import { createFakeProvider } from "./helpers.js";

/**
 * Issue #22: switchModel no re-ajustaba los límites del scope — la sesión
 * conservaba el presupuesto del modelo anterior (TURN_TIMEOUT a los 360 s con
 * 900 s previstos). Fix: switchModel({ limits }) + session.setLimits +
 * override por scope que sobrevive a eviction+recarga.
 */

function modelo(name) {
  return createFakeProvider({ script: [{ text: `ok ${name}` }], model: name });
}

test("#22: switchModel({ limits }) re-ajusta el presupuesto del scope (escenario del issue)", async () => {
  const runtime = createRuntime({
    provider: modelo("lfm3-omni:2b"),
    tools: [],
    limits: { timeoutMs: 360_000, maxToolRounds: 2 },
  });
  try {
    await runtime.send({ scopeId: "s", messageId: "u1", text: "hola" });
    // lfm3-omni:2b (360 s) → bonsai-2 (900 s): el turno nuevo debe nacer con
    // el presupuesto del modelo nuevo, no con el viejo.
    await runtime.switchModel("s", {
      model: "bonsai-2:latest",
      provider: modelo("bonsai-2:latest"),
      limits: { timeoutMs: 900_000, maxToolRounds: 4 },
    });
    const session = await runtime.getSession("s");
    assert.equal(session.limits.timeoutMs, 900_000);
    assert.equal(session.limits.maxToolRounds, 4);
    const r = await runtime.send({ scopeId: "s", messageId: "u2", text: "extrae la factura" });
    assert.equal(r.envelope.status, "completed");
  } finally {
    await runtime.close();
  }
});

test("#22: un timeoutMs solo arrastra providerTimeoutMs (regla de suggestLimits)", async () => {
  const runtime = createRuntime({ provider: modelo("a"), tools: [], limits: { timeoutMs: 360_000 } });
  try {
    await runtime.send({ scopeId: "s", messageId: "u1", text: "hola" });
    await runtime.switchModel("s", { model: "b", provider: modelo("b"), limits: { timeoutMs: 900_000 } });
    const session = await runtime.getSession("s");
    assert.equal(session.limits.timeoutMs, 900_000);
    assert.equal(session.limits.providerTimeoutMs, 900_000, "el deadline por llamada no se queda con el del modelo viejo");
    assert.equal(session.limits.maxToolRounds, 3, "merge: las claves no pasadas conservan el valor vigente");
  } finally {
    await runtime.close();
  }
});

test("#22: sin limits, switchModel conserva el presupuesto (comportamiento histórico)", async () => {
  const runtime = createRuntime({ provider: modelo("a"), tools: [], limits: { timeoutMs: 360_000 } });
  try {
    await runtime.send({ scopeId: "s", messageId: "u1", text: "hola" });
    await runtime.switchModel("s", { model: "b", provider: modelo("b") });
    const session = await runtime.getSession("s");
    assert.equal(session.limits.timeoutMs, 360_000);
  } finally {
    await runtime.close();
  }
});

test("#22: los límites sobreviven a eviction+recarga (override por scope)", async () => {
  const providerB = modelo("b");
  const runtime = createRuntime({ provider: modelo("a"), tools: [], limits: { maxToolRounds: 2 } });
  try {
    await runtime.send({ scopeId: "s", messageId: "u1", text: "hola" });
    await runtime.switchModel("s", { model: "b", provider: providerB, limits: { timeoutMs: 900_000 } });
    // Eviction simulada: el estado está persistido; la recarga reconstruye el
    // agent con los overrides del scope (provider Y límites).
    runtime.__debug.scopes().clear();
    const r = await runtime.send({ scopeId: "s", messageId: "u2", text: "¿y tú?" });
    assert.equal(r.envelope.status, "completed");
    const session = await runtime.getSession("s");
    assert.equal(session.limits.timeoutMs, 900_000);
    assert.equal(session.limits.maxToolRounds, 2, "las claves no pasadas NO vuelven a los defaults tras recargar");
    assert.ok(providerB.calls[0].messages.some((m) => String(m.text ?? "").includes("hola")), "historial intacto");
  } finally {
    await runtime.close();
  }
});

test("#22: keepHistory:false + limits — el scope nuevo nace con el presupuesto fusión", async () => {
  const runtime = createRuntime({ provider: modelo("a"), tools: [], limits: { maxToolRounds: 2 } });
  try {
    await runtime.send({ scopeId: "s", messageId: "u1", text: "hola" });
    await runtime.switchModel("s", { model: "b", provider: modelo("b"), keepHistory: false, limits: { timeoutMs: 900_000 } });
    const r = await runtime.send({ scopeId: "s", messageId: "u2", text: "hola de nuevo" });
    assert.equal(r.envelope.content[0].text, "ok b");
    const session = await runtime.getSession("s");
    assert.equal(session.limits.timeoutMs, 900_000);
    assert.equal(session.limits.maxToolRounds, 2, "fusión con la base del runtime");
  } finally {
    await runtime.close();
  }
});

test("#22: limits inválidos fallan sin efectos (provider intacto)", async () => {
  const providerA = modelo("a");
  const runtime = createRuntime({ provider: providerA, tools: [] });
  try {
    await runtime.send({ scopeId: "s", messageId: "u1", text: "hola" });
    await assert.rejects(
      () => runtime.switchModel("s", { model: "b", provider: modelo("b"), limits: { timeoutMs: -1 } }),
      TypeError,
    );
    const session = await runtime.getSession("s");
    assert.equal(session.limits.timeoutMs, 120_000, "default del runtime, sin cambios");
    // El turno siguiente sigue con el provider viejo: la validación fue TEMPRANA.
    const r = await runtime.send({ scopeId: "s", messageId: "u2", text: "otra" });
    assert.equal(r.envelope.content[0].text, "ok a");
  } finally {
    await runtime.close();
  }
});

test("#22: session.setLimits fusiona, valida y bloquea con turno en vuelo", async () => {
  const agent = createAgent({
    provider: createFakeProvider({ script: [{ text: "ok" }] }),
    tools: [],
    limits: { timeoutMs: 100_000, maxToolRounds: 5 },
  });
  const session = agent.createSession({ id: "s" });
  session.setLimits({ timeoutMs: 200_000 });
  assert.equal(session.limits.timeoutMs, 200_000);
  assert.equal(session.limits.providerTimeoutMs, 200_000, "drag");
  assert.equal(session.limits.maxToolRounds, 5, "merge, no replace");
  assert.throws(() => session.setLimits({ timeoutMs: 0 }), TypeError);
  assert.throws(() => session.setLimits("no-es-objeto"), TypeError);

  // Con un turno en vuelo: SESSION_CONCURRENT (mutar límites a mitad cambiaría
  // el contrato del turno en curso).
  let started = false;
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  const slow = createFakeProvider({ script: [async () => { started = true; await gate; return { text: "ok" }; }] });
  const slowSession = createAgent({ provider: slow, tools: [] }).createSession({ id: "s2" });
  const inFlight = slowSession.send({ messageId: "u1", text: "hola" });
  while (!started) await new Promise((resolve) => setImmediate(resolve));
  assert.throws(() => slowSession.setLimits({ timeoutMs: 1 }), /in flight/);
  release();
  await inFlight;
});

test("#22: kitCapabilities declara switchModelLimitsRefit", () => {
  assert.equal(kitCapabilities().switchModelLimitsRefit, true);
});