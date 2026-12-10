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

/**
 * Ventana de contexto EFECTIVA: la que el servidor va a usar de verdad.
 *
 * Hay tres fuentes y no coinciden. `capabilities().contextWindow` es el máximo
 * del modelo (`*.context_length` de /api/show: 32 768 en un qwen3.5:0.8b), pero
 * Ollama sirve cada petición con el `num_ctx` del request (a menudo 4096). Si el
 * presupuesto se calcula con el máximo, se envían prompts de 12 000 tokens a un
 * servidor que corta en 4096: el modelo trunca en silencio y se pierde el
 * `system`. Por eso manda, de más a menos específico:
 *
 *   1. `context.numCtx` — lo que el host sabe de su despliegue (gana siempre).
 *   2. `provider.options.num_ctx` — lo que el propio proveedor va a enviar.
 *   3. `capabilities().contextWindow` — el máximo del modelo, como último recurso.
 *
 * Devuelve `numCtx: null` cuando no hay ninguna fuente: ahí la compactación por
 * tokens no puede dispararse y la sesión lo avisa con CONTEXT_UNKNOWN en vez de
 * callarse.
 */
export function resolveEffectiveContext({
  contextNumCtx = null,
  contextNumPredict = null,
  providerOptions = null,
  detectedContextWindow = null,
} = {}) {
  const pick = (candidates) => {
    for (const candidate of candidates) {
      if (Number.isInteger(candidate) && candidate > 0) return candidate;
    }
    return null;
  };
  const fromContext = pick([contextNumCtx]);
  const fromProvider = pick([providerOptions?.num_ctx]);
  const fromDetected = pick([detectedContextWindow]);
  const numCtx = fromContext ?? fromProvider ?? fromDetected;
  const source = fromContext != null ? "context" : fromProvider != null ? "provider" : fromDetected != null ? "detected" : null;
  return Object.freeze({
    numCtx,
    numPredict: pick([contextNumPredict, providerOptions?.num_predict]) ?? 0,
    source,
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
