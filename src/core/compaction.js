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
 *
 * Issues #3/#4: consecutive compactions merge into ONE OBJETIVO and ONE CLAVES
 * block (no carry+flat accretion); the carried OBJETIVO wins (B19) and is
 * sanitized so host scaffolding never becomes a standing order; carried CLAVES
 * expire after CLAVES_CARRY_TTL compactions.
 */

import { capTail } from "./budget.js";

export const SUMMARY_MAX_CHARS = 4000;
export const SUMMARY_MAX_KEYS = 12;
/**
 * Compactaciones que sobreviven las CLAVES arrastradas (1c): una clave vive en
 * su resumen de nacimiento y como mucho CLAVES_CARRY_TTL arrastres más. Acota
 * la vida de una URL inventada que llegó a CLAVES; el OBJETIVO no expira (B19).
 */
export const CLAVES_CARRY_TTL = 2;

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
 *
 * Issues #3/#4: the summary is derived context, never a standing order —
 * model-directed imperative sentences do not survive into OBJETIVO (2b), and
 * a URL harvested only from assistant text is tagged "(no verificada)" (1b):
 * history keeps no tool results, so the kit cannot tell a real tool URL from
 * an invented one, and CLAVES must not present both as vetted facts.
 */
const RE_URL = /https?:\/\/[^\s)"']+/g;
const RE_PATH = /\b(?:[\w.-]+\/){1,}[\w.-]+\b/g;
const RE_NUMBER = /\b\d+(?:[.,]\d+)?\b/g;
const RE_ID = /\b(?:id|ids?|uuid|token|código|code)[\s:]*[A-Za-z0-9-_]{3,}\b/gi;
const RE_CONSTRAINT = /\b(?:nunca|jamás|siempre|prohibido|no\s+\w+|debe[s]?|solo|únicamente|obligatorio)\b[^\n.]{0,120}/gi;

/** Deliberately bounded ES/EN list: instruction verbs aimed at the model. */
const RE_MODEL_DIRECTIVE = /^(?:no\s+)?(?:llama|llamá|llame|usa|usá|use|utiliza|utilice|responde|responda|contesta|conteste|devuelve|devuelva|cita|incluye|incluya|menciona|mencione|continúa|continua|continúe|continue|inventa|devuelvas|inventes|continúes|continues|incluyas|respondas|contestes|uses|llames|cites|menciones|answer|respond|reply|use|call|cite|include|return)\b/i;

/**
 * 2b: OBJETIVO describes what the user asked for, never what the host ordered
 * the model to do. Sentences starting with a model-directed imperative
 * ("Llama AHORA a web_search…", "Responde PRIMERO…", "No devuelvas…") are
 * dropped; user requests ("Busca en internet la versión…") survive.
 */
export function sanitizeObjetivo(text) {
  const source = typeof text === "string" ? text : "";
  const sentences = source.split(/(?<=[.!?;])\s+|\n+/).map((s) => s.trim()).filter(Boolean);
  if (sentences.length === 0) return "";
  const kept = sentences.filter((s) => !RE_MODEL_DIRECTIVE.test(s));
  // Si todo era andamiaje, se conserva el original: mejor un OBJETIVO feo que ninguno.
  return (kept.length > 0 ? kept : sentences).join(" ");
}

const isUrlKey = (key) => /^(?:https?:\/\/|www\.)/i.test(key);
const UNVERIFIED_TAG = " (no verificada)";

/** Dedupe key: case-insensitive; protocol/www variants collapse into one. */
function normalizeKey(key) {
  return key.toLowerCase().replace(/^https?:\/\//, "").replace(/^www\./, "");
}

/**
 * Extrae CLAVES de los mensajes dropeados. Cada entrada viaja con su rol (1b):
 * una URL citada solo por el asistente se marca "(no verificada)" —el kit no
 * puede verificarla—; si algún mensaje de usuario también la menciona (p. ej.
 * el host repite sus resultados verificados en el turno de reintento), queda
 * sin marca. Ids, rutas, números y restricciones no se marcan.
 */
export function extractClaves(messages, { maxKeys = 12, maxKeyChars = 120 } = {}) {
  const seen = new Set();
  const keys = [];
  const push = (value, { unverified = false } = {}) => {
    const clean = String(value).replace(/\s+/g, " ").trim();
    if (!clean || clean.length < 3) return;
    const norm = normalizeKey(clean);
    if (seen.has(norm)) return;
    seen.add(norm);
    if (unverified) {
      keys.push(clean.slice(0, Math.max(3, maxKeyChars - UNVERIFIED_TAG.length)) + UNVERIFIED_TAG);
    } else {
      keys.push(clean.slice(0, maxKeyChars));
    }
  };
  const entries = messages.map((m) => (typeof m === "string" ? { role: null, text: m } : m));
  const userUrls = new Set();
  for (const { role, text } of entries) {
    if (role !== "user") continue;
    const source = typeof text === "string" ? text : "";
    RE_URL.lastIndex = 0;
    let match;
    while ((match = RE_URL.exec(source)) !== null) userUrls.add(normalizeKey(match[0]));
  }
  for (const { text } of entries) {
    const source = typeof text === "string" ? text : "";
    for (const re of [RE_URL, RE_ID, RE_PATH, RE_NUMBER, RE_CONSTRAINT]) {
      re.lastIndex = 0;
      let match;
      while ((match = re.exec(source)) !== null) {
        const clean = String(match[0]).replace(/\s+/g, " ").trim();
        push(clean, { unverified: isUrlKey(clean) && !userUrls.has(normalizeKey(clean)) });
        if (keys.length >= maxKeys) return keys;
      }
    }
  }
  return keys;
}

/** Parsea las secciones arrastrables de un resumen previo (ignora CRONOLOGÍA). */
export function splitSummarySections(previousText) {
  const text = typeof previousText === "string" ? previousText : "";
  if (!text) return { objetivo: null, claves: [] };
  const objetivoMatch = text.match(/^OBJETIVO:\s*(.*)$/m);
  // 2b también al arrastrar: un resumen viejo envenenado con órdenes del host
  // se cura en la siguiente compactación.
  const objetivo = objetivoMatch ? (sanitizeObjetivo(objetivoMatch[1]) || objetivoMatch[1].trim()) : null;
  const clavesMatch = text.match(/^CLAVES:\n((?:- .*\n?)*)/m);
  const claves = clavesMatch
    ? clavesMatch[1].split("\n").map((line) => line.replace(/^-\s*/, "").trim()).filter(Boolean)
    : [];
  return { objetivo: objetivo || null, claves };
}

/**
 * Conserva OBJETIVO y CLAVES del resumen anterior; descarta su CRONOLOGÍA.
 * Evita que el objetivo original desaparezca cuando capTail recorta el
 * resumen viejo por el principio en compactaciones sucesivas.
 */
export function carryForward(previousText, maxChars) {
  const { objetivo, claves } = splitSummarySections(previousText);
  const out = [];
  if (objetivo) out.push(`OBJETIVO: ${objetivo}`);
  if (claves.length > 0) out.push(`CLAVES:\n${claves.map((k) => `- ${k}`).join("\n")}`);
  return capTail(out.join("\n\n"), maxChars).text;
}

/** OBJETIVO: the first user request of the batch, sanitized (2b) before slicing. */
function buildObjetivo(droppedMessages) {
  const firstUser = droppedMessages.find((m) => m.role === "user");
  if (!firstUser) return null;
  const sanitized = sanitizeObjetivo(firstUser.text ?? "");
  return sanitized.replace(/\s+/g, " ").trim().slice(0, 200) || null;
}

/** CRONOLOGÍA: flat log oldest→newest, speaker role included. */
function buildCronologia(droppedMessages) {
  const cronologia = [];
  for (const message of droppedMessages) {
    const snippet = (message.text ?? "").replace(/\s+/g, " ").trim().slice(0, 160);
    cronologia.push(`[${message.role}] ${snippet || "(sin texto)"}`);
  }
  return cronologia;
}

function renderSections({ objetivo, claves, cronologia }, maxChars) {
  const sections = [];
  if (objetivo) sections.push(`OBJETIVO: ${objetivo}`);
  if (claves.length > 0) sections.push(`CLAVES:\n${claves.map((k) => `- ${k}`).join("\n")}`);
  sections.push("CRONOLOGÍA (antiguo→reciente; NO continúes esta lista):\n" + cronologia.join("\n"));
  const marker = "…(mensajes antiguos del resumen omitidos — no continúes esta lista)\n";
  const capped = capTail(sections.join("\n\n"), maxChars, marker);
  return { text: capped.text || null, truncated: capped.truncated };
}

export function deterministicSummary(droppedMessages, { maxChars = SUMMARY_MAX_CHARS } = {}) {
  if (droppedMessages.length === 0) return null;
  return renderSections({
    objetivo: buildObjetivo(droppedMessages),
    claves: extractClaves(droppedMessages),
    cronologia: buildCronologia(droppedMessages),
  }, maxChars).text;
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
  // carried: cuántas compactaciones ha sobrevivido este resumen. Las CLAVES
  // arrastradas expiran tras CLAVES_CARRY_TTL (1c); el OBJETIVO no expira (B19).
  const previousCarried = Number.isInteger(summary?.carried) ? summary.carried : 0;
  if (summarizer) {
    const produced = await summarizer([...dropped, ...(currentSummary ? [{ role: "summary", text: currentSummary }] : [])]);
    const capped = capTail(produced ? String(produced) : "", summaryMaxChars);
    summaryText = capped.text || null;
    summaryTruncated = capped.truncated;
  } else {
    // 2a: un solo bloque OBJETIVO y un solo bloque CLAVES (nada de acreción
    // carry+flat). El OBJETIVO arrastrado gana (B19: el original no se pierde);
    // en CLAVES van primero las del lote recién dropeado (sesgo a recencia, la
    // misma filosofía de capTail) y las arrastradas rellenan los huecos libres.
    const previous = splitSummarySections(currentSummary);
    const carriedClaves = previousCarried < CLAVES_CARRY_TTL ? previous.claves : [];
    const claves = [];
    const seenClaves = new Set();
    for (const key of [...extractClaves(dropped), ...carriedClaves]) {
      const norm = normalizeKey(key);
      if (seenClaves.has(norm)) continue;
      seenClaves.add(norm);
      claves.push(key);
      if (claves.length >= SUMMARY_MAX_KEYS) break;
    }
    const rendered = renderSections({
      objetivo: previous.objetivo ?? buildObjetivo(dropped),
      claves,
      cronologia: buildCronologia(dropped),
    }, summaryMaxChars);
    summaryText = rendered.text;
    summaryTruncated = rendered.truncated;
  }

  const newSummary = summaryText
    ? {
      text: summaryText,
      derived: true,
      from: (summary?.from ?? 0) + dropped.length,
      createdAt: new Date().toISOString(),
      ...(summaryTruncated ? { truncated: true } : {}),
      carried: previousCarried + 1,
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
