/**
 * Helpers compartidos por la suite de casos de uso.
 *
 * Dos modos por diseño (decisión del usuario):
 * - Offline (default): proveedor "scripted" registrado como adapter real de
 *   ia.js, webSearchFn/askAgentFn inyectados. Sin red y sin Ollama.
 * - Live (AGENTKIT_LIVE=1): los mismos casos contra Ollama real con los
 *   modelos AGENTKIT_LIVE_MODELS (default: qwen3.5:4b,lfm3-omni:2b).
 *
 * Las aserciones live son deliberadamente laxas: un modelo de 2-4B no es
 * determinista, así que se comprueba la mecánica del harness y señales
 * mínimas del texto, no redacciones exactas.
 */

import assert from "node:assert/strict";
import zlib from "node:zlib";
import { registerAIProviderAdapter } from "../../src/ia.js";

export const isLive = () => process.env.AGENTKIT_LIVE === "1";
export const liveSkipReason = () => (isLive() ? false : "requiere AGENTKIT_LIVE=1 y Ollama en local");

export const liveModels = () => String(process.env.AGENTKIT_LIVE_MODELS || "qwen3.5:4b,lfm3-omni:2b")
	.split(",")
	.map((m) => m.trim())
	.filter(Boolean);

export const liveOllamaBaseUrl = () => String(process.env.AGENTKIT_OLLAMA_URL || "http://127.0.0.1:11434");

/**
 * Proveedor determinista para tests offline. Cada elemento del guion es una
 * ronda: `{ text }` responde texto; `{ toolCalls: [{name, arguments}] }`
 * ejecuta herramientas REALES del runtime y opcionalmente responde después
 * con `finalText`. Registra cada turno en `log`.
 *
 * @param {string} name Nombre único del adapter (se registra en ia.js).
 * @param {Array<object>} script Rondas; si queda una sola, se reutiliza.
 * @param {Array<object>} [log] Salida donde se apuntan las llamadas.
 * @returns {string} El nombre registrado, para `provider: { provider: name }`.
 */
export function registerScriptedAdapter(name, script, log = []) {
	registerAIProviderAdapter(name, (providerConfig) => ({
		run: async ({ prompts, images, audio, video, runtime, includeDiagnostics, onTextDelta } = {}) => {
			const step = script.length > 1 ? script.shift() : (script[0] ?? { text: "" });
			log.push({
				prompts: JSON.parse(JSON.stringify(prompts ?? [])),
				images: (images ?? []).map((image) => String(image?.url ?? image?.base64 ?? "").slice(0, 64)),
				audioCount: (audio ?? []).length,
				videoCount: (video ?? []).length,
				toolNames: (runtime?.toolEntries ?? []).map((entry) => entry.alias),
			});
			if (typeof onTextDelta === "function" && step.text) {
				onTextDelta(step.text, { provider: name, round: log.length });
			}
			let text = step.text ?? "";
			if (Array.isArray(step.toolCalls) && step.toolCalls.length) {
				const executions = await runtime.executeToolCalls(step.toolCalls);
				log.push({ toolExecutions: executions.map((e) => ({ tool: e.toolAlias, isError: e.isError, raw: e.rawResult })) });
				if (step.finalText != null) {
					text = typeof step.finalText === "function"
						? step.finalText(executions)
						: step.finalText;
				} else {
					text = executions.map((execution) => execution.textResult || "").join("\n");
				}
			}
			// Misma convención que BaseProviderAdapter.buildDiagnostics, incluida
			// la forma del usage con la ventana de contexto del provider config.
			const contextLength = Number(providerConfig?.contextLength ?? providerConfig?.num_ctx) || null;
			const usage = {
				prompt_tokens: 10,
				completion_tokens: 1,
				total_tokens: 11,
				tokens_per_second: null,
				timing_ms: 1,
				timing: {},
				context: {
					used_tokens: 11,
					limit_tokens: contextLength,
					used_percent: contextLength ? Number(((11 / contextLength) * 100).toFixed(2)) : null,
					estimated: false,
				},
			};
			return includeDiagnostics
				? { text, provider: name, model: "scripted", toolExecutions: runtime?.executionLog ?? [], usage }
				: text;
		},
	}));
	return name;
}

/* ------------------------------------------------------------------ */
/* PNG mínimo sin dependencias (para visión offline/live)             */
/* ------------------------------------------------------------------ */

const CRC_TABLE = (() => {
	const table = new Int32Array(256);
	for (let n = 0; n < 256; n += 1) {
		let c = n;
		for (let k = 0; k < 8; k += 1) {
			c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
		}
		table[n] = c;
	}
	return table;
})();

const crc32 = (buffer) => {
	let crc = -1;
	for (const byte of buffer) {
		crc = CRC_TABLE[(crc ^ byte) & 0xff] ^ (crc >>> 8);
	}
	return (crc ^ -1) >>> 0;
};

const pngChunk = (type, data) => {
	const length = Buffer.alloc(4);
	length.writeUInt32BE(data.length);
	const body = Buffer.concat([Buffer.from(type, "latin1"), data]);
	const crc = Buffer.alloc(4);
	crc.writeUInt32BE(crc32(body));
	return Buffer.concat([length, body, crc]);
};

/**
 * Genera un PNG RGB. `pixel(x, y)` devuelve `[r, g, b]`.
 * Por defecto: mitad izquierda azul, mitad derecha amarilla — fácil de
 * describir para un modelo de visión pequeño.
 */
export function makePng({ width = 96, height = 96, pixel } = {}) {
	const paint = pixel ?? ((x) => (x < width / 2 ? [30, 60, 220] : [240, 210, 30]));
	const raw = Buffer.alloc(height * (1 + width * 3));
	for (let y = 0; y < height; y += 1) {
		const rowStart = y * (1 + width * 3);
		raw[rowStart] = 0; // filtro none
		for (let x = 0; x < width; x += 1) {
			const [r, g, b] = paint(x, y);
			const offset = rowStart + 1 + x * 3;
			raw[offset] = r;
			raw[offset + 1] = g;
			raw[offset + 2] = b;
		}
	}
	const ihdr = Buffer.alloc(13);
	ihdr.writeUInt32BE(width, 0);
	ihdr.writeUInt32BE(height, 4);
	ihdr[8] = 8; // bit depth
	ihdr[9] = 2; // color type RGB
	return Buffer.concat([
		Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
		pngChunk("IHDR", ihdr),
		pngChunk("IDAT", zlib.deflateSync(raw, { level: 6 })),
		pngChunk("IEND", Buffer.alloc(0)),
	]);
}

export const BLUE_YELLOW_PIXEL = (x) => (x < 48 ? [30, 60, 220] : [240, 210, 30]);

/** Proveedor Ollama live para los tests gated. */
export const liveProvider = (model) => ({
	provider: "ollama",
	model,
	baseUrl: liveOllamaBaseUrl(),
	temperature: 0.2,
	num_ctx: 8192,
	maxTokens: 512,
});

/**
 * Búsqueda web falsa para offline: resultados fijos y registro de queries.
 */
export function fakeWebSearch(results = null) {
	const calls = [];
	const fn = async (options = {}) => {
		calls.push(String(options.query || ""));
		const rows = typeof results === "function" ? results(options) : (results ?? [
			{ title: "Resultado de prueba", url: "https://example.com/test", snippet: "Dato verificable de prueba: 2850 metros." },
		]);
		return { ok: rows.length > 0, query: options.query, source: "fake", results: rows, errors: [] };
	};
	fn.calls = calls;
	return fn;
}

/**
 * Memoria offline para sesiones de test: SIN auto-embeddings. Con la memoria
 * por defecto, AgentSession lee la config global del host y puede intentar un
 * embed por turno contra un endpoint inalcanzable (medido: ~10,5 s por turno
 * porque el fetch de embeddings no tiene timeout — ver informe, hallazgo H1).
 */
export const offlineMemory = () => ({ mode: "lexical", autoEmbeddings: false, embeddings: {} });

/** askAgentFn falso para AgentSession: guarda prompts y responde fijo. */
export function fakeAskAgentFn(answer = "Respuesta de prueba") {
	const calls = [];
	const fn = async (options = {}) => {
		calls.push(options);
		return {
			text: typeof answer === "function" ? answer(options) : answer,
			toolExecutions: [],
			usage: { prompt_tokens: 100, completion_tokens: 10, total_tokens: 110, context: { used_tokens: 110, limit_tokens: null, used_percent: null, estimated: false } },
			injectedContextChars: 0,
			injectedContext: {},
			media: { strategy: "fallback", processed: [], warnings: [] },
			documents: [],
			webResults: [],
			usedWeb: false,
		};
	};
	fn.calls = calls;
	return fn;
}

export { assert };
