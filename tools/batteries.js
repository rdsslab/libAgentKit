/**
 * Fábrica de tools "baterías incluidas" (opcional, fuera del núcleo).
 *
 * Registra las tools estándar del proyecto según configuración. Las tools que
 * requieren parametrización/infra externa (p. ej. speak, transcribe_audio,
 * run_command) quedan DESACTIVADAS cuando no se les pasa configuración: no se
 * registran, así el modelo no las ve ni intenta llamarlas.
 *
 * No se importa desde `src/` (el núcleo no depende de módulos opcionales).
 */

import { createAgent } from "../src/core/session.js";
import { createRuntime } from "../src/runtime/runtime.js";
import { createCalculatorTool } from "./calculator/index.js";
import { createWebSearchTool } from "./web-search/index.js";
import { createFetchPageTool } from "./web-fetch/index.js";
import { createCreateFileTool } from "./create-file/index.js";
import { createRunCommandTool } from "./run-command/index.js";
import { createTranscribeAudioTool, createWhisperLocalTranscriber } from "./speech/whisper-local/index.js";
import { createSpeakTool, createSupertonicSpeaker } from "./speech/supertonic-tts/index.js";

/**
 * @typedef {boolean|object|null|undefined} ToolConfig
 * - `false`/`null`/`undefined`: desactivada (no se registra).
 * - `true`: activada con defaults (solo para tools que no requieren config externa).
 * - `object`: activada; el objeto se pasa como opciones a la fábrica de la tool.
 */

/**
 * Resuelve una entrada de configuración a opciones de la tool.
 * @returns {{ enabled: boolean, options: object }}
 */
function resolveConfig(value, { defaultEnabled = false, requiresConfig = false, label }) {
  if (value === false || value === null || value === undefined) return { enabled: false, options: {} };
  if (value === true) {
    if (requiresConfig) {
      throw new TypeError(`${label}: requiere configuración (pasa un objeto con los parámetros necesarios) o false/null para desactivarla`);
    }
    return { enabled: true, options: {} };
  }
  if (typeof value === "object" && !Array.isArray(value)) return { enabled: true, options: value };
  throw new TypeError(`${label}: configuración inválida (usa true, false, null o un objeto de opciones)`);
}

function buildTranscribeTool(config) {
  // Acepta { transcriber } ya construido, o config para crear el cliente Whisper.
  if (config.transcriber && typeof config.transcriber === "object") {
    return createTranscribeAudioTool({ transcriber: config.transcriber, ...(config.name ? { name: config.name } : {}) });
  }
  if (typeof config.baseUrl !== "string" || !config.baseUrl) {
    throw new TypeError("transcribeAudio: falta `baseUrl` (o pasa un `transcriber` ya construido)");
  }
  const { name, transcriber: _t, ...clientOptions } = config;
  const client = createWhisperLocalTranscriber(clientOptions);
  return createTranscribeAudioTool({ transcriber: client, ...(name ? { name } : {}) });
}

function buildSpeakTool(config) {
  // Acepta { speaker } ya construido, o config para crear el cliente Supertonic.
  if (config.speaker && typeof config.speaker === "object") {
    return createSpeakTool({ speaker: config.speaker, ...(config.name ? { name: config.name } : {}) });
  }
  if (typeof config.baseUrl !== "string" || !config.baseUrl) {
    throw new TypeError("speak: falta `baseUrl` (o pasa un `speaker` ya construido)");
  }
  const { name, speaker: _s, ...clientOptions } = config;
  const speaker = createSupertonicSpeaker(clientOptions);
  return createSpeakTool({ speaker, ...(name ? { name } : {}) });
}

/**
 * Construye la lista de tools estándar según configuración.
 *
 * @param {object} [config]
 * @param {ToolConfig} [config.calculator=true]      Aritmética exacta (sin config externa).
 * @param {ToolConfig} [config.webSearch=true]       Búsqueda web (red; configurable).
 * @param {ToolConfig} [config.fetchPage=true]       Lectura de páginas web (red; configurable).
 * @param {ToolConfig} [config.createFile=true]      Creación de artefactos de archivo.
 * @param {ToolConfig} [config.runCommand=false]     Ejecución de comandos (PELIGROSA: opt-in explícito; requiere config, p. ej. { allowedBinaries }).
 * @param {ToolConfig} [config.transcribeAudio=false] STT Whisper local. Requiere { baseUrl, ... } o { transcriber }.
 * @param {ToolConfig} [config.speak=false]           TTS Supertonic local. Requiere { baseUrl, ... } o { speaker }.
 * @param {Array} [config.extraTools=[]]             Tools adicionales ya definidas.
 * @returns {Array} tools listas para pasar a createAgent/createRuntime.
 */
export function createBatteriesTools({
  calculator = true,
  webSearch = true,
  fetchPage = true,
  createFile = true,
  runCommand = false,
  transcribeAudio = false,
  speak = false,
  extraTools = [],
} = {}) {
  if (!Array.isArray(extraTools)) throw new TypeError("extraTools debe ser un array de tools");

  const tools = [];

  const calc = resolveConfig(calculator, { defaultEnabled: true, label: "calculator" });
  if (calc.enabled) tools.push(createCalculatorTool(calc.options));

  const ws = resolveConfig(webSearch, { defaultEnabled: true, label: "webSearch" });
  if (ws.enabled) tools.push(createWebSearchTool(ws.options));

  const fp = resolveConfig(fetchPage, { defaultEnabled: true, label: "fetchPage" });
  if (fp.enabled) tools.push(createFetchPageTool(fp.options));

  const cf = resolveConfig(createFile, { defaultEnabled: true, label: "createFile" });
  if (cf.enabled) tools.push(createCreateFileTool(cf.options));

  // run_command: opt-in explícito y requiere configuración (p. ej. { allowedBinaries }).
  // Sin allowlist explícita no tiene sentido habilitarla.
  const rc = resolveConfig(runCommand, { defaultEnabled: false, requiresConfig: true, label: "runCommand" });
  if (rc.enabled) tools.push(createRunCommandTool(rc.options));

  // Servicios externos: requieren parametrización (baseUrl o cliente).
  const stt = resolveConfig(transcribeAudio, { defaultEnabled: false, requiresConfig: true, label: "transcribeAudio" });
  if (stt.enabled) tools.push(buildTranscribeTool(stt.options));

  const tts = resolveConfig(speak, { defaultEnabled: false, requiresConfig: true, label: "speak" });
  if (tts.enabled) tools.push(buildSpeakTool(tts.options));

  for (const t of extraTools) {
    if (!t || typeof t !== "object") throw new TypeError("extraTools: cada elemento debe ser una tool definida");
    tools.push(t);
  }

  return tools;
}

/**
 * Fábrica de conveniencia: crea un agent con las tools de baterías incluidas.
 *
 * @param {object} options
 * @param {object} options.provider  Provider (obligatorio, igual que createAgent).
 * @param {ToolConfig} [options.calculator]
 * @param {ToolConfig} [options.webSearch]
 * @param {ToolConfig} [options.fetchPage]
 * @param {ToolConfig} [options.createFile]
 * @param {ToolConfig} [options.runCommand]
 * @param {ToolConfig} [options.transcribeAudio]
 * @param {ToolConfig} [options.speak]
 * @param {Array} [options.extraTools]
 * @param {Array} [options.tools] Alias de extraTools (se concatenan) para comodidad.
 * @param {object} [options.agentOptions] Resto de opciones de createAgent (limits, clarification, etc.).
 * @returns {ReturnType<typeof createAgent>}
 */
export function createBatteriesAgent({
  provider,
  calculator = true,
  webSearch = true,
  fetchPage = true,
  createFile = true,
  runCommand = false,
  transcribeAudio = false,
  speak = false,
  extraTools = [],
  tools: extraToolsAlias = [],
  ...agentOptions
} = {}) {
  const mergedExtra = [...(Array.isArray(extraTools) ? extraTools : []), ...(Array.isArray(extraToolsAlias) ? extraToolsAlias : [])];
  const tools = createBatteriesTools({ calculator, webSearch, fetchPage, createFile, runCommand, transcribeAudio, speak, extraTools: mergedExtra });
  return createAgent({ provider, tools, ...agentOptions });
}

/**
 * Fábrica de conveniencia: crea un runtime con las tools de baterías incluidas.
 *
 * Pensada para hosts multi-conversación (p. ej. bots de Telegram/Slack) donde
 * `createRuntime` es la opción correcta. A diferencia de `createBatteriesAgent`,
 * esto devuelve un runtime (no un Agent).
 *
 * @param {object} options
 * @param {object} options.provider  Provider (obligatorio).
 * @param {ToolConfig} [options.calculator]
 * @param {ToolConfig} [options.webSearch]
 * @param {ToolConfig} [options.fetchPage]
 * @param {ToolConfig} [options.createFile]
 * @param {ToolConfig} [options.runCommand]
 * @param {ToolConfig} [options.transcribeAudio]
 * @param {ToolConfig} [options.speak]
 * @param {Array} [options.extraTools]
 * @param {Array} [options.tools] Alias de extraTools (se concatenan).
 * @param {object} [options.runtimeOptions] Resto de opciones de createRuntime
 *   (store, queue, lifecycle, hooks, fingerprint, createAgentFor, limits,
 *   clarification, permissions, summarizer, context, system, onEvent, etc.).
 * @returns {ReturnType<typeof createRuntime>}
 */
export function createBatteriesRuntime({
  provider,
  calculator = true,
  webSearch = true,
  fetchPage = true,
  createFile = true,
  runCommand = false,
  transcribeAudio = false,
  speak = false,
  extraTools = [],
  tools: extraToolsAlias = [],
  ...runtimeOptions
} = {}) {
  const mergedExtra = [...(Array.isArray(extraTools) ? extraTools : []), ...(Array.isArray(extraToolsAlias) ? extraToolsAlias : [])];
  const tools = createBatteriesTools({ calculator, webSearch, fetchPage, createFile, runCommand, transcribeAudio, speak, extraTools: mergedExtra });
  return createRuntime({ provider, tools, ...runtimeOptions });
}
