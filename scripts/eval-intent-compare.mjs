#!/usr/bin/env node
/**
 * eval-intent-compare.mjs — tabla comparativa entre las corridas de
 * eval-intent-decision.mjs / eval-intent-chat.mjs (mismos 30 casos del
 * apéndice del issue #23).
 *
 * Uso:
 *   node scripts/eval-intent-compare.mjs [archivo.json ...]
 *   Default: los harness-intent-*.json de $HARNESS_OUT (o el temporal del SO).
 *
 * Imprime: exactitud, FP sobre NONE, recall FILE, latencias (en caliente),
 * confidence media de NONE, el gate por umbral (modelos de decisión) y el
 * detalle de los FPs de cada corrida.
 */

import { readdir, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

const DIR = process.env.HARNESS_OUT || tmpdir();

async function loadSummaries() {
  const explicit = process.argv.slice(2);
  const files = explicit.length > 0
    ? explicit
    : (await readdir(DIR)).filter((f) => f.startsWith("harness-intent-") && f.endsWith(".json")).map((f) => path.join(DIR, f));
  const summaries = [];
  for (const file of files) {
    try {
      summaries.push(JSON.parse(await readFile(file, "utf8")));
    } catch { /* archivo ilegible: se salta */ }
  }
  return summaries.sort((a, b) => a.model.localeCompare(b.model));
}

const med = (arr) => (arr.length ? arr.slice().sort((a, b) => a - b)[Math.floor(arr.length / 2)] : null);

function thresholdTable(summary) {
  const withProbs = summary.results.filter((r) => r.probs && Object.keys(r.probs).length > 0);
  if (withProbs.length === 0) return null;
  const byExpected = (cls) => withProbs.filter((r) => r.expected === cls);
  const anyAtLeast = (r, tau) => Object.entries(r.probs).some(([opt, p]) => opt !== "NONE" && p >= tau);
  const rows = [];
  for (const tau of [0.3, 0.4, 0.5, 0.6, 0.7, 0.8, 0.9]) {
    const fp = byExpected("NONE").filter((r) => anyAtLeast(r, tau)).length;
    const fileKept = byExpected("FILE").filter((r) => (r.probs.FILE ?? 0) >= tau).length;
    const searchKept = byExpected("SEARCH").filter((r) => (r.probs.SEARCH ?? 0) >= tau).length;
    rows.push({ tau, fp, fileKept, searchKept });
  }
  return rows;
}

async function main() {
  const summaries = await loadSummaries();
  if (summaries.length === 0) {
    console.error("sin corridas que comparar — corrés primero los harness");
    process.exit(1);
  }
  console.log("## Comparativa (30 casos, apéndice issue #23)\n");
  console.log("| modelo | exactitud | FP NONE | recall FILE | lat mediana | lat min | lat max | conf media NONE |");
  console.log("|---|---|---|---|---|---|---|---|");
  for (const s of summaries) {
    const lats = s.results.map((r) => r.ms).filter((v) => Number.isFinite(v));
    const warm = lats.slice(1); // la primera incluye carga fría
    const noneConfs = s.results.filter((r) => r.expected === "NONE").map((r) => r.confidence).filter((v) => Number.isFinite(v));
    const confNone = noneConfs.length ? (noneConfs.reduce((a, b) => a + b, 0) / noneConfs.length).toFixed(2) : "—";
    const fileRecall = s.results.filter((r) => r.expected === "FILE" && r.choice === "FILE").length;
    const fileTotal = s.results.filter((r) => r.expected === "FILE").length;
    console.log(
      `| ${s.model} | ${s.accuracy}/${s.total} | ${s.noneFp}/${s.results.filter((r) => r.expected === "NONE").length} ${s.noneFp === 0 ? "✔" : "✘"} ` +
      `| ${fileRecall}/${fileTotal} ${fileRecall >= 8 ? "✔" : "✘"} | ${med(warm) ?? "—"} ms | ${warm.length ? Math.min(...warm) : "—"} ms | ${warm.length ? Math.max(...warm) : "—"} ms | ${confNone} |`,
    );
  }
  for (const s of summaries) {
    const table = thresholdTable(s);
    if (!table) continue;
    console.log(`\n## Gate por umbral — ${s.model} (forzar X solo si p(X) ≥ τ)`);
    console.log("| τ | FP NONE | FILE retenido | SEARCH retenido |");
    console.log("|---|---|---|---|");
    const byExpected = (cls) => s.results.filter((r) => r.expected === cls && r.probs);
    for (const row of table) {
      const searchKept = byExpected("SEARCH").filter((r) => (r.probs.SEARCH ?? 0) >= row.tau).length;
      console.log(`| ${row.tau.toFixed(1)} | ${row.fp}/${byExpected("NONE").length} ${row.fp === 0 ? "✔" : "✘"} | ${row.fileKept}/${byExpected("FILE").length} | ${searchKept}/${byExpected("SEARCH").length} |`);
    }
  }
  // FPs detallados de cada corrida (análisis cualitativo).
  for (const s of summaries) {
    const fps = s.results.filter((r) => r.expected === "NONE" && r.choice !== "NONE");
    if (fps.length === 0) continue;
    console.log(`\n## FPs sobre NONE — ${s.model}`);
    for (const r of fps) console.log(`- "${r.text}" → ${r.choice}${r.raw ? ` (raw: "${String(r.raw).slice(0, 40)}")` : ""}`);
  }
}

main().catch((e) => { console.error(e.message); process.exit(1); });