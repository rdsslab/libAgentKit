/**
 * Capability detection and caching (v2 §7, §11.4; paso 2, §11). Capabilities
 * carry a value (supported/unsupported/unknown) AND a source
 * (host-override > detected > declared). Unknown is never treated as support.
 * Ollama detection uses /api/tags (+ /api/show for the context window) with a
 * TTL cache keyed by (baseUrl, model) — the H14 lesson from the previous
 * repo: a static table lies; the endpoint data exists and is generic.
 */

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
 * Returns { detected, detectedAt } — detection failure yields `unknown`
 * values (never assumptions) and an error note.
 */
export async function detectOllamaCapabilities({ baseUrl, model, fetchImpl = fetch, signal, timeoutMs = 5_000 }) {
  const detected = { vision: "unknown", toolCalling: "unknown", contextWindow: null };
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
    }
  } catch {
    // endpoint unavailable → unknown (never assumed)
  }
  if (detected.vision !== "unknown") {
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
        if (contextLength) detected.contextWindow = contextLength[1];
      }
    } catch {
      // context window stays unknown; capabilities already detected
    }
  }
  return { detected, detectedAt: new Date().toISOString() };
}

function withTimeout(signal, timeoutMs) {
  const timeout = AbortSignal.timeout(timeoutMs);
  return signal ? AbortSignal.any([signal, timeout]) : timeout;
}
