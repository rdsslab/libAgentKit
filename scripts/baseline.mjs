#!/usr/bin/env node
/**
 * baseline.mjs — convierte una corrida en una BASELINE pequeña y versionable.
 *
 *   node scripts/baseline.mjs <runDir>
 *   node scripts/baseline.mjs <runDir> --out eval/baselines/qwen3.5-0.8b/core.v2.json
 *   node scripts/baseline.mjs <runDir> --print
 *
 * La baseline guarda solo AGREGADOS (nada de envelopes ni artefactos): ~2 kB por
 * modelo y corpus, apta para vivir en git. Es la referencia que usa
 * `compare.mjs --fail-on-regression` y la que lee `insights.md`.
 *
 * Regla: una baseline se actualiza a propósito (`--force` no existe: basta con
 * volver a ejecutarlo), nunca por accidente de una corrida mala. El comando
 * imprime el delta frente a la baseline anterior si ya había una.
 */

import fs from "node:fs";
import path from "node:path";
import { parseArgs } from "node:util";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: {
    out: { type: "string" },
    "baselines-dir": { type: "string", default: path.join(ROOT, "eval", "baselines") },
    print: { type: "boolean", default: false },
  },
});

if (positionals.length !== 1) {
  console.error("usage: node scripts/baseline.mjs <runDir> [--out <file>] [--print]");
  process.exit(1);
}

const runDir = path.resolve(positionals[0]);
const manifestPath = path.join(runDir, "manifest.json");
const metricsPath = path.join(runDir, "metrics.json");
if (!fs.existsSync(manifestPath) || !fs.existsSync(metricsPath)) {
  console.error(`[error] ${runDir} no es una corrida con manifest.json y metrics.json`);
  process.exit(1);
}

const manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
const metrics = JSON.parse(fs.readFileSync(metricsPath, "utf8"));
const modelSlug = String(manifest.provider?.model ?? "unknown").toLowerCase().replace(/[^a-z0-9._-]+/g, "-").slice(0, 64) || "unknown";
const suite = manifest.runner?.suite ?? metrics.runner?.suite ?? "unknown";
const outPath = path.resolve(values.out ?? path.join(values["baselines-dir"], modelSlug, `${suite}.json`));

const baseline = {
  kind: "agentkit.eval-baseline",
  version: 1,
  generatedAt: new Date().toISOString(),
  runId: manifest.runId ?? metrics.runId ?? null,
  harness: {
    name: manifest.harness?.name ?? null,
    version: manifest.harness?.version ?? null,
    gitSha: manifest.harness?.gitSha ?? null,
    repeat: manifest.harness?.repeat ?? 1,
    tools: manifest.harness?.tools ?? [],
    limits: manifest.harness?.limits ?? {},
  },
  runner: { suite, corpusVersion: manifest.runner?.corpusVersion ?? null },
  provider: { id: manifest.provider?.id ?? null, model: manifest.provider?.model ?? null, digest: manifest.provider?.digest ?? null },
  // Comparabilidad: sin esto, dos baselines del mismo modelo y corpus no se
  // pueden comparar por passRate si el denominador o el entorno cambió (pasó en
  // core.v2: 9 casos sin SearXNG, 11 con SearXNG).
  environment: metrics.environment ?? null,
  executed: metrics.executed ?? null,
  skipped: (metrics.skippedReasons ?? []).map((s) => ({ id: s.id, reason: s.reason })),
  // repeat < 3 con modelos pequeños: la varianza por caso supera el efecto de
  // cualquier cambio real, así que la baseline sirve de foto, no de referencia
  // para gates finos.
  noisy: (manifest.harness?.repeat ?? 1) < 3,
  totals: metrics.totals ?? {},
  byFamily: metrics.byFamily ?? {},
  cases: (metrics.cases ?? []).map((casen) => ({
    id: casen.id,
    family: casen.family,
    ok: casen.ok,
    passRate: casen.passRate ?? (casen.ok ? 1 : 0),
    p50TurnMs: casen.metrics?.latency?.p50TurnMs ?? null,
    tokens: casen.metrics?.tokens ?? null,
    toolCalls: casen.metrics?.toolCalls ?? 0,
  })),
  signals: {
    warnings: [...new Set((metrics.cases ?? []).flatMap((c) => c.metrics?.warnings ?? []))].sort(),
    toolErrors: [...new Set((metrics.cases ?? []).flatMap((c) => c.metrics?.toolErrors ?? []))].sort(),
  },
};

const previous = fs.existsSync(outPath) ? JSON.parse(fs.readFileSync(outPath, "utf8")) : null;

if (values.print) {
  console.log(JSON.stringify(baseline, null, 2));
} else {
  fs.mkdirSync(path.dirname(outPath), { recursive: true });
  fs.writeFileSync(outPath, JSON.stringify(baseline, null, 2) + "\n", "utf8");
  console.log(`[done] baseline → ${path.relative(ROOT, outPath)}`);
}

if (baseline.noisy) {
  console.warn(`[aviso] baseline tomada con repeat ${baseline.harness?.repeat ?? 1} (<3): con modelos pequeños el ruido por caso supera el efecto de un cambio real. Sirve como foto, no como referencia para gates finos; usa \`--repeat 3\` y vuelve a fijarla.`);
}
if (baseline.environment && Object.values(baseline.environment).some((value) => value === false)) {
  const off = Object.entries(baseline.environment).filter(([, value]) => value === false).map(([key]) => key);
  console.warn(`[aviso] baseline tomada con ${off.join(", ")} desactivado(s): los casos que dependen de eso quedaron omitidos y el passRate NO es comparable con una corrida que los tenga activos.`);
}

if (previous) {
  const before = previous.totals?.passRate;
  const after = baseline.totals?.passRate;
  if (Number.isFinite(before) && Number.isFinite(after)) {
    const delta = (after - before) * 100;
    const prevExecuted = (previous.executed ?? []).slice().sort().join(",");
    const nextExecuted = (baseline.executed ?? []).slice().sort().join(",");
    if (previous.executed && baseline.executed && prevExecuted !== nextExecuted) {
      console.warn("[aviso] el conjunto de casos ejecutados cambia respecto a la baseline anterior: ese delta de passRate no es comparable.");
    }
    console.log(`[delta] passRate ${(before * 100).toFixed(1)}% → ${(after * 100).toFixed(1)}% (${delta >= 0 ? "+" : ""}${delta.toFixed(1)} pp) frente a la baseline anterior (gitSha ${previous.harness?.gitSha ?? "?"})`);
    if (delta < 0) {
      console.warn("[aviso] la baseline NUEVA es peor que la anterior: ¿seguro que quieres fijarla?");
    }
  }
}
