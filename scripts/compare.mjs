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
  },
});

if (positionals.length < 2) {
  console.error("usage: node scripts/compare.mjs <run-dir-a> <run-dir-b> [more...] [--output results/]");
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
