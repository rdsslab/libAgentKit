#!/usr/bin/env node
/**
 * eval-intent-decision.mjs — medición de clasificación de intención para
 * MODELOS DE DECISIÓN vía /v1/systemone (Ollama ≥ 0.35; laya/tev1/d1-omni/
 * nimble/… — la categoría "decision" de Ollama), siguiendo la metodología del
 * apéndice reproducible del issue #23: mismos 30 casos (typos incluidos),
 * mismo criterio de adopción (FP sobre NONE = 0 y recall FILE ≥ 8/9).
 *
 * Uso:
 *   ollama pull tev1:0.8b        (o laya:322m-multilingual-bf16, d1-omni:600m…)
 *   node scripts/eval-intent-decision.mjs [modelo]     # default: tev1:0.8b
 *
 * Novedad frente al clasificador chat (eval-intent-chat.mjs): cada pregunta
 * vuelve con `probabilities` y `confidence`. El script calcula, para cada
 * umbral τ candidato, los FALSOS POSITIVOS sobre NONE y el recall FILE que se
 * retendría con el gate "forzar X solo si p(X) ≥ τ" — el criterio de adopción
 * se convierte en umbral medible, no en promesa de prompt.
 *
 * El modelo es un argumento: el mismo arnés sirve para cualquier modelo de
 * decisión (la API systemone es común a toda la categoría). Los nombres de
 * opción FILE/SEARCH/CALC/NONE son compatibles con el parseo por prefijo del
 * kit (parseIntentLabel, 1.18.0+).
 *
 * Resolución JSON: $HARNESS_OUT o el directorio temporal del SO.
 */

import { tmpdir } from "node:os";

const BASE = process.env.OLLAMA_BASE_URL || "http://127.0.0.1:11434";
const MODEL = process.argv[2] || "tev1:0.8b";

// Mismos 30 casos del apéndice (9 FILE / 7 SEARCH / 1 CALC / 13 NONE).
// Sustituir por mensajes del dominio propio manteniendo la distribución.
const CASES = [
  // FILE (9) — typos INTENCIONALES (miden tolerancia a errores reales)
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
  // NONE (13) — saludos, seguimiento corto, quejas, explicaciones, código en chat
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

const QUESTIONS = {
  intent: {
    type: "choice",
    instructions: "Which option best describes what the user asks for? Choose exactly one.",
    criteria: {
      FILE: "The user asks to create, save or export a file (archivo, fichero, json, csv, txt, documento).",
      SEARCH: "The user asks to search for current information or on the internet (news, prices, weather, latest versions, data from this year).",
      CALC: "The user asks to perform arithmetic (combine numbers, calculator).",
      NONE: "The message asks for no tool: greetings, self-introduction, questions, complaints, explanations, code shown in chat, short follow-ups. If in doubt, NONE.",
    },
  },
};

const OPTIONS = ["FILE", "SEARCH", "CALC", "NONE"];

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
  const res = await fetch(`${BASE}/v1/systemone`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ model: MODEL, state: text, questions: QUESTIONS, keep_alive: "10m" }),
  });
  if (!res.ok) throw new Error(`HTTP ${res.status}: ${(await res.text()).slice(0, 200)}`);
  const data = await res.json();
  const answer = data?.answers?.intent;
  if (!answer || typeof answer.choice !== "string") {
    throw new Error(`respuesta fuera de esquema: ${JSON.stringify(data).slice(0, 200)}`);
  }
  const probs = {};
  for (const [key, value] of Object.entries(answer.probabilities ?? {})) {
    probs[key.toUpperCase()] = Number(value);
  }
  return { choice: answer.choice.toUpperCase(), probs, confidence: Number(answer.confidence ?? NaN) };
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function main() {
  await ensureModel();
  console.log(`# ${MODEL} vía /v1/systemone — ${CASES.length} casos (apéndice issue #23)`);
  const results = [];
  for (const [index, [text, expected]] of CASES.entries()) {
    const started = Date.now();
    let outcome;
    try {
      outcome = await classify(text);
    } catch (error) {
      outcome = { choice: "ERROR", probs: {}, confidence: NaN, error: String(error.message ?? error) };
    }
    const ms = Date.now() - started;
    results.push({ text, expected, ...outcome, ms });
    const mark = outcome.choice === expected ? "ok " : "FAIL";
    const top = Object.entries(outcome.probs).sort((a, b) => b[1] - a[1]).slice(0, 2)
      .map(([k, v]) => `${k}=${v.toFixed(2)}`).join(" ");
    console.log(`${mark} [${String(index + 1).padStart(2)}] ${expected.padEnd(6)} ← ${outcome.choice.padEnd(6)} (${String(ms).padStart(5)} ms, conf=${Number.isFinite(outcome.confidence) ? outcome.confidence.toFixed(2) : "—"}${top ? ", " + top : ""}) "${text.slice(0, 58)}"`);
    await sleep(50);
  }

  // ---- Métricas del apéndice ----
  const byExpected = (cls) => results.filter((r) => r.expected === cls);
  const ok = (cls) => byExpected(cls).filter((r) => r.choice === cls).length;
  const noneFp = byExpected("NONE").filter((r) => r.choice !== "NONE");
  console.log("\n## Exactitud y criterio de adopción");
  console.log(`exactitud global: ${results.filter((r) => r.choice === r.expected).length}/${results.length}`);
  for (const cls of OPTIONS) {
    console.log(`  ${cls}: ${ok(cls)}/${byExpected(cls).length}`);
  }
  console.log(`FP sobre NONE: ${noneFp.length}/${byExpected("NONE").length} ${noneFp.length === 0 ? "✔" : "✘"} (criterio: 0)`);
  console.log(`recall FILE: ${ok("FILE")}/${byExpected("FILE").length} ${ok("FILE") >= 8 ? "✔" : "✘"} (criterio: ≥ 8/9)`);
  if (noneFp.length > 0) {
    console.log("FPs: " + noneFp.map((r) => `"${r.text.slice(0, 40)}"→${r.choice}`).join(" | "));
  }

  // ---- Análisis de umbral (la ventaja de los modelos de decisión) ----
  const anyProbAtLeast = (r, tau) =>
    Object.entries(r.probs).some(([opt, p]) => opt !== "NONE" && p >= tau);
  console.log("\n## Gate por umbral: forzar X solo si p(X) ≥ τ (X ≠ NONE)");
  console.log("τ     FP NONE      FILE retenido   SEARCH retenido   CALC retenido");
  for (const tau of [0.3, 0.4, 0.5, 0.6, 0.7, 0.8, 0.9]) {
    const fp = byExpected("NONE").filter((r) => anyProbAtLeast(r, tau)).length;
    const fileKept = byExpected("FILE").filter((r) => (r.probs.FILE ?? 0) >= tau).length;
    const searchKept = byExpected("SEARCH").filter((r) => (r.probs.SEARCH ?? 0) >= tau).length;
    const calcKept = byExpected("CALC").filter((r) => (r.probs.CALC ?? 0) >= tau).length;
    const total = byExpected("NONE").length;
    console.log(
      `${tau.toFixed(1)}   ${String(fp).padStart(2)}/${total} ${fp === 0 ? "✔" : "✘"}      ` +
      `${String(fileKept).padStart(2)}/${byExpected("FILE").length}          ` +
      `${String(searchKept).padStart(2)}/${byExpected("SEARCH").length}            ` +
      `${String(calcKept).padStart(2)}/${byExpected("CALC").length}`,
    );
  }
  const conf = (cls) => {
    const vals = byExpected(cls).map((r) => r.confidence).filter(Number.isFinite);
    return vals.length ? (vals.reduce((a, b) => a + b, 0) / vals.length).toFixed(2) : "—";
  };
  console.log(`\nconfidence media por clase esperada: ${OPTIONS.map((c) => `${c}=${conf(c)}`).join(" ")}`);
  const latencies = results.map((r) => r.ms).sort((a, b) => a - b);
  console.log(`latencias ms: min=${latencies[0]} mediana=${latencies[Math.floor(latencies.length / 2)]} max=${latencies[latencies.length - 1]} (la primera incluye carga fría)`);

  // Resumen JSON (comparable entre modelos, como harness-compare del host).
  const summary = {
    model: MODEL,
    at: new Date().toISOString(),
    accuracy: results.filter((r) => r.choice === r.expected).length,
    total: results.length,
    noneFp: noneFp.length,
    fileRecall: ok("FILE"),
    results: results.map(({ text, expected, choice, confidence, ms, probs }) => ({ text, expected, choice, confidence, ms, probs })),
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