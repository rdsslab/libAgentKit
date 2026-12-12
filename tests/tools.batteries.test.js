import test from "node:test";
import assert from "node:assert/strict";

import { createBatteriesTools, createBatteriesAgent } from "../tools/batteries.js";
import { createBatteriesRuntime } from "../compose/batteries-runtime.js";
import { createCalculatorTool } from "../tools/calculator/index.js";

function mockProvider() {
  return { model: "mock", chat: async () => ({ text: "ok" }), capabilities: () => ({}) };
}

test("batteries: por defecto registra las tools seguras sin config externa", () => {
  const names = createBatteriesTools().map((t) => t.name);
  assert.deepEqual(names, ["calculator", "web_search", "fetch_page", "create_file"]);
});

test("batteries: permite desactivar tools por defecto", () => {
  const names = createBatteriesTools({ webSearch: false, fetchPage: false }).map((t) => t.name);
  assert.deepEqual(names, ["calculator", "create_file"]);
});

test("batteries: runCommand está desactivado por defecto y requiere config explícita", () => {
  const names = createBatteriesTools().map((t) => t.name);
  assert.equal(names.includes("run_command"), false);
  assert.throws(() => createBatteriesTools({ runCommand: true }), /runCommand: requiere configuración/);
  const withCmd = createBatteriesTools({ runCommand: { allowedBinaries: ["ls"] } }).map((t) => t.name);
  assert.equal(withCmd.includes("run_command"), true);
});

test("batteries: speak/transcribe quedan desactivadas sin config y se activan con config", () => {
  assert.throws(() => createBatteriesTools({ speak: true }), /speak: requiere configuración/);
  assert.throws(() => createBatteriesTools({ transcribeAudio: true }), /transcribeAudio: requiere configuración/);
  assert.throws(() => createBatteriesTools({ speak: {} }), /speak: falta `baseUrl`/);
  assert.throws(() => createBatteriesTools({ transcribeAudio: {} }), /transcribeAudio: falta `baseUrl`/);

  const withSpeak = createBatteriesTools({ speak: { baseUrl: "http://127.0.0.1:8001" } }).map((t) => t.name);
  assert.equal(withSpeak.includes("speak"), true);

  const withStt = createBatteriesTools({ transcribeAudio: { baseUrl: "http://127.0.0.1:8080" } }).map((t) => t.name);
  assert.equal(withStt.includes("transcribe_audio"), true);

  const withSpeaker = createBatteriesTools({ speak: { speaker: { speak: async () => ({}) } } }).map((t) => t.name);
  assert.equal(withSpeaker.includes("speak"), true);
});

test("batteries: acepta extraTools y permite reemplazos/config por objeto", () => {
  const extra = createCalculatorTool({ name: "calc2" });
  const names = createBatteriesTools({
    calculator: { name: "calc_custom" },
    webSearch: false,
    fetchPage: false,
    createFile: false,
    extraTools: [extra],
  }).map((t) => t.name);
  assert.deepEqual(names, ["calc_custom", "calc2"]);
});

test("batteries: createBatteriesAgent crea un agente funcional con tools integradas", async () => {
  const agent = createBatteriesAgent({
    provider: mockProvider(),
    speak: { baseUrl: "http://127.0.0.1:8001" },
    runCommand: { allowedBinaries: ["echo"] },
  });
  const session = agent.createSession();
  assert.equal(typeof session.send, "function");
  const envelope = await session.send({ messageId: "u1", text: "hola" });
  assert.equal(envelope.status, "completed");
});

test("batteries: createBatteriesRuntime crea un runtime listo (multi-scope) con tools integradas", async () => {
  const runtime = createBatteriesRuntime({
    provider: mockProvider(),
    speak: { baseUrl: "http://127.0.0.1:8001" },
    runCommand: { allowedBinaries: ["echo"] },
  });
  const out = await runtime.send({ scopeId: "chat-1", messageId: "m1", text: "hola" });
  assert.equal(out.envelope.status, "completed");
  assert.equal(out.scopeId, "chat-1");
  await runtime.close();
});

test("batteries: compose/ re-exporta todo el dominio (entry point único tras el movimiento 1.3.0)", async () => {
  // En 1.2.x→1.3.0 createBatteriesRuntime se mudó de tools/ a compose/ y un
  // import estático del host rompió el módulo entero. El alias vive aquí
  // (compose → tools; la arquitectura prohíbe el inverso) y debe permanecer.
  const compose = await import("../compose/batteries-runtime.js");
  assert.equal(typeof compose.createBatteriesRuntime, "function");
  assert.equal(typeof compose.createBatteriesRuntimeAsync, "function");
  assert.equal(typeof compose.createBatteriesTools, "function");
  assert.equal(typeof compose.createBatteriesAgent, "function");
  assert.equal(typeof compose.autoLimitsFromProvider, "function");

  // Mismo comportamiento que las originales de tools/.
  const names = compose.createBatteriesTools().map((t) => t.name);
  assert.deepEqual(names, ["calculator", "web_search", "fetch_page", "create_file"]);
  const runtime = compose.createBatteriesRuntime({ provider: mockProvider() });
  assert.equal(typeof runtime.send, "function");
});
