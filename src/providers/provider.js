/**
 * Shared provider plumbing: one HTTP JSON helper with a single timeout knob
 * (H17 lesson: two knobs — outer wrapper vs transport — caused zombie
 * generations; here the abort/timeout signal reaches the real request), plus
 * internal-message → provider mapping helpers.
 *
 * The internal message format (paso 2, §2):
 *   { role: "system"|"user"|"assistant"|"tool", text: string,
 *     images?: [{ mimeType, dataBase64 }],
 *     toolCalls?: [{ id, name, arguments }], toolCallId?: string }
 */

import { AgentKitError, boundText } from "../contracts/errors.js";

const DEFAULT_HTTP_TIMEOUT_MS = 120_000;

/**
 * Deadline EFECTIVO de la petición.
 *
 * `AbortSignal.timeout()` reventaba con TypeError/RangeError de Node si el host
 * pasaba `timeoutMs` nulo, indefinido o negativo, y esos errores crudos se
 * escapaban del contrato (un `PROVIDER_*` tipado, no un `ERR_INVALID_ARG_TYPE`).
 * Un valor no utilizable cae al default en vez de reventar.
 */
function effectiveTimeout(timeoutMs) {
  return Number.isInteger(timeoutMs) && timeoutMs > 0 ? timeoutMs : DEFAULT_HTTP_TIMEOUT_MS;
}

/**
 * Un solo deadline para la petición: aborta el fetch Y rechaza la espera.
 *
 * Antes el timeout dependía de que `fetch` respetase el AbortSignal. Con el
 * `fetchImpl` inyectado (tests, proxies, node-fetch v2) un fetch que ignore la
 * señal colgaba el turno PARA SIEMPRE: la sesión se quedaba con `#inFlight` en
 * true y todos los envíos siguientes recibían SESSION_CONCURRENT. El temporizador
 * propio garantiza que la promesa se liquide aunque el fetch no colabore.
 */
async function fetchWithDeadline({ url, init, signal, timeoutMs, fetchImpl }) {
  const ms = effectiveTimeout(timeoutMs);
  const controller = new AbortController();
  const composed = signal ? AbortSignal.any([signal, controller.signal]) : controller.signal;
  let timer;
  const deadline = new Promise((_resolve, reject) => {
    timer = setTimeout(() => {
      const timedOut = new AgentKitError("PROVIDER_TIMEOUT", `provider did not answer within ${ms} ms`);
      try { controller.abort(timedOut); } catch { /* el abort es best effort */ }
      reject(timedOut);
    }, ms);
    // OJO: sin unref a propósito. Con unref, si el fetch colgado no deja
    // ningún handle vivo, el bucle de eventos se vacía antes de que dispare el
    // temporizador y el proceso muere con el turno a medias; el finally de
    // abajo lo limpia en cuanto la petición se liquide.
  });
  try {
    return await Promise.race([fetchImpl(url, { ...init, signal: composed }), deadline]);
  } catch (error) {
    if (error instanceof AgentKitError && error.code === "PROVIDER_TIMEOUT") throw error;
    throw mapFetchError(error, signal);
  } finally {
    clearTimeout(timer);
  }
}

/** POST JSON with timeout+abort; maps failures to stable provider errors. */
export async function postJson({ url, body, headers = {}, signal, timeoutMs, fetchImpl = fetch }) {
  const response = await fetchWithDeadline({
    url,
    init: {
      method: "POST",
      headers: { "content-type": "application/json", ...headers },
      body: JSON.stringify(body),
    },
    signal,
    timeoutMs,
    fetchImpl,
  });
  if (!response.ok) {
    const detail = boundText(await response.text().catch(() => ""), 200);
    // El status HTTP viaja en details: el host decide reintentar/compactar sin
    // parsear la prosa del mensaje (lección del bot ollama-bot: distinguir
    // "el modelo falló" de "la petición no cupo" exigía un regex sobre texto).
    const details = { httpStatus: response.status };
    if (response.status >= 500 || response.status === 429) {
      throw new AgentKitError("PROVIDER_UNAVAILABLE", `HTTP ${response.status} from provider: ${detail}`, { details });
    }
    throw new AgentKitError("PROVIDER_PROTOCOL", `HTTP ${response.status} from provider: ${detail}`, { details });
  }
  try {
    return await response.json();
  } catch {
    throw new AgentKitError("PROVIDER_PROTOCOL", "provider returned a non-JSON body");
  }
}

/** GET JSON with the same failure mapping. */
export async function getJson({ url, headers = {}, signal, timeoutMs, fetchImpl = fetch }) {
  const response = await fetchWithDeadline({ url, init: { method: "GET", headers }, signal, timeoutMs, fetchImpl });
  if (!response.ok) {
    const detail = boundText(await response.text().catch(() => ""), 200);
    const details = { httpStatus: response.status };
    if (response.status >= 500 || response.status === 429) {
      throw new AgentKitError("PROVIDER_UNAVAILABLE", `HTTP ${response.status} from provider: ${detail}`, { details });
    }
    throw new AgentKitError("PROVIDER_PROTOCOL", `HTTP ${response.status} from provider: ${detail}`, { details });
  }
  try {
    return await response.json();
  } catch {
    throw new AgentKitError("PROVIDER_PROTOCOL", "provider returned a non-JSON body");
  }
}

function mapFetchError(error, signal) {
  if (signal?.aborted) return new AgentKitError("PROVIDER_CANCELLED", "turn cancelled");
  if (error?.name === "TimeoutError" || error?.name === "AbortError") {
    return new AgentKitError("PROVIDER_TIMEOUT", "provider request timed out");
  }
  const cause = error?.cause?.code ?? error?.code ?? "";
  if (String(cause).includes("ECONNREFUSED") || String(cause).includes("ENOTFOUND") || String(cause).includes("EAI_AGAIN")) {
    return new AgentKitError("PROVIDER_UNAVAILABLE", `provider endpoint unreachable (${cause})`);
  }
  return new AgentKitError("PROVIDER_UNAVAILABLE", boundText(error?.message ?? "network failure", 200));
}

/** Validate a model/tool call descriptor from the provider wire format. */
export function normalizeProviderToolCall(call) {
  if (!call || typeof call !== "object") return null;
  const fn = call.function ?? call;
  const name = typeof fn.name === "string" ? fn.name : null;
  if (!name) return null;
  let args = fn.arguments ?? {};
  if (typeof args === "string") {
    try {
      args = JSON.parse(args);
    } catch {
      args = { __invalidArguments: args }; // schema validation will reject it honestly
    }
  }
  return { id: typeof call.id === "string" ? call.id : null, name, arguments: args };
}

export function normalizeUsage({ inputTokens = null, outputTokens = null, reportedBy }) {
  const usage = {
    inputTokens: Number.isInteger(inputTokens) && inputTokens >= 0 ? inputTokens : null,
    outputTokens: Number.isInteger(outputTokens) && outputTokens >= 0 ? outputTokens : null,
    totalTokens: null,
    reportedBy,
  };
  usage.totalTokens = usage.inputTokens !== null && usage.outputTokens !== null
    ? usage.inputTokens + usage.outputTokens
    : null;
  if (usage.inputTokens === null && usage.outputTokens === null) return null;
  if (usage.inputTokens === null || usage.outputTokens === null) usage.reportedBy = `${reportedBy}-incomplete`;
  return usage;
}
