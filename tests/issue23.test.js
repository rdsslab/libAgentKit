import test from "node:test";
import assert from "node:assert/strict";

import { createAgent, detectUnbackedClaims } from "../src/core/session.js";
import { createRuntime } from "../src/runtime/runtime.js";
import { defineTool } from "../src/core/tools.js";
import { kitCapabilities } from "../src/core/capabilities.js";
import { createBatteriesTools, batteriesSystemPrompt } from "../tools/batteries.js";
import { createFakeProvider } from "./helpers.js";

/**
 * Issue #23: detección de claims de acción sin respaldo (ACTION_CLAIM_UNBACKED),
 * claimRetries, intenciones genéricas → tool, y mecanismos de prompt
 * (fewShot/toolsLast) default-off. Defaults = comportamiento histórico.
 */

function createFileTool() {
  return defineTool({
    name: "create_file",
    description: "create a file",
    parameters: {
      type: "object",
      properties: { filename: { type: "string" }, content_text: { type: "string" } },
      required: ["filename"],
      additionalProperties: false,
    },
    handler: async ({ filename }) => `artifact created: ${filename}`,
  });
}

function webSearchTool() {
  return defineTool({
    name: "web_search",
    description: "search web",
    parameters: { type: "object", properties: { query: { type: "string" } }, required: ["query"], additionalProperties: false },
    output: "json",
    handler: async ({ query }) => ({ results: [{ title: "R", url: "https://example.com", snippet: query }] }),
  });
}

const CLAIM_TEXT = "He generado el archivo con todo el contenido pedido.";

// ---------------------------------------------------------------------------
// 1. ACTION_CLAIM_UNBACKED
// ---------------------------------------------------------------------------

test("#23: default off — el claim sin respaldo no tiene señal (histórico)", async () => {
  const provider = createFakeProvider({ script: [{ text: CLAIM_TEXT }] });
  const agent = createAgent({ provider, tools: [createFileTool()] });
  const r = await agent.createSession({ id: "s" }).send({ messageId: "u1", text: "extrae la factura" });
  assert.equal(r.status, "completed");
  assert.ok(!r.warnings.some((w) => w.code === "ACTION_CLAIM_UNBACKED"));
});

test("#23: actionClaims 'warn' — claim de archivo sin ejecución → ACTION_CLAIM_UNBACKED", async () => {
  const provider = createFakeProvider({ script: [{ text: CLAIM_TEXT }] });
  const agent = createAgent({ provider, tools: [createFileTool()], limits: { actionClaims: "warn" } });
  const r = await agent.createSession({ id: "s" }).send({ messageId: "u1", text: "extrae la factura" });
  const w = r.warnings.find((x) => x.code === "ACTION_CLAIM_UNBACKED");
  assert.ok(w, "confabulación de éxito debe tener señal");
  assert.equal(w.details.claims.length, 1);
  assert.equal(w.details.claims[0].category, "file");
  assert.match(w.details.claims[0].sample, /He generado/);
  assert.equal(r.status, "completed", "la señal no cambia el estado (el host decide)");
});

test("#23: claim respaldado por una ejecución ok → sin warning", async () => {
  const provider = createFakeProvider({
    script: [
      { text: "", toolCalls: [{ name: "create_file", arguments: { filename: "datos.json", content_text: "hola" } }] },
      { text: "He generado el archivo con el contenido pedido." },
    ],
  });
  const agent = createAgent({ provider, tools: [createFileTool()], limits: { actionClaims: "warn" } });
  const r = await agent.createSession({ id: "s" }).send({ messageId: "u1", text: "crea el json" });
  assert.ok(!r.warnings.some((w) => w.code === "ACTION_CLAIM_UNBACKED"), "create_file corrió: el claim está respaldado");
});

test("#23: la negación no es claim ('no he creado el archivo')", async () => {
  const provider = createFakeProvider({ script: [{ text: "No he creado el archivo; el modelo falló." }] });
  const agent = createAgent({ provider, tools: [createFileTool()], limits: { actionClaims: "warn" } });
  const r = await agent.createSession({ id: "s" }).send({ messageId: "u1", text: "hazlo" });
  assert.ok(!r.warnings.some((w) => w.code === "ACTION_CLAIM_UNBACKED"), "negación: el kit calla");
});

test("#23: categoría no registrada en la sesión → no se fiscaliza", async () => {
  const provider = createFakeProvider({ script: [{ text: CLAIM_TEXT }] });
  const agent = createAgent({ provider, tools: [], limits: { actionClaims: "warn" } });
  const r = await agent.createSession({ id: "s" }).send({ messageId: "u1", text: "extrae" });
  assert.ok(!r.warnings.some((w) => w.code === "ACTION_CLAIM_UNBACKED"), "sin create_file registrado no hay nada que respaldar");
});

test("#23: claim de búsqueda sin web_search ejecutado → categoría search", async () => {
  const provider = createFakeProvider({ script: [{ text: "He buscado en internet y no encontré nada claro." }] });
  const agent = createAgent({ provider, tools: [webSearchTool()], limits: { actionClaims: "warn" } });
  const r = await agent.createSession({ id: "s" }).send({ messageId: "u1", text: "busca" });
  const w = r.warnings.find((x) => x.code === "ACTION_CLAIM_UNBACKED");
  assert.ok(w);
  assert.equal(w.details.claims[0].category, "search");
});

test("#23: detectUnbackedClaims (unidad) — es/en, respaldo, negación, categorías", () => {
  const names = ["create_file", "web_search", "fetch_page"];
  assert.deepEqual(detectUnbackedClaims("He generado el archivo", [], names), [{ category: "file", sample: "He generado" }]);
  assert.deepEqual(detectUnbackedClaims("He generado el archivo", [{ tool: "create_file", ok: true }], names), []);
  assert.deepEqual(detectUnbackedClaims("He generado el archivo", [{ tool: "create_file", ok: false }], names), [{ category: "file", sample: "He generado" }]);
  assert.deepEqual(detectUnbackedClaims("I have created the file", [], names), [{ category: "file", sample: "I have created" }]);
  assert.deepEqual(detectUnbackedClaims("No he creado el archivo", [], names), []);
  assert.deepEqual(detectUnbackedClaims("I couldn't create the file", [], names), []);
  assert.deepEqual(detectUnbackedClaims("He buscado en internet", [], names), [{ category: "search", sample: "He buscado" }]);
  assert.deepEqual(detectUnbackedClaims("He generado el archivo", [], ["calculator"]), [], "categoría sin tool registrada: no se fiscaliza");
  assert.deepEqual(detectUnbackedClaims("", [], names), []);
});

// ---------------------------------------------------------------------------
// 2. limits.claimRetries
// ---------------------------------------------------------------------------

test("#23: default 0 — solo señal, una llamada al modelo", async () => {
  const provider = createFakeProvider({ script: [{ text: CLAIM_TEXT }] });
  const agent = createAgent({ provider, tools: [createFileTool()], limits: { actionClaims: "warn" } });
  const r = await agent.createSession({ id: "s" }).send({ messageId: "u1", text: "hazlo" });
  assert.ok(r.warnings.some((w) => w.code === "ACTION_CLAIM_UNBACKED"));
  assert.ok(!r.warnings.some((w) => w.code === "CLAIM_RETRIED"));
  assert.equal(provider.calls.length, 1);
});

test("#23: claimRetries:1 recupera — el reintento llama la tool y el claim queda respaldado", async () => {
  const provider = createFakeProvider({
    script: [
      { text: CLAIM_TEXT }, // confabula
      { text: "", toolCalls: [{ name: "create_file", arguments: { filename: "x.txt", content_text: "y" } }] }, // reintento: llama
      { text: "He creado el archivo x.txt con el contenido." }, // ahora respaldado
    ],
  });
  const agent = createAgent({
    provider,
    tools: [createFileTool()],
    limits: { actionClaims: "warn", claimRetries: 1 },
  });
  const r = await agent.createSession({ id: "s" }).send({ messageId: "u1", text: "hazlo" });
  assert.ok(!r.warnings.some((w) => w.code === "ACTION_CLAIM_UNBACKED"), "recuperado: sin claim huérfano");
  const w = r.warnings.find((x) => x.code === "CLAIM_RETRIED");
  assert.ok(w);
  assert.equal(w.details.attempts, 1);
  assert.equal(w.details.recovered, true);
  // La consigna va en la segunda llamada.
  const note = provider.calls[1].messages.find((m) => m.role === "system" && /claimed an action that no tool call performed/.test(m.text ?? ""));
  assert.ok(note, "el reintento lleva la consigna neutra");
});

test("#23: claimRetries sin actionClaims es config fantasma → TypeError", () => {
  const agent = createAgent({ provider: createFakeProvider({ script: [{ text: "ok" }] }), tools: [], limits: { claimRetries: 1 } });
  assert.throws(() => agent.createSession({ id: "s" }), /claimRetries requires limits.actionClaims/);
});

test("#23: reintento que no recupera — CLAIM_RETRIED recovered:false + señal persiste", async () => {
  const provider = createFakeProvider({
    script: [
      { text: CLAIM_TEXT },
      { text: "El archivo ha sido generado y exportado sin problemas." }, // sigue sin respaldo (sin negación)
    ],
  });
  const agent = createAgent({
    provider,
    tools: [createFileTool()],
    limits: { actionClaims: "warn", claimRetries: 1 },
  });
  const r = await agent.createSession({ id: "s" }).send({ messageId: "u1", text: "hazlo" });
  const w = r.warnings.find((x) => x.code === "CLAIM_RETRIED");
  assert.ok(w);
  assert.equal(w.details.recovered, false);
  assert.ok(r.warnings.some((x) => x.code === "ACTION_CLAIM_UNBACKED"));
});

// ---------------------------------------------------------------------------
// 3. Intenciones genéricas → tool (send({ intents }))
// ---------------------------------------------------------------------------

test("#23: intents ['file'] fuerza create_file cuando detecta intención", async () => {
  const provider = createFakeProvider({ script: [{ text: "ok" }] });
  const agent = createAgent({ provider, tools: [createFileTool(), defineTool({ name: "calculator", description: "calc", parameters: { type: "object", properties: {}, additionalProperties: false }, handler: async () => "42" })] });
  const r = await agent.createSession({ id: "s" }).send({ messageId: "u1", text: "crea un archivo con la palabra hola", intents: ["file"] });
  assert.equal(r.status, "completed");
  assert.deepEqual(provider.calls[0].tools, ["create_file"], "el menú se filtra a la tool de la intención");
});

test("#23: intents sin intención detectada no filtra el menú", async () => {
  const provider = createFakeProvider({ script: [{ text: "ok" }] });
  const agent = createAgent({ provider, tools: [createFileTool()] });
  await agent.createSession({ id: "s" }).send({ messageId: "u1", text: "cuéntame un chiste", intents: ["file"] });
  assert.ok(provider.calls[0].tools.includes("ask_user"), "menú sin filtrar");
});

test("#23: intents ['search'] fuerza web_search (precedente searchIntent)", async () => {
  const provider = createFakeProvider({ script: [{ text: "ok" }] });
  const agent = createAgent({ provider, tools: [webSearchTool(), createFileTool()] });
  await agent.createSession({ id: "s" }).send({ messageId: "u1", text: "busca en internet la última versión de node", intents: ["search"] });
  assert.deepEqual(provider.calls[0].tools, ["web_search"]);
});

test("#23: intents inválidos → INPUT_INVALID", async () => {
  const agent = createAgent({ provider: createFakeProvider({ script: [{ text: "ok" }] }), tools: [createFileTool()] });
  const session = agent.createSession({ id: "s" });
  await assert.rejects(() => session.send({ messageId: "u1", text: "hola", intents: ["nope"] }), /intents entries must be one of/);
  await assert.rejects(() => session.send({ messageId: "u2", text: "hola", intents: [] }), /non-empty array/);
  await assert.rejects(() => session.send({ messageId: "u3", text: "hola", intents: "file" }), /non-empty array/);
});

test("#23: el runtime reenvía intents", async () => {
  const provider = createFakeProvider({ script: [{ text: "ok" }] });
  const runtime = createRuntime({ provider, tools: [createFileTool()] });
  try {
    await runtime.send({ scopeId: "s", messageId: "u1", text: "crea un archivo", intents: ["file"] });
    assert.deepEqual(provider.calls[0].tools, ["create_file"]);
  } finally {
    await runtime.close();
  }
});

// ---------------------------------------------------------------------------
// 4. Mecanismos de prompt (fewShot / toolsLast) — default-off
// ---------------------------------------------------------------------------

test("#23: batteriesSystemPrompt por defecto = texto medido (sin ejemplos, tools en su sitio)", () => {
  const p = batteriesSystemPrompt(createBatteriesTools());
  assert.ok(!p.includes("EXAMPLES"), "sin few-shot por defecto");
  assert.ok(p.indexOf("YOU HAVE TOOLS") < p.indexOf("MEMORY AND IMAGES"), "orden medido: tools antes de MEMORY");
});

test("#23: fewShot añade los ejemplos al FINAL del prompt", () => {
  const p = batteriesSystemPrompt(createBatteriesTools(), { fewShot: true });
  assert.ok(p.includes("EXAMPLES (tool discipline)"));
  assert.ok(p.lastIndexOf("EXAMPLES") > p.indexOf("IMAGES:"), "los ejemplos van al final (recencia)");
});

test("#23: toolsLast mueve las secciones de tools al final", () => {
  const p = batteriesSystemPrompt(createBatteriesTools(), { toolsLast: true });
  assert.ok(p.indexOf("YOU HAVE TOOLS") > p.indexOf("IMAGES:"), "tools al final");
  assert.ok(p.indexOf("MAIN RULE") < p.indexOf("YOU HAVE TOOLS"));
});

// ---------------------------------------------------------------------------
// 5. Capacidades
// ---------------------------------------------------------------------------

test("#23: kitCapabilities declara claimSignal, claimRetries e intentsAutoForce", () => {
  const caps = kitCapabilities();
  assert.equal(caps.claimSignal, true);
  assert.equal(caps.claimRetries, true);
  assert.equal(caps.intentsAutoForce, true);
});