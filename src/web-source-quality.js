/**
 * Web source quality helpers (moved from the Telegram bot harness).
 *
 * - isOfficialDocUrl / onlyOfficialDocCitations: official-docs allowlist so a
 *   correct answer citing docs.example.com is not discarded by grounding.
 * - techSourcesRelevant: do the search results actually cover the named
 *   library/service the user asked about?
 * - enrichWebResults: fetch the top pages and attach the visible text so the
 *   model can answer from the article itself, not only the snippet.
 *
 * enrichWebResults takes a fetchImpl (default globalThis.fetch) and never
 * throws: failed enrichments return the original row.
 */

import { htmlToText } from './documents.js';

function isOfficialDocUrl(value) {
  try {
    const url = new URL(String(value || ''));
    if (url.protocol !== 'https:') return false;
    const host = url.hostname.toLowerCase().replace(/^www\./, '');
    return OFFICIAL_DOC_HOSTS.some((allowed) => host === allowed || host.endsWith('.' + allowed));
  } catch (_) {
    return false;
  }
}

function onlyOfficialDocCitations(sourceCheck) {
  const invalid = sourceCheck && Array.isArray(sourceCheck.invalid) ? sourceCheck.invalid : [];
  return invalid.length > 0 && invalid.every(isOfficialDocUrl);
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

export async function enrichWebResults(results, { fetchImpl = globalThis.fetch, timeoutMs = 12000 } = {}) {
	const list = Array.isArray(results) ? results : [];
	if (!list.length) return list;
	const picked = list.slice(0, ENRICH_LIMIT);
	const fetchPage = typeof fetchImpl === 'function' ? fetchImpl : fetch;
	const enriched = await Promise.all(picked.map(async (r) => {
		const url = String((r && (r.url || r.link || r.href)) || '').trim();
		if (!/^https?:\/\//i.test(url) || /youtube\.com|youtu\.be/i.test(url)) return r;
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
const OFFICIAL_DOC_HOSTS = [
  'docs.github.com', 'github.com', 'developer.mozilla.org', 'learn.microsoft.com',
  'docs.python.org', 'nodejs.org', 'npmjs.com', 'developer.android.com',
  'cloud.google.com', 'docs.aws.amazon.com', 'kubernetes.io', 'react.dev',
  'svelte.dev', 'kit.svelte.dev', 'ollama.com', 'docs.ollama.com'
];

// Palabras genericas que no identifican una libreria/servicio concreto.
const TECH_STOPWORDS = new Set([
  'necesito', 'necesitas', 'quiero', 'acceder', 'acceso', 'desde', 'para', 'como',
  'documentacion', 'oficial', 'site', 'que', 'los', 'las', 'del', 'una', 'con'
]);

const TECH_HOWTO_RES = [
  /\b(?:necesito|necesitas|quiero|como|c[óo]mo|cu[áa]l(?:es)?|pasos?|manera|forma|gu[ií]a)\b/i,
  /\b(?:acceder|acceso|autenticar|autenticaci[oó]n|integrar|conectar|usar|utilizar|configurar|llamar|obtener|enviar|leer|escribir)\b/i,
  /\b(?:google|gmail|calendar|calendario|drive|oauth|openid|microsoft|github|gitlab|facebook|instagram|twitter|node(?:\.?js|\s+js)?|javascript|typescript|python|php|java|spring|django|laravel|react|angular|vue|api|sdk|rest|graphql|npm|pip|composer|librer[ií]a|paquete|servicio|token|credenciales|correo)\b/i
];

export function techHowToQuery(text) {
  const raw = String(text || '').trim();
  if (raw.length > 220 || !TECH_HOWTO_RES.every((re) => re.test(raw))) return '';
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
  // Search engines answered "Google from node" with random Google News RSS
  // articles. A known vendor gets its documentation host as a site: filter.
  const docsHost = /\b(?:google|gmail|calendar|drive)\b/i.test(cleaned) ? 'developers.google.com'
    : /\bmicrosoft\b/i.test(cleaned) ? 'learn.microsoft.com'
    : /\bgithub\b/i.test(cleaned) ? 'docs.github.com'
    : /\bnode(?:\.?js|\s+js)?\b/i.test(cleaned) ? 'nodejs.org'
    : /\bpython\b/i.test(cleaned) ? 'docs.python.org'
    : '';
  if (docsHost && !documented.includes('site:')) documented += ' site:' + docsHost;
  return documented.slice(0, 160) || '';
}

export {
	isOfficialDocUrl,
	onlyOfficialDocCitations,
	techSourcesRelevant,
};
