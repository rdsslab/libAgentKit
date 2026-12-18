/**
 * Ollama native adapter (v2 §7): POST /api/chat with the wire format Ollama
 * actually speaks (images as a base64 array on the message; tool_calls with
 * object arguments). Non-streaming by contract (streaming is a documented
 * follow-up); the abort/timeout signal reaches the real request.
 */

import { AgentKitError } from "../contracts/errors.js";
import { normalizeProviderToolCall, normalizeUsage, postJson, getJson } from "./provider.js";
import { mergeCapabilities, createCapabilityCache, detectOllamaCapabilities } from "./capabilities.js";

const DEFAULT_TIMEOUT_MS = 120_000;
const DEFAULT_BASE_URL = "http://127.0.0.1:11434";
const OPS_TIMEOUT_MS = 5_000;

/**
 * Ollama rechaza con HTTP 400 un prompt que no cabe en el contexto de la
 * instancia YA CARGADA, aunque el request pida más `num_ctx`: reutiliza el
 * modelo en memoria y no lo recarga. Patrón observable (0.40.x):
 *   {"error":"request (5179 tokens) exceeds the available context size (4096 tokens), ..."}
 * Los números viajan en el mensaje; si una versión los cambia, el código
 * estable se mantiene (solo se pierden los detalles numéricos).
 */
const CONTEXT_OVERFLOW_RE =
  /request \((\d+) tokens?\) exceeds the available context size \((\d+) tokens?\)/i;
const CONTEXT_OVERFLOW_LOOSE_RE = /exceeds the (?:available )?context (?:size|length)/i;
// Issue #17: Ollama aborta una generación cuando el modelo entra en bucle de
// tokens ("prediction aborted, token repeat limit reached"). Es un fallo
// estructural del turno (el mismo prompt vuelve a abortar), no de red: merece
// señal propia en vez de colar como PROVIDER_UNAVAILABLE reintentable. Se
// casea solo la parte específica del bucle: "prediction aborted" a secas
// también cubre otras cancelaciones y no queremos reclasificarlas.
const REPEAT_ABORT_RE = /token repeat limit reached/i;

/**
 * Contrato de /api/chat: los campos de PETICIÓN van al raíz del body
 * (`keep_alive`, `format`, `think`) y los parámetros de modelo/runtime VAN
 * ANIDADOS en `options` (`num_ctx`, `num_predict`, `repeat_penalty`, …).
 * Aplanar todo al raíz (bug hasta 1.6.0) hacía que Ollama ignorara los
 * parámetros en silencio: el modelo se servía con su contexto por defecto y
 * truncaba (17.012 tokens → ~2.050 observados en producción), y hasta la
 * autocura de 1.6.0 recargaba con el contexto equivocado.
 */
const ROOT_FIELDS = new Set(["keep_alive", "format", "think"]);

function parseContextOverflow(message) {
  const text = typeof message === "string" ? message : "";
  const strict = CONTEXT_OVERFLOW_RE.exec(text);
  if (strict) {
    return { requestedTokens: Number(strict[1]), servedTokens: Number(strict[2]) };
  }
  return CONTEXT_OVERFLOW_LOOSE_RE.test(text) ? { requestedTokens: null, servedTokens: null } : null;
}

export function createOllamaProvider({
  baseUrl = DEFAULT_BASE_URL,
  model,
  timeoutMs: defaultTimeoutMs = DEFAULT_TIMEOUT_MS,
  capabilities: hostOverride = null,
  fetchImpl = fetch,
  options = {},
  /**
   * Qué hacer cuando Ollama devuelve el 400 de contexto de la instancia
   * cargada (reproducido en producción: el host pide num_ctx 32768, el modelo
   * quedó cargado a 4096 por otra herramienta, y TODO turno muere hasta que
   * alguien lo descargue).
   *   - "error"  (default): mapea el fallo a PROVIDER_CONTEXT_OVERFLOW con
   *     details { httpStatus, requestedTokens, servedTokens } — el host decide.
   *   - "reload": además descarga el modelo (POST /api/generate con
   *     keep_alive: 0 — el equivalente HTTP documentado de `ollama stop`) y
   *     reintenta UNA vez; la recarga con el num_ctx pedido ocurre en esa
   *     segunda llamada.
   */
  contextMismatch = "error",
} = {}) {
  if (typeof model !== "string" || model.length === 0) {
    throw new TypeError("createOllamaProvider requires a model");
  }
  if (contextMismatch !== "error" && contextMismatch !== "reload") {
    throw new TypeError('contextMismatch must be "error" or "reload"');
  }
  const cache = createCapabilityCache();
  const declared = { vision: "unknown", toolCalling: "unknown", contextWindow: null };
  let lastDetection = null;
  const base = () => `${String(baseUrl).replace(/\/+$/, "")}`;

  async function refreshCapabilities({ signal } = {}) {
    cache.invalidate(baseUrl, model);
    const { detected, detectedAt, modelInfo } = await detectOllamaCapabilities({ baseUrl, model, fetchImpl, signal });
    cache.set(baseUrl, model, { detected, detectedAt, modelInfo });
    lastDetection = { detected, detectedAt, modelInfo };
    return capabilities();
  }

  function capabilities() {
    const cached = cache.get(baseUrl, model);
    const detected = cached?.detected ?? lastDetection?.detected ?? null;
    return mergeCapabilities({ declared, detected, hostOverride });
  }

  function modelInfo() {
    const cached = cache.get(baseUrl, model);
    return cached?.modelInfo ?? lastDetection?.modelInfo ?? { parameterSize: null, parameterSizeB: null, family: null, contextLength: null };
  }

  /**
   * Contexto de la instancia REALMENTE cargada (GET /api/ps), no el máximo del
   * modelo (/api/show). Best-effort: endpoint caído o modelo descargado →
   * { loaded: false, contextLength: null }; nunca lanza ni assume.
   */
  async function loadedContext({ signal } = {}) {
    try {
      const data = await getJson({
        url: `${base()}/api/ps`,
        signal,
        timeoutMs: OPS_TIMEOUT_MS,
        fetchImpl,
      });
      const entry = (data?.models ?? []).find((m) => m.name === model || m.name === `${model}:latest` || m.model === model);
      if (!entry) return { loaded: false, contextLength: null, model };
      const contextLength = Number.isInteger(entry.context_length) && entry.context_length > 0
        ? entry.context_length
        : null;
      return { loaded: true, contextLength, model };
    } catch {
      return { loaded: false, contextLength: null, model };
    }
  }

  /**
   * Descarga el modelo si la instancia cargada sirve MENOS contexto que
   * `numCtx` (la siguiente llamada lo recarga ya con el num_ctx pedido).
   * Devuelve { reloaded, servedContext } para que el host decida si vale la
   * pena avisar; los fallos de descarga son best-effort y no lanzan.
   */
  async function ensureContext(numCtx, { signal } = {}) {
    if (!Number.isInteger(numCtx) || numCtx <= 0) {
      throw new TypeError("ensureContext requires a positive integer numCtx");
    }
    const served = await loadedContext({ signal });
    if (!served.loaded || served.contextLength === null || served.contextLength >= numCtx) {
      return { reloaded: false, servedContext: served.contextLength };
    }
    const reloaded = await unload({ signal });
    return { reloaded, servedContext: served.contextLength };
  }

  /**
   * Descarga el modelo cargado: POST /api/generate con keep_alive: 0 (método
   * documentado; `ollama stop` es azúcar de CLI sobre esto). Devuelve true si
   * el endpoint respondió ok. Nunca lanza: es una cura, no un contrato.
   */
  async function unload({ signal } = {}) {
    try {
      await postJson({
        url: `${base()}/api/generate`,
        body: { model, keep_alive: 0 },
        signal,
        timeoutMs: OPS_TIMEOUT_MS,
        fetchImpl,
      });
      return true;
    } catch {
      return false;
    }
  }

  return {
    id: "ollama",
    model,
    baseUrl,
    // Opciones con las que se sirve la petición (num_ctx incluido). El núcleo las
    // lee para calcular el presupuesto de contexto: sin esto, el presupuesto se
    // calculaba con la ventana máxima del modelo y se mandaban prompts que el
    // servidor truncaba en silencio.
    options: Object.freeze({ ...(options ?? {}) }),
    capabilities,
    refreshCapabilities,
    invalidateCapabilities: () => cache.invalidate(baseUrl, model),
    modelInfo,
    loadedContext,
    ensureContext,

    /**
     * Issue #23 (capa de decisión): POST /v1/systemone — endpoint de MODELOS
     * DE DECISIÓN (tev1, laya, d1-omni, nimble…; Ollama ≥ 0.35). A diferencia
     * de chat(), no genera texto: una pasada única devuelve `answers` con la
     * `choice` elegida y las `probabilities`/`confidence` de cada opción —
     * nada que parsear ni que alucinar. El payload de `questions` es del
     * llamador (el router del kit manda las FILE/SEARCH/CALC/NONE medidas).
     *
     * `keep_alive` sale de `options` (mismo criterio que chat: el host lo fija
     * al construir el provider — mantener el clasificador caliente evita las
     * recargas frías de 20+s medidas en CPU).
     *
     * @param {object} args
     * @param {string|object|Array} args.state Texto (o JSON) a juzgar.
     * @param {object} args.questions Preguntas nombradas (type/instructions/criteria).
     * @returns {Promise<object>} `answers` de la respuesta.
     */
    async decide({ state, questions, signal, timeoutMs = defaultTimeoutMs }) {
      if (state === undefined || state === null) throw new AgentKitError("INPUT_INVALID", "decide requires a state");
      if (!questions || typeof questions !== "object") throw new AgentKitError("INPUT_INVALID", "decide requires questions");
      const body = { model, state, questions };
      const keepAlive = (options ?? {}).keep_alive;
      if (keepAlive !== undefined && keepAlive !== null) body.keep_alive = keepAlive;
      const data = await postJson({
        url: `${base()}/v1/systemone`,
        body,
        signal,
        timeoutMs,
        fetchImpl,
      });
      if (!data || typeof data !== "object" || !data.answers || typeof data.answers !== "object") {
        throw new AgentKitError("PROVIDER_PROTOCOL", "decision provider returned no answers");
      }
      return data.answers;
    },

    async chat({ messages, tools, signal, timeoutMs = defaultTimeoutMs, think }) {
      // Build options without undefined/null values; never force a seed by default.
      const cleanOptions = {};
      for (const [key, value] of Object.entries(options ?? {})) {
        if (value !== undefined && value !== null) cleanOptions[key] = value;
      }
      // Separar campos de petición (raíz) de parámetros de modelo (anidados).
      // Un host que ya pasaba `options` anidado (el parche del bot contra el
      // aplanado) sigue valiendo: se fusiona; las claves planas documentadas
      // ganan la colisión.
      const rootFields = {};
      const flatParams = {};
      let nestedParams = null;
      for (const [key, value] of Object.entries(cleanOptions)) {
        if (key === "options" && value && typeof value === "object" && !Array.isArray(value)) {
          nestedParams = { ...(nestedParams ?? {}), ...value };
        } else if (ROOT_FIELDS.has(key)) {
          rootFields[key] = value;
        } else {
          flatParams[key] = value;
        }
      }
      const modelOptions = { ...(nestedParams ?? {}), ...flatParams };
      const body = {
        model,
        messages: messages.map(toWireMessage),
        stream: false,
        ...rootFields,
      };
      // Issue #24: override de `think` POR LLAMADA (top-level en la API de
      // Ollama; dentro de options se ignora). La pasada de clasificación del
      // router lo manda en false: el razonamiento nunca aporta a un veredicto
      // de una palabra y con num_predict corto SIEMPRE resta — los híbridos
      // (familia qwen3.5) gastan el presupuesto en thinking y devuelven
      // content vacío (medido 2026-12-17: NONE silencioso sin forzado).
      // Providers que no conozcan el parámetro lo ignoran (contrato aditivo).
      if (think === false) body.think = false;
      else if (think === true) body.think = true;
      if (Object.keys(modelOptions).length > 0) body.options = modelOptions;
      if (tools && tools.length > 0) body.tools = tools.map(toWireTool);
      let attemptedReload = false;
      for (;;) {
        let data;
        try {
          data = await postJson({
            url: `${base()}/api/chat`,
            body,
            signal,
            timeoutMs,
            fetchImpl,
          });
        } catch (error) {
          const kitError = error instanceof AgentKitError ? error : null;
          const httpKind = kitError != null && (kitError.code === "PROVIDER_PROTOCOL" || kitError.code === "PROVIDER_UNAVAILABLE");
          const overflow = kitError != null && kitError.code === "PROVIDER_PROTOCOL"
            ? parseContextOverflow(kitError.message)
            : null;
          if (!overflow) {
            // Issue #17: Ollama aborta las generaciones que entran en bucle
            // ("prediction aborted, token repeat limit reached"). Hoy llega al
            // host como PROVIDER_UNAVAILABLE genérico (que además es
            // reintentable: el mismo prompt vuelve a abortar). Señal propia.
            if (httpKind && REPEAT_ABORT_RE.test(kitError.message)) {
              throw new AgentKitError(
                "PROVIDER_REPEAT_ABORT",
                "the provider aborted the generation: token repeat limit reached (the model is looping)",
                { details: { ...(kitError.details ?? {}) } },
              );
            }
            throw error;
          }
          const enriched = new AgentKitError(
            "PROVIDER_CONTEXT_OVERFLOW",
            "the request does not fit the context of the loaded model instance (try reloading the model or increasing num_ctx)",
            {
              details: {
                ...(error.details ?? {}),
                ...overflow,
                ...(attemptedReload ? { reloaded: true } : {}),
              },
            },
          );
          // Un solo intento de autocura: descargar (keep_alive: 0) y reintentar.
          // Si vuelve a fallar igual, el error enriquecido es la verdad final.
          if (attemptedReload || contextMismatch !== "reload" || signal?.aborted) throw enriched;
          attemptedReload = true;
          await unload({ signal });
          continue;
        }
        const message = data?.message ?? {};
        // 1.23.1 (bug 2): el id de respaldo incluye el ÍNDICE — dos llamadas a
        // la MISMA tool en una respuesta compartían `ollama-<nombre>` y el
        // lote paralelo (claveado por callId) hacía que la segunda pisara a la
        // primera: el modelo recibía el mismo resultado dos veces.
        const toolCalls = (message.tool_calls ?? [])
          .map(normalizeProviderToolCall)
          .filter(Boolean)
          .map((call, index) => ({ ...call, id: call.id ?? `ollama-${call.name}-${index}` }));
        return {
          text: typeof message.content === "string" ? message.content : "",
          toolCalls,
          usage: normalizeUsage({
            inputTokens: data?.prompt_eval_count ?? null,
            outputTokens: data?.eval_count ?? null,
            reportedBy: "ollama",
          }),
        };
      }
    },
  };
}

function toWireMessage(message) {
  const wire = { role: message.role };
  if (message.role === "tool") {
    wire.content = message.text ?? "";
    return wire;
  }
  wire.content = message.text ?? "";
  if (Array.isArray(message.images) && message.images.length > 0) {
    wire.images = message.images.map((image) => image.dataBase64);
  }
  if (Array.isArray(message.toolCalls) && message.toolCalls.length > 0) {
    wire.tool_calls = message.toolCalls.map((call) => ({
      function: { name: call.name, arguments: call.arguments },
    }));
  }
  return wire;
}

function toWireTool(spec) {
  return { type: "function", function: { name: spec.name, description: spec.description, parameters: spec.parameters } };
}
