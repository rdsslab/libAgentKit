#!/usr/bin/env node
/**
 * eval-matrix.mjs — corre la batería live contra VARIOS modelos y deja un reporte
 * comparativo. Es el guion que ejecuta el agente de implementación.
 *
 *   node scripts/eval-matrix.mjs                        # auto: los 3 modelos más pequeños instalados
 *   node scripts/eval-matrix.mjs --count 4              # auto: 4 modelos
 *   node scripts/eval-matrix.mjs --models a:1b,b:4b     # lista explícita (deben existir)
 *   node scripts/eval-matrix.mjs --suite core.v2 --repeat 2 --searxng http://127.0.0.1:8888
 *
 * Reglas:
 *  - EXIGE al menos `--min-models` (3 por defecto) modelos disponibles; si hay
 *    menos, se detiene con un mensaje claro y NO inventa resultados.
 *  - Nunca descarga modelos: solo usa los que ya están en el Ollama local.
 *  - Cada modelo escribe su corrida inmutable en results/ollama/<slug>/<runId>/
 *    con manifest, cases, metrics.json, insights.md y summary.md.
 *  - Si existe una baseline commiteada (eval/baselines/<slug>/<suite>.json), la
 *    compara y marca regresiones; NO la sobrescribe (eso es `scripts/baseline.mjs`,
 *    a propósito).
 *  - Reporte comparativo en results/matrix/<runId>/report.md + matrix.json.
 */

import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { parseArgs } from "node:util";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const EVAL = path.join(ROOT, "scripts", "eval.mjs");
const COMPARE = path.join(ROOT, "scripts", "compare.mjs");

const { values } = parseArgs({
  options: {
    models: { type: "string", default: "auto" },
    count: { type: "string", default: "3" },
    "min-models": { type: "string", default: "3" },
    suite: { type: "string", default: "core.v2" },
    repeat: { type: "string", default: "1" },
    "ollama-url": { type: "string", default: process.env.OLLAMA_URL ?? "http://127.0.0.1:11434" },
    searxng: { type: "string", default: process.env.AGENTKIT_SEARXNG_URL ?? "" },
    output: { type: "string", default: "results" },
    "baselines-dir": { type: "string", default: path.join(ROOT, "eval", "baselines") },
    "list-models": { type: "boolean", default: false },
  },
});

const slugify = (value) => String(value ?? "unknown").toLowerCase().replace(/[^a-z0-9._-]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 64) || "unknown";
const parsePositive = (value, fallback) => {
  const n = Number.parseInt(value, 10);
  return Number.isFinite(n) && n > 0 ? n : fallback;
};

/** Un modelo de embeddings no sirve para esto: se filtra del auto-descubrimiento. */
const EMBEDDING_HINTS = /embed|nomic-embed|bge-|mxbai|all-minilm|paraphrase/i;

async function listModels(baseUrl) {
  const url = `${String(baseUrl).replace(/\/+$/, "")}/api/tags`;
  let response;
  try {
    response = await fetch(url, { signal: AbortSignal.timeout(6000) });
  } catch (error) {
    throw new Error(`Ollama no responde en ${baseUrl}: ${String(error?.message ?? error).slice(0, 160)}. Arráncalo con \`ollama serve\`.`);
  }
  if (!response.ok) throw new Error(`HTTP ${response.status} en ${url}`);
  const body = await response.json();
  return (body?.models ?? []).map((entry) => ({
    name: entry.name ?? entry.model,
    sizeBytes: entry.size ?? 0,
    digest: entry.digest ?? null,
    parameterSize: entry.details?.parameter_size ?? null,
    capabilities: entry.capabilities ?? null,
  }));
}

function resolveModels(available, { models, count, minModels }) {
  if (models && models !== "auto") {
    const wanted = models.split(",").map((m) => m.trim()).filter(Boolean);
    const missing = wanted.filter((name) => !available.some((entry) => entry.name === name || entry.name === `${name}:latest` || name === entry.name.split(":")[0]));
    if (missing.length > 0) {
      throw new Error(
        `modelos no instalados: ${missing.join(", ")}. Instálalos con \`ollama pull <modelo>\` o elige otros. ` +
        `Disponibles: ${available.map((m) => m.name).join(", ") || "ninguno"}`,
      );
    }
    return wanted;
  }
  const usable = available.filter((entry) => !EMBEDDING_HINTS.test(entry.name));
  if (usable.length < minModels) {
    throw new Error(
      `se necesitan al menos ${minModels} modelos instalados para la matriz y hay ${usable.length}` +
      `${available.length !== usable.length ? ` (${available.length - usable.length} descartados por ser de embeddings)` : ""}. ` +
      `Disponibles: ${usable.map((m) => m.name).join(", ") || "ninguno"}. ` +
      "Instala con `ollama pull qwen3.5:0.8b`, `ollama pull qwen3.5:4b`, `ollama pull llama3.2:3b` o pasa --models a,b,c.",
    );
  }
  return usable.sort((a, b) => a.sizeBytes - b.sizeBytes).slice(0, count).map((entry) => entry.name);
}

function newestRunDir(outputDir, modelName) {
  const parent = path.join(path.resolve(outputDir), "ollama", slugify(modelName));
  if (!fs.existsSync(parent)) return null;
  const dirs = fs.readdirSync(parent)
    .map((name) => ({ name, mtime: fs.statSync(path.join(parent, name)).mtimeMs }))
    .sort((a, b) => b.mtime - a.mtime);
  return dirs.length === 0 ? null : path.join(parent, dirs[0].name);
}

function readJson(file) {
  try { return JSON.parse(fs.readFileSync(file, "utf8")); } catch { return null; }
}

const count = parsePositive(values.count, 3);
const minModels = parsePositive(values["min-models"], 3);
const repeat = parsePositive(values.repeat, 1);

let available;
try {
  available = await listModels(values["ollama-url"]);
} catch (error) {
  console.error(`[error] ${error.message}`);
  process.exit(2);
}

if (values["list-models"]) {
  for (const entry of available.sort((a, b) => a.sizeBytes - b.sizeBytes)) {
    console.log(`${entry.name.padEnd(32)} ${entry.parameterSize ?? "?"}\t${(entry.sizeBytes / 1e9).toFixed(2)} GB`);
  }
  process.exit(0);
}

let models;
try {
  models = resolveModels(available, { models: values.models, count, minModels });
} catch (error) {
  console.error(`[error] ${error.message}`);
  process.exit(2);
}

console.log(`[matrix] ${models.length} modelo(s): ${models.join(", ")}`);
console.log(`[matrix] suite=${values.suite} repeat=${repeat} ollama=${values["ollama-url"]}${values.searxng ? ` searxng=${values.searxng}` : ""}`);

const results = [];
for (const model of models) {
  const slug = slugify(model);
  const baselinePath = path.join(values["baselines-dir"], slug, `${values.suite}.json`);
  const hadBaseline = fs.existsSync(baselinePath);
  const baselineBefore = hadBaseline ? readJson(baselinePath) : null;

  console.log(`\n[matrix] === ${model} ===`);
  const args = [
    EVAL,
    "--provider", "ollama",
    "--model", model,
    "--suite", values.suite,
    "--repeat", String(repeat),
    "--output", values.output,
    "--baselines-dir", values["baselines-dir"],
    "--ollama-url", values["ollama-url"],
    ...(values.searxng ? ["--searxng", values.searxng] : []),
  ];
  const started = Date.now();
  const child = spawnSync("node", args, { encoding: "utf8", timeout: 6 * 60 * 60 * 1000, maxBuffer: 32 * 1024 * 1024 });
  process.stdout.write(child.stdout ?? "");
  if (child.stderr) process.stderr.write(child.stderr);
  const durationMs = Date.now() - started;

  const runDir = newestRunDir(values.output, model);
  const metrics = runDir ? readJson(path.join(runDir, "metrics.json")) : null;
  const entry = {
    model,
    slug,
    // exit 0: todo pasó · 1: la corrida se hizo pero algún CASO falló (dato, no
    // error) · 2: no había nada que correr (modelo ausente) · otro: error real.
    status: child.status === 0 ? "ok" : child.status === 1 ? "cases-failed" : child.status === 2 ? "unavailable" : "error",
    exitCode: child.status,
    durationMs,
    runDir: runDir ? path.relative(ROOT, runDir) : null,
    totals: metrics?.totals ?? null,
    skipped: metrics?.skipped?.length ?? null,
    baseline: { path: path.relative(ROOT, baselinePath), existed: hadBaseline, passRate: baselineBefore?.totals?.passRate ?? null },
    regressions: [],
    gate: null,
  };

  if (metrics && hadBaseline) {
    const gate = spawnSync("node", [COMPARE, runDir, "--fail-on-regression", baselinePath, "--stdout"], {
      encoding: "utf8",
      timeout: 120_000,
      maxBuffer: 8 * 1024 * 1024,
    });
    entry.gate = { exitCode: gate.status, output: (gate.stdout ?? "").slice(-4000) };
    const match = (gate.stdout ?? "").match(/Regresiones: \*\*(\d+)\*\*/);
    if (match) entry.regressions = new Array(Number(match[1])).fill("ver reporte");
  }
  results.push(entry);

  if (entry.status === "cases-failed") {
    console.warn(`[matrix] ${model}: la corrida terminó, con casos fallidos (${entry.totals?.fail ?? "?"} fail). Eso es un resultado, no un error.`);
  } else if (entry.status === "unavailable") {
    console.warn(`[matrix] ${model}: el modelo no está disponible en Ollama; se registra como omitido (no como fallo del harness).`);
  } else if (entry.status === "error") {
    console.warn(`[matrix] ${model}: la corrida terminó con código ${child.status}.`);
  }
}

// --- Reporte comparativo -----------------------------------------------------
const matrixId = `${new Date().toISOString().replace(/[:.]/g, "-")}-${crypto.randomBytes(4).toString("hex")}`;
const matrixDir = path.join(path.resolve(values.output), "matrix", matrixId);
fs.mkdirSync(matrixDir, { recursive: true });

const caseIds = [...new Set(results.flatMap((entry) => {
  const metrics = entry.runDir ? readJson(path.join(path.resolve(entry.runDir), "metrics.json")) : null;
  return (metrics?.cases ?? []).map((c) => c.id);
}))].sort();

const cells = new Map();
for (const entry of results) {
  const metrics = entry.runDir ? readJson(path.join(path.resolve(entry.runDir), "metrics.json")) : null;
  cells.set(entry.model, new Map((metrics?.cases ?? []).map((c) => [c.id, c])));
}

const lines = [];
lines.push(`# Matriz de evaluación — ${models.length} modelos`);
lines.push("");
lines.push(`- Suite: **${values.suite}** · repeticiones por caso: ${repeat}`);
lines.push(`- Ollama: ${values["ollama-url"]}${values.searxng ? ` · SearXNG: ${values.searxng}` : " · sin SearXNG (casos que lo requieren se omiten)"}`);
lines.push(`- Generado: ${new Date().toISOString()} · matrix ${matrixId}`);
lines.push("");
lines.push("## Totales por modelo");
lines.push("");
lines.push("| Modelo | Estado | casos | pass | fail | skip | passRate | p50 | p95 | timeouts | tokens in/out | toolErrorRate |");
lines.push("|---|---|---|---|---|---|---|---|---|---|---|---|");
for (const entry of results) {
  const t = entry.totals;
  lines.push(`| ${entry.model} | ${entry.status} | ${t?.cases ?? "-"} | ${t?.pass ?? "-"} | ${t?.fail ?? "-"} | ${t?.skipped ?? "-"} | ${t?.passRate != null ? (t.passRate * 100).toFixed(1) + "%" : "-"} | ${t?.p50Ms ?? "-"} ms | ${t?.p95Ms ?? "-"} ms | ${t?.timeouts ?? "-"} | ${t ? `${t.tokens.input}/${t.tokens.output}` : "-"} | ${t?.toolErrorRate != null ? (t.toolErrorRate * 100).toFixed(1) + "%" : "-"} |`);
}
lines.push("");
lines.push("`p95` excluye los casos cortados por timeout (van en su propia columna): un timeout mide nuestro límite, no la latencia del modelo.");
lines.push("");
lines.push("## Caso por caso");
lines.push("");
lines.push(`| Caso | ${results.map((entry) => entry.model).join(" | ")} |`);
lines.push("|---|" + results.map(() => "---|").join(""));
for (const caseId of caseIds) {
  const row = results.map((entry) => {
    const record = cells.get(entry.model)?.get(caseId);
    if (!record) return "—";
    if (!record.ok) return `**fail**${record.passRate != null && record.passRate < 1 ? ` (${(record.passRate * 100).toFixed(0)}%)` : ""}`;
    return record.passRate != null && record.passRate < 1 ? `pass (${(record.passRate * 100).toFixed(0)}%)` : "pass";
  });
  lines.push(`| ${caseId} | ${row.join(" | ")} |`);
}
lines.push("");
lines.push("## Lectura");
lines.push("");
const ranked = results.filter((e) => e.totals).sort((a, b) => (b.totals.passRate ?? 0) - (a.totals.passRate ?? 0));
// El passRate solo es comparable si todos ejecutaron el mismo número de casos:
// con 9 casos (SearXNG apagado) y 11 (encendido) el ranking es ficción.
const executedCounts = [...new Set(ranked.map((e) => e.totals.cases ?? 0))];
const comparable = executedCounts.length <= 1;
if (!comparable) {
  lines.push(`- **passRate no comparable entre modelos**: ejecutaron ${executedCounts.join(" o ")} casos según el entorno (faltan SearXNG/STT/ffmpeg o el modelo no soporta visión). No se rankea por passRate: compara caso a caso.`);
}
// Rankear por passRate con denominadores distintos es ficción: si no son
// comparables, solo se publican tokens y latencia (que no dependen del número
// de casos ejecutados en la misma medida) y el resto queda como dato por caso.
if (ranked.length > 0 && comparable) {
  lines.push(`- Mejor passRate: **${ranked[0].model}** (${((ranked[0].totals.passRate ?? 0) * 100).toFixed(1)}%).`);
  const cheapest = [...ranked].sort((a, b) => (a.totals.tokens?.input ?? 0) - (b.totals.tokens?.input ?? 0))[0];
  lines.push(`- Menos tokens de entrada: **${cheapest.model}** (${cheapest.totals.tokens?.input ?? 0}).`);
  const fastest = [...ranked].sort((a, b) => (a.totals.p95Ms ?? 0) - (b.totals.p95Ms ?? 0))[0];
  lines.push(`- p95 más bajo: **${fastest.model}** (${fastest.totals.p95Ms ?? "-"} ms).`);
} else if (ranked.length > 0) {
  const fastest = [...ranked].sort((a, b) => (a.totals.p95Ms ?? 0) - (b.totals.p95Ms ?? 0))[0];
  lines.push(`- p95 más bajo (comparable, no depende del denominador): **${fastest.model}** (${fastest.totals.p95Ms ?? "-"} ms).`);
}
const broken = results.filter((entry) => entry.status === "error" || entry.status === "unavailable");
if (broken.length > 0) {
  lines.push(`- No completaron: ${broken.map((entry) => `${entry.model} (${entry.status})`).join(", ")}.`);
}
const regressed = results.filter((entry) => entry.gate && entry.gate.exitCode !== 0);
if (regressed.length > 0) {
  lines.push(`- **Regresiones frente a baseline**: ${regressed.map((entry) => entry.model).join(", ")}. Ver el gate en matrix.json.`);
} else if (results.some((entry) => entry.baseline.existed)) {
  lines.push("- Gate de regresión: sin regresiones frente a las baselines commiteadas.");
}
lines.push("");
lines.push("Muestras pequeñas: con pocos casos y una sola repetición, las diferencias entre modelos son indicativas, no concluyentes (n≥20 por celda para afirmar algo). No se atribuye ninguna mejora al harness si el modelo o el corpus cambiaron.");

fs.writeFileSync(path.join(matrixDir, "matrix.json"), JSON.stringify({
  kind: "agentkit.eval-matrix",
  version: 1,
  matrixId,
  generatedAt: new Date().toISOString(),
  suite: values.suite,
  repeat,
  ollamaUrl: values["ollama-url"],
  searxng: values.searxng || null,
  models: results,
}, null, 2) + "\n", "utf8");
fs.writeFileSync(path.join(matrixDir, "report.md"), lines.join("\n") + "\n", "utf8");

console.log(`\n[matrix] reporte → ${path.relative(ROOT, path.join(matrixDir, "report.md"))}`);
const hardFailures = results.filter((entry) => entry.status === "error" || (entry.gate && entry.gate.exitCode !== 0));
if (hardFailures.length > 0) {
  console.error(`[matrix] ${hardFailures.length} modelo(s) con error o regresión.`);
  process.exitCode = 1;
}
