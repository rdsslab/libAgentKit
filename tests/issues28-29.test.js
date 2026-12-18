import test from "node:test";
import assert from "node:assert/strict";

import { createAgent, detectRepeatInAnswer } from "../src/core/session.js";
import { resolveLimits } from "../src/core/limits.js";
import { createFakeProvider, tinyPng } from "./helpers.js";

/**
 * Issues #28 / #29 (release 1.22.0), misma ronda de medición 2026-12-18
 * (qwen3.5:0.8b, bot puente OpenFusionAPI):
 *  #28 — attachmentIsolation insuficiente en <1B: la nota sola no basta. Se
 *        reforza la nota (manda ignorar descripciones del historial/resumen) y
 *        se añade el modo "strict", que RETIRA del contexto las respuestas que
 *        describieron adjuntos de turnos anteriores (señal estructural vía el
 *        metadato `attachments`, sin heurística de texto).
 *  #29 — bucle generativo intra-answer (findStuckRepeat solo mira el historial):
 *        nuevo límite repeatInAnswer "off"|"warn"|"reject" con detector
 *        estructural de bloques repetidos.
 */

const IMG = (name = "foto.png") => ({ data: tinyPng(), mimeType: "image/png", name });
const visionProvider = (script) => createFakeProvider({ script, capabilities: { vision: true, toolCalling: true } });

// Respuesta en bucle: 3 ítems numerados casi idénticos (el caso medido).
const LOOP_ANSWER = [
  "Aquí están las personas de la imagen:",
  "1. **Otro estudiante** - Vestimenta idéntica a la primera (uniforme verde oscuro); cabello corto oscuro.",
  "2. **Otro estudiante** - Vestimenta idéntica a la primera (uniforme verde oscuro); cabello corto oscuro.",
  "3. **Otro estudiante** - Vestimenta idéntica a la primera (uniforme verde oscuro); cabello corto oscuro.",
].join("\n");

const LEGIT_ANSWER = [
  "Pasos para exportar:",
  "1. Abre el archivo y selecciona la opción de exportar",
  "2. Haz clic en el botón de guardar cambios",
  "3. Espera a que el proceso termine por completo",
].join("\n");

// ---------------------------------------------------------------------------
// #29 — detectRepeatInAnswer (unidad)
// ---------------------------------------------------------------------------

test("#29: detectRepeatInAnswer caza el bucle numerado medido", () => {
  const r = detectRepeatInAnswer(LOOP_ANSWER);
  assert.ok(r, "debe detectarlo");
  assert.equal(r.blocks, 3);
  assert.match(r.example, /otro estudiante/i);
});

test("#29: detectRepeatInAnswer calla ante listas legítimas y texto corto", () => {
  assert.equal(detectRepeatInAnswer(LEGIT_ANSWER), null, "prefijos distintos: sin bucle");
  assert.equal(detectRepeatInAnswer("ok\nok\nok"), null, "fragmentos triviales");
  assert.equal(detectRepeatInAnswer("app.js\napp.test.js\napp.config.js"), null, "nombres de archivo cortos");
  assert.equal(detectRepeatInAnswer(null), null);
  assert.equal(detectRepeatInAnswer(""), null);
});

// ---------------------------------------------------------------------------
// #29 — repeatInAnswer (warn / reject / off)
// ---------------------------------------------------------------------------

test('#29: repeatInAnswer "warn" → REPEAT_IN_ANSWER + la respuesta se entrega', async () => {
  const provider = visionProvider([{ text: LOOP_ANSWER }]);
  const agent = createAgent({ provider, tools: [], limits: { repeatInAnswer: "warn" } });
  const r = await agent.createSession({ id: "s" }).send({ messageId: "u1", text: "enumera las personas" });
  assert.equal(r.status, "completed", "warn no descarta: el host decide");
  assert.equal(r.rejected, false);
  const w = r.warnings.find((x) => x.code === "REPEAT_IN_ANSWER");
  assert.ok(w, "warning emitido");
  assert.equal(w.details.blocks, 3);
  assert.match(w.details.example, /otro estudiante/i);
  assert.ok(r.content.some((b) => b.type === "text"), "el texto se entrega (warn)");
});

test('#29: repeatInAnswer "reject" → respuesta descartada + marcador noResponse', async () => {
  const provider = visionProvider([{ text: LOOP_ANSWER }]);
  const agent = createAgent({ provider, tools: [], limits: { repeatInAnswer: "reject" } });
  const session = agent.createSession({ id: "s" });
  const r = await session.send({ messageId: "u1", text: "enumera las personas" });
  assert.equal(r.rejected, true);
  assert.equal(r.rejectReason, "repeat_in_answer");
  assert.ok(r.warnings.some((x) => x.code === "REPEAT_IN_ANSWER"));
  // El bucle NO se commitea: la entrada assistant es un marcador noResponse.
  const state = session.exportState();
  const assistantEntries = state.session.history.filter((e) => e.role === "assistant");
  assert.equal(assistantEntries.length, 1);
  assert.equal(assistantEntries[0].text, "", "texto del bucle nunca commiteado");
  assert.ok(assistantEntries[0].noResponse, "marcador noResponse");
});

test('#29: default "off" → bucle entregado sin warning (comportamiento histórico)', async () => {
  const provider = visionProvider([{ text: LOOP_ANSWER }]);
  const agent = createAgent({ provider, tools: [] });
  const r = await agent.createSession({ id: "s" }).send({ messageId: "u1", text: "enumera" });
  assert.equal(r.status, "completed");
  assert.ok(!r.warnings.some((x) => x.code === "REPEAT_IN_ANSWER"), "sin detector: sin warning");
  assert.ok(r.content.some((b) => b.type === "text"));
});

test('#29: respuesta legítima con "warn" → sin falso positivo', async () => {
  const provider = visionProvider([{ text: LEGIT_ANSWER }]);
  const agent = createAgent({ provider, tools: [], limits: { repeatInAnswer: "warn" } });
  const r = await agent.createSession({ id: "s" }).send({ messageId: "u1", text: "cómo exporto" });
  assert.ok(!r.warnings.some((x) => x.code === "REPEAT_IN_ANSWER"), "lista legítima: silencio");
});

test('#29: repeatInAnswer inválido → TypeError (resolveLimits)', () => {
  assert.equal(resolveLimits({ repeatInAnswer: "warn" }).repeatInAnswer, "warn");
  assert.equal(resolveLimits({ repeatInAnswer: "reject" }).repeatInAnswer, "reject");
  assert.equal(resolveLimits({}).repeatInAnswer, "off", "default off = histórico");
  assert.throws(() => resolveLimits({ repeatInAnswer: "yes" }), /repeatInAnswer must be/);
  assert.throws(() => resolveLimits({ repeatInAnswer: true }), TypeError);
});

// ---------------------------------------------------------------------------
// #28 — attachmentIsolation "strict" + nota reforzada
// ---------------------------------------------------------------------------

test("#28: la nota reforzada manda ignorar descripciones del historial/resumen", async () => {
  const provider = visionProvider([{ text: "veo un aula" }]);
  const agent = createAgent({ provider, tools: [] });
  await agent.createSession({ id: "s" }).send({
    messageId: "u1", text: "describe", attachments: [IMG()], attachmentIsolation: true,
  });
  const note = provider.calls[0].messages.find((m) => m.role === "system" && /ATTACHMENTS:/.test(m.text ?? ""));
  assert.ok(note);
  assert.match(note.text, /IGNORE any description of images or videos/i, "instrucción de qué hacer (#28)");
  assert.match(note.text, /OTHER turns/i);
});

test('#28: "strict" retira del contexto la descripción de un adjunto anterior', async () => {
  // Turno 1: foto + respuesta que la describe. Turno 2: video nuevo + strict.
  const provider = visionProvider([
    { text: "La imagen muestra estudiantes en uniforme verde oscuro." },
    { text: "Es un video de un aula vacía." },
  ]);
  const agent = createAgent({ provider, tools: [] });
  const session = agent.createSession({ id: "s" });
  await session.send({ messageId: "u1", text: "¿quiénes hay?", attachments: [IMG("aula.png")] });
  await session.send({ messageId: "u2", text: "describe el video", attachments: [IMG("video.png")], attachmentIsolation: "strict" });

  const turn2 = provider.calls[1].messages;
  const contaminated = turn2.some((m) => /uniforme verde oscuro/.test(m.text ?? ""));
  assert.equal(contaminated, false, "la descripción vieja NO puede colar en la ventana");
  const withheld = turn2.find((m) => /withheld in this turn \(attachmentIsolation: strict\)/.test(m.text ?? ""));
  assert.ok(withheld, "marcador de retiro en su lugar");
  assert.equal(withheld.role, "assistant", "par usuario/assistant intacto");
  // La nota reforzada también viaja en strict.
  assert.ok(turn2.some((m) => m.role === "system" && /ATTACHMENTS:/.test(m.text ?? "")));
});

test('#28: modo "note" (true) NO retira el historial (solo la nota)', async () => {
  const provider = visionProvider([
    { text: "La imagen muestra estudiantes en uniforme verde oscuro." },
    { text: "Es un video de un aula vacía." },
  ]);
  const agent = createAgent({ provider, tools: [] });
  const session = agent.createSession({ id: "s" });
  await session.send({ messageId: "u1", text: "¿quiénes hay?", attachments: [IMG("aula.png")] });
  await session.send({ messageId: "u2", text: "describe el video", attachments: [IMG("video.png")], attachmentIsolation: true });

  const turn2 = provider.calls[1].messages;
  assert.ok(turn2.some((m) => /uniforme verde oscuro/.test(m.text ?? "")), "note mode deja el historial intacto");
  assert.ok(!turn2.some((m) => /withheld in this turn/.test(m.text ?? "")), "sin marcador en note mode");
});

test('#28: "strict" SIN adjunto nuevo → sin retiro ni nota (no pierde contexto gratis)', async () => {
  const provider = visionProvider([
    { text: "La imagen muestra estudiantes en uniforme verde oscuro." },
    { text: "Son tres estudiantes." },
  ]);
  const agent = createAgent({ provider, tools: [] });
  const session = agent.createSession({ id: "s" });
  await session.send({ messageId: "u1", text: "¿quiénes hay?", attachments: [IMG("aula.png")] });
  await session.send({ messageId: "u2", text: "¿y ahora?", attachmentIsolation: "strict" }); // sin adjunto

  const turn2 = provider.calls[1].messages;
  assert.ok(turn2.some((m) => /uniforme verde oscuro/.test(m.text ?? "")), "sin adjunto nuevo: historial intacto");
  assert.ok(!turn2.some((m) => /ATTACHMENTS:/.test(m.text ?? "")), "sin adjunto: no hay nada que aislar");
});

test("#28: el retiro NO toca el historial persistido (exportState intacto)", async () => {
  const provider = visionProvider([
    { text: "La imagen muestra estudiantes en uniforme verde oscuro." },
    { text: "Es un video." },
  ]);
  const agent = createAgent({ provider, tools: [] });
  const session = agent.createSession({ id: "s" });
  await session.send({ messageId: "u1", text: "¿quiénes?", attachments: [IMG("aula.png")] });
  await session.send({ messageId: "u2", text: "video", attachments: [IMG("v.png")], attachmentIsolation: "strict" });
  const state = session.exportState();
  const firstAssistant = state.session.history.find((e) => e.role === "assistant" && !e.noResponse);
  assert.match(firstAssistant.text, /uniforme verde oscuro/, "el historial guarda el texto real");
});

test("#28: attachmentIsolation inválido → INPUT_INVALID", async () => {
  const agent = createAgent({ provider: visionProvider([{ text: "ok" }]), tools: [] });
  const session = agent.createSession({ id: "s" });
  await assert.rejects(
    () => session.send({ messageId: "u1", text: "mira", attachmentIsolation: "yes" }),
    /attachmentIsolation must be a boolean or "strict"/,
  );
});