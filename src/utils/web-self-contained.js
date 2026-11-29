/**
 * Single-file web validator (opt-in harness policy).
 *
 * Detects external dependencies (`<link rel="stylesheet">`, `<script src>`,
 * remote `url(...)` and absolute URLs) when a brief asks for one self-contained
 * HTML file. The SVG namespace and inline `data:`/`blob:`/`#` references are
 * not dependencies and never count as problems.
 */

import { extractCodeBlocks } from "./response-cleaner.js";

const SVG_NAMESPACE = "http://www.w3.org/2000/svg";

const isPlainObject = (value) => value !== null
	&& typeof value === "object"
	&& !Array.isArray(value);

const extractHtmlSource = (text) => {
	const source = String(text ?? "");
	const blocks = extractCodeBlocks(source);
	const htmlBlock = blocks.find((block) => /^(html|htm)$/i.test(String(block.language || ""))
		|| /<!doctype\s+html|<html\b/i.test(block.code));
	if (htmlBlock?.code) return htmlBlock.code;
	const document = source.match(/<!doctype[\s\S]*?<\/html\s*>|<html\b[\s\S]*?<\/html\s*>/i);
	return document ? document[0] : source;
};

const stripComments = (html) => html
	.replace(/<!--[\s\S]*?-->/g, "")
	.replace(/\/\*[\s\S]*?\*\//g, "");

const isAllowedUrl = (url, { allowExternalUrls }) => {
	const value = String(url || "").trim();
	if (!value || value === SVG_NAMESPACE) return true;
	if (/^(#|data:|blob:|mailto:|tel:)/i.test(value)) return true;
	// Relative files count as external dependencies too: a single-file answer
	// cannot rely on `style.css`, `script.js` or a local image being present.
	if (allowExternalUrls) return true;
	return false;
};

/**
 * @param {string} text Raw model answer (fenced or plain HTML).
 * @param {object} [options]
 * @param {boolean} [options.allowInlineSvg=true] Kept for symmetry with the harness contract; inline SVG has no external URL.
 * @param {boolean} [options.allowExternalUrls=false] Treat absolute URLs as acceptable.
 * @returns {{ok: boolean, problems: string[], valido: boolean, puntuacion: number, problemas: string[], htmlChars: number}}
 */
export function validateSelfContainedWeb(text, options = {}) {
	const config = isPlainObject(options) ? options : {};
	const html = stripComments(extractHtmlSource(text));
	const problems = [];
	const push = (message) => {
		if (!problems.includes(message)) problems.push(message);
	};

	for (const tag of html.match(/<link\b[^>]*>/gi) || []) {
		const rel = tag.match(/\brel\s*=\s*(["'])(.*?)\1/i)?.[2] || "";
		const href = tag.match(/\bhref\s*=\s*(["'])(.*?)\1/i)?.[2] || "";
		if (/stylesheet/i.test(rel) || /\.css(?:\?|$)/i.test(href)) {
			if (href) push(`external stylesheet: ${href}`);
			else push("external stylesheet without href");
		}
	}

	const scriptUrls = new Set();
	for (const tag of html.match(/<script\b[^>]*>/gi) || []) {
		const src = tag.match(/\bsrc\s*=\s*(["'])(.*?)\1/i)?.[2] || "";
		if (src && !isAllowedUrl(src, config)) {
			scriptUrls.add(src);
			push(`external script: ${src}`);
		}
	}

	for (const match of html.matchAll(/\bsrc\s*=\s*(["'])(.*?)\1/gi)) {
		const url = match[2];
		if (url && !scriptUrls.has(url) && !isAllowedUrl(url, config)) {
			push(`external resource: ${url}`);
		}
	}

	for (const match of html.matchAll(/\burl\(\s*(["']?)([^)"']+)\1\s*\)/gi)) {
		const url = match[2];
		if (url && !isAllowedUrl(url, config)) push(`external url: ${url}`);
	}

	for (const match of html.matchAll(/\b(?:src|href)\s*=\s*(["'])(https?:\/\/[^"']+)\1/gi)) {
		const url = match[2];
		if (!isAllowedUrl(url, config)) push(`external url: ${url}`);
	}

	const ok = problems.length === 0;
	return {
		ok,
		problems,
		// Legacy names keep the validator compatible with `evaluarTexto()`.
		valido: ok,
		puntuacion: ok ? 100 : Math.max(0, 100 - problems.length * 25),
		problemas: problems,
		htmlChars: html.length,
	};
}

export default { validateSelfContainedWeb };
