/**
 * Artifacts: the `create_file` tool contract.
 *
 * The package never assumes HOW a PDF or an image is rendered. The host
 * injects a renderer:
 *
 *   const { createFileTool } = require("@rdsslab/agentkit");
 *   const tool = createFileTool({
 *     renderPdf: (html) => createPDF(html),      // any function returning a Buffer
 *     renderImage: (html, { type }) => createImage(html, type),
 *   });
 *
 * Text formats (text, json, csv, markdown, html) never touch a browser: they
 * are plain buffers built here.
 *
 * A built-in renderer is available for hosts that install Chromium themselves
 * (`npm i puppeteer-core @sparticuz/chromium`): `loadDefaultRenderer()` picks
 * it up with a dynamic import, so neither library is a dependency of this
 * package and the install stays light.
 */

const DEFAULT_MAX_CHARS = 200000;

const TEXT_FORMATS = {
	text: { extension: "txt", mime: "text/plain" },
	markdown: { extension: "md", mime: "text/markdown" },
	json: { extension: "json", mime: "application/json" },
	csv: { extension: "csv", mime: "text/csv" },
	html: { extension: "html", mime: "text/html" },
};

/** Formats accepted by the `create_file` tool. @type {ReadonlyArray<string>} */
export const ARTIFACT_FORMATS = ["pdf", "image", ...Object.keys(TEXT_FORMATS)];

/**
 * Model-facing description of the `create_file` tool.
 * F3 (docs/AUDIT_2026-12.md): el texto que ve el MODELO es neutro (inglés),
 * independiente del idioma del usuario final.
 * @type {string}
 */
export const FILE_TOOL_DESCRIPTION =
	"Create a file and hand it to the user. Formats: pdf, image (png/jpeg), html, text, json, markdown, csv. "
	+ "Use it whenever the user asks for a file, a PDF, an image, a JSON, a TXT or source code saved as a file. "
	+ "In `content` write the final file content (plain text, code, JSON or HTML). "
	+ "For pdf and image the content may be HTML; otherwise it is rendered as preformatted text. "
	+ "After calling it, reply with only a short confirmation: the file has already been delivered.";

/** JSON Schema of the `create_file` tool arguments. @type {object} */
export const FILE_TOOL_PARAMETERS = {
	type: "object",
	properties: {
		format: {
			type: "string",
			enum: ARTIFACT_FORMATS,
			description: "File format to generate",
		},
		content: {
			type: "string",
			description: "Final content of the file: text, code, JSON or HTML depending on the format",
		},
		filename: {
			type: "string",
			description: "File name without extension (optional)",
		},
		title: {
			type: "string",
			description: "Title shown at the top of PDF and image files (optional)",
		},
		image_type: {
			type: "string",
			enum: ["png", "jpeg"],
			description: "Image format when format=image (default png)",
		},
	},
	required: ["format", "content"],
};

const escapeHtml = (value) => String(value == null ? "" : value)
	.replace(/&/g, "&#38;")
	.replace(/</g, "&#60;")
	.replace(/>/g, "&#62;")
	.replace(/"/g, "&#34;");

/**
 * @param {string} text
 * @returns {boolean} True when the content already is HTML or an HTML fragment.
 */
export const looksLikeHtml = (text) => /^\s*(<!doctype\s+html|<html\b|<head\b|<body\b|<div\b|<h[1-6]\b|<p\b|<table\b|<ul\b|<ol\b|<pre\b|<section\b|<article\b|<style\b)/i
	.test(String(text || ""));

/**
 * Plain text and code are rendered as a preformatted document; content that is
 * already HTML is used as-is (that is the "html -> pdf/image" path).
 *
 * @param {string} content
 * @param {string} [title] Optional heading inserted before the content.
 * @returns {string} HTML document ready for a PDF/image renderer.
 */
export const artifactHtml = (content, title) => {
	const head = '<meta charset="utf-8">';
	const heading = title ? "<h1>" + escapeHtml(title) + "</h1>" : "";
	if (looksLikeHtml(content)) {
		if (title && /<body[^>]*>/i.test(content)) {
			return content.replace(/<body([^>]*)>/i, "<body$1>" + heading);
		}
		return title ? head + "<body>" + heading + content + "</body>" : content;
	}
	return (
		"<!doctype html><html><head>" + head
		+ "<style>body{font-family:system-ui,Segoe UI,Roboto,Helvetica,Arial,sans-serif;margin:28px;"
		+ "line-height:1.5;color:#16181d;white-space:pre-wrap;word-wrap:break-word}"
		+ "h1{font-size:20px;margin:0 0 18px;font-weight:600}</style>"
		+ "</head><body>" + heading + escapeHtml(content) + "</body></html>"
	);
};

/**
 * Filesystem-safe name: only letters, digits, dot, dash and underscore.
 *
 * @param {string} name
 * @param {string} [fallback="archivo"] Used when `name` is empty or a path traversal token.
 * @returns {string} Sanitized name, at most 80 characters.
 */
export const safeFileName = (name, fallback = "archivo") => {
	const clean = String(name || "")
		.trim()
		.replace(/[^A-Za-z0-9._-]+/g, "_")
		.replace(/^_+|_+$/g, "")
		// H13 (docs/AUDIT_2026-12.md): sin separadores no hay traversal, pero un
		// nombre que empieza por "." (o "..") confunde a hosts que normalizan rutas.
		.replace(/^\.+/, "")
		.slice(0, 80);
	// "." and ".." are valid file names but not valid *targets*: a host that
	// joins this with a directory would write outside of it.
	if (!clean || /^\.+$/.test(clean)) {
		return fallback;
	}
	return clean;
};

const toBuffer = (value) => {
	if (Buffer.isBuffer(value)) {
		return value;
	}
	if (value instanceof Uint8Array) {
		return Buffer.from(value);
	}
	if (typeof value === "string") {
		return Buffer.from(value, "utf8");
	}
	throw new Error("The renderer returned a value that is not a Buffer");
};

/**
 * Builds the file the user asked for.
 *
 * @param {object} input `{ format, content, filename, title, image_type }`
 * @param {object} [deps] `{ renderPdf, renderImage }` renderers injected by the host
 * @returns {Promise<{buffer: Buffer, filename: string, mime: string}|{error: string, code?: string}>}
 */
export const buildArtifact = async (input = {}, deps = {}) => {
	const { renderPdf, renderImage } = deps;
	const format = String(input.format || "text").toLowerCase().trim();
	let content = String(input.content == null ? "" : input.content);
	const maxChars = Number(input.maxChars) > 0 ? Number(input.maxChars) : DEFAULT_MAX_CHARS;

	if (!content.trim()) {
		return { error: "The file content is empty", code: "ARTIFACT_EMPTY" };
	}
	if (content.length > maxChars) {
		content = content.slice(0, maxChars) + "\n\n...[content truncated]";
	}

	const title = String(input.title || "").trim();
	const fallback = "response-" + new Date().toISOString().slice(0, 10);
	const base = safeFileName(input.filename, fallback);

	if (format === "pdf") {
		if (typeof renderPdf !== "function") {
			return {
				error: "This server cannot generate PDFs (no PDF renderer is available)",
				code: "ARTIFACT_RENDERER_UNAVAILABLE",
			};
		}
		try {
			const pdf = await renderPdf(artifactHtml(content, title), { title, filename: base + ".pdf" });
			return { buffer: toBuffer(pdf), filename: base + ".pdf", mime: "application/pdf" };
		} catch (error) {
			return { error: "Could not generate the PDF: " + String(error?.message || error).slice(0, 160), code: "ARTIFACT_RENDER_FAILED" };
		}
	}

	if (format === "image") {
		if (typeof renderImage !== "function") {
			return {
				error: "This server cannot generate images (no image renderer is available)",
				code: "ARTIFACT_RENDERER_UNAVAILABLE",
			};
		}
		const type = String(input.image_type || "png").toLowerCase() === "jpeg" ? "jpeg" : "png";
		try {
			const shot = await renderImage(artifactHtml(content, title), { title, filename: base, type });
			return {
				buffer: toBuffer(shot),
				filename: base + (type === "jpeg" ? ".jpg" : ".png"),
				mime: type === "jpeg" ? "image/jpeg" : "image/png",
			};
		} catch (error) {
			return { error: "Could not generate the image: " + String(error?.message || error).slice(0, 160), code: "ARTIFACT_RENDER_FAILED" };
		}
	}

	if (format === "html") {
		const html = looksLikeHtml(content) ? content : artifactHtml(content, title);
		return { buffer: Buffer.from(html, "utf8"), filename: base + ".html", mime: "text/html" };
	}

	if (format === "json") {
		let payload = content;
		try {
			JSON.parse(content);
		} catch {
			payload = JSON.stringify({ content }, null, 2);
		}
		return { buffer: Buffer.from(payload, "utf8"), filename: base + ".json", mime: "application/json" };
	}

	const text = TEXT_FORMATS[format] || TEXT_FORMATS.text;
	return { buffer: Buffer.from(content, "utf8"), filename: base + "." + text.extension, mime: text.mime };
};

/**
 * The `create_file` tool, ready to be handed to `askAgent` as a local tool.
 *
 *   const tools = { create_file: createFileTool({ renderPdf, renderImage }) };
 *
 * The handler returns the artifact (`{ ok, file, mime, bytes, artifact }`) so
 * the host decides how to deliver it: Telegram, an HTTP response, a file on
 * disk, an object store...
 *
 * @param {object} [deps] `{ renderPdf, renderImage }`
 * @returns {{name: string, description: string, parameters: object, handler: Function}}
 */
export const createFileTool = (deps = {}) => ({
	name: "create_file",
	description: FILE_TOOL_DESCRIPTION,
	parameters: FILE_TOOL_PARAMETERS,
	handler: async (args) => {
		const artifact = await buildArtifact(args || {}, deps);
		if (artifact.error) {
			return { ok: false, error: artifact.error, code: artifact.code };
		}
		return {
			ok: true,
			file: artifact.filename,
			mime: artifact.mime,
			bytes: artifact.buffer.length,
			artifact,
		};
	},
});

/**
 * Built-in renderer for hosts that installed Chromium themselves.
 *
 * `npm i puppeteer-core @sparticuz/chromium` (or a local Chrome plus
 * `chrome-launcher`) enables it; without them the function returns null and
 * the caller decides what to do.
 *
 * @returns {Promise<{renderPdf: Function, renderImage: Function}|null>}
 */
export const loadDefaultRenderer = async () => {
	let puppeteer;
	let chromium = null;
	try {
		({ default: puppeteer } = await import("puppeteer-core"));
	} catch {
		return null;
	}
	try {
		({ default: chromium } = await import("@sparticuz/chromium"));
	} catch {
		// A local Chrome is fine too: the path comes from the environment.
	}

	let browser = null;
	let browserPromise = null;
	const getBrowser = async () => {
		if (browser) {
			return browser;
		}
		if (browserPromise) {
			return browserPromise;
		}

		browserPromise = (async () => {
			const executablePath = chromium
				? await chromium.executablePath()
				: process.env.PUPPETEER_EXECUTABLE_PATH || process.env.CHROME_PATH || undefined;
			const launched = await puppeteer.launch({
				executablePath,
				args: chromium ? chromium.args : ["--no-sandbox", "--disable-dev-shm-usage"],
				headless: chromium ? chromium.headless : true,
				defaultViewport: chromium ? chromium.defaultViewport : { width: 1280, height: 900 },
			});
			browser = launched;
			return launched;
		})();

		try {
			return await browserPromise;
		} finally {
			if (!browser) {
				browserPromise = null;
			}
		}
	};

	const render = async (html, { type, format = "A4" } = {}) => {
		const active = await getBrowser();
		const page = await active.newPage();
		try {
			await page.setViewport({ width: 1280, height: 900 });
			await page.setContent(html, { waitUntil: "networkidle0", url: "http://localhost" });
			if (type) {
				return await page.screenshot({ type, quality: type === "jpeg" ? 90 : undefined, fullPage: true });
			}
			return await page.pdf({ format, printBackground: true, preferCSSPageSize: true });
		} finally {
			await page.close().catch(() => {});
		}
	};

	return {
		renderPdf: (html) => render(html, {}),
		renderImage: (html, { type } = {}) => render(html, { type: type || "png" }),
		close: async () => {
			const current = browser || browserPromise;
			browser = null;
			browserPromise = null;
			if (!current) return;
			// H16: re-awaitar una promesa rechazada lanzaba dentro de close().
			const instance = await Promise.resolve(current).catch(() => null);
			if (instance) {
				await instance.close().catch(() => {});
			}
		},
	};
};
