import test from "node:test";
import assert from "node:assert/strict";

import { createAgent } from "../src/core/session.js";
import { createBatteriesTools, createBatteriesAgent, batteriesSystemPrompt } from "../tools/batteries.js";
import { createBatteriesRuntime } from "../compose/batteries-runtime.js";
import { createFetchPageTool } from "../tools/web-fetch/index.js";
import { defineTool } from "../src/core/tools.js";
import { createFakeProvider } from "./helpers.js";

/**
 * Issue #16: system prompt de referencia medido (EN) para modelos ≤2B.
 * - Las fábricas de baterías lo llevan por defecto, generado desde las tools
 *   registradas; el host lo reemplaza al construir (o lo desactiva con null).
 * - createAgent({ system }) deja de descartarse en silencio.
 * - Todas las tools del kit se describen en inglés.
 */

const SIN_TOOLS = { calculator: false, webSearch: false, fetchPage: false, createFile: false };

// ---------------------------------------------------------------------------
// createAgent({ system }): el default del agent llega a las sesiones
// ---------------------------------------------------------------------------

test("#16: createAgent({ system }) fija el system de sus sesiones (antes se descartaba)", async () => {
  const provider = createFakeProvider({ script: [{ text: "ok" }] });
  const agent = createAgent({ provider, tools: [], system: "Eres un asistente breve." });
  const r = await agent.createSession({ id: "s" }).send({ messageId: "u1", text: "hola" });
  assert.equal(r.status, "completed");
  const first = provider.calls[0].messages[0];
  assert.equal(first.role, "system");
  assert.equal(first.text, "Eres un asistente breve.");
});

test("#16: createSession({ system }) gana sobre el system del agent", async () => {
  const provider = createFakeProvider({ script: [{ text: "ok" }] });
  const agent = createAgent({ provider, tools: [], system: "del-agent" });
  await agent.createSession({ id: "s1", system: "de-la-sesion" }).send({ messageId: "u1", text: "hola" });
  assert.equal(provider.calls[0].messages[0].text, "de-la-sesion");
  // Una sesión sin system explícito hereda el del agent.
  await agent.createSession({ id: "s2" }).send({ messageId: "u2", text: "hola" });
  assert.equal(provider.calls[1].messages[0].text, "del-agent");
});

test("#16: createAgent({ system: null }) no inyecta system", async () => {
  const provider = createFakeProvider({ script: [{ text: "ok" }] });
  // currentDate:false aísla el knob `system`: la fecha del kit (#33) va ON por
  // defecto y sería el único mensaje system; aquí probamos system:null a secas.
  const agent = createAgent({ provider, tools: [], system: null, currentDate: false });
  await agent.createSession({ id: "s" }).send({ messageId: "u1", text: "hola" });
  const first = provider.calls[0].messages[0];
  assert.notEqual(first.role, "system");
  assert.equal(first.role, "user");
});

// ---------------------------------------------------------------------------
// batteriesSystemPrompt: generado desde las tools registradas
// ---------------------------------------------------------------------------

test("#16: batteriesSystemPrompt solo menciona las tools registradas", () => {
  const tools = createBatteriesTools({ fetchPage: false, createFile: false });
  const p = batteriesSystemPrompt(tools);
  assert.match(p, /- calculator:/);
  assert.match(p, /- web_search:/);
  assert.ok(!p.includes("fetch_page"), "no menciona tools desactivadas");
  assert.ok(!p.includes("create_file"));
  assert.ok(!p.includes("search_history"), "search_history no existe en el kit");
  // Núcleo medido presente.
  assert.match(p, /NEVER invent data/);
  assert.match(p, /Reply in the user's language/i);
});

test("#16: sin tools no hay sección de tools ni de búsqueda", () => {
  const p = batteriesSystemPrompt([]);
  assert.ok(!p.includes("YOU HAVE TOOLS"));
  assert.ok(!p.includes("WHEN TO SEARCH"));
  assert.ok(!p.includes("web_search"));
  assert.match(p, /NEVER invent data/);
});

test("#16: las tools extra/renombradas se listan de forma agregada", () => {
  const extra = defineTool({
    name: "mi_tool",
    description: "x",
    parameters: { type: "object", properties: {}, additionalProperties: false },
    handler: async () => "ok",
  });
  const p = batteriesSystemPrompt(createBatteriesTools({ ...SIN_TOOLS, extraTools: [extra] }));
  assert.match(p, /Other registered tools: mi_tool/);
  assert.ok(p.includes("YOU HAVE TOOLS"), "la sección existe con extras");
});

test("#16: la sección WHEN TO SEARCH solo aparece con web_search", () => {
  const conBusqueda = batteriesSystemPrompt(createBatteriesTools({ fetchPage: false, createFile: false }));
  const sinBusqueda = batteriesSystemPrompt(createBatteriesTools({ webSearch: false, fetchPage: false, createFile: false }));
  assert.match(conBusqueda, /WHEN TO SEARCH AND WHEN NOT/);
  assert.ok(!sinBusqueda.includes("WHEN TO SEARCH"));
  assert.ok(!sinBusqueda.includes("call web_search"));
});

// ---------------------------------------------------------------------------
// createBatteriesRuntime: default medido + override del host
// ---------------------------------------------------------------------------

test("#16: createBatteriesRuntime lleva el prompt medido por defecto", async () => {
  const provider = createFakeProvider({ script: [{ text: "ok" }] });
  const runtime = createBatteriesRuntime({ provider });
  try {
    const out = await runtime.send({ scopeId: "s", messageId: "u1", text: "hola" });
    assert.equal(out.envelope.status, "completed");
    const first = provider.calls[0].messages[0];
    assert.equal(first.role, "system");
    assert.match(first.text, /NEVER invent data/);
    // Generado desde las tools reales (defaults: calculator..create_file).
    assert.match(first.text, /- calculator:/);
    assert.match(first.text, /- web_search:/);
  } finally {
    await runtime.close();
  }
});

test("#16: el system del host gana sobre el default de baterías", async () => {
  const provider = createFakeProvider({ script: [{ text: "ok" }] });
  const runtime = createBatteriesRuntime({ provider, ...SIN_TOOLS, system: "Mi prompt propio" });
  try {
    await runtime.send({ scopeId: "s", messageId: "u1", text: "hola" });
    assert.equal(provider.calls[0].messages[0].text, "Mi prompt propio");
  } finally {
    await runtime.close();
  }
});

test("#16: system: null desactiva el prompt por defecto", async () => {
  const provider = createFakeProvider({ script: [{ text: "ok" }] });
  // currentDate:false aísla el knob `system` (la fecha #33 va ON por defecto).
  const runtime = createBatteriesRuntime({ provider, ...SIN_TOOLS, system: null, currentDate: false });
  try {
    await runtime.send({ scopeId: "s", messageId: "u1", text: "hola" });
    assert.notEqual(provider.calls[0].messages[0].role, "system");
  } finally {
    await runtime.close();
  }
});

// ---------------------------------------------------------------------------
// createBatteriesAgent: mismo default, mismo override
// ---------------------------------------------------------------------------

test("#16: createBatteriesAgent lleva el prompt por defecto y admite override", async () => {
  const provider = createFakeProvider({ script: [{ text: "ok" }, { text: "ok2" }, { text: "ok3" }] });
  const agent = createBatteriesAgent({ provider, ...SIN_TOOLS });
  await agent.createSession({ id: "s1" }).send({ messageId: "u1", text: "hola" });
  assert.equal(provider.calls[0].messages[0].role, "system");
  assert.match(provider.calls[0].messages[0].text, /NEVER invent data/);

  const custom = createFakeProvider({ script: [{ text: "ok" }] });
  const agent2 = createBatteriesAgent({ provider: custom, ...SIN_TOOLS, system: "Mío" });
  await agent2.createSession({ id: "s2" }).send({ messageId: "u2", text: "hola" });
  assert.equal(custom.calls[0].messages[0].text, "Mío");

  const none = createFakeProvider({ script: [{ text: "ok" }] });
  // currentDate:false aísla el knob `system` (la fecha #33 va ON por defecto).
  const agent3 = createBatteriesAgent({ provider: none, ...SIN_TOOLS, system: null, currentDate: false });
  await agent3.createSession({ id: "s3" }).send({ messageId: "u3", text: "hola" });
  assert.equal(none.calls[0].messages[0].role, "user");
});

// ---------------------------------------------------------------------------
// Tools en inglés
// ---------------------------------------------------------------------------

test("#16: fetch_page se describe en inglés", () => {
  const tool = createFetchPageTool();
  assert.match(tool.description, /Read a web page/);
  assert.match(tool.parameters.properties.url.description, /URL to read/i);
  assert.match(tool.parameters.properties.maxChars.description, /Maximum number of text characters/i);
});

test("#16: todas las tools del kit se describen en inglés (nada de acentos españoles)", () => {
  const tools = createBatteriesTools({
    runCommand: { allowedBinaries: ["echo"] },
    transcribeAudio: { baseUrl: "http://127.0.0.1:8080" },
    speak: { baseUrl: "http://127.0.0.1:8001" },
  });
  assert.equal(tools.length, 7);
  for (const tool of tools) {
    assert.ok(!/[áéíóúñ¿¡]/i.test(tool.description), `${tool.name}: descripción con español: ${tool.description}`);
    for (const [pname, pschema] of Object.entries(tool.parameters?.properties ?? {})) {
      const desc = pschema?.description ?? "";
      assert.ok(!/[áéíóúñ¿¡]/i.test(desc), `${tool.name}.${pname}: parámetro con español: ${desc}`);
    }
  }
});

test("#16: compose reexporta batteriesSystemPrompt (entry point único)", async () => {
  const compose = await import("../compose/batteries-runtime.js");
  assert.equal(typeof compose.batteriesSystemPrompt, "function");
});