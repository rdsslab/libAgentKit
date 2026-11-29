/**
 * Runner E2E canónico (corrige los runners anteriores).
 *
 * - P01 respuesta, P02 herramientas (IP local + búsqueda web real), P03
 *   coherencia (con historial real), P04 compaction real, P05 código,
 *   P06 landing page; suite `web-complex` con 4 páginas + CSS/JS.
 * - Enforcea responseTimeout en el provider y con AbortSignal.
 * - Envía el system prompt del preset (ahora consumido por askAgent).
 * - Guarda artefactos y metadata de modelo/core por modelo.
 * - Añade puntuación de calidad y validación sintáctica real.
 *
 * Uso:
 *   node tests/e2e/run_canonical.mjs --suite=local
 *   node tests/e2e/run_canonical.mjs --suite=local --models=deepseek-r1:1.5b --output=RESUMEN_DEEPSEEK.md
 *   node tests/e2e/run_canonical.mjs --suite=remote --models=lfm3-omni:latest
 *   node tests/e2e/run_canonical.mjs --suite=tools
 *   node tests/e2e/run_canonical.mjs --suite=idioma
 *   node tests/e2e/run_canonical.mjs --suite=quality
 *   node tests/e2e/run_canonical.mjs --suite=tools --offline
 *   node tests/e2e/run_canonical.mjs --suite=web-complex --models=qwen2.5-coder:3b
 *   node tests/e2e/run_canonical.mjs --suite=web-complex --web-generacion=monolitico
 *   node tests/e2e/run_canonical.mjs --suite=local --targets=mi-modelo@http://localhost:11434
 *   node tests/e2e/run_canonical.mjs --suite=local --repeat=3 --temperature=0 --run-id=estable
 *   node tests/e2e/run_canonical.mjs --suite=local --memory-checks=./mis-checks.mjs
 *   node tests/e2e/run_canonical.mjs --suite=quality --decompose-steps --max-steps=8
 *   node tests/e2e/run_canonical.mjs --suite=quality --decompose-steps --show-steps
 *   node tests/e2e/run_canonical.mjs --suite=local --require-self-contained
 *   node tests/e2e/run_canonical.mjs --suite=local --continue-web --max-continuation-tokens=3072
 *   node tests/e2e/run_canonical.mjs --suite=local --profile=perfiles/lfm3.json --task-scoped-guidance
 *   node tests/e2e/run_canonical.mjs --suite=local --targets=qwen3.5:4b@http://localhost:11434@local --only=P06 --provider=ollama-native --profile=perfiles/qwen.json --profile-web-strategy
 */

import { askAgent } from "../../src/agent.js";
import { getModelConfig, MODEL_PRESETS } from "../../src/config/presets.js";
import { getSystemPrompt } from "../../src/utils/system-prompts-en.js";
import { enhancedAskAgent } from "../../src/utils/harness-improvements.js";
import { parseRuntimeProfile, resolveWebStrategy } from "../../src/utils/runtime-profile.js";
import { TimeoutPolicy } from "../../src/utils/adaptive-timeout.js";
import {
  aggregateRuns,
  blockForPath,
  blockTagForPath,
  blocksByLanguage,
  blocksByPath,
  debeReintentarPorTruncamiento,
  extractEmbeddedAssets,
  fenceBalance,
  firstBlock,
  isCompleteBlock,
  mergeBlocks,
  mergePathBlocks,
  missingBlockLanguages,
  missingBlockPaths,
  MULTIPAGE_BLOCKS,
  sanitizeToolName,
} from "../utils/e2e-helpers.js";
import {
  validateCodeBehavior,
  validateLandingWiring,
  validateMultiPage,
} from "../utils/code-behavior.js";
import { buildDiagnostico, resumirDiagnostico } from "../utils/e2e-diagnostico.js";
import { validateSyntax } from "../../src/utils/syntax-validator.js";
import { detectarTruncamiento, repararRespuesta } from "../../src/utils/response-repair.js";
import { validateSelfContainedWeb } from "../../src/utils/web-self-contained.js";
import {
  DEFAULT_CONTINUATION_INSTRUCTION,
  repairContinuationJoin,
  normalizeRoleForm,
} from "../../src/utils/response-continuation.js";

import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { execFileSync } from "node:child_process";

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(SCRIPT_DIR, "../..");
const RESULTS_DIR = path.join(SCRIPT_DIR, "resultados_por_modelo");

const LOCAL_URL = "http://localhost:11434";
const REMOTE_URL = "http://192.168.100.126:11434";
// `--offline` sustituye DuckDuckGo por un fixture; se fija antes de ejecutar.
let OFFLINE = false;
let PROVIDER_OVERRIDE = null;
// `por-archivo` evita la llamada monolítica de 300 s que no devolvió ningún
// bloque en la primera corrida real. `monolitico` queda como modo de estrés.
let WEB_GENERACION = "por-archivo";
let REPEAT = 1;
let TEMPERATURE = null;
let RUN_ID = null;
// Opt-in: duplica el techo de tokens si la primera respuesta de código sale
// cortada. Se deja fuera por defecto para no alterar los baselines.
let RETRY_TRUNCATION = false;
// Opt-in: ask enhancedAskAgent() to plan the task in small verified steps.
// Internal by default so code/web validators still receive a clean answer.
let DECOMPOSE_STEPS = false;
let SHOW_STEPS = false;
let MAX_STEPS = 8;
// Opt-in: web single-file validation and bounded continuation. Both off by default.
let REQUIRE_SELF_CONTAINED = false;
let CONTINUE_WEB = false;
let MAX_CONTINUATION_TOKENS = 3072;
// Opt-in: un perfil guardado puede elegir generación por archivo, validación
// de archivo único y continuación acotada sin que el llamador adivine flags.
let PROFILE_WEB_STRATEGY = null;
// Opt-in: el mismo perfil se aplica a la petición para que los defaults
// semánticos (p. ej. desactivar razonamiento oculto) lleguen al adapter.
let RUNTIME_PROFILE = null;
let TASK_SCOPED_GUIDANCE = false;

/** Checks de memoria del harness: reemplazables sin tocar este archivo. */
const MEMORIA_CHECKS = Object.freeze({
  recuerdaNombre: (texto) => /mar[ií]a/i.test(texto),
  recuerdaClinica: (texto) => /patitas felices/i.test(texto),
  recuerdaServicios: (texto) => /consulta|cirug[ií]a|hospitalizaci[oó]n/i.test(texto),
  recuerdaDato: (texto) => /verdeota-73/i.test(texto),
});
let checksMemoria = { ...MEMORIA_CHECKS };

const SUITES = {
  local: [
    { label: "local", model: "lfm3-omni:2b", baseUrl: LOCAL_URL },
    { label: "local", model: "deepseek-r1:1.5b", baseUrl: LOCAL_URL },
  ],
  remote: [
    { label: "remoto", model: "lfm3-omni:latest", baseUrl: REMOTE_URL },
    { label: "remoto", model: "qwen2.5-coder:3b", baseUrl: REMOTE_URL },
    { label: "remoto", model: "qwen2.5:1.5b-instruct", baseUrl: REMOTE_URL },
  ],
  tools: [
    { label: "local", model: "lfm3-omni:2b", baseUrl: LOCAL_URL },
    { label: "remoto", model: "lfm3-omni:latest", baseUrl: REMOTE_URL },
    { label: "remoto", model: "qwen2.5-coder:3b", baseUrl: REMOTE_URL },
  ],
  idioma: [
    { label: "local", model: "lfm3-omni:2b", baseUrl: LOCAL_URL },
  ],
  quality: [
    { label: "local", model: "lfm3-omni:2b", baseUrl: LOCAL_URL },
    { label: "remoto", model: "lfm3-omni:latest", baseUrl: REMOTE_URL },
    { label: "remoto", model: "qwen2.5-coder:3b", baseUrl: REMOTE_URL },
  ],
  "web-complex": [
    { label: "local", model: "lfm3-omni:2b", baseUrl: LOCAL_URL },
    { label: "remoto", model: "qwen2.5-coder:3b", baseUrl: REMOTE_URL },
    { label: "remoto", model: "lfm3-omni:latest", baseUrl: REMOTE_URL },
  ],
};

const TIMEOUT_BASE = {
  chat: 90000,
  tools: 120000,
  longContext: 120000,
  code: 150000,
  web: 180000,
  "web-complex": 300000,
};

const MAX_TOKENS = {
  local: { chat: 512, tools: 384, longContext: 768, code: 700, web: 1200, "web-complex": 6000 },
  remoto: { chat: 256, tools: 256, longContext: 384, code: 450, web: 600, "web-complex": 4000 },
};

// Techo por archivo en la continuación de la suite multipágina. Pedir los seis
// bloques de una vez con un solo límite era lo que producía truncamientos.
const MAX_TOKENS_POR_BLOQUE = { html: 900, css: 1400, js: 1400 };

// Un objetivo nuevo no debe exigir editar este archivo: las listas de SUITES
// son solo defaults, y cualquier etiqueta desconocida usa el presupuesto local.
const tokensFor = (target, taskType) => (MAX_TOKENS[target.label] || MAX_TOKENS.local)[taskType] || 512;

const timeoutFor = (policy, target, taskType, maxTokens = tokensFor(target, taskType)) => policy.get(
  target.model,
  {
    taskType,
    maxTokens,
    maxMs: Math.max(Number(policy.options?.maxMs) || 240000, TIMEOUT_BASE[taskType] || 120000),
  },
);

const recordTimeout = (policy, target, taskType, result) => {
  if (result?.ok) policy.record(target.model, result.duracionMs, result.tokensPorSegundo, taskType);
};

const parseArgs = () => {
  const args = process.argv.slice(2);
  const get = (name, fallback) => {
    const found = args.find((arg) => arg.startsWith(`--${name}=`));
    return found ? found.slice(name.length + 3) : fallback;
  };
  const getAll = (name) => args
    .filter((arg) => arg.startsWith(`--${name}=`))
    .flatMap((arg) => arg.slice(name.length + 3).split(","))
    .map((value) => value.trim())
    .filter(Boolean);
  return {
    suite: get("suite", "local"),
    models: get("models", null),
    output: get("output", "RESUMEN_CANONICO.md"),
    provider: get("provider", null),
    webGeneracion: get("web-generacion", "por-archivo"),
    offline: args.includes("--offline"),
    targets: getAll("targets"),
    baseUrl: get("base-url", null),
    repeat: Math.max(1, Number(get("repeat", 1)) || 1),
    temperature: get("temperature", null),
    runId: get("run-id", null),
    memoryChecks: get("memory-checks", null),
    retryTruncation: args.includes("--retry-truncation"),
    decomposeSteps: args.includes("--decompose-steps"),
    showSteps: args.includes("--show-steps"),
    maxSteps: Math.max(1, Number(get("max-steps", 8)) || 8),
    requireSelfContained: args.includes("--require-self-contained"),
    continueWeb: args.includes("--continue-web"),
    maxContinuationTokens: Math.max(1, Number(get("max-continuation-tokens", 3072)) || 3072),
    profile: get("profile", null),
    profileWebStrategy: args.includes("--profile-web-strategy"),
    taskScopedGuidance: args.includes("--task-scoped-guidance"),
    webStrategyMaxDurationMs: Math.max(1, Number(get(
      "web-strategy-max-duration-ms",
      get("profile-web-strategy-max-duration-ms", 120000),
    )) || 120000),
    only: get("only", "").trim().toUpperCase(),
    replay: getAll("replay"),
  };
};

const slug = (value) => value.replace(/[^a-zA-Z0-9._-]+/g, "_");

const scoreChecks = (checks) => ({
  checks,
  puntuacion: Math.round((Object.values(checks).filter(Boolean).length / Object.keys(checks).length) * 100),
});

function scoreHTML(text) {
  return scoreChecks({
    doctype: /<!DOCTYPE\s+html>/i.test(text),
    html: /<html[^>]*>/i.test(text),
    head: /<head[^>]*>/i.test(text),
    body: /<body[^>]*>/i.test(text),
    header: /<header/i.test(text),
    form: /<form/i.test(text),
    linkCSS: /style\.css/i.test(text),
    linkJS: /script\.js/i.test(text),
    accesible: /aria-|role=|<label/i.test(text),
    cssSeparado: !/<style\b/i.test(text),
    jsSeparado: !/<script\b/i.test(text),
  });
}

function scoreCSS(text) {
  return scoreChecks({
    body: /body\s*\{/i.test(text),
    hover: /:hover/.test(text),
    mediaQuery: /@media/.test(text),
    variables: /--[\w-]+\s*:/.test(text),
    boxSizing: /box-sizing/.test(text),
    hexColor: /#[0-9a-fA-F]{3,6}/.test(text),
    transicion: /transition/.test(text),
    noHTML: !/<\/?(html|body|head|div|section)\b/i.test(text),
  });
}

async function scoreJS(text) {
  const checks = scoreChecks({
    eventListener: /addEventListener/.test(text),
    dom: /getElementById|querySelector/.test(text),
    funcion: /function\s+\w+|const\s+\w+\s*=\s*\([^)]*\)\s*=>/.test(text),
    validacion: /validity|checkValidity|preventDefault|trim\(/.test(text),
    noJQuery: !/\$\s*\(|jQuery/.test(text),
    noHTML: !/<!DOCTYPE|<html/i.test(text),
  });
  const syntax = await validateSyntax(text, "javascript");
  return {
    ...checks,
    sintaxis: syntax.supported ? { valida: syntax.valid, error: syntax.error } : { valida: null, motivo: syntax.error },
    puntuacion: Math.max(0, checks.puntuacion - (syntax.valid === false ? 30 : 0)),
  };
}

async function scoreCode(text, language) {
  // Los modelos pequeños añaden ejemplos `console.log`/`print` que suelen
  // quedar truncados. Se reparan ANTES de validar para no penalizar una función
  // correcta por el ruido que la acompaña; la reparación se reporta aparte.
  const reparado = repararRespuesta(text, { language });
  const codigo = reparado.text;
  const checks = scoreChecks({
    tieneContenido: codigo.trim().length > 30,
    tieneComentarios: /\/\/|\/\*[\s\S]*?\*\/|#/.test(codigo),
    noPlaceholders: !/TODO|FIXME|placeholder|lorem ipsum/i.test(codigo),
    noExplicacion: !/^(lo siento|no puedo|as an ai|i'm sorry)/i.test(codigo.trim()),
  });
  const syntax = language && ["javascript", "python"].includes(language)
    ? await validateSyntax(codigo, language)
    : { supported: false, valid: null, error: "unsupported" };
  // La puntuación clásica se conserva para comparar con los baselines; la
  // ejecución real se reporta aparte en `funcional`.
  const funcional = validateCodeBehavior(codigo, language);
  return {
    ...checks,
    codigo,
    reparaciones: reparado.reparaciones,
    senalesTruncamiento: reparado.senales,
    sintaxis: syntax.supported ? { valida: syntax.valid, error: syntax.error } : { valida: null, motivo: syntax.error },
    funcional,
    puntuacion: Math.max(0, checks.puntuacion - (syntax.valid === false ? 25 : 0)),
  };
}

const EMBEDIDOS_VACIOS = Object.freeze({
  css: "",
  js: "",
  cssTruncado: false,
  jsTruncado: false,
});

const scoreThreeFiles = (scores) => Math.round(
  [scores.html, scores.css, scores.js].reduce((sum, item) => sum + (item?.puntuacion || 0), 0) / 3,
);

/** Puntuación de una página de la suite multipágina (sin exigir formulario). */
function scoreMultiPageHTML(text) {
  return scoreChecks({
    doctype: /<!DOCTYPE\s+html>/i.test(text),
    html: /<html[^>]*>/i.test(text),
    head: /<head[^>]*>/i.test(text),
    body: /<body[^>]*>/i.test(text),
    header: /<header/i.test(text),
    nav: /<nav/i.test(text),
    main: /<main/i.test(text),
    footer: /<footer/i.test(text),
    title: /<title[^>]*>[\s\S]+?<\/title>/i.test(text),
    h1Unico: (text.match(/<h1\b/gi) || []).length === 1,
    dataPage: /data-page\s*=\s*["'][^"']+["']/i.test(text),
    linkCSS: /style\.css/i.test(text),
    linkJS: /script\.js/i.test(text),
    accesible: /aria-|role=|<label/i.test(text),
    cssSeparado: !/<style\b/i.test(text),
    jsSeparado: !/<script\b/i.test(text),
  });
}

function scoreCSSMulti(text) {
  return scoreChecks({
    ...scoreCSS(text).checks,
    clamp: /clamp\s*\(/i.test(text),
    keyframes: (text.match(/@keyframes/gi) || []).length >= 2,
    mediaQueries: (text.match(/@media/gi) || []).length >= 2,
    reducedMotion: /prefers-reduced-motion/i.test(text),
    focusVisible: /:focus-visible/.test(text),
    tokens: (text.match(/--[\w-]+\s*:/g) || []).length >= 4,
    texturaOGrano: /stroke\s*=\s*["']currentColor["']/i.test(text) || /repeating-linear-gradient/i.test(text),
  });
}

async function scoreJSMulti(text) {
  const checks = scoreChecks({
    eventListener: /addEventListener/.test(text),
    dom: /getElementById|querySelector/.test(text),
    funcion: /function\s+\w+|const\s+\w+\s*=\s*\([^)]*\)\s*=>/.test(text),
    validacion: /validity|checkValidity|preventDefault|trim\(/.test(text),
    noJQuery: !/\$\s*\(|jQuery/.test(text),
    noHTML: !/<!DOCTYPE|<html/i.test(text),
    localStorage: /localStorage/.test(text),
    observer: /IntersectionObserver/.test(text),
    hooks: ["data-nav-toggle", "data-theme-toggle", "data-faq-toggle", "data-price-toggle", "data-contacto"]
      .every((hook) => text.includes(hook)),
    sinFetch: !/\bfetch\s*\(/.test(text),
    sinEval: !/\beval\s*\(|new\s+Function\s*\(/.test(text),
  });
  const syntax = await validateSyntax(text, "javascript");
  return {
    ...checks,
    sintaxis: syntax.supported ? { valida: syntax.valid, error: syntax.error } : { valida: null, motivo: syntax.error },
    puntuacion: Math.max(0, checks.puntuacion - (syntax.valid === false ? 30 : 0)),
  };
}

const scoreSixFiles = (scores) => Math.round(
  Object.values(scores).reduce((sum, item) => sum + (item?.puntuacion || 0), 0)
  / Object.keys(scores).length,
);

const normalizeToolExecutions = (executions = []) => (Array.isArray(executions) ? executions : []).map((execution) => ({
  tool: execution.toolAlias || execution.toolName || "unknown_tool",
  toolName: execution.toolName || execution.toolAlias || null,
  ok: execution.isError !== true,
  deduplicated: Boolean(execution.deduplicated),
  arguments: execution.arguments || null,
  result: execution.rawResult ?? execution.textResult ?? null,
}));

const toolResultText = (execution) => {
  const value = execution?.result;
  if (value == null) return "";
  return typeof value === "string" ? value : JSON.stringify(value);
};

async function callAgent({
  target,
  taskType,
  prompt,
  history = [],
  system,
  timeoutMs,
  autoCompact,
  maxTokensOverride,
  retryTruncation = RETRY_TRUNCATION,
  providerOverrides = {},
  presetTaskType,
  enhanced = false,
  enhancedOptions = {},
  tools = {},
  toolHandlers = {},
  capabilities,
  preSearch,
  webSearchOptions,
  webSearchFn,
}) {
  const maxTokens = Number(maxTokensOverride) > 0
    ? Number(maxTokensOverride)
    : tokensFor(target, taskType);
  // El valor de la política es un mínimo sugerido; nunca bajamos del techo
  // base de la tarea (P06 necesita bastante más que chat).
  const effectiveTimeout = Math.max(
    Number(timeoutMs) || 0,
    TIMEOUT_BASE[taskType] || 120000,
  );
  // El adapter usa `timeout` para el cliente OpenAI y `responseTimeout` para
  // el AbortSignal de la ejecución. Se reconstruye por intento para poder
  // subir `maxTokens` sin tocar el resto de la configuración.
  const makeConfig = (tokens) => getModelConfig(target.model, presetTaskType || taskType, {
    baseUrl: target.baseUrl,
    maxTokens: tokens,
    timeout: effectiveTimeout,
    responseTimeout: effectiveTimeout,
    ...(system ? { system } : {}),
    ...(PROVIDER_OVERRIDE ? { provider: PROVIDER_OVERRIDE } : {}),
    ...(TEMPERATURE == null ? {} : { temperature: TEMPERATURE }),
    ...providerOverrides,
  });

  const effectiveCapabilities = capabilities || {
    terminal: false, web: false, mcp: false,
    documents: false, artifacts: false, filesystem: false,
  };

  const started = Date.now();
  // Cada intento tiene su propio reloj: un primer intento que se cortó por
  // tokens no debe consumir el presupuesto del segundo.
  let controller;
  let timer;

  try {
    const presupuestos = [maxTokens];
    // Solo código: es donde un corte a mitad de sentencia destruye toda la
    // puntuación. Chat/web ya tienen sus propios reintentos y presupuestos.
    const permitirReintento = retryTruncation && (presetTaskType || taskType) === "code";
    const reintentos = { porTruncamiento: 0, presupuestos, senales: [] };
    let configUsada;
    let result;
    for (let intento = 0; ; intento += 1) {
      const intentoController = new AbortController();
      controller = intentoController;
      timer = setTimeout(
        () => intentoController.abort(new Error("E2E global timeout")),
        effectiveTimeout + 5000,
      );
      const config = makeConfig(presupuestos[intento]);
      configUsada = config;
      const comunes = {
        provider: config,
        messages: [...history, { role: "user", content: prompt }],
        signal: controller.signal,
        ...(RUNTIME_PROFILE ? { runtimeProfile: RUNTIME_PROFILE } : {}),
        ...(TASK_SCOPED_GUIDANCE
          ? { taskScopedGuidance: true, guidanceTags: [presetTaskType || taskType] }
          : {}),
      };
      if (enhanced) {
        result = await enhancedAskAgent({ ...enhancedOptions, ...comunes });
      } else {
        result = await askAgent({
          ...comunes,
          capabilities: effectiveCapabilities,
          includeDiagnostics: true,
          // Capacidad genérica del harness: reparar cercos/envolventes/recortes
          // antes de puntuar. Se pasa el tipo de tarea canónico (web, code, chat…)
          // para que la reparación solo opere cuando se espera código.
          postProcess: { repair: true, language: presetTaskType || taskType },
          autoCompact,
          tools,
          toolHandlers,
          ...(preSearch !== undefined ? { preSearch } : {}),
          ...(webSearchOptions ? { webSearch: webSearchOptions } : {}),
          ...(webSearchFn ? { webSearchFn } : {}),
        });
      }
      const diagnosticosIntento = result?.diagnostics || result?.diagnosticos || {};
      // El proveedor no siempre marca el corte (y el postProcess puede cerrar
      // el cerco antes de reportarlo), así que se añaden las señales propias
      // del harness calculadas sobre el texto devuelto.
      const senalesIntento = [...new Set([
        ...(diagnosticosIntento.respuestaTruncada || []),
        ...detectarTruncamiento(result?.text || "").senales,
      ])];
      reintentos.senales.push({ maxTokens: presupuestos[intento], senales: senalesIntento });
      clearTimeout(timer);
      timer = undefined;
      const siguiente = debeReintentarPorTruncamiento({
        habilitado: permitirReintento,
        intento,
        senales: senalesIntento,
        maxTokens,
      });
      if (siguiente) {
        presupuestos.push(siguiente);
        reintentos.porTruncamiento = 1;
        continue;
      }
      break;
    }

    const duracionMs = Date.now() - started;
    const usage = result?.usage || result?.diagnosticos?.usage || null;
    const diagnosticos = result?.diagnostics || result?.diagnosticos || {};
    const toolExecutions = normalizeToolExecutions(
      result?.diagnostics?.toolExecutions || result?.toolExecutions,
    );
    return {
      ok: true,
      duracionMs,
      texto: result?.text || "",
      // Señales genéricas del harness: permiten reintentar un corte aunque la
      // reparación determinista haya cerrado el cerco y permita extraer bloque.
      truncado: Boolean(diagnosticos.respuestaTruncada?.length),
      senalesTruncamiento: diagnosticos.respuestaTruncada || [],
      reparaciones: diagnosticos.reparacionesAplicadas || [],
      usage,
      tokensPorSegundo: usage?.tokens_per_second || null,
      compaction: result?.compaction || result?.diagnosticos?.compaction || null,
      intentos: result?.intentos || result?.diagnosticos?.intentos || null,
      mejoras: result?.mejorasAplicadas || null,
      comportamiento: result?.comportamiento || result?.diagnosticos?.comportamiento || null,
      reintentos,
      systemPrompt: configUsada.system || system || null,
      herramientasAnunciadas: Object.keys(tools || {}),
      hasTools: Boolean(result?.hasTools),
      usedWeb: Boolean(result?.usedWeb),
      webQuery: result?.webQuery || "",
      webSource: result?.webSource || null,
      webResults: result?.webResults || [],
      toolExecutions,
      config: {
        model: target.model,
        baseUrl: target.baseUrl,
        taskType,
        presetTaskType: presetTaskType || taskType,
        maxTokens: presupuestos[presupuestos.length - 1],
        timeoutMs: effectiveTimeout,
        temperature: configUsada.temperature,
        top_p: configUsada.top_p,
        top_k: configUsada.top_k,
        repeat_penalty: configUsada.repeat_penalty,
        num_ctx: configUsada.num_ctx,
        toolChoice: configUsada.toolChoice ?? configUsada.tool_choice ?? null,
      },
    };
  } catch (error) {
    return {
      ok: false,
      duracionMs: Date.now() - started,
      texto: "",
      error: String(error?.message || error),
      herramientasAnunciadas: Object.keys(tools || {}),
      hasTools: false,
      usedWeb: false,
      toolExecutions: [],
      config: { model: target.model, baseUrl: target.baseUrl, taskType, timeoutMs: effectiveTimeout },
    };
  } finally {
    if (timer) clearTimeout(timer);
  }
}

async function runP01(target, policy) {
  const timeout = timeoutFor(policy, target, "chat");
  const result = await callAgent({
    target,
    taskType: "chat",
    prompt: "Explica en máximo 3 oraciones qué es React y para qué sirve.",
    timeoutMs: timeout,
  });
  recordTimeout(policy, target, "chat", result);
  return {
    exito: result.ok,
    duracionMs: result.duracionMs,
    tokensPorSegundo: result.tokensPorSegundo,
    respuesta: result.texto?.slice(0, 300),
    error: result.error || null,
    systemPromptEnviado: Boolean(result.systemPrompt),
    config: result.config,
  };
}

function getLocalIPv4() {
  const interfaces = os.networkInterfaces();
  for (const entries of Object.values(interfaces)) {
    for (const entry of entries || []) {
      if (entry.family === "IPv4" && !entry.internal && entry.address) {
        return entry.address;
      }
    }
  }
  return "127.0.0.1";
}

const forcedToolChoice = (name) => ({
  type: "function",
  function: { name: sanitizeToolName(name) },
});

async function callP02WithFallback({
  target,
  policy,
  prompt,
  tools,
  toolHandlers,
  capabilities,
  preSearch,
  webSearchOptions,
  webSearchFn,
  forcedTool,
}) {
  const timeout = timeoutFor(policy, target, "tools");
  const baseArgs = {
    target,
    taskType: "tools",
    presetTaskType: "chat",
    prompt,
    timeoutMs: timeout,
    tools,
    toolHandlers,
    capabilities,
    preSearch,
    webSearchOptions,
    webSearchFn,
  };

  const herramientasAnunciadas = Object.keys(tools || {});
  const first = await callAgent(baseArgs);
  recordTimeout(policy, target, "tools", first);
  first.toolChoiceForzado = false;

  const llamoHerramienta = (attempt) => attempt.toolExecutions
    .some((execution) => execution.tool === forcedTool && execution.ok);
  if (llamoHerramienta(first)) {
    return {
      intentos: [first],
      resultado: first,
      duracionMs: first.duracionMs,
      herramientasAnunciadas,
      toolsOfrecidos: first.hasTools ? herramientasAnunciadas : [],
    };
  }

  // Los modelos pequeños a veces ignoran la tool aunque esté expuesta. El
  // segundo intento fuerza `tool_choice` para medir la herramienta en sí, no
  // solo la docilidad del modelo al decidir cuándo usarla.
  const second = await callAgent({
    ...baseArgs,
    providerOverrides: { toolChoice: forcedToolChoice(forcedTool) },
  });
  recordTimeout(policy, target, "tools", second);
  second.toolChoiceForzado = true;
  return {
    intentos: [first, second],
    resultado: second.ok ? second : first,
    duracionMs: first.duracionMs + second.duracionMs,
    herramientasAnunciadas,
    toolsOfrecidos: [first, second].some((intento) => intento.hasTools) ? herramientasAnunciadas : [],
  };
}

const allExecutions = (intentos) => intentos.flatMap((intento) => intento.toolExecutions || []);
const allWebResults = (intentos) => intentos.flatMap((intento) => intento.webResults || []);

async function runP02LocalIp(target, policy) {
  const ipEsperada = getLocalIPv4();
  const herramientas = {
    get_local_ip: {
      description: "Devuelve la dirección IPv4 no loopback de la máquina local donde corre el agente.",
      inputSchema: {
        type: "object",
        properties: {},
        additionalProperties: false,
      },
      policy: { oneShot: true },
      handler: async () => ({ ok: true, ip: ipEsperada }),
    },
  };

  const { intentos, resultado, duracionMs, herramientasAnunciadas, toolsOfrecidos } = await callP02WithFallback({
    target,
    policy,
    prompt: "Llama a la herramienta get_local_ip para obtener la dirección IPv4 local de esta máquina. Responde únicamente con la IP que devuelva la herramienta, sin inventar datos.",
    tools: { get_local_ip: true },
    toolHandlers: herramientas,
    capabilities: {
      terminal: false, web: false, mcp: false,
      documents: false, artifacts: false, filesystem: false,
      tools: { get_local_ip: true },
    },
    forcedTool: "get_local_ip",
  });

  const ejecuciones = allExecutions(intentos);
  const ipToolOk = ejecuciones.some((execution) => (
    execution.tool === "get_local_ip"
    && execution.ok
    && toolResultText(execution).includes(ipEsperada)
  ));
  const respuestaIncluyeIp = resultado.texto.includes(ipEsperada);

  return {
    exito: resultado.ok && ipToolOk && respuestaIncluyeIp,
    duracionMs,
    ipEsperada,
    herramientaLlamada: ejecuciones.some((execution) => execution.tool === "get_local_ip"),
    herramientaOk: ipToolOk,
    respuestaIncluyeIp,
    herramientasAnunciadas,
    toolsOfrecidos,
    toolChoiceForzado: intentos.some((intento) => intento.toolChoiceForzado),
    respuesta: resultado.texto?.slice(0, 300),
    ejecuciones,
    intentos: intentos.map((intento) => ({
      duracionMs: intento.duracionMs,
      exito: intento.ok,
      herramientasAnunciadas: intento.herramientasAnunciadas || [],
      toolsOfrecidos: intento.hasTools ? (intento.herramientasAnunciadas || []) : [],
      hasTools: Boolean(intento.hasTools),
      toolChoice: intento.config?.toolChoice ?? null,
      toolChoiceForzado: intento.toolChoiceForzado,
      error: intento.error || null,
    })),
    error: resultado.error || null,
    config: resultado.config,
  };
}

/** Fixture determinista: misma forma que `webSearch`, sin tocar la red. */
const offlineWebSearch = async ({ query = "", maxResults = 3 } = {}) => ({
  ok: true,
  source: "fixture-offline",
  query,
  results: Array.from({ length: Math.min(Number(maxResults) || 3, 3) }, (_, index) => ({
    title: index === 0 ? "Capital de Ecuador: Quito" : `Resultado fixture ${index + 1} para ${query}`,
    url: `https://fixture.local/?q=${encodeURIComponent(query)}&n=${index + 1}`,
    snippet: index === 0
      ? "Según la fuente fixture, la capital de Ecuador es Quito."
      : "Dato complementario del fixture sin conexión.",
  })),
  errors: [],
});

async function runP02Web(target, policy) {
  const datoEsperado = "Quito";
  const { intentos, resultado, duracionMs, herramientasAnunciadas, toolsOfrecidos } = await callP02WithFallback({
    target,
    policy,
    prompt: "Busca en internet cuál es la capital de Ecuador. Usa la herramienta web_search con esa pregunta y responde únicamente con el nombre de la capital que aparezca en los resultados. No respondas de memoria.",
    tools: { web_search: true },
    toolHandlers: {},
    capabilities: {
      terminal: false, web: true, mcp: false,
      documents: false, artifacts: false, filesystem: false,
    },
    preSearch: false,
    webSearchOptions: {
      maxResults: 3,
      timeoutMs: 15000,
      maxInjectedContextChars: 3000,
    },
    webSearchFn: OFFLINE ? offlineWebSearch : undefined,
    forcedTool: "web_search",
  });

  const ejecuciones = allExecutions(intentos);
  const resultados = allWebResults(intentos);
  const webToolOk = ejecuciones.some((execution) => execution.tool === "web_search" && execution.ok);
  const resultadosContienenDato = resultados.some((item) => (
    new RegExp(datoEsperado, "i").test(`${item.title || ""} ${item.snippet || ""}`)
  ));
  const respuestaContieneDato = new RegExp(datoEsperado, "i").test(resultado.texto || "");

  return {
    exito: resultado.ok && webToolOk && resultadosContienenDato && respuestaContieneDato,
    duracionMs,
    datoEsperado,
    herramientaLlamada: ejecuciones.some((execution) => execution.tool === "web_search"),
    herramientaOk: webToolOk,
    resultadosContienenDato,
    respuestaContieneDato,
    herramientasAnunciadas,
    toolsOfrecidos,
    usedWeb: Boolean(resultado.usedWeb),
    webQuery: resultado.webQuery || null,
    webSource: resultado.webSource || null,
    toolChoiceForzado: intentos.some((intento) => intento.toolChoiceForzado),
    respuesta: resultado.texto?.slice(0, 300),
    resultadosWeb: resultados.slice(0, 5),
    ejecuciones,
    intentos: intentos.map((intento) => ({
      duracionMs: intento.duracionMs,
      exito: intento.ok,
      herramientasAnunciadas: intento.herramientasAnunciadas || [],
      toolsOfrecidos: intento.hasTools ? (intento.herramientasAnunciadas || []) : [],
      hasTools: Boolean(intento.hasTools),
      toolChoice: intento.config?.toolChoice ?? null,
      toolChoiceForzado: intento.toolChoiceForzado,
      error: intento.error || null,
    })),
    error: resultado.error || null,
    config: resultado.config,
  };
}

async function runP02(target, policy) {
  const ip = await runP02LocalIp(target, policy);
  const web = await runP02Web(target, policy);
  return {
    exito: ip.exito && web.exito,
    ip,
    web,
  };
}

async function runP03(target, policy) {
  const textos = [
    "Mi nombre es María y tengo una clínica veterinaria llamada Patitas Felices.",
    "Atendemos perros, gatos, aves y conejos. Ofrecemos consultas, cirugías y hospitalización.",
    "¿Puedes recordar cuál es mi nombre y el nombre de mi clínica?",
    "¿Qué servicios ofrecemos en la clínica?",
  ];
  const history = [];
  const turnos = [];

  for (const texto of textos) {
    const timeout = timeoutFor(policy, target, "chat");
    const result = await callAgent({ target, taskType: "chat", prompt: texto, history, timeoutMs: timeout });
    recordTimeout(policy, target, "chat", result);
    turnos.push({
      usuario: texto,
      respuesta: result.texto,
      exito: result.ok,
      duracionMs: result.duracionMs,
      error: result.error || null,
    });
    if (result.ok) {
      history.push({ role: "user", content: texto });
      history.push({ role: "assistant", content: result.texto });
    }
  }

  const t3 = turnos[2]?.respuesta || "";
  const t4 = turnos[3]?.respuesta || "";
  return {
    exito: turnos.every((turno) => turno.exito),
    historialEnviado: true,
    recuerdaNombre: checksMemoria.recuerdaNombre(t3),
    recuerdaClinica: checksMemoria.recuerdaClinica(t3),
    recuerdaServicios: checksMemoria.recuerdaServicios(t4),
    turnos,
  };
}

async function runP04(target, policy) {
  const history = [];
  for (let index = 0; index < 45; index += 1) {
    history.push({
      role: "user",
      content: `Mensaje ${index}: contexto de relleno con detalles operativos de la prueba ${index}. `.repeat(4),
    });
    history.push({
      role: "assistant",
      content: `Respuesta ${index}: confirmado el contexto ${index}. `.repeat(4),
    });
  }
  // Dato enterrado al inicio: solo sobrevivirá si la compactación funciona.
  history.splice(2, 0, {
    role: "user",
    content: "DATO CLAVE IMPORTANTE: el color favorito del equipo es verdeota-73.",
  });

  const summarize = async (messages) => messages
    .map((message) => String(message?.content || ""))
    .filter((content) => /DATO CLAVE|color favorito/i.test(content))
    .join("\n") || "Sin datos clave";

  const timeout = timeoutFor(policy, target, "longContext");
  const result = await callAgent({
    target,
    taskType: "longContext",
    prompt: "Usando el dato clave de la conversación, ¿cuál es el color favorito del equipo? Responde solo el color.",
    history,
    timeoutMs: timeout,
    // Forzamos una ventana conocida para que el umbral del 25% sea verificable.
    providerOverrides: { contextLength: 16384 },
    autoCompact: {
      thresholdPercent: 25,
      strategy: "summary",
      keepLastMessages: 4,
      summarize,
    },
  });
  recordTimeout(policy, target, "longContext", result);

  return {
    exito: result.ok,
    compactionTriggered: Boolean(result.compaction?.triggered),
    compaction: result.compaction,
    recuerdaDato: checksMemoria.recuerdaDato(result.texto),
    respuesta: result.texto?.slice(0, 300),
    error: result.error || null,
  };
}

async function runP05(target, policy) {
  const tareas = [
    {
      lenguaje: "javascript",
      prompt: "Escribe una función isValidEmail(email) en JavaScript que valide un email básico. Devuelve solo el código.",
    },
    {
      lenguaje: "python",
      prompt: "Escribe una función leer_archivo(ruta) en Python que lea un archivo de texto y maneje errores. Devuelve solo el código.",
    },
  ];
  const salidas = {};

  for (const tarea of tareas) {
    const timeout = timeoutFor(policy, target, "code");
    const result = await callAgent({ target, taskType: "code", prompt: tarea.prompt, timeoutMs: timeout });
    recordTimeout(policy, target, "code", result);
    const codigo = firstBlock(result.texto, tarea.lenguaje);
    const calidad = await scoreCode(codigo, tarea.lenguaje);
    salidas[tarea.lenguaje] = {
      exito: result.ok,
      duracionMs: result.duracionMs,
      calidad,
      codigo: calidad.codigo || codigo,
      // La reparación puede haberse aplicado en `askAgent` (postProcess) y/o
      // al puntuar. Se unen ambas para que el informe no atribuya al modelo un
      // arreglo que hizo el harness antes de extraer el bloque.
      reparaciones: [...new Set([...(result.reparaciones || []), ...(calidad.reparaciones || [])])],
      senalesTruncamiento: [...new Set([...(result.senalesTruncamiento || []), ...(calidad.senalesTruncamiento || [])])],
      reintentos: result.reintentos || null,
      error: result.error || null,
      systemPromptEnviado: Boolean(result.systemPrompt),
    };
  }

  const funcionales = Object.values(salidas)
    .map((item) => item.calidad?.funcional)
    .filter((item) => item?.soportado);
  return {
    exito: Object.values(salidas).every((item) => item.exito),
    puntuacionMedia: Math.round(
      Object.values(salidas).reduce((sum, item) => sum + (item.calidad?.puntuacion || 0), 0) / tareas.length,
    ),
    funcionalMedia: funcionales.length
      ? Math.round(funcionales.reduce((sum, item) => sum + item.puntuacion, 0) / funcionales.length)
      : null,
    funcionalOk: funcionales.length > 0 && funcionales.every((item) => item.ok),
    salidas,
  };
}

const P06_BLOCK_REQUIREMENTS = Object.freeze({
  html: "DOCTYPE, header, formulario y enlaces a style.css y script.js",
  css: ":root, :hover y @media",
  js: "addEventListener, validación de formulario y DOM",
});

const instruccionBloqueP06 = (language) => [
  `Genera ÚNICAMENTE el contenido completo de ${language} para una landing responsive de clínica veterinaria.`,
  `Requisitos: ${P06_BLOCK_REQUIREMENTS[language]}.`,
  `Usa un bloque Markdown etiquetado como \`${language}\`. Empieza con \`\`\`${language}\` y termina con \`\`\`; sin texto antes ni después y sin otros archivos.`,
].join("\n");

async function runP06(target, policy) {
  const prompt = `Crea una landing page responsive para una clínica veterinaria.
Genera TRES bloques de código separados y etiquetados:
\`\`\`html -> index.html con DOCTYPE, header, formulario y enlaces a style.css y script.js
\`\`\`css -> style.css con :root, :hover y @media
\`\`\`js -> script.js con addEventListener, validación de formulario y DOM
No incluyas explicaciones fuera de los bloques.`;

  const timeout = timeoutFor(policy, target, "web");
  let modoGeneracion = "monolitico";
  let result;
  if (PROFILE_WEB_STRATEGY?.generation === "per-file") {
    // El perfil midió una generación monopartita lenta o inconclusa: se piden
    // los tres bloques por separado, con un techo acotado por archivo.
    modoGeneracion = "por-archivo";
    const bloquesGenerados = {};
    const llamadasPorArchivo = [];
    let duracionTotal = 0;
    for (const language of ["html", "css", "js"]) {
      const llamada = await callAgent({
        target,
        taskType: "web",
        prompt: instruccionBloqueP06(language),
        timeoutMs: PROFILE_WEB_STRATEGY.timeoutMsPerFile ?? timeout,
        maxTokensOverride: PROFILE_WEB_STRATEGY.maxTokensPerFile ?? MAX_TOKENS_POR_BLOQUE[language],
      });
      llamadasPorArchivo.push({ language, duracionMs: llamada.duracionMs, error: llamada.error });
      duracionTotal += llamada.duracionMs || 0;
      recordTimeout(policy, target, "web", llamada);
      const code = firstBlock(llamada.texto, language);
      if (code) bloquesGenerados[language] = code;
    }
    result = {
      ok: ["html", "css", "js"].every((language) => Boolean(bloquesGenerados[language])),
      texto: ["html", "css", "js"]
        .filter((language) => bloquesGenerados[language])
        .map((language) => `\`\`\`${language}\n${bloquesGenerados[language]}\n\`\`\``)
        .join("\n\n"),
      duracionMs: duracionTotal,
      truncado: false,
      error: llamadasPorArchivo.find((llamada) => llamada.error)?.error || null,
      systemPrompt: null,
      porArchivo: llamadasPorArchivo,
    };
  } else {
    result = await callAgent({ target, taskType: "web", prompt, timeoutMs: timeout });
    recordTimeout(policy, target, "web", result);
  }

  // Opt-in continuation: resume the truncated single HTML block once with a
  // small budget, then repair only verified duplication at the join.
  let continuacionWeb = null;
  if (
    CONTINUE_WEB
    && result.ok
    && result.truncado
    && /<html\b/i.test(result.texto)
    && !/<\/html\s*>/i.test(result.texto)
  ) {
    const iniciado = Date.now();
    const resultadoContinuacion = await callAgent({
      target,
      taskType: "web",
      prompt: DEFAULT_CONTINUATION_INSTRUCTION,
      history: [
        { role: "user", content: prompt },
        { role: "assistant", content: result.texto },
      ],
      timeoutMs: timeout,
      maxTokensOverride: MAX_CONTINUATION_TOKENS,
    });
    const empalme = repairContinuationJoin(result.texto, resultadoContinuacion.texto);
    const normalizado = normalizeRoleForm(empalme.text);
    result.texto = normalizado.text;
    result.truncado = !/<\/html\s*>/i.test(normalizado.text);
    result.usage = resultadoContinuacion.usage || result.usage;
    result.senalesTruncamiento = result.truncado ? result.senalesTruncamiento : [];
    continuacionWeb = {
      ok: resultadoContinuacion.ok,
      duracionMs: Date.now() - iniciado,
      maxTokens: MAX_CONTINUATION_TOKENS,
      repairs: [...empalme.repairs, ...normalizado.repairs],
      usage: resultadoContinuacion.usage,
      closesHtml: !result.truncado,
      error: resultadoContinuacion.error || null,
    };
  }

  const bloquesIniciales = blocksByLanguage(result.texto);
  const embebidosIniciales = bloquesIniciales.html
    ? extractEmbeddedAssets(bloquesIniciales.html)
    : EMBEDIDOS_VACIOS;
  const faltantes = result.ok
    ? missingBlockLanguages(result.texto, { embedded: embebidosIniciales })
    : [];

  // `MAX_TOKENS.web` es ajustado (600 en remoto): es normal que el tercer
  // archivo se trunque. Pedir solo lo que falta recupera el bloque sin
  // repetir los dos anteriores ni pagar una regeneración completa.
  let continuacion = null;
  let bloques = bloquesIniciales;
  if (faltantes.length) {
    const nombres = { html: "index.html", css: "style.css", js: "script.js" };
    const requisitos = {
      html: "DOCTYPE, header, formulario y enlaces a style.css y script.js",
      css: ":root, :hover y @media",
      js: "addEventListener, validación de formulario y DOM",
    };
    const promptContinuacion = faltantes.length === 1
      ? [
          `Devuelve ÚNICAMENTE el contenido de ${nombres[faltantes[0]]} en un bloque Markdown etiquetado como \`${faltantes[0]}\`.`,
          `Requisitos: ${requisitos[faltantes[0]]}.`,
          "Sin HTML, sin CSS, sin explicaciones y sin repetir otros archivos.",
        ].join("\n")
      : [
          `Devuelve ÚNICAMENTE ${faltantes.map((key) => nombres[key]).join(" y ")}, cada archivo en su bloque Markdown etiquetado (\`${faltantes.join("`, `")}\`).`,
          `Requisitos: ${faltantes.map((key) => `${key}: ${requisitos[key]}`).join("; ")}.`,
          "Sin explicaciones y sin repetir otros archivos.",
        ].join("\n");
    const iniciado = Date.now();
    // El modelo puede repetir los archivos anteriores aunque se le pida lo
    // contrario; darle el doble de techo evita que el bloque faltante se
    // trunque otra vez por el límite ajustado de `web`.
    const maxTokensContinuacion = Math.min(tokensFor(target, "web") * 2, 1800);
    const resultadoContinuacion = await callAgent({
      target,
      taskType: "web",
      prompt: promptContinuacion,
      timeoutMs: timeout,
      maxTokensOverride: maxTokensContinuacion,
    });
    continuacion = {
      faltantes,
      ok: resultadoContinuacion.ok,
      duracionMs: Date.now() - iniciado,
      maxTokens: maxTokensContinuacion,
      texto: resultadoContinuacion.texto,
      error: resultadoContinuacion.error || null,
    };
    // El modelo suele repetir los archivos anteriores y dejar el último cerco
    // sin cerrar. Reparar antes de fusionar permite rescatar ese bloque; la
    // señal de truncamiento se conserva para no confundirlo con uno completo.
    const reparada = repararRespuesta(resultadoContinuacion.texto, { language: "web" });
    continuacion.reparaciones = reparada.reparaciones;
    continuacion.senalesTruncamiento = reparada.senales;
    bloques = mergeBlocks(result.texto, reparada.text);
  }

  const embebidos = bloques.html ? extractEmbeddedAssets(bloques.html) : EMBEDIDOS_VACIOS;
  const css = bloques.css || embebidos.css;
  const js = bloques.js || embebidos.js;
  const htmlParaValidar = bloques.html || (embebidos.css || embebidos.js ? result.texto : null);
  const selfContained = htmlParaValidar ? validateSelfContainedWeb(htmlParaValidar) : null;

  const [htmlScore, cssScore, jsScore] = await Promise.all([
    bloques.html ? Promise.resolve(scoreHTML(bloques.html)) : Promise.resolve(null),
    css ? Promise.resolve(scoreCSS(css)) : Promise.resolve(null),
    js ? scoreJS(js) : Promise.resolve(null),
  ]);
  const scores = { html: htmlScore, css: cssScore, js: jsScore };
  const funcional = validateLandingWiring({ html: bloques.html, css, js });

  return {
    exito: result.ok,
    modoGeneracion,
    duracionMs: result.duracionMs,
    porArchivo: result.porArchivo || null,
    continuacion,
    continuacionWeb,
    selfContained,
    funcional,
    bloquesEncontrados: Object.keys(bloques),
    archivosEvaluados: {
      html: Boolean(bloques.html),
      css: Boolean(bloques.css),
      js: Boolean(bloques.js),
      cssIncrustado: !bloques.css && Boolean(embebidos.css),
      jsIncrustado: !bloques.js && Boolean(embebidos.js),
      cssTruncado: !bloques.css && Boolean(embebidos.css) && embebidos.cssTruncado,
      jsTruncado: !bloques.js && Boolean(embebidos.js) && embebidos.jsTruncado,
    },
    calidad: scores,
    puntuacionMedia: scoreThreeFiles(scores),
    codigo: { ...bloques, css: css || undefined, js: js || undefined },
    respuestaCruda: result.texto,
    error: result.error || null,
    systemPromptEnviado: Boolean(result.systemPrompt),
  };
}

async function loadMultipagePrompt() {
  const contenido = await fs.readFile(path.join(SCRIPT_DIR, "prompts/landing_multipagina.md"), "utf8");
  const marcador = "## PROMPT";
  const indice = contenido.indexOf(marcador);
  return (indice >= 0 ? contenido.slice(indice + marcador.length) : contenido).trim();
}

const REQUISITOS_BLOQUE = {
  "index.html": "DOCTYPE, header/nav/main/footer, h1 único, hero asimétrico, marquesina, testimonio y CTA; data-page=\"index\"; enlaces a style.css y script.js",
  "servicios.html": "DOCTYPE, 4 fichas de servicios e índice lateral; data-page=\"servicios\"; enlaces a style.css y script.js",
  "precios.html": "DOCTYPE, 3 planes con data-mensual/data-anual y data-price-toggle; data-page=\"precios\"; enlaces a style.css y script.js",
  "contacto.html": "DOCTYPE, form data-contacto con los cinco campos, data-form-exito, horarios y dirección; data-page=\"contacto\"; enlaces a style.css y script.js",
  "style.css": ":root con al menos 4 tokens, clamp(), 2 @keyframes, 2 @media, :focus-visible y prefers-reduced-motion",
  "script.js": "vanilla; hooks data-nav-toggle/data-theme-toggle/data-faq-toggle/data-price-toggle/data-contacto/data-form-exito/data-scroll-progress/data-reveal; localStorage, IntersectionObserver y validación de formulario",
};

const tipoBloque = (filePath) => (filePath.endsWith(".css") ? "css" : filePath.endsWith(".js") ? "js" : "html");

const CONTEXTO_MULTIPAGINA = "Contexto: landing de «Patitas Felices», clínica veterinaria. "
  + "Cuatro páginas (index, servicios, precios, contacto) comparten style.css y script.js.";

/** Prompt corto y explícito: el prompt completo de 6 bloques inducía a truncar. */
const instruccionArchivo = (filePath, etiqueta, reintento = false) => [
  CONTEXTO_MULTIPAGINA,
  `Devuelve ÚNICAMENTE el contenido completo de ${filePath}.`,
  `Usa un bloque Markdown etiquetado como \`${etiqueta}\`.`,
  `La primera línea dentro del bloque debe ser el comentario \`<!-- ${filePath} -->\`.`,
  `Requisitos: ${REQUISITOS_BLOQUE[filePath]}.`,
  `Empieza la respuesta con \`\`\`${etiqueta}\` y termínala con \`\`\`; sin texto antes ni después, sin explicaciones y sin otros archivos.`,
  ...(reintento
    ? ["IMPORTANTE: tu respuesta anterior quedó cortada. Genera el archivo entero y CIERRA el bloque con ```."]
    : []),
].join("\n");

// Tope de pared para la suite: seis llamadas de 420 s cada una daban corridas
// de 25 min. Si se alcanza, los archivos no intentados se marcan como omitidos
// por el harness (no como fallo del modelo).
const DEADLINE_WEBCOMPLEX_MS = 900000;

async function runWebComplex(target, policy) {
  const iniciado = Date.now();
  const deadline = iniciado + DEADLINE_WEBCOMPLEX_MS;
  const promptCompleto = await loadMultipagePrompt();
  const timeoutInicial = timeoutFor(policy, target, "web-complex");
  const llamadas = [];
  const respuestasPorLlamada = [];
  const bloques = {};

  const registrar = (archivo, etiqueta, resultado, maxTokens) => {
    const texto = resultado.texto || "";
    const entrada = {
      archivo,
      etiqueta,
      ok: resultado.ok,
      duracionMs: resultado.duracionMs,
      maxTokens,
      error: resultado.error || null,
      longitudTexto: texto.length,
      fences: fenceBalance(texto),
      reparaciones: resultado.reparaciones || [],
      senalesTruncamiento: resultado.senalesTruncamiento || [],
      usage: resultado.usage || null,
      config: resultado.config,
      systemPromptEnviado: Boolean(resultado.systemPrompt),
      bloqueExtraido: false,
    };
    llamadas.push(entrada);
    if (texto) respuestasPorLlamada.push({ archivo, texto });
    return entrada;
  };

  const generarArchivo = async (filePath) => {
    const etiqueta = blockTagForPath(filePath);
    const maxTokens = MAX_TOKENS_POR_BLOQUE[tipoBloque(filePath)];
    let maxTokensIntento = maxTokens;
    let mejorCodigo = null;
    let mejorCompleto = false;
    for (let intento = 1; intento <= 2; intento += 1) {
      if (Date.now() > deadline) break;
      const resultado = await callAgent({
        target,
        taskType: "web-complex",
        presetTaskType: "web",
        prompt: instruccionArchivo(filePath, etiqueta, intento === 2),
        timeoutMs: timeoutFor(policy, target, "web-complex", maxTokensIntento),
        maxTokensOverride: maxTokensIntento,
      });
      const entrada = registrar(filePath, etiqueta, resultado, maxTokensIntento);
      if (resultado.ok) {
        recordTimeout(policy, target, "web-complex", resultado);
      }
      const extraido = blockForPath(resultado.texto, filePath);
      entrada.bloqueExtraido = extraido.completo;
      entrada.fuenteBloque = extraido.fuente;
      const truncado = resultado.truncado || fenceBalance(resultado.texto) % 2 === 1;
      const completo = extraido.code
        ? isCompleteBlock(tipoBloque(filePath), extraido.code)
        : false;
      entrada.truncado = truncado;
      entrada.completoEstructural = completo;

      // Completitud estructural antes que cercos o longitud: un reintento con
      // llaves sin cerrar no puede desplazar a un bloque válido, y un bloque
      // más largo pero cortado no puede ganar a uno completo.
      if (extraido.code && (
        !mejorCodigo
        || (!mejorCompleto && completo)
        || (mejorCompleto === completo && extraido.code.length > mejorCodigo.length)
      )) {
        mejorCodigo = extraido.code;
        mejorCompleto = completo;
        bloques[filePath] = mejorCodigo;
      }

      if (intento === 2 || (completo && !truncado && resultado.ok)) break;
      // Un reintento tras un corte con el mismo techo reproduce el corte.
      maxTokensIntento = Math.round(maxTokensIntento * 1.6);
    }
  };

  // Modo de estrés: una única respuesta con los seis bloques. En la primera
  // corrida real agotó 300 s sin entregar ninguno; por eso no es el default.
  if (WEB_GENERACION === "monolitico") {
    const resultado = await callAgent({
      target,
      taskType: "web-complex",
      presetTaskType: "web",
      prompt: promptCompleto,
      timeoutMs: timeoutInicial,
    });
    const entrada = registrar(null, null, resultado, tokensFor(target, "web-complex"));
    if (resultado.ok) {
      recordTimeout(policy, target, "web-complex", resultado);
      Object.assign(bloques, blocksByPath(resultado.texto));
    }
    entrada.bloquesEncontrados = Object.keys(blocksByPath(resultado.texto));
  }

  for (const filePath of Object.values(MULTIPAGE_BLOCKS)) {
    if (bloques[filePath] || Date.now() > deadline) continue;
    await generarArchivo(filePath);
  }

  const faltantesFinales = Object.values(MULTIPAGE_BLOCKS).filter((filePath) => !bloques[filePath]);
  const deadlineAlcanzado = Date.now() > deadline;
  const scores = {};
  for (const filePath of Object.values(MULTIPAGE_BLOCKS)) {
    const code = bloques[filePath];
    if (!code) {
      scores[filePath] = null;
    } else if (filePath.endsWith(".html")) {
      scores[filePath] = scoreMultiPageHTML(code);
    } else if (filePath.endsWith(".css")) {
      scores[filePath] = scoreCSSMulti(code);
    } else {
      scores[filePath] = await scoreJSMulti(code);
    }
  }

  const pages = Object.fromEntries(
    Object.entries(bloques).filter(([filePath]) => filePath.endsWith(".html")),
  );
  const funcional = validateMultiPage({
    pages,
    css: bloques["style.css"] || "",
    js: bloques["script.js"] || "",
  });

  return {
    exito: faltantesFinales.length === 0,
    bloquesCompletos: faltantesFinales.length === 0,
    modoGeneracion: WEB_GENERACION,
    deadlineAlcanzado,
    duracionMs: llamadas[0]?.duracionMs || 0,
    duracionTotalMs: llamadas.reduce((sum, item) => sum + item.duracionMs, 0),
    duracionParedMs: Date.now() - iniciado,
    faltantesFinales,
    llamadas,
    respuestasPorLlamada,
    funcional,
    originalidad: funcional.originalidad,
    bloquesEncontrados: Object.keys(bloques),
    archivosEvaluados: Object.fromEntries(
      Object.values(MULTIPAGE_BLOCKS).map((filePath) => [filePath, Boolean(bloques[filePath])]),
    ),
    calidad: scores,
    puntuacionMedia: scoreSixFiles(scores),
    codigo: bloques,
    error: llamadas.find((item) => item.error)?.error || null,
    systemPromptEnviado: llamadas.some((item) => item.systemPromptEnviado),
    config: llamadas[0]?.config || null,
  };
}

async function runIdioma(target, policy) {
  const prompts = {
    code: "Escribe una función isValidEmail(email) en JavaScript. Devuelve solo el código.",
    web: "Crea una landing page con bloques html, css y js para una clínica veterinaria.",
  };
  const resultados = {};

  for (const idioma of ["es", "en"]) {
    resultados[idioma] = {};
    for (const taskType of ["code", "web"]) {
      const system = getSystemPrompt(taskType, idioma);
      const timeout = timeoutFor(policy, target, taskType);
      const result = await callAgent({
        target,
        taskType,
        prompt: prompts[taskType],
        system,
        timeoutMs: timeout,
      });
      recordTimeout(policy, target, taskType, result);
      let calidad;
      let codigoParaGuardar;
      if (taskType === "code") {
        codigoParaGuardar = firstBlock(result.texto, "javascript");
        calidad = await scoreCode(codigoParaGuardar, "javascript");
      } else {
        const bloques = blocksByLanguage(result.texto);
        const embebidos = bloques.html ? extractEmbeddedAssets(bloques.html) : EMBEDIDOS_VACIOS;
        const cssTexto = bloques.css || embebidos.css;
        const jsTexto = bloques.js || embebidos.js;
        const [html, css, js] = await Promise.all([
          bloques.html ? Promise.resolve(scoreHTML(bloques.html)) : Promise.resolve(null),
          cssTexto ? Promise.resolve(scoreCSS(cssTexto)) : Promise.resolve(null),
          jsTexto ? scoreJS(jsTexto) : Promise.resolve(null),
        ]);
        calidad = {
          puntuacion: scoreThreeFiles({ html, css, js }),
          bloques: Object.keys(bloques),
          detalle: { html, css, js },
        };
        codigoParaGuardar = result.texto;
      }
      resultados[idioma][taskType] = {
        exito: result.ok,
        duracionMs: result.duracionMs,
        systemPrompt: result.systemPrompt,
        systemPromptChars: result.systemPrompt?.length || 0,
        calidad,
        codigo: codigoParaGuardar.slice(0, 6000),
        error: result.error || null,
      };
    }
  }

  return resultados;
}

async function runQuality(target, policy) {
  const timeout = timeoutFor(policy, target, "code");
  const prompt = "Escribe una función isValidEmail(email) en JavaScript que valide un email básico. Devuelve solo el código.";
  const result = await callAgent({
    target,
    taskType: "code",
    prompt,
    timeoutMs: timeout,
    enhanced: true,
    enhancedOptions: {
      taskType: "code",
      lenguaje: "javascript",
      // "auto" detecta el español del prompt; se puede forzar con "en"/"es".
      autoCorrect: true,
      maxCorrectionAttempts: 1,
      validarSintaxis: true,
      validarComportamiento: ({ texto, lenguaje }) => validateCodeBehavior(texto, lenguaje),
      validarComportamientoId: "code-behavior-v1",
      umbralPuntuacion: 70,
      decomposeIntoTasks: DECOMPOSE_STEPS,
      showSteps: SHOW_STEPS,
      maxSteps: MAX_STEPS,
    },
  });
  recordTimeout(policy, target, "code", result);

  const codigo = firstBlock(result.texto, "javascript");
  const calidad = await scoreCode(codigo, "javascript");
  return {
    exito: result.ok,
    duracionMs: result.duracionMs,
    intentos: result.intentos,
    mejoras: result.mejoras,
    comportamiento: result.comportamiento,
    calidad,
    funcional: calidad.funcional,
    codigo,
    error: result.error || null,
  };
}

async function loadMetadata() {
  const pkg = JSON.parse(await fs.readFile(path.join(REPO_ROOT, "package.json"), "utf8"));
  let commit = "desconocido";
  try {
    commit = execFileSync("git", ["rev-parse", "--short", "HEAD"], { cwd: REPO_ROOT, encoding: "utf8" }).trim();
  } catch {}
  return {
    fecha: new Date().toISOString(),
    coreVersion: pkg.version,
    commit,
    node: process.version,
    presets: Object.keys(MODEL_PRESETS),
  };
}

const isLocalUrl = (url) => /^(https?:\/\/)?(localhost|127(?:\.\d{1,3}){3})(:\d+)?/i.test(String(url || ""));
const labelForUrl = (url) => (isLocalUrl(url) ? "local" : "remoto");

const targetFromSpec = (spec, fallbackBaseUrl) => {
  const [model, url, label] = String(spec).split("@").map((item) => item.trim()).filter(Boolean);
  if (!model) throw new Error(`Destino inválido: ${spec || "(vacío)"}. Usa --targets=modelo@http://url[@local|remoto]`);
  const baseUrl = url || fallbackBaseUrl || LOCAL_URL;
  return { label: label || labelForUrl(baseUrl), model, baseUrl };
};

function selectTargets(suite, { models, targets, baseUrl } = {}) {
  const predefined = SUITES[suite];
  if (!predefined && !targets?.length && !baseUrl) {
    throw new Error(`Suite desconocida: ${suite}. Disponibles: ${Object.keys(SUITES).join(", ")}`);
  }
  let selected;
  if (targets?.length) {
    selected = targets.map((spec) => targetFromSpec(spec, baseUrl));
  } else if (baseUrl) {
    selected = predefined.map((target) => ({
      ...target,
      baseUrl,
      label: labelForUrl(baseUrl),
    }));
  } else {
    selected = predefined;
  }
  if (models) {
    const names = models.split(",").map((item) => item.trim());
    const filtered = selected.filter((target) => names.includes(target.model));
    if (!filtered.length) {
      throw new Error(`Ningún modelo coincide. Disponibles: ${selected.map((target) => target.model).join(", ")}`);
    }
    selected = filtered;
  }
  if (!selected.length) throw new Error(`No hay modelos para la suite ${suite}.`);
  return selected;
}

async function writeModelArtifacts(target, data, repeticion = null) {
  const sufijoModo = `${data.metadata.modo === "offline" ? "__offline" : ""}${data.metadata.provider === "ollama-native" ? "__nativo" : ""}`;
  const sufijoRun = data.metadata.runId ? `__${slug(data.metadata.runId)}` : "";
  const sufijoRepeticion = repeticion == null ? "" : `__r${repeticion}`;
  const dir = path.join(RESULTS_DIR, `canonico_${data.metadata.suite}${sufijoModo}${sufijoRun}${sufijoRepeticion}__${target.label}__${slug(target.model)}`);
  await fs.mkdir(dir, { recursive: true });
  await fs.writeFile(path.join(dir, "resultados.json"), `${JSON.stringify(data, null, 2)}\n`);
  if (data.diagnostico) {
    await fs.writeFile(path.join(dir, "diagnostico.json"), `${JSON.stringify(data.diagnostico, null, 2)}\n`);
  }

  if (data.pruebas?.p05?.salidas?.javascript?.codigo) {
    await fs.writeFile(path.join(dir, "codigo_js.js"), data.pruebas.p05.salidas.javascript.codigo);
  }
  if (data.pruebas?.p05?.salidas?.python?.codigo) {
    await fs.writeFile(path.join(dir, "codigo_py.py"), data.pruebas.p05.salidas.python.codigo);
  }
  for (const [language, filename] of [["html", "index.html"], ["css", "style.css"], ["js", "script.js"]]) {
    const code = data.pruebas?.p06?.codigo?.[language];
    if (code) await fs.writeFile(path.join(dir, filename), code);
  }
  if (data.pruebas?.webComplex?.codigo) {
    for (const filename of Object.values(MULTIPAGE_BLOCKS)) {
      const code = data.pruebas.webComplex.codigo[filename];
      if (code) await fs.writeFile(path.join(dir, filename), code);
    }
  }
  return dir;
}

async function writeSummary(outputName, metadata, resumen) {
  const conWebCompleja = resumen.some((item) => item.webComplex);
  const conSelfContained = Boolean(metadata.requireSelfContained) || resumen.some((item) => item.selfContained);
  const cabecera = [
    "Modelo", "Entorno", "Suite", "P01", "P02", "P03", "P04", "P05", "P06",
    ...(conSelfContained ? ["SelfContained"] : []),
    ...(conWebCompleja ? ["Web compleja"] : []),
  ];
  const lines = [
    "# Resultados E2E canónicos",
    "",
    `- Fecha: ${metadata.fecha}`,
    `- Core: v${metadata.coreVersion} (${metadata.commit})`,
    `- Node: ${metadata.node}`,
    `- Modo: ${metadata.modo || "real"}`,
    `- Provider: ${metadata.provider || "ollama"}`,
    `- Repeticiones: ${metadata.repetitions} (mediana; rangos en \`resultados.json\`)`,
    `- Temperatura: ${metadata.temperature == null ? "preset" : metadata.temperature}`,
    `- Reintento por truncamiento: ${metadata.retryTruncation ? "sí (1 reintento, 2× tokens, máx. 8192)" : "no"}`,
    `- Descomposición por pasos: ${metadata.decomposeSteps ? `sí (${metadata.maxSteps} pasos, ${metadata.showSteps ? "visibles" : "internos"})` : "no"}`,
    `- Validador de archivo único: ${metadata.requireSelfContained ? "sí" : "no"}`,
    `- Continuación web acotada: ${metadata.continueWeb ? `sí (${metadata.maxContinuationTokens} tokens)` : "no"}`,
    `- Estrategia web desde perfil: ${metadata.webStrategy ? `${metadata.webStrategy.generation} (${metadata.webStrategy.reason})` : "no"}`,
    `- Perfil aplicado a la petición: ${metadata.runtimeProfile ? `${metadata.runtimeProfile.source} (hiddenReasoning=${metadata.runtimeProfile.hiddenReasoning})` : "no"}`,
    `- Guías filtradas por tarea: ${metadata.taskScopedGuidance ? "sí" : "no"}`,
    ...(metadata.only ? [`- Solo prueba: ${metadata.only}`] : []),
    ...(metadata.runId ? [`- Run ID: ${metadata.runId}`] : []),
    "",
    `| ${cabecera.join(" | ")} |`,
    `|${cabecera.map(() => "---").join("|")}|`,
  ];
  for (const item of resumen) {
    const cell = (value) => value == null ? "—" : String(value);
    const fila = [
      item.model, item.entorno, item.suite,
      item.p01, item.p02, item.p03, item.p04, item.p05, item.p06,
      ...(conSelfContained ? [item.selfContained ?? "—"] : []),
      ...(conWebCompleja ? [item.webComplex] : []),
    ].map(cell);
    lines.push(`| ${fila.join(" | ")} |`);
  }
  lines.push("", "Los detalles y artefactos están en `resultados_por_modelo/`.");
  if (resumen.some((item) => item.diagnostico)) {
    lines.push("", "## Diagnóstico (fallo del modelo vs acción del harness)", "");
    for (const item of resumen) {
      if (!item.diagnostico) continue;
      lines.push(`- ${item.model}: ${item.diagnostico.fallos} fallos (modelo ${item.diagnostico.modelo}, harness ${item.diagnostico.harness}); ${item.diagnostico.acciones} reparaciones aplicadas.`);
    }
    lines.push("", "El detalle por check está en `diagnostico.json` de cada directorio de resultados.");
  }
  const outputPath = path.join(SCRIPT_DIR, outputName);
  await fs.writeFile(outputPath, `${lines.join("\n")}\n`);
  return outputPath;
}

async function loadMemoryChecks(modulePath) {
  if (!modulePath) return;
  const absolute = path.resolve(process.cwd(), modulePath);
  const modulo = await import(pathToFileURL(absolute).href);
  const checks = modulo.default?.checks || modulo.default || modulo;
  for (const nombre of Object.keys(MEMORIA_CHECKS)) {
    if (typeof checks?.[nombre] !== "function") {
      throw new Error(`${absolute} debe exportar una función "${nombre}" (o default.checks).`);
    }
  }
  checksMemoria = { ...MEMORIA_CHECKS, ...checks };
}

async function runSuiteOnce(target, policy, suite, only = "") {
  const pruebas = {};
  const wants = (id) => !only || only === id;
  if (suite === "tools") {
    if (wants("P02")) pruebas.p02 = await runP02(target, policy);
  } else if (suite === "idioma") {
    if (wants("IDIOMA")) pruebas.idioma = await runIdioma(target, policy);
  } else if (suite === "quality") {
    if (wants("P05")) pruebas.p05_enhanced = await runQuality(target, policy);
  } else if (suite === "web-complex") {
    if (wants("WEB-COMPLEX")) pruebas.webComplex = await runWebComplex(target, policy);
  } else {
    if (wants("P01")) pruebas.p01 = await runP01(target, policy);
    if (wants("P02")) pruebas.p02 = await runP02(target, policy);
    if (wants("P03")) pruebas.p03 = await runP03(target, policy);
    if (wants("P04")) pruebas.p04 = await runP04(target, policy);
    if (wants("P05")) pruebas.p05 = await runP05(target, policy);
    if (wants("P06")) pruebas.p06 = await runP06(target, policy);
  }
  return pruebas;
}

function logSuiteOnce(pruebas, suite) {
  if (pruebas.p01) console.log(`  P01 ${pruebas.p01.exito ? "✓" : "✗"} ${Math.round(pruebas.p01.duracionMs)}ms`);
  if (pruebas.p02) console.log(`  P02 ip=${pruebas.p02.ip.exito ? "✓" : "✗"} web=${pruebas.p02.web.exito ? "✓" : "✗"}`);
  if (pruebas.p03) console.log(`  P03 ${pruebas.p03.exito ? "✓" : "✗"} memoria=${pruebas.p03.recuerdaNombre && pruebas.p03.recuerdaClinica}`);
  if (pruebas.p04) console.log(`  P04 compact=${pruebas.p04.compactionTriggered} recuerda=${pruebas.p04.recuerdaDato}`);
  if (pruebas.p05) console.log(`  P05 calidad=${pruebas.p05.puntuacionMedia} funcional=${pruebas.p05.funcionalMedia}`);
  if (pruebas.p06) {
    const senales = Object.entries(pruebas.p06.archivosEvaluados || {})
      .filter(([key, value]) => /Truncado$/.test(key) && value)
      .map(([key]) => key.replace(/Truncado$/, ""));
    console.log(`  P06 calidad=${pruebas.p06.puntuacionMedia} funcional=${pruebas.p06.funcional.puntuacion}% bloques=${pruebas.p06.bloquesEncontrados.join(",")}${senales.length ? ` truncado=${senales.join(",")}` : ""}`);
  }
  if (pruebas.p05_enhanced) console.log(`  Calidad=${pruebas.p05_enhanced.calidad?.puntuacion ?? "—"}%`);
  if (pruebas.idioma) console.log(`  Idioma: ${pruebas.idioma.length} tareas`);
  if (pruebas.webComplex) {
    const web = pruebas.webComplex;
    console.log(`  Web compleja calidad=${web.puntuacionMedia} funcional=${web.funcional.puntuacion}% originalidad=${web.originalidad.puntuacion}% archivos=${web.bloquesEncontrados.length}/6`);
  }
  if (suite === "tools" && !pruebas.p01) console.log("  (suite de herramientas)");
}

const cellP01 = (pruebas) => {
  if (!pruebas?.p01) return null;
  const rango = pruebas.rangos?.["p01.duracionMs"];
  const rangoTexto = rango ? ` [${Math.round(rango.min)}–${Math.round(rango.max)}ms]` : "";
  return `${pruebas.p01.exito ? "✓" : "✗"} ${Math.round(pruebas.p01.duracionMs)}ms${rangoTexto}`;
};

const diffCasos = (antes = [], despues = []) => {
  const porNombre = new Map(antes.map((caso) => [caso.name, caso.passed]));
  const cambios = [];
  for (const caso of despues) {
    if (!porNombre.has(caso.name)) cambios.push(`+${caso.name}:${caso.passed ? "✓" : "✗"}`);
    else if (porNombre.get(caso.name) !== caso.passed) {
      cambios.push(`${caso.name}:${porNombre.get(caso.name) ? "✓" : "✗"}→${caso.passed ? "✓" : "✗"}`);
    }
  }
  for (const nombre of porNombre.keys()) {
    if (!despues.some((caso) => caso.name === nombre)) cambios.push(`-${nombre}`);
  }
  return cambios;
};

/**
 * Vuelve a puntuar respuestas ya guardadas con las reglas del harness actual.
 * No llama a ningún modelo: permite medir el efecto de un cambio de scoring en
 * segundos y sin el ruido de regeneración.
 */
async function runReplay(dirs, outputName, runId) {
  const filas = [];
  for (const entrada of dirs) {
    const dir = path.isAbsolute(entrada) ? entrada : path.join(RESULTS_DIR, entrada);
    const data = JSON.parse(await fs.readFile(path.join(dir, "resultados.json"), "utf8"));
    const pruebas = data.pruebas || {};
    const modelo = data.target?.model || path.basename(dir);

    if (pruebas.p05) {
      for (const [lenguaje, salida] of Object.entries(pruebas.p05.salidas || {})) {
        const calidad = await scoreCode(salida.codigo || "", lenguaje);
        const antes = salida.calidad || {};
        filas.push({
          modelo, prueba: "P05", sub: lenguaje,
          calidad: `${antes.puntuacion ?? "—"} → ${calidad.puntuacion}`,
          funcional: `${antes.funcional?.puntuacion ?? "—"} → ${calidad.funcional.puntuacion}`,
          cambios: diffCasos(antes.funcional?.casos, calidad.funcional.casos),
          senales: [...new Set([...(salida.senalesTruncamiento || []), ...calidad.senalesTruncamiento])],
        });
      }
    }

    if (pruebas.p06) {
      const crudo = pruebas.p06.respuestaCruda || "";
      const iniciales = blocksByLanguage(crudo);
      const embebidosIniciales = iniciales.html
        ? extractEmbeddedAssets(iniciales.html)
        : EMBEDIDOS_VACIOS;
      const faltantes = missingBlockLanguages(crudo, { embedded: embebidosIniciales });
      let bloques = iniciales;
      if (faltantes.length && pruebas.p06.continuacion?.texto) {
        const reparada = repararRespuesta(pruebas.p06.continuacion.texto, { language: "web" });
        bloques = mergeBlocks(crudo, reparada.text);
      }
      const embebidos = bloques.html ? extractEmbeddedAssets(bloques.html) : EMBEDIDOS_VACIOS;
      const css = bloques.css || embebidos.css;
      const js = bloques.js || embebidos.js;
      const [htmlScore, cssScore, jsScore] = await Promise.all([
        bloques.html ? Promise.resolve(scoreHTML(bloques.html)) : Promise.resolve(null),
        css ? Promise.resolve(scoreCSS(css)) : Promise.resolve(null),
        js ? scoreJS(js) : Promise.resolve(null),
      ]);
      const calidad = { html: htmlScore, css: cssScore, js: jsScore };
      const funcional = validateLandingWiring({ html: bloques.html, css, js });
      const antes = pruebas.p06;
      filas.push({
        modelo, prueba: "P06", sub: "landing",
        calidad: `${antes.puntuacionMedia ?? "—"} → ${scoreThreeFiles(calidad)}`,
        funcional: `${antes.funcional?.puntuacion ?? "—"} → ${funcional.puntuacion}`,
        cambios: diffCasos(antes.funcional?.casos, funcional.casos),
        senales: [
          ...(embebidos.cssTruncado ? ["css_truncado"] : []),
          ...(embebidos.jsTruncado ? ["js_truncado"] : []),
        ],
      });
    }
  }

  console.log("=".repeat(72));
  console.log(`REPLAY · ${dirs.length} directorio(s) · reglas del harness actual`);
  console.log("=".repeat(72));
  for (const fila of filas) {
    console.log(`▶ ${fila.modelo} ${fila.prueba}/${fila.sub}: calidad ${fila.calidad} · func ${fila.funcional}${fila.cambios.length ? ` · ${fila.cambios.join(", ")}` : ""}`);
  }

  const lineas = [
    "# Replay del harness sobre artefactos guardados",
    "",
    `- Fecha: ${new Date().toISOString()}`,
    "- Sin llamadas al modelo: se re-puntuan las respuestas crudas con las reglas actuales.",
    ...(runId ? [`- Run ID: ${runId}`] : []),
    "",
    "| Modelo | Prueba | Calidad (antes → ahora) | Funcional (antes → ahora) | Cambios | Señales |",
    "|---|---|---|---|---|---|",
    ...filas.map((fila) => `| ${fila.modelo} | ${fila.prueba}/${fila.sub} | ${fila.calidad} | ${fila.funcional} | ${fila.cambios.join(", ") || "—"} | ${fila.senales.join(", ") || "—"} |`),
  ];
  const salida = path.join(SCRIPT_DIR, outputName);
  await fs.writeFile(salida, `${lineas.join("\n")}\n`);
  await fs.mkdir(RESULTS_DIR, { recursive: true });
  const sufijo = runId ? `_${slug(runId)}` : "";
  const jsonPath = path.join(RESULTS_DIR, `resumen_replay${sufijo}.json`);
  await fs.writeFile(jsonPath, `${JSON.stringify({ fecha: new Date().toISOString(), filas }, null, 2)}\n`);
  console.log(`\nResumen: ${path.relative(REPO_ROOT, salida)}`);
  console.log(`Datos: ${path.relative(REPO_ROOT, jsonPath)}`);
}

async function main() {
  const args = parseArgs();
  OFFLINE = args.offline;
  PROVIDER_OVERRIDE = args.provider;
  REPEAT = args.repeat;
  TEMPERATURE = args.temperature == null ? null : Number(args.temperature);
  if (TEMPERATURE != null && !Number.isFinite(TEMPERATURE)) {
    throw new Error(`--temperature debe ser un número: ${args.temperature}`);
  }
  RUN_ID = args.runId;
  RETRY_TRUNCATION = args.retryTruncation;
  DECOMPOSE_STEPS = args.decomposeSteps;
  SHOW_STEPS = args.showSteps;
  MAX_STEPS = args.maxSteps;
  REQUIRE_SELF_CONTAINED = args.requireSelfContained;
  CONTINUE_WEB = args.continueWeb;
  MAX_CONTINUATION_TOKENS = args.maxContinuationTokens;
  WEB_GENERACION = ["por-archivo", "monolitico"].includes(args.webGeneracion)
    ? args.webGeneracion
    : "por-archivo";
  if (args.profile) {
    const profilePath = path.resolve(REPO_ROOT, args.profile);
    RUNTIME_PROFILE = parseRuntimeProfile(await fs.readFile(profilePath, "utf8"));
  } else if (args.profileWebStrategy) {
    throw new Error("--profile-web-strategy requiere --profile=<ruta JSON>");
  }
  TASK_SCOPED_GUIDANCE = args.taskScopedGuidance;
  if (args.profileWebStrategy && RUNTIME_PROFILE) {
    PROFILE_WEB_STRATEGY = resolveWebStrategy(RUNTIME_PROFILE, {
      maxDurationMs: args.webStrategyMaxDurationMs,
    });
    const webGeneracionExplicita = process.argv.slice(2)
      .some((arg) => arg.startsWith("--web-generacion="));
    if (!args.requireSelfContained && PROFILE_WEB_STRATEGY.requireSelfContained) {
      REQUIRE_SELF_CONTAINED = true;
    }
    if (!args.continueWeb && PROFILE_WEB_STRATEGY.continueWebTruncation) {
      CONTINUE_WEB = true;
    }
    if (!webGeneracionExplicita && PROFILE_WEB_STRATEGY.generation === "per-file") {
      WEB_GENERACION = "por-archivo";
    }
  }
  await loadMemoryChecks(args.memoryChecks);

  const metadata = {
    ...await loadMetadata(),
    suite: args.suite,
    modo: OFFLINE ? "offline" : "real",
    provider: PROVIDER_OVERRIDE || "ollama",
    repetitions: REPEAT,
    temperature: TEMPERATURE,
    runId: RUN_ID,
    retryTruncation: RETRY_TRUNCATION,
    decomposeSteps: DECOMPOSE_STEPS,
    showSteps: SHOW_STEPS,
    maxSteps: MAX_STEPS,
    requireSelfContained: REQUIRE_SELF_CONTAINED,
    continueWeb: CONTINUE_WEB,
    maxContinuationTokens: MAX_CONTINUATION_TOKENS,
    webStrategy: PROFILE_WEB_STRATEGY,
    runtimeProfile: RUNTIME_PROFILE ? {
      source: RUNTIME_PROFILE.source,
      hiddenReasoning: RUNTIME_PROFILE.hiddenReasoning,
      guidanceLines: RUNTIME_PROFILE.guidance?.system?.length ?? 0,
    } : null,
    taskScopedGuidance: TASK_SCOPED_GUIDANCE,
    only: args.only || null,
  };
  const targets = selectTargets(args.suite, {
    models: args.models,
    targets: args.targets,
    baseUrl: args.baseUrl,
  });
  let outputName = args.output;
  if (OFFLINE && !/OFFLINE/i.test(outputName)) outputName = outputName.replace(/\.md$/i, "_OFFLINE.md");
  if (PROVIDER_OVERRIDE === "ollama-native" && !/NATIVO/i.test(outputName)) {
    outputName = outputName.replace(/\.md$/i, "_NATIVO.md");
  }
  if (RUN_ID) outputName = outputName.replace(/\.md$/i, `__${slug(RUN_ID)}.md`);

  if (args.replay.length) {
    await runReplay(args.replay, outputName, RUN_ID);
    return;
  }

  console.log("=".repeat(72));
  console.log(`E2E CANÓNICO · suite=${args.suite} · modo=${metadata.modo} · repeticiones=${REPEAT}`);
  console.log(`Core v${metadata.coreVersion} (${metadata.commit}) · ${metadata.fecha}`);
  console.log("=".repeat(72));

  const resumen = [];
  for (const target of targets) {
    console.log(`\n▶ ${target.model} @ ${target.baseUrl}`);
    // La política se comparte entre repeticiones: cada observación afina el
    // timeout de la siguiente sin bajar del techo mínimo de la tarea.
    const policy = new TimeoutPolicy({
      minMs: target.label === "remoto" ? 45000 : 20000,
      // P06 de modelos remotos lentos puede necesitar >200 s; la suite
      // multipágina genera seis archivos y necesita un techo mayor todavía.
      maxMs: args.suite === "web-complex" ? 420000 : 300000,
      factor: 1.6,
    });

    const corridas = [];
    for (let repeticion = 1; repeticion <= REPEAT; repeticion += 1) {
      if (REPEAT > 1) console.log(`  repetición ${repeticion}/${REPEAT}`);
      const pruebas = await runSuiteOnce(target, policy, args.suite, args.only);
      logSuiteOnce(pruebas, args.suite);
      if (REPEAT > 1) {
        const dir = await writeModelArtifacts(target, { metadata, target, pruebas }, repeticion);
        console.log(`  artefactos parciales: ${path.relative(REPO_ROOT, dir)}`);
      }
      corridas.push(pruebas);
    }

    const pruebas = aggregateRuns(corridas);
    const diagnostico = buildDiagnostico(pruebas);
    const datosDiagnostico = resumirDiagnostico(diagnostico);
    const data = {
      metadata, target, pruebas, diagnostico,
      repeticiones: REPEAT > 1 ? corridas : undefined,
    };
    const dir = await writeModelArtifacts(target, data);
    console.log(`  diagnóstico: ${datosDiagnostico.fallos} fallos (modelo ${datosDiagnostico.modelo}, harness ${datosDiagnostico.harness}), ${datosDiagnostico.acciones} acciones del harness`);
    console.log(`  artefactos: ${path.relative(REPO_ROOT, dir)}`);

    resumen.push({
      model: target.model,
      entorno: target.label,
      suite: args.suite,
      diagnostico: datosDiagnostico,
      p01: cellP01(pruebas),
      p02: pruebas.p02 ? `ip:${pruebas.p02.ip.exito ? "✓" : "✗"} web:${pruebas.p02.web.exito ? "✓" : "✗"}` : null,
      p03: pruebas.p03 ? `${pruebas.p03.exito ? "✓" : "✗"} ${pruebas.p03.recuerdaNombre ? "memoria" : "sin memoria"}` : null,
      p04: pruebas.p04 ? `${pruebas.p04.compactionTriggered ? "compact" : "no compact"}/${pruebas.p04.recuerdaDato ? "recuerda" : "olvidó"}` : null,
      p05: pruebas.p05
        ? `${pruebas.p05.puntuacionMedia}% · func ${pruebas.p05.funcionalMedia ?? "—"}%`
        : pruebas.p05_enhanced
          ? `${pruebas.p05_enhanced.calidad?.puntuacion ?? "—"}% · func ${pruebas.p05_enhanced.funcional?.puntuacion ?? "—"}%`
          : null,
      p06: pruebas.p06
        ? [
            `${pruebas.p06.puntuacionMedia}% · func ${pruebas.p06.funcional?.puntuacion ?? "—"}%`,
            ...Object.entries(pruebas.p06.archivosEvaluados || {})
              .filter(([key, value]) => /Truncado$/.test(key) && value)
              .map(([key]) => `${key.replace(/Truncado$/, "")} truncado`),
            ...(pruebas.p06.continuacionWeb?.closesHtml ? ["continuado"] : []),
          ].join(" · ")
        : null,
      selfContained: pruebas.p06?.selfContained
        ? `${pruebas.p06.selfContained.ok ? "✓" : "✗"} ${pruebas.p06.selfContained.problems.length} problema(s)`
        : null,
      ...(pruebas.webComplex
        ? {
            webComplex: `${pruebas.webComplex.puntuacionMedia}% · func ${pruebas.webComplex.funcional.puntuacion}% · orig ${pruebas.webComplex.originalidad.puntuacion}%`,
          }
        : {}),
    });
  }

  const sufijoResumen = `${OFFLINE ? "_offline" : ""}${PROVIDER_OVERRIDE === "ollama-native" ? "_nativo" : ""}${RUN_ID ? `_${slug(RUN_ID)}` : ""}`;
  await fs.mkdir(RESULTS_DIR, { recursive: true });
  await fs.writeFile(
    path.join(RESULTS_DIR, `resumen_${args.suite}${sufijoResumen}.json`),
    `${JSON.stringify({ metadata, resumen }, null, 2)}\n`,
  );
  const summaryPath = await writeSummary(outputName, metadata, resumen);
  console.log(`\nResumen: ${path.relative(REPO_ROOT, summaryPath)}`);
}

main().catch((error) => {
  console.error("ERROR:", error);
  process.exitCode = 1;
});
