import test from "node:test";
import assert from "node:assert/strict";

import { createAgent } from "../src/core/session.js";
import { createRuntime } from "../src/runtime/runtime.js";
import { createFakeProvider } from "./helpers.js";

/**
 * Issue #19: knob de idioma por turno `send({ language })`.
 * - Inyecta una nota de sistema en el turno (el host no puede: send() no
 *   acepta system, y hostPrefix compite mal con contextos largos).
 * - Señal LANGUAGE_DEVIATION cuando la respuesta se aparta del idioma pedido
 *   con evidencia decidida; en duda, el kit calla (detector conservador).
 */

const hasDeviation = (envelope) => envelope.warnings.some((w) => w.code === "LANGUAGE_DEVIATION");
const lastSystemNote = (call) => [...call.messages].reverse().find((m) => m.role === "system");

test("#19: send({ language: 'es' }) inyecta nota de sistema pidiendo español", async () => {
  const provider = createFakeProvider({ script: [{ text: "Claro, con gusto te ayudo. ¿Sobre qué quieres saber?" }] });
  const agent = createAgent({ provider, tools: [] });
  const r = await agent.createSession({ id: "s" }).send({ messageId: "u1", text: "cuéntame", language: "es" });
  assert.equal(r.status, "completed");
  assert.ok(!hasDeviation(r), "respuesta en español: sin desvío");
  const note = lastSystemNote(provider.calls[0]);
  assert.ok(note, "debe inyectar una nota de sistema");
  assert.match(note.text, /Spanish/);
  assert.match(note.text, /ENTIRE reply/);
});

test("#19: respuesta EN con language 'es' → LANGUAGE_DEVIATION (evidencia decidida)", async () => {
  const provider = createFakeProvider({
    script: [{ text: "The mayor of Guayaquil has been in office since the last election. He was born there." }],
  });
  const agent = createAgent({ provider, tools: [] });
  const r = await agent.createSession({ id: "s" }).send({ messageId: "u1", text: "¿quién es el alcalde?", language: "es" });
  assert.equal(r.status, "completed", "la señal no cambia el estado del turno");
  const w = r.warnings.find((x) => x.code === "LANGUAGE_DEVIATION");
  assert.ok(w, "desvío decidido debe avisarse");
  assert.equal(w.details.requested, "es");
  assert.equal(w.details.detected, "en");
});

test("#19: síntesis larga con fuentes EN dentro de respuesta ES no da falso positivo", async () => {
  // El caso t15 del issue: fuentes citadas en inglés, pero la SÍNTESIS en
  // español. Cualquier marca ES gana → sin desvío.
  const synthesis = "Según las fuentes consultadas, Aquiles Álvarez (born April 12, 1984) es el alcalde de Guayaquil. La noticia fue publicada por el diario El Telégrafo y confirms por varios medios.";
  const provider = createFakeProvider({ script: [{ text: synthesis }] });
  const agent = createAgent({ provider, tools: [] });
  const r = await agent.createSession({ id: "s" }).send({ messageId: "u1", text: "resume", language: "es" });
  assert.ok(!hasDeviation(r), "síntesis ES con citas EN no debe marcarse");
});

test("#19: español corto SIN tildes no da falso positivo (function words)", async () => {
  // detectLanguage puro diría "en" (sin acentos); la señal usa function words.
  const provider = createFakeProvider({ script: [{ text: "hola que tal como estas yo bien" }] });
  const agent = createAgent({ provider, tools: [] });
  const r = await agent.createSession({ id: "s" }).send({ messageId: "u1", text: "saludo", language: "es" });
  assert.ok(!hasDeviation(r), "function words ES deben ganar al heurístico de acentos");
});

test("#19: respuesta EN con language 'en' no da desvío; ES con language 'en' sí", async () => {
  const enProvider = createFakeProvider({ script: [{ text: "The capital of Ecuador is Quito, and it is a great city." }] });
  const enAgent = createAgent({ provider: enProvider, tools: [] });
  const en = await enAgent.createSession({ id: "s" }).send({ messageId: "u1", text: "capital?", language: "en" });
  assert.ok(!hasDeviation(en));

  const esProvider = createFakeProvider({ script: [{ text: "La capital de Ecuador es Quito y es una ciudad muy importante del país." }] });
  const esAgent = createAgent({ provider: esProvider, tools: [] });
  const es = await esAgent.createSession({ id: "s" }).send({ messageId: "u1", text: "capital?", language: "en" });
  const w = es.warnings.find((x) => x.code === "LANGUAGE_DEVIATION");
  assert.ok(w);
  assert.equal(w.details.requested, "en");
  assert.equal(w.details.detected, "es");
});

test("#19: texto ambiguo (sin function words claros) → el kit calla (unknown)", async () => {
  const provider = createFakeProvider({ script: [{ text: "42 Berlin Tokyo" }] });
  const agent = createAgent({ provider, tools: [] });
  const r = await agent.createSession({ id: "s" }).send({ messageId: "u1", text: "?", language: "es" });
  assert.ok(!hasDeviation(r), "en duda, silencio");
});

test("#19: sin send({ language }) no se inyecta nota ni señal (default intacto)", async () => {
  const provider = createFakeProvider({ script: [{ text: "The mayor has been in office." }] });
  const agent = createAgent({ provider, tools: [] });
  const r = await agent.createSession({ id: "s" }).send({ messageId: "u1", text: "who?" });
  assert.equal(r.status, "completed");
  assert.ok(!hasDeviation(r));
  // Sin nota de idioma inyectada (la única nota system posible sería la de searchIntent).
  const notes = provider.calls[0].messages.filter((m) => m.role === "system" && /ENTIRE reply/.test(m.text ?? ""));
  assert.equal(notes.length, 0);
});

test("#19: language inválido → INPUT_INVALID (solo es/en)", async () => {
  const provider = createFakeProvider({ script: [{ text: "ok" }] });
  const agent = createAgent({ provider, tools: [] });
  const session = agent.createSession({ id: "s" });
  await assert.rejects(() => session.send({ messageId: "u1", text: "hola", language: "fr" }), /language must be one of: es, en/);
  await assert.rejects(() => session.send({ messageId: "u2", text: "hola", language: "de" }), /language must be one of: es, en/);
});

test("#19: la nota de idioma sobrevive a emptyRetries (comparte messages)", async () => {
  const provider = createFakeProvider({ script: [{ text: "" }, { text: "Sí, puedo ayudarte con eso." }] });
  const agent = createAgent({ provider, tools: [], limits: { emptyRetries: 1 } });
  const r = await agent.createSession({ id: "s" }).send({ messageId: "u1", text: "puedes?", language: "es" });
  assert.equal(r.content[0].text, "Sí, puedo ayudarte con eso.");
  // El reintento (llamada 2) debe seguir llevando la nota de idioma (la última
  // nota system es la consigna de reintento; la de idioma viaja en `messages`).
  const notes = provider.calls[1].messages.filter((m) => m.role === "system" && /Spanish/.test(m.text ?? ""));
  assert.equal(notes.length, 1, "la nota persists tras el reintento");
});

test("#19: el runtime reenvía language a la sesión", async () => {
  const provider = createFakeProvider({ script: [{ text: "Entendido, te respondo en español." }] });
  const runtime = createRuntime({ provider, tools: [] });
  try {
    const out = await runtime.send({ scopeId: "chat-1", messageId: "u1", text: "hola", language: "es" });
    assert.equal(out.envelope.status, "completed");
    assert.ok(!hasDeviation(out.envelope));
    const note = lastSystemNote(provider.calls[0]);
    assert.ok(note && /Spanish/.test(note.text));
  } finally {
    await runtime.close();
  }
});