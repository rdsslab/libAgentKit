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
import { createBatteriesTools, batteriesSystemPrompt } from "../tools/batteries.js";
import { detectHostHints, suggestLimits } from "../src/providers/model-profile.js";

/**
 * Límites "auto" SÍNCRONOS: usa lo que el provider ya conoce en memoria
 * (`modelInfo()`/`capabilities()` de un provider Ollama tras
 * `refreshCapabilities()`). Sin detección previa cae al perfil safe-default —
 * para auto COMPLETO (con detección en red) usa `createBatteriesRuntimeAsync`.
 * Exportado: los hosts pueden inspeccionar/regar los límites derivados.
 */
export function autoLimitsFromProvider(provider) {
  const modelInfo = typeof provider?.modelInfo === "function" ? provider.modelInfo() : null;
  const capabilities = typeof provider?.capabilities === "function" ? provider.capabilities() : null;
  const contextWindow = capabilities?.contextWindow?.value ?? null;
  // Issue #17: la visión detectada también entra — el perfil deriva
  // attachmentImageMaxEdge para tiny/small con visión en CPU-only.
  const vision = capabilities?.vision?.value ?? null;
  const capabilitiesArg = {
    ...(contextWindow ? { contextWindow: { value: contextWindow } } : {}),
    ...(vision ? { vision: { value: vision } } : {}),
  };
  return suggestLimits({
    parameterSizeB: modelInfo?.parameterSizeB ?? null,
    contextLength: modelInfo?.contextLength ?? null,
    capabilities: Object.keys(capabilitiesArg).length > 0 ? capabilitiesArg : null,
    host: detectHostHints(),
  }).limits;
}

/**
 * @param {object} options
 * @param {object} options.provider  Provider (obligatorio).
 * @param {object|"auto"} [options.limits]  Límites del host; "auto" los deriva
 *   del modelo/host conocidos por el provider (ver `createBatteriesRuntimeAsync`).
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
 *   lifecycle, hooks, fingerprint, createAgentFor, clarification,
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
  limits,
  ...runtimeOptions
} = {}) {
  const mergedExtra = [...(Array.isArray(extraTools) ? extraTools : []), ...(Array.isArray(extraToolsAlias) ? extraToolsAlias : [])];
  const tools = createBatteriesTools({ calculator, webSearch, fetchPage, createFile, runCommand, transcribeAudio, speak, extraTools: mergedExtra });
  const resolvedLimits = limits === "auto" ? autoLimitsFromProvider(provider) : limits;
  // Issue #16: system prompt medido por defecto, generado desde las tools
  // registradas. El `system` del host gana: si lo pasa (aunque sea null), se
  // respeta tal cual y no se inyecta el default.
  const hasHostSystem = "system" in runtimeOptions;
  return createRuntime({
    provider,
    tools,
    ...(resolvedLimits !== undefined ? { limits: resolvedLimits } : {}),
    ...runtimeOptions,
    ...(hasHostSystem ? {} : { system: batteriesSystemPrompt(tools) }),
  });
}

/**
 * Variante async para `limits: "auto"` COMPLETO: refresca las capacidades del
 * provider (Ollama: tamaño del modelo y ventana de contexto reales) antes de
 * resolver los límites. Sin endpoint disponible cae al safe-default, nunca
 * lanza. Con `limits` explícito es equivalente a `createBatteriesRuntime`.
 */
export async function createBatteriesRuntimeAsync(options = {}) {
  const { limits, provider } = options;
  if (limits === "auto" && typeof provider?.refreshCapabilities === "function") {
    await provider.refreshCapabilities().catch(() => {}); // best-effort
  }
  return createBatteriesRuntime(options);
}

/**
 * Entry point ÚNICO del dominio "baterías": aquí viven las tres fábricas
 * (`createBatteriesRuntime`/`...Async` arriba, y las de tools/agent re-exportadas).
 * Lección del bot ollama-bot (1.2.x → 1.3.0): `createBatteriesRuntime` se movió de
 * `tools/batteries.js` a `compose/` y el import estático del host rompió el módulo
 * entero. La dirección del acoplamiento es compose → tools (la prueba de
 * arquitectura prohíbe el inverso), así que el alias de compatibilidad solo puede
 * vivir aquí: un host que importe desde este módulo encuentra todo el dominio,
 * hoy y en futuras reubicaciones.
 */
export { createBatteriesTools, createBatteriesAgent, batteriesSystemPrompt } from "../tools/batteries.js";
