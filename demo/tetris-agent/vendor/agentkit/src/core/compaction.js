/**
 * Compaction (v2 §11.2; paso 2, §13). Deterministic by default (no second
 * model call); an injected summarizer may replace the flat summary. The
 * summary is always derived context — never presented as truth — and dropped
 * messages remain recoverable through the bounded thread index.
 *
 * Compaction REALLY releases: the returned history replaces the caller's
 * array and dropped entries are gone from active state (GC decides physical
 * reclamation; documented limitation).
 */

export const SUMMARY_MAX_CHARS = 4000;

/** Deterministic token estimate (chars/4). Documented as an estimate only. */
export function estimateTokens(text) {
  if (typeof text !== "string") return 0;
  return Math.ceil(text.length / 4);
}

export function estimateMessagesTokens(messages) {
  return messages.reduce((total, message) => total + estimateTokens(message?.text ?? message?.content ?? ""), 0);
}

/**
 * Flat derived summary of dropped messages, oldest first, each truncated.
 * Distinguishes speaker role; it does not invent facts.
 */
export function deterministicSummary(droppedMessages, { maxChars = SUMMARY_MAX_CHARS } = {}) {
  if (droppedMessages.length === 0) return null;
  const lines = [];
  let used = 0;
  for (const message of droppedMessages) {
    const snippet = (message.text ?? "").replace(/\s+/g, " ").trim().slice(0, 160);
    const line = `[${message.role}] ${snippet || "(sin texto)"}`;
    if (used + line.length + 1 > maxChars) {
      lines.push(`…(${droppedMessages.length - lines.length} mensajes omitidos del resumen)`);
      break;
    }
    lines.push(line);
    used += line.length + 1;
  }
  return lines.join("\n");
}

/**
 * Compact a history array.
 *
 * @param {object} options
 * @param {Array} options.history retained history entries ({role, text, ...})
 * @param {object|null} options.summary previous derived summary
 * @param {number|null} options.maxMessages keep at most this many messages
 * @param {number|null} options.maxTokens keep at most this many estimated tokens
 * @param {(messages: Array) => string|null|Promise<string|null>} [options.summarizer]
 * @returns {Promise<{history: Array, summary: object|null, stats: object, dropped: Array}>}
 */
export async function compactHistory({ history, summary = null, maxMessages = null, maxTokens = null, summarizer = null }) {
  if (!Array.isArray(history)) throw new TypeError("history must be an array");
  const countLimit = maxMessages ?? history.length + 1;
  const tokenLimit = maxTokens ?? Number.MAX_SAFE_INTEGER;

  let cut = Math.max(0, history.length - Math.max(1, Math.min(countLimit, history.length)));
  // Grow the cut until the estimated tokens of the retained tail fit.
  while (cut < history.length && estimateMessagesTokens(history.slice(cut)) > tokenLimit) {
    cut += 1;
  }
  // Never drop everything: always keep at least the last message.
  if (cut >= history.length && history.length > 0) cut = history.length - 1;

  const dropped = history.slice(0, cut);
  const retained = history.slice(cut);
  if (dropped.length === 0) {
    return {
      history,
      summary,
      dropped: [],
      stats: { before: history.length, after: history.length, dropped: 0, summaryReplaced: false },
    };
  }

  let summaryText;
  if (summarizer) {
    const produced = await summarizer([...dropped, ...(summary ? [{ role: "summary", text: summary.text }] : [])]);
    summaryText = produced ? String(produced).slice(0, SUMMARY_MAX_CHARS) : null;
  } else {
    const flat = deterministicSummary(dropped);
    summaryText = [summary?.text, flat].filter(Boolean).join("\n") || null;
  }

  const newSummary = summaryText
    ? { text: summaryText, derived: true, from: (summary?.from ?? 0) + dropped.length, createdAt: new Date().toISOString() }
    : null;

  return {
    history: retained,
    summary: newSummary,
    dropped,
    stats: {
      before: history.length,
      after: retained.length,
      dropped: dropped.length,
      tokensBefore: estimateMessagesTokens(history),
      tokensAfter: estimateMessagesTokens(retained),
      summaryReplaced: true,
    },
  };
}
