#!/usr/bin/env node
/**
 * Evaluation runner (v2 §11.6). Creates a unique, never-overwritten
 * results/<provider>/<model-slug>/<run-id>/ directory with a manifest, one
 * JSON per case and a readable summary. Offline runs use the scripted
 * provider (mechanics); live runs are opt-in against a local Ollama, check
 * availability first, never download models, and record what was skipped.
 *
 *   node scripts/eval.mjs --provider scripted --suite core.v2 --output results/
 *   node scripts/eval.mjs --provider ollama --model qwen3.5:4b --suite core.v2.live --output results/
 *   node scripts/eval.mjs --provider ollama --model qwen3.5:4b --suite core.v2.live --repeat 3
 *   node scripts/eval.mjs --list-cases
 *
 * Además del manifest y el summary, cada corrida escribe `metrics.json` (el
 * agregado numérico que leen `baseline.mjs` y `compare.mjs --fail-on-regression`)
 * e `insights.md` (las novedades frente a la baseline commiteada, si existe).
 * `--repeat k` repite cada caso k veces para estimar varianza: el caso pasa solo
 * si pasan TODAS las repeticiones, y se registra `passRate`.
 */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";
import { parseArgs } from "node:util";
import { execFileSync, spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

import { createAgent } from "../src/core/session.js";
import { createOllamaProvider } from "../src/providers/ollama.js";
import { AgentKitError } from "../src/contracts/errors.js";
import { createScriptedProvider, buildTools } from "../eval/fake-provider.mjs";
import { evaluateExpectations } from "../eval/evaluators.mjs";
import { buildImageFixture } from "../eval/fixtures.mjs";

const FFMPEG_AVAILABLE = spawnSync("which", ["ffmpeg"]).status === 0 && spawnSync("which", ["ffprobe"]).status === 0;

/** SearXNG para los casos live de búsqueda (opcional; el corpus declara `requires`). */
let SEARXNG_URL = process.env.AGENTKIT_SEARXNG_URL ?? null;

/**
 * ¿Está disponible una dependencia declarada por el corpus? Un caso que la pide
 * y no la tiene se OMITE con motivo, nunca falla: no es culpa del modelo.
 */
function hasRequirement(requirement) {
  switch (requirement) {
    case "ffmpeg": return FFMPEG_AVAILABLE;
    case "searxng": return Boolean(SEARXNG_URL);
    case "stt": return Boolean(process.env.AGENTKIT_WHISPER_URL);
    case "tts": return Boolean(process.env.AGENTKIT_SUPERTONIC_URL);
    case "ollama": return true; // el proveedor ya comprueba disponibilidad antes de correr
    // `vision` NO se resuelve aquí: depende del modelo, no del entorno. Se
    // comprueba después de crear el proveedor (ver resolveVisionCapability).
    default: return true;
  }
}

/** Requisitos que dependen del ENTORNO y se comprueban antes de crear el proveedor. */
const ENV_REQUIREMENTS = new Set(["ffmpeg", "searxng", "stt", "tts", "ollama"]);

/** Requisitos que dependen del MODELO (capacidades detectadas). */
const MODEL_REQUIREMENTS = new Set(["vision"]);

/**
 * ¿Sabe ver imágenes el modelo de esta corrida? Se pregunta al proveedor
 * (detección de /api/tags + /api/show) una sola vez.
 *
 * Antes esto no existía: `requires: ["vision"]` caía en el `default` de
 * hasRequirement y devolvía true, así que los casos de visión corrían en
 * modelos que no ven y se anotaban como fallos «reales» del modelo.
 * "unknown" se ejecuta: no saberlo no es motivo para omitir.
 */
async function resolveVisionCapability({ provider, createProvider }) {
  if (provider === "scripted") return "supported"; // el provider falso sirve imágenes
  // Las capacidades del proveedor son `{ value, source }` (no cadenas): hay que
  // desenvolverlas o todas las comparaciones con "unsupported" son falsas.
  const unwrap = (capabilities) => {
    const vision = capabilities?.vision;
    if (vision && typeof vision === "object") return vision.value ?? "unknown";
    return typeof vision === "string" ? vision : "unknown";
  };
  try {
    const instance = createProvider([]);
    if (typeof instance?.refreshCapabilities === "function") return unwrap(await instance.refreshCapabilities());
    if (typeof instance?.capabilities === "function") return unwrap(instance.capabilities());
    return "unknown";
  } catch {
    return "unknown";
  }
}

/** Deterministic two-tone video (blue 1s → yellow 1s); requires system ffmpeg. */
function buildTwoToneVideo(workDir) {
  const outPath = path.join(workDir, "two-tone.mp4");
  execFileSync("ffmpeg", [
    "-y", "-loglevel", "error",
    "-f", "lavfi", "-i", "color=c=blue:size=96x96:duration=1",
    "-f", "lavfi", "-i", "color=c=yellow:size=96x96:duration=1",
    "-filter_complex", "[0][1]concat=n=2:v=1[a]",
    "-map", "[a]",
    "-pix_fmt", "yuv420p",
    outPath,
  ], { timeout: 30_000 });
  return fs.readFileSync(outPath);
}

async function probeHttpJson(url, wantOk) {
  try {
    const response = await fetch(url, { signal: AbortSignal.timeout(4000) });
    if (!response.ok) return { up: false, reason: `HTTP ${response.status} from ${url}` };
    const body = await response.json().catch(() => ({}));
    return { up: wantOk(body), body };
  } catch (error) {
    return { up: false, reason: `${url} unreachable: ${String(error?.message ?? error).slice(0, 100)}` };
  }
}

/**
 * Build a video WITH real speech: supertonic-tts synthesizes the phrase,
 * ffmpeg muxes it into the two-tone clip. Requires both local services.
 */
async function buildTwoToneVideoWithSpeech({ workDir, supertonicUrl }) {
  const speech = await fetch(`${String(supertonicUrl).replace(/\/+$/, "")}/v1/audio/speech`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ model: "supertonic-3", input: "El cielo despejado es azul.", voice: "F1", response_format: "wav", speed: 1.0 }),
    signal: AbortSignal.timeout(120_000),
  });
  if (!speech.ok) throw new Error(`supertonic HTTP ${speech.status}`);
  const audioWav = Buffer.from(await speech.arrayBuffer());
  const videoBytes = buildTwoToneVideo(workDir);
  const videoPath = path.join(workDir, "video.mp4");
  const audioPath = path.join(workDir, "speech.wav");
  const outPath = path.join(workDir, "video-with-speech.mp4");
  fs.writeFileSync(videoPath, videoBytes);
  fs.writeFileSync(audioPath, audioWav);
  execFileSync("ffmpeg", [
    "-y", "-loglevel", "error",
    "-i", videoPath, "-i", audioPath,
    "-map", "0:v", "-map", "1:a",
    "-c:v", "copy", "-c:a", "aac", "-shortest",
    outPath,
  ], { timeout: 30_000 });
  return fs.readFileSync(outPath);
}

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

function loadCorpus(suite) {
  const corpusPath = path.join(ROOT, "eval", `${suite}.json`);
  if (!fs.existsSync(corpusPath)) {
    throw new Error(`suite not found: ${corpusPath}`);
  }
  const corpus = JSON.parse(fs.readFileSync(corpusPath, "utf8"));
  if (corpus.kind !== "agentkit.eval-corpus") throw new Error(`not an eval corpus: ${corpusPath}`);
  return corpus;
}

function slugify(value) {
  return String(value ?? "unknown").toLowerCase().replace(/[^a-z0-9._-]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 64) || "unknown";
}

/** Exclusive directory creation: never overwrite an existing run (§11.6). */
function createRunDirectory({ output, provider, modelSlug }) {
  const base = path.resolve(output);
  const parent = path.join(base, slugify(provider), modelSlug);
  fs.mkdirSync(parent, { recursive: true });
  for (let attempt = 0; attempt < 5; attempt += 1) {
    const runId = `${new Date().toISOString().replace(/[:.]/g, "-")}-${crypto.randomBytes(4).toString("hex")}`;
    const runDir = path.join(parent, runId);
    try {
      fs.mkdirSync(runDir); // no recursive: fails with EEXIST on collision
      return { runId, runDir };
    } catch (error) {
      if (error?.code !== "EEXIST") throw error;
    }
  }
  throw new Error("could not create a unique run directory");
}

function percentile(values, p) {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const index = Math.min(sorted.length - 1, Math.ceil((p / 100) * sorted.length) - 1);
  return sorted[Math.max(0, index)];
}

/** SHA corto del checkout, o null (paquete instalado, tarball). */
function gitSha() {
  try {
    return execFileSync("git", ["rev-parse", "--short", "HEAD"], { cwd: ROOT, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim() || null;
  } catch {
    return null;
  }
}

/**
 * Métricas por caso. Todo sale del envelope (usage, warnings, toolExecutions)
 * más las duraciones que el runner ya medía: no se inventa nada que el
 * contrato no exponga.
 */
function emptyMetrics() {
  return {
    turns: 0,
    toolCalls: 0,
    toolOk: 0,
    toolErrors: [],
    structuredErrors: 0,
    timeouts: 0,
    components: {},
    tokens: { input: 0, output: 0, reportedBy: null },
    warnings: [],
    events: {},
    latency: { turnMs: [], timeoutMs: [], toolMs: [] },
  };
}

function noteCodes(bucket, codes) {
  for (const code of codes ?? []) {
    if (!code) continue;
    if (!bucket.includes(code)) bucket.push(code);
  }
}

function safeJson(value) {
  try { return JSON.stringify(value); } catch { return String(value); }
}

/** Texto COMPLETO de la respuesta del turno (sin el recorte de 300 chars). */
function fullResponseText(envelope) {
  if (!envelope?.content) return "";
  return (envelope.content ?? [])
    .map((b) => {
      if (b.type === "text") return b.text;
      if (b.type === "question") return `[pregunta] ${b.text}`;
      if (b.type === "json") return `[json] ${safeJson(b.value)}`;
      return `[${b.type}]`;
    })
    .join("\n\n");
}

/** Resumen compacto de cada ejecución de herramienta del turno. */
function compactToolCalls(envelope) {
  return (envelope?.toolExecutions ?? []).map((t) => ({
    tool: t.tool,
    round: t.round,
    ok: t.ok,
    durationMs: t.durationMs,
    resultBytes: t.resultBytes,
    truncated: t.truncated ?? false,
    error: t.error ? { code: t.error.code, message: t.error.message ?? null } : null,
  }));
}

/**
 * ¿El turno terminó por timeout del contrato? Los tiempos de timeout NO se
 * mezclan con los de generación: si un caso muere a los 300 s, ese número es el
 * límite que pusimos nosotros, no la latencia del modelo. Mezclarlos dejaba
 * p95 ≈ timeout en todas las baselines, que es lo que pasó en la primera
 * corrida con modelos reales (300509 ms de p95 en 3 de 4 modelos).
 */
function isTimeoutTurn(envelope, error) {
  const codes = (envelope?.warnings ?? []).map((w) => w.code);
  if (codes.includes("TURN_TIMEOUT")) return true;
  const errorCode = error instanceof AgentKitError ? error.code : null;
  return errorCode === "TURN_TIMEOUT" || errorCode === "PROVIDER_TIMEOUT";
}

function accumulateMetrics(metrics, envelope, turnMs, { timedOut = false } = {}) {
  metrics.turns += 1;
  if (timedOut) {
    metrics.timeouts += 1;
    metrics.latency.timeoutMs.push(turnMs);
  } else {
    metrics.latency.turnMs.push(turnMs);
  }
  if (!envelope) return;
  const usage = envelope.usage ?? null;
  if (usage) {
    metrics.tokens.input += Number.isInteger(usage.inputTokens) ? usage.inputTokens : 0;
    metrics.tokens.output += Number.isInteger(usage.outputTokens) ? usage.outputTokens : 0;
    if (usage.reportedBy) metrics.tokens.reportedBy = usage.reportedBy;
  }
  noteCodes(metrics.warnings, (envelope.warnings ?? []).map((w) => w.code));
  for (const warning of envelope.warnings ?? []) {
    metrics.events[warning.code] = (metrics.events[warning.code] ?? 0) + (warning.count ?? 1);
  }
  // Error de DOMINIO devuelto como resultado ({error}) ≠ tool que falla: se
  // cuentan por separado para no inflar toolOk ni toolErrorRate.
  for (const block of envelope.content ?? []) {
    if (block.type === "json" && block.value && typeof block.value.error === "string") {
      metrics.structuredErrors += 1;
      metrics.events.STRUCTURED_TOOL_ERROR = (metrics.events.STRUCTURED_TOOL_ERROR ?? 0) + 1;
    }
  }
  for (const execution of envelope.toolExecutions ?? []) {
    metrics.toolCalls += 1;
    if (execution.ok) metrics.toolOk += 1;
    else noteCodes(metrics.toolErrors, [execution.error?.code ?? "TOOL_ERROR"]);
    if (Number.isFinite(execution.durationMs)) metrics.latency.toolMs.push(execution.durationMs);
  }
}

/** Suma las métricas de k repeticiones del mismo caso. */
function sumMetrics(list) {
  const out = emptyMetrics();
  for (const metrics of list) {
    if (!metrics) continue;
    out.turns += metrics.turns;
    out.toolCalls += metrics.toolCalls;
    out.toolOk += metrics.toolOk;
    out.structuredErrors += metrics.structuredErrors ?? 0;
    out.tokens.input += metrics.tokens.input;
    out.tokens.output += metrics.tokens.output;
    out.tokens.reportedBy = out.tokens.reportedBy ?? metrics.tokens.reportedBy;
    noteCodes(out.toolErrors, metrics.toolErrors);
    noteCodes(out.warnings, metrics.warnings);
    for (const [code, count] of Object.entries(metrics.events ?? {})) {
      out.events[code] = (out.events[code] ?? 0) + count;
    }
    out.timeouts += metrics.timeouts ?? 0;
    for (const [component, count] of Object.entries(metrics.components ?? {})) {
      out.components[component] = (out.components[component] ?? 0) + count;
    }
    out.latency.turnMs.push(...metrics.latency.turnMs);
    out.latency.timeoutMs.push(...(metrics.latency.timeoutMs ?? []));
    out.latency.toolMs.push(...metrics.latency.toolMs);
  }
  return out;
}

/** Vista serializable de las métricas (percentiles en vez de las muestras). */
function summarizeMetrics(metrics) {
  if (!metrics) return null;
  return {
    turns: metrics.turns,
    toolCalls: metrics.toolCalls,
    toolOk: metrics.toolOk,
    toolErrors: metrics.toolErrors,
    structuredErrors: metrics.structuredErrors ?? 0,
    timeouts: metrics.timeouts ?? 0,
    components: { ...(metrics.components ?? {}) },
    tokens: { ...metrics.tokens },
    warnings: metrics.warnings,
    events: { ...metrics.events },
    latency: {
      // latencias de generación REAL (sin turnos cortados por timeout)…
      totalMs: metrics.latency.turnMs.reduce((a, b) => a + b, 0),
      p50TurnMs: percentile(metrics.latency.turnMs, 50),
      p95TurnMs: percentile(metrics.latency.turnMs, 95),
      p50ToolMs: percentile(metrics.latency.toolMs, 50),
      p95ToolMs: percentile(metrics.latency.toolMs, 95),
      // …y aparte cuántos turnos murieron por timeout y cuánto esperamos.
      timeoutsMs: metrics.latency.timeoutMs.reduce((a, b) => a + b, 0),
    },
  };
}

/** Probe a local Ollama: availability, requested model, digest. Never downloads. */
async function probeOllama({ baseUrl, model }) {
  const base = String(baseUrl).replace(/\/+$/, "");
  try {
    const response = await fetch(`${base}/api/tags`, { signal: AbortSignal.timeout(4000) });
    if (!response.ok) return { available: false, reason: `HTTP ${response.status} from ${base}/api/tags` };
    const body = await response.json();
    const entry = (body?.models ?? []).find((m) => m.name === model || m.name === `${model}:latest` || m.model === model);
    if (!entry) {
      const names = (body?.models ?? []).map((m) => m.name).slice(0, 10).join(", ");
      return { available: false, reason: `model "${model}" not present (available: ${names || "none"})` };
    }
    return { available: true, digest: entry.digest ?? null, size: entry.size ?? null };
  } catch (error) {
    return { available: false, reason: `Ollama unreachable at ${base}: ${String(error?.message ?? error).slice(0, 120)}` };
  }
}

/** Run one corpus case against the session; returns the per-case record. */
async function runCase(casen, { createProvider, model }) {
  const started = Date.now();
  const context = { pendingMessageId: null, firstAssistantMessageId: null, concurrentError: null };
  const turnRecords = [];
  const metrics = emptyMetrics();
  const tools = await buildTools(casen.tools ?? [], {
    fakeSearch: casen.fakeSearch,
    realSearch: casen.mode === "live" ? SEARXNG_URL : null,
  });
  const flatScript = (casen.turns ?? []).flatMap((turn) => turn.providerScript ?? []);
  const provider = createProvider(flatScript);
  const agent = createAgent({
    provider,
    tools,
    permissions: casen.permissions ?? null,
    // Issue #31: menú ask_user v2 (formularios tipados) para casos que lo pidan.
    askUserForm: casen.askUserForm === true,
  });
  const session = agent.createSession({
    id: `eval-${casen.id}`,
    limits: casen.limits ?? {},
  });

  // Media fixtures that require system dependencies are skipped with a reason.
  const needsVideo = (casen.turns ?? []).some((turn) => turn.videoFixture);
  const needsSpeechVideo = (casen.turns ?? []).some((turn) => turn.videoFixture === "twoToneVideoWithSpeech");
  if (needsVideo && !FFMPEG_AVAILABLE) {
    return { skipped: true, reason: "case needs system ffmpeg (not installed)" };
  }
  const supertonicUrl = process.env.AGENTKIT_SUPERTONIC_URL ?? "http://127.0.0.1:8001";
  const whisperUrl = process.env.AGENTKIT_WHISPER_URL ?? "http://127.0.0.1:8080";
  if (needsSpeechVideo) {
    const supertonic = await probeHttpJson(`${supertonicUrl}/v1/health`, (body) => body?.status === "ok");
    if (!supertonic.up) return { skipped: true, reason: `case needs supertonic-tts (${supertonic.reason}); set AGENTKIT_SUPERTONIC_URL` };
    const whisper = await probeHttpJson(`${whisperUrl}/health`, (body) => body?.status === "UP");
    if (!whisper.up) return { skipped: true, reason: `case needs whisper-local (${whisper.reason}); set AGENTKIT_WHISPER_URL` };
  }

  for (let index = 0; index < (casen.turns ?? []).length; index += 1) {
    const turn = casen.turns[index];
    const turnMessageId = `${casen.id}-u${index + 1}`;
    let text = turn.text ?? "";
    const attachments = [];
    if (turn.imageFixture) {
      attachments.push({ kind: "image", data: buildImageFixture(turn.imageFixture), mimeType: "image/png", name: `${turn.imageFixture}.png` });
    }
    if (turn.videoFixture) {
      const { createVideoFrameExtractor, prepareVideoAttachments } = await import("../tools/media/frames/index.js");
      const withSpeech = turn.videoFixture === "twoToneVideoWithSpeech";
      const workDir = fs.mkdtempSync(path.join(os.tmpdir(), "agentkit-eval-video-"));
      try {
        let videoBytes;
        let transcriber = null;
        if (withSpeech) {
          videoBytes = await buildTwoToneVideoWithSpeech({ workDir, supertonicUrl });
          const { createWhisperLocalTranscriber } = await import("../tools/speech/whisper-local/index.js");
          transcriber = createWhisperLocalTranscriber({ baseUrl: whisperUrl, model: "base", timeoutMs: 120_000 });
        } else {
          videoBytes = buildTwoToneVideo(workDir);
        }
        const extractor = createVideoFrameExtractor({
          maxFrames: turn.extractor?.maxFrames ?? 3,
          width: turn.extractor?.width ?? 128,
          ...(withSpeech ? { transcriber } : {}),
        });
        const extracted = await extractor.extractFrames({ data: videoBytes, mimeType: "video/mp4" });
        const prepared = prepareVideoAttachments(extracted, { label: withSpeech ? "video-with-speech.mp4" : "two-tone.mp4" });
        context.transcriptText = extracted.transcript?.text ?? "";
        attachments.push(...prepared.attachments);
        text = `${text}\n\n${prepared.contextText}`;
      } finally {
        fs.rmSync(workDir, { recursive: true, force: true });
      }
    }
    const input = { messageId: turnMessageId, text, attachments };
    if (turn.replyToPendingQuestion && context.pendingMessageId) input.replyToMessageId = context.pendingMessageId;
    if (turn.quoted) input.quoted = turn.quoted;
    // Issue #31: respuestas estructuradas a un formulario pendiente.
    if (turn.answers) input.answers = turn.answers;
    context.turnMessageId = turnMessageId;

    const controller = new AbortController();
    const turnStarted = Date.now();
    const sendPromise = session.send({ ...input, signal: controller.signal });
    if (casen.cancelAfterRequest) controller.abort();

    if (casen.concurrentSecondSend) {
      // While the delayed first send is in flight, a second one must be rejected.
      try {
        await session.send({ messageId: `${turnMessageId}-b`, text: turn.text ?? "" });
      } catch (second) {
        context.concurrentError = second instanceof AgentKitError ? second.code : String(second?.message ?? "error");
      }
    }

    let envelope = null;
    let error = null;
    try {
      envelope = await sendPromise;
    } catch (caught) {
      error = caught;
    }

    if (envelope) {
      if (!context.firstAssistantMessageId && envelope.status === "completed") {
        context.firstAssistantMessageId = envelope.messageId;
      }
      if (envelope.status === "needs_input") context.pendingMessageId = envelope.messageId;
    }
    // Record what the model actually received (for prompt-level checks).
    // `calls` lo exponen los proveedores falsos; los reales (ollama/openai-compat)
    // no lo tienen y el runner no debe caerse por eso.
    const lastCall = provider.calls?.at(-1) ?? null;
    if (lastCall) {
      const userTexts = lastCall.messages.filter((m) => m.role === "user").map((m) => m.text);
      context.lastUserPromptText = userTexts.at(-1) ?? "";
      context.lastPromptAllText = lastCall.messages.map((m) => m.text ?? "").join("\n");
    }
    const timedOut = isTimeoutTurn(envelope, error);
    if (envelope || timedOut) accumulateMetrics(metrics, envelope, Date.now() - turnStarted, { timedOut });
    const failures = error
      ? [`turn ${index + 1} threw: ${error instanceof AgentKitError ? `${error.code}: ${error.message}` : String(error?.message ?? error)}`]
      : evaluateExpectations(envelope, turn.expect ?? {}, context);
    // Atribución por componente: un fallo de `transcriptMatches` es de la pata de
    // transcripción (whisper), no de la respuesta del modelo. Sin esto, un fallo
    // de STT se lee como fallo del modelo en toda la matriz.
    for (const failure of failures) {
      const component = /^transcript/.test(failure) ? "stt" : /^toolCalls|^noToolCalls|^jsonErrorBlocks/.test(failure) ? "tools" : "chat";
      metrics.components ??= {};
      metrics.components[component] = (metrics.components[component] ?? 0) + 1;
    }
    // Log detallado: se guarda lo que se ENVIÓ (prompt del turno, adjuntos) y lo
    // que el modelo DEVOLVIÓ (respuesta completa, llamadas a herramientas), para
    // poder auditar la corrida después sin volver a gastar CPU.
    turnRecords.push({
      turn: index + 1,
      status: envelope?.status ?? (error instanceof AgentKitError ? error.code : "threw"),
      warnings: envelope?.warnings.map((w) => w.code) ?? [],
      textPreview: (envelope?.content.map((b) => (b.type === "text" ? b.text : b.type === "question" ? `[pregunta] ${b.text}` : `[${b.type}]`)).join(" ") ?? "").slice(0, 300),
      prompt: input.text,
      attachments: attachments.map((a) => ({ kind: a.kind, mimeType: a.mimeType, name: a.name ?? null, sizeBytes: a.sizeBytes ?? null })),
      response: fullResponseText(envelope),
      toolCalls: compactToolCalls(envelope),
      durationMs: Date.now() - turnStarted,
      failures,
    });
    if (error && !casen.concurrentSecondSend) break;
  }

  const allFailures = turnRecords.flatMap((r) => r.failures);
  return {
    id: casen.id,
    family: casen.family,
    language: casen.language ?? "unknown",
    mode: casen.mode,
    ok: allFailures.length === 0 && turnRecords.length === (casen.turns ?? []).length,
    failures: allFailures,
    turns: turnRecords,
    durationMs: Date.now() - started,
    metrics,
  };
}

function writeSummary(runDir, { corpus, provider, model, records, skipped, digest }) {
  const passed = records.filter((r) => r.ok);
  const failed = records.filter((r) => !r.ok);
  const durations = records.map((r) => r.durationMs);
  const byFamily = {};
  for (const record of records) {
    byFamily[record.family] ??= { pass: 0, fail: 0 };
    byFamily[record.family][record.ok ? "pass" : "fail"] += 1;
  }
  const lines = [];
  lines.push(`# Evaluación — ${corpus.name} (${corpus.version})`);
  lines.push("");
  lines.push(`- Proveedor/modelo: **${provider}/${model}**${digest ? ` (digest ${digest.slice(0, 12)}…)` : ""}`);
  lines.push(`- Casos: ${passed.length} pass · ${failed.length} fail · ${skipped.length} skipped`);
  lines.push(`- Duración: p50 ${percentile(durations, 50) ?? "-"} ms · p95 ${percentile(durations, 95) ?? "-"} ms`);
  lines.push("");
  lines.push("| Familia | pass | fail |");
  lines.push("|---|---|---|");
  for (const [family, counts] of Object.entries(byFamily)) {
    lines.push(`| ${family} | ${counts.pass} | ${counts.fail} |`);
  }
  if (failed.length > 0) {
    lines.push("");
    lines.push("## Fallos");
    for (const record of failed) {
      lines.push(`- **${record.id}**: ${record.failures.join(" · ")}`);
    }
  }
  if (skipped.length > 0) {
    lines.push("");
    lines.push("## Omitidos (con motivo)");
    for (const skip of skipped) {
      lines.push(`- **${skip.id}**: ${skip.reason}`);
    }
  }
  lines.push("");
  lines.push("Nota: los casos offline prueban la mecánica del harness con providers scripted;");
  lines.push("no demuestran que un modelo real sepa usar herramientas (v2 §10). Ninguna cifra");
  lines.push("de este reporte implica ausencia de alucinaciones.");
  fs.writeFileSync(path.join(runDir, "summary.md"), lines.join("\n"), "utf8");
  return { passed: passed.length, failed: failed.length, byFamily, p50: percentile(durations, 50), p95: percentile(durations, 95) };
}

/**
 * `metrics.json`: el agregado numérico de la corrida. Es lo que leen
 * `baseline.mjs` (para escribir la baseline) y `compare.mjs
 * --fail-on-regression` (para decidir si algo empeoró).
 */
function writeMetrics(runDir, { corpus, provider, model, digest, harness, records, skipped, runId }) {
  const byFamily = {};
  for (const record of records) {
    const family = record.family ?? "unknown";
    byFamily[family] ??= { cases: 0, pass: 0, fail: 0, tokens: { input: 0, output: 0 }, toolCalls: 0, toolOk: 0, timeouts: 0, durations: [], timedOutDurations: [] };
    const bucket = byFamily[family];
    bucket.cases += 1;
    bucket[record.ok ? "pass" : "fail"] += 1;
    bucket.tokens.input += record.metrics?.tokens?.input ?? 0;
    bucket.tokens.output += record.metrics?.tokens?.output ?? 0;
    bucket.toolCalls += record.metrics?.toolCalls ?? 0;
    bucket.toolOk += record.metrics?.toolOk ?? 0;
    bucket.timeouts = (bucket.timeouts ?? 0) + (record.metrics?.timeouts ?? 0);
    // Un caso cortado por timeout mide NUESTRO límite, no la latencia del
    // modelo: entra en `timeouts`, no en los percentiles.
    if ((record.metrics?.timeouts ?? 0) === 0) bucket.durations.push(record.durationMs ?? 0);
    else bucket.timedOutDurations.push(record.durationMs ?? 0);
  }
  for (const bucket of Object.values(byFamily)) {
    bucket.passRate = bucket.cases === 0 ? null : Number((bucket.pass / bucket.cases).toFixed(4));
    bucket.p50Ms = percentile(bucket.durations, 50);
    bucket.p95Ms = percentile(bucket.durations, 95);
    bucket.p95WithTimeoutsMs = percentile([...bucket.durations, ...bucket.timedOutDurations], 95);
    delete bucket.durations;
    delete bucket.timedOutDurations;
  }
  // Igual a nivel de corrida: los casos con timeout no contaminan p50/p95.
  const timedOutRecords = records.filter((r) => (r.metrics?.timeouts ?? 0) > 0);
  const durations = records.filter((r) => (r.metrics?.timeouts ?? 0) === 0).map((r) => r.durationMs ?? 0);
  const durationsWithTimeouts = records.map((r) => r.durationMs ?? 0);
  const tokens = records.reduce((acc, r) => ({
    input: acc.input + (r.metrics?.tokens?.input ?? 0),
    output: acc.output + (r.metrics?.tokens?.output ?? 0),
  }), { input: 0, output: 0 });
  const toolCalls = records.reduce((a, r) => a + (r.metrics?.toolCalls ?? 0), 0);
  const toolOk = records.reduce((a, r) => a + (r.metrics?.toolOk ?? 0), 0);
  const doc = {
    kind: "agentkit.eval-metrics",
    version: 1,
    runId,
    generatedAt: new Date().toISOString(),
    harness,
    runner: { suite: corpus.name, corpusVersion: corpus.version },
    provider: { id: provider, model, ...(digest ? { digest } : {}) },
    // Qué había disponible cuando se corrió: sin esto, dos corridas del mismo
    // modelo y corpus no son comparables si una tenía SearXNG/STT y la otra no.
    environment: harness.environment ?? null,
    executed: records.map((r) => r.id),
    skippedReasons: skipped,
    totals: {
      // `cases` son los EJECUTADOS: el denominador de passRate. Dos corridas con
      // distinto `cases` no son comparables por passRate (pasó con las baselines
      // de core.v2: 9 casos con SearXNG apagado, 11 con él encendido).
      cases: records.length,
      pass: records.filter((r) => r.ok).length,
      fail: records.filter((r) => !r.ok).length,
      skipped: skipped.length,
      passRate: records.length === 0 ? null : Number((records.filter((r) => r.ok).length / records.length).toFixed(4)),
      timeouts: records.reduce((a, r) => a + (r.metrics?.timeouts ?? 0), 0),
      timedOutCases: timedOutRecords.length,
      p50Ms: percentile(durations, 50),
      p95Ms: percentile(durations, 95),
      p95WithTimeoutsMs: percentile(durationsWithTimeouts, 95),
      tokens,
      toolCalls,
      toolOk,
      toolErrorRate: toolCalls === 0 ? null : Number(((toolCalls - toolOk) / toolCalls).toFixed(4)),
    },
    byFamily,
    cases: records.map((record) => ({
      id: record.id,
      family: record.family,
      ok: record.ok,
      passRate: record.passRate ?? (record.ok ? 1 : 0),
      repeat: record.repeat ?? 1,
      failures: record.failures ?? [],
      metrics: summarizeMetrics(record.metrics),
    })),
    skipped,
  };
  fs.writeFileSync(path.join(runDir, "metrics.json"), JSON.stringify(doc, null, 2), "utf8");
  return doc;
}

/**
 * `insights.md`: las NOVEDADES frente a la baseline commiteada. Es el puente
 * entre "el eval corrió" y "qué tocar del harness": warnings que antes no
 * aparecían, tools que antes no fallaban, casos que cambiaron de estado.
 */
function writeInsights(runDir, { corpus, metricsDoc, baselinesDir, modelSlug }) {
  const baselinePath = path.join(baselinesDir, modelSlug, `${corpus.name}.json`);
  const lines = [`# Novedades — ${corpus.name} (${metricsDoc.provider.model})`, ""];
  const current = new Map(metricsDoc.cases.map((c) => [c.id, c]));
  const currentWarnings = new Set(metricsDoc.cases.flatMap((c) => c.metrics?.warnings ?? []));
  const currentToolErrors = new Set(metricsDoc.cases.flatMap((c) => c.metrics?.toolErrors ?? []));

  if (!fs.existsSync(baselinePath)) {
    lines.push(`Sin baseline en \`${path.relative(ROOT, baselinePath)}\`: esta corrida es la referencia.`, "");
    lines.push("## Fallos de esta corrida");
    const failed = metricsDoc.cases.filter((c) => !c.ok);
    lines.push(...(failed.length === 0 ? ["- ninguno"] : failed.map((c) => `- **${c.id}**: ${c.failures.join(" · ") || "passRate < 1"}`)));
    lines.push("", "## Señales observadas");
    lines.push(`- warnings: ${[...currentWarnings].join(", ") || "ninguno"}`);
    lines.push(`- errores de tool: ${[...currentToolErrors].join(", ") || "ninguno"}`);
    lines.push("", "_Para fijar esta corrida como baseline: `node scripts/baseline.mjs <runDir>`._");
  } else {
    const baseline = JSON.parse(fs.readFileSync(baselinePath, "utf8"));
    const baseCases = new Map((baseline.cases ?? []).map((c) => [c.id, c]));
    const baseWarnings = new Set(baseline.signals?.warnings ?? []);
    const baseToolErrors = new Set(baseline.signals?.toolErrors ?? []);

    const regressions = [];
    const recoveries = [];
    const appeared = [];
    for (const [id, casen] of current) {
      const base = baseCases.get(id);
      if (!base) { appeared.push(id); continue; }
      if (base.ok && !casen.ok) regressions.push(`${id} (pass → fail: ${casen.failures.join(" · ") || "passRate < 1"})`);
      if (!base.ok && casen.ok) recoveries.push(id);
    }
    const newWarnings = [...currentWarnings].filter((code) => !baseWarnings.has(code));
    const newToolErrors = [...currentToolErrors].filter((code) => !baseToolErrors.has(code));

    lines.push(`Baseline: \`${path.relative(ROOT, baselinePath)}\` (${baseline.generatedAt ?? "sin fecha"}, gitSha ${baseline.harness?.gitSha ?? "?"}).`, "");
    lines.push("## Regresiones");
    lines.push(...(regressions.length === 0 ? ["- ninguna"] : regressions.map((r) => `- ${r}`)));
    lines.push("", "## Recuperados");
    lines.push(...(recoveries.length === 0 ? ["- ninguno"] : recoveries.map((r) => `- ${r}`)));
    lines.push("", "## Señales nuevas (no estaban en la baseline)");
    lines.push(`- warnings: ${newWarnings.join(", ") || "ninguno"}`);
    lines.push(`- errores de tool: ${newToolErrors.join(", ") || "ninguno"}`);
    if (appeared.length > 0) {
      lines.push("", "## Casos sin baseline");
      lines.push(...appeared.map((id) => `- ${id}`));
    }
    const basePassRate = baseline.totals?.passRate;
    if (Number.isFinite(basePassRate) && Number.isFinite(metricsDoc.totals.passRate)) {
      const delta = (metricsDoc.totals.passRate - basePassRate) * 100;
      lines.push("", `## Delta global`, `- passRate ${(basePassRate * 100).toFixed(1)}% → ${(metricsDoc.totals.passRate * 100).toFixed(1)}% (${delta >= 0 ? "+" : ""}${delta.toFixed(1)} pp)`);
    }
  }
  fs.writeFileSync(path.join(runDir, "insights.md"), lines.join("\n"), "utf8");
}

/**
 * `transcript.md`: el log detallado de la corrida, turno a turno. Guarda lo que
 * se envió (prompt y adjuntos), lo que devolvió el modelo (respuesta completa,
 * no un recorte) y las herramientas que ejecutó, más métricas, avisos y fallos.
 * Con --repeat > 1 volca cada pasada. Pensado para auditar una corrida después
 * sin gastar CPU otra vez y para localizar si un fallo es del modelo, de la
 * herramienta o del harness.
 */
function writeTranscript(runDir, { corpus, provider, model, digest, harness, runId, records, skipped }) {
  const lines = [];
  lines.push(`# Transcripción detallada — ${corpus.name} v${corpus.version}`);
  lines.push("");
  lines.push(`- Proveedor/modelo: **${provider}/${model}**${digest ? ` (digest ${digest.slice(0, 12)}…)` : ""}`);
  lines.push(`- runId: \`${runId}\``);
  lines.push(`- gitSha: ${harness?.gitSha ?? "?"} · node ${harness?.node ?? "?"} · ${harness?.platform ?? "?"} · repeat ${harness?.repeat ?? 1}${harness?.searxng ? " · SearXNG activo" : ""}`);
  lines.push(`- Casos: ${records.length} ejecutados · ${skipped.length} omitidos`);
  lines.push("");
  lines.push("---");
  lines.push("");

  const caseHeader = (record, attemptLabel) => {
    const state = record.ok ? "PASS" : `FAIL${record.failures?.length ? ` (${record.failures.length})` : ""}`;
    lines.push(`## ${record.id} — ${state}${attemptLabel ? ` · ${attemptLabel}` : ""}`);
    lines.push(`familia=${record.family} idioma=${record.language} modo=${record.mode} duración=${record.durationMs} ms`);
  };

  const turnBlock = (turn) => {
    lines.push("");
    lines.push(`### Turno ${turn.turn} — ${turn.status} (${turn.durationMs} ms)`);
    if (turn.attachments?.length) {
      lines.push(`Adjuntos: ${turn.attachments.map((a) => `${a.name ?? "?"} (${a.mimeType}${a.sizeBytes ? `, ${a.sizeBytes} B` : ""})`).join(", ")}`);
    }
    lines.push("");
    lines.push("**Enviado:**");
    lines.push("```");
    lines.push(turn.prompt ?? "");
    lines.push("```");
    if (turn.toolCalls?.length) {
      lines.push("");
      lines.push("| # | Herramienta | ok | ms | bytes | error |");
      lines.push("|---|---|---|---|---|---|");
      turn.toolCalls.forEach((t, i) => {
        lines.push(`| ${i + 1} | ${t.tool}${t.round != null ? ` (ronda ${t.round})` : ""} | ${t.ok ? "sí" : "no"} | ${t.durationMs ?? "-"} | ${t.resultBytes ?? "-"} | ${t.error ? `${t.error.code}${t.error.message ? `: ${t.error.message}` : ""}` : "-"} |`);
      });
    }
    lines.push("");
    lines.push("**Recibido:**");
    lines.push("```");
    lines.push(turn.response === "" ? "(sin contenido)" : turn.response);
    lines.push("```");
    const extras = [];
    if (turn.warnings?.length) extras.push(`avisos: ${turn.warnings.join(", ")}`);
    if (turn.failures?.length) extras.push(`fallos: ${turn.failures.join(" · ")}`);
    if (extras.length) {
      lines.push("");
      lines.push(`> ${extras.join(" · ")}`);
    }
  };

  for (const record of records) {
    const attempts = Array.isArray(record.runs) && record.runs.length > 0 ? record.runs : [record];
    attempts.forEach((attempt, index) => {
      caseHeader(attempt, attempts.length > 1 ? `pasada ${index + 1}/${attempts.length}${attempt.attempt ? ` (attempt ${attempt.attempt})` : ""}` : "");
      if (record.failures?.length && attempt === attempts[0]) {
        lines.push("");
        lines.push(`Fallos del caso: ${record.failures.join(" · ")}`);
      }
      for (const turn of attempt.turns ?? []) turnBlock(turn);
      lines.push("");
      lines.push("---");
      lines.push("");
    });
  }

  if (skipped.length > 0) {
    lines.push("## Omitidos (con motivo)");
    lines.push("");
    for (const skip of skipped) {
      lines.push(`- **${skip.id}**: ${skip.reason}`);
    }
    lines.push("");
  }

  fs.writeFileSync(path.join(runDir, "transcript.md"), lines.join("\n"), "utf8");
}

async function main() {
  const { values } = parseArgs({
    options: {
      provider: { type: "string", default: "scripted" },
      model: { type: "string", default: "scripted-v1" },
      suite: { type: "string", default: "core.v1" },
      output: { type: "string", default: "results" },
      case: { type: "string" },
      "ollama-url": { type: "string", default: "http://127.0.0.1:11434" },
      searxng: { type: "string" },
      repeat: { type: "string", default: "1" },
      "baselines-dir": { type: "string", default: path.join(ROOT, "eval", "baselines") },
      "list-cases": { type: "boolean", default: false },
    },
  });

  if (values.searxng) SEARXNG_URL = values.searxng;
  const repeat = Math.max(1, Math.min(20, Number.parseInt(values.repeat, 10) || 1));
  const corpus = loadCorpus(values.suite);
  if (values["list-cases"]) {
    for (const casen of corpus.cases) {
      console.log(`${casen.id.padEnd(40)} ${casen.family.padEnd(14)} ${casen.language} ${casen.mode}`);
    }
    return;
  }

  let cases = corpus.cases;
  if (values.case) cases = cases.filter((c) => c.id === values.case || c.family === values.case);
  const wantedMode = values.provider === "scripted" ? "offline" : "live";
  const candidates = cases.filter((c) => c.mode === wantedMode || c.mode === "both");
  const skipped = cases
    .filter((c) => !candidates.includes(c))
    .map((c) => ({ id: c.id, reason: `case mode is "${c.mode}", runner provider is ${values.provider}` }));
  // `requires` declarado en el corpus, en dos fases: primero lo que depende del
  // ENTORNO (ffmpeg, SearXNG, STT, TTS) y, una vez creado el proveedor, lo que
  // depende del MODELO (vision). Un caso que no se puede correr se omite con
  // motivo; nunca se cuenta como fallo del modelo.
  let runnable = [];
  for (const casen of candidates) {
    const missing = (casen.requires ?? []).filter((requirement) => ENV_REQUIREMENTS.has(requirement) && !hasRequirement(requirement));
    if (missing.length > 0) {
      skipped.push({ id: casen.id, reason: `missing requirement(s): ${missing.join(", ")}` });
      continue;
    }
    runnable.push(casen);
  }

  let createProvider;
  let digest = null;
  let modelCapabilities = null;
  if (values.provider === "scripted") {
    // A FRESH scripted provider per case: each case owns its script.
    createProvider = (flatScript) => createScriptedProvider({ script: flatScript, model: values.model });
  } else if (values.provider === "ollama") {
    const probe = await probeOllama({ baseUrl: values["ollama-url"], model: values.model });
    if (!probe.available) {
      console.error(`[skip] Ollama/model unavailable: ${probe.reason}`);
      console.error("[skip] No models were downloaded and nothing was sent to remote providers (v2 §11.6).");
      skipped.forEach((s) => console.error(`[skip] ${s.id}: ${s.reason}`));
      process.exitCode = 2;
      return;
    }
    digest = probe.digest;
    const shared = createOllamaProvider({ baseUrl: values["ollama-url"], model: values.model });
    createProvider = () => shared; // live: the real provider, no script
  } else {
    throw new Error(`unknown provider "${values.provider}" (use scripted | ollama)`);
  }

  // Fase 2 de `requires`: capacidades del modelo. Casos que piden visión en un
  // modelo que no ve se OMITEN con motivo (antes se anotaban como fallos).
  modelCapabilities = { vision: await resolveVisionCapability({ provider: values.provider, createProvider }) };
  const missingVision = modelCapabilities.vision === "unsupported";
  if (missingVision) {
    for (const casen of runnable.filter((c) => (c.requires ?? []).some((r) => MODEL_REQUIREMENTS.has(r)))) {
      skipped.push({ id: casen.id, reason: "model has no vision support (capabilities.vision=unsupported)" });
    }
    runnable = runnable.filter((casen) => !(casen.requires ?? []).some((r) => MODEL_REQUIREMENTS.has(r)));
  }

  const environment = {
    ffmpeg: FFMPEG_AVAILABLE,
    searxng: Boolean(SEARXNG_URL),
    stt: Boolean(process.env.AGENTKIT_WHISPER_URL),
    tts: Boolean(process.env.AGENTKIT_SUPERTONIC_URL),
    vision: modelCapabilities.vision,
  };

  const { runId, runDir } = createRunDirectory({ output: values.output, provider: values.provider, modelSlug: slugify(values.model) });
  const packageJson = JSON.parse(fs.readFileSync(path.join(ROOT, "package.json"), "utf8"));

  const records = [];
  for (const casen of runnable) {
    process.stdout.write(`[run] ${casen.id}${repeat > 1 ? ` ×${repeat}` : ""} … `);
    const runs = [];
    let skipReason = null;
    for (let pass = 0; pass < repeat; pass += 1) {
      const attempt = await runCase(casen, { createProvider, model: values.model });
      if (attempt.skipped) { skipReason = attempt.reason; break; }
      attempt.attempt = pass + 1;
      runs.push(attempt);
    }
    if (skipReason || runs.length === 0) {
      skipped.push({ id: casen.id, reason: skipReason ?? "no repetition ran" });
      console.log(`skipped (${skipReason})`);
      continue;
    }
    // Con --repeat k el caso pasa solo si pasan TODAS: un passRate < 1 es una
    // señal (varianza), no un aprobado con matrícula.
    const record = {
      ...runs[0],
      ok: runs.every((run) => run.ok),
      repeat: runs.length,
      passRate: runs.filter((run) => run.ok).length / runs.length,
      metrics: sumMetrics(runs.map((run) => run.metrics)),
      ...(repeat > 1 ? { runs } : {}),
    };
    record.manifestRef = { corpus: corpus.name, corpusVersion: corpus.version };
    records.push(record);
    fs.mkdirSync(path.join(runDir, "cases"), { recursive: true });
    fs.writeFileSync(path.join(runDir, "cases", `${slugify(casen.id)}.json`), JSON.stringify(record, null, 2), "utf8");
    console.log(record.ok ? "pass" : `FAIL (${record.failures.length})${record.passRate < 1 ? ` · passRate ${(record.passRate * 100).toFixed(0)}%` : ""}`);
    if (!record.ok && record.failures.length === 0) console.log(`      sin fallos registrados pero passRate ${record.passRate}`);
  }

  // Bloque de atribución: sin esto una mejora no se puede achacar al harness ni
  // descartar que venga de otra config.
  const harness = {
    name: packageJson.name,
    version: packageJson.version,
    gitSha: gitSha(),
    node: process.version,
    platform: `${process.platform}/${process.arch}`,
    cpus: os.cpus()?.length ?? null,
    repeat,
    tools: [...new Set(runnable.flatMap((c) => c.tools ?? []))].sort(),
    limits: runnable.reduce((acc, c) => ({ ...acc, ...(c.limits ?? {}) }), {}),
    searxng: Boolean(SEARXNG_URL),
    // Bloque de comparabilidad: si cambia, dos corridas del mismo modelo no se
    // pueden comparar por passRate sin más (el denominador cambia).
    environment,
  };
  const manifest = {
    kind: "agentkit.eval-run",
    version: 1,
    runId,
    startedAt: new Date().toISOString(),
    harness,
    runner: { suite: corpus.name, corpusVersion: corpus.version },
    provider: { id: values.provider, model: values.model, ...(digest ? { digest } : {}) },
    configuration: { suite: values.suite, node: process.version, repeat },
    cases: records.map((r) => ({ id: r.id, ok: r.ok, family: r.family, passRate: r.passRate ?? (r.ok ? 1 : 0) })),
    skipped,
  };
  fs.writeFileSync(path.join(runDir, "manifest.json"), JSON.stringify(manifest, null, 2), "utf8");
  const totals = writeSummary(runDir, { corpus, provider: values.provider, model: values.model, records, skipped, digest });
  const metricsDoc = writeMetrics(runDir, { corpus, provider: values.provider, model: values.model, digest, harness, records, skipped, runId });
  writeInsights(runDir, { corpus, metricsDoc, baselinesDir: values["baselines-dir"], modelSlug: slugify(values.model) });
  writeTranscript(runDir, { corpus, provider: values.provider, model: values.model, digest, harness, runId, records, skipped });
  console.log(`\n[done] ${runDir}`);
  console.log(`[done] ${totals.passed} pass · ${totals.failed} fail · ${skipped.length} skipped → summary.md`);
  if (totals.failed > 0) process.exitCode = 1;
}

main().catch((error) => {
  console.error(`[error] ${error?.stack ?? error}`);
  process.exitCode = 1;
});
