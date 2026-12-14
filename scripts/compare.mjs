#!/usr/bin/env node
/**
 * Evaluation comparator (v2 §11.6): accepts TWO OR MORE run directories,
 * aligns them by case id and reports per-case and aggregate differences.
 * Runs are immutable: the report is written to a NEW file (or stdout with
 * --stdout). It explicitly flags configuration changes (model, harness
 * version, dataset version) — a delta must never be attributed to the
 * harness when the model or dataset also changed.
 *
 *   node scripts/compare.mjs results/scripted/scripted-v1/<run-a> results/scripted/scripted-v1/<run-b>
 *   node scripts/compare.mjs <run-a> <run-b> --output results/
 */

import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { parseArgs } from "node:util";

const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: {
    output: { type: "string" },
    stdout: { type: "boolean", default: false },
    // Gate de regresión: compara la corrida (primer argumento) contra una
    // baseline y sale con código 1 si algo empeoró.
    "fail-on-regression": { type: "string" },
    "p95-tolerance": { type: "string", default: "25" },
    // Latencia de partida por debajo de este umbral: el p95 es ruido de
    // scheduling (corridas scripted de pocos ms), no una regresión del arnés.
    // No se gatea por debajo; se informa y se sigue.
    "p95-min-ms": { type: "string", default: "50" },
    "rate-drop-tolerance": { type: "string", default: "0" },
    // `--strict`: que una configuración distinta (conjunto ejecutado, entorno o
    // repeat) cuente como fallo en vez de "no concluyente".
    strict: { type: "boolean", default: false },
    "require-same-repeat": { type: "boolean", default: false },
    "fail-on-signals": { type: "boolean", default: false },
  },
});

// Dos o más corridas para comparar; UNA sola es válida cuando se usa el gate
// contra una baseline (`--fail-on-regression`).
if (positionals.length === 0 || (positionals.length < 2 && !values["fail-on-regression"])) {
  console.error("usage: node scripts/compare.mjs <run-dir-a> <run-dir-b> [more...] [--output results/]");
  console.error("       node scripts/compare.mjs <run-dir> --fail-on-regression <baseline.json> [--stdout]");
  process.exit(1);
}

function loadRun(runDir) {
  const manifestPath = path.join(runDir, "manifest.json");
  if (!fs.existsSync(manifestPath)) throw new Error(`not a run directory (missing manifest.json): ${runDir}`);
  const manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
  const cases = {};
  const casesDir = path.join(runDir, "cases");
  if (fs.existsSync(casesDir)) {
    for (const file of fs.readdirSync(casesDir).filter((f) => f.endsWith(".json"))) {
      const record = JSON.parse(fs.readFileSync(path.join(casesDir, file), "utf8"));
      cases[record.id] = record;
    }
  }
  return { runDir, manifest, cases };
}

function percentile(values, p) {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const index = Math.min(sorted.length - 1, Math.ceil((p / 100) * sorted.length) - 1);
  return sorted[Math.max(0, index)];
}

const runs = positionals.map(loadRun);
const allCaseIds = [...new Set(runs.flatMap((run) => Object.keys(run.cases)))].sort();
const skippedByRun = runs.map((run) => new Set((run.manifest.skipped ?? []).map((s) => s.id)));

const configChanges = [];
const reference = runs[0].manifest;
for (const run of runs.slice(1)) {
  const m = run.manifest;
  if (m.provider?.model !== reference.provider?.model) configChanges.push(`model: ${reference.provider?.model} → ${m.provider?.model}`);
  if (m.provider?.id !== reference.provider?.id) configChanges.push(`provider: ${reference.provider?.id} → ${m.provider?.id}`);
  if (m.harness?.version !== reference.harness?.version) configChanges.push(`harness: ${reference.harness?.version} → ${m.harness?.version}`);
  if (m.runner?.corpusVersion !== reference.runner?.corpusVersion) configChanges.push(`dataset: ${reference.runner?.corpusVersion} → ${m.runner?.corpusVersion}`);
}

const lines = [];
lines.push(`# Comparación de ${runs.length} ejecuciones`);
lines.push("");
for (const run of runs) {
  const m = run.manifest;
  const durations = Object.values(run.cases).map((c) => c.durationMs);
  lines.push(`- ${run.runDir}`);
  lines.push(`  - ${m.provider?.id}/${m.provider?.model} · harness ${m.harness?.version} · corpus ${m.runner?.suite ?? m.runner?.name} v${m.runner?.corpusVersion} · ${m.startedAt}`);
  lines.push(`  - casos: ${Object.values(run.cases).filter((c) => c.ok).length} pass / ${Object.values(run.cases).filter((c) => !c.ok).length} fail · p50 ${percentile(durations, 50) ?? "-"} ms · p95 ${percentile(durations, 95) ?? "-"} ms`);
}
lines.push("");
if (configChanges.length > 0) {
  lines.push(`> **Cambio de configuración entre ejecuciones:** ${configChanges.join("; ")}.`);
  lines.push("> No atribuyas un delta al harness si el modelo, el proveedor o el dataset también cambiaron (v2 §11.6).");
  lines.push("");
}
lines.push("| Caso | " + runs.map((run, i) => `run ${i + 1} (${path.basename(run.runDir).slice(0, 19)})`).join(" | ") + " | Δ duración |");
lines.push("|---|" + runs.map(() => "---|").join("") + "---|");
for (const caseId of allCaseIds) {
  const cells = runs.map((run, i) => {
    if (skippedByRun[i].has(caseId)) return "skipped";
    const record = run.cases[caseId];
    if (!record) return "ausente";
    return record.ok ? `pass (${record.durationMs} ms)` : `FAIL (${record.failures.length})`;
  });
  const durations = runs.map((run) => run.cases[caseId]?.durationMs ?? null);
  const delta = durations.every((d) => typeof d === "number")
    ? `${durations[durations.length - 1] - durations[0] >= 0 ? "+" : ""}${durations[durations.length - 1] - durations[0]} ms`
    : "-";
  lines.push(`| ${caseId} | ${cells.join(" | ")} | ${delta} |`);
}
lines.push("");
lines.push("Muestras pequeñas: los deltas de duración son orientativos; repite ejecuciones antes de concluir.");
lines.push("Los runs originales no se modifican: este reporte es un archivo nuevo.");

const report = lines.join("\n");
if (values.stdout || !values.output) {
  console.log(report);
}
if (values.output) {
  const dir = path.resolve(values.output, "compare");
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, `compare-${new Date().toISOString().replace(/[:.]/g, "-")}-${crypto.randomBytes(3).toString("hex")}.md`);
  fs.writeFileSync(file, report, "utf8");
  console.error(`[done] ${file}`);
}

// --- Gate de regresión contra una baseline -----------------------------------
// Se ejecuta DESPUÉS de escribir el reporte: el reporte siempre se guarda y el
// exit code es lo que rompe la CI.
//
// Reglas que los datos reales obligaron a añadir (corrida 2026-12-10):
//  - Si el conjunto EJECUTADO difiere del de la baseline, el passRate no es
//    comparable (9 casos con SearXNG apagado ≠ 11 con él encendido): el gate
//    avisa y no inventa regresiones.
//  - Si el `repeat` difiere, un delta por caso es ruido del modelo, no del
//    harness: se avisa y `--require-same-repeat` lo convierte en fallo.
//  - Los timeouts se comparan aparte: p95 ya no los incluye.
if (values["fail-on-regression"]) {
  const baselinePath = path.resolve(values["fail-on-regression"]);
  if (!fs.existsSync(baselinePath)) {
    console.error(`[error] baseline no encontrada: ${baselinePath}`);
    process.exit(2);
  }
  const baseline = JSON.parse(fs.readFileSync(baselinePath, "utf8"));
  const current = runs[0];
  const p95Tolerance = Number(values["p95-tolerance"]) || 0;
  const rateTolerance = Math.max(0, Number(values["rate-drop-tolerance"]) || 0);

  // metrics.json trae lo que el manifest no: environment, executed, timeouts.
  const metricsPath = path.join(current.runDir, "metrics.json");
  const currentMetrics = fs.existsSync(metricsPath) ? JSON.parse(fs.readFileSync(metricsPath, "utf8")) : null;

  const gateLines = [];
  gateLines.push("");
  gateLines.push("## Gate de regresión");
  gateLines.push("");

  // --- comparabilidad -------------------------------------------------------
  const baselineExecuted = (baseline.executed ?? (baseline.cases ?? []).map((c) => c.id)).slice().sort();
  const currentExecuted = (currentMetrics?.executed ?? Object.keys(current.cases)).slice().sort();
  const onlyBaseline = baselineExecuted.filter((id) => !currentExecuted.includes(id));
  const onlyCurrent = currentExecuted.filter((id) => !baselineExecuted.includes(id));
  const sameExecutedSet = onlyBaseline.length === 0 && onlyCurrent.length === 0;

  const baselineEnv = baseline.environment ?? null;
  const currentEnv = currentMetrics?.environment ?? null;
  const envDiffs = [];
  if (baselineEnv && currentEnv) {
    for (const key of Object.keys({ ...baselineEnv, ...currentEnv })) {
      if (JSON.stringify(baselineEnv[key]) !== JSON.stringify(currentEnv[key])) {
        envDiffs.push(`${key}: ${JSON.stringify(baselineEnv[key])} → ${JSON.stringify(currentEnv[key])}`);
      }
    }
  }
  const baselineRepeat = baseline.harness?.repeat ?? null;
  const currentRepeat = currentMetrics?.harness?.repeat ?? current.manifest.harness?.repeat ?? null;
  const repeatDiff = baselineRepeat !== currentRepeat;

  const baseP95 = baseline.totals?.p95Ms ?? null;
  const currentP95 = currentMetrics?.totals?.p95Ms ?? percentile(Object.values(current.cases).map((c) => c.durationMs), 95);
  const baseTimeouts = baseline.totals?.timeouts ?? null;
  const currentTimeouts = currentMetrics?.totals?.timeouts ?? null;

  const incompatibilities = [];
  if (!sameExecutedSet) {
    incompatibilities.push(
      `conjunto ejecutado distinto (${baselineExecuted.length} → ${currentExecuted.length} casos` +
      `${onlyBaseline.length ? `; faltan: ${onlyBaseline.join(", ")}` : ""}${onlyCurrent.length ? `; nuevos: ${onlyCurrent.join(", ")}` : ""})`,
    );
  }
  if (envDiffs.length > 0) incompatibilities.push(`entorno distinto (${envDiffs.join("; ")})`);
  if (repeatDiff) incompatibilities.push(`repeat distinto (${baselineRepeat ?? "?"} → ${currentRepeat ?? "?"})`);

  // --- regresiones por caso -------------------------------------------------
  const baselineCases = new Map((baseline.cases ?? []).map((c) => [c.id, c]));
  const regressions = [];
  const recoveries = [];
  for (const [caseId, record] of Object.entries(current.cases)) {
    const before = baselineCases.get(caseId);
    if (!before) continue; // caso nuevo: no es regresión
    if (before.ok && !record.ok) regressions.push(`${caseId} (pass → fail)`);
    if (!before.ok && record.ok) recoveries.push(caseId);
  }

  const currentPassRate = Object.values(current.cases).length === 0
    ? null
    : Object.values(current.cases).filter((c) => c.ok).length / Object.values(current.cases).length;
  const basePassRate = baseline.totals?.passRate ?? null;
  // Agregados (passRate y p95) solo son comparables con el mismo conjunto
  // ejecutado, el mismo entorno y el mismo `repeat`: con repeat distinto el
  // delta por caso (y el p95) es ruido del modelo, no del harness.
  const aggregatesComparable = sameExecutedSet && envDiffs.length === 0 && !repeatDiff;
  const rateDrop = Number.isFinite(basePassRate) && Number.isFinite(currentPassRate) && aggregatesComparable
    ? (basePassRate - currentPassRate) * 100
    : 0;
  // El p95 además necesita una base MEDIBLE: en una corrida scripted de 2–5 ms,
  // un +30 % es el planificador, no el harness. El suelo (`--p95-min-ms`) es
  // configurable; con latencias reales (Ollama en CPU, cientos de ms) el gate
  // funciona exactamente igual que antes.
  const p95FloorMs = Number(values["p95-min-ms"]);
  const p95Floor = Number.isFinite(p95FloorMs) && p95FloorMs >= 0 ? p95FloorMs : 50;
  const p95Comparable = aggregatesComparable
    && Number.isFinite(baseP95) && Number.isFinite(currentP95)
    && baseP95 >= p95Floor;
  const p95Growth = p95Comparable && baseP95 > 0
    ? ((currentP95 - baseP95) / baseP95) * 100
    : 0;

  // --- señales (no fallan por sí solas) -------------------------------------
  const currentSignals = new Set();
  for (const record of Object.values(current.cases)) {
    for (const warning of record.warnings ?? []) currentSignals.add(warning);
  }
  const baseSignals = new Set(baseline.signals?.warnings ?? []);
  const newSignals = [...currentSignals].filter((code) => !baseSignals.has(code));
  const droppedSignals = [...baseSignals].filter((code) => !currentSignals.has(code));

  gateLines.push(`- Regresiones: ${regressions.length === 0 ? "ninguna" : `**${regressions.length}** — ${regressions.join(", ")}`}`);
  if (recoveries.length > 0) gateLines.push(`- Recuperados: ${recoveries.join(", ")}`);
  gateLines.push(`- passRate: ${Number.isFinite(basePassRate) ? (basePassRate * 100).toFixed(1) + "%" : "-"} → ${Number.isFinite(currentPassRate) ? (currentPassRate * 100).toFixed(1) + "%" : "-"} (caída máxima tolerada ${rateTolerance} pp)`);
  if (p95Comparable) {
    gateLines.push(`- p95 (sin timeouts): ${baseP95} ms → ${currentP95} ms (crecimiento tolerado ${p95Tolerance}%)`);
  } else {
    const why = !aggregatesComparable
      ? "agregados no comparables"
      : !Number.isFinite(baseP95) || !Number.isFinite(currentP95)
        ? "p95 desconocido en alguna corrida"
        : `base ${baseP95} ms < mínimo medible ${p95Floor} ms`;
    gateLines.push(`- p95 (sin timeouts): ${baseP95 ?? "-"} ms → ${currentP95 ?? "-"} ms — **no se gatea** (${why}; ruido de scheduling, no regresión)`);
  }
  if (baseTimeouts !== null || currentTimeouts !== null) {
    gateLines.push(`- timeouts: ${baseTimeouts ?? "-"} → ${currentTimeouts ?? "-"} (cuentan aparte: miden nuestro límite, no la latencia del modelo)`);
  }
  if (newSignals.length > 0) gateLines.push(`- señales nuevas: ${newSignals.join(", ")}`);
  if (droppedSignals.length > 0) gateLines.push(`- señales que desaparecen: ${droppedSignals.join(", ")}`);

  if (incompatibilities.length > 0) {
    gateLines.push("");
    gateLines.push(`> **Agregados no comparables**: ${incompatibilities.join("; ")}.`);
    gateLines.push("> `passRate` y `p95` no se comparan en esta corrida: el denominador o la latencia de partida cambiaron.");
    gateLines.push("> Las regresiones por caso de la intersección sí cuentan (mismo id, misma expectativa), salvo que el");
    gateLines.push("> entorno que cambió sea justo el que ese caso necesita. Para CI que exija configuración idéntica: `--strict`.");
  }

  const failures = [];
  if (incompatibilities.length > 0 && values.strict) failures.push("configuración distinta (--strict)");
  if (regressions.length > 0) failures.push(`${regressions.length} regresión(es)`);
  if (rateDrop > rateTolerance) failures.push(`passRate cae ${rateDrop.toFixed(1)} pp`);
  if (p95Growth > p95Tolerance) failures.push(`p95 crece ${p95Growth.toFixed(1)}%`);
  if (repeatDiff && values["require-same-repeat"]) failures.push("repeat distinto (--require-same-repeat)");
  if (values["fail-on-signals"] && newSignals.length > 0) failures.push(`${newSignals.length} señal(es) nueva(s)`);

  const verdict = failures.length === 0
    ? (incompatibilities.length > 0 ? "**Gate: NO CONCLUYENTE** (agregados no comparables, sin regresiones por caso)." : "**Gate: OK** (sin regresiones).")
    : `**Gate: FALLA** — ${failures.join("; ")}.`;
  gateLines.push("", verdict);

  const gateText = gateLines.join("\n");
  console.log(gateText);
  if (values.output) {
    const dir = path.resolve(values.output, "compare");
    fs.mkdirSync(dir, { recursive: true });
    const file = path.join(dir, `gate-${new Date().toISOString().replace(/[:.]/g, "-")}-${crypto.randomBytes(3).toString("hex")}.md`);
    fs.writeFileSync(file, gateText, "utf8");
    console.error(`[done] ${file}`);
  }
  if (failures.length > 0) process.exitCode = 1;
}
