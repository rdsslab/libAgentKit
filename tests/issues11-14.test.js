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
    handler: async ({ query }) => ({ results: [{ title: "R", url: "https://example.com", snippet: query, text: "contenido extraído" }] }),
  });
}

function echoTool() {
  return defineTool({
    name: "echo",
    description: "echo",
    parameters: { type: "object", properties: { value: { type: "string" } }, required: ["value"], additionalProperties: false },
    handler: async ({ value }) => `echo:${value}`,
  });
}

test("#14.1: toolSimulationRetries configurable (2 retries recupera)", async () => {
  const provider = createFakeProvider({
    script: [
      { text: "```js\nawait web_search({ query: 'x' })\n```", toolCalls: [] }, // simula
      { text: "```js\nawait web_search({ query: 'x' })\n```", toolCalls: [] }, // simula otra vez
      { text: "", toolCalls: [{ name: "web_search", arguments: { query: "x" } }] }, // llama bien
      { text: "resultado ok", toolCalls: [] },
    ],
  });
  const agent = createAgent({ provider, tools: [webSearchTool()], limits: { toolSimulationRetries: 2 } });
  const r = await agent.createSession({ id: "s" }).send({ messageId: "u1", text: "busca x" });
  assert.equal(r.content[0].text, "resultado ok");
  const w = r.warnings.find((x) => x.code === "TOOL_SIMULATED_IN_TEXT");
  assert.ok(w);
  assert.equal(w.details.stillSimulated, false);
  assert.equal(w.details.attempts, 2);
});

test("#14.3: timeoutMs por turno (override)", async () => {
  const provider = createFakeProvider({ script: [{ text: "ok", toolCalls: [] }] });
  const agent = createAgent({ provider, tools: [echoTool()] });
  const session = agent.createSession({ id: "s" });
  const r = await session.send({ messageId: "u1", text: "hola", timeoutMs: 5000 });
  assert.equal(r.status, "completed");
});

test("#12: envelope.language best-effort", async () => {
  const provider = createFakeProvider({
    script: [
      { text: "Hola, ¿cómo estás?", toolCalls: [] },
      { text: "The capital is Paris.", toolCalls: [] },
    ],
  });
  const agent = createAgent({ provider, tools: [echoTool()] });
  const session = agent.createSession({ id: "s" });
  const r1 = await session.send({ messageId: "u1", text: "hola" });
  assert.equal(r1.language, "es");
  const r2 = await session.send({ messageId: "u2", text: "hi" });
  assert.equal(r2.language, "en");
});

test("#11: searchIntent=force fuerza web_search cuando detecta intención", async () => {
  const provider = createFakeProvider({
    script: [
      { text: "", toolCalls: [{ name: "web_search", arguments: { query: "alcalde guayaquil" } }] },
      { text: "El alcalde es X", toolCalls: [] },
    ],
  });
  const agent = createAgent({ provider, tools: [webSearchTool(), echoTool()] });
  const session = agent.createSession({ id: "s" });
  const r = await session.send({ messageId: "u1", text: "Busca en Internet quién es el alcalde de Guayaquil", searchIntent: "force" });
  assert.equal(r.status, "completed");
  assert.deepEqual(provider.calls[0].tools, ["web_search"]);
});

test("#11: searchIntent no pisa requireTool explícito", async () => {
  const provider = createFakeProvider({
    script: [
      { text: "", toolCalls: [{ name: "echo", arguments: { value: "x" } }] },
      { text: "ok", toolCalls: [] },
    ],
  });
  const agent = createAgent({ provider, tools: [webSearchTool(), echoTool()] });
  const session = agent.createSession({ id: "s" });
  const r = await session.send({ messageId: "u1", text: "Busca en internet x", searchIntent: "force", requireTool: "echo" });
  assert.equal(r.status, "completed");
  assert.deepEqual(provider.calls[0].tools, ["echo"]);
});

test("#13.1: send({ tools }) limita el menú por turno (ask_user exento, #36)", async () => {
  const provider = createFakeProvider({
    script: [
      { text: "", toolCalls: [{ name: "echo", arguments: { value: "x" } }] },
      { text: "ok", toolCalls: [] },
    ],
  });
  const agent = createAgent({ provider, tools: [webSearchTool(), echoTool()] });
  const session = agent.createSession({ id: "s" });
  const r = await session.send({ messageId: "u1", text: "usa echo", tools: ["echo"] });
  assert.equal(r.status, "completed");
  // #36: ask_user es meta-tool de aclaración — el subset lo incluye siempre
  // (orden del registro: echo antes que ask_user).
  assert.deepEqual(provider.calls[0].tools, ["echo", "ask_user"]);
});

test("#14.2: sources incluye texto extraído (acotado) cuando la tool lo devuelve", async () => {
  const provider = createFakeProvider({
    script: [
      { text: "", toolCalls: [{ name: "web_search", arguments: { query: "x" } }] },
      { text: "listo", toolCalls: [] },
    ],
  });
  const agent = createAgent({ provider, tools: [webSearchTool()] });
  const session = agent.createSession({ id: "s" });
  const r = await session.send({ messageId: "u1", text: "busca" });
  assert.equal(r.sources[0].url, "https://example.com");
  assert.equal(r.sources[0].text, "contenido extraído");
});
