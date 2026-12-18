import test from "node:test";
import assert from "node:assert/strict";

import { createAgent } from "../src/core/session.js";
import { createRuntime } from "../src/runtime/runtime.js";
import { createFakeProvider, tinyPng } from "./helpers.js";

/**
 * Issue #27 (aislamiento de adjuntos por turno): send({ attachmentIsolation })
 * inyecta una nota de sistema al final de los mensajes cuando el turno trae
 * adjuntos aceptados — los modelos pequeños (medido: lfm3-omni:2b, turnos
 * 314/318) describen la imagen actual con datos de adjuntos MENCIONADOS en el
 * historial. Default off = comportamiento histórico.
 */

const IMG = () => ({ data: tinyPng(), mimeType: "image/png", name: "foto.png" });
const isolationNotes = (call) => call.messages.filter((m) => m.role === "system" && /ATTACHMENTS: the only image/.test(m.text ?? ""));
const visionProvider = (script) => createFakeProvider({ script, capabilities: { vision: true, toolCalling: true } });

test("#27: con adjuntos + knob on → nota de aislamiento al final de los mensajes", async () => {
  const provider = visionProvider([{ text: "veo una factura" }]);
  const agent = createAgent({ provider, tools: [] });
  const r = await agent.createSession({ id: "s" }).send({
    messageId: "u1",
    text: "¿qué dice?",
    attachments: [IMG()],
    attachmentIsolation: true,
  });
  assert.equal(r.status, "completed");
  const notes = isolationNotes(provider.calls[0]);
  assert.equal(notes.length, 1);
  // Va DESPUÉS del mensaje del usuario (el modelo la lee junto a la generación).
  const userIdx = provider.calls[0].messages.findLastIndex((m) => m.role === "user");
  assert.ok(provider.calls[0].messages.indexOf(notes[0]) > userIdx);
  assert.match(notes[0].text, /DIFFERENT turn/);
  assert.match(notes[0].text, /THIS message/);
});

test("#27: default off = comportamiento histórico (sin nota)", async () => {
  const provider = visionProvider([{ text: "ok" }]);
  const agent = createAgent({ provider, tools: [] });
  await agent.createSession({ id: "s" }).send({ messageId: "u1", text: "mira", attachments: [IMG()] });
  assert.equal(isolationNotes(provider.calls[0]).length, 0);
});

test("#27: knob on SIN adjuntos en el turno → sin nota (no molesta a los turnos de texto)", async () => {
  const provider = visionProvider([{ text: "hola" }]);
  const agent = createAgent({ provider, tools: [] });
  await agent.createSession({ id: "s" }).send({ messageId: "u1", text: "hola", attachmentIsolation: true });
  assert.equal(isolationNotes(provider.calls[0]).length, 0);
});

test("#27: adjunto descartado por capacidades (vision desconocida) → sin nota", async () => {
  // El gate D-07 omite la imagen (visión unknown): el modelo NO ve imagen
  // alguna y la nota mentiría — ATTACHMENTS ya señala el omisión.
  const provider = createFakeProvider({ script: [{ text: "no veo nada" }] }); // sin capability vision
  const agent = createAgent({ provider, tools: [] });
  const r = await agent.createSession({ id: "s" }).send({
    messageId: "u1",
    text: "mira",
    attachments: [IMG()],
    attachmentIsolation: true,
  });
  assert.ok(r.warnings.some((w) => w.code === "CAPABILITY_UNSUPPORTED"));
  assert.equal(isolationNotes(provider.calls[0]).length, 0, "accepted vacío: la nota no aplica");
});

test("#27: la nota protege del historial — turno 2 con imagen tras menciones del turno 1", async () => {
  // Escenario medido (turno 318): el turno 1 habla de "la factura de
  // lavandería" en texto; el turno 2 llega con imagen nueva + knob. La nota
  // va en el turno 2 (el historial del turno 1 ya es intocable).
  const provider = visionProvider([{ text: "anoté la factura" }, { text: "el json con los datos" }]);
  const agent = createAgent({ provider, tools: [] });
  const session = agent.createSession({ id: "s" });
  await session.send({ messageId: "u1", text: "guarda esto: la factura de lavandería" });
  assert.equal(isolationNotes(provider.calls[0]).length, 0);
  await session.send({ messageId: "u2", text: "guarda todos los datos en un archivo json", attachments: [IMG()], attachmentIsolation: true });
  assert.equal(isolationNotes(provider.calls[1]).length, 1, "la nota viaja en el turno con imagen");
});

test("#27: convive con la nota de idioma — la de idioma queda SIEMPRE última", async () => {
  const provider = visionProvider([{ text: "ok" }]);
  const agent = createAgent({ provider, tools: [] });
  await agent.createSession({ id: "s" }).send({
    messageId: "u1",
    text: "mira",
    attachments: [IMG()],
    attachmentIsolation: true,
    language: "es",
  });
  const call = provider.calls[0];
  const sysIdx = call.messages.map((m, i) => (m.role === "system" ? i : -1)).filter((i) => i >= 0);
  const last = call.messages.at(-1);
  assert.equal(last.role, "system");
  assert.match(last.text, /ENTIRE reply in Spanish/, "idioma última, junto a la generación (#19)");
  const iso = call.messages.find((m) => /ATTACHMENTS: the only image/.test(m.text ?? ""));
  assert.ok(iso);
  assert.ok(call.messages.indexOf(iso) < call.messages.length - 1, "aislamiento antes que idioma");
  assert.ok(sysIdx.length >= 2);
});

test("#27: la nota sobrevive a los reintentos de recuperación (messages compartido)", async () => {
  const provider = visionProvider([{ text: "" }, { text: "recuperado" }]);
  const agent = createAgent({ provider, tools: [], limits: { emptyRetries: 1 } });
  const r = await agent.createSession({ id: "s" }).send({
    messageId: "u1",
    text: "mira",
    attachments: [IMG()],
    attachmentIsolation: true,
  });
  assert.equal(r.content[0].text, "recuperado");
  assert.equal(isolationNotes(provider.calls[0]).length, 1);
  assert.equal(isolationNotes(provider.calls[1]).length, 1, "el reintento reenvía la nota");
});

test("#27: attachmentIsolation no booleano → INPUT_INVALID", async () => {
  const agent = createAgent({ provider: visionProvider([{ text: "ok" }]), tools: [] });
  const session = agent.createSession({ id: "s" });
  await assert.rejects(
    () => session.send({ messageId: "u1", text: "mira", attachmentIsolation: "yes" }),
    /attachmentIsolation must be a boolean/,
  );
});

test("#27: el runtime atraviesa attachmentIsolation", async () => {
  const provider = visionProvider([{ text: "ok" }]);
  const runtime = createRuntime({ provider, tools: [] });
  try {
    const out = await runtime.send({
      scopeId: "s",
      messageId: "u1",
      text: "mira",
      attachments: [IMG()],
      attachmentIsolation: true,
    });
    assert.equal(out.envelope.status, "completed");
    assert.equal(isolationNotes(provider.calls[0]).length, 1);
  } finally {
    await runtime.close();
  }
});