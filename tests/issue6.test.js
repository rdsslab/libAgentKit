import test from "node:test";
import assert from "node:assert/strict";

import { createAgent } from "../src/core/session.js";
import { defineTool } from "../src/core/tools.js";
import { detectSimulatedToolCalls } from "../src/core/session.js";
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

function calcTool() {
  return defineTool({
    name: "calculator",
    description: "calc",
    parameters: { type: "object", properties: { expression: { type: "string" } }, required: ["expression"], additionalProperties: false },
    handler: async ({ expression }) => String(expression),
  });
}

test("issue6: detecta pseudollamada a tool registrada en bloque de código", () => {
  const text = "```javascript\nconst resultado = await web_search({ query: \"alcalde de guayaquil electo este año\", max_results: 5 });\nconsole.log(resultado);\n```";
  const hits = detectSimulatedToolCalls(text, ["web_search", "calculator"]);
  assert.deepEqual(hits.map((h) => h.tool), ["web_search"]);
});

test("issue6: no dispara por mención sin llamada de código", () => {
  const text = "Puedes usar web_search para buscar en internet cuando lo necesites.";
  assert.deepEqual(detectSimulatedToolCalls(text, ["web_search"]), []);
});

test("issue6: simulación sin ejecución => reintento; si el reintento ejecuta la tool, se entrega bien y no se commitea la simulada", async () => {
  const provider = createFakeProvider({
    script: [
      { text: "```js\nconst r = await web_search({ query: \"alcalde guayaquil\" });\nconsole.log(r);\n```", toolCalls: [] },
      { text: "", toolCalls: [{ name: "web_search", arguments: { query: "alcalde guayaquil" } }] },
      { text: "El alcalde electo es X.", toolCalls: [] },
    ],
  });
  const agent = createAgent({ provider, tools: [webSearchTool()] });
  const session = agent.createSession({ id: "s" });
  const result = await session.send({ messageId: "u1", text: "Busca en Internet quién es el alcalde de Guayaquil electo este año" });

  assert.equal(result.status, "completed");
  assert.equal(result.content[0].text, "El alcalde electo es X.");
  assert.ok(result.warnings.some((w) => w.code === "TOOL_SIMULATED_IN_TEXT" && w.details?.retried === true && w.details?.stillSimulated === false));
  // La respuesta simulada no quedó en historial; sí la buena.
  const history = session.exportState().session.history;
  assert.equal(history.filter((m) => m.role === "assistant").length, 1);
  assert.equal(history.at(-1).text, "El alcalde electo es X.");
  assert.equal(result.toolExecutions.some((e) => e.tool === "web_search" && e.ok), true);
});

test("issue6: si el reintento también simula, se entrega con warning y NO se commitea", async () => {
  const simulated = "```js\nconst r = await web_search({ query: \"alcalde\" });\n```";
  const provider = createFakeProvider({
    script: [
      { text: simulated, toolCalls: [] },
      { text: simulated, toolCalls: [] },
    ],
  });
  const agent = createAgent({ provider, tools: [webSearchTool()] });
  const session = agent.createSession({ id: "s" });
  const result = await session.send({ messageId: "u1", text: "Busca alcalde" });

  assert.equal(result.status, "completed");
  assert.equal(result.statusReason, "tool_simulated");
  const w = result.warnings.find((x) => x.code === "TOOL_SIMULATED_IN_TEXT");
  assert.ok(w);
  assert.deepEqual(w.details.tools, ["web_search"]);
  assert.equal(w.details.retried, true);
  assert.equal(w.details.stillSimulated, true);
  assert.equal(w.details.committed, false);
  // Se entrega el texto (para que el host decida) pero NO se commitea.
  assert.equal(result.content[0].text, simulated);
  const history = session.exportState().session.history;
  const assistants = history.filter((m) => m.role === "assistant");
  assert.equal(assistants.length, 1, "se cierra el par con marcador, sin contaminar con la simulación (issue #8)");
  assert.equal(assistants[0].text, "");
  assert.deepEqual(assistants[0].noResponse, { reason: "simulated" });
  assert.equal(history.some((m) => m.text === simulated), false, "la respuesta simulada no entra al historial");
  assert.equal(history.at(-1).role, "assistant");
});

test("issue6: calculator simulada también se detecta", async () => {
  const provider = createFakeProvider({
    script: [
      { text: "```js\nconst r = await calculator({ expression: \"128*7.9/17\" });\n```", toolCalls: [] },
      { text: "59.482...", toolCalls: [] },
    ],
  });
  const agent = createAgent({ provider, tools: [calcTool()] });
  const session = agent.createSession({ id: "s" });
  const result = await session.send({ messageId: "u1", text: "¿Cuánto es 128*7.9/17?" });
  assert.ok(result.warnings.some((w) => w.code === "TOOL_SIMULATED_IN_TEXT"));
  assert.equal(result.content[0].text, "59.482...");
  assert.equal(session.exportState().session.history.at(-1).text, "59.482...");
});
