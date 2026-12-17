import test from "node:test";
import assert from "node:assert/strict";

import { createAgent, detectConservativeLanguage } from "../src/core/session.js";
import { resolveLimits } from "../src/core/limits.js";
import { createFakeProvider } from "./helpers.js";

/**
 * Issue #21: recuperaciones de transporte opt-in (defaults = comportamiento
 * histórico) + detector de idioma compartido.
 *   1. limits.languageRetries  → LANGUAGE_RETRIED
 *   2. garbledText: "reject"   → rechazo automático sin confirm()
 *   3. limits.stuckRetries     → STUCK_RETRIED (sessionReset siempre false)
 *   4. detectConservativeLanguage + send({ language: "auto" })
 */

const GIBBERISH = "blah blah blah blah blah blah blah blah blah blah blah blah blah blah";
const EN_ANSWER = "The mayor of Guayaquil has been in office since the last election. He was born there.";
const ES_ANSWER = "El alcalde de Guayaquil está en el cargo desde las últimas elecciones. Nació allí.";

// ---------------------------------------------------------------------------
// 1. limits.languageRetries
// ---------------------------------------------------------------------------

test("#21: default 0 — desvío de idioma solo se señala (comportamiento histórico)", async () => {
  const provider = createFakeProvider({ script: [{ text: EN_ANSWER }] });
  const agent = createAgent({ provider, tools: [] });
  const r = await agent.createSession({ id: "s" }).send({ messageId: "u1", text: "¿quién es el alcalde?", language: "es" });
  assert.ok(r.warnings.some((w) => w.code === "LANGUAGE_DEVIATION"));
  assert.ok(!r.warnings.some((w) => w.code === "LANGUAGE_RETRIED"));
  assert.equal(provider.calls.length, 1);
});

test("#21: languageRetries:1 recupera el idioma con consigna del kit", async () => {
  const provider = createFakeProvider({ script: [{ text: EN_ANSWER }, { text: ES_ANSWER }] });
  const agent = createAgent({ provider, tools: [], limits: { languageRetries: 1 } });
  const r = await agent.createSession({ id: "s" }).send({ messageId: "u1", text: "¿quién es el alcalde?", language: "es" });
  assert.equal(r.content[0].text, ES_ANSWER);
  assert.ok(!r.warnings.some((w) => w.code === "LANGUAGE_DEVIATION"), "recuperado: ya no hay desvío");
  const w = r.warnings.find((x) => x.code === "LANGUAGE_RETRIED");
  assert.ok(w);
  assert.equal(w.details.attempts, 1);
  assert.equal(w.details.recovered, true);
  // La consigna es del kit (modo reescritura, misma respuesta sin info nueva).
  const second = provider.calls[1];
  const note = second.messages.find((m) => m.role === "system" && /Rewrite the SAME answer in Spanish/.test(m.text ?? ""));
  assert.ok(note, "segunda llamada lleva la consigna de reescritura");
});

test("#21: languageRetries agotados — recovered:false + LANGUAGE_DEVIATION persiste", async () => {
  const provider = createFakeProvider({ script: [{ text: EN_ANSWER }, { text: "Another English answer about the mayor of the city." }] });
  const agent = createAgent({ provider, tools: [], limits: { languageRetries: 1 } });
  const r = await agent.createSession({ id: "s" }).send({ messageId: "u1", text: "¿quién es el alcalde?", language: "es" });
  const retried = r.warnings.find((x) => x.code === "LANGUAGE_RETRIED");
  assert.ok(retried);
  assert.equal(retried.details.recovered, false);
  assert.ok(r.warnings.some((w) => w.code === "LANGUAGE_DEVIATION"), "el desvío final sigue señalado");
  assert.equal(r.status, "completed", "la recuperación no cambia el estado");
});

// ---------------------------------------------------------------------------
// 2. garbledText: "reject"
// ---------------------------------------------------------------------------

test("#21: garbledText 'reject' rechaza el galimatías sin confirm() del host", async () => {
  const provider = createFakeProvider({ script: [{ text: GIBBERISH }] });
  const agent = createAgent({ provider, tools: [], limits: { garbledText: "reject" } });
  const session = agent.createSession({ id: "s" });
  const r = await session.send({ messageId: "u1", text: "foto placa" });
  assert.equal(r.status, "completed");
  assert.ok(r.warnings.some((w) => w.code === "RESPONSE_GARBLED"));
  assert.equal(r.rejected, true);
  assert.equal(r.rejectReason, "garbled_text");
  // El texto malo NO se commitea: marcador noResponse (mismo camino que confirm()).
  const history = session.exportState().session.history;
  const assistant = history.find((e) => e.role === "assistant");
  assert.equal(assistant.text, "");
  assert.ok(assistant.noResponse, "marcador noResponse en el commit");
});

test("#21: garbledText 'warn' conserva el comportamiento histórico (no rechaza)", async () => {
  const provider = createFakeProvider({ script: [{ text: GIBBERISH }] });
  const agent = createAgent({ provider, tools: [], limits: { garbledText: "warn" } });
  const session = agent.createSession({ id: "s" });
  const r = await session.send({ messageId: "u1", text: "foto placa" });
  assert.ok(r.warnings.some((w) => w.code === "RESPONSE_GARBLED"));
  assert.equal(r.rejected, false);
  assert.equal(r.rejectReason, null);
  const history = session.exportState().session.history;
  const assistant = history.find((e) => e.role === "assistant");
  assert.equal(assistant.text, GIBBERISH, "warn commitea el texto (el host decide)");
});

test("#21: 'reject' + emptyRetries:1 intenta recuperar antes de rechazar", async () => {
  const provider = createFakeProvider({ script: [{ text: GIBBERISH }, { text: "La placa muestra el vehículo con su matrícula visible." }] });
  const agent = createAgent({ provider, tools: [], limits: { garbledText: "reject", emptyRetries: 1 } });
  const r = await agent.createSession({ id: "s" }).send({ messageId: "u1", text: "foto placa" });
  assert.equal(r.rejected, false, "recuperado: no hay nada que rechazar");
  assert.ok(!r.warnings.some((w) => w.code === "RESPONSE_GARBLED"));
  assert.equal(r.content[0].text, "La placa muestra el vehículo con su matrícula visible.");
});

test("#21: garbledText acepta 'reject' y rechaza valores inválidos", () => {
  assert.equal(resolveLimits({ garbledText: "reject" }).garbledText, "reject");
  assert.throws(() => resolveLimits({ garbledText: "nope" }), TypeError);
  assert.throws(() => resolveLimits({ garbledText: true }), TypeError);
  assert.equal(resolveLimits({ languageRetries: 2 }).languageRetries, 2);
  assert.equal(resolveLimits({ stuckRetries: 1 }).stuckRetries, 1);
  assert.throws(() => resolveLimits({ languageRetries: -1 }), TypeError);
  assert.throws(() => resolveLimits({ stuckRetries: 0.5 }), TypeError);
});

// ---------------------------------------------------------------------------
// 3. limits.stuckRetries
// ---------------------------------------------------------------------------

test("#21: default 0 — respuesta atrapada solo se señala", async () => {
  const provider = createFakeProvider({ script: [{ text: "no puedo verificar eso" }, { text: "no puedo verificar eso" }] });
  const agent = createAgent({ provider, tools: [] });
  const session = agent.createSession({ id: "s" });
  await session.send({ messageId: "u1", text: "¿puedes?" });
  const r = await session.send({ messageId: "u2", text: "¿y ahora?" });
  assert.ok(r.warnings.some((w) => w.code === "RESPONSE_STUCK_REPEAT"));
  assert.ok(!r.warnings.some((w) => w.code === "STUCK_RETRIED"));
});

test("#21: stuckRetries:1 rompe el bucle con consigna del kit", async () => {
  const provider = createFakeProvider({
    script: [{ text: "no puedo verificar eso" }, { text: "no puedo verificar eso" }, { text: "No, en realidad puedo resumirte lo único confirmado." }],
  });
  const agent = createAgent({ provider, tools: [], limits: { stuckRetries: 1 } });
  const session = agent.createSession({ id: "s" });
  await session.send({ messageId: "u1", text: "¿puedes?" });
  const r = await session.send({ messageId: "u2", text: "¿y ahora?" });
  assert.equal(r.content[0].text, "No, en realidad puedo resumirte lo único confirmado.");
  assert.ok(!r.warnings.some((w) => w.code === "RESPONSE_STUCK_REPEAT"), "recuperado: el texto final ya no repite");
  const w = r.warnings.find((x) => x.code === "STUCK_RETRIED");
  assert.ok(w);
  assert.equal(w.details.attempts, 1);
  assert.equal(w.details.recovered, true);
  assert.equal(w.details.sessionReset, false, "el kit nunca resetea la sesión solo");
  const note = provider.calls[2].messages.find((m) => m.role === "system" && /repeated an answer you already gave/.test(m.text ?? ""));
  assert.ok(note, "el reintento lleva la consigna de no repetición");
});

test("#21: stuckRetries agotados — la señal persiste con recovered:false", async () => {
  const provider = createFakeProvider({ script: [{ text: "loops" }, { text: "loops" }, { text: "loops" }] });
  const agent = createAgent({ provider, tools: [], limits: { stuckRetries: 1 } });
  const session = agent.createSession({ id: "s" });
  await session.send({ messageId: "u1", text: "a" });
  const r = await session.send({ messageId: "u2", text: "b" });
  assert.ok(r.warnings.some((w) => w.code === "RESPONSE_STUCK_REPEAT"));
  const w = r.warnings.find((x) => x.code === "STUCK_RETRIED");
  assert.ok(w);
  assert.equal(w.details.recovered, false);
  assert.equal(w.details.sessionReset, false);
});

// ---------------------------------------------------------------------------
// 4. Detector de idioma compartido + send({ language: "auto" })
// ---------------------------------------------------------------------------

test("#21: detectConservativeLanguage decide por function words, no por acentos", () => {
  assert.equal(detectConservativeLanguage("La capital de Ecuador es Quito"), "es");
  assert.equal(detectConservativeLanguage("hola que tal como estas"), "es");
  assert.equal(detectConservativeLanguage("The mayor of Guayaquil has been in office"), "en");
  assert.equal(detectConservativeLanguage("what is the capital of Ecuador?"), "en");
  // El caso "Raúl" del issue: un nombre acentuado NO etiqueta el texto.
  assert.equal(detectConservativeLanguage("Raúl"), null);
  assert.equal(detectConservativeLanguage("hola"), null, "saludo sin function words: sin decisión");
  assert.equal(detectConservativeLanguage("42 Berlin Tokyo"), null);
  assert.equal(detectConservativeLanguage(""), null);
  assert.equal(detectConservativeLanguage(null), null);
});

test("#21: send({ language: 'auto' }) resuelve con el detector del kit", async () => {
  const provider = createFakeProvider({ script: [{ text: ES_ANSWER }, { text: EN_ANSWER }] });
  const agent = createAgent({ provider, tools: [] });
  const session = agent.createSession({ id: "s" });
  // Usuario en español → nota en español.
  const r1 = await session.send({ messageId: "u1", text: "cuéntame qué es Guayaquil, por favor", language: "auto" });
  assert.equal(r1.status, "completed");
  const note1 = provider.calls[0].messages.find((m) => m.role === "system" && /ENTIRE reply/.test(m.text ?? ""));
  assert.ok(note1 && /Spanish/.test(note1.text), "nota en español para texto ES");
  // Usuario en inglés → nota en inglés.
  const r2 = await session.send({ messageId: "u2", text: "what is the capital of Ecuador?", language: "auto" });
  const note2 = provider.calls[1].messages.find((m) => m.role === "system" && /ENTIRE reply/.test(m.text ?? ""));
  assert.ok(note2 && /English/.test(note2.text), "nota en inglés para texto EN");
});

test("#21: 'auto' sin decisión (saludo) no inyecta nota ni señal", async () => {
  const provider = createFakeProvider({ script: [{ text: "¡Hola! ¿En qué puedo ayudarte hoy?" }] });
  const agent = createAgent({ provider, tools: [] });
  const r = await agent.createSession({ id: "s" }).send({ messageId: "u1", text: "hola", language: "auto" });
  assert.equal(r.status, "completed");
  const note = provider.calls[0].messages.find((m) => m.role === "system" && /ENTIRE reply/.test(m.text ?? ""));
  assert.ok(!note, "sin decisión: sin nota");
  assert.ok(!r.warnings.some((w) => w.code === "LANGUAGE_DEVIATION"));
});

test("#21: language inválido incluye 'auto' en el mensaje de error", async () => {
  const provider = createFakeProvider({ script: [{ text: "ok" }] });
  const agent = createAgent({ provider, tools: [] });
  const session = agent.createSession({ id: "s" });
  await assert.rejects(() => session.send({ messageId: "u1", text: "hola", language: "fr" }), /language must be one of: es, en, auto/);
});