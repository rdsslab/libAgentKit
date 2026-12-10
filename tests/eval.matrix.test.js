import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createServer } from "node:http";
import { execFile } from "node:child_process";
import { promisify } from "node:util";

const run = promisify(execFile);

const ROOT = path.resolve(import.meta.dirname, "..");
const MATRIX = path.join(ROOT, "scripts", "eval-matrix.mjs");
const BASELINE = path.join(ROOT, "scripts", "baseline.mjs");
const COMPARE = path.join(ROOT, "scripts", "compare.mjs");
const EVAL = path.join(ROOT, "scripts", "eval.mjs");

const tempDir = () => fs.mkdtempSync(path.join(os.tmpdir(), "agentkit-matrix-"));

/** node + args sin bloquear el event loop (el servidor falso vive en este proceso). */
async function node(args, { timeout = 300_000 } = {}) {
  try {
    const { stdout, stderr } = await run("node", args, { timeout, maxBuffer: 32 * 1024 * 1024 });
    return { status: 0, stdout, stderr };
  } catch (error) {
    return { status: error.code ?? 1, stdout: error.stdout ?? "", stderr: error.stderr ?? String(error.message) };
  }
}

/** Ollama falso: /api/tags, /api/show y /api/chat (stream: false). */
function startFakeOllama(models = []) {
  const requests = [];
  const server = createServer((request, response) => {
    const chunks = [];
    request.on("data", (chunk) => chunks.push(chunk));
    request.on("end", () => {
      const raw = Buffer.concat(chunks).toString("utf8");
      requests.push({ url: request.url, body: raw ? JSON.parse(raw) : null });
      response.setHeader("content-type", "application/json");
      if (request.url === "/api/tags") {
        response.end(JSON.stringify({
          models: models.map((m) => ({
            name: m.name, model: m.name, digest: m.digest ?? "d0", size: m.size ?? 1_000_000_000,
            details: { parameter_size: m.parameterSize ?? "1B" }, capabilities: m.capabilities ?? ["completion"],
          })),
        }));
        return;
      }
      if (request.url === "/api/show") {
        response.end(JSON.stringify({ model_info: { "general.context_length": 4096 }, details: { parameter_size: "1B" } }));
        return;
      }
      if (request.url === "/api/chat") {
        response.end(JSON.stringify({
          model: "fake",
          message: { role: "assistant", content: "No lo se." },
          done: true,
          prompt_eval_count: 100,
          eval_count: 5,
        }));
        return;
      }
      response.end("{}");
    });
  });
  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => resolve({ server, requests, baseUrl: `http://127.0.0.1:${server.address().port}` }));
  });
}

test("matrix: exige al menos 3 modelos y dice exactamente qué falta", async () => {
  const fake = await startFakeOllama([{ name: "solo-uno:1b" }]);
  const output = tempDir();
  try {
    const result = await node([MATRIX, "--ollama-url", fake.baseUrl, "--output", output], { timeout: 60_000 });
    assert.equal(result.status, 2, "sin 3 modelos el runner no debe correr nada");
    assert.match(result.stderr, /al menos 3 modelos/);
    assert.match(result.stderr, /ollama pull/);
    assert.equal(fs.existsSync(path.join(output, "matrix")), false, "no se escribe reporte si no se corrió nada");
  } finally {
    fake.server.close();
  }
});

test("matrix: corre los 3 modelos, escribe corridas, métricas y reporte comparativo", async () => {
  const fake = await startFakeOllama([
    { name: "pequeno:0.5b", size: 400_000_000 },
    { name: "mediano:3b", size: 2_000_000_000 },
    { name: "grande:7b", size: 4_000_000_000 },
    { name: "nomic-embed-text:latest", size: 100_000_000 }, // debe quedar FUERA del auto
  ]);
  const output = tempDir();
  const baselines = tempDir();
  try {
    const result = await node([
      MATRIX, "--ollama-url", fake.baseUrl, "--output", output, "--baselines-dir", baselines,
      "--suite", "core.v2", "--repeat", "1",
    ]);
    assert.equal(result.status, 0, `la matriz no debe fallar: ${(result.stderr ?? "").slice(-900)}`);
    assert.match(result.stdout, /3 modelo\(s\): pequeno:0\.5b, mediano:3b, grande:7b/);

    const matrixRoot = path.join(output, "matrix");
    const [matrixId] = fs.readdirSync(matrixRoot);
    const matrix = JSON.parse(fs.readFileSync(path.join(matrixRoot, matrixId, "matrix.json"), "utf8"));
    assert.equal(matrix.kind, "agentkit.eval-matrix");
    assert.deepEqual(matrix.models.map((m) => m.model), ["pequeno:0.5b", "mediano:3b", "grande:7b"]);

    for (const entry of matrix.models) {
      assert.ok(["ok", "cases-failed"].includes(entry.status), `${entry.model}: estado ${entry.status}`);
      const runDir = path.resolve(ROOT, entry.runDir);
      for (const file of ["manifest.json", "metrics.json", "summary.md", "insights.md"]) {
        assert.ok(fs.existsSync(path.join(runDir, file)), `${entry.model}: falta ${file}`);
      }
      const manifest = JSON.parse(fs.readFileSync(path.join(runDir, "manifest.json"), "utf8"));
      assert.equal(manifest.provider.model, entry.model);
      assert.equal(manifest.harness.repeat, 1);
      assert.ok(manifest.harness.gitSha === null || typeof manifest.harness.gitSha === "string");

      const metrics = JSON.parse(fs.readFileSync(path.join(runDir, "metrics.json"), "utf8"));
      assert.equal(metrics.kind, "agentkit.eval-metrics");
      assert.ok(metrics.totals.cases > 0, "la corrida live debe ejecutar casos");
      assert.ok(metrics.totals.tokens.input > 0, "los tokens del proveedor se registran");
      for (const skip of metrics.skipped) assert.ok(skip.reason?.length > 0, "cada skip lleva motivo");
    }

    const report = fs.readFileSync(path.join(matrixRoot, matrixId, "report.md"), "utf8");
    for (const name of ["pequeno:0.5b", "mediano:3b", "grande:7b"]) {
      assert.ok(report.includes(name), `el reporte menciona ${name}`);
    }
    assert.match(report, /Caso por caso/);
    assert.match(report, /Muestras pequeñas/);
  } finally {
    fake.server.close();
  }
});

test("baseline + gate: una corrida idéntica pasa y una regresión forzada rompe el gate", async () => {
  const output = tempDir();
  const first = await node([EVAL, "--provider", "scripted", "--suite", "core.v2", "--output", output]);
  assert.equal(first.status, 0, first.stderr);
  const runDirs = fs.readdirSync(path.join(output, "scripted", "scripted-v1")).map((name) => path.join(output, "scripted", "scripted-v1", name));

  const baselinePath = path.join(tempDir(), "core.v2.json");
  const baselineOut = await node([BASELINE, runDirs[0], "--out", baselinePath], { timeout: 60_000 });
  assert.equal(baselineOut.status, 0, baselineOut.stderr);
  const baseline = JSON.parse(fs.readFileSync(baselinePath, "utf8"));
  assert.equal(baseline.kind, "agentkit.eval-baseline");
  assert.ok(baseline.cases.length > 0);
  assert.ok(JSON.stringify(baseline).length < 60_000, "la baseline es pequeña: solo agregados");
  assert.ok(baseline.signals.warnings.length > 0);

  const okGate = await node([COMPARE, runDirs[0], "--fail-on-regression", baselinePath, "--stdout"], { timeout: 60_000 });
  assert.equal(okGate.status, 0, `corrida idéntica no debe regresar: ${okGate.stdout.slice(-600)}`);
  assert.match(okGate.stdout, /Gate: OK/);

  // Copia de la corrida con un caso forzado a fallar: el gate debe romperse.
  const tampered = path.join(tempDir(), "run-tampered");
  fs.cpSync(runDirs[0], tampered, { recursive: true });
  const caseFile = path.join(tampered, "cases", "robustness.parallel-tool-calls.en.json");
  const record = JSON.parse(fs.readFileSync(caseFile, "utf8"));
  record.ok = false;
  record.failures = ["forzado para probar el gate"];
  fs.writeFileSync(caseFile, JSON.stringify(record, null, 2), "utf8");

  const badGate = await node([COMPARE, tampered, "--fail-on-regression", baselinePath, "--stdout"], { timeout: 60_000 });
  assert.equal(badGate.status, 1, "una regresión debe romper el gate");
  assert.match(badGate.stdout, /Gate: FALLA/);
  assert.match(badGate.stdout, /pass → fail/);
});

test("eval: --repeat agrega passRate y no cuenta como pass una repetición fallida", async () => {
  const output = tempDir();
  const result = await node([EVAL, "--provider", "scripted", "--suite", "core.v2", "--repeat", "2", "--output", output], { timeout: 180_000 });
  assert.equal(result.status, 0, result.stderr);
  const runDir = path.join(output, "scripted", "scripted-v1", fs.readdirSync(path.join(output, "scripted", "scripted-v1"))[0]);
  const metrics = JSON.parse(fs.readFileSync(path.join(runDir, "metrics.json"), "utf8"));
  const casen = metrics.cases.find((c) => c.id === "tools.calculator.es");
  assert.equal(casen.repeat, 2);
  assert.equal(casen.passRate, 1);
  const recorded = JSON.parse(fs.readFileSync(path.join(runDir, "cases", "tools.calculator.es.json"), "utf8"));
  assert.equal(recorded.runs.length, 2, "con --repeat se guardan las repeticiones");
  assert.equal(metrics.harness.repeat, 2);
  assert.ok(metrics.totals.cases > 0);
});
