/**
 * Default limits and their resolution (paso 2, §15). Numbers are consequences
 * of the contracts, not tuning knobs to chase quality: the host can tighten
 * them, the core never exceeds them.
 */

export const DEFAULT_LIMITS = Object.freeze({
  maxToolRounds: 4,
  maxToolCallsPerTurn: 8,
  timeoutMs: 60_000,
  providerTimeoutMs: 240_000,
  providerRetries: 2,
  maxArgBytes: 32 * 1024,
  maxToolResultBytes: 64 * 1024,
  maxHistoryMessages: 200,
  maxAttachmentBytes: 20 * 1024 * 1024,
  maxThreadDepth: 16,
  artifacts: Object.freeze({
    inlineMaxBytes: 256 * 1024,
    chunkBytes: 512 * 1024,
    maxBytes: 512 * 1024 * 1024,
  }),
  // Auto-compaction triggers (null = disabled; compaction can always be manual)
  compactAtMessages: null,
  compactAtTokens: null,
  // Session-level operational quotas (null = disabled). Count turns, tool calls
  // and wall-clock time across the whole session, not per turn.
  maxTurnsPerSession: null,
  maxToolCallsPerSession: null,
  maxWallClockMsPerSession: null,
});

const POSITIVE_INT_KEYS = [
  "maxToolRounds",
  "maxToolCallsPerTurn",
  "timeoutMs",
  "providerTimeoutMs",
  "providerRetries",
  "maxArgBytes",
  "maxToolResultBytes",
  "maxHistoryMessages",
  "maxAttachmentBytes",
  "maxThreadDepth",
  "compactAtMessages",
  "compactAtTokens",
  "maxTurnsPerSession",
  "maxToolCallsPerSession",
  "maxWallClockMsPerSession",
];

function assertPositiveIntOrNull(key, value) {
  if (value === null || value === undefined) return null;
  // providerRetries legitimately accepts 0 (disable retries, D-09).
  const minimum = key === "providerRetries" ? 0 : 1;
  if (!Number.isInteger(value) || value < minimum) {
    throw new TypeError(`limits.${key} must be a non-negative integer or null`);
  }
  return value;
}

/** Deep-merge host overrides over the defaults, validating every field. */
export function resolveLimits(overrides = {}) {
  if (!overrides || typeof overrides !== "object") {
    throw new TypeError("limits must be an object");
  }
  const resolved = { ...DEFAULT_LIMITS };
  for (const key of POSITIVE_INT_KEYS) {
    if (key in overrides) resolved[key] = assertPositiveIntOrNull(key, overrides[key]);
  }
  const artifactOverrides = overrides.artifacts ?? {};
  const artifacts = { ...DEFAULT_LIMITS.artifacts };
  for (const key of Object.keys(artifacts)) {
    if (key in artifactOverrides) {
      artifacts[key] = assertPositiveIntOrNull(`artifacts.${key}`, artifactOverrides[key]);
    }
  }
  resolved.artifacts = artifacts;
  return Object.freeze(resolved);
}
