/**
 * Model option profiles selected by detected characteristics (size/capabilities),
 * not by model name. This keeps defaults reusable for models not known in advance.
 *
 * The resolver is pure and conservative: it never forces a seed, and callers can
 * override any option. Host limits (CPU-only, RAM) are passed explicitly.
 */

const CPU_ONLY_HOST = Object.freeze({ cpuOnly: true, ramGb: 7.5 });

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
 * @returns {{ name: string, options: object, notes: string[] }}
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

  // Never exceed detected context window.
  options.num_ctx = clampNumCtx(options.num_ctx, ctxDetected);
  if (ctxDetected && options.num_ctx === ctxDetected) {
    notes.push(`num_ctx clamped to detected context window (${ctxDetected}).`);
  }

  // Do not set seed by default (caller may pass it explicitly).
  return { name, options, notes, detected: { parameterSizeB: size, contextLength: ctxDetected ?? null } };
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
