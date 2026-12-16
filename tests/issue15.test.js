import test from "node:test";
import assert from "node:assert/strict";

import { createAgent, detectCodeTruncation } from "../src/core/session.js";
import { createRuntime } from "../src/runtime/runtime.js";
import { createFakeProvider, pngBytes } from "./helpers.js";
import { kitCapabilities, KIT_CAPABILITIES } from "../src/core/capabilities.js";
import * as PUBLIC_API from "../src/index.js";
import { DEFAULT_LIMITS, resolveLimits, ATTACHMENT_TIMEOUT } from "../src/core/limits.js";

/**
 * Issue #15: 5 piezas de transporte del turno que cada host reimplementaba.
 * Las cinco son opt-in: el default (0 / false) conserva el comportamiento
 * histórico exacto.
 */

// Galimatías latino mínimo que dispara looksGarbled (repeticiones adyacentes).
const GIBBERISH = "blah blah blah blah blah blah blah blah blah blah blah blah blah blah";

// ---------------------------------------------------------------------------
// K-A — limits.emptyRetries: reintento cuando el turno no deja texto
// ---------------------------------------------------------------------------

test("#15 K-A: default (emptyRetries 0) entrega el turno vacío como antes", async () => {
  const provider = createFakeProvider({ script: [{ text: "" }] });
  const agent = createAgent({ provider, tools: [] });
  const r = await agent.createSession({ id: "s" }).send({ messageId: "u1", text: "¿Quién eres?" });
  assert.equal(r.status, "completed");
  assert.equal(r.statusReason, "empty");
  assert.ok(r.warnings.some((w) => w.code === "EMPTY_RESPONSE"));
  assert.ok(!r.warnings.some((w) => w.code === "RESPONSE_RETRIED"));
  assert.equal(provider.calls.length, 1, "sin reintento: una sola llamada al modelo");
});

test("#15 K-A: emptyRetries:1 recupera con consigna neutra y avisa RESPONSE_RETRIED", async () => {
  const provider = createFakeProvider({
    script: [
      { text: "" },
      { text: "Soy un asistente de inteligencia artificial." },
    ],
  });
  const agent = createAgent({ provider, tools: [], limits: { emptyRetries: 1 } });
  const r = await agent.createSession({ id: "s" }).send({ messageId: "u1", text: "¿Quién eres?" });
  assert.equal(r.status, "completed");
  assert.equal(r.statusReason, null);
  assert.equal(r.content[0].text, "Soy un asistente de inteligencia artificial.");
  assert.ok(!r.warnings.some((w) => w.code === "EMPTY_RESPONSE"));
  const w = r.warnings.find((x) => x.code === "RESPONSE_RETRIED");
  assert.ok(w, "debe avisar el reintento");
  assert.equal(w.details.attempts, 1);
  assert.equal(w.details.trigger, "empty");
  assert.equal(w.details.recovered, true);
  // El segundo intento lleva la consigna neutra y NO el assistant vacío.
  const second = provider.calls[1];
  const last = second.messages[second.messages.length - 1];
  assert.equal(last.role, "system");
  assert.match(last.text, /clear, coherent sentences/);
  assert.ok(!second.messages.some((m) => m.role === "assistant" && !String(m.text ?? "").trim()));
  assert.equal(provider.calls.length, 2);
});

test("#15 K-A: si el reintento también sale vacío, recovered:false y vale EMPTY_RESPONSE", async () => {
  const provider = createFakeProvider({ script: [{ text: "" }] });
  const agent = createAgent({ provider, tools: [], limits: { emptyRetries: 1 } });
  const r = await agent.createSession({ id: "s" }).send({ messageId: "u1", text: "hola" });
  assert.equal(r.status, "completed");
  assert.equal(r.statusReason, "empty");
  assert.ok(r.warnings.some((w) => w.code === "EMPTY_RESPONSE"));
  const w = r.warnings.find((x) => x.code === "RESPONSE_RETRIED");
  assert.ok(w);
  assert.equal(w.details.recovered, false);
  assert.equal(w.details.attempts, 1);
});

test("#15 K-A: el texto garbled (garbledText:warn) también dispara reintento", async () => {
  const provider = createFakeProvider({
    script: [
      { text: GIBBERISH },
      { text: "La capital de Ecuador es Quito." },
    ],
  });
  const agent = createAgent({ provider, tools: [], limits: { garbledText: "warn", emptyRetries: 1 } });
  const r = await agent.createSession({ id: "s" }).send({ messageId: "u1", text: "foto placa" });
  assert.equal(r.content[0].text, "La capital de Ecuador es Quito.");
  assert.ok(!r.warnings.some((w) => w.code === "RESPONSE_GARBLED"), "el texto final es legible");
  const w = r.warnings.find((x) => x.code === "RESPONSE_RETRIED");
  assert.ok(w);
  assert.equal(w.details.trigger, "garbled");
  assert.equal(w.details.recovered, true);
});

test("#15 K-A: si el reintento falla (provider error), vale el comportamiento previo (D-08)", async () => {
  const provider = createFakeProvider({ script: [{ text: "" }, new Error("boom")] });
  const agent = createAgent({ provider, tools: [], limits: { emptyRetries: 1, providerRetries: 0 } });
  const r = await agent.createSession({ id: "s" }).send({ messageId: "u1", text: "hola" });
  assert.equal(r.status, "completed", "el turno original (vacío) se entrega, no el error del reintento");
  assert.equal(r.statusReason, "empty");
  assert.ok(r.warnings.some((w) => w.code === "EMPTY_RESPONSE"));
  const w = r.warnings.find((x) => x.code === "RESPONSE_RETRIED");
  assert.ok(w);
  assert.equal(w.details.recovered, false);
  assert.equal(w.details.failedWith, "provider_error");
});

// ---------------------------------------------------------------------------
// K-B — limits.autoTimeoutByAttachments: presupuesto reducido por adjuntos
// ---------------------------------------------------------------------------

test("#15 K-B: adjunto grande recorta el presupuesto del turno y avisa TIMEOUT_REDUCED", async () => {
  const provider = createFakeProvider({
    script: [{ text: "ok" }],
    capabilities: { vision: true },
  });
  const agent = createAgent({
    provider,
    tools: [],
    limits: { autoTimeoutByAttachments: true, timeoutMs: 240_000 },
  });
  const r = await agent.createSession({ id: "s" }).send({
    messageId: "u1",
    text: "¿qué ves?",
    attachments: [{ name: "foto.png", mimeType: "image/png", data: pngBytes(250 * 1024) }],
  });
  assert.equal(r.status, "completed");
  const w = r.warnings.find((x) => x.code === "TIMEOUT_REDUCED");
  assert.ok(w, "debe avisar el recorte");
  assert.equal(w.details.timeoutMs, ATTACHMENT_TIMEOUT.timeoutMs);
  assert.equal(w.details.requestedMs, 240_000);
  assert.ok(w.details.attachmentBytes > ATTACHMENT_TIMEOUT.aboveBytes);
});

test("#15 K-B: default off → sin recorte aunque el adjunto sea grande", async () => {
  const provider = createFakeProvider({
    script: [{ text: "ok" }],
    capabilities: { vision: true },
  });
  const agent = createAgent({ provider, tools: [], limits: { timeoutMs: 240_000 } });
  const r = await agent.createSession({ id: "s" }).send({
    messageId: "u1",
    text: "¿qué ves?",
    attachments: [{ name: "foto.png", mimeType: "image/png", data: pngBytes(250 * 1024) }],
  });
  assert.equal(r.status, "completed");
  assert.ok(!r.warnings.some((w) => w.code === "TIMEOUT_REDUCED"));
});

test("#15 K-B: adjunto pequeño no recorta (aunque el flag esté activo)", async () => {
  const provider = createFakeProvider({
    script: [{ text: "ok" }],
    capabilities: { vision: true },
  });
  const agent = createAgent({
    provider,
    tools: [],
    limits: { autoTimeoutByAttachments: true, timeoutMs: 240_000 },
  });
  const r = await agent.createSession({ id: "s" }).send({
    messageId: "u1",
    text: "¿qué ves?",
    attachments: [{ name: "foto.png", mimeType: "image/png", data: pngBytes(64 * 1024) }],
  });
  assert.equal(r.status, "completed");
  assert.ok(!r.warnings.some((w) => w.code === "TIMEOUT_REDUCED"));
});

test("#15 K-B: un presupuesto ya menor que el tope no se sube ni se recorta", async () => {
  const provider = createFakeProvider({
    script: [{ text: "ok" }],
    capabilities: { vision: true },
  });
  // timeoutMs default (120 s) < tope (150 s): el recorte solo baja, nunca sube.
  const agent = createAgent({ provider, tools: [], limits: { autoTimeoutByAttachments: true } });
  const r = await agent.createSession({ id: "s" }).send({
    messageId: "u1",
    text: "¿qué ves?",
    attachments: [{ name: "foto.png", mimeType: "image/png", data: pngBytes(250 * 1024) }],
  });
  assert.equal(r.status, "completed");
  assert.ok(!r.warnings.some((w) => w.code === "TIMEOUT_REDUCED"));
});

// ---------------------------------------------------------------------------
// K-C — limits.continuations: continuación de código truncado
// ---------------------------------------------------------------------------

const PARTIAL_FENCED = "```js\nfunction saludar() {\n  return \"hola\";\n";
const COMPLETE_FENCED = "```js\nfunction saludar() {\n  return \"hola\";\n}\n```\nListo.";

test("#15 K-C: default off entrega el código truncado tal cual", async () => {
  const provider = createFakeProvider({ script: [{ text: PARTIAL_FENCED }] });
  const agent = createAgent({ provider, tools: [] });
  const r = await agent.createSession({ id: "s" }).send({ messageId: "u1", text: "dame código" });
  assert.equal(r.content[0].text, PARTIAL_FENCED);
  assert.ok(!r.warnings.some((w) => w.code === "RESPONSE_CONTINUED"));
  assert.equal(provider.calls.length, 1);
});

test("#15 K-C: continuations:1 cierra la valla y concatena el texto final", async () => {
  const cont = "}\n```\n\nEso es todo.";
  const provider = createFakeProvider({ script: [{ text: PARTIAL_FENCED }, { text: cont }] });
  const agent = createAgent({ provider, tools: [], limits: { continuations: 1 } });
  const r = await agent.createSession({ id: "s" }).send({ messageId: "u1", text: "dame código" });
  assert.equal(r.content[0].text, PARTIAL_FENCED + cont);
  const w = r.warnings.find((x) => x.code === "RESPONSE_CONTINUED");
  assert.ok(w);
  assert.equal(w.details.attempts, 1);
  assert.equal(w.details.resolved, true);
  assert.deepEqual(w.details.reasons, ["unclosed_fence"]);
  // El segundo intento ve el parcial (assistant) y la consigna de continuar.
  const second = provider.calls[1];
  const last = second.messages[second.messages.length - 1];
  assert.equal(last.role, "system");
  assert.match(last.text, /Continue exactly where it stopped/);
  assert.ok(second.messages.some((m) => m.role === "assistant" && m.text === PARTIAL_FENCED));
});

test("#15 K-C: si tras la continuación sigue truncado, resolved:false", async () => {
  const cont = "  console.log(\"adios\");\n";
  const provider = createFakeProvider({ script: [{ text: PARTIAL_FENCED }, { text: cont }] });
  const agent = createAgent({ provider, tools: [], limits: { continuations: 1 } });
  const r = await agent.createSession({ id: "s" }).send({ messageId: "u1", text: "dame código" });
  assert.equal(r.content[0].text, PARTIAL_FENCED + cont);
  const w = r.warnings.find((x) => x.code === "RESPONSE_CONTINUED");
  assert.ok(w);
  assert.equal(w.details.resolved, false);
  assert.equal(w.details.attempts, 1);
});

test("#15 K-C: código completo no dispara continuación", async () => {
  const provider = createFakeProvider({ script: [{ text: COMPLETE_FENCED }] });
  const agent = createAgent({ provider, tools: [], limits: { continuations: 2 } });
  const r = await agent.createSession({ id: "s" }).send({ messageId: "u1", text: "dame código" });
  assert.equal(r.content[0].text, COMPLETE_FENCED);
  assert.ok(!r.warnings.some((w) => w.code === "RESPONSE_CONTINUED"));
  assert.equal(provider.calls.length, 1);
});

test("#15 K-C: código truncado sin vallas (corchetes desequilibrados) también continúa", async () => {
  const partial = "function saludar() {\n  return \"hola\";\n";
  const cont = "}\nListo.";
  const provider = createFakeProvider({ script: [{ text: partial }, { text: cont }] });
  const agent = createAgent({ provider, tools: [], limits: { continuations: 1 } });
  const r = await agent.createSession({ id: "s" }).send({ messageId: "u1", text: "dame código" });
  assert.equal(r.content[0].text, partial + cont);
  const w = r.warnings.find((x) => x.code === "RESPONSE_CONTINUED");
  assert.ok(w);
  assert.equal(w.details.resolved, true);
  assert.deepEqual(w.details.reasons, ["unbalanced_code"]);
});

test("#15 K-C: detectCodeTruncation solo mira forma (vallas, corchetes, literales)", () => {
  assert.equal(detectCodeTruncation(""), null);
  assert.equal(detectCodeTruncation("respuesta en prosa completa."), null);
  assert.equal(detectCodeTruncation("```js\nconst x = 1;\n```"), null);
  assert.deepEqual(detectCodeTruncation("```js\nconst x = 1;\n"), { reason: "unclosed_fence" });
  assert.equal(detectCodeTruncation("const a = {b: 1}"), null);
  assert.deepEqual(detectCodeTruncation("const a = {b: 1"), { reason: "unbalanced_code", imbalance: 1 });
  // Paréntesis de prosa sin { o [: no dispara (conservador).
  assert.equal(detectCodeTruncation("plain prose (with a paren"), null);
  // Corchetes dentro de literales no cuentan (regiones valladas).
  assert.equal(detectCodeTruncation("```js\nconst s = '{';\nconsole.log(s);\n```"), null);
  // Comentarios descartados.
  assert.equal(detectCodeTruncation("```js\n// const broken = {\nconst ok = 1;\n```"), null);
  // JSON cortado sin vallas: { y [ sin cerrar.
  assert.deepEqual(detectCodeTruncation('{"a": [1, 2'), { reason: "unbalanced_code", imbalance: 2 });
});

// ---------------------------------------------------------------------------
// K-D — runtime.switchModel(scopeId, { model, keepHistory })
// ---------------------------------------------------------------------------

function modeloA() {
  return createFakeProvider({ script: [{ text: "soy A" }], model: "modelo-a" });
}
function modeloB() {
  return createFakeProvider({ script: [{ text: "soy B" }], model: "modelo-b" });
}

test("#15 K-D: switchModel con provider explícito conserva el historial", async () => {
  const providerA = modeloA();
  const providerB = modeloB();
  const runtime = createRuntime({ provider: providerA, tools: [] });
  try {
    await runtime.send({ scopeId: "chat-1", messageId: "u1", text: "hola" });
    const res = await runtime.switchModel("chat-1", { model: "modelo-b", provider: providerB });
    assert.equal(res.model, "modelo-b");
    assert.equal(res.keepHistory, true);
    const r2 = await runtime.send({ scopeId: "chat-1", messageId: "u2", text: "¿y tú?" });
    assert.equal(r2.envelope.content[0].text, "soy B");
    // El turno nuevo va al provider B y arrastra la conversación anterior.
    assert.equal(providerB.calls.length, 1);
    assert.ok(providerB.calls[0].messages.some((m) => m.role === "user" && m.text.includes("hola")));
    assert.equal(providerA.calls.length, 1, "ninguna llamada extra al provider viejo");
  } finally {
    await runtime.close();
  }
});

test("#15 K-D: keepHistory:false borra el historial y arranca limpio", async () => {
  const providerA = modeloA();
  const providerB = modeloB();
  const runtime = createRuntime({ provider: providerA, tools: [] });
  try {
    await runtime.send({ scopeId: "chat-1", messageId: "u1", text: "hola" });
    const res = await runtime.switchModel("chat-1", { model: "modelo-b", provider: providerB, keepHistory: false });
    assert.equal(res.keepHistory, false);
    const r2 = await runtime.send({ scopeId: "chat-1", messageId: "u2", text: "¿y tú?" });
    assert.equal(r2.envelope.content[0].text, "soy B");
    assert.equal(providerB.calls.length, 1);
    assert.ok(!providerB.calls[0].messages.some((m) => String(m.text ?? "").includes("hola")), "el historial quedó atrás");
  } finally {
    await runtime.close();
  }
});

test("#15 K-D: createProvider fabrica el provider y el switch sobrevive a eviction+recarga", async () => {
  const providerA = modeloA();
  const providerB = modeloB();
  const runtime = createRuntime({
    provider: providerA,
    tools: [],
    createProvider: async ({ model }) => (model === "modelo-b" ? providerB : providerA),
  });
  try {
    await runtime.send({ scopeId: "s", messageId: "u1", text: "hola" });
    await runtime.switchModel("s", { model: "modelo-b" });
    // Eviction simulada: el estado ya está persistido con el fingerprint nuevo.
    runtime.__debug.scopes().clear();
    const r = await runtime.send({ scopeId: "s", messageId: "u2", text: "¿y tú?" });
    assert.equal(r.envelope.content[0].text, "soy B");
    // Sin SESSION_RESET: la recarga reconstruye con el provider override y el
    // historial llega intacto al modelo nuevo.
    assert.ok(providerB.calls[0].messages.some((m) => String(m.text ?? "").includes("hola")));
  } finally {
    await runtime.close();
  }
});

test("#15 K-D: keepHistory:false emite session.reset con reason switchModel", async () => {
  const events = [];
  const runtime = createRuntime({
    provider: modeloA(),
    tools: [],
    hooks: { onEvent: (e) => events.push(e) },
  });
  try {
    await runtime.send({ scopeId: "s", messageId: "u1", text: "hola" });
    await runtime.switchModel("s", { provider: modeloB(), keepHistory: false });
    assert.ok(events.some((e) => e.type === "session.reset" && e.reason === "switchModel"));
  } finally {
    await runtime.close();
  }
});

test("#15 K-D: errores de uso (sin fábrica, modelo discordante, keepHistory inválido)", async () => {
  const runtime = createRuntime({ provider: modeloA(), tools: [] });
  try {
    await assert.rejects(
      () => runtime.switchModel("s", { model: "modelo-b" }),
      /createProvider|needs a provider/,
    );
    await assert.rejects(
      () => runtime.switchModel("s", { model: "modelo-b", provider: modeloA() }),
      /expected/,
    );
    await assert.rejects(
      () => runtime.switchModel("s", { provider: modeloB(), keepHistory: "yes" }),
      /keepHistory/,
    );
  } finally {
    await runtime.close();
  }
});

test("#15 K-D: con un turno en vuelo responde PROVIDER_BUSY", async () => {
  let started = false;
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  const providerA = createFakeProvider({
    script: [async () => { started = true; await gate; return { text: "soy A" }; }],
    model: "modelo-a",
  });
  const runtime = createRuntime({ provider: providerA, tools: [] });
  try {
    const inFlight = runtime.send({ scopeId: "s", messageId: "u1", text: "hola" });
    while (!started) await new Promise((resolve) => setImmediate(resolve));
    await assert.rejects(
      () => runtime.switchModel("s", { provider: modeloB(), model: "modelo-b" }),
      /in flight|PROVIDER_BUSY/,
    );
    release();
    const r = await inFlight;
    assert.equal(r.envelope.content[0].text, "soy A");
  } finally {
    await runtime.close();
  }
});

// ---------------------------------------------------------------------------
// K-E — kitCapabilities(): capacidades declaradas del kit
// ---------------------------------------------------------------------------

test("#15 K-E: kitCapabilities declara las capacidades del issue y son booleanas", () => {
  const caps = kitCapabilities();
  for (const key of [
    "statusReason", "garbledText", "searchIntent", "attachmentOverflow", "sources",
    "emptyRetries", "autoTimeoutByAttachments", "codeContinuations", "switchModel",
    "envelopeLanguages", "requireTool", "perTurnTimeout", "finalAnswerWithoutTools",
  ]) {
    assert.equal(caps[key], true, `capability ${key} debe declararse`);
  }
  assert.ok(Object.values(caps).every((v) => typeof v === "boolean"), "todo booleano");
  assert.ok(Object.isFrozen(KIT_CAPABILITIES), "el registro es inmutable");
  caps.statusReason = false; // la copia es del host
  assert.equal(KIT_CAPABILITIES.statusReason, true, "mutar la copia no toca el registro");
});

test("#15 K-E: el API público reexporta kitCapabilities", () => {
  assert.equal(typeof PUBLIC_API.kitCapabilities, "function");
  assert.ok(PUBLIC_API.KIT_CAPABILITIES);
});

// ---------------------------------------------------------------------------
// Límites: validación de las claves nuevas
// ---------------------------------------------------------------------------

test("#15 limits: emptyRetries/continuations/autoTimeoutByAttachments validan", () => {
  assert.equal(DEFAULT_LIMITS.emptyRetries, 0);
  assert.equal(DEFAULT_LIMITS.continuations, 0);
  assert.equal(DEFAULT_LIMITS.autoTimeoutByAttachments, false);
  assert.equal(resolveLimits({ emptyRetries: 1 }).emptyRetries, 1);
  assert.equal(resolveLimits({ continuations: 2 }).continuations, 2);
  assert.throws(() => resolveLimits({ emptyRetries: -1 }), TypeError);
  assert.throws(() => resolveLimits({ continuations: 1.5 }), TypeError);
  assert.throws(() => resolveLimits({ autoTimeoutByAttachments: "yes" }), TypeError);
  assert.equal(resolveLimits({ autoTimeoutByAttachments: true }).autoTimeoutByAttachments, true);
});