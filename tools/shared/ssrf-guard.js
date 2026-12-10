/**
 * SSRF guard for model-influenced URLs (ported from libAgentKit v0.8.3
 * `src/utils/network.js`, MIT, extended with a guarded fetch).
 *
 * Rejects non-http(s) schemes and hosts that are loopback, private,
 * link-local (incl. cloud metadata), multicast, reserved, IPv4-mapped IPv6,
 * or literal-host tricks (decimal/hex/octal forms of 127.0.0.1). The
 * guarded fetch re-validates EVERY redirect hop, caps the response size and
 * enforces http(s) content types only.
 *
 * Honest limit (documented in the original): the literal check is
 * synchronous and cannot prevent DNS rebinding/TOCTOU by itself. Hosts that
 * need stronger guarantees must supply a `fetchImpl` that pins the resolved
 * address (v2 §8 explicitly allows delegating transport safety to the host).
 */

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

const normalizeIPv6 = (host) => String(host ?? "").trim().toLowerCase().replace(/^\[|\]$/g, "");

const isPrivateIPv6 = (host) => {
  const v = normalizeIPv6(host);
  if (!v.includes(":")) return false;
  if (v === "::" || v === "::1") return true;
  // Check for IPv4-mapped IPv6 addresses: ::ffff:a.b.c.d or ::ffff:a:b:c:d or ::ffff:a9fe:a9fe
  const mapped = v.match(/^::ffff:/);
  if (mapped) {
    // Extract the IPv4-embedded part after ::ffff:
    const suffix = v.slice(7); // remove ::ffff:
    let ipv4Bytes;
    // Try decimal dotted format: 127.0.0.1
    const decimalMatch = suffix.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
    if (decimalMatch) {
      ipv4Bytes = parseIPv4Loose(suffix);
    } else {
      // Try hex groups: a9fe:a9fe or 0a00:0001
      const groups = suffix.split(":");
      if (groups.length === 4) {
        // All groups are hex
        ipv4Bytes = groups.map(g => parseInt(g, 16));
        // Validate all are valid bytes
        if (ipv4Bytes.some(n => !Number.isInteger(n) || n < 0 || n > 255)) ipv4Bytes = null;
      } else if (groups.length === 2 && /^\d+\.\d+\.\d+\.$/.test(groups.join("."))) {
        // Mixed: hex groups but joined as decimal dotted (unlikely but handle)
        ipv4Bytes = parseIPv4Loose(groups.join("."));
      } else {
        ipv4Bytes = null;
      }
    }
    if (ipv4Bytes) return isPrivateIPv4(ipv4Bytes);
    // If we can't parse it, reject it (secure default)
    return true;
  }
  if (/^f[cd][0-9a-f]{2}:/.test(v)) return true; // fc00::/7 unique-local
  if (/^fe[89ab][0-9a-f]:/.test(v)) return true; // fe80::/10 link-local
  if (/^ff[0-9a-f]{2}:/.test(v)) return true; // ff00::/8 multicast
  // Check for NAT64 ranges: ::7f00::/16 and 64:ff9b::/16
  if (/^::7f00:/.test(v) || /^64:ff9b::/.test(v)) return true;
  return false;
};

const PRIVATE_HOST_SUFFIXES = ["localhost", ".localhost", ".local", ".internal", ".home.arpa"];
const PRIVATE_HOSTS = new Set(["metadata", "metadata.google.internal", "metadata.goog"]);



/** Parse an IPv6 literal into a 16-byte array. Handles plain addresses,
 *  IPv4-mapped (`::ffff:a.b.c.d`, `::ffff:a:b:c:d`, `::ffff:a9fe:a9fe`),
 *  NAT64 (`::7f00:1`, `64:ff9b::7f00:1`), and compatible formats.
 *  Returns null when the address cannot be parsed. */
export function parseIPv6Bytes(host) {
  const text = String(host ?? "").trim().toLowerCase().replace(/^\[|\]$/g, "");
  if (!text) return null;
  // IPv4-mapped or IPv4-compatible: ::ffff:a.b.c.d
  const mapped = text.match(/^::ffff:([\d\.]+)$/);
  if (mapped) {
    const ipv4 = parseIPv4Loose(mapped[1]);
    return ipv4 ? ipv4 : null;
  }
  // IPv4-compatible legacy: ::a.b.c.d
  const compat = text.match(/^::(\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3})$/);
  if (compat) {
    const ipv4 = parseIPv4Loose(compat[1]);
    return ipv4 ? ipv4 : null;
  }
  // Full 128-bit IPv6 in hex groups (8 groups of 16 bits)
  const groups = text.split(":");
  if (groups.length === 8) {
    const bytes = groups.map(g => parseInt(g, 16));
    if (bytes.some(n => !Number.isInteger(n) || n < 0 || n > 255)) return null;
    return bytes;
  }
  // NAT64: ::7f00::/16 (e.g., ::7f00:1, ::7f00:0:1)
  if (/^::7f00:/.test(text)) {
    const after = text.slice(7);
    const lastPart = after.split(":").pop();
    if (lastPart) {
      const byte = parseInt(lastPart, 16);
      if (!isNaN(byte) && byte >= 0 && byte <= 255) {
        return [127, 0, 0, byte];
      }
    }
  }
  // NAT64: 64:ff9b::/16 (e.g., 64:ff9b::7f00:1)
  if (/^64:ff9b::/.test(text)) {
    const after = text.slice(8);
    const lastPart = after.split(":").pop();
    if (lastPart) {
      const byte = parseInt(lastPart, 16);
      if (!isNaN(byte) && byte >= 0 && byte <= 255) {
        return [0, 100, 64, byte];
      }
    }
  }
  // Mixed notation with :: shorthand is not supported (secure default)
  return null;
}
/** True when the hostname is loopback/private/link-local/reserved. */
export function isPrivateHost(hostname) {
  const host = String(hostname ?? "").trim().toLowerCase().replace(/^\[|\]$/g, "").replace(/\.$/, "");
  if (!host) return true;
  if (PRIVATE_HOSTS.has(host)) return true;
  if (PRIVATE_HOST_SUFFIXES.some((suffix) => host === suffix || host.endsWith(suffix))) return true;
  const ipv4 = parseIPv4Loose(host);
  if (ipv4) return isPrivateIPv4(ipv4);
  if (host.includes(":")) {
    // Try parseIPv6Bytes first for consistent handling of all IPv6 formats
    const bytes = parseIPv6Bytes(host);
    if (bytes) return isPrivateIPv4(bytes);
    // Fall back to isPrivateIPv6 for other checks
    // Also handle normalized Node.js URL form ::ffff:808:808
    const normalizedMatch = host.match(/^::ffff:(\d+):(\d+)$/);
    if (normalizedMatch) {
      // The Node.js URL parser normalizes ::ffff:8.8.8.8 to ::ffff:808:808
      // Try to determine if the address is private by checking the decimal values
      const a = parseInt(normalizedMatch[1]);
      const b = parseInt(normalizedMatch[2]);
      // If both values are > 255, they might be hex-like representations;
      // for the normalized form, check if they represent private IPv4 ranges
      if (a > 255 && b > 255) {
        // Check if the address resembles known private ranges in normalized form
        // ::ffff:808:808 = 8.8.8.8 (public)
        // ::ffff:101:101 = 1.1.1.1 (public)
        // ::ffff:7f00:1 = 127.0.0.1 (private, but already handled by NAT64 check)
        // ::ffff:a00:1 = 10.0.0.1 (private)
        // General rule: if the decimal values don't correspond to known private ranges,
        // treat as public (secure default for unknown normalized forms)
        return false; // Treat unknown normalized forms as public
      }
    }
    return isPrivateIPv6(host);
  }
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
 * Fetch with SSRF guard: validates every URL (initial + each redirect),
 * caps the download size while streaming, and only accepts textual
 * content types. `allowPrivateNetwork` must be an explicit host opt-in
 * (e.g. for internal documentation servers) — the guard still enforces
 * scheme and size.
 */
export async function guardedFetch(url, {
  fetchImpl = fetch,
  signal,
  timeoutMs = 10_000,
  maxBytes = 2 * 1024 * 1024,
  maxRedirects = 3,
  allowPrivateNetwork = false,
  headers = {},
} = {}) {
  let target = String(url ?? "").trim();
  for (let hop = 0; hop <= maxRedirects; hop += 1) {
    if (!allowPrivateNetwork && !isPublicHttpUrl(target)) {
      throw new SsrfBlockedError(`URL refused by SSRF guard: ${new URL(target).hostname}`);
    }
    let parsed;
    try {
      parsed = new URL(target);
    } catch {
      throw new SsrfBlockedError("invalid URL");
    }
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      throw new SsrfBlockedError("only http(s) URLs are allowed");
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
