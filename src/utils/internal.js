/**
 * Utilidades internas compartidas (sin dependencias: módulo hoja).
 *
 * Unifica las copias que antes vivían repetidas en ia.js, agent.js,
 * session.js, compaction.js, websearch.js, media.js y response-cache.js
 * (hallazgo U3 de docs/AUDIT_2026-12.md). No forma parte de la API pública.
 */

export const isPlainObject = (value) => value != null && typeof value === "object" && !Array.isArray(value);

export const normalizeArray = (value) => {
	if (value == null) return [];
	return Array.isArray(value) ? value : [value];
};

export const toFiniteNumber = (value) => {
	const n = Number(value);
	return Number.isFinite(n) ? n : null;
};

export const finite = (value, fallback) => {
	const number = Number(value);
	return Number.isFinite(number) ? number : fallback;
};

export const clamp = (value, min, max) => Math.min(Math.max(value, min), max);

/** Serialización estable (claves ordenadas) para fingerprints y claves de caché. */
export const stableStringify = (value) => {
	if (Array.isArray(value)) {
		return `[${value.map((item) => stableStringify(item)).join(",")}]`;
	}
	if (isPlainObject(value)) {
		return `{${Object.keys(value).sort().map((key) => `${JSON.stringify(key)}:${stableStringify(value[key])}`).join(",")}}`;
	}
	return JSON.stringify(value);
};

/** Texto plano de un contenido de mensaje (string, partes o nativo). */
export const messageText = (message) => {
	const content = message?.content;
	if (typeof content === "string") return content;
	if (Array.isArray(content)) {
		return content.map((part) => {
			if (typeof part === "string") return part;
			if (part?.type === "text") return part.text || "";
			if (part?.type === "image" || part?.type === "image_url") return "[image]";
			return "";
		}).filter(Boolean).join("\n");
	}
	try { return JSON.stringify(content ?? ""); } catch { return String(content ?? ""); }
};

/**
 * Combina un signal externo con un timeout en un solo AbortSignal.
 * Devuelve undefined cuando no hay nada que combinar.
 * (Reemplaza createExecutionSignal/buildSignal/withTimeoutSignal.)
 */
export const combineSignals = (externalSignal, timeoutMs) => {
	const signals = [];
	if (externalSignal) signals.push(externalSignal);
	if (Number.isFinite(timeoutMs) && timeoutMs > 0) signals.push(AbortSignal.timeout(timeoutMs));
	if (!signals.length) return undefined;
	if (signals.length === 1) return signals[0];
	return typeof AbortSignal.any === "function" ? AbortSignal.any(signals) : signals[0];
};
