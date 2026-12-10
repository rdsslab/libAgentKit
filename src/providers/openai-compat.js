/**
 * OpenAI-compatible adapter (v2 §7): POST {baseUrl}/chat/completions.
 * `baseUrl` must include the version path (e.g. "http://host/v1"); the
 * adapter appends the resource path. Credentials go ONLY to the configured
 * baseUrl — never to logs or events. No capability detection is assumed:
 * an OpenAI-compatible endpoint has no standard capability introspection, so
 * values stay `unknown` unless the host declares them.
 */

import { normalizeProviderToolCall, normalizeUsage, postJson } from "./provider.js";
import { AgentKitError } from "../contracts/errors.js";
import { mergeCapabilities } from "./capabilities.js";

const DEFAULT_TIMEOUT_MS = 120_000;

export function createOpenAICompatibleProvider({
  baseUrl,
  model,
  apiKey = null,
  headers = {},
  timeoutMs = DEFAULT_TIMEOUT_MS,
  capabilities: hostOverride = null,
  fetchImpl = fetch,
} = {}) {
  if (typeof baseUrl !== "string" || baseUrl.length === 0) {
    throw new TypeError("createOpenAICompatibleProvider requires a baseUrl (including version path, e.g. .../v1)");
  }
  if (typeof model !== "string" || model.length === 0) {
    throw new TypeError("createOpenAICompatibleProvider requires a model");
  }
  const declared = { vision: "unknown", toolCalling: "unknown", contextWindow: null };
  const requestHeaders = { ...headers };
  if (apiKey) requestHeaders.authorization = `Bearer ${apiKey}`;
  // Referencia real a la función (antes `refreshCapabilities` llamaba a un
  // identificador `capabilities` que no existía y lanzaba ReferenceError).
  const capabilitiesOf = () => mergeCapabilities({ declared, detected: null, hostOverride });

  return {
    id: "openai-compatible",
    model,
    baseUrl,
    capabilities() {
      return capabilitiesOf();
    },
    // Sin introspección estándar no hay nada que detectar: refrescar devuelve
    // las mismas capacidades (unknown salvo override del host), sin lanzar.
    refreshCapabilities: async () => capabilitiesOf(),

    async chat({ messages, tools, signal, timeoutMs = DEFAULT_TIMEOUT_MS }) {
      const body = {
        model,
        messages: messages.map(toWireMessage),
        stream: false,
      };
      if (tools && tools.length > 0) body.tools = tools.map(toWireTool);
      const data = await postJson({
        url: `${String(baseUrl).replace(/\/+$/, "")}/chat/completions`,
        body,
        headers: requestHeaders,
        signal,
        timeoutMs,
        fetchImpl,
      });
      // Un 200 con JSON válido pero sin `choices` no es una respuesta del
      // modelo: antes se degradaba a {text:"", toolCalls:[]} y el turno se
      // cerraba "bien" en silencio (un proxy devolviendo {"error": ...} con
      // 200 se leía como "el modelo no dijo nada"). Mismo criterio que el
      // cuerpo no-JSON: es una violación de protocolo.
      if (!Array.isArray(data?.choices) || data.choices.length === 0) {
        throw new AgentKitError("PROVIDER_PROTOCOL", "provider response has no choices[]");
      }
      const choice = data.choices[0];
      if (!choice || typeof choice !== "object" || !choice.message || typeof choice.message !== "object") {
        throw new AgentKitError("PROVIDER_PROTOCOL", "provider response has no choices[0].message");
      }
      const message = choice.message;
      const toolCalls = (message.tool_calls ?? [])
        .map(normalizeProviderToolCall)
        .filter(Boolean);
      return {
        text: typeof message.content === "string" ? message.content : "",
        toolCalls,
        usage: normalizeUsage({
          inputTokens: data?.usage?.prompt_tokens ?? null,
          outputTokens: data?.usage?.completion_tokens ?? null,
          reportedBy: "openai-compatible",
        }),
      };
    },
  };
}

function toWireMessage(message) {
  const wire = { role: message.role };
  if (message.role === "tool") {
    wire.content = message.text ?? "";
    wire.tool_call_id = message.toolCallId;
    return wire;
  }
  if (Array.isArray(message.images) && message.images.length > 0) {
    wire.content = [
      ...(message.text ? [{ type: "text", text: message.text }] : []),
      ...message.images.map((image) => ({
        type: "image_url",
        image_url: { url: `data:${image.mimeType};base64,${image.dataBase64}` },
      })),
    ];
  } else {
    wire.content = message.text ?? "";
  }
  if (Array.isArray(message.toolCalls) && message.toolCalls.length > 0) {
    wire.tool_calls = message.toolCalls.map((call) => ({
      id: call.id,
      type: "function",
      function: { name: call.name, arguments: JSON.stringify(call.arguments ?? {}) },
    }));
  }
  return wire;
}

function toWireTool(spec) {
  return { type: "function", function: { name: spec.name, description: spec.description, parameters: spec.parameters } };
}
