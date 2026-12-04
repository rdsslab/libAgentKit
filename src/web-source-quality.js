/**
 * Web source quality helpers.
 *
 * Design (aligned with OpenCode/Claude Code permission models): the kit ships
 * NO trusted-domain lists. Trust is anchored in EVIDENCE, not reputation:
 *   - `verifyUnverifiedCitations()` fetches the cited pages and checks they are
 *     real and pertinent to the claims (the primary rescue mechanism).
 *   - `isOfficialDocUrl()` / `onlyOfficialDocCitations()` take the host/pattern
 *     policy FROM THE CALLER (host app config), with an empty default.
 * - techHowToQuery takes the product/technology list AND the docs-host table
 *   from config; without products no question qualifies as a tech how-to, and
 *   without docsHosts no site: filter is added.
 * - enrichWebResults takes a `skipHosts` table from config (empty default).
 * - enrichWebResults takes a fetchImpl (default globalThis.fetch) and never
 *   throws: failed enrichments return the original row.
 */

import { htmlToText } from './documents.js';
import { normalizeForCompare } from './policies.js';
import { isPublicHttpUrl } from './utils/network.js';

// OpenCode-style whole-value wildcard: '*' matches any run, '?' one char.
const globToRegExp = (pattern) => {
	const escaped = String(pattern || '').trim()
		.replace(/[.+^${}()|[\]\\]/g, '\\$&')
		.replace(/\*/g, '[\\s\\S]*')
		.replace(/\?/g, '.');
	return new RegExp('^' + escaped + '$', 'i');
};

/**
 * Checks one cited URL against a CALLER-SUPPLIED policy. No default list.
 *
 * @param {string} value Cited URL.
 * @param {{hosts?: string[], patterns?: string[]}} [options]
 *   hosts: exact host or base domain (`example.com` also matches subdomains).
 *   patterns: glob patterns matched against the full URL (`https://docs.example.com/*`).
 * @returns {boolean}
 */
export function isOfficialDocUrl(value, { hosts = [], patterns = [] } = {}) {
	let url;
	try {
		url = new URL(String(value || ''));
	} catch (_) {
		return false;
	}
	if (url.protocol !== 'https:' && url.protocol !== 'http:') return false;
	const host = url.hostname.toLowerCase().replace(/^www\./, '');
	if ((hosts || []).some((allowed) => {
		const base = String(allowed || '').toLowerCase().replace(/^www\./, '').replace(/\/+$/, '');
		return base && (host === base || host.endsWith('.' + base));
	})) return true;
	const raw = String(value || '');
	return (patterns || []).some((pattern) => {
		if (!pattern) return false;
		try { return globToRegExp(pattern).test(raw); } catch (_) { return false; }
	});
}

/**
 * True when EVERY rejected citation matches the caller-supplied policy.
 * An empty policy never rescues anything: with no hosts and no patterns this
 * returns false (the fetch verification path is the no-config mechanism).
 *
 * @param {object} sourceCheck `checkSources()` result.
 * @param {{hosts?: string[], patterns?: string[]}} [options]
 * @returns {boolean}
 */
export function onlyOfficialDocCitations(sourceCheck, options = {}) {
	const invalid = sourceCheck && Array.isArray(sourceCheck.invalid) ? sourceCheck.invalid : [];
	const hasPolicy = (options.hosts?.length || 0) + (options.patterns?.length || 0) > 0;
	if (!invalid.length || !hasPolicy) return false;
	return invalid.every((url) => isOfficialDocUrl(url, options));
}

/**
 * Trust-by-evidence: fetches the rejected citations and verifies they are real,
 * pertinent pages. This is the PRIMARY rescue mechanism — it needs no domain
 * list. A citation verifies when:
 *   - the fetch answers ok, with an HTML/text content type, non-empty text, and
 *   - when `grounding.unsupported` names claims, the page text mentions at
 *     least one of them (the page is pertinent, not a parking page).
 *
 * Never throws; unverifiable URLs land in `failed`.
 *
 * @param {object} options
 * @param {object} options.sourceCheck `checkSources()` result (invalid URLs).
 * @param {object} [options.grounding] `checkGrounding()` result (claim entities).
 * @param {Function} [options.fetchImpl] Injectable fetch (default globalThis.fetch).
 * @param {number} [options.timeoutMs=10000]
 * @param {number} [options.maxPages=3]
 * @param {boolean} [options.allowPrivateNetwork=false] Opt-in for hosts that
 *   legitimately fetch an internal docs server. Default blocks SSRF targets.
 * @returns {Promise<{ok: boolean, verified: string[], failed: Array<{url: string, reason: string}>}>}
 */
export async function verifyUnverifiedCitations({
	sourceCheck,
	grounding = {},
	fetchImpl,
	timeoutMs = 10000,
	maxPages = 3,
	allowPrivateNetwork = false,
} = {}) {
	const invalid = sourceCheck && Array.isArray(sourceCheck.invalid) ? sourceCheck.invalid : [];
	const verified = [];
	const failed = [];
	const fetchPage = typeof fetchImpl === 'function' ? fetchImpl : fetch;
	const claims = (Array.isArray(grounding.unsupported) ? grounding.unsupported : [])
		.map((entity) => normalizeForCompare(entity))
		.filter((entity) => entity.length >= 3);
	for (const url of invalid.slice(0, Math.max(1, maxPages))) {
		if (!allowPrivateNetwork && !isPublicHttpUrl(url)) {
			failed.push({ url, reason: 'url privada/no permitida (SSRF)' });
			continue;
		}
		try {
			const res = await fetchPage(url, {
				headers: { 'User-Agent': 'Mozilla/5.0 (compatible; agentKit/1.0)', 'Accept-Language': 'es' },
				signal: AbortSignal.timeout(timeoutMs),
			});
			const contentType = String(res.headers?.get?.('content-type') || '');
			if (!res.ok) {
				failed.push({ url, reason: 'HTTP ' + res.status });
				continue;
			}
			if (contentType && !/text\/html|text\/plain|application\/xhtml/i.test(contentType)) {
				failed.push({ url, reason: 'content-type ' + contentType.split(';')[0] });
				continue;
			}
			const pageText = normalizeForCompare(htmlToText(await res.text()).slice(0, 6000));
			if (!pageText || pageText.length < 40) {
				failed.push({ url, reason: 'pagina vacia' });
				continue;
			}
			if (claims.length && !claims.some((claim) => pageText.includes(claim))) {
				failed.push({ url, reason: 'la pagina no menciona las afirmaciones' });
				continue;
			}
			verified.push(url);
		} catch (error) {
			failed.push({ url, reason: String(error?.message || error).slice(0, 120) });
		}
	}
	return { ok: verified.length > 0 && verified.length === invalid.length, verified, failed };
}

function techSourcesRelevant(question, sources) {
  if (!techHowToQuery(question)) return true;
  const text = (Array.isArray(sources) ? sources : [])
    .map((s) => [s && s.title, s && s.snippet, s && s.text, s && s.url].join(' '))
    .join(' ')
    .toLowerCase();
  const tokens = String(question || '').toLowerCase()
    .normalize('NFD').replace(/[\u0300-\u036f]/g, '')
    .match(/[a-z0-9]{3,}/g) || [];
  const key = [...new Set(tokens.filter((t) => !TECH_STOPWORDS.has(t) && !/^\d+$/.test(t)))];
  if (!key.length) return true;
  const hits = key.filter((t) => text.includes(t)).length;
  return hits >= Math.min(2, key.length);
}

const ENRICH_LIMIT = 3;

export async function enrichWebResults(results, { fetchImpl = globalThis.fetch, timeoutMs = 12000, skipHosts = [], allowPrivateNetwork = false } = {}) {
	const list = Array.isArray(results) ? results : [];
	if (!list.length) return list;
	const picked = list.slice(0, ENRICH_LIMIT);
	const fetchPage = typeof fetchImpl === 'function' ? fetchImpl : fetch;
	// v0.8.1: hosts whose pages carry no useful text (media platforms) come from
	// the caller. Empty default: nothing is skipped by name.
	const skips = (Array.isArray(skipHosts) ? skipHosts : []).map((h) => String(h || '').toLowerCase().replace(/^www\./, '').replace(/\/+$/, '')).filter(Boolean);
	const isSkipped = (url) => {
		if (!skips.length) return false;
		let host = '';
		try { host = new URL(url).hostname.toLowerCase().replace(/^www\./, ''); } catch (_) { return false; }
		return skips.some((base) => host === base || host.endsWith('.' + base));
	};
	const enriched = await Promise.all(picked.map(async (r) => {
		const url = String((r && (r.url || r.link || r.href)) || '').trim();
		if (!/^https?:\/\//i.test(url) || isSkipped(url)) return r;
		if (!allowPrivateNetwork && !isPublicHttpUrl(url)) return r;
		try {
			const res = await fetchPage(url, {
				headers: { 'User-Agent': 'Mozilla/5.0 (compatible; agentKit/1.0)', 'Accept-Language': 'es' },
				signal: AbortSignal.timeout(timeoutMs),
			});
			if (!res.ok) return r;
			const text = htmlToText(await res.text());
			return text.length > 120 ? Object.assign({}, r, { text: text }) : r;
		} catch (_e) {
			return r;
		}
	}));
	return enriched.concat(list.slice(ENRICH_LIMIT));
}

// Dominios de documentacion oficial (politica del bot, v249/v255).
// (sin listas quemadas: la política de dominios la aporta el host por config)

// Palabras genericas que no identifican una libreria/servicio concreto.
const TECH_STOPWORDS = new Set([
  'necesito', 'necesitas', 'quiero', 'acceder', 'acceso', 'desde', 'para', 'como',
  'documentacion', 'oficial', 'site', 'que', 'los', 'las', 'del', 'una', 'con'
]);

// v0.8.1: only STRUCTURAL heuristics stay in code (need + action verbs). The
// product/technology list is caller-supplied (`products`, regex fragments
// allowed); without config no question qualifies as a tech how-to, and the
// docs-host table stays caller-supplied too (`docsHosts`).
const TECH_NEED_RE = /\b(?:necesito|necesitas|quiero|como|c[óo]mo|cu[áa]l(?:es)?|pasos?|manera|forma|gu[ií]a)\b/i;
const TECH_ACTION_RE = /\b(?:acceder|acceso|autenticar|autenticaci[oó]n|integrar|conectar|usar|utilizar|configurar|llamar|obtener|enviar|leer|escribir)\b/i;

const productsPattern = (products) => {
  const values = (Array.isArray(products) ? products : []).map((p) => String(p || '').trim()).filter(Boolean);
  if (!values.length) return null;
  try { return new RegExp('\\b(?:' + values.join('|') + ')\\b', 'i'); } catch (_) { return null; }
};

export function techHowToQuery(text, { docsHosts = [], products = [] } = {}) {
  const raw = String(text || '').trim();
  const productRe = productsPattern(products);
  if (raw.length > 220 || !TECH_NEED_RE.test(raw) || !TECH_ACTION_RE.test(raw) || !productRe || !productRe.test(raw)) return '';
  if (/\b(?:historial|memoria|recuerdos?|mensajes\s+anteriores)\b/i.test(raw)) return '';
  const cleaned = raw
    .replace(/^[¿¡\s]*(?:dime|di me|expl[ií]came|cu[éé]ntame)\s+(?:que\s+)?/i, '')
    .replace(/[?!]+$/, '')
    .replace(/\s+/g, ' ')
    .trim();
  // A bare conversational question gets noisy consumer results (the Quito
  // comparison returned a Chinese Excel page). Documentation intent makes the
  // search engine prefer official guides for integration questions.
  let documented = /\b(?:api|oauth|sdk|npm|pip|librer[ií]a|paquete|integrar|autenticar|conectar|acceder)\b/i.test(cleaned)
    ? cleaned + ' documentación oficial'
    : cleaned;
  // Optional, CALLER-SUPPLIED vendor->docs table ({ pattern, host }): when a
  // pattern matches, the query gets a site: filter. No default list: without
  // config the query ships without a site: restriction.
  for (const rule of (docsHosts || [])) {
    let hit = false;
    try { hit = new RegExp(String(rule?.pattern || ''), 'i').test(cleaned); } catch (_) { hit = false; }
    const host = String(rule?.host || '').trim();
    if (hit && host && !documented.includes('site:')) {
      documented += ' site:' + host;
      break;
    }
  }
  return documented.slice(0, 160) || '';
}

export { techSourcesRelevant };
