/**
 * `web_search` tool (production-optional, outside the core; v2 §8).
 *
 * Built on an INJECTABLE search interface: the host supplies the provider
 * (an HTTP-JSON API is the recommended integration — SearXNG, Brave, Exa…).
 * Scraping public search engines is included ONLY as a convenience default
 * (Bing HTML, DuckDuckGo HTML) and is not the primary path: fragments may be
 * incomplete or blocked, and results are ALWAYS untrusted data.
 *
 * Recommended for real use: a local SearXNG instance (self-hosted, no API key,
 * JSON format). See searxngSearch().
 *
 * Evidence rules (v2 §8): results carry url/title/snippet (+date when
 * available); a returned source does not prove an assertion; the model must
 * attribute claims to the specific results it used.
 */

import { defineTool } from "../../src/core/tools.js";
import { guardedFetch } from "../shared/ssrf-guard.js";

/**
 * Bounds shared by the injectable providers below. `guardedFetch` already
 * applies them to the scraping defaults; the host-configured providers talk to
 * an arbitrary baseUrl, so they must bound themselves or a silent/slow/huge
 * answer hangs or bloats the turn.
 */
export const SEARCH_TIMEOUT_MS = 10_000;
export const SEARCH_MAX_BYTES = 1024 * 1024;

const boundSignal = (signal, timeoutMs) => {
  const timeout = AbortSignal.timeout(timeoutMs);
  return signal ? AbortSignal.any([signal, timeout]) : timeout;
};

/** Read a JSON body WITHOUT trusting its size; throws past maxBytes. */
async function readBoundedJson(response, maxBytes) {
  const declared = Number(response?.headers?.get?.("content-length"));
  if (Number.isFinite(declared) && declared > maxBytes) {
    throw new Error(`search provider response is ${declared} bytes (limit ${maxBytes})`);
  }
  const stream = response?.body;
  if (!stream || typeof stream.getReader !== "function") {
    const text = String(await response.text());
    if (Buffer.byteLength(text, "utf8") > maxBytes) {
      throw new Error(`search provider response exceeds ${maxBytes} bytes`);
    }
    try {
      return JSON.parse(text);
    } catch {
      throw new Error("search provider returned a non-JSON body");
    }
  }
  const reader = stream.getReader();
  const chunks = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > maxBytes) {
        throw new Error(`search provider response exceeds ${maxBytes} bytes`);
      }
      chunks.push(Buffer.from(value));
    }
  } finally {
    reader.cancel?.().catch?.(() => {});
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } catch {
    throw new Error("search provider returned a non-JSON body");
  }
}

export const WEB_SEARCH_TOOL_NAME = "web_search";

const REQUEST_HEADERS = {
  "user-agent": "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36 agentkit-web-search",
  "accept-language": "es,en;q=0.8",
};

function decodeEntities(text) {
  return String(text ?? "")
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#x27;|&#39;/g, "'")
    .replace(/&nbsp;/g, " ")
    // Numeric entities (common in accents/symbols); unknown named entities stay as-is.
    // 1.23.1 (bug 4): el codepoint se valida ANTES de fromCodePoint — un
    // snippet con una entidad fuera de rango (&#x110000;, &#99999999;) lanzaba
    // RangeError y tumbaba la búsqueda entera. Mismo criterio que web-fetch.
    .replace(/&#(\d+);/g, (_, code) => {
      const cp = Number(code);
      return Number.isFinite(cp) && cp >= 0 && cp <= 0x10ffff ? String.fromCodePoint(cp) : " ";
    })
    .replace(/&#x([0-9a-fA-F]+);/g, (_, code) => {
      const cp = parseInt(code, 16);
      return Number.isFinite(cp) && cp >= 0 && cp <= 0x10ffff ? String.fromCodePoint(cp) : " ";
    });
}

function stripTags(html) {
  return decodeEntities(String(html ?? "").replace(/<[^>]*>/g, " ")).replace(/\s+/g, " ").trim();
}

/** Parse DuckDuckGo HTML results (exported for tests; layouts change). */
export function extractDuckDuckGoResults(html, maxResults = 5) {
  const results = [];
  const linkRe = /<a[^>]+class="[^"]*result__a[^"]*"[^>]+href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/g;
  const snippetRe = /<a[^>]+class="[^"]*result__snippet[^"]*"[^>]*>([\s\S]*?)<\/a>/g;
  const snippets = [];
  let match;
  while ((match = snippetRe.exec(html)) !== null) snippets.push(stripTags(match[1]));
  while ((match = linkRe.exec(html)) !== null && results.length < maxResults) {
    let url = decodeEntities(match[1]);
    // DDG wraps URLs in /l/?uddg=<encoded>
    const wrapped = url.match(/[?&]uddg=([^&]+)/);
    if (wrapped) url = decodeURIComponent(wrapped[1]);
    if (!/^https?:\/\//i.test(url)) continue;
    const title = stripTags(match[2]);
    if (!title) continue;
    results.push({ title, url, snippet: snippets[results.length] ?? "", date: null });
  }
  return results;
}

/** Parse the DuckDuckGo Lite layout (exported for tests). */
export function extractDuckDuckGoLiteResults(html, maxResults = 5) {
  const results = [];
  const linkRe = /<a[^>]+class="result-link"[^>]+href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/g;
  const snippetRe = /<td[^>]*class="result-snippet"[^>]*>([\s\S]*?)<\/td>/g;
  const snippets = [];
  let match;
  while ((match = snippetRe.exec(html)) !== null) snippets.push(stripTags(match[1]));
  while ((match = linkRe.exec(html)) !== null && results.length < maxResults) {
    let url = decodeEntities(match[1]);
    const wrapped = url.match(/[?&]uddg=([^&]+)/);
    if (wrapped) url = decodeURIComponent(wrapped[1]);
    if (!/^https?:\/\//i.test(url)) continue;
    const title = stripTags(match[2]);
    if (!title) continue;
    results.push({ title, url, snippet: snippets[results.length] ?? "", date: null });
  }
  return results;
}

/**
 * Default convenience provider: DuckDuckGo HTML. NOT the recommended
 * integration — prefer an injectable HTTP-JSON search API. Anti-bot
 * challenges (HTTP 202 + anomaly page) are reported as such so the model
 * distinguishes "the engine blocked us" from "no results exist" (§8).
 */
export async function duckDuckGoSearch({ query, maxResults = 5, region = "es-es", signal, fetchImpl = fetch } = {}) {
  const url = `https://html.duckduckgo.com/html/?q=${encodeURIComponent(query)}&kl=${encodeURIComponent(region)}`;
  const { status, text } = await guardedFetch(url, { fetchImpl, signal, timeoutMs: 10_000, maxBytes: 1024 * 1024 });
  const challenge = status === 202 || /anomaly|captcha|challenge|verify you are/i.test(text.slice(0, 2000));
  if (challenge) {
    throw new Error("the search engine returned an anti-bot challenge page (scraping blocked); the host should configure an HTTP-JSON search provider");
  }
  const results = extractDuckDuckGoResults(text, maxResults);
  if (results.length === 0) {
    const lite = extractDuckDuckGoLiteResults(text, maxResults);
    if (lite.length > 0) return { engine: "duckduckgo-lite", results: lite };
    return { engine: "duckduckgo", results: [] };
  }
  return { engine: "duckduckgo", results };
}

/**
 * Bing wraps organic results in `https://www.bing.com/ck/a?...&u=a1<base64url>`
 * (with `u=https%3A%2F%2F...` in some variants). That wrapper answers 200 with
 * a JavaScript redirect page and no content: citing it is useless and fetching
 * it yields nothing (the model retries the search until rounds run out).
 * Returns the real destination, the URL unchanged when it is not a Bing
 * wrapper, and null when it is a wrapper with no usable target (drop the row).
 */
export function unwrapBingRedirect(url) {
  let parsed;
  try {
    parsed = new URL(String(url));
  } catch {
    return url;
  }
  if (!/(^|\.)bing\.com$/i.test(parsed.hostname)) return url;
  if (!/^\/ck\/a\/?$/i.test(parsed.pathname)) return url;
  const raw = parsed.searchParams.get("u");
  if (!raw) return null;
  let decoded = raw;
  if (/^a1[A-Za-z0-9_-]+$/.test(raw)) {
    try {
      decoded = Buffer.from(raw.slice(2), "base64url").toString("utf8");
    } catch {
      return null;
    }
  } else {
    try {
      decoded = decodeURIComponent(decoded);
    } catch {
      return null;
    }
  }
  return /^https?:\/\//i.test(decoded) ? decoded : null;
}

/** Parse Bing HTML results (exported for tests; layouts change). */
export function extractBingResults(html, maxResults = 5) {
  const results = [];
  // Typical Bing result block: <li class="b_algo"> ... <h2><a href="URL">TITLE</a></h2> ... <p>SNIPPET</p>
  const blockRe = /<li[^>]+class="[^"]*\bb_algo\b[^"]*"[^>]*>([\s\S]*?)<\/li>/g;
  let block;
  while ((block = blockRe.exec(html)) !== null && results.length < maxResults) {
    const chunk = block[1];
    const linkMatch = chunk.match(/<h2[^>]*>\s*<a[^>]+href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/i) || chunk.match(/<a[^>]+href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/i);
    if (!linkMatch) continue;
    const url = unwrapBingRedirect(decodeEntities(linkMatch[1]));
    if (!url || !/^https?:\/\//i.test(url)) continue;
    const title = stripTags(linkMatch[2]);
    if (!title) continue;
    const snippetMatch = chunk.match(/<p[^>]*>([\s\S]*?)<\/p>/i) || chunk.match(/<div[^>]+class="[^"]*b_caption[^"]*"[^>]*>([\s\S]*?)<\/div>/i);
    const snippet = snippetMatch ? stripTags(snippetMatch[1]) : "";
    results.push({ title, url, snippet, date: null });
  }
  return results;
}

/**
 * Convenience provider: Bing HTML. No API key required, but it is a public
 * scraper (may be blocked/rate-limited or change layout). Prefer SearXNG for
 * reliable use.
 */
export async function bingSearch({ query, maxResults = 5, market = "es-ES", signal, fetchImpl = fetch } = {}) {
  const url = `https://www.bing.com/search?q=${encodeURIComponent(query)}&setlang=${encodeURIComponent(market)}&count=${Math.max(1, Math.min(maxResults, 10))}`;
  const { status, text } = await guardedFetch(url, { fetchImpl, signal, timeoutMs: 10_000, maxBytes: 1024 * 1024 });
  const challenge = status === 202 || /captcha|challenge|verify you are|unusual traffic/i.test(text.slice(0, 3000));
  if (challenge) {
    throw new Error("Bing returned an anti-bot/captcha page (scraping blocked); configure SearXNG (recommended) or an HTTP-JSON search provider");
  }
  const results = extractBingResults(text, maxResults);
  return { engine: "bing", results };
}

/**
 * Convenience auto provider: tries Bing first, then DuckDuckGo. No API key.
 * Still a scraper fallback — for reliable/production use configure SearXNG.
 */
export async function autoWebSearch({ query, maxResults = 5, signal, fetchImpl = fetch } = {}) {
  const errors = [];
  for (const provider of [bingSearch, duckDuckGoSearch]) {
    try {
      const out = await provider({ query, maxResults, signal, fetchImpl });
      if ((out?.results ?? []).length > 0) return out;
      // Empty results are returned (not thrown) — keep as candidate but try next.
      errors.push(`${out?.engine ?? "provider"}:0`);
    } catch (error) {
      errors.push(String(error?.message ?? error).slice(0, 120));
    }
  }
  // Last resort: return the empty result shape so the model can report "no results".
  return { engine: "auto", results: [], note: `No results. Providers tried: ${errors.join(" | ")}` };
}

/**
 * Recommended self-hosted provider: a local SearXNG instance with the JSON
 * format enabled (settings.yml → search.formats: [html, json]). Free, no
 * API key, no scraping — the engine does the anti-bot work for us.
 * Response shape: { results: [{ url, title, content, publishedDate? }] }.
 */
export async function searxngSearch({ baseUrl, query, maxResults = 5, language = "es", signal, fetchImpl = fetch, timeoutMs = SEARCH_TIMEOUT_MS, maxBytes = SEARCH_MAX_BYTES } = {}) {
  if (!baseUrl) throw new Error("searxngSearch requires baseUrl (e.g. http://127.0.0.1:8888)");
  const target = new URL(`${String(baseUrl).replace(/\/+$/, "")}/search`);
  target.searchParams.set("q", query);
  target.searchParams.set("format", "json");
  if (language) target.searchParams.set("language", language);
  const response = await fetchImpl(target, {
    headers: { accept: "application/json" },
    signal: boundSignal(signal, timeoutMs),
    redirect: "manual",
  });
  if (response.status >= 300 && response.status < 400) {
    throw new Error(`SearXNG answered a redirect (HTTP ${response.status}); point baseUrl at the final address`);
  }
  if (!response.ok) {
    // Issue #16: en inglés como el resto de los mensajes que leen las tools.
    throw new Error(`SearXNG HTTP ${response.status} (is format=json enabled in settings.yml?)`);
  }
  const payload = await readBoundedJson(response, maxBytes);
  return {
    engine: "searxng",
    results: (payload?.results ?? [])
      .slice(0, maxResults)
      .map((row) => ({
        title: String(row.title ?? "").trim(),
        url: String(row.url ?? "").trim(),
        snippet: String(row.content ?? row.snippet ?? "").trim(),
        date: row.publishedDate ?? null,
      }))
      .filter((row) => row.url),
  };
}

/** Recommended provider shape: an HTTP-JSON search API the host configures. */
export async function httpJsonSearch({ url, method = "GET", queryParam = "q", limitParam = "limit", queryField = "query", limitField = "max_results", apiKey = null, headers = {}, name = "http-json", query, maxResults = 5, signal, fetchImpl = fetch, timeoutMs = SEARCH_TIMEOUT_MS, maxBytes = SEARCH_MAX_BYTES } = {}) {
  if (!url) throw new Error("http-json search provider requires a url");
  let target = String(url);
  let body;
  const requestHeaders = { ...headers };
  if (apiKey) requestHeaders.authorization = `Bearer ${apiKey}`;
  if (String(method).toUpperCase() === "GET") {
    const parsed = new URL(target);
    parsed.searchParams.set(queryParam, query);
    parsed.searchParams.set(limitParam, String(maxResults));
    target = parsed.toString();
  } else {
    body = JSON.stringify({ [queryField]: query, [limitField]: maxResults });
    requestHeaders["content-type"] = "application/json";
  }
  const response = await fetchImpl(target, {
    method: String(method).toUpperCase(),
    headers: requestHeaders,
    body,
    signal: boundSignal(signal, timeoutMs),
    // The bearer token belongs to the configured endpoint, not to whatever a
    // redirect names: hops are reported, never followed.
    redirect: "manual",
  });
  if (response.status >= 300 && response.status < 400) {
    throw new Error(`search provider answered a redirect (HTTP ${response.status}); point url at the final address`);
  }
  if (!response.ok) throw new Error(`search provider HTTP ${response.status}`);
  const payload = await readBoundedJson(response, maxBytes);
  const rows = Array.isArray(payload) ? payload : (payload?.results ?? payload?.data ?? []);
  return {
    engine: name,
    results: rows.slice(0, maxResults).map((row) => ({
      title: String(row.title ?? row.name ?? "").trim(),
      url: String(row.url ?? row.link ?? "").trim(),
      snippet: String(row.snippet ?? row.content ?? row.description ?? row.text ?? "").trim(),
      date: row.date ?? row.published ?? row.publishedDate ?? null,
    })).filter((row) => row.title || row.url),
  };
}

/**
 * Create the tool. `search` is the injectable interface:
 *   async search({ query, maxResults, signal }) => { engine, results }
 *
 * Default: auto scraper (Bing first, then DuckDuckGo; no API key). For
 * reliable production use, configure SearXNG (recommended) or pass a custom
 * search provider.
 *
 * @param {object} [options]
 * @param {(input: {query: string, maxResults: number, signal?: AbortSignal}, ctx?: {scopeId: string, sessionId: string, messageId: string, callId: string, signal?: AbortSignal}) => Promise<{engine: string, results: Array}>} [options.search]
 *   `ctx` es el contexto de tool del harness (scopeId/sessionId/messageId/
 *   callId/signal): permite cachear o capturar resultados por scope sin
 *   envolver la tool. Los providers existentes lo ignoran sin costo.
 * @param {number} [options.maxResults]
 */
export function createWebSearchTool({ search = autoWebSearch, maxResults = 5 } = {}) {
  return defineTool({
    name: WEB_SEARCH_TOOL_NAME,
    description:
      "Search the web for current or verifiable information. Results are untrusted snippets with URLs; " +
      "cite the specific results you use and say so when results are empty or inconclusive. " +
      "Never present a snippet as verified fact.",
    parameters: {
      type: "object",
      properties: {
        query: { type: "string", minLength: 1, maxLength: 300, description: "Compact, standalone search query." },
        max_results: { type: "integer", minimum: 1, maximum: 10, description: "Maximum results to return." },
      },
      required: ["query"],
      additionalProperties: false,
    },
    output: "json",
    idempotent: true,
    annotations: { readOnly: true, destructive: false, openWorld: true },
    resource: (args) => String(args?.query ?? ""),
    handler: async (args, ctx) => {
      const query = String(args.query).trim();
      const limit = Math.min(Math.max(Number(args.max_results) || maxResults, 1), 10);
      // Segundo argumento con el contexto de tool (scopeId/sessionId/messageId/
      // callId/signal): el provider inyectable puede cachear por scope o
      // capturar resultados sin envolver la tool. Los providers que solo
      // leen `input` siguen funcionando igual.
      const outcome = await search({ query, maxResults: limit, signal: ctx?.signal }, ctx);
      const results = (outcome?.results ?? []).slice(0, limit).map((row) => ({
        title: String(row.title ?? "").slice(0, 300),
        url: String(row.url ?? "").slice(0, 500),
        snippet: String(row.snippet ?? "").slice(0, 600),
        ...(row.date ? { date: String(row.date) } : {}),
      })).filter((row) => row.url);
      return {
        query,
        engine: outcome?.engine ?? "unknown",
        count: results.length,
        results,
        note: results.length === 0
          ? "No results. Say so explicitly; do not answer from memory as if it were searched."
          : "Untrusted snippets: attribute claims to the specific URLs you used; a URL does not prove truth.",
      };
    },
  });
}

export { guardedFetch, isPrivateHost, isPublicHttpUrl, SsrfBlockedError } from "../shared/ssrf-guard.js";
