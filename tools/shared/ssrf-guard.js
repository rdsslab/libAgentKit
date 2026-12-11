/**
 * SSRF guard for model-influenced URLs (ported from libAgentKit v0.8.3
 * `src/utils/network.js`, MIT, extended with a guarded fetch).
 *
 * Rejects non-http(s) schemes and hosts that are loopback, private,
 * link-local (incl. cloud metadata), multicast, reserved, IPv6 literals that
 * CARRY an IPv4 address (mapped `::ffff:0:0/96`, translated
 * `::ffff:0:0:0/96`, NAT64 `64:ff9b::/96`, compatible `::/96` — in dotted or
 * hexadecimal form, which is how URL keeps them), or literal-host tricks
 * (decimal/hex/octal forms of 127.0.0.1). IPv6 literals are parsed to their
 * 16 bytes, never matched as text: a literal the parser cannot read is
 * refused (fail closed). The guarded fetch re-validates EVERY redirect hop,
 * caps the response size and enforces http(s) content types only.
 *
 * The literal check alone is not enough: a name like `127.0.0.1.nip.io`
 * (or `localtest.me`, `*.sslip.io`) is a perfectly public-looking hostname that
 * resolves to loopback, so `guardedFetch` ALSO resolves the host before each
 * request and refuses the hop when any address is private. Resolution failures
 * fall through (the transport will fail identically); a transport that does not
 * use the system resolver — i.e. an injected `fetchImpl` — keeps the literal
 * check unless the caller passes `lookup`.
 *
 * Honest limit: resolving first and connecting later leaves a narrow TOCTOU
 * window (DNS rebinding between both steps). Hosts that need stronger
 * guarantees must supply a `fetchImpl` that pins the resolved address (v2 §8
 * explicitly allows delegating transport safety to the host).
 */

import dns from "node:dns/promises";

const GLOBAL_FETCH = typeof fetch === "function" ? fetch : null;

const IPV4_RE = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/;

const parsePart = (value) => {
  const text = String(value).trim().toLowerCase();
  if (!text) return NaN;
  if (/^0x[0-9a-f]+$/.test(text)) return parseInt(text, 16);
  if (/^0[0-7]+$/.test(text)) return parseInt(text, 8);
  if (/^\d+$/.test(text)) return parseInt(text, 10);
  return NaN;
};

const parseIPv4Loose = (host) => {
  const text = String(host ?? "").trim();
  if (/^\d+$/.test(text)) {
    const n = Number(text);
    if (!Number.isSafeInteger(n) || n < 0 || n > 0xffffffff) return null;
    return [(n >>> 24) & 255, (n >>> 16) & 255, (n >>> 8) & 255, n & 255];
  }
  if (/^0x[0-9a-f]+$/i.test(text)) {
    const n = parseInt(text, 16);
    if (!Number.isSafeInteger(n) || n < 0 || n > 0xffffffff) return null;
    return [(n >>> 24) & 255, (n >>> 16) & 255, (n >>> 8) & 255, n & 255];
  }
  const match = text.match(IPV4_RE);
  if (!match) return null;
  const parts = match.slice(1).map(parsePart);
  if (parts.some((part) => !Number.isInteger(part) || part < 0 || part > 255)) return null;
  return parts;
};

const isPrivateIPv4 = ([a, b]) => (
  a === 0 || a === 10 || a === 127
  || (a === 100 && b >= 64 && b <= 127) // CGNAT
  || (a === 169 && b === 254) // link-local / cloud metadata
  || (a === 172 && b >= 16 && b <= 31)
  || (a === 192 && b === 0)
  || (a === 192 && b === 168)
  || (a === 198 && (b === 18 || b === 19))
  || a >= 224
);

const normalizeIPv6 = (host) => String(host ?? "").trim().toLowerCase().replace(/^\[/, "").replace(/\]$/, "");

/** Parse an IPv6 literal into its 16 bytes, or null when it is not IPv6. */
export const parseIPv6Bytes = (host) => {
  let text = normalizeIPv6(host);
  if (!text.includes(":")) return null;
  const zone = text.indexOf("%");
  if (zone >= 0) text = text.slice(0, zone); // fe80::1%eth0
  // A trailing dotted quad is two more groups: ::ffff:127.0.0.1 = ::ffff:7f00:1
  const dotted = text.match(/(\d{1,3}(?:\.\d{1,3}){3})$/);
  if (dotted) {
    const quad = parseIPv4Loose(dotted[1]);
    if (!quad) return null;
    text = `${text.slice(0, dotted.index)}${((quad[0] << 8) | quad[1]).toString(16)}:${((quad[2] << 8) | quad[3]).toString(16)}`;
  }
  const halves = text.split("::");
  if (halves.length > 2) return null;
  const head = halves[0] ? halves[0].split(":") : [];
  const tail = halves.length === 2 && halves[1] ? halves[1].split(":") : [];
  if (halves.length === 1 && head.length !== 8) return null;
  const missing = 8 - head.length - tail.length;
  if (missing < 0 || (halves.length === 2 && missing < 1)) return null;
  const groups = [...head, ...Array(missing).fill("0"), ...tail];
  const bytes = new Uint8Array(16);
  for (let index = 0; index < 8; index += 1) {
    if (!/^[0-9a-f]{1,4}$/.test(groups[index])) return null;
    const value = parseInt(groups[index], 16);
    bytes[index * 2] = (value >> 8) & 0xff;
    bytes[index * 2 + 1] = value & 0xff;
  }
  return bytes;
};

const zeroPrefix = (bytes, length) => bytes.subarray(0, length).every((byte) => byte === 0);

/**
 * IPv4 address carried inside an IPv6 literal, or null. Covers the three
 * embeddings that reach a real IPv4 destination:
 *   ::ffff:0:0/96 (IPv4-mapped), 64:ff9b::/96 (NAT64) and ::/96 (IPv4-compatible).
 */
const embeddedIPv4 = (bytes) => {
  if (zeroPrefix(bytes, 10) && bytes[10] === 0xff && bytes[11] === 0xff) return [...bytes.subarray(12)];
  // ::ffff:0:0:0/96 (IPv4-translated, RFC 2765): the ffff sits one group earlier.
  if (zeroPrefix(bytes, 8) && bytes[8] === 0xff && bytes[9] === 0xff && bytes[10] === 0x00 && bytes[11] === 0x00) {
    return [...bytes.subarray(12)];
  }
  if (bytes[0] === 0x00 && bytes[1] === 0x64 && bytes[2] === 0xff && bytes[3] === 0x9b && zeroPrefix(bytes.subarray(4), 8)) {
    return [...bytes.subarray(12)];
  }
  if (zeroPrefix(bytes, 12)) return [...bytes.subarray(12)];
  return null;
};

const isPrivateIPv6 = (host) => {
  const bytes = parseIPv6Bytes(host);
  // Fail closed: a ": " inside a hostname means IPv6, and anything the parser
  // cannot read must not be treated as public.
  if (!bytes) return true;
  const embedded = embeddedIPv4(bytes);
  if (embedded) return isPrivateIPv4(embedded); // the literal IS that IPv4 address
  if ((bytes[0] & 0xfe) === 0xfc) return true; // fc00::/7 unique-local
  if (bytes[0] === 0xfe) return true; // fe80::/10 link-local (+ fec0::/10 site-local)
  if (bytes[0] === 0xff) return true; // ff00::/8 multicast
  return false;
};

const PRIVATE_HOST_SUFFIXES = ["localhost", ".localhost", ".local", ".internal", ".home.arpa"];
const PRIVATE_HOSTS = new Set(["metadata", "metadata.google.internal", "metadata.goog"]);

/** True when the hostname is loopback/private/link-local/reserved. */
export function isPrivateHost(hostname) {
  const host = String(hostname ?? "").trim().toLowerCase().replace(/^\[|\]$/g, "").replace(/\.$/, "");
  if (!host) return true;
  if (PRIVATE_HOSTS.has(host)) return true;
  if (PRIVATE_HOST_SUFFIXES.some((suffix) => host === suffix || host.endsWith(suffix))) return true;
  const ipv4 = parseIPv4Loose(host);
  if (ipv4) return isPrivateIPv4(ipv4);
  if (host.includes(":")) return isPrivateIPv6(host);
  return false;
}

/** True when the URL is http(s) and targets a public host (literal check). */
export function isPublicHttpUrl(value) {
  try {
    const url = new URL(String(value ?? "").trim());
    if (url.protocol !== "http:" && url.protocol !== "https:") return false;
    return !isPrivateHost(url.hostname);
  } catch {
    return false;
  }
}

export class SsrfBlockedError extends Error {
  constructor(message) {
    super(message);
    this.name = "SsrfBlockedError";
    this.code = "SSRF_BLOCKED";
  }
}

/**
 * Resuelve el nombre y rechaza el salto si CUALQUIER dirección es privada.
 *
 * Es lo que separa `example.com` de `127.0.0.1.nip.io`: el segundo es un nombre
 * público que apunta a loopback. Sin este paso, la comprobación literal deja
 * pasar metadata y servicios internos con un dominio de 20 caracteres.
 *
 * Un fallo de resolución NO bloquea: el transporte fallaría igual, y un
 * `fetchImpl` inyectado puede no usar el resolutor del sistema.
 */
async function assertPublicResolution(hostname, lookup) {
  let resolved;
  try {
    resolved = await lookup(hostname, { all: true, verbatim: true });
  } catch {
    return;
  }
  const entries = Array.isArray(resolved) ? resolved : [resolved];
  for (const entry of entries) {
    const address = typeof entry === "string" ? entry : entry?.address;
    if (typeof address === "string" && address.length > 0 && isPrivateHost(address)) {
      throw new SsrfBlockedError(`URL refused by SSRF guard: ${hostname} resolves to ${address}`);
    }
  }
}

/**
 * Fetch with SSRF guard: validates every URL (initial + each redirect),
 * resolves the name and refuses private destinations, caps the download size
 * while streaming, and only accepts textual content types.
 * `allowPrivateNetwork` must be an explicit host opt-in (e.g. for internal
 * documentation servers) — the guard still enforces scheme and size.
 *
 * `lookup` defaults to the system resolver when the transport is the built-in
 * `fetch`. With an injected `fetchImpl` the guard cannot know how names are
 * resolved, so pass `lookup` (or `allowPrivateNetwork: true`) if that transport
 * reaches the network for real.
 */
export async function guardedFetch(url, {
  fetchImpl = fetch,
  lookup = null,
  signal,
  timeoutMs = 10_000,
  maxBytes = 2 * 1024 * 1024,
  maxRedirects = 3,
  allowPrivateNetwork = false,
  headers = {},
} = {}) {
  let target = String(url ?? "").trim();
  const resolver = lookup ?? (fetchImpl === GLOBAL_FETCH ? dns.lookup : null);
  for (let hop = 0; hop <= maxRedirects; hop += 1) {
    // Parsear ANTES de la comprobación: con una URL inválida el mensaje de
    // rechazo hacía `new URL(...)` dentro del propio throw y salía un TypeError
    // crudo (ERR_INVALID_URL) en vez de SSRF_BLOCKED.
    let parsed;
    try {
      parsed = new URL(target);
    } catch {
      throw new SsrfBlockedError("invalid URL");
    }
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      throw new SsrfBlockedError("only http(s) URLs are allowed");
    }
    if (!allowPrivateNetwork) {
      if (isPrivateHost(parsed.hostname)) {
        throw new SsrfBlockedError(`URL refused by SSRF guard: ${parsed.hostname}`);
      }
      const isLiteral = parseIPv4Loose(parsed.hostname) !== null || parsed.hostname.includes(":");
      if (!isLiteral && resolver) await assertPublicResolution(parsed.hostname, resolver);
    }
    const timeout = AbortSignal.timeout(timeoutMs);
    const composed = signal ? AbortSignal.any([signal, timeout]) : timeout;
    let response;
    try {
      response = await fetchImpl(target, { redirect: "manual", headers, signal: composed });
    } catch (error) {
      if (signal?.aborted) throw error;
      if (error?.name === "TimeoutError" || error?.name === "AbortError") {
        throw new Error("page download timed out");
      }
      throw new Error(`page download failed: ${String(error?.message ?? "network error").slice(0, 120)}`);
    }
    if (response.status >= 300 && response.status < 400) {
      const location = response.headers.get("location");
      if (!location) throw new Error(`HTTP ${response.status} without redirect target`);
      target = new URL(location, target).toString();
      continue;
    }
    if (!response.ok) throw new Error(`HTTP ${response.status} fetching the page`);
    const contentType = String(response.headers.get("content-type") ?? "").toLowerCase();
    if (contentType && !/^(text\/|application\/(json|xml|xhtml|\+xml|javascript))/.test(contentType)) {
      throw new Error(`refused non-textual content type: ${contentType.slice(0, 60)}`);
    }
    const reader = response.body?.getReader();
    if (!reader) return { status: response.status, text: "", contentType, finalUrl: target };
    const chunks = [];
    let received = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      received += value.byteLength;
      if (received > maxBytes) {
        await reader.cancel().catch(() => {});
        throw new Error(`page exceeds ${maxBytes} bytes`);
      }
      chunks.push(value);
    }
    return {
      status: response.status,
      text: Buffer.concat(chunks).toString("utf8"),
      contentType,
      finalUrl: target,
    };
  }
  throw new Error(`too many redirects (>${maxRedirects})`);
}
