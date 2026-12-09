/**
 * Input-budget derivation (v2/v4). Pure module: no provider imports.
 * Derives compaction and truncation limits from a known context window so
 * small-model profiles don't rely on silent provider-side truncation.
 */

export function resolveInputBudget({
  numCtx,
  numPredict = 0,
  systemChars = 0,
  toolSchemaBytes = 0,
  safetyRatio = 0.15,
} = {}) {
  if (!Number.isInteger(numCtx) || numCtx <= 0) return null;
  const reserveOut = Math.min(
    Math.max(0, Number.isInteger(numPredict) ? numPredict : 0),
    Math.floor(numCtx * 0.5),
  );
  const safety = Math.ceil(numCtx * safetyRatio);
  const fixed = Math.ceil(Math.max(0, systemChars) / 4 + Math.max(0, toolSchemaBytes) / 4);
  const usable = Math.max(0, numCtx - reserveOut - safety - fixed);
  const compactAtTokens = Math.floor(usable * 0.6);
  const keepRecentTokens = Math.floor(usable * 0.4);
  return Object.freeze({
    numCtx,
    reserveOut,
    safety,
    fixed,
    usable,
    compactAtTokens,
    keepRecentTokens,
    summaryMaxChars: Math.max(256, Math.floor(usable * 0.3) * 4),
    maxToolResultChars: Math.max(256, Math.floor(usable * 0.2) * 4),
    maxTurnToolChars: Math.max(512, Math.floor(usable * 0.5) * 4),
  });
}

export function capTail(text, maxChars, marker = "…[resumen recortado: se descartó lo más antiguo]\n") {
  if (typeof text !== "string") text = String(text ?? "");
  if (!Number.isInteger(maxChars) || maxChars <= 0) return { text: "", truncated: false };
  if (text.length <= maxChars) return { text, truncated: false };
  const safeMarker = marker.length >= maxChars ? marker.slice(0, maxChars) : marker;
  const budget = Math.max(0, maxChars - safeMarker.length);
  return { text: safeMarker + text.slice(text.length - budget), truncated: true };
}

export function capHeadTail(text, maxChars, marker = "\n...[truncated]...\n") {
  if (typeof text !== "string") text = String(text ?? "");
  if (!Number.isInteger(maxChars) || maxChars <= 0) return { text: "", truncated: Boolean(text) };
  if (text.length <= maxChars) return { text, truncated: false };
  const safeMarker = marker.length >= maxChars ? marker.slice(0, maxChars) : marker;
  const budget = Math.max(0, maxChars - safeMarker.length);
  const head = Math.ceil(budget * 0.6);
  const tail = budget - head;
  return { text: text.slice(0, head) + safeMarker + text.slice(text.length - tail), truncated: true };
}
