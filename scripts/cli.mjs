#!/usr/bin/env node
/**
 * agentkit CLI — interactive testing harness (v2 §13: the consumer app role).
 *
 *   agentkit --provider ollama --model qwen3.5:4b
 *   agentkit --provider scripted --script steps.json --ask "¿7*6?"   # offline
 *   agentkit --analyze results/cli/…/session.jsonl                   # analizar log
 *
 * Per turn it prints: status, text, tool usage (🔧 ok/failed + duration),
 * artifacts (saved to disk — creating ≠ delivering), warnings and usage.
 * Everything lands in a JSONL session log for later analysis.
 */

import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import readline from "node:readline/promises";
import { parseArgs } from "node:util";
import { fileURLToPath } from "node:url";

import { createAgent, createOllamaProvider, createOpenAICompatibleProvider } from "../src/index.js";
import { AgentKitError } from "../src/contracts/errors.js";
import { createScriptedProvider } from "../eval/fake-provider.mjs";
import { createCliLogger, analyzeCliLog } from "./cli-log.mjs";
import { detectOllamaCapabilities } from "../src/providers/capabilities.js";
import { resolveModelProfile, mergeOptions } from "../src/providers/model-profile.js";
import pkg from "../package.json" with { type: "json" };

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

const USAGE = `agentkit ${pkg.version} — arnés interactivo de pruebas

Uso:
  agentkit [opciones]                    sesión interactiva
  agentkit --ask "¿7*6?"                 un solo turno y sale
  agentkit --analyze <sesion.jsonl>      analiza un log de sesión
  agentkit --help | --version

Proveedor:
  --provider <ollama|openai|scripted>    por defecto ollama
  --model <nombre>                       por defecto qwen3.5:4b
  --base-url <url>                       por defecto http://127.0.0.1:11434
  --api-key <clave>                      para proveedores OpenAI-compatibles
  --script <pasos.json>                  guion fijo (--provider scripted, sin red)

Tools:
  --tools <a,b,c>                        por defecto calculator,create_file
  --allow-binaries <a,b>                 permite ejecutables a run-command
  --searxng <url>                        buscador para web_search

Sesión:
  --system <texto>                       prompt de sistema
  --session-id <id>                      nombre estable de la sesión
  --log <ruta>                           ruta del log JSONL
  --ask-user-form                        menú ask_user v2 (issue #31): el modelo
                                         puede pedir formularios tipados; el CLI
                                         los renderiza como opciones numeradas y
                                         los responde con answers estructuradas
  --timeout-ms <n|auto>                  auto (por defecto): lo deriva el perfil del
                                         modelo y el host; un entero lo fija explícito

Modelo (Ollama):
  --temperature --top-p --top-k --repeat-penalty --num-predict --num-ctx
  --num-thread --num-gpu --seed --no-profile

Entorno: OLLAMA_URL, AGENTKIT_MODEL, AGENTKIT_SEARXNG_URL, SEARXNG_URL.
Salida: cada turno imprime estado, texto, uso de tools, artefactos y warnings;
todo queda en el log JSONL para analizarlo después.`;


function slugify(value) {
  return String(value ?? "unknown").toLowerCase().replace(/[^a-z0-9._-]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 64) || "unknown";
}

async function buildTools(names, { allowBinaries = [], searxngUrl = null } = {}) {
  const tools = [];
  for (const name of names) {
    if (name === "calculator") {
      const { createCalculatorTool } = await import("../tools/calculator/index.js");
      tools.push(createCalculatorTool());
    } else if (name === "create_file") {
      const { createCreateFileTool } = await import("../tools/create-file/index.js");
      tools.push(createCreateFileTool());
    } else if (name === "web_search") {
      const { createWebSearchTool, autoWebSearch, searxngSearch } = await import("../tools/web-search/index.js");
      if (searxngUrl) {
        tools.push(createWebSearchTool({ search: (input) => searxngSearch({ baseUrl: searxngUrl, ...input }) }));
        console.error(`[nota] web_search vía SearXNG local: ${searxngUrl}`);
      } else {
        tools.push(createWebSearchTool({ search: autoWebSearch }));
        console.error("[nota] web_search usa scraping público (Bing/DDG) por defecto; puede bloquearse. Recomendado: configurar --searxng <url> (self-hosted, sin API key).");
      }
    } else if (name === "fetch_page") {
      const { createFetchPageTool } = await import("../tools/web-fetch/index.js");
      tools.push(createFetchPageTool());
      console.error("[nota] fetch_page lee páginas públicas vía SSRF guard (contenido NO confiable); cache TTL 15 min.");
    } else if (name === "run_command") {
      const { createRunCommandTool } = await import("../tools/run-command/index.js");
      tools.push(createRunCommandTool({ allowedBinaries: allowBinaries }));
      console.error(`[nota] run_command con allowlist: ${allowBinaries.length > 0 ? allowBinaries.join(", ") : "VACÍA (inerte)"}`);
    } else if (name === "speak") {
      const { createSupertonicSpeaker, createSpeakTool } = await import("../tools/speech/supertonic-tts/index.js");
      tools.push(createSpeakTool({ speaker: createSupertonicSpeaker({ baseUrl: process.env.AGENTKIT_SUPERTONIC_URL ?? "http://127.0.0.1:8001" }) }));
    } else if (name === "transcribe_audio") {
      const { createWhisperLocalTranscriber, createTranscribeAudioTool } = await import("../tools/speech/whisper-local/index.js");
      tools.push(createTranscribeAudioTool({
        transcriber: createWhisperLocalTranscriber({
          baseUrl: process.env.AGENTKIT_WHISPER_URL ?? "http://127.0.0.1:8080",
          apiKey: process.env.AGENTKIT_WHISPER_API_KEY ?? null,
        }),
      }));
      console.error("[nota] transcribe_audio requiere adjuntos vinculados por el host; el CLI aún no adjunta audio.");
    } else {
      throw new Error(`tool desconocida "${name}" (disponibles: calculator, create_file, web_search, fetch_page, run_command, speak, transcribe_audio)`);
    }
  }
  return tools;
}

function createProvider({ provider, model, baseUrl, apiKey, script, options = {} }) {
  if (provider === "ollama") {
    return createOllamaProvider({
      baseUrl: baseUrl ?? "http://127.0.0.1:11434",
      model,
      options,
    });
  }
  if (provider === "openai-compatible") {
    return createOpenAICompatibleProvider({ baseUrl: baseUrl, model, apiKey });
  }
  if (provider === "scripted") {
    const steps = script ? JSON.parse(fs.readFileSync(script, "utf8")) : [{ text: "[scripted: sin guion cargado]" }];
    return createScriptedProvider({ script: steps, model });
  }
  throw new Error(`proveedor desconocido "${provider}" (ollama | openai-compatible | scripted)`);
}

function numArg(value) {
  if (value === undefined || value === null || value === "") return undefined;
  const n = Number(value);
  return Number.isFinite(n) ? n : undefined;
}

function printEnvelope(envelope, artifactsDir) {
  console.log(`\n── status: ${envelope.status} · ${envelope.messageId} · ${(envelope.usage && `${envelope.usage.inputTokens}+${envelope.usage.outputTokens} tok`) || "sin usage"}`);
  for (const block of envelope.content) {
    if (block.type === "text") console.log(`\n${block.text}\n`);
    else if (block.type === "json") console.log(`[json] ${JSON.stringify(block.value)}`);
    else if (block.type === "question") {
      console.log(`[pregunta ${block.questionId}] ${block.text}`);
      if (block.options) console.log(`  opciones: ${block.options.join(" · ")} (texto libre permitido)`);
    } else if (block.type === "artifact") {
      // The CLI IS the consumer: it verifies and saves the bytes (delivery).
      if (block.transfer.mode === "inline") {
        const bytes = Buffer.from(block.content, "base64");
        const target = path.join(artifactsDir, `${block.artifactId}-${block.filename}`);
        fs.mkdirSync(artifactsDir, { recursive: true });
        fs.writeFileSync(target, bytes);
        console.log(`[artefacto] ${block.filename} (${block.sizeBytes} bytes, ${block.mimeType}) → ${target}`);
      } else {
        console.log(`[artefacto] ${block.filename} por protocolo de partes (${block.transfer.chunkSize} B/parte)`);
      }
    }
  }
  if (envelope.warnings.length > 0) {
    console.log(`⚠ warnings: ${envelope.warnings.map((w) => w.code).join(", ")}`);
  }
  if (envelope.error) {
    console.log(`✖ error: ${envelope.error.code} — ${envelope.error.message}`);
  }
}

function printToolUsage(envelope) {
  if (envelope.toolExecutions.length === 0) return;
  console.log("── tools usadas en este turno:");
  for (const execution of envelope.toolExecutions) {
    const mark = execution.ok ? "🔧 ok" : `✖ ${execution.error?.code ?? "error"}`;
    console.log(`   ${mark.padEnd(28)} ${execution.tool} · ${execution.durationMs} ms`);
  }
  const rejected = envelope.toolExecutions.filter((t) => !t.ok && ["TOOL_UNKNOWN", "TOOL_NOT_AUTHORIZED"].includes(t.error?.code));
  if (rejected.length > 0) {
    console.log(`   ⚠ el modelo intentó tools no disponibles: ${[...new Set(rejected.map((t) => t.tool))].join(", ")}`);
  }
}

function defaultLogPath(provider, model) {
  const runId = `${new Date().toISOString().replace(/[:.]/g, "-")}-${crypto.randomBytes(3).toString("hex")}`;
  return path.resolve(ROOT, "results", "cli", slugify(provider), slugify(model), `${runId}.jsonl`);
}

async function runTurn(session, { text, turn, logger, artifactsDir, replyToMessageId = null, answers = null }) {
  const started = Date.now();
  logger.event({ type: "turn.input", turn, messageId: `${turn}`, text, ...(answers ? { answers } : {}) });
  // Issue #31 (bug del cableado): la reanudación de una pregunta pendiente
  // requiere replyToMessageId — antes el CLI nunca lo enviaba y toda pregunta
  // moría en QUESTION_EXPIRED con la siguiente entrada.
  const envelope = await session.send({
    messageId: `cli-u${turn}`,
    text,
    ...(replyToMessageId ? { replyToMessageId } : {}),
    ...(answers ? { answers } : {}),
  });
  const durationMs = Date.now() - started;
  logger.event({ type: "turn.end", turn, durationMs, envelope });
  printToolUsage(envelope);
  printEnvelope(envelope, artifactsDir);
  return { envelope, durationMs };
}

// ---------------------------------------------------------------------------
// Issue #31: formularios en el CLI — la ruta de DEGRADACIÓN del contrato
// auto-descriptivo: el bloque question v2 se renderiza como opciones
// numeradas y las elecciones vuelven como `answers` estructuradas (ids de
// campo/opción, no texto difuso).
// ---------------------------------------------------------------------------

const FIELD_KIND_LABEL = {
  single_select: "selección única",
  multi_select: "selección múltiple",
  text: "texto libre",
  number: "número",
  boolean: "sí/no",
};

function parseFieldAnswer(field, line) {
  const findByIdOrLabel = (token) => field.options.find((o) =>
    o.id.toLowerCase() === token || o.label.toLowerCase() === token);
  switch (field.type) {
    case "single_select": {
      const byNumber = line.match(/^(\d+)$/);
      if (byNumber) return field.options[Number(byNumber[1]) - 1]?.id;
      return findByIdOrLabel(line.toLowerCase())?.id;
    }
    case "multi_select": {
      const parts = line.split(/[,;\s]+/).filter(Boolean);
      if (parts.length === 0) return undefined;
      const ids = [];
      for (const part of parts) {
        const byNumber = part.match(/^(\d+)$/);
        const opt = byNumber ? field.options[Number(byNumber[1]) - 1] : findByIdOrLabel(part.toLowerCase());
        if (!opt) return undefined;
        if (!ids.includes(opt.id)) ids.push(opt.id);
      }
      const maxSelect = field.constraints?.maxSelect;
      if (Number.isInteger(maxSelect) && ids.length > maxSelect) return undefined;
      return ids;
    }
    case "text":
      return line;
    case "number": {
      const n = Number(line.replace(",", "."));
      return Number.isFinite(n) ? n : undefined;
    }
    case "boolean": {
      const lower = line.toLowerCase();
      if (["s", "si", "sí", "y", "yes", "true", "1"].includes(lower)) return true;
      if (["n", "no", "false", "0"].includes(lower)) return false;
      return undefined;
    }
    default:
      return undefined;
  }
}

/** Recorre el formulario campo a campo; devuelve { fieldId: value } válido. */
async function collectFormAnswers(rl, fields) {
  const answers = {};
  console.log(`[formulario] ${fields.length} pregunta(s) — en las opcionales, línea vacía salta`);
  for (const field of fields) {
    const kind = FIELD_KIND_LABEL[field.type] ?? field.type;
    console.log(`\n${field.id} [${kind}${field.required ? ", requerida" : ", opcional"}]: ${field.label}${field.description ? ` — ${field.description}` : ""}`);
    for (const option of field.options ?? []) {
      console.log(`  ${option.id}: ${option.label}${option.description ? ` — ${option.description}` : ""}`);
    }
    for (;;) {
      const line = (await rl.question(`> ${field.id}: `)).trim();
      if (!line) {
        if (field.required) {
          console.log("  (campo requerido — responde algo)");
          continue;
        }
        break; // opcional: se omite
      }
      const parsed = parseFieldAnswer(field, line);
      if (parsed === undefined) {
        console.log("  (no válido — intenta de nuevo)");
        continue;
      }
      answers[field.id] = parsed;
      break;
    }
  }
  return answers;
}

async function main() {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      provider: { type: "string", default: "ollama" },
      model: { type: "string", default: "qwen3.5:4b" },
      "base-url": { type: "string" },
      "api-key": { type: "string" },
      tools: { type: "string", default: "calculator,create_file" },
      "allow-binaries": { type: "string", default: "" },
      system: { type: "string", default: "You are a helpful, honest, and precise assistant. Follow these rules:\n1. If you need current or external information not in your knowledge, use available tools (such as web_search and fetch_page) and always cite the source URL.\n2. When you use a tool, wait for its result, then respond with the information obtained clearly and completely.\n3. Do not invent data or cite sources you have not consulted. If you don't know something, say you don't know.\n4. When generating code or files, provide complete code ready to use.\n5. Respond in the same language as the user.\n" },
      "session-id": { type: "string" },
      log: { type: "string" },
      "ask-user-form": { type: "boolean", default: false },
      ask: { type: "string" },
      script: { type: "string" },
      "timeout-ms": { type: "string", default: "auto" },
      searxng: { type: "string" },
      analyze: { type: "string" },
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
      help: { type: "boolean", short: "h", default: false },
      version: { type: "boolean", short: "v", default: false },
    },
  });

  if (values.help) {
    console.log(USAGE);
    return;
  }
  if (values.version) {
    console.log(`${pkg.name} ${pkg.version}`);
    return;
  }

  if (values.analyze) {
    const report = analyzeCliLog(values.analyze);
    console.log(`# Log: ${report.logPath}`);
    console.log(`Config: ${report.config.provider}/${report.config.model} · tools: ${(report.config.tools ?? []).join(", ") || "ninguna"}`);
    console.log(`Turnos: ${report.turns} · estados: ${JSON.stringify(report.statusCount)}`);
    console.log(`Duración: p50 ${report.durationMs.p50} ms · p95 ${report.durationMs.p95} ms · total ${report.durationMs.total} ms`);
    console.log("\nUso de tools:");
    for (const [tool, usage] of Object.entries(report.toolUsage)) {
      console.log(`  ${tool.padEnd(20)} ${usage.ok} ok / ${usage.failed} fallos · media ${usage.avgMs} ms`);
    }
    if (report.toolRejections.length > 0) console.log(`  rechazos: ${JSON.stringify(report.toolRejections)}`);
    if (Object.keys(report.warnings).length > 0) console.log(`\nWarnings: ${JSON.stringify(report.warnings)}`);
    console.log("\nOportunidades de mejora detectadas:");
    for (const opportunity of report.opportunities.length > 0 ? report.opportunities : ["(ninguna mecánica evidente en este log)"]) {
      console.log(`  - ${opportunity}`);
    }
    return;
  }

  const toolNames = values.tools.split(",").map((t) => t.trim()).filter(Boolean);
  const allowBinaries = values["allow-binaries"].split(",").map((t) => t.trim()).filter(Boolean);
  const tools = await buildTools(toolNames, { allowBinaries, searxngUrl: values.searxng ?? process.env.AGENTKIT_SEARXNG_URL ?? null });

  // Resolve options by model characteristics (Ollama only). CLI flags override.
  let effectiveOptions = {};
  let profileInfo = null;
  // Safe-default fallback (also used when --provider is not ollama or the
  // endpoint is unreachable): aligned timeouts from the conservative profile.
  let profileLimits = resolveModelProfile({}).limits;
  if (values.provider === "ollama" && !values["no-profile"]) {
    try {
      const { modelInfo, detected } = await detectOllamaCapabilities({ baseUrl: values["base-url"] ?? "http://127.0.0.1:11434", model: values.model });
      const profile = resolveModelProfile({
        parameterSizeB: modelInfo?.parameterSizeB ?? null,
        contextLength: modelInfo?.contextLength ?? null,
        capabilities: detected ? { contextWindow: { value: detected.contextWindow } } : null,
        host: { cpuOnly: true, ramGb: 7.5, numThread: 4 },
        task: "long",
      });
      profileInfo = { name: profile.name, notes: profile.notes, detected: profile.detected, detectedRaw: modelInfo };
      profileLimits = profile.limits;
      effectiveOptions = mergeOptions(profile.options, {
        temperature: numArg(values.temperature),
        num_predict: numArg(values["num-predict"]),
        num_ctx: numArg(values["num-ctx"]),
        num_thread: numArg(values["num-thread"]),
        repeat_penalty: numArg(values["repeat-penalty"]),
        top_p: numArg(values["top-p"]),
        top_k: numArg(values["top-k"]),
        seed: numArg(values.seed),
        num_gpu: numArg(values["num-gpu"]),
      });
      console.error(`[agentkit] perfil=${profile.name} options=${JSON.stringify(effectiveOptions)} limits=${JSON.stringify(profileLimits)}`);
    } catch (error) {
      console.error(`[agentkit] no se pudo detectar perfil, usando defaults seguros: ${String(error?.message ?? error)}`);
      effectiveOptions = mergeOptions(resolveModelProfile({}).options, {
        temperature: numArg(values.temperature), num_predict: numArg(values["num-predict"]), num_ctx: numArg(values["num-ctx"]),
        num_thread: numArg(values["num-thread"]), repeat_penalty: numArg(values["repeat-penalty"]), top_p: numArg(values["top-p"]),
        top_k: numArg(values["top-k"]), seed: numArg(values.seed), num_gpu: numArg(values["num-gpu"]),
      });
    }
  } else {
    effectiveOptions = mergeOptions({}, {
      temperature: numArg(values.temperature), num_predict: numArg(values["num-predict"]), num_ctx: numArg(values["num-ctx"]),
      num_thread: numArg(values["num-thread"]), repeat_penalty: numArg(values["repeat-penalty"]), top_p: numArg(values["top-p"]),
      top_k: numArg(values["top-k"]), seed: numArg(values.seed), num_gpu: numArg(values["num-gpu"]),
    });
  }

  const provider = createProvider({ provider: values.provider, model: values.model, baseUrl: values["base-url"], apiKey: values["api-key"], script: values.script, options: effectiveOptions });

  // Timeout del turno: explícito (--timeout-ms <n>) o derivado del perfil
  // (auto). El deadline por llamada al proveedor lo fija el núcleo (sigue al
  // del turno salvo que el host pase providerTimeoutMs explícito).
  const rawTimeout = String(values["timeout-ms"] ?? "auto").trim();
  let limits;
  let timeoutSource;
  if (rawTimeout !== "auto" && rawTimeout !== "") {
    const parsed = Number(rawTimeout);
    if (!Number.isInteger(parsed) || parsed <= 0) {
      throw new Error(`--timeout-ms debe ser un entero positivo o "auto" (got "${rawTimeout}")`);
    }
    limits = { timeoutMs: parsed };
    timeoutSource = `explícito (${Math.round(parsed / 1000)} s)`;
  } else {
    limits = { ...profileLimits };
    timeoutSource = `auto · perfil ${profileInfo?.name ?? "safe-default"} (${Math.round(limits.timeoutMs / 1000)} s)`;
  }

  const logPath = values.log ? path.resolve(values.log) : defaultLogPath(values.provider, values.model);
  const artifactsDir = path.join(path.dirname(logPath), "artifacts");
  const logger = createCliLogger({
    filePath: logPath,
    config: { provider: values.provider, model: values.model, version: pkg.version, tools: toolNames, limits, system: values.system, node: process.version, profile: profileInfo, options: effectiveOptions },
  });

  const agent = createAgent({
    provider,
    tools,
    limits,
    // Issue #31: menú ask_user v2 (formularios tipados) opt-in vía flag.
    askUserForm: values["ask-user-form"] === true,
    onEvent: (event) => logger.event({ ...event, type: `ev.${event.type}` }),
  });
  const session = agent.createSession({
    id: values["session-id"] ?? `cli-${crypto.randomBytes(4).toString("hex")}`,
    system: values.system,
    onEvent: (event) => logger.event({ ...event, type: `ev.${event.type}` }),
  });

  console.error(`[agentkit] ${values.provider}/${values.model} · timeout ${timeoutSource} · tools: ${toolNames.join(", ") || "ninguna"} · log: ${logger.path}`);
  console.error("[agentkit] comandos: /tools /history /exit — Ctrl+C para salir");

  const turns = [];
  let turn = 0;
  const askAndPrint = async (text, extra = {}) => {
    turn += 1;
    const { envelope, durationMs } = await runTurn(session, { text, turn, logger, artifactsDir, ...extra });
    turns.push({ envelope, durationMs });
    return envelope;
  };

  // Issue #31: un needs_input deja la pregunta pendiente; la entrada
  // siguiente la reanuda (v1: replyToMessageId; v2: el formulario se
  // colecta interactivamente y se envía con answers). El hint incluye
  // "pregunta pendiente" (lo assertiona tests/cli.test.js).
  const surfacePending = (envelope) => {
    if (envelope.status !== "needs_input") return;
    const pending = session.pendingQuestion();
    if (!pending) return;
    if (pending.form) {
      console.log(`[agentkit] pregunta pendiente — el formulario se colectará a continuación (questionId ${pending.questionId.slice(0, 18)}…)`);
    } else {
      console.log(`[agentkit] pregunta pendiente — tu próxima entrada la responde (questionId ${pending.questionId.slice(0, 18)}…)`);
    }
  };

  if (values.ask) {
    // Un-shot: sin interacción — se muestra la pregunta/formulario
    // renderizado y el host decide cómo reanudar (replyToMessageId).
    const envelope = await askAndPrint(values.ask);
    if (envelope.status === "needs_input" && session.pendingQuestion()) {
      const pending = session.pendingQuestion();
      const block = envelope.content.find((b) => b.type === "question");
      console.log(`[agentkit] pregunta pendiente — reanuda respondiendo al questionId "${pending.questionId}"${pending.form ? " con answers estructuradas (send({ answers }))" : ""}:`);
      if (block) console.log(block.text);
    }
    return;
  }

  const rl = readline.createInterface({ input: process.stdin, output: process.stdout, prompt: "\nyou> " });
  // Issue #31: id de la pregunta v1 pendiente (la siguiente entrada la
  // reanuda vía replyToMessageId). Los formularios v2 no viven aquí: se
  // colectan en el momento (pendingQuestion().form).
  let pendingReplyId = null;
  rl.prompt();
  for (;;) {
    try {
      // Formulario pendiente: se colecta interactivamente antes de leer
      // conversación (la entrada del usuario son las respuestas del form).
      const pending = session.pendingQuestion();
      if (pending?.form) {
        surfacePending({ status: "needs_input" });
        let answers;
        try {
          answers = await collectFormAnswers(rl, pending.form.fields);
        } catch {
          break; // Ctrl+C / EOF colectando: sale igual que la entrada de chat
        }
        const envelope = await askAndPrint("", { replyToMessageId: pending.questionId, answers });
        pendingReplyId = null;
        surfacePending(envelope);
        if (envelope.status === "needs_input" && !session.pendingQuestion()?.form) {
          pendingReplyId = session.pendingQuestion()?.questionId ?? null;
        }
        rl.prompt();
        continue;
      }
      let line;
      try {
        line = await rl.question("");
      } catch {
        break; // Ctrl+C / EOF
      }
      const input = line.trim();
      if (!input) { rl.prompt(); continue; }
      if (input === "/exit" || input === "/quit") break;
      if (input === "/tools") {
        console.log(session.capabilities() ? `tools registradas: ${toolNames.join(", ") || "ninguna"}` : "");
        console.log(`capacidades: ${JSON.stringify(session.capabilities())}`);
        rl.prompt();
        continue;
      }
      if (input === "/history") {
        const state = session.exportState();
        console.log(state.session.history.map((entry) => `${entry.role === "user" ? "you" : "assistant"}: ${entry.text.slice(0, 120)}`).join("\n"));
        rl.prompt();
        continue;
      }
      const extra = pendingReplyId ? { replyToMessageId: pendingReplyId } : {};
      pendingReplyId = null;
      const envelope = await askAndPrint(input, extra);
      if (envelope.status === "needs_input" && session.pendingQuestion() && !session.pendingQuestion().form) {
        pendingReplyId = session.pendingQuestion().questionId;
      }
      surfacePending(envelope);
    } catch (error) {
      const code = error instanceof AgentKitError ? error.code : "ERROR";
      console.error(`✖ ${code}: ${String(error?.message ?? error).slice(0, 300)}`);
      logger.event({ type: "turn.error", turn, code, message: String(error?.message ?? error).slice(0, 300) });
    }
    rl.prompt();
  }
  rl.close();
  console.error(`[agentkit] sesión en ${logger.path} (${turns.length} turnos)`);
}

main().catch((error) => {
  // Un fallo esperado (falta un modelo, una opción mal puesta) no es una traza:
  // el usuario necesita el mensaje. La traza completa sigue disponible con
  // AGENTKIT_DEBUG=1 para depurar el propio CLI.
  if (String(error?.code ?? "").startsWith("ERR_PARSE_ARGS")) {
    // Opción desconocida o valor ausente: es un error de uso, no un fallo del
    // programa. Un mensaje corto y dónde mirar.
    console.error(`${error.message}\n\nPrueba: agentkit --help`);
  } else if (error instanceof AgentKitError) {
    console.error(`✖ ${error.code}: ${error.message}`);
  } else if (process.env.AGENTKIT_DEBUG) {
    console.error(`[error] ${error?.stack ?? error}`);
  } else {
    console.error(`[error] ${String(error?.message ?? error)} (AGENTKIT_DEBUG=1 para la traza)`);
  }
  process.exitCode = 1;
});
