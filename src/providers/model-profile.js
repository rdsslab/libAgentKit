/**
 * Model option profiles selected by detected characteristics (size/capabilities),
 * not by model name. This keeps defaults reusable for models not known in advance.
 *
 * The resolver is pure and conservative: it never forces a seed, and callers can
 * override any option. Host limits (CPU-only, RAM) are passed explicitly.
 *
 * Since 1.5 it also derives ALIGNED turn timeouts per size class (see
 * `suggestLimits`): the turn deadline governs and the per-provider-call
 * deadline equals it (an inner shorter ceiling only makes sense when the host
 * sets `limits.providerTimeoutMs` explicitly — the core clamps it).
 */

import os from "node:os";

const CPU_ONLY_HOST = Object.freeze({ cpuOnly: true, ramGb: 7.5 });

/**
 * Turn timeout per size class, CPU-only host. Evidence from the eval corpus on
 * the reference host (i3-1115G4, no GPU): imagen (0.8B) 183 s, landing
 * (lfm3-omni:2b) ~300 s, matemáticas (4B) 497 s. The per-call deadline equals
 * the turn deadline: on CPU a long generation is real work, not a hang.
 * Non-CPU hosts (GPU / remote API) use the fast default.
 */
const TIMEOUT_PROFILE_MS = Object.freeze({
  tiny: 240_000,
  small: 360_000,
  "medium-cpu": 600_000,
  "large-cpu": 900_000,
  "safe-default": 360_000,
});
const TIMEOUT_REMOTE_MS = 120_000;
const TIMEOUT_MIN_MS = 30_000;

/** Parse "0.8B"/"360M" style sizes to billions of parameters. */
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

function clampNumCtx(wanted, contextLength) {
  const ctx = Number.isInteger(contextLength) && contextLength > 0 ? contextLength : null;
  if (ctx == null) return wanted;
  return Math.min(wanted, ctx);
}

/**
 * Resolve a base option profile from model characteristics.
 *
 * @param {object} input
 * @param {number|null} [input.parameterSizeB] - model size in billions of params
 * @param {number|null} [input.contextLength] - detected context window (tokens)
 * @param {object} [input.capabilities] - merged capabilities (vision/toolCalling/contextWindow)
 * @param {object} [input.host] - host hints
 * @param {"short"|"long"} [input.task] - generation length hint
 * @returns {{ name: string, options: object, limits: {timeoutMs: number, providerTimeoutMs: number}, notes: string[] }}
 */
export function resolveModelProfile({
  parameterSizeB = null,
  contextLength = null,
  capabilities = null,
  host = CPU_ONLY_HOST,
  task = "short",
} = {}) {
  const notes = [];
  const cpuOnly = host?.cpuOnly !== false;
  const size = typeof parameterSizeB === "number" && Number.isFinite(parameterSizeB) ? parameterSizeB : null;
  const ctxDetected = Number.isInteger(contextLength) && contextLength > 0 ? contextLength : (capabilities?.contextWindow?.value ?? null);

  // Size class (by parameter count). Unknown -> safe-default.
  let name;
  if (size == null) name = "safe-default";
  else if (size <= 1.5) name = "tiny";
  else if (size <= 3) name = "small";
  else if (size <= 8) name = "medium-cpu";
  else name = "large-cpu";

  // Base options per class. No seed (non-deterministic by default; pass --seed for benchmarks).
  let options;
  if (name === "tiny") {
    options = {
      temperature: 0.7,
      top_p: 0.95,
      top_k: 20,
      repeat_penalty: 1.1,
      num_predict: task === "long" ? 2048 : 1024,
      num_ctx: 4096,
    };
    notes.push("Tiny model: shorter context/predict to reduce loops and latency.");
  } else if (name === "small") {
    options = {
      temperature: 0.5,
      top_p: 0.9,
      top_k: 40,
      repeat_penalty: 1.1,
      num_predict: task === "long" ? 2048 : 1024,
      num_ctx: 8192,
    };
    notes.push("Small model: balanced defaults.");
  } else if (name === "medium-cpu") {
    options = {
      temperature: 0.6,
      top_p: 0.9,
      top_k: 40,
      repeat_penalty: 1.1,
      num_predict: task === "long" ? 1536 : 768,
      num_ctx: 4096,
    };
    notes.push("Medium model on CPU-only: limited num_predict/ctx to fit latency/RAM.");
  } else if (name === "large-cpu") {
    options = {
      temperature: 0.6,
      top_p: 0.9,
      top_k: 40,
      repeat_penalty: 1.1,
      num_predict: task === "long" ? 1024 : 512,
      num_ctx: 4096,
    };
    notes.push("Large model on CPU-only: expect slow generation; keep outputs short.");
  } else {
    options = {
      temperature: 0.7,
      top_p: 0.9,
      repeat_penalty: 1.1,
      num_predict: task === "long" ? 1536 : 1024,
      num_ctx: 4096,
    };
    notes.push("Unknown model size: safe conservative defaults.");
  }

  // Host constraints.
  if (cpuOnly) options.num_gpu = 0;
  if (host?.numThread) options.num_thread = host.numThread;

  // Aligned turn timeout: per size class on CPU-only hosts, fast default otherwise.
  // `host.timeoutScale` is the environment dial (e.g. 0.5 on a fast desktop,
  // 2 on a loaded shared box); explicit `limits` from the host always win.
  const baseTimeout = cpuOnly ? (TIMEOUT_PROFILE_MS[name] ?? TIMEOUT_PROFILE_MS["safe-default"]) : TIMEOUT_REMOTE_MS;
  const scale = Number.isFinite(host?.timeoutScale) && host.timeoutScale > 0 ? host.timeoutScale : 1;
  const timeoutMs = Math.max(TIMEOUT_MIN_MS, Math.round((baseTimeout * scale) / 1000) * 1000);
  if (scale !== 1) notes.push(`timeout escalado ×${scale} por host.timeoutScale.`);
  notes.push(`timeout del turno ${Math.round(timeoutMs / 1000)} s (${cpuOnly ? `CPU-only, clase ${name}` : "host rápido/API remota"}); providerTimeoutMs igualado.`);

  // Never exceed detected context window.
  options.num_ctx = clampNumCtx(options.num_ctx, ctxDetected);
  if (ctxDetected && options.num_ctx === ctxDetected) {
    notes.push(`num_ctx clamped to detected context window (${ctxDetected}).`);
  }

  const limits = { timeoutMs, providerTimeoutMs: timeoutMs };

  // Issue #17: modelos tiny/small CON visión en CPU-only. Medido con
  // lfm3-omni:2b: fotos ≥2 MP (1080×1920) degeneran el texto o hacen que el
  // provider aborte; ≤0.9 MP (720×1280) funciona. Se deriva el tope de lado
  // mayor y se documenta la temperatura (la franja 0.5-0.7 del perfil es
  // exactamente la que degrada en turnos con imagen: no se cambia el default,
  // se avisa — la decisión es del host).
  const smallVisionCpu = (name === "tiny" || name === "small")
    && capabilities?.vision?.value === "supported"
    && cpuOnly;
  if (smallVisionCpu) {
    limits.attachmentImageMaxEdge = 1280;
    notes.push("Vision image: cap the attached image edge at 1280 px (limits.attachmentImageMaxEdge derived) and prefer a low temperature; ≥2 MP degenerates small vision models on CPU.");
  }

  // Do not set seed by default (caller may pass it explicitly).
  return {
    name,
    options,
    limits,
    notes,
    detected: { parameterSizeB: size, contextLength: ctxDetected ?? null },
  };
}

/**
 * Host hints detected from the machine (node:os). `cpuOnly` is NOT reliably
 * detectable from Node: it defaults to true (conservative — a GPU host just
 * gets generous timeouts; the inverse would cut real CPU turns short).
 *
 * @param {object} [hints]
 * @param {boolean} [hints.cpuOnly] - force the CPU-only assumption (default true)
 * @param {number} [hints.timeoutScale] - multiplier for the derived timeouts
 * @returns {{ cpuOnly: boolean, ramGb: number, numThread: number|null, timeoutScale: number }}
 */
export function detectHostHints({ cpuOnly = true, timeoutScale } = {}) {
  const cores = os.cpus().length || null;
  return {
    cpuOnly: cpuOnly !== false,
    ramGb: Number((os.totalmem() / 1024 ** 3).toFixed(1)),
    numThread: cores,
    timeoutScale: Number.isFinite(timeoutScale) && timeoutScale > 0 ? timeoutScale : 1,
  };
}

/**
 * Suggested limits (aligned turn + provider-call timeouts) for a model/host,
 * with host overrides applied on top (explicit values always win). The result
 * is meant to be spread into `createAgent`/`createRuntime`:
 *
 *   const { limits, notes } = suggestLimits({ parameterSizeB: 4, host: detectHostHints() });
 *   createAgent({ provider, limits });
 *
 * The core (`resolveLimits`) still enforces the alignment invariant, so even a
 * hand-rolled `providerTimeoutMs` can never outlive the turn deadline.
 *
 * @param {object} [input] - same inputs as `resolveModelProfile`, plus:
 * @param {object} [input.overrides] - explicit `limits` keys from the host
 * @returns {{ name: string, options: object, limits: object, notes: string[], detected: object }}
 */
export function suggestLimits({
  parameterSizeB = null,
  contextLength = null,
  capabilities = null,
  host = detectHostHints(),
  task = "short",
  overrides = {},
} = {}) {
  const profile = resolveModelProfile({ parameterSizeB, contextLength, capabilities, host, task });
  const limits = { ...profile.limits };
  for (const [key, value] of Object.entries(overrides ?? {})) {
    if (value !== undefined && value !== null) limits[key] = value;
  }
  // Misma regla que el núcleo: un override de solo timeoutMs arrastra al
  // providerTimeoutMs (si el host no fijó ese explícitamente).
  if (limits.timeoutMs != null && overrides?.providerTimeoutMs == null) {
    limits.providerTimeoutMs = limits.timeoutMs;
  }
  if (Object.keys(overrides ?? {}).some((key) => overrides[key] != null)) {
    profile.notes.push("overrides explícitos del host aplicados sobre el perfil.");
  }
  return { ...profile, limits };
}

/**
 * Issue #32: política de COMPORTAMIENTO recomendada por tamaño de modelo
 * detectado. Complementa a `suggestLimits` (timeouts) y a `resolveModelProfile`
 * (opciones del provider, p. ej. num_predict): aquí viven los perillas de
 * comportamiento que los modelos pequeños necesitan medidas (reintentos, bucles
 * intra-respuesta, aislamiento de adjuntos).
 *
 * SOLO recomendación — no se aplica nada automáticamente (default = comportamiento
 * histórico). El host decide:
 *
 *   const policy = suggestBehaviorPolicy({ parameterSizeB: 0.8 });
 *   const agent = createAgent({ provider, limits: policy.limits });
 *   await session.send({ text, ...policy.sendOptions });
 *
 * `overrides` (valores explícitos del host) ganan siempre, por bucket. La
 * procedencia medida de cada valor viaja en `notes`. Ortogonal a `suggestLimits`:
 * típicamente el host combina ambos (`{ ...suggestLimits(...).limits, ...policy.limits }`).
 *
 * @param {object} [input]
 * @param {number|null} [input.parameterSizeB] tamaño detectado (billions de params)
 * @param {object} [input.overrides] `{ limits: {...}, sendOptions: {...} }` explícitos del host
 * @returns {{ name: string, limits: object, sendOptions: object, notes: string[] }}
 */
export function suggestBehaviorPolicy({
  parameterSizeB = null,
  overrides = {},
} = {}) {
  const size = typeof parameterSizeB === "number" && Number.isFinite(parameterSizeB) ? parameterSizeB : null;
  let name;
  if (size == null) name = "unknown";
  else if (size <= 1.5) name = "tiny";
  else if (size <= 3) name = "small";
  else name = "large";

  const notes = [];
  let limits = {};
  let sendOptions = {};

  if (name === "tiny") {
    // Medición ≤1.5B (bot puente OpenFusionAPI, 2026-12-18/22): los reintentos de
    // recuperación NO se recuperan y queman el budget del turno entero.
    limits = { emptyRetries: 0, claimRetries: 0, stuckRetries: 0 };
    // Medición 1.7B (turnos 343-347): bucles generativos intra-answer autoproliferados.
    limits.repeatInAnswer = "reject";
    // Medición <1B (#27/#28): mezcla el adjunto actual con descripciones del historial.
    sendOptions = { attachmentIsolation: "strict" };
    notes.push("tiny (≤1.5B): emptyRetries/claimRetries/stuckRetries = 0 — los reintentos no se recuperan y queman el budget del turno (medición ≤1B, turnos 327-358: 564-617 s terminando en empty).");
    notes.push("tiny: repeatInAnswer = 'reject' — bucles generativos intra-answer (medición 1.7B: 5× bloques casi idénticos, turnos 343-347).");
    notes.push("tiny: send({ attachmentIsolation: 'strict' }) — <1B contamina el turno con descripciones de adjuntos del historial (#27/#28). Inerte si el turno no lleva adjuntos.");
    notes.push("num_predict ya lo acota resolveModelProfile (tiny: 1024 corto / 2048 largo según task); esta política cubre los perillas de comportamiento, no las opciones del provider.");
  } else if (name === "small") {
    notes.push("small (≤3B): los reintentos SÍ ayudan a este tamaño (medición lfm3-omni:2b, #15: turno empty → reintento → respuesta legible), así que NO se ponen a 0. Los timeouts los fija suggestLimits. Sin política de comportamiento adicional medida para esta franja.");
  } else if (name === "unknown") {
    notes.push("Tamaño de modelo desconocido: sin recomendación de comportamiento (comportamiento histórico). Pasa el parameterSizeB detectado (provider.modelInfo().parameterSizeB).");
  } else {
    notes.push("Modelo mediano/grande (>3B): no aplica la política de modelos pequeños (comportamiento histórico).");
  }

  // Overrides explícitos del host ganan, por bucket (limits y sendOptions aparte).
  for (const [key, value] of Object.entries(overrides?.limits ?? {})) {
    if (value !== undefined && value !== null) limits[key] = value;
  }
  for (const [key, value] of Object.entries(overrides?.sendOptions ?? {})) {
    if (value !== undefined && value !== null) sendOptions[key] = value;
  }
  if (Object.keys(overrides?.limits ?? {}).length > 0 || Object.keys(overrides?.sendOptions ?? {}).length > 0) {
    notes.push("overrides explícitos del host aplicados sobre la política recomendada.");
  }

  return { name, limits, sendOptions, notes };
}

/**
 * Merge explicit option overrides over a base profile. Only defined (not
 * undefined/null) overrides are applied. This lets CLI flags win over profiles.
 */
export function mergeOptions(base = {}, overrides = {}) {
  const out = { ...(base ?? {}) };
  for (const [key, value] of Object.entries(overrides ?? {})) {
    if (value !== undefined && value !== null) out[key] = value;
  }
  return out;
}
