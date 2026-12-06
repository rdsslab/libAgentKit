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

/** POST JSON with timeout+abort; maps failures to stable provider errors. */
export async function postJson({ url, body, headers = {}, signal, timeoutMs, fetchImpl = fetch }) {
  const timeout = AbortSignal.timeout(timeoutMs);
  const composed = signal ? AbortSignal.any([signal, timeout]) : timeout;
  let response;
  try {
    response = await fetchImpl(url, {
      method: "POST",
      headers: { "content-type": "application/json", ...headers },
      body: JSON.stringify(body),
      signal: composed,
    });
  } catch (error) {
    throw mapFetchError(error, signal);
  }
  if (!response.ok) {
    const detail = boundText(await response.text().catch(() => ""), 200);
    if (response.status >= 500 || response.status === 429) {
      throw new AgentKitError("PROVIDER_UNAVAILABLE", `HTTP ${response.status} from provider: ${detail}`);
    }
    throw new AgentKitError("PROVIDER_PROTOCOL", `HTTP ${response.status} from provider: ${detail}`);
  }
  try {
    return await response.json();
  } catch {
    throw new AgentKitError("PROVIDER_PROTOCOL", "provider returned a non-JSON body");
  }
}

/** GET JSON with the same failure mapping. */
export async function getJson({ url, headers = {}, signal, timeoutMs, fetchImpl = fetch }) {
  const timeout = AbortSignal.timeout(timeoutMs);
  const composed = signal ? AbortSignal.any([signal, timeout]) : timeout;
  let response;
  try {
    response = await fetchImpl(url, { method: "GET", headers, signal: composed });
  } catch (error) {
    throw mapFetchError(error, signal);
  }
  if (!response.ok) {
    const detail = boundText(await response.text().catch(() => ""), 200);
    if (response.status >= 500 || response.status === 429) {
      throw new AgentKitError("PROVIDER_UNAVAILABLE", `HTTP ${response.status} from provider: ${detail}`);
    }
    throw new AgentKitError("PROVIDER_PROTOCOL", `HTTP ${response.status} from provider: ${detail}`);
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
