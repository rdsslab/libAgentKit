/**
 * Ollama native adapter (v2 §7): POST /api/chat with the wire format Ollama
 * actually speaks (images as a base64 array on the message; tool_calls with
 * object arguments). Non-streaming by contract (streaming is a documented
 * follow-up); the abort/timeout signal reaches the real request.
 */

import { normalizeProviderToolCall, normalizeUsage, postJson, getJson } from "./provider.js";
import { mergeCapabilities, createCapabilityCache, detectOllamaCapabilities } from "./capabilities.js";

const DEFAULT_TIMEOUT_MS = 120_000;

export function createOllamaProvider({
  baseUrl = "http://127.0.0.1:11434",
  model,
  timeoutMs: defaultTimeoutMs = DEFAULT_TIMEOUT_MS,
  capabilities: hostOverride = null,
  fetchImpl = fetch,
  options = {},
} = {}) {
  if (typeof model !== "string" || model.length === 0) {
    throw new TypeError("createOllamaProvider requires a model");
  }
  const cache = createCapabilityCache();
  const declared = { vision: "unknown", toolCalling: "unknown", contextWindow: null };
  let lastDetection = null;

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

    async chat({ messages, tools, signal, timeoutMs = defaultTimeoutMs }) {
      // Build options without undefined/null values; never force a seed by default.
      const cleanOptions = {};
      for (const [key, value] of Object.entries(options ?? {})) {
        if (value !== undefined && value !== null) cleanOptions[key] = value;
      }
      const body = {
        model,
        messages: messages.map(toWireMessage),
        stream: false,
        ...cleanOptions,
      };
      if (tools && tools.length > 0) body.tools = tools.map(toWireTool);
      const data = await postJson({
        url: `${String(baseUrl).replace(/\/+$/, "")}/api/chat`,
        body,
        signal,
        timeoutMs,
        fetchImpl,
      });
      const message = data?.message ?? {};
      const toolCalls = (message.tool_calls ?? [])
        .map(normalizeProviderToolCall)
        .filter(Boolean)
        .map((call) => ({ ...call, id: call.id ?? `ollama-${call.name}` }));
      return {
        text: typeof message.content === "string" ? message.content : "",
        toolCalls,
        usage: normalizeUsage({
          inputTokens: data?.prompt_eval_count ?? null,
          outputTokens: data?.eval_count ?? null,
          reportedBy: "ollama",
        }),
      };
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

export { getJson };
