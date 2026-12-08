#!/usr/bin/env node
/**
 * eval-live.mjs — Batería de pruebas en vivo contra un modelo Ollama local.
 *
 * Ejecuta 6 casos obligatorios y guarda los artefactos generados (código,
 * HTML, etc.) en disco para revisión manual. Un modelo a la vez para no
 * saturar la máquina (i3, 7,5 GB RAM, sin GPU).
 *
 * Casos:
 *  1. matematicas — operaciones aritméticas en texto (usa calculator)
 *  2. busqueda-web — info actual que requiere web_search + fetch_page (SearXNG)
 *  3. imagen — describir una imagen de prueba (requiere visión)
 *  4. video — describir un video de prueba (frames + audio, requiere visión/STT)
 *  5. codigo-100lineas — generar un programa de ≥100 líneas (guardar en disco)
 *  6. landing-page — HTML+CSS+JS en un archivo (guardar en disco)
 *
 * Uso:
 *   node scripts/eval-live.mjs --model qwen3.5:0.8b --provider ollama
 *   node scripts/eval-live.mjs --model qwen3.5:4b --provider ollama
 *
 * Requisitos: Ollama arriba, SearXNG en :8888 para el caso 2.
 */
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { execFileSync } from "node:child_process";
import crypto from "node:crypto";
import { parseArgs } from "node:util";
import { fileURLToPath } from "node:url";

import { createAgent } from "../src/core/session.js";
import { createOllamaProvider } from "../src/providers/ollama.js";
import { detectOllamaCapabilities } from "../src/providers/capabilities.js";
import { resolveModelProfile, mergeOptions } from "../src/providers/model-profile.js";
import { createCalculatorTool } from "../tools/calculator/index.js";
import { createWebSearchTool, searxngSearch } from "../tools/web-search/index.js";
import { createFetchPageTool } from "../tools/web-fetch/index.js";
import { createCreateFileTool } from "../tools/create-file/index.js";
import { createVideoFrameExtractor, prepareVideoAttachments } from "../tools/media/frames/index.js";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

/** Default system prompt: generic guidance that improves model responses. */
const DEFAULT_SYSTEM_PROMPT =
  "You are a helpful, honest, and precise assistant. Follow these rules:\n" +
  "1. If you need current or external information not in your knowledge, use available tools (such as web_search and fetch_page) and always cite the source URL.\n" +
  "2. When you use a tool, wait for its result, then respond with the information obtained clearly and completely.\n" +
  "3. Do not invent data or cite sources you have not consulted. If you don't know something, say you don't know.\n" +
  "4. When generating code or files, provide complete code ready to use.\n" +
  "5. Respond in the same language as the user.\n";

function slugify(value) {
  return String(value ?? "unknown")
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 64) || "unknown";
}

function percentile(values, p) {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const index = Math.min(sorted.length - 1, Math.ceil((p / 100) * sorted.length) - 1);
  return sorted[Math.max(0, index)];
}

/** Genera una imagen PNG de prueba (dos colores, sin dependencias). */
function makeTestImage(workDir) {
  const png = Buffer.from(
    "89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c489" +
      "0000000d4944415478da63fcffff3f030005fe02fea72d3f140000000049454e44ae426082",
    "hex",
  );
  const p = path.join(workDir, "test-image.png");
  fs.writeFileSync(p, png);
  return { path: p, mime: "image/png", data: png };
}

/** Genera un video MP4 de prueba (azul → amarillo, 2s) con ffmpeg. */
function makeTestVideo(workDir) {
  const out = path.join(workDir, "test-video.mp4");
  execFileSync("ffmpeg", [
    "-y", "-loglevel", "error",
    "-f", "lavfi", "-i", "color=c=blue:size=128x128:duration=1",
    "-f", "lavfi", "-i", "color=c=yellow:size=128x128:duration=1",
    "-filter_complex", "[0][1]concat=n=2:v=1[a]",
    "-map", "[a]",
    "-pix_fmt", "yuv420p",
    out,
  ], { timeout: 30_000 });
  const data = fs.readFileSync(out);
  return { path: out, mime: "video/mp4", data };
}

/** Crea herramientas para una sesión (según el caso). */
async function buildToolsForCase(caseId, { searxngUrl }) {
  const tools = [createCalculatorTool(), createCreateFileTool()];
  if (caseId === "busqueda-web" || caseId === "matematicas") {
    tools.push(createWebSearchTool({ search: (input) => searxngSearch({ baseUrl: searxngUrl, ...input }) }));
    tools.push(createFetchPageTool());
  }
  return tools;
}

/** Número máximo de turnos de seguimiento automático por caso. */
const MAX_TURNS_PER_CASE = 3;

/** Mensaje de seguimiento automático cuando el modelo necesita continuar. */
const FOLLOW_UP_PROMPT =
  "Continúa y proporciona la respuesta final completa basada en los resultados " +
  "de las herramientas anteriores. No dejes la respuesta a medias.";

/** Ejecuta un caso contra una sesión nueva con soporte de múltiples turnos. */
async function runCase(caseId, { provider, model, searxngUrl, artifactsDir, systemPrompt = DEFAULT_SYSTEM_PROMPT }) {
  const tools = await buildToolsForCase(caseId, { searxngUrl });
  const agent = createAgent({ provider, tools });
  const session = agent.createSession({
    id: `live-${caseId}-${crypto.randomBytes(3).toString("hex")}`,
    limits: { maxToolRounds: 6, timeoutMs: 600_000 },
    system: systemPrompt,
  });

  const started = Date.now();
  let textPrompt = "";
  let attachments = [];

  switch (caseId) {
    case "matematicas":
      textPrompt =
        "Calcula el resultado exacto de: (2457 * 8392) + (156432 / 789) - 3456 * 12. " +
        "Usa la herramienta calculator para cada operación y dame el resultado final.";
      break;
    case "busqueda-web":
      textPrompt =
        "Busca en internet y confirma en nodejs.org: ¿cuál es la versión Active LTS actual de Node.js? " +
        "Cita la URL fuente. Usa web_search y luego fetch_page para leer la página.";
      break;
    case "imagen": {
      const workDir = fs.mkdtempSync(path.join(os.tmpdir(), "agentkit-live-img-"));
      const img = makeTestImage(workDir);
      attachments.push({ kind: "image", data: img.data, mimeType: img.mime, name: "test-image.png" });
      textPrompt =
        "Describe qué ves en esta imagen adjunta. ¿Qué colores predominan y qué contiene?";
      break;
    }
    case "video": {
      const workDir = fs.mkdtempSync(path.join(os.tmpdir(), "agentkit-live-vid-"));
      const vid = makeTestVideo(workDir);
      const extractor = createVideoFrameExtractor({ maxFrames: 4, width: 128 });
      const extracted = await extractor.extractFrames({ data: vid.data, mimeType: vid.mime });
      const { attachments: frameAttachments, contextText } = prepareVideoAttachments(extracted, { label: "test-video.mp4" });
      attachments.push(...frameAttachments);
      textPrompt =
        contextText +
        "\n\nDescribe qué ocurre en este video basado en los fotogramas adjuntos. ¿Qué colores ves y cómo cambian a lo largo del tiempo?";
      break;
    }
    case "codigo-100lineas":
      textPrompt =
        "Escribe un programa completo en Python de al menos 100 líneas que implemente un " +
        "gestor de inventario de productos con CLI. Debe incluir: agregar producto, listar, " +
        "buscar, actualizar stock y salir. Usa funciones, manejo de errores y comentarios. " +
        "Devuelve el código completo listo para guardar en un archivo .py.";
      break;
    case "landing-page":
      textPrompt =
        "Genera un archivo HTML único de una landing page para una cafetería llamada " +
        "\"Aroma Café\". Incluye CSS embebido (estilos modernos, responsive) y JavaScript " +
        "embebido (menú móvil, formulario de contacto con validación). Todo en un solo " +
        "archivo .html listo para abrir en el navegador. Devuelve el código completo.";
      break;
    default:
      throw new Error(`caso desconocido: ${caseId}`);
  }

  // Bucle de múltiples turnos: el modelo puede necesitar varios turnos para
  // completar tareas largas (código, landing page, búsqueda con fetch_page).
  let envelope = null;
  let turnCount = 0;
  let needsFollowUp = true;

  while (needsFollowUp && turnCount < MAX_TURNS_PER_CASE) {
    turnCount += 1;
    const turnStarted = Date.now();

    if (turnCount === 1) {
      // Primer turno: el prompt del caso.
      envelope = await session.send({
        messageId: `live-u-${caseId}-t${turnCount}`,
        text: textPrompt,
        attachments,
      });
    } else {
      // Turnos de seguimiento: pedir al modelo que continúe y termine.
      envelope = await session.send({
        messageId: `live-u-${caseId}-t${turnCount}`,
        text: FOLLOW_UP_PROMPT,
        replyToMessageId: envelope.messageId,
      });
    }

    // Decidir si hacer otro turno de seguimiento.
    const hasToolOk = envelope.toolExecutions.some((t) => t.ok);
    const hasText = envelope.content.some((b) => b.type === "text" && b.text.trim().length > 20);
    const isError = envelope.status === "failed" || envelope.status === "cancelled";
    const needsInput = envelope.status === "needs_input";

    needsFollowUp = !isError && !needsInput && hasToolOk && !hasText;
  }

  const durationMs = Date.now() - started;

  // Guardar artefactos de respuesta en disco (código, HTML, etc.).
  const savedFiles = [];
  if (envelope) {
    for (const block of envelope.content) {
      if (block.type === "artifact" && block.transfer.mode === "inline") {
        const ext = path.extname(block.filename) || ".txt";
        const safeName = `${caseId}-${block.artifactId}${ext}`;
        const target = path.join(artifactsDir, safeName);
        const bytes = Buffer.from(block.content, "base64");
        fs.writeFileSync(target, bytes);
        savedFiles.push({ filename: block.filename, savedAs: safeName, sizeBytes: block.sizeBytes, path: target });
      } else if (block.type === "text" && (caseId === "codigo-100lineas" || caseId === "landing-page")) {
        // También guardar respuestas de texto plano como archivo de referencia.
        const ext = caseId === "landing-page" ? ".html" : ".py";
        const safeName = `${caseId}-response${ext}`;
        const target = path.join(artifactsDir, safeName);
        fs.writeFileSync(target, block.text, "utf8");
        savedFiles.push({ filename: `text-${safeName}`, savedAs: safeName, sizeBytes: Buffer.byteLength(block.text, "utf8"), path: target });
      }
    }
  }

  // Contar líneas de código generado (para el caso 5).
  let codeLines = 0;
  for (const f of savedFiles) {
    if (f.savedAs.endsWith(".py")) {
      codeLines = fs.readFileSync(f.path, "utf8").split("\n").length;
    }
  }

  return {
    caseId,
    status: envelope ? envelope.status : "error",
    durationMs,
    turns: turnCount,
    warnings: envelope ? envelope.warnings.map((w) => w.code) : [],
    toolExecutions: envelope ? envelope.toolExecutions.map((t) => ({ tool: t.tool, ok: t.ok, code: t.error?.code, durationMs: t.durationMs })) : [],
    savedFiles,
    codeLines,
    hasText: envelope ? envelope.content.some((b) => b.type === "text") : false,
    error: envelope ? envelope.error : null,
  };
}

function numArg(value) {
  if (value === undefined || value === null || value === "") return undefined;
  const n = Number(value);
  return Number.isFinite(n) ? n : undefined;
}

async function main() {
  const { values } = parseArgs({
    options: {
      model: { type: "string", default: "qwen3.5:0.8b" },
      provider: { type: "string", default: "ollama" },
      "ollama-url": { type: "string", default: "http://127.0.0.1:11434" },
      searxng: { type: "string", default: "http://127.0.0.1:8888" },
      output: { type: "string", default: "results" },
      "system-prompt": { type: "string" },
      // Option overrides (CLI wins over auto profile). No seed by default.
      temperature: { type: "string" },
      "num-predict": { type: "string" },
      "num-ctx": { type: "string" },
      "num-thread": { type: "string" },
      "repeat-penalty": { type: "string" },
      "top-p": { type: "string" },
      "top-k": { type: "string" },
      seed: { type: "string" },
      "num-gpu": { type: "string" },
      "no-profile": { type: "boolean", default: false },
    },
  });

  const systemPrompt = values["system-prompt"] ?? DEFAULT_SYSTEM_PROMPT;

  const modelSlug = slugify(values.model);
  const runDir = path.resolve(values.output, "live-tests", modelSlug);
  const artifactsDir = path.join(runDir, "artifacts");
  fs.mkdirSync(artifactsDir, { recursive: true });

  // Resolve options by model characteristics (size/capabilities), not by model name.
  let profile = { name: "none", options: {}, notes: ["profile disabled"], detected: {} };
  if (!values["no-profile"]) {
    try {
      const { modelInfo, detected } = await detectOllamaCapabilities({ baseUrl: values["ollama-url"], model: values.model });
      profile = resolveModelProfile({
        parameterSizeB: modelInfo?.parameterSizeB ?? null,
        contextLength: modelInfo?.contextLength ?? null,
        capabilities: detected ? { contextWindow: { value: detected.contextWindow } } : null,
        host: { cpuOnly: true, ramGb: 7.5, numThread: 4 },
        task: "long",
      });
      profile.detectedRaw = modelInfo;
    } catch (error) {
      profile = { name: "safe-default", options: resolveModelProfile({}).options, notes: [`detection failed: ${String(error?.message ?? error)}`], detected: {} };
    }
  }

  // Explicit CLI overrides (only defined values). Seed is NOT set unless passed.
  const cliOverrides = {
    temperature: numArg(values.temperature),
    num_predict: numArg(values["num-predict"]),
    num_ctx: numArg(values["num-ctx"]),
    num_thread: numArg(values["num-thread"]),
    repeat_penalty: numArg(values["repeat-penalty"]),
    top_p: numArg(values["top-p"]),
    top_k: numArg(values["top-k"]),
    seed: numArg(values.seed),
    num_gpu: numArg(values["num-gpu"]),
  };
  const effectiveOptions = mergeOptions(profile.options, cliOverrides);
  console.log(`[live] profile=${profile.name} options=${JSON.stringify(effectiveOptions)}`);
  if (profile.notes?.length) console.log(`[live] profile-notes: ${profile.notes.join(" | ")}`);

  const provider = createOllamaProvider({
    baseUrl: values["ollama-url"],
    model: values.model,
    options: effectiveOptions,
  });

  const cases = ["matematicas", "busqueda-web", "imagen", "video", "codigo-100lineas", "landing-page"];
  const results = [];

  for (const caseId of cases) {
    process.stdout.write(`[live] ${caseId} … `);
    try {
      const r = await runCase(caseId, {
        provider,
        model: values.model,
        searxngUrl: values.searxng,
        artifactsDir,
        systemPrompt,
      });
      results.push(r);
      console.log(`${r.status} · ${r.durationMs} ms · turns: ${r.turns} · tools: ${r.toolExecutions.length} · files: ${r.savedFiles.length}`);
    } catch (error) {
      console.log(`ERROR · ${String(error?.message ?? error).slice(0, 200)}`);
      results.push({ caseId, status: "error", durationMs: 0, error: String(error?.message ?? error), savedFiles: [], codeLines: 0, toolExecutions: [], warnings: [] });
    }
  }

  // Escribir resumen.
  const durations = results.map((r) => r.durationMs).filter((d) => d > 0);
  const passed = results.filter((r) => r.status === "completed" && !r.error);
  const failed = results.filter((r) => r.status !== "completed" || r.error);

  const summary = {
    kind: "agentkit.live-run",
    version: 1,
    model: values.model,
    provider: values.provider,
    startedAt: new Date().toISOString(),
    systemPrompt,
    profile: { name: profile.name, notes: profile.notes ?? [], detected: profile.detected ?? null, detectedRaw: profile.detectedRaw ?? null },
    effectiveOptions,
    cases: results,
    totals: {
      pass: passed.length,
      fail: failed.length,
      total: results.length,
      p50Ms: percentile(durations, 50),
      p95Ms: percentile(durations, 95),
      totalMs: durations.reduce((a, b) => a + b, 0),
    },
  };
  fs.writeFileSync(path.join(runDir, "summary.json"), JSON.stringify(summary, null, 2), "utf8");

  // Resumen markdown para la tabla comparativa.
  const md = [
    `# Resultados live — ${values.model}`,
    "",
    `- Proveedor: ${values.provider}`,
    `- Casos: ${passed.length} pass · ${failed.length} fail · ${results.length} total`,
    `- p50: ${summary.totals.p50Ms ?? "-"} ms · p95: ${summary.totals.p95Ms ?? "-"} ms`,
    "",
    "| Caso | Estado | Duración | Turnos | Tools | Archivos guardados | Líneas de código | Warnings |",
    "|---|---|---|---|---|---|---|---|",
    ...results.map((r) => {
      const toolsStr = r.toolExecutions.map((t) => `${t.tool}(${t.ok ? "ok" : t.code})`).join(", ") || "—";
      const filesStr = r.savedFiles.map((f) => f.savedAs).join(", ") || "—";
      return `| ${r.caseId} | ${r.status} | ${r.durationMs} ms | ${r.turns} | ${toolsStr} | ${filesStr} | ${r.codeLines} | ${r.warnings.join(", ") || "—"} |`;
    }),
    "",
  ];
  fs.writeFileSync(path.join(runDir, "summary.md"), md.join("\n"), "utf8");

  console.log(`\n[done] ${runDir}`);
  console.log(`[done] ${passed.length} pass · ${failed.length} fail`);
  console.log(`[done] Artefactos en ${artifactsDir}`);
  if (failed.length > 0) process.exitCode = 1;
}

main().catch((error) => {
  console.error(`[error] ${error?.stack ?? error}`);
  process.exitCode = 1;
});
