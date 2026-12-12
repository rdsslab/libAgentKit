/**
 * Fábrica "baterías incluidas" para `createRuntime` (opcional, fuera del núcleo).
 *
 * Vive en su propio módulo (no en `batteries.js`) porque la prueba de
 * arquitectura exige que las tools solo importen `src/core`/`src/contracts`:
 * orquestar `src/runtime` es papel de un compositor, no de una tool.
 *
 * Pensada para hosts multi-conversación (p. ej. bots de Telegram/Slack) donde
 * `createRuntime` es la opción correcta. A diferencia de `createBatteriesAgent`,
 * esto devuelve un runtime (no un Agent).
 */

import { createRuntime } from "../src/runtime/runtime.js";
import { createBatteriesTools } from "../tools/batteries.js";

/**
 * @param {object} options
 * @param {object} options.provider  Provider (obligatorio).
 * @param {import("./batteries.js").ToolConfig} [options.calculator]
 * @param {import("./batteries.js").ToolConfig} [options.webSearch]
 * @param {import("./batteries.js").ToolConfig} [options.fetchPage]
 * @param {import("./batteries.js").ToolConfig} [options.createFile]
 * @param {import("./batteries.js").ToolConfig} [options.runCommand]
 * @param {import("./batteries.js").ToolConfig} [options.transcribeAudio]
 * @param {import("./batteries.js").ToolConfig} [options.speak]
 * @param {Array} [options.extraTools]
 * @param {Array} [options.tools] Alias de extraTools (se concatenan).
 * @param {object} [rest] Resto de opciones de createRuntime (store, queue,
 *   lifecycle, hooks, fingerprint, createAgentFor, limits, clarification,
 *   permissions, summarizer, context, system, onEvent, etc.).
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
