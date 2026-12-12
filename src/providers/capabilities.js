/**
 * Capability detection and caching (v2 §7, §11.4; paso 2, §11). Capabilities
 * carry a value (supported/unsupported/unknown) AND a source
 * (host-override > detected > declared). Unknown is never treated as support.
 * Ollama detection uses /api/tags (+ /api/show for the context window) with a
 * TTL cache keyed by (baseUrl, model) — the H14 lesson from the previous
 * repo: a static table lies; the endpoint data exists and is generic.
 */

import { suggestLimits } from "./model-profile.js";

export const CAPABILITY_TTL_MS = 60_000;

export function createCapabilityCache({ ttlMs = CAPABILITY_TTL_MS, now = Date.now } = {}) {
  const cache = new Map(); // key → { value, fetchedAt }
  const keyOf = (baseUrl, model) => `${baseUrl}::${model}`;
  return {
    get(baseUrl, model) {
      const hit = cache.get(keyOf(baseUrl, model));
      if (!hit) return null;
      if (now() - hit.fetchedAt > ttlMs) {
        cache.delete(keyOf(baseUrl, model));
        return null;
      }
      return hit.value;
    },
    set(baseUrl, model, value) {
      cache.set(keyOf(baseUrl, model), { value, fetchedAt: now() });
    },
    invalidate(baseUrl = null, model = null) {
      if (baseUrl === null) cache.clear();
      else if (model === null) {
        for (const key of cache.keys()) if (key.startsWith(`${baseUrl}::`)) cache.delete(key);
      } else cache.delete(keyOf(baseUrl, model));
    },
    size() {
      return cache.size;
    },
  };
}

/**
 * Merge capability layers. Precedence: host-override > detected > declared.
 * Every resulting capability keeps its source.
 */
export function mergeCapabilities({ declared = null, detected = null, hostOverride = null }) {
  const merged = {};
  for (const name of ["vision", "toolCalling", "contextWindow"]) {
    if (hostOverride && name in hostOverride) {
      merged[name] = { value: normalize(name, hostOverride[name]), source: "host-override" };
    } else if (detected && name in detected && detected[name] !== undefined) {
      merged[name] = { value: detected[name], source: "detected" };
    } else if (declared && declared[name] !== undefined && declared[name] !== "unknown" && declared[name] !== null) {
      // A declared "unknown" is not a declaration: it stays "none" (paso 2, §11).
      merged[name] = { value: normalize(name, declared[name]), source: "declared" };
    } else {
      merged[name] = { value: normalize(name, undefined), source: "none" };
    }
  }
  return merged;
}

function normalize(name, value) {
  if (name === "contextWindow") {
    return Number.isInteger(value) && value > 0 ? value : null;
  }
  if (value === true) return "supported";
  if (value === false) return "unsupported";
  return "unknown";
}

/**
 * Detect real capabilities from an Ollama endpoint.
 * Returns { detected, detectedAt, modelInfo } — detection failure yields
 * `unknown` values (never assumptions) and an error note.
 *
 * modelInfo is best-effort metadata used for profile selection (not by core):
 * parameter size, family, context window.
 */
export async function detectOllamaCapabilities({ baseUrl, model, fetchImpl = fetch, signal, timeoutMs = 5_000 }) {
  const detected = { vision: "unknown", toolCalling: "unknown", contextWindow: null };
  const modelInfo = { parameterSize: null, parameterSizeB: null, family: null, contextLength: null };
  const base = String(baseUrl).replace(/\/+$/, "");
  try {
    const response = await fetchImpl(`${base}/api/tags`, {
      method: "GET",
      signal: withTimeout(signal, timeoutMs),
    });
    if (response.ok) {
      const body = await response.json();
      const entry = (body?.models ?? []).find((m) => m.name === model || m.name === `${model}:latest` || m.model === model);
      if (entry && Array.isArray(entry.capabilities)) {
        detected.vision = entry.capabilities.includes("vision") ? "supported" : "unsupported";
        detected.toolCalling = entry.capabilities.includes("tools") ? "supported" : "unsupported";
      }
      if (entry?.details?.parameter_size) modelInfo.parameterSize = String(entry.details.parameter_size);
      if (entry?.details?.family) modelInfo.family = String(entry.details.family);
    }
  } catch {
    // endpoint unavailable → unknown (never assumed)
  }
  try {
    const show = await fetchImpl(`${base}/api/show`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ model }),
      signal: withTimeout(signal, timeoutMs),
    });
    if (show.ok) {
      const info = await show.json();
      const contextLength = Object.entries(info?.model_info ?? {}).find(([key]) => key.endsWith(".context_length"));
      if (contextLength) {
        detected.contextWindow = contextLength[1];
        modelInfo.contextLength = contextLength[1];
      }
      // /api/show may also expose details in some Ollama versions
      if (!modelInfo.parameterSize && info?.details?.parameter_size) modelInfo.parameterSize = String(info.details.parameter_size);
      if (!modelInfo.family && info?.details?.family) modelInfo.family = String(info.details.family);
    }
  } catch {
    // context window / metadata stays unknown
  }
  modelInfo.parameterSizeB = parseParameterSizeB(modelInfo.parameterSize);
  return { detected, detectedAt: new Date().toISOString(), modelInfo };
}

/** Parse "0.8B", "4B", "7.1B", "360M" into billions (number) or null. */
export function parseParameterSizeB(value) {
  if (typeof value !== "string") return null;
  const m = value.trim().toUpperCase().match(/^([0-9]+(?:\.[0-9]+)?)\s*([BMK])$/);
  if (!m) return null;
  const n = Number(m[1]);
  if (!Number.isFinite(n)) return null;
  if (m[2] === "B") return n;
  if (m[2] === "M") return n / 1000;
  if (m[2] === "K") return n / 1_000_000;
  return null;
}

function withTimeout(signal, timeoutMs) {
  const timeout = AbortSignal.timeout(timeoutMs);
  return signal ? AbortSignal.any([signal, timeout]) : timeout;
}

/**
 * Suggested limits derived from a live Ollama endpoint (model size + context
 * window + host hints). Detection failure degrades to the safe-default profile
 * (never throws) — same contract as `detectOllamaCapabilities`.
 *
 * @param {object} input
 * @param {string} input.baseUrl - Ollama base URL
 * @param {string} input.model - model name
 * @param {object} [input.host] - host hints (default: `detectHostHints()`)
 * @param {"short"|"long"} [input.task] - generation length hint
 * @param {object} [input.overrides] - explicit limits keys (they always win)
 * @returns {Promise<{ name: string, options: object, limits: object, notes: string[], detected: object }>}
 */
export async function suggestLimitsForOllamaModel({
  baseUrl,
  model,
  host,
  task = "short",
  overrides = {},
  fetchImpl = fetch,
  timeoutMs = 5_000,
} = {}) {
  let sizeB = null;
  let contextLength = null;
  let contextWindow = null;
  try {
    const { modelInfo, detected } = await detectOllamaCapabilities({ baseUrl, model, fetchImpl, timeoutMs });
    sizeB = modelInfo?.parameterSizeB ?? null;
    contextLength = modelInfo?.contextLength ?? null;
    contextWindow = detected?.contextWindow ?? null;
  } catch {
    // endpoint unavailable → safe-default profile (never assumed)
  }
  return suggestLimits({
    parameterSizeB: sizeB,
    contextLength,
    capabilities: contextWindow ? { contextWindow: { value: contextWindow } } : null,
    ...(host ? { host } : {}),
    task,
    overrides,
  });
}
