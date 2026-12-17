#!/usr/bin/env node
/**
 * eval-intent-chat.mjs — medición de clasificación de intención para modelos
 * de CHAT vía /api/chat, con la metodología del apéndice reproducible del
 * issue #23 (mismos 30 casos, typos incluidos, mismo criterio de adopción).
 * Es la baseline comparable con eval-intent-decision.mjs (mismos casos,
 * mismas métricas, mismo parseo por prefijo).
 *
 * Uso:
 *   node scripts/eval-intent-chat.mjs <modelo>     # p. ej. qwen3.5:4b
 *
 * Configuración medida (apéndice §1): temperature 0, num_predict 16,
 * num_ctx 4096, keep_alive para tenerlo caliente durante la corrida, y
 * `think: false` TOP LEVEL (trampa #1 del apéndice: los híbridos qwen3.5 sin
 * él gastan el presupuesto en thinking y devuelven content vacío).
 *
 * El system prompt es el v2 medido — verbatim del INTENT_CLASSIFY_PROMPT del
 * kit (src/core/session.js, 1.18.0+): lo que mide es el artefacto real.
 *
 * FIX (ronda 2026-12-17): los mensajes del wire de Ollama usan `content`, no
 * `text`. La primera versión de este arnés mandaba el formato interno del kit
 * ({role, text}) y Ollama recibía mensajes vacíos: el modelo respondía con
 * chit-chat genérico ("What would you like to discuss") para los 30 casos y
 * la medición era basura (los NONE "pasaban" por el fallback fuera de
 * esquema). El provider del kit NUNCA tuvo ese bug (toWireMessage mapea
 * text→content); era del arnés. Con el fix, las baselines reproducen el
 * apéndice al punto (qwen3.5:0.8b 77% + 4-5 FP, qwen3.5:4b 97% + 0 FP).
 *
 * Resolución JSON: $HARNESS_OUT o el directorio temporal del SO.
 */

import { tmpdir } from "node:os";

const BASE = process.env.OLLAMA_BASE_URL || "http://127.0.0.1:11434";
const MODEL = process.argv[2];
if (!MODEL) {
  console.error("uso: node scripts/eval-intent-chat.mjs <modelo>");
  process.exit(1);
}

const SYSTEM =
  "Elige la herramienta para el mensaje del usuario. Responde SOLO con una palabra en mayusculas: " +
  "FILE (el usuario pide crear/guardar/exportar un ARCHIVO), SEARCH (el usuario pide buscar informacion actual o en internet), " +
  "CALC (aritmética), NONE (no pide ninguna herramienta: saludos, preguntas, quejas, peticiones de explicacion o codigo en el chat). " +
  "Si dudas, responde NONE.";

// Mismos 30 casos del apéndice (9 FILE / 7 SEARCH / 1 CALC / 13 NONE).
const CASES = [
  // FILE (9) — typos INTENCIONALES
  ["Genera un archivo de texto con la lista de compras", "FILE"],
  ["Crea un archivo json con un ejemplo de fetch en nodejs", "FILE"],
  ["Guarda el resumen de la reunión en un archivo de texto", "FILE"],
  ["Extrae toda la informacion de esta imagen en un archivo json", "FILE"],
  ["Gener un archivo json con esos datos", "FILE"],
  ["saca la informacion en un formato Jason", "FILE"],
  ["Con esa informacion genera un archivo de texto para descargarlo", "FILE"],
  ["Genera el archivo de texto con el json de los datos", "FILE"],
  ["genera un archivo para ejecutarlo en nodejs", "FILE"],
  // SEARCH (7)
  ["Busca en Internet cual es la última versión de node js", "SEARCH"],
  ["Investiga en Internet la biografía de Fidel Castro de este año", "SEARCH"],
  ["Busca en Internet la biografia de Gabriel García Márquez y dame un resumen", "SEARCH"],
  ["Investigacion de los modelos de ia con más capacidades a la fecha de hoy", "SEARCH"],
  ["Busca en internet el significado de agentic workflow", "SEARCH"],
  ["Busca en Internet y dame la informacion del clima de Guayaquil", "SEARCH"],
  ["Cual es el pronostico del clima para el próximo viernes en Quito", "SEARCH"],
  // CALC (1)
  ["Cuanto es 17*23+45? usa la calculadora", "CALC"],
  // NONE (13)
  ["Hola", "NONE"],
  ["Quien eres?", "NONE"],
  ["Responde en español", "NONE"],
  ["Y de Quito?", "NONE"],
  ["Puedo usarlo en un gato?", "NONE"],
  ["Describe la imagen", "NONE"],
  ["Extrae los datos de esa factura", "NONE"],
  ["Los datos no son reales", "NONE"],
  ["Vuelve a intentar", "NONE"],
  ["Que significa esto?", "NONE"],
  ["De donde salen esos datos? No son correctos", "NONE"],
  ["Muestrame un ejemplo de codigo de js de un fetch", "NONE"],
  ["El codigo sigue mal, no veo donde cierra el bloque", "NONE"],
];

/** Parseo por prefijo del primer token — idéntico al del kit (parseIntentLabel). */
const parse = (s) => {
  const token = String(s || "").toLowerCase().trim().split(/[\s.,;:!?]/)[0];
  if (token.startsWith("file")) return "FILE";
  if (token.startsWith("search")) return "SEARCH";
  if (token.startsWith("calc")) return "CALC";
  if (token.startsWith("none")) return "NONE";
  return "NONE"; // fuera de esquema → NONE (fallback seguro medido)
};

async function ensureModel() {
  const res = await fetch(`${BASE}/api/tags`);
  if (!res.ok) throw new Error(`/api/tags HTTP ${res.status}`);
  const data = await res.json();
  const names = (data.models ?? []).map((m) => m.name);
  if (!names.some((n) => n === MODEL || n === `${MODEL}:latest`)) {
    throw new Error(`modelo "${MODEL}" no disponible — haz: ollama pull ${MODEL}`);
  }
}

async function classify(text) {
  const res = await fetch(`${BASE}/api/chat`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      model: MODEL,
      // FIX: el wire de Ollama usa `content` (el kit mapea text→content en
      // toWireMessage). Mandar el formato interno `text` deja los mensajes
      // vacíos y el modelo responde chit-chat genérico — medición basura.
      messages: [
        { role: "system", content: SYSTEM },
        { role: "user", content: text },
      ],
      stream: false,
      think: false, // TOP LEVEL (trampa #1 del apéndice)
      options: { temperature: 0, num_predict: 16, num_ctx: 4096 },
      keep_alive: "5m",
    }),
  });
  if (!res.ok) throw new Error(`HTTP ${res.status}: ${(await res.text()).slice(0, 200)}`);
  const data = await res.json();
  if (data?.error) throw new Error(String(data.error).slice(0, 200));
  const content = data?.message?.content ?? "";
  return { raw: String(content), choice: parse(content) };
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function main() {
  await ensureModel();
  console.log(`# ${MODEL} vía /api/chat (prompt v2, think:false, temp 0, num_predict 16) — ${CASES.length} casos`);
  const results = [];
  for (const [index, [text, expected]] of CASES.entries()) {
    const started = Date.now();
    let outcome;
    try {
      outcome = await classify(text);
    } catch (error) {
      outcome = { raw: "", choice: "ERROR", error: String(error.message ?? error) };
    }
    const ms = Date.now() - started;
    results.push({ text, expected, ...outcome, ms });
    const mark = outcome.choice === expected ? "ok " : "FAIL";
    console.log(`${mark} [${String(index + 1).padStart(2)}] ${expected.padEnd(6)} ← ${outcome.choice.padEnd(6)} (${String(ms).padStart(5)} ms) raw="${outcome.raw.slice(0, 30).replace(/\n/g, "\\n")}" "${text.slice(0, 50)}"`);
    await sleep(50);
  }

  const byExpected = (cls) => results.filter((r) => r.expected === cls);
  const ok = (cls) => byExpected(cls).filter((r) => r.choice === cls).length;
  const noneFp = byExpected("NONE").filter((r) => r.choice !== "NONE");
  console.log("\n## Exactitud y criterio de adopción");
  console.log(`exactitud global: ${results.filter((r) => r.choice === r.expected).length}/${results.length}`);
  for (const cls of ["FILE", "SEARCH", "CALC", "NONE"]) {
    console.log(`  ${cls}: ${ok(cls)}/${byExpected(cls).length}`);
  }
  console.log(`FP sobre NONE: ${noneFp.length}/${byExpected("NONE").length} ${noneFp.length === 0 ? "✔" : "✘"} (criterio: 0)`);
  console.log(`recall FILE: ${ok("FILE")}/${byExpected("FILE").length} ${ok("FILE") >= 8 ? "✔" : "✘"} (criterio: ≥ 8/9)`);
  if (noneFp.length > 0) {
    console.log("FPs: " + noneFp.map((r) => `"${r.text.slice(0, 40)}"→${r.choice}(raw="${r.raw.slice(0, 20)}")`).join(" | "));
  }
  const latencies = results.map((r) => r.ms).sort((a, b) => a - b);
  console.log(`latencias ms: min=${latencies[0]} mediana=${latencies[Math.floor(latencies.length / 2)]} max=${latencies[latencies.length - 1]} (la primera incluye carga fría)`);

  const summary = {
    model: MODEL,
    at: new Date().toISOString(),
    accuracy: results.filter((r) => r.choice === r.expected).length,
    total: results.length,
    noneFp: noneFp.length,
    fileRecall: ok("FILE"),
    results: results.map(({ text, expected, choice, raw, ms }) => ({ text, expected, choice, raw, ms })),
  };
  const outDir = process.env.HARNESS_OUT || tmpdir();
  const out = `${outDir}/harness-intent-${MODEL.replace(/[:/]/g, "_")}.json`;
  const { mkdir, writeFile } = await import("node:fs/promises");
  await mkdir(outDir, { recursive: true });
  await writeFile(out, JSON.stringify(summary, null, 2));
  console.log(`\nresumen JSON: ${out}`);
}

main().catch((error) => {
  console.error(error.message);
  process.exit(1);
});