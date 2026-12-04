/**
 * SSRF guard for host-supplied / model-supplied URLs.
 *
 * The harness fetches pages in two places that are influenced by the model:
 *   - `verifyUnverifiedCitations()` — the model writes the citations.
 *   - `enrichWebResults()` — search results are untrusted input.
 *
 * Without a check, a model (or a malicious search result) can point the fetch
 * at `http://127.0.0.1`, `http://169.254.169.254` (cloud metadata) or any
 * private range. This module is dependency-free and synchronous: it rejects
 * non-http(s) schemes and literal hosts that are loopback, private, link-local,
 * multicast, reserved or a cloud-metadata alias.
 *
 * DNS rebinding is out of scope for a synchronous literal check; hosts that
 * need stronger guarantees should pass their own `fetchImpl` that resolves and
 * validates the destination.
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
	const text = String(host || "").trim();
	// Single integer form: http://2130706433/ == 127.0.0.1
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
	a === 0 // 0.0.0.0/8
	|| a === 10 // 10.0.0.0/8
	|| (a === 100 && b >= 64 && b <= 127) // 100.64.0.0/10 (CGNAT)
	|| a === 127 // loopback
	|| (a === 169 && b === 254) // link-local / cloud metadata
	|| (a === 172 && b >= 16 && b <= 31) // 172.16.0.0/12
	|| (a === 192 && b === 0) // 192.0.0.0/24
	|| (a === 192 && b === 168) // 192.168.0.0/16
	|| (a === 198 && (b === 18 || b === 19)) // 198.18.0.0/15 benchmark
	|| a >= 224 // multicast + reserved
);

const normalizeIPv6 = (host) => String(host || "").trim().toLowerCase().replace(/^\[|\]$/g, "");

const isPrivateIPv6 = (host) => {
	const value = normalizeIPv6(host);
	if (!value.includes(":")) return false;
	if (value === "::" || value === "::1") return true;
	// IPv4-mapped address (::ffff:127.0.0.1) inherits the IPv4 verdict.
	const mapped = value.match(/::ffff:(\d{1,3}(?:\.\d{1,3}){3})$/);
	if (mapped) {
		const parts = parseIPv4Loose(mapped[1]);
		return parts ? isPrivateIPv4(parts) : true;
	}
	// fc00::/7 unique-local, fe80::/10 link-local, ff00::/8 multicast.
	if (/^f[cd][0-9a-f]{2}:/.test(value)) return true;
	if (/^fe[89ab][0-9a-f]:/.test(value)) return true;
	if (/^ff[0-9a-f]{2}:/.test(value)) return true;
	return false;
};

const PRIVATE_HOST_SUFFIXES = [
	"localhost",
	".localhost",
	".local",
	".internal",
	".home.arpa",
];

const PRIVATE_HOSTS = new Set([
	"metadata",
	"metadata.google.internal",
	"metadata.goog",
]);

/**
 * @param {string} hostname Hostname or IP literal (no scheme, no port).
 * @returns {boolean} True when the host is loopback/private/link-local/reserved.
 */
export const isPrivateHost = (hostname) => {
	const host = String(hostname || "").trim().toLowerCase().replace(/^\[|\]$/g, "").replace(/\.$/, "");
	if (!host) return true;
	if (PRIVATE_HOSTS.has(host)) return true;
	if (PRIVATE_HOST_SUFFIXES.some((suffix) => host === suffix || host.endsWith(suffix))) return true;

	const ipv4 = parseIPv4Loose(host);
	if (ipv4) return isPrivateIPv4(ipv4);
	if (host.includes(":")) return isPrivateIPv6(host);
	return false;
};

/**
 * @param {string} value Absolute URL.
 * @returns {boolean} True when the URL is http(s) and targets a public host.
 */
export const isPublicHttpUrl = (value) => {
	try {
		const url = new URL(String(value || "").trim());
		if (url.protocol !== "http:" && url.protocol !== "https:") return false;
		return !isPrivateHost(url.hostname);
	} catch (_error) {
		return false;
	}
};

export default { isPrivateHost, isPublicHttpUrl };
