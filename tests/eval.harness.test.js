/**
 * Arnés de evaluación, segunda pasada: los comportamientos que solo aparecieron
 * cuando se corrió de verdad contra 4 modelos locales (2026-12-10).
 *
 *  - `requires: ["vision"]` se resuelve contra las capacidades del MODELO: un
 *    modelo que no ve omite los casos de visión con motivo, no los falla.
 *  - `metrics.json` declara `environment`, `executed` y separa `timeouts` de las
 *    latencias (p95 ya no es el timeout de 300 s).
 *  - El gate se declara NO CONCLUYENTE cuando cambia el conjunto ejecutado, el
 *    entorno o el `repeat`, en vez de inventar regresiones.
 *  - `contentOrJsonMatches` ve las URLs que llegan en bloque json.
 */

import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createServer } from "node:http";
import { execFile } from "node:child_process";
import { promisify } from "node:util";

import { evaluateExpectations } from "../eval/evaluators.mjs";

const run = promisify(execFile);
const ROOT = path.resolve(import.meta.dirname, "..");
const EVAL = path.join(ROOT, "scripts", "eval.mjs");
const BASELINE = path.join(ROOT, "scripts", "baseline.mjs");
const COMPARE = path.join(ROOT, "scripts", "compare.mjs");

const tempDir = () => fs.mkdtempSync(path.join(os.tmpdir(), "agentkit-harness-"));

async function node(args, { timeout = 300_000 } = {}) {
  try {
    const { stdout, stderr } = await run("node", args, { timeout, maxBuffer: 32 * 1024 * 1024 });
    return { status: 0, stdout, stderr };
  } catch (error) {
    return { status: error.code ?? 1, stdout: error.stdout ?? "", stderr: error.stderr ?? String(error.message) };
  }
}

/** Ollama falso con capacidades configurables por modelo. */
function startFakeOllama(model, { capabilities = ["completion"] } = {}) {
  const server = createServer((request, response) => {
    const chunks = [];
    request.on("data", (chunk) => chunks.push(chunk));
    request.on("end", () => {
      response.setHeader("content-type", "application/json");
      if (request.url === "/api/tags") {
        response.end(JSON.stringify({
          models: [{ name: model, model, digest: "abc123", size: 1_000_000_000, details: { parameter_size: "3B" }, capabilities }],
        }));
        return;
      }
      if (request.url === "/api/show") {
        response.end(JSON.stringify({ model_info: { "general.context_length": 8192 }, details: { parameter_size: "3B" } }));
        return;
      }
      if (request.url === "/api/chat") {
        response.end(JSON.stringify({ message: { role: "assistant", content: "No lo se." }, done: true, prompt_eval_count: 50, eval_count: 4 }));
        return;
      }
      response.end("{}");
    });
  });
  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => resolve({ server, baseUrl: `http://127.0.0.1:${server.address().port}` }));
  });
}

const latestRun = (output, provider = "ollama", slug = "sin-vision-3b") =>
  path.join(output, provider, slug, fs.readdirSync(path.join(output, provider, slug)).sort().at(-1));

test("modelo sin visión: los casos que piden vision se OMITEN con motivo", async () => {
  const fake = await startFakeOllama("sin-vision:3b", { capabilities: ["completion"] });
  const output = tempDir();
  try {
    const result = await node([EVAL, "--provider", "ollama", "--model", "sin-vision:3b", "--ollama-url", fake.baseUrl, "--suite", "core.v2", "--output", output]);
    assert.ok([0, 1].includes(result.status), result.stderr);

    const runDir = latestRun(output);
    const manifest = JSON.parse(fs.readFileSync(path.join(runDir, "manifest.json"), "utf8"));
    const visionSkips = manifest.skipped.filter((s) => /vision/i.test(s.reason));
    assert.ok(visionSkips.length > 0, "los casos de visión deben omitirse, no fallar");
    assert.ok(visionSkips.every((s) => /no vision support/.test(s.reason)));
    assert.equal(manifest.cases.some((c) => c.id === "live.vision.es"), false, "live.vision.es no se ejecuta");

    const metrics = JSON.parse(fs.readFileSync(path.join(runDir, "metrics.json"), "utf8"));
    assert.equal(metrics.environment.vision, "unsupported");
    assert.ok(metrics.environment.ffmpeg === false || metrics.environment.ffmpeg === true);
    assert.ok(!metrics.executed.includes("live.vision.es"));
    assert.equal(metrics.skippedReasons.length, manifest.skipped.length);

    // Los timeouts se cuentan aparte y p95 no se los come.
    assert.equal(typeof metrics.totals.timeouts, "number");
    assert.equal(typeof metrics.totals.p95WithTimeoutsMs, "number");
    assert.ok(metrics.totals.p95Ms === null || metrics.totals.p95Ms <= metrics.totals.p95WithTimeoutsMs || metrics.totals.timedOutCases === 0);
  } finally {
    fake.server.close();
  }
});

test("modelo con visión: el caso de visión SÍ se ejecuta", async () => {
  const fake = await startFakeOllama("con-vision:2b", { capabilities: ["completion", "vision"] });
  const output = tempDir();
  try {
    const result = await node([EVAL, "--provider", "ollama", "--model", "con-vision:2b", "--ollama-url", fake.baseUrl, "--suite", "core.v2", "--output", output]);
    assert.ok([0, 1].includes(result.status), result.stderr);
    const runDir = path.join(output, "ollama", "con-vision-2b", fs.readdirSync(path.join(output, "ollama", "con-vision-2b")).sort().at(-1));
    const metrics = JSON.parse(fs.readFileSync(path.join(runDir, "metrics.json"), "utf8"));
    assert.equal(metrics.environment.vision, "supported");
    assert.ok(metrics.executed.includes("live.vision.es"), "con visión el caso corre");
  } finally {
    fake.server.close();
  }
});

test("baseline: guarda entorno, casos ejecutados, motivos de omisión y aviso de ruido", async () => {
  const output = tempDir();
  const result = await node([EVAL, "--provider", "scripted", "--suite", "core.v2", "--output", output]);
  assert.equal(result.status, 0, result.stderr);
  const runDir = latestRun(output, "scripted", "scripted-v1");

  const baselinePath = path.join(tempDir(), "core.v2.json");
  const baselineOut = await node([BASELINE, runDir, "--out", baselinePath], { timeout: 60_000 });
  assert.equal(baselineOut.status, 0, baselineOut.stderr);
  assert.match(baselineOut.stderr, /repeat 1 \(<3\)/, "avisa de que una baseline a repeat 1 es ruidosa");

  const baseline = JSON.parse(fs.readFileSync(baselinePath, "utf8"));
  assert.ok(baseline.environment, "la baseline declara el entorno");
  assert.ok(Array.isArray(baseline.executed) && baseline.executed.length > 0);
  assert.ok(baseline.skipped.length > 0, "las omisiones viajan con su motivo");
  assert.ok(baseline.skipped.every((s) => typeof s.reason === "string" && s.reason.length > 0));
  assert.equal(baseline.noisy, true);
  assert.equal(typeof baseline.totals.timeouts, "number");
});

test("gate: conjunto ejecutado distinto se declara NO CONCLUYENTE; --strict sí falla", async () => {
  const output = tempDir();
  const first = await node([EVAL, "--provider", "scripted", "--suite", "core.v2", "--output", output]);
  assert.equal(first.status, 0, first.stderr);
  const runDir = latestRun(output, "scripted", "scripted-v1");

  const baselinePath = path.join(tempDir(), "core.v2.json");
  assert.equal((await node([BASELINE, runDir, "--out", baselinePath], { timeout: 60_000 })).status, 0);

  // Se simula una baseline tomada en otro entorno: sin un caso que sí se ejecutó.
  const baseline = JSON.parse(fs.readFileSync(baselinePath, "utf8"));
  const dropped = baseline.executed[0];
  baseline.executed = baseline.executed.filter((id) => id !== dropped);
  baseline.cases = baseline.cases.filter((c) => c.id !== dropped);
  baseline.environment = { ...baseline.environment, searxng: true };
  fs.writeFileSync(baselinePath, JSON.stringify(baseline, null, 2), "utf8");

  const lenient = await node([COMPARE, runDir, "--fail-on-regression", baselinePath, "--stdout"], { timeout: 60_000 });
  assert.equal(lenient.status, 0, "una configuración distinta no debe inventar regresiones");
  assert.match(lenient.stdout, /NO CONCLUYENTE/);
  assert.match(lenient.stdout, /conjunto ejecutado distinto/);
  assert.match(lenient.stdout, /Agregados no comparables/);
  assert.match(lenient.stdout, /entorno distinto/);

  const strict = await node([COMPARE, runDir, "--fail-on-regression", baselinePath, "--strict", "--stdout"], { timeout: 60_000 });
  assert.equal(strict.status, 1);
  assert.match(strict.stdout, /Gate: FALLA/);
});

test("gate: repeat distinto avisa y --require-same-repeat falla", async () => {
  const output = tempDir();
  const single = await node([EVAL, "--provider", "scripted", "--suite", "core.v2", "--output", output]);
  assert.equal(single.status, 0, single.stderr);
  const runSingle = latestRun(output, "scripted", "scripted-v1");
  const baselinePath = path.join(tempDir(), "core.v2.json");
  assert.equal((await node([BASELINE, runSingle, "--out", baselinePath], { timeout: 60_000 })).status, 0);

  const twice = await node([EVAL, "--provider", "scripted", "--suite", "core.v2", "--repeat", "2", "--output", output]);
  assert.equal(twice.status, 0, twice.stderr);
  const runsDir = path.join(output, "scripted", "scripted-v1");
  const sorted = fs.readdirSync(runsDir).sort();
  const runTwice = path.join(runsDir, sorted.at(-1));

  const lenient = await node([COMPARE, runTwice, "--fail-on-regression", baselinePath, "--stdout"], { timeout: 60_000 });
  assert.match(lenient.stdout, /repeat distinto/);
  assert.equal(lenient.status, 0);

  const strict = await node([COMPARE, runTwice, "--fail-on-regression", baselinePath, "--require-same-repeat", "--stdout"], { timeout: 60_000 });
  assert.equal(strict.status, 1);
  assert.match(strict.stdout, /--require-same-repeat/);
});

test("evaluadores: contentOrJsonMatches distingue «no citó» de «citó en el json»", () => {
  const envelope = {
    content: [
      { type: "text", text: "Según la Wikipedia, la capital es Quito." },
      { type: "json", value: { results: [{ url: "https://es.wikipedia.org/wiki/Quito" }] } },
    ],
    toolExecutions: [{ tool: "web_search", ok: true }],
  };
  assert.equal(evaluateExpectations(envelope, { contentTextMatches: ["https://"] }).length, 1, "el texto no lleva la URL");
  assert.deepEqual(evaluateExpectations(envelope, { contentOrJsonMatches: ["https://es\\.wikipedia\\.org"] }), []);
  assert.equal(evaluateExpectations(envelope, { contentOrJsonMatches: ["https://no-existe\\.org"] }).length, 1);
  assert.deepEqual(evaluateExpectations(envelope, { maxWords: 10 }), []);
  assert.equal(evaluateExpectations(envelope, { maxWords: 3 }).length, 1);
  assert.deepEqual(evaluateExpectations(envelope, { noToolCalls: true }).length, 1, "sí hubo tool call");
});
