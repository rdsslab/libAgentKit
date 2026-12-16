import test from "node:test";
import assert from "node:assert/strict";

import { createAgent } from "../src/core/session.js";
import { defineTool } from "../src/core/tools.js";
import { createFakeProvider } from "./helpers.js";

function webSearchTool() {
  return defineTool({
    name: "web_search",
    description: "search web",
    parameters: { type: "object", properties: { query: { type: "string" } }, required: ["query"], additionalProperties: false },
    output: "json",
    handler: async ({ query }) => ({ results: [{ title: "R", url: "https://example.com", snippet: query }] }),
  });
}

test("issue7: turno vacío (rounds agotadas, sin texto) no deja la pregunta colgada en el contexto", async () => {
  const provider = createFakeProvider({
    script: [
      // Turno 1: usa la tool, agota rondas y la redacción final también queda vacía.
      { text: "", toolCalls: [{ name: "web_search", arguments: { query: "alcalde guayaquil" } }] },
      { text: "", toolCalls: [{ name: "web_search", arguments: { query: "alcalde guayaquil electo" } }] },
      { text: "", toolCalls: [] }, // finalAnswerWithoutTools => vacío
      // Turno 2: responde al tema nuevo.
      { text: "La última falla crítica de Debian es ...", toolCalls: [] },
    ],
  });
  const agent = createAgent({ provider, tools: [webSearchTool()], limits: { maxToolRounds: 2 } });
  const session = agent.createSession({ id: "s" });

  const r1 = await session.send({ messageId: "u1", text: "Busca en Internet quien fue el alcalde electo de guayaquil este año" });
  assert.equal(r1.status, "completed");
  assert.ok(r1.warnings.some((w) => w.code === "EMPTY_RESPONSE"));
  assert.ok(r1.warnings.some((w) => w.code === "TOOL_LIMIT_ROUNDS"));

  // El historial NO debe dejar la pregunta colgada: debe haber un par user+assistant.
  const historyAfterR1 = session.exportState().session.history;
  assert.equal(historyAfterR1.filter((m) => m.role === "user").length, 1);
  assert.equal(historyAfterR1.filter((m) => m.role === "assistant").length, 1);
  const assistant1 = historyAfterR1.find((m) => m.role === "assistant");
  assert.equal(assistant1.text, "");
  assert.deepEqual(assistant1.noResponse, { reason: "vacía" });

  // Turno 2: el modelo debe ver el cierre como nota de sistema, no un assistant vacío colgado.
  const r2 = await session.send({ messageId: "u2", text: "Busca cual es la última falla de seguridad crítica encontrada en gnu/debian" });
  assert.equal(r2.content[0].text, "La última falla crítica de Debian es ...");

  const lastCall = provider.calls.at(-1);
  const assistantMsgs = lastCall.messages.filter((m) => m.role === "assistant");
  assert.equal(assistantMsgs.some((m) => m.text === ""), false, "no debe haber assistant vacío colgado");
  const systemMsgs = lastCall.messages.filter((m) => m.role === "system");
  assert.ok(systemMsgs.some((m) => m.text.includes("no produjo respuesta") && m.text.includes("vacía")), "cierre visible como nota de sistema");
  assert.equal(assistantMsgs.some((m) => m.text.includes("sin respuesta")), false, "no debe aparecer marcador imitable en rol assistant");
});

test("issue7: respuesta vacía sin tools también cierra el par con marcador", async () => {
  const provider = createFakeProvider({
    script: [
      { text: "", toolCalls: [] }, // turno 1 vacío
      { text: "respuesta real", toolCalls: [] }, // turno 2
    ],
  });
  const agent = createAgent({ provider, tools: [webSearchTool()] });
  const session = agent.createSession({ id: "s" });

  const r1 = await session.send({ messageId: "u1", text: "hola" });
  assert.equal(r1.status, "completed");
  assert.ok(r1.warnings.some((w) => w.code === "EMPTY_RESPONSE"));

  const history = session.exportState().session.history;
  assert.deepEqual(history.map((m) => m.role), ["user", "assistant"]);
  assert.equal(history[1].text, "");
  assert.deepEqual(history[1].noResponse, { reason: "vacía" });

  await session.send({ messageId: "u2", text: "otra cosa" });
  const lastCall = provider.calls.at(-1);
  const assistantMsgs = lastCall.messages.filter((m) => m.role === "assistant");
  assert.equal(assistantMsgs.some((m) => m.text === ""), false);
  assert.ok(lastCall.messages.some((m) => m.role === "system" && m.text.includes("vacía")));
});

test("issue7: respuesta de solo espacios también usa marcador (no cuelga)", async () => {
  const provider = createFakeProvider({
    script: [
      { text: "   \n  ", toolCalls: [] },
      { text: "ok", toolCalls: [] },
    ],
  });
  const agent = createAgent({ provider, tools: [] });
  const session = agent.createSession({ id: "s" });
  const r1 = await session.send({ messageId: "u1", text: "pregunta" });
  assert.ok(r1.warnings.some((w) => w.code === "EMPTY_RESPONSE"));
  const history = session.exportState().session.history;
  assert.equal(history[1].text, "");
  assert.deepEqual(history[1].noResponse, { reason: "vacía" });
});
