/**
 * Compaction (v2 §11.2; paso 2, §13). Deterministic by default (no second
 * model call); an injected summarizer may replace the flat summary. The
 * summary is always derived context — never presented as truth; dropped
 * messages live only in the bounded summary (context loss is accepted and
 * explicit, v4).
 *
 * Compaction REALLY releases: the returned history replaces the caller's
 * array and dropped entries are gone from active state (GC decides physical
 * reclamation; documented limitation).
 */

import { capTail } from "./budget.js";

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
 * Structured derived summary (v4 R-14): OBJETIVO / CLAVES / CRONOLOGÍA.
 * Deterministic extraction only — it does not invent facts. Claves are
 * surfaced by regex (ids, numbers, rutas, URLs, restricciones) because small
 * models handle an explicit key list measurably better than a flat log.
 * Oversize is cut from the TOP (capTail): the most recent dropped message is
 * always the last thing kept, with the "no continúes esta lista" marker.
 */
const RE_URL = /https?:\/\/[^\s)"']+/g;
const RE_PATH = /\b(?:[\w.-]+\/){1,}[\w.-]+\b/g;
const RE_NUMBER = /\b\d+(?:[.,]\d+)?\b/g;
const RE_ID = /\b(?:id|ids?|uuid|token|código|code)[\s:]*[A-Za-z0-9-_]{3,}\b/gi;
const RE_CONSTRAINT = /\b(?:nunca|jamás|siempre|prohibido|no\s+\w+|debe[s]?|solo|únicamente|obligatorio)\b[^\n.]{0,120}/gi;

export function extractClaves(texts, { maxKeys = 12, maxKeyChars = 120 } = {}) {
  const seen = new Set();
  const keys = [];
  const push = (value) => {
    const clean = String(value).replace(/\s+/g, " ").trim();
    if (!clean || clean.length < 3) return;
    const dedupe = clean.toLowerCase();
    if (seen.has(dedupe)) return;
    seen.add(dedupe);
    keys.push(clean.slice(0, maxKeyChars));
  };
  for (const text of texts) {
    const source = typeof text === "string" ? text : "";
    for (const re of [RE_URL, RE_ID, RE_PATH, RE_NUMBER, RE_CONSTRAINT]) {
      re.lastIndex = 0;
      let match;
      while ((match = re.exec(source)) !== null) {
        push(match[0]);
        if (keys.length >= maxKeys) return keys;
      }
    }
  }
  return keys;
}

/**
 * Conserva OBJETIVO y CLAVES del resumen anterior; descarta su CRONOLOGÍA.
 * Evita que el objetivo original desaparezca cuando capTail recorta el
 * resumen viejo por el principio en compactaciones sucesivas.
 */
export function carryForward(previousText, maxChars) {
  if (!previousText) return "";
  const out = [];
  const objetivo = previousText.match(/^OBJETIVO:.*$/m);
  const claves = previousText.match(/^CLAVES:\n(?:- .*\n?)*/m);
  if (objetivo) out.push(objetivo[0]);
  if (claves) out.push(claves[0].trimEnd());
  return capTail(out.join("\n\n"), maxChars).text;
}

export function deterministicSummary(droppedMessages, { maxChars = SUMMARY_MAX_CHARS } = {}) {
  if (droppedMessages.length === 0) return null;

  // OBJETIVO: the first user request that started the conversation.
  const firstUser = droppedMessages.find((m) => m.role === "user");
  const objetivo = firstUser
    ? (firstUser.text ?? "").replace(/\s+/g, " ").trim().slice(0, 200)
    : null;

  // CLAVES: deterministic regex extraction over every dropped message.
  const claves = extractClaves(droppedMessages.map((m) => m.text ?? ""));

  // CRONOLOGÍA: flat log oldest→newest, speaker role included.
  const cronologia = [];
  for (const message of droppedMessages) {
    const snippet = (message.text ?? "").replace(/\s+/g, " ").trim().slice(0, 160);
    cronologia.push(`[${message.role}] ${snippet || "(sin texto)"}`);
  }

  const sections = [];
  if (objetivo) sections.push(`OBJETIVO: ${objetivo}`);
  if (claves.length > 0) sections.push(`CLAVES:\n${claves.map((k) => `- ${k}`).join("\n")}`);
  sections.push("CRONOLOGÍA (antiguo→reciente; NO continúes esta lista):\n" + cronologia.join("\n"));

  const marker = "…(mensajes antiguos del resumen omitidos — no continúes esta lista)\n";
  return capTail(sections.join("\n\n"), maxChars, marker).text || null;
}

/**
 * Compact a history array.
 *
 * Messages with q > 0 are "bad/ignored": kept for audit but excluded from
 * context budgeting and from summary generation (never summarized, never
 * dropped by compaction).
 *
 * @param {object} options
 * @param {Array} options.history retained history entries ({role, text, ...})
 * @param {object|null} options.summary previous derived summary
 * @param {number|null} options.maxMessages keep at most this many messages
 * @param {number|null} options.maxTokens keep at most this many estimated tokens
 * @param {(messages: Array) => string|null|Promise<string|null>} [options.summarizer]
 * @returns {Promise<{history: Array, summary: object|null, stats: object, dropped: Array}>}
 */
export async function compactHistory({ history, summary = null, maxMessages = null, maxTokens = null, summarizer = null, summaryMaxChars = SUMMARY_MAX_CHARS }) {
  if (!Array.isArray(history)) throw new TypeError("history must be an array");
  const isBad = (m) => (m?.q ?? 0) > 0;
  const good = history.filter((m) => !isBad(m));
  const countLimit = maxMessages ?? good.length + 1;
  const tokenLimit = maxTokens ?? Number.MAX_SAFE_INTEGER;

  let cut = Math.max(0, good.length - Math.max(1, Math.min(countLimit, good.length)));
  // Grow the cut until the estimated tokens of the retained good tail fit.
  while (cut < good.length && estimateMessagesTokens(good.slice(cut)) > tokenLimit) {
    cut += 1;
  }
  // Never drop everything: always keep at least the last good message.
  if (cut >= good.length && good.length > 0) cut = good.length - 1;

  const droppedGood = new Set(good.slice(0, cut));
  const dropped = history.filter((m) => droppedGood.has(m));
  const retained = history.filter((m) => !droppedGood.has(m));
  const cappedCurrent = capTail(summary?.text ?? null, summaryMaxChars);
  const currentSummary = cappedCurrent.text || null;
  if (dropped.length === 0) {
    const unchanged = (currentSummary ?? null) === (summary?.text ?? null);
    const nextSummary = summary && !unchanged && currentSummary
      ? { ...summary, text: currentSummary, truncated: true }
      : summary;
    return {
      history,
      summary: nextSummary,
      dropped: [],
      stats: {
        before: history.length,
        after: history.length,
        dropped: 0,
        summaryReplaced: !unchanged && Boolean(nextSummary),
        summaryChars: nextSummary?.text?.length ?? 0,
        summaryTruncated: Boolean(cappedCurrent.truncated),
      },
    };
  }

  let summaryText;
  let summaryTruncated = false;
  if (summarizer) {
    const produced = await summarizer([...dropped, ...(currentSummary ? [{ role: "summary", text: currentSummary }] : [])]);
    const capped = capTail(produced ? String(produced) : "", summaryMaxChars);
    summaryText = capped.text || null;
    summaryTruncated = capped.truncated;
  } else {
    const carryBudget = Math.floor(summaryMaxChars * 0.4);
    const carry = carryForward(currentSummary, carryBudget);
    const flat = deterministicSummary(dropped, { maxChars: Math.max(0, summaryMaxChars - carry.length - 2) });
    const combined = [carry, flat].filter(Boolean).join("\n\n") || null;
    const capped = capTail(combined ?? "", summaryMaxChars);
    summaryText = capped.text || null;
    summaryTruncated = capped.truncated;
  }

  const newSummary = summaryText
    ? {
      text: summaryText,
      derived: true,
      from: (summary?.from ?? 0) + dropped.length,
      createdAt: new Date().toISOString(),
      ...(summaryTruncated ? { truncated: true } : {}),
    }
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
      summaryChars: newSummary?.text?.length ?? 0,
      summaryTruncated,
    },
  };
}
