#!/usr/bin/env node
/**
 * demo-10-batteries.mjs — Fábrica "baterías incluidas" de tools.
 *
 * Muestra cómo crear un agente con las tools estándar ya integradas, y cómo
 * las tools que requieren parametrización (run_command, speak, transcribe_audio)
 * quedan DESACTIVADAS si no se les pasa configuración (no se registran).
 *
 * No requiere Ollama ni servicios externos: solo inspecciona la configuración
 * resuelta. (El bloque final muestra cómo sería un uso real con provider.)
 *
 * Ejecutar: node demo/demo-10-batteries.mjs
 */
import { createBatteriesTools, createBatteriesAgent } from "../tools/batteries.js";
import { createBatteriesRuntime } from "../compose/batteries-runtime.js";
import { createCalculatorTool } from "../tools/calculator/index.js";

function names(tools) { return tools.map((t) => t.name); }

console.log("== 1) Defaults (sin config) ==");
console.log(names(createBatteriesTools()));
// -> calculator, web_search, fetch_page, create_file
//    (run_command/speak/transcribe_audio NO se registran)

console.log("\n== 2) Desactivar/parametrizar tools por defecto ==");
console.log(names(createBatteriesTools({
  webSearch: false,                 // desactivada
  fetchPage: { defaultMaxChars: 8000 }, // activada con config
})));

console.log("\n== 3) Activar tools que requieren config explícita ==");
console.log(names(createBatteriesTools({
  runCommand: { allowedBinaries: ["ls", "uname"] },   // opt-in
  speak: { baseUrl: "http://127.0.0.1:8001", voice: "F1" },    // opt-in
  transcribeAudio: { baseUrl: "http://127.0.0.1:8080" },       // opt-in
})));

console.log("\n== 4) Pasar un cliente ya construido (speak/transcribe) ==");
const fakeSpeaker = { speak: async ({ text }) => ({ bytes: Buffer.from(text), mimeType: "audio/wav" }) };
console.log(names(createBatteriesTools({
  calculator: false, webSearch: false, fetchPage: false, createFile: false,
  speak: { speaker: fakeSpeaker },
})));

console.log("\n== 5) Agregar tools propias (extraTools) ==");
const miTool = createCalculatorTool({ name: "calc_exacta" });
console.log(names(createBatteriesTools({
  calculator: false, webSearch: false, fetchPage: false, createFile: false,
  extraTools: [miTool],
})));

console.log("\n== 6) Uso real con provider (ejemplo) ==");
// import { createOllamaProvider } from "../src/index.js";
// const agent = createBatteriesAgent({
//   provider: createOllamaProvider({ baseUrl: "http://127.0.0.1:11434", model: "qwen3.5:0.8b" }),
//   runCommand: { allowedBinaries: ["ls"] },
//   // speak: { baseUrl: "http://127.0.0.1:8001" },
// });
// const session = agent.createSession({ id: "demo-batteries" });
// const r = await session.send({ messageId: "m1", text: "¿Cuánto es 1234*5678?" });
// console.log(r.status, r.content);

console.log("\n== 7) Bot/Telegram: runtime listo (ejemplo) ==");
// import { createOllamaProvider, createFileStore } from "../src/index.js";
// const runtime = createBatteriesRuntime({
//   provider: createOllamaProvider({ baseUrl: "http://127.0.0.1:11434", model: "qwen3.5:0.8b" }),
//   store: createFileStore({ dir: "./state" }),
//   runCommand: { allowedBinaries: ["ls"] },
// });
// const out = await runtime.send({ scopeId: String(chatId), messageId: String(msgId), text });

console.log("\n(Descomenta los bloques 6/7 y configura OLLAMA_URL/MODEL para una ejecución real.)");
