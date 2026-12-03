const isPlainObject = (value) => value != null && typeof value === "object" && !Array.isArray(value);

/**
 * @param {string} [baseUrl]
 * @returns {string} Base URL without trailing slashes.
 */
export const normalizeOllamaBaseUrl = (baseUrl) => {
	const raw = String(baseUrl || "http://127.0.0.1:11434").trim();
	return raw.replace(/\/+$/, "");
};

/**
 * Lists installed models through Ollama's `/api/tags` endpoint.
 *
 * @param {object} [options]
 * @param {string} [options.baseUrl]
 * @param {Function} [options.fetchImpl]
 * @param {AbortSignal} [options.signal]
 * @returns {Promise<Array<{name: string, model: string, size: number|null,
 *   modifiedAt: string|null, details: object|null, capabilities: string[],
 *   contextLength: number|null}>>}
 */
export const listOllamaModels = async ({ baseUrl, fetchImpl = globalThis.fetch, signal } = {}) => {
	const url = `${normalizeOllamaBaseUrl(baseUrl)}/api/tags`;
	const res = await (fetchImpl || fetch)(url, { method: "GET", signal });
	if (!res.ok) {
		throw new Error(`Ollama /api/tags failed: HTTP ${res.status}`);
	}
	const data = await res.json().catch(() => ({}));
	const models = Array.isArray(data?.models) ? data.models : [];
	return models.map((m) => ({
		name: m?.name || m?.model || "",
		model: m?.model || m?.name || "",
		size: m?.size ?? null,
		modifiedAt: m?.modified_at || null,
		details: isPlainObject(m?.details) ? m.details : null,
		capabilities: Array.isArray(m?.capabilities) ? m.capabilities : [],
		contextLength: m?.details?.context_length ?? null,
	})).filter((m) => m.name);
};

/* ------------------------------------------------------------------ */
/* H4 + H14 (docs/AUDIT_2026-12.md): /api/tags se consultaba en CADA   */
/* turno sin caché y sus `capabilities` por modelo (vision/tools/…)    */
/* no se consumían en ninguna decisión.                                */
/* ------------------------------------------------------------------ */

const MODEL_CACHE_TTL_MS = 60000;
const modelsCache = new Map(); // baseUrl -> { at, models }

/** @returns {number} Entries currently cached (test seam). */
export const ollamaModelCacheSize = () => modelsCache.size;

/** Clears the /api/tags cache (tests and host-driven invalidation). */
export const clearOllamaModelCache = (baseUrl) => {
	if (baseUrl) modelsCache.delete(normalizeOllamaBaseUrl(baseUrl));
	else modelsCache.clear();
};

/**
 * Lists models with a per-URL TTL cache. Ollama changes only when models are
 * pulled/removed, so 60 s is a safe default and a long-running bot stops
 * paying a round-trip per turn.
 */
export const listOllamaModelsCached = async ({ baseUrl, fetchImpl = globalThis.fetch, signal, ttlMs = MODEL_CACHE_TTL_MS } = {}) => {
	const key = normalizeOllamaBaseUrl(baseUrl);
	const cached = modelsCache.get(key);
	if (cached && (Date.now() - cached.at) < ttlMs) {
		return cached.models;
	}
	const models = await listOllamaModels({ baseUrl: key, fetchImpl, signal });
	modelsCache.set(key, { at: Date.now(), models });
	return models;
};

/**
 * Maps the raw capabilities of a model to the semantic flags the harness
 * understands. Without this, the static adapter registry (ollama → ["image"])
 * decided for every model: a model with audio could not receive native audio
 * and a text-only model was sent images (H14).
 *
 * @param {string[]} capabilities Raw values from /api/tags.
 * @returns {{media: string[], nativeToolCall: boolean|null, thinking: boolean|null}}
 */
export const ollamaCapabilitiesToSemantic = (capabilities = []) => {
	const set = new Set(capabilities.map((value) => String(value || "").toLowerCase()));
	// Sin `vision` el modelo NO recibe imágenes: base vacía, la visión añade.
	const media = [];
	if (set.has("vision")) media.push("image");
	if (set.has("audio")) media.push("audio");
	if (set.has("speech")) media.push("speech");
	// `thinking` es informativo: significa que el modelo PUEDE razonar, no que
	// haya que apagar su reasoning (hiddenReasoning queda en null).
	return {
		media,
		nativeToolCall: set.has("tools") ? true : null,
		thinking: set.has("thinking") ? true : null,
	};
};

/**
 * Returns the full `/api/show` payload for a model.
 *
 * @param {object} [options]
 * @param {string} [options.baseUrl]
 * @param {string} [options.model]
 * @param {Function} [options.fetchImpl]
 * @param {AbortSignal} [options.signal]
 * @returns {Promise<object>}
 */
export const showOllamaModel = async ({ baseUrl, model, fetchImpl = globalThis.fetch, signal } = {}) => {
	const url = `${normalizeOllamaBaseUrl(baseUrl)}/api/show`;
	const res = await (fetchImpl || fetch)(url, {
		method: "POST",
		headers: { "Content-Type": "application/json" },
		body: JSON.stringify({ model }),
		signal,
	});
	if (!res.ok) {
		throw new Error(`Ollama /api/show failed: HTTP ${res.status}`);
	}
	return res.json().catch(() => ({}));
};
