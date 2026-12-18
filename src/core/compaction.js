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
 *
 * Devuelve claves estructuradas `[{ k, from }]` (1a): `from` lista los tokens
 * de los mensajes que citan la clave (null si no hay trazas), para que la
 * redacción quirúrgica pueda quitar solo las claves del mensaje marcado.
 */
export function extractClaves(messages, { maxKeys = 12, maxKeyChars = 120 } = {}) {
  const byNorm = new Map();
  const keys = [];
  const push = (value, { unverified = false, ref = null } = {}) => {
    const clean = String(value).replace(/\s+/g, " ").trim();
    if (!clean || clean.length < 3) return;
    const norm = normalizeKey(clean);
    const existing = byNorm.get(norm);
    if (existing) {
      if (ref && Array.isArray(existing.from) && !existing.from.includes(ref)) existing.from.push(ref);
      return;
    }
    byNorm.set(norm, true);
    const surface = unverified
      ? clean.slice(0, Math.max(3, maxKeyChars - UNVERIFIED_TAG.length)) + UNVERIFIED_TAG
      : clean.slice(0, maxKeyChars);
    keys.push({ k: surface, ...(ref ? { from: [ref] } : { from: null }) });
  };
  const entries = messages.map((m) => (typeof m === "string" ? { role: null, text: m, ref: null } : m));
  const userUrls = new Set();
  for (const { role, text } of entries) {
    if (role !== "user") continue;
    const source = typeof text === "string" ? text : "";
    RE_URL.lastIndex = 0;
    let match;
    while ((match = RE_URL.exec(source)) !== null) userUrls.add(normalizeKey(match[0]));
  }
  for (const { text, ref } of entries) {
    const source = typeof text === "string" ? text : "";
    for (const re of [RE_URL, RE_ID, RE_PATH, RE_NUMBER, RE_CONSTRAINT]) {
      re.lastIndex = 0;
      let match;
      while ((match = re.exec(source)) !== null) {
        const clean = String(match[0]).replace(/\s+/g, " ").trim();
        push(clean, { unverified: isUrlKey(clean) && !userUrls.has(normalizeKey(clean)), ref });
        if (keys.length >= maxKeys) return keys;
      }
    }
  }
  return keys;
}

/**
 * Parsea las secciones arrastrables de un resumen previo EN TEXTO (ignora
 * CRONOLOGÍA). Las claves de un resumen legacy no tienen procedencia
 * (`from: null`): no son redactables quirúrgicamente, pero sí arrastrables.
 */
export function splitSummarySections(previousText) {
  const text = typeof previousText === "string" ? previousText : "";
  if (!text) return { objetivo: null, claves: [], cronologia: [] };
  const objetivoMatch = text.match(/^OBJETIVO:\s*(.*)$/m);
  // 2b también al arrastrar: un resumen viejo envenenado con órdenes del host
  // se cura en la siguiente compactación.
  const objetivo = objetivoMatch ? (sanitizeObjetivo(objetivoMatch[1]) || objetivoMatch[1].trim()) : null;
  const clavesMatch = text.match(/^CLAVES:\n((?:- .*\n?)*)/m);
  const claves = clavesMatch
    ? clavesMatch[1].split("\n").map((line) => line.replace(/^-\s*/, "").trim()).filter(Boolean)
        .map((k) => ({ k, from: null }))
    : [];
  return { objetivo: objetivo || null, claves, cronologia: [] };
}

/**
 * Secciones del resumen previo, estructuradas si están disponibles (1a):
 * `summary.sections`/`summary.refs` sobreviven al export/import. Si no (legacy
 * o summarizer propio del host), se parsea el texto.
 */
function previousSummaryOf(summary) {
  if (summary && typeof summary.sections === "object" && summary.sections !== null && Array.isArray(summary.refs)) {
    return {
      objetivo: summary.sections.objetivo ?? null,
      objetivoFrom: summary.sections.objetivoFrom ?? null,
      claves: Array.isArray(summary.sections.claves) ? summary.sections.claves : [],
      cronologia: Array.isArray(summary.sections.cronologia) ? summary.sections.cronologia : [],
      refs: summary.refs,
    };
  }
  return { ...splitSummarySections(summary?.text ?? null), objetivoFrom: null, refs: [] };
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
  if (claves.length > 0) out.push(`CLAVES:\n${claves.map((k) => `- ${keyText(k)}`).join("\n")}`);
  return capTail(out.join("\n\n"), maxChars).text;
}

/** OBJETIVO: the first user request of the batch, sanitized (2b) before slicing.
 * Devuelve también el `ref` del mensaje que lo originó (1a): si el host marca
 * ese mensaje, el OBJETIVO es redactable quirúrgicamente. */
function buildObjetivo(droppedMessages) {
  const firstUser = droppedMessages.find((m) => m.role === "user");
  if (!firstUser) return null;
  const sanitized = sanitizeObjetivo(firstUser.text ?? "");
  const text = sanitized.replace(/\s+/g, " ").trim().slice(0, 200) || null;
  return text ? { text, from: firstUser.ref ?? null } : null;
}

/** CRONOLOGÍA: flat log oldest→newest, speaker role included, con `ref` (1a):
 * el token que enlaza la línea con el messageId para la redacción quirúrgica
 * (no viaja en el texto: el modelo nunca lo ve). */
function buildCronologia(droppedMessages) {
  const cronologia = [];
  for (const message of droppedMessages) {
    const snippet = (message.text ?? "").replace(/\s+/g, " ").trim().slice(0, 160);
    cronologia.push({ line: `[${message.role}] ${snippet || "(sin texto)"}`, ref: message.ref ?? null });
  }
  return cronologia;
}

const keyText = (k) => (typeof k === "string" ? k : k?.k ?? "");
const cronLine = (l) => (typeof l === "string" ? l : l?.line ?? "");

function renderSections({ objetivo, claves, cronologia }, maxChars) {
  const sections = [];
  if (objetivo) sections.push(`OBJETIVO: ${objetivo}`);
  if (claves.length > 0) sections.push(`CLAVES:\n${claves.map((k) => `- ${keyText(k)}`).join("\n")}`);
  if (cronologia.length > 0) {
    sections.push("CRONOLOGÍA (antiguo→reciente; NO continúes esta lista):\n" + cronologia.map(cronLine).join("\n"));
  }
  const marker = "…(mensajes antiguos del resumen omitidos — no continúes esta lista)\n";
  const capped = capTail(sections.join("\n\n"), maxChars, marker);
  return { text: capped.text || null, truncated: capped.truncated };
}

export function deterministicSummary(droppedMessages, { maxChars = SUMMARY_MAX_CHARS } = {}) {
  if (droppedMessages.length === 0) return null;
  const objetivoBuilt = buildObjetivo(droppedMessages);
  return renderSections({
    objetivo: objetivoBuilt?.text ?? null,
    claves: extractClaves(droppedMessages),
    cronologia: buildCronologia(droppedMessages),
  }, maxChars).text;
}

/** Deep-clone suficiente: las secciones del resumen son JSON puro. */
const cloneSections = (s) => JSON.parse(JSON.stringify(s));

/** Conserva solo las refs que alguna sección aún cita (1a): las CLAVES
 * arrastradas mantienen su traza aunque su CRONOLOGÍA se descartó. */
function pruneRefs(refs, sections) {
  const used = new Set();
  if (sections.objetivoFrom) used.add(sections.objetivoFrom);
  for (const k of sections.claves ?? []) if (Array.isArray(k?.from)) for (const t of k.from) used.add(t);
  for (const l of sections.cronologia ?? []) if (l?.ref) used.add(l.ref);
  return refs.filter((r) => used.has(r?.r));
}

/**
 * 1a: redacción quirúrgica. Quita del resumen estructurado la CRONOLOGÍA y
 * las CLAVES que trazan al mensaje marcado (por `refs`: token↔messageId); una
 * clave se elimina solo si TODOS sus orígenes están marcados. Re-renderiza el
 * texto con el mismo tope (`summary.maxChars`). Si el resumen no es
 * estructurado o el id no tiene traza, `redacted: false` y el llamador decide
 * (hoy: invalidar el resumen entero, vía `stale`).
 *
 * @returns {{summary: object, redacted: boolean, removed?: {cronologia: number, claves: number}}}
 */
export function redactSummaryMessage(summary, messageId) {
  if (!summary || typeof summary !== "object") return { summary, redacted: false };
  const sections = summary.sections;
  if (!sections || typeof sections !== "object" || !Array.isArray(summary.refs)) {
    return { summary, redacted: false };
  }
  const tokens = summary.refs.filter((r) => r && r.id === messageId).map((r) => r.r);
  if (tokens.length === 0) return { summary, redacted: false };
  const tokenSet = new Set(tokens);
  const next = cloneSections(sections);
  const cronBefore = Array.isArray(next.cronologia) ? next.cronologia.length : 0;
  next.cronologia = (next.cronologia ?? []).filter((l) => !tokenSet.has(l?.ref));
  const clavesBefore = Array.isArray(next.claves) ? next.claves.length : 0;
  next.claves = (next.claves ?? [])
    .map((k) => (Array.isArray(k?.from) ? { ...k, from: k.from.filter((t) => !tokenSet.has(t)) } : k))
    .filter((k) => !Array.isArray(k?.from) || k.from.length > 0);
  // Si el mensaje marcado originó el OBJETIVO, el objetivo también es su traza.
  let objetivoRemoved = false;
  if (next.objetivoFrom != null && tokenSet.has(next.objetivoFrom)) {
    next.objetivo = null;
    next.objetivoFrom = null;
    objetivoRemoved = true;
  }
  const rendered = renderSections(next, Number.isInteger(summary.maxChars) ? summary.maxChars : SUMMARY_MAX_CHARS);
  return {
    summary: {
      ...summary,
      text: rendered.text ?? "",
      truncated: rendered.truncated,
      sections: next,
      refs: summary.refs.filter((r) => !tokenSet.has(r?.r)),
    },
    redacted: true,
    removed: { cronologia: cronBefore - next.cronologia.length, claves: clavesBefore - next.claves.length, objetivo: objetivoRemoved },
  };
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
  // 1.23.1 (opt): sumas de sufijo precomputadas — el bucle re-estimaba TODA
  // la cola en cada iteración (O(n²) en caracteres); ahora cada paso resta
  // una entrada (O(n) total). estimateMessagesTokens suma estimateTokens
  // por mensaje, así que la suma de prefijos es exactamente equivalente.
  const suffixTokens = new Float64Array(good.length + 1);
  for (let i = good.length - 1; i >= 0; i -= 1) {
    suffixTokens[i] = suffixTokens[i + 1] + estimateTokens(good[i]?.text ?? good[i]?.content ?? "");
  }
  while (cut < good.length && suffixTokens[cut] > tokenLimit) {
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
  let summarySections = null;
  let summaryRefs = null;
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
    // 1a: cada mensaje dropeado recibe un token (`r<i>`) que enlaza su línea de
    // CRONOLOGÍA y sus CLAVES con su messageId (refs) para la redacción
    // quirúrgica posterior; los tokens arrastrados se conservan sin colisión.
    const previous = previousSummaryOf(summary);
    const refs = previous.refs.map((r) => ({ r: String(r?.r), id: r?.id ?? null }));
    const droppedWithRefs = dropped.map((m, i) => ({ ...m, ref: `r${refs.length + i}` }));
    for (const m of droppedWithRefs) refs.push({ r: m.ref, id: m.messageId ?? null });
    const freshObjetivo = buildObjetivo(droppedWithRefs);
    const fresh = {
      objetivo: freshObjetivo?.text ?? null,
      claves: extractClaves(droppedWithRefs),
      cronologia: buildCronologia(droppedWithRefs),
    };
    const carriedClaves = previousCarried < CLAVES_CARRY_TTL ? previous.claves : [];
    const claves = [];
    const seenClaves = new Set();
    for (const key of [...fresh.claves, ...carriedClaves]) {
      const norm = normalizeKey(keyText(key).replace(/ \(no verificada\)$/, ""));
      if (seenClaves.has(norm)) continue;
      seenClaves.add(norm);
      claves.push(key);
      if (claves.length >= SUMMARY_MAX_KEYS) break;
    }
    const sections = {
      objetivo: previous.objetivo ?? fresh.objetivo,
      objetivoFrom: previous.objetivoFrom ?? freshObjetivo?.from ?? null,
      claves,
      cronologia: fresh.cronologia,
    };
    const rendered = renderSections(sections, summaryMaxChars);
    summaryText = rendered.text;
    summaryTruncated = rendered.truncated;
    summarySections = sections;
    summaryRefs = pruneRefs(refs, sections);
  }

  const newSummary = summaryText
    ? {
      text: summaryText,
      derived: true,
      from: (summary?.from ?? 0) + dropped.length,
      createdAt: new Date().toISOString(),
      ...(summaryTruncated ? { truncated: true } : {}),
      carried: previousCarried + 1,
      ...(summarySections
        ? { sections: summarySections, refs: summaryRefs, maxChars: summaryMaxChars }
        : {}),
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
