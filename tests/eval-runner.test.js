/**
 * Smoke tests for the evaluation runner and comparator (v2 §11.6): run
 * structure, exclusive creation (no overwrite), skip reasons for live cases
 * in offline mode, and comparison reports written as NEW files.
 */

import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync, spawnSync } from "node:child_process";

const ROOT = path.resolve(import.meta.dirname, "..");
const EVAL = path.join(ROOT, "scripts", "eval.mjs");
const COMPARE = path.join(ROOT, "scripts", "compare.mjs");

function tempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), "agentkit-eval-"));
}

test("eval runner: offline suite produces manifest, per-case files and summary; reruns never overwrite", () => {
  const output = tempDir();
  const first = execFileSync("node", [EVAL, "--provider", "scripted", "--suite", "core.v1", "--output", output], { encoding: "utf8", timeout: 120_000 });
  assert.match(first, /16 pass · 0 fail/);

  const runDirs = fs.readdirSync(path.join(output, "scripted", "scripted-v1"));
  assert.equal(runDirs.length, 1);
  const runDir = path.join(output, "scripted", "scripted-v1", runDirs[0]);
  assert.ok(fs.existsSync(path.join(runDir, "manifest.json")));
  assert.ok(fs.existsSync(path.join(runDir, "summary.md")));
  const manifest = JSON.parse(fs.readFileSync(path.join(runDir, "manifest.json"), "utf8"));
  assert.equal(manifest.kind, "agentkit.eval-run");
  assert.equal(manifest.provider.id, "scripted");
  assert.equal(manifest.cases.length, 16);
  assert.ok(fs.existsSync(path.join(runDir, "cases", "tools.calculator.es.json")));

  // A second run lands in a NEW directory: nothing overwritten.
  execFileSync("node", [EVAL, "--provider", "scripted", "--suite", "core.v1", "--output", output], { encoding: "utf8", timeout: 120_000 });
  assert.equal(fs.readdirSync(path.join(output, "scripted", "scripted-v1")).length, 2);

  // Live cases are skipped offline, with reasons recorded in the manifest.
  assert.equal(manifest.skipped.length, 7);
  assert.ok(manifest.skipped.every((s) => /mode is "live"/.test(s.reason)));
});

test("eval runner: live mode against an unreachable endpoint reports skips, not crashes", () => {
  const output = tempDir();
  // Skip reasons go to stderr; the process exits with code 2 (nothing ran).
  const result = spawnSync("node", [
    EVAL, "--provider", "ollama", "--model", "definitely-not-here:0b", "--suite", "core.v1", "--output", output,
    "--ollama-url", "http://127.0.0.1:1",
  ], { encoding: "utf8", timeout: 60_000 });
  assert.equal(result.status, 2);
  assert.match(result.stderr, /unavailable/);
  assert.match(result.stderr, /nothing was sent to remote providers/);
});

test("comparator: aligns two runs by case id and writes a NEW report", () => {
  const output = tempDir();
  execFileSync("node", [EVAL, "--provider", "scripted", "--suite", "core.v1", "--output", output], { encoding: "utf8", timeout: 120_000 });
  execFileSync("node", [EVAL, "--provider", "scripted", "--suite", "core.v1", "--output", output], { encoding: "utf8", timeout: 120_000 });
  const runs = fs.readdirSync(path.join(output, "scripted", "scripted-v1")).map((d) => path.join(output, "scripted", "scripted-v1", d));

  execFileSync("node", [COMPARE, runs[0], runs[1], "--output", output], { encoding: "utf8", timeout: 60_000 });
  const reports = fs.readdirSync(path.join(output, "compare"));
  assert.equal(reports.length, 1);
  const report = fs.readFileSync(path.join(output, "compare", reports[0]), "utf8");
  assert.match(report, /Comparación de 2 ejecuciones/);
  assert.match(report, /tools\.calculator\.es/);
  assert.match(report, /Los runs originales no se modifican/);
  // Immutability: the runs still hold their own files, untouched.
  for (const run of runs) {
    assert.ok(fs.existsSync(path.join(run, "manifest.json")));
  }
});

test("corpus: ids are unique and modes are valid", () => {
  const corpus = JSON.parse(fs.readFileSync(path.join(ROOT, "eval", "core.v1.json"), "utf8"));
  const ids = corpus.cases.map((c) => c.id);
  assert.equal(new Set(ids).size, ids.length, "duplicate case ids");
  for (const casen of corpus.cases) {
    assert.ok(["offline", "live"].includes(casen.mode), `${casen.id}: invalid mode`);
    for (const turn of casen.turns ?? []) {
      assert.ok(turn.expect, `${casen.id}: turn without expectations`);
    }
  }
});
