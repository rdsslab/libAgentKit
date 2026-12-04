/**
 * Shared provider primitives.
 *
 * This module was extracted from the old `src/ia.js` monolith. It contains the
 * provider-agnostic constants and helpers used by every adapter: presets,
 * message/content normalisation, streaming collectors, usage normalisation and
 * the tool-call intent parsers. It has no dependency on a specific provider
 * SDK, so it can be imported by any adapter without pulling the others in.
 */

import { detectHiddenReasoning } from "../utils/runtime-profile.js";

export const DEFAULT_CLIENT_NAME = "agentkit-runtime";
export const DEFAULT_CLIENT_VERSION = "1.0.0";
export const DEFAULT_TIMEOUT = 60000;
export const DEFAULT_MAX_TOOL_ROUNDS = 6;
export const DEFAULT_PLACEHOLDER_API_KEY = "agentkit-local";
export const DEFAULT_PROVIDER = "openai-compatible";
export const DEFAULT_ANTHROPIC_MAX_TOKENS = 1024;
export const DEFAULT_GEMINI_MODEL = "gemini-2.5-flash";


export const BUILTIN_PROVIDER_PRESETS = {
	openai: {
		provider: "openai",
		clientType: "openai-compatible",
	},
	"openai-compatible": {
		provider: "openai-compatible",
		clientType: "openai-compatible",
	},
	azure: {
		provider: "azure-openai",
		clientType: "azure-openai",
	},
	"azure-openai": {
		provider: "azure-openai",
		clientType: "azure-openai",
	},
	ollama: {
		provider: "ollama",
		clientType: "openai-compatible",
		baseUrl: "http://localhost:11434",
		apiKey: DEFAULT_PLACEHOLDER_API_KEY,
	},
	anthropic: {
		provider: "anthropic",
		clientType: "anthropic",
	},
	claude: {
		provider: "anthropic",
		clientType: "anthropic",
	},
	google: {
		provider: "google-gemini",
		clientType: "google-genai",
	},
	gemini: {
		provider: "google-gemini",
		clientType: "google-genai",
		model: DEFAULT_GEMINI_MODEL,
	},
	"google-gemini": {
		provider: "google-gemini",
		clientType: "google-genai",
		model: DEFAULT_GEMINI_MODEL,
	},
	openrouter: {
		provider: "openrouter",
		clientType: "openai-compatible",
		baseUrl: "https://openrouter.ai/api/v1",
	},
	deepseek: {
		provider: "deepseek",
		clientType: "openai-compatible",
		baseUrl: "https://api.deepseek.com/v1",
	},
	groq: {
		provider: "groq",
		clientType: "openai-compatible",
		baseUrl: "https://api.groq.com/openai/v1",
	},
	mistral: {
		provider: "mistral",
		clientType: "openai-compatible",
		baseUrl: "https://api.mistral.ai/v1",
	},
	xai: {
		provider: "xai",
		clientType: "openai-compatible",
		baseUrl: "https://api.x.ai/v1",
	},
};

/** Built-in provider defaults keyed by provider name. @type {Readonly<Record<string, object>>} */
export const AI_PROVIDER_PRESETS = Object.freeze({
	...BUILTIN_PROVIDER_PRESETS,
});

export const providerAdapterFactories = new Map();

export const isPlainObject = (value) => {
	return value != null && typeof value === "object" && !Array.isArray(value);
};

export const normalizeArray = (value) => {
	if (value == null) {
		return [];
	}

	return Array.isArray(value) ? value : [value];
};

export const normalizeProviderKey = (value) => {
	if (typeof value !== "string") {
		return undefined;
	}

	const normalized = value
		.trim()
		.toLowerCase()
		.replace(/[^a-z0-9]+/g, "-")
		.replace(/^-+|-+$/g, "");

	return normalized || undefined;
};

export const toContentText = (value) => {
	if (typeof value === "string") {
		return value;
	}

	if (Array.isArray(value)) {
		return value
			.map((item) => {
				if (typeof item === "string") {
					return item;
				}

				if (typeof item?.text === "string") {
					return item.text;
				}

				if (typeof item?.content === "string") {
					return item.content;
				}

				return JSON.stringify(item);
			})
			.join("\n")
			.trim();
	}

	if (value == null) {
		return "";
	}

	if (typeof value === "object") {
		return JSON.stringify(value);
	}

	return String(value);
};

export const safeJsonParse = (value, fallbackValue = {}) => {
	if (typeof value !== "string") {
		return value;
	}

	const trimmed = value.trim();
	if (!trimmed) {
		return fallbackValue;
	}

	try {
		return JSON.parse(trimmed);
	} catch (error) {
		return fallbackValue;
	}
};

export const splitSseEvents = (text) => {
	if (typeof text !== "string" || text.trim() === "") {
		return [];
	}

	return text
		.split(/\r?\n\r?\n/g)
		.map((chunk) => chunk.trim())
		.filter(Boolean);
};

export const parseSsePayloads = (text) => {
	const events = splitSseEvents(text);
	const payloads = [];

	for (const eventText of events) {
		const dataLines = eventText
			.split(/\r?\n/g)
			.filter((line) => line.startsWith("data:"))
			.map((line) => line.slice(5).trimStart())
			.filter(Boolean);

		if (dataLines.length === 0) {
			continue;
		}

		const payload = safeJsonParse(dataLines.join("\n"), null);
		if (payload) {
			payloads.push(payload);
		}
	}

	return payloads;
};

export const normalizeHeadersObject = (headers) => {
	if (!isPlainObject(headers)) {
		return undefined;
	}

	const normalized = {};
	for (const [key, value] of Object.entries(headers)) {
		if (value == null) {
			continue;
		}

		normalized[key] = String(value);
	}

	return Object.keys(normalized).length > 0 ? normalized : undefined;
};

export const normalizeDefaultQueryObject = (query) => {
	if (!isPlainObject(query)) {
		return undefined;
	}

	const normalized = {};
	for (const [key, value] of Object.entries(query)) {
		if (value == null) {
			continue;
		}

		normalized[key] = String(value);
	}

	return Object.keys(normalized).length > 0 ? normalized : undefined;
};

export const normalizeToolSchema = (schema) => {
	if (isPlainObject(schema)) {
		return schema;
	}

	return {
		type: "object",
		properties: {},
		additionalProperties: true,
	};
};

export const stableStringify = (value) => {
	if (Array.isArray(value)) {
		return `[${value.map((item) => stableStringify(item)).join(",")}]`;
	}

	if (isPlainObject(value)) {
		return `{${Object.keys(value).sort().map((key) => `${JSON.stringify(key)}:${stableStringify(value[key])}`).join(",")}}`;
	}

	return JSON.stringify(value);
};

export const buildToolCallFingerprint = (toolIdentity, toolArguments) => {
	let identity = String(toolIdentity || "").trim();

	if (isPlainObject(toolIdentity)) {
		const server = String(
			toolIdentity.serverName
			?? toolIdentity.server
			?? (toolIdentity.local ? "local" : "unknown"),
		).trim();
		const name = String(
			toolIdentity.alias
			?? toolIdentity.toolName
			?? toolIdentity.name
			?? "",
		).trim();
		identity = `${server}::${name}`;
	}

	return `${identity}::${stableStringify(toolArguments ?? {})}`;
};

export const normalizeOpenAIBaseUrl = (baseUrl, { preservePath = false } = {}) => {
	if (typeof baseUrl !== "string" || baseUrl.trim() === "") {
		return undefined;
	}

	const trimmed = baseUrl.trim().replace(/\/+$/, "");
	if (preservePath) {
		return trimmed;
	}

	return trimmed.endsWith("/v1") ? trimmed : `${trimmed}/v1`;
};

export const resolveResponseTimeoutMs = (providerConfig = {}) => {
	const value = Number(
		providerConfig.responseTimeout
		?? providerConfig.response_timeout
		?? providerConfig.responseTimeoutMs
		?? providerConfig.response_timeout_ms
		?? providerConfig.runTimeout
		?? providerConfig.run_timeout,
	);

	return Number.isFinite(value) && value > 0 ? value : undefined;
};

export const createAbortError = (message) => {
	const error = new Error(message);
	error.name = "AbortError";
	return error;
};

export const createExecutionSignal = (signal, timeoutMs) => {
	const signals = [];

	if (signal) {
		signals.push(signal);
	}

	if (Number.isFinite(timeoutMs) && timeoutMs > 0) {
		signals.push(AbortSignal.timeout(timeoutMs));
	}

	if (signals.length === 0) {
		return undefined;
	}

	if (signals.length === 1) {
		return signals[0];
	}

	if (typeof AbortSignal.any === "function") {
		return AbortSignal.any(signals);
	}

	const controller = new AbortController();
	const abortWithReason = (reason) => {
		if (!controller.signal.aborted) {
			controller.abort(reason);
		}
	};

	for (const currentSignal of signals) {
		if (currentSignal.aborted) {
			abortWithReason(currentSignal.reason);
			break;
		}

		currentSignal.addEventListener("abort", () => abortWithReason(currentSignal.reason), { once: true });
	}

	return controller.signal;
};

export const runWithAbortSignal = async (run, { signal, timeoutMessage } = {}) => {
	if (!signal) {
		return run();
	}

	if (signal.aborted) {
		throw signal.reason instanceof Error
			? signal.reason
			: createAbortError(timeoutMessage || "The AI request was aborted.");
	}

	return await new Promise((resolve, reject) => {
		const handleAbort = () => {
			reject(
				signal.reason instanceof Error
					? signal.reason
					: createAbortError(timeoutMessage || "The AI request was aborted."),
			);
		};

		signal.addEventListener("abort", handleAbort, { once: true });

		Promise.resolve()
			.then(run)
			.then((value) => {
				signal.removeEventListener("abort", handleAbort);
				resolve(value);
			})
			.catch((error) => {
				signal.removeEventListener("abort", handleAbort);
				reject(error);
			});
	});
};

/** Optional streaming observers are best-effort and never change the response. */
export const emitTextDelta = (onTextDelta, delta, meta = {}) => {
	if (typeof onTextDelta !== "function" || typeof delta !== "string" || delta.length === 0) {
		return false;
	}
	try {
		onTextDelta(delta, meta);
		return true;
	} catch {
		return false;
	}
};

/**
 * Provider reasoning events (OpenAI `reasoning_content`, Anthropic
 * `thinking_delta`, Gemini thought parts) are best-effort observers. A UI that
 * only wants a spinner can keep using `onTextDelta`; a UI that wants the real
 * reasoning text receives it through `onThinking(delta, meta)`.
 */
export const emitThinking = (onThinking, delta, meta = {}) => {
	if (typeof onThinking !== "function" || typeof delta !== "string" || delta.length === 0) {
		return false;
	}
	try {
		onThinking(delta, meta);
		return true;
	} catch {
		return false;
	}
};

export const shouldFallbackStreaming = (error, emitted, signal) => {
	if (emitted) return false;
	if (signal?.aborted) return false;
	return error?.name !== "AbortError";
};

/** Rebuilds the plain completion shape from an OpenAI-compatible SSE stream. */
export const collectOpenAIStream = async (stream, onTextDelta, meta = {}, onThinking) => {
	let text = "";
	let usage;
	let emitted = false;
	let finishReason = null;
	const calls = new Map();

	for await (const chunk of stream) {
		if (chunk?.usage) usage = chunk.usage;
		if (chunk?.choices?.[0]?.finish_reason) finishReason = chunk.choices[0].finish_reason;
		const delta = chunk?.choices?.[0]?.delta;
		if (typeof delta?.content === "string" && delta.content.length > 0) {
			text += delta.content;
			emitted = emitTextDelta(onTextDelta, delta.content, meta) || emitted;
		}
		const reasoning = delta?.reasoning_content ?? delta?.reasoning;
		if (typeof reasoning === "string" && reasoning.length > 0) {
			emitThinking(onThinking, reasoning, meta);
		}
		for (const call of delta?.tool_calls || []) {
			const index = Number(call.index ?? 0);
			const current = calls.get(index) || { id: "", type: "function", function: { name: "", arguments: "" } };
			if (call.id) current.id = call.id;
			if (call.type) current.type = call.type;
			// H5 (docs/AUDIT_2026-12.md): algunos servidores reenvían el nombre
			// COMPLETO en cada chunk; concatenar producía "web_searchweb_search".
			// Asignar es correcto tanto si el nombre llega entero como si llega
			// fragmentado en el primer chunk (los siguientes vienen sin nombre).
			if (call.function?.name) current.function.name = call.function.name;
			if (call.function?.arguments) current.function.arguments += call.function.arguments;
			calls.set(index, current);
		}
	}

	const toolCalls = [...calls.values()];
	return {
		completion: {
			choices: [{
				index: 0,
				message: {
					role: "assistant",
					content: text,
					tool_calls: toolCalls.length > 0 ? toolCalls : undefined,
				},
				finish_reason: finishReason ?? (toolCalls.length > 0 ? "tool_calls" : "stop"),
			}],
			usage,
		},
		emitted,
	};
};

/** Rebuilds an Anthropic message from its streaming events. */
export const collectAnthropicStream = async (stream, onTextDelta, meta = {}, onThinking) => {
	const content = [];
	let usage;
	let emitted = false;

	for await (const event of stream) {
		if (event?.type === "message_start" && event.message?.usage) {
			usage = event.message.usage;
		}
		if (event?.type === "content_block_start" && event.content_block) {
			content[event.index ?? content.length] = {
				...event.content_block,
				...(event.content_block.type === "tool_use" ? { input: undefined } : {}),
			};
		}
		if (event?.type === "content_block_delta") {
			const block = content[event.index ?? 0];
			if (event.delta?.type === "text_delta") {
				const text = event.delta.text || "";
				if (block?.type === "text") block.text = `${block.text || ""}${text}`;
				emitted = emitTextDelta(onTextDelta, text, meta) || emitted;
			}
			if (event.delta?.type === "thinking_delta") {
				const reasoning = event.delta.thinking ?? event.delta.text ?? "";
				if (block?.type === "thinking") block.thinking = `${block.thinking || ""}${reasoning}`;
				emitThinking(onThinking, reasoning, meta);
			}
			if (event.delta?.type === "input_json_delta" && block?.type === "tool_use") {
				block.partialJson = `${block.partialJson || ""}${event.delta.partial_json || ""}`;
			}
		}
		if (event?.type === "message_delta" && event.usage) {
			usage = { ...(usage || {}), ...event.usage };
		}
	}

	for (const block of content) {
		if (block?.type === "tool_use" && typeof block.partialJson === "string") {
			try {
				block.input = JSON.parse(block.partialJson);
			} catch {
				block.input = {};
			}
			delete block.partialJson;
		}
	}

	return { response: { content, usage }, emitted };
};

export const getGeminiChunkText = (chunk) => {
	try {
		return typeof chunk?.text === "string" ? chunk.text : "";
	} catch {
		return "";
	}
};

/** Gemini marks reasoning parts with `thought: true` in the response candidates. */
export const getGeminiThoughtText = (payload) => {
	try {
		const parts = payload?.candidates?.[0]?.content?.parts;
		if (!Array.isArray(parts)) return "";
		return parts
			.filter((part) => part?.thought === true && typeof part.text === "string")
			.map((part) => part.text)
			.join("");
	} catch {
		return "";
	}
};

/** Rebuilds a Gemini response from `generateContentStream()` chunks. */
export const collectGeminiStream = async (stream, onTextDelta, meta = {}, onThinking) => {
	let text = "";
	let emitted = false;
	const functionCalls = [];

	for await (const chunk of stream) {
		const thought = getGeminiThoughtText(chunk);
		if (thought) emitThinking(onThinking, thought, meta);
		const part = getGeminiChunkText(chunk);
		if (part) {
			text += part;
			emitted = emitTextDelta(onTextDelta, part, meta) || emitted;
		}
		if (Array.isArray(chunk?.functionCalls)) functionCalls.push(...chunk.functionCalls);
	}

	return { response: { text, functionCalls }, emitted };
};

export const sanitizeToolNamePart = (value, fallbackValue) => {
	const sanitized = String(value || fallbackValue)
		.trim()
		.toLowerCase()
		.replace(/[^a-z0-9_]+/g, "_")
		.replace(/^_+|_+$/g, "");

	return sanitized || fallbackValue;
};

export const isLikelyMutatingTool = (tool) => {
	const text = [tool?.name, tool?.title, tool?.description]
		.filter((value) => typeof value === "string" && value.trim() !== "")
		.join(" ")
		.toLowerCase();

	return /(create|update|upsert|delete|remove|insert|patch|write|set)/.test(text);
};

export const buildToolUsageGuidance = (toolEntries) => {
	if (!Array.isArray(toolEntries) || toolEntries.length === 0) {
		return null;
	}

	const byServer = new Map();

	for (const toolEntry of toolEntries) {
		const key = `${toolEntry.serverName}::${toolEntry.serverUrl}`;
		if (!byServer.has(key)) {
			byServer.set(key, {
				serverName: toolEntry.serverName,
				serverUrl: toolEntry.serverUrl,
				readOnly: [],
				mutating: [],
			});
		}

		const bucket = byServer.get(key);
		if (isLikelyMutatingTool(toolEntry)) {
			bucket.mutating.push(toolEntry.toolName);
		} else {
			bucket.readOnly.push(toolEntry.toolName);
		}
	}

	const lines = [
		"Rules for tool usage:",
		"- Use tools only when they provide real data or perform an action that is necessary to answer.",
		"- After a tool returns useful data, answer the user with that result instead of calling the same tool again.",
		"- If you can answer correctly with general knowledge and do not need external data, answer directly without using tools.",
		"- If the request is informational or read-only, prefer read-only tools.",
		"- Do not repeat the same tool call with the same arguments unless the previous result was empty, incomplete, or failed.",
		"- Use state-changing tools only when the user explicitly asks to create, update, delete, or change something.",
		"- If a tool fails validation or does not fit the context, try a more appropriate tool before responding.",
		"- Base the decision on each tool's name, description, and input schema.",
		"- Never respond with JSON that merely describes a tool call; either execute the tool for real or provide the final answer to the user.",
		"Available tool sources:",
	];

	for (const server of byServer.values()) {
		lines.push(`- ${server.serverName}:`);
		if (server.serverUrl) {
			lines.push(`  URL: ${server.serverUrl}`);
		}
		lines.push(`  Read-only: ${server.readOnly.join(", ") || "none"}`);
		lines.push(`  Mutating: ${server.mutating.join(", ") || "none"}`);
	}

	return lines.join("\n");
};


export const toFiniteNumber = (value) => {
	const n = Number(value);
	return Number.isFinite(n) ? n : null;
};

export const estimateTokensFromText = (text) => {
	try {
		const s = typeof text === "string" ? text : JSON.stringify(text ?? "");
		if (!s) return 0;
		// Rough approximation (~4 chars/token), explicitly marked as estimated when used.
		return Math.max(1, Math.ceil(s.length / 4));
	} catch {
		return null;
	}
};

export const STREAM_PREVIEW_CHARS = 512;

/** Collects emitted text without changing the observer's contract. */
export const createStreamedTextCollector = (observer) => {
	const chunks = [];
	let chars = 0;
	return {
		emit(delta, meta) {
			if (typeof delta === "string" && delta.length > 0) {
				chunks.push(delta);
				chars += delta.length;
			}
			emitTextDelta(observer, delta, meta);
		},
		snapshot({ finishReason = null, error = null } = {}) {
			if (typeof observer !== "function") return undefined;
			return {
				chars,
				preview: chunks.join("").slice(0, STREAM_PREVIEW_CHARS),
				truncatedBy: finishReason === "length" ? "tokens" : (error ? "transport" : null),
			};
		},
		attachToError(error) {
			if (!error || typeof error !== "object") return;
			try {
				error.streamedOutput = this.snapshot({ error });
			} catch {
				// Observability must never replace the original transport error.
			}
		},
	};
};

export const buildRuntimeDiagnostics = (profile, signals) => {
	const observed = detectHiddenReasoning(signals);
	const resolvedProfile = observed
		? { ...profile, hiddenReasoning: true, source: "observed", reason: observed.reason }
		: profile;
	return {
		runtimeProfile: resolvedProfile,
		runtimeSignals: {
			chars: signals.chars,
			chunks: signals.chunks,
			detected: observed ? observed.hiddenReasoning : null,
		},
		reasoning: observed ? { chars: signals.chars, chunks: signals.chunks } : null,
	};
};

export const nsToMs = (value) => (value != null && Number.isFinite(value) && value > 0
	? Number((value / 1e6).toFixed(2))
	: null);

export const normalizeUsagePayload = (rawUsage, { response, timingMs, messages, contextLimit } = {}) => {
	const usageObj = isPlainObject(rawUsage) ? rawUsage : (isPlainObject(response?.usage) ? response.usage : {});
	const prompt = toFiniteNumber(usageObj.prompt_tokens ?? usageObj.input_tokens ?? usageObj.prompt_eval_count ?? response?.prompt_eval_count);
	const completion = toFiniteNumber(usageObj.completion_tokens ?? usageObj.output_tokens ?? usageObj.eval_count ?? response?.eval_count);
	let total = toFiniteNumber(usageObj.total_tokens ?? usageObj.totalTokens);
	if (total == null && (prompt != null || completion != null)) {
		total = (prompt || 0) + (completion || 0);
	}

	const evalDurationNs = toFiniteNumber(response?.eval_duration ?? usageObj.eval_duration);
	const promptEvalDurationNs = toFiniteNumber(response?.prompt_eval_duration ?? usageObj.prompt_eval_duration);
	const loadDurationNs = toFiniteNumber(response?.load_duration ?? usageObj.load_duration);
	let tokensPerSecond = null;
	if (completion != null && evalDurationNs && evalDurationNs > 0) {
		tokensPerSecond = completion / (evalDurationNs / 1e9);
	} else if (completion != null && toFiniteNumber(timingMs) && toFiniteNumber(timingMs) > 0) {
		// Fallback observed rate for providers that don't expose eval durations (e.g. OpenAI-compatible).
		tokensPerSecond = completion / (toFiniteNumber(timingMs) / 1000);
	}

	let usedTokens = total;
	let estimated = false;
	if (usedTokens == null && Array.isArray(messages)) {
		const est = estimateTokensFromText(messages);
		if (est != null) {
			usedTokens = est;
			estimated = true;
		}
	}

	const limit = toFiniteNumber(contextLimit);
	const usedPercent = (usedTokens != null && limit && limit > 0) ? (usedTokens / limit) * 100 : null;

	return {
		prompt_tokens: prompt,
		completion_tokens: completion,
		total_tokens: total,
		tokens_per_second: tokensPerSecond != null ? Number(tokensPerSecond.toFixed(2)) : null,
		timing_ms: toFiniteNumber(timingMs),
		// Native Ollama durations are nanoseconds. Keeping them in milliseconds
		// separates model load, prompt evaluation and actual generation.
		timing: {
			loadDurationMs: nsToMs(loadDurationNs),
			promptEvalDurationMs: nsToMs(promptEvalDurationNs),
			evalDurationMs: nsToMs(evalDurationNs),
		},
		context: {
			used_tokens: usedTokens,
			limit_tokens: limit,
			used_percent: usedPercent != null ? Number(usedPercent.toFixed(2)) : null,
			estimated,
		},
	};
};

/**
 * H6: los adapters Anthropic y Gemini producían un envelope sin usage; con
 * esto los tres proveedores comparten la misma forma de diagnóstico.
 */
export const normalizeAnthropicUsage = (response, { timingMs, messages, contextLimit } = {}) => {
	const rawUsage = isPlainObject(response?.usage) ? response.usage : {};
	return normalizeUsagePayload({
		prompt_tokens: rawUsage.input_tokens,
		completion_tokens: rawUsage.output_tokens,
	}, {
		timingMs,
		messages,
		contextLimit,
	});
};

export const normalizeGeminiUsage = (response, { timingMs, messages, contextLimit } = {}) => {
	const meta = isPlainObject(response?.usageMetadata) ? response.usageMetadata : {};
	return normalizeUsagePayload({
		prompt_tokens: meta.promptTokenCount,
		completion_tokens: meta.candidatesTokenCount,
		total_tokens: meta.totalTokenCount,
	}, {
		timingMs,
		messages,
		contextLimit,
	});
};

export const mergeUsageSamples = (samples = []) => {
	const valid = samples.filter(Boolean);
	if (!valid.length) return null;
	const sum = (key) => {
		let total = 0;
		let seen = false;
		for (const sample of valid) {
			const value = toFiniteNumber(sample[key]);
			if (value != null) { total += value; seen = true; }
		}
		return seen ? total : null;
	};
	const prompt = sum('prompt_tokens');
	const completion = sum('completion_tokens');
	let total = sum('total_tokens');
	if (total == null && (prompt != null || completion != null)) total = (prompt || 0) + (completion || 0);

	// Use last sample for rate/context context; rates per-round vary.
	const last = valid[valid.length - 1];
	const usedTokens = total != null ? total : (last?.context?.used_tokens ?? null);
	const limit = last?.context?.limit_tokens ?? null;
	const usedPercent = (usedTokens != null && limit && limit > 0) ? (usedTokens / limit) * 100 : (last?.context?.used_percent ?? null);
	const sumTiming = (key) => {
		let totalMs = 0;
		let seen = false;
		for (const sample of valid) {
			const value = toFiniteNumber(sample?.timing?.[key]);
			if (value != null) { totalMs += value; seen = true; }
		}
		return seen ? Number(totalMs.toFixed(2)) : null;
	};

	return {
		prompt_tokens: prompt,
		completion_tokens: completion,
		total_tokens: total,
		tokens_per_second: last?.tokens_per_second ?? null,
		timing_ms: sum('timing_ms'),
		timing: {
			loadDurationMs: sumTiming('loadDurationMs'),
			promptEvalDurationMs: sumTiming('promptEvalDurationMs'),
			evalDurationMs: sumTiming('evalDurationMs'),
		},
		context: {
			used_tokens: usedTokens,
			limit_tokens: limit,
			used_percent: usedPercent != null ? Number(usedPercent.toFixed(2)) : null,
			estimated: valid.some((sample) => sample?.context?.estimated),
		},
		rounds: valid.length,
	};
};


export const normalizePromptMessages = (prompts) => {
	const values = normalizeArray(prompts);
	const messages = [];

	for (const item of values) {
		if (typeof item === "string") {
			messages.push({ role: "user", content: item });
			continue;
		}

		if (!isPlainObject(item) || typeof item.role !== "string") {
			continue;
		}

		// H16: conservar `tool_call_id` (mensajes tool) y `tool_calls`
		// (assistant) de historiales crudos; perderlos invalidaba el payload
		// de OpenAI cuando el host reenviaba su historial tal cual.
		messages.push({
			role: item.role,
			content: item.content ?? "",
			name: item.name,
			...(item.tool_call_id != null ? { tool_call_id: item.tool_call_id } : {}),
			...(Array.isArray(item.tool_calls) && item.tool_calls.length ? { tool_calls: item.tool_calls } : {}),
		});
	}

	return messages;
};

export const normalizeMessageContentToString = (value) => {
	return toContentText(value).trim();
};

export const DATA_URL_PATTERN = /^data:([^;,]+)?(?:;charset=[^;,]+)?(;base64)?,([\s\S]*)$/i;

export const isDataUrlValue = (value) => typeof value === "string" && /^data:/i.test(value.trim());

export const parseDataUrlValue = (value) => {
	const match = String(value || "").trim().match(DATA_URL_PATTERN);
	if (!match) {
		return null;
	}

	const isBase64 = Boolean(match[2]);
	const payload = match[3] || "";
	let base64 = payload;

	if (!isBase64) {
		try {
			base64 = Buffer.from(decodeURIComponent(payload), "utf8").toString("base64");
		} catch (error) {
			base64 = Buffer.from(payload, "utf8").toString("base64");
		}
	}

	return {
		mimeType: (match[1] || "application/octet-stream").trim(),
		base64: base64.replace(/\s+/g, ""),
	};
};

export const isLikelyBase64 = (value) => typeof value === "string"
	&& value.replace(/\s+/g, "").length >= 16
	&& /^[A-Za-z0-9+/=]+$/.test(value.replace(/\s+/g, ""));

/**
 * Normalises one image-ish value into `{ mimeType, base64 }` or `{ mimeType, url }`.
 * Accepts data URLs, http(s) URLs, Buffers, base64 strings and provider-native
 * shapes (OpenAI image_url, Anthropic image+source, Gemini inlineData).
 */
export const normalizeImageDescriptor = (value, fallbackMimeType = "image/jpeg") => {
	if (value == null) {
		return null;
	}

	if (typeof Buffer !== "undefined" && Buffer.isBuffer(value)) {
		return { mimeType: fallbackMimeType, base64: value.toString("base64") };
	}

	if (value instanceof Uint8Array) {
		return { mimeType: fallbackMimeType, base64: Buffer.from(value).toString("base64") };
	}

	if (typeof value === "string") {
		const trimmed = value.trim();
		if (!trimmed) {
			return null;
		}
		if (isDataUrlValue(trimmed)) {
			const parsed = parseDataUrlValue(trimmed);
			return parsed ? { mimeType: parsed.mimeType, base64: parsed.base64 } : null;
		}
		if (/^https?:\/\//i.test(trimmed)) {
			return { mimeType: fallbackMimeType, url: trimmed };
		}
		if (isLikelyBase64(trimmed)) {
			return { mimeType: fallbackMimeType, base64: trimmed.replace(/\s+/g, "") };
		}
		return null;
	}

	if (!isPlainObject(value)) {
		return null;
	}

	const mimeType = String(
		value.mimeType
		?? value.mime_type
		?? value.mediaType
		?? value.media_type
		?? fallbackMimeType,
	).trim() || fallbackMimeType;

	if (isPlainObject(value.source)) {
		if (value.source.type === "base64" && isLikelyBase64(value.source.data)) {
			return {
				mimeType: String(value.source.media_type ?? value.source.mimeType ?? mimeType),
				base64: value.source.data.replace(/\s+/g, ""),
			};
		}
		if (value.source.type === "url" && typeof value.source.url === "string") {
			return normalizeImageDescriptor(value.source.url, mimeType);
		}
	}

	if (isPlainObject(value.inlineData)) {
		const inline = value.inlineData;
		if (isLikelyBase64(inline.data)) {
			return {
				mimeType: String(inline.mimeType ?? inline.mime_type ?? mimeType),
				base64: inline.data.replace(/\s+/g, ""),
			};
		}
	}

	if (isPlainObject(value.image_url)) {
		return normalizeImageDescriptor(value.image_url.url ?? value.image_url, mimeType);
	}

	if (typeof value.image_url === "string") {
		return normalizeImageDescriptor(value.image_url, mimeType);
	}

	if (typeof value.url === "string") {
		return normalizeImageDescriptor(value.url, mimeType);
	}

	if (typeof value.dataUrl === "string") {
		return normalizeImageDescriptor(value.dataUrl, mimeType);
	}

	if (typeof value.base64 === "string") {
		return { mimeType, base64: value.base64.replace(/\s+/g, "") };
	}

	if (typeof value.data === "string") {
		return normalizeImageDescriptor(value.data, mimeType);
	}

	if (typeof Buffer !== "undefined" && Buffer.isBuffer(value.data)) {
		return { mimeType, base64: value.data.toString("base64") };
	}

	if (value.data instanceof Uint8Array) {
		return { mimeType, base64: Buffer.from(value.data).toString("base64") };
	}

	if (typeof value.image === "string") {
		return normalizeImageDescriptor(value.image, mimeType);
	}

	return null;
};

/**
 * Splits a message content into text, images, audio and video. Content may be a
 * string, an array of parts or a provider-native object (OpenAI image_url /
 * input_audio, Anthropic image+source, Gemini inlineData).
 */
export const normalizeContentParts = (content) => {
	const textParts = [];
	const images = [];
	const audio = [];
	const video = [];

	const collectMedia = (part, kind) => {
		let value = part;
		if (kind === "audio" && isPlainObject(part.input_audio)) {
			const format = String(part.input_audio.format || "wav").replace(/^\./, "");
			value = {
				mimeType: `audio/${format}`,
				base64: part.input_audio.data,
			};
		} else if (isPlainObject(part.inlineData)) {
			value = part.inlineData;
		} else if (isPlainObject(part.source)) {
			value = {
				mimeType: part.source.media_type ?? part.source.mimeType,
				base64: part.source.data,
				url: part.source.url,
			};
		}

		const descriptor = normalizeImageDescriptor(value, kind === "audio" ? "audio/wav" : "video/mp4");
		if (descriptor) {
			(kind === "audio" ? audio : video).push(descriptor);
		}
	};

	const isMediaMime = (mimeType, kind) => String(mimeType || "").toLowerCase().startsWith(`${kind}/`);

	const collect = (part) => {
		if (part == null) {
			return;
		}

		if (typeof part === "string") {
			textParts.push(part);
			return;
		}

		if (!isPlainObject(part)) {
			return;
		}

		const type = String(part.type || "").toLowerCase();

		if (type === "text" || type === "input_text" || type === "output_text") {
			if (typeof part.text === "string") {
				textParts.push(part.text);
			} else if (typeof part.content === "string") {
				textParts.push(part.content);
			}
			return;
		}

		if (type === "image" || type === "image_url" || type === "input_image" || type === "image_base64") {
			const image = normalizeImageDescriptor(part);
			if (image) {
				images.push(image);
			}
			return;
		}

		if (type === "audio" || type === "input_audio" || type === "inputAudio") {
			collectMedia(part, "audio");
			return;
		}

		if (type === "video" || type === "input_video" || type === "inputVideo") {
			collectMedia(part, "video");
			return;
		}

		if (isPlainObject(part.inlineData)) {
			const mimeType = part.inlineData.mimeType ?? part.inlineData.mime_type;
			if (isMediaMime(mimeType, "audio")) {
				collectMedia(part, "audio");
			} else if (isMediaMime(mimeType, "video")) {
				collectMedia(part, "video");
			} else {
				const image = normalizeImageDescriptor(part);
				if (image) images.push(image);
			}
			return;
		}

		if (isPlainObject(part.source) || isPlainObject(part.image_url) || part.image || part.dataUrl) {
			const mediaType = part.source?.media_type ?? part.source?.mimeType;
			if (isMediaMime(mediaType, "audio")) {
				collectMedia(part, "audio");
			} else if (isMediaMime(mediaType, "video")) {
				collectMedia(part, "video");
			} else {
				const image = normalizeImageDescriptor(part);
				if (image) images.push(image);
			}
			return;
		}

		if (typeof part.text === "string") {
			textParts.push(part.text);
			return;
		}

		if (typeof part.content === "string") {
			textParts.push(part.content);
		}
	};

	if (Array.isArray(content)) {
		content.forEach(collect);
	} else {
		collect(content);
	}

	return {
		text: textParts.join("\n").trim(),
		images,
		audio,
		video,
	};
};

export const imageDescriptorToDataUrl = (image) => {
	if (!image) {
		return undefined;
	}
	if (image.url) {
		return image.url;
	}
	return `data:${image.mimeType || "image/jpeg"};base64,${image.base64}`;
};

export const normalizeImagesOption = (images) => {
	if (images == null) {
		return [];
	}

	return normalizeArray(images)
		.map((image) => normalizeImageDescriptor(image))
		.filter(Boolean);
};

export const normalizeMediaOption = (values, kind) => {
	if (values == null) {
		return [];
	}

	const fallbackMimeType = kind === "audio" ? "audio/wav" : "video/mp4";
	return normalizeArray(values)
		.map((value) => normalizeImageDescriptor(value, fallbackMimeType))
		.filter(Boolean);
};

/**
 * Portable media part shared by every adapter. Each adapter then decides how to
 * serialise it (OpenAI `input_audio`, Gemini `inlineData`, etc.).
 */
export const toMediaPart = (kind, descriptor) => ({
	type: kind,
	mimeType: descriptor.mimeType || (kind === "audio" ? "audio/wav" : "video/mp4"),
	...(descriptor.url ? { url: descriptor.url } : { base64: descriptor.base64 }),
});

/**
 * Appends top-level `images`, `audio` and `video` to the last user message (or
 * a new user message). Messages keep their portable shape; each adapter
 * converts it to its own API. Media already present in the message is kept.
 */
export const appendMediaToMessages = (messages, { images, audio, video } = {}) => {
	const normalizedImages = normalizeImagesOption(images);
	const normalizedAudio = normalizeMediaOption(audio, "audio");
	const normalizedVideo = normalizeMediaOption(video, "video");

	if (!normalizedImages.length && !normalizedAudio.length && !normalizedVideo.length) {
		return messages;
	}

	const output = messages.map((message) => ({ ...message }));
	let targetIndex = -1;

	for (let index = output.length - 1; index >= 0; index -= 1) {
		if (output[index].role === "user") {
			targetIndex = index;
			break;
		}
	}

	if (targetIndex < 0) {
		targetIndex = output.length;
		output.push({ role: "user", content: "" });
	}

	const target = output[targetIndex];
	const parts = normalizeContentParts(target.content);
	const contentParts = [];

	if (parts.text) {
		contentParts.push({ type: "text", text: parts.text });
	}

	for (const image of [...parts.images, ...normalizedImages]) {
		contentParts.push(toMediaPart("image", image));
	}
	for (const item of [...parts.audio, ...normalizedAudio]) {
		contentParts.push(toMediaPart("audio", item));
	}
	for (const item of [...parts.video, ...normalizedVideo]) {
		contentParts.push(toMediaPart("video", item));
	}

	output[targetIndex] = { ...target, content: contentParts };

	return output;
};

export const splitSystemMessages = (messages, extraSystemText) => {
	const systemParts = [];
	const nonSystemMessages = [];

	if (typeof extraSystemText === "string" && extraSystemText.trim() !== "") {
		systemParts.push(extraSystemText.trim());
	}

	for (const message of messages) {
		if (message.role === "system") {
			const text = normalizeMessageContentToString(message.content);
			if (text) {
				systemParts.push(text);
			}
			continue;
		}

		nonSystemMessages.push(message);
	}

	return {
		systemText: systemParts.join("\n\n").trim() || undefined,
		messages: nonSystemMessages,
	};
};

export const extractAssistantToolParameters = (value) => {
	if (!isPlainObject(value)) {
		return {};
	}

	if (isPlainObject(value.parameters)) {
		return value.parameters;
	}

	if (isPlainObject(value.arguments)) {
		return value.arguments;
	}

	if (isPlainObject(value.args)) {
		return value.args;
	}

	return {};
};

export const parseTaggedJsonToolIntent = (content) => {
	if (typeof content !== "string" || content.trim() === "") {
		return null;
	}

	const taggedBlocks = Array.from(
		content.matchAll(/<([a-z0-9_:-]+)>\s*([\s\S]*?)\s*<\/\1>/gi),
	);

	for (let index = taggedBlocks.length - 1; index >= 0; index -= 1) {
		const blockContent = taggedBlocks[index]?.[2]?.trim();
		const blockParsed = safeJsonParse(blockContent, null);

		if (isPlainObject(blockParsed) && typeof blockParsed.name === "string") {
			return {
				name: blockParsed.name,
				parameters: extractAssistantToolParameters(blockParsed),
			};
		}
	}

	return null;
};

export const parseAssistantToolIntent = (content) => {
	if (typeof content !== "string") {
		return null;
	}

	const parsed = safeJsonParse(content, null);
	if (!isPlainObject(parsed) || typeof parsed.name !== "string") {
		const taggedIntent = parseTaggedJsonToolIntent(content);
		if (taggedIntent) {
			return taggedIntent;
		}

		const fencedBlocks = Array.from(
			content.matchAll(/```(?:json|javascript|js|python)?\s*([\s\S]*?)```/gi),
		);

		for (let index = fencedBlocks.length - 1; index >= 0; index -= 1) {
			const blockContent = fencedBlocks[index]?.[1]?.trim();
			const blockParsed = safeJsonParse(blockContent, null);

			if (isPlainObject(blockParsed) && typeof blockParsed.name === "string") {
				return {
					name: blockParsed.name,
					parameters: extractAssistantToolParameters(blockParsed),
				};
			}
		}

		return null;
	}

	return {
		name: parsed.name,
		parameters: extractAssistantToolParameters(parsed),
	};
};

export const isLikelyToolCatalogDump = (content, availableTools = []) => {
	if (typeof content !== "string" || content.trim() === "") {
		return false;
	}

	const normalizedContent = content.toLowerCase();
	const hasCatalogMarker = normalizedContent.includes("<tools>")
		|| normalizedContent.includes('"type": "function"')
		|| normalizedContent.includes('"type":"function"');

	if (!hasCatalogMarker) {
		return false;
	}

	const availableNames = normalizeArray(availableTools)
		.map((tool) => tool?.function?.name)
		.filter((name) => typeof name === "string" && name.trim() !== "");

	if (availableNames.length === 0) {
		return false;
	}

	return availableNames.some((name) => content.includes(name));
};

export const getRequiredToolParameters = (toolEntry) => {
	return Array.isArray(toolEntry?.inputSchema?.required)
		? toolEntry.inputSchema.required.filter((value) => typeof value === "string" && value.trim() !== "")
		: [];
};

export const getToolSchemaProperties = (toolEntry) => {
	return isPlainObject(toolEntry?.inputSchema?.properties)
		? toolEntry.inputSchema.properties
		: {};
};

export const extractLastUserMessageText = (messages = []) => {
	for (let index = messages.length - 1; index >= 0; index -= 1) {
		const message = messages[index];
		if (message?.role !== "user") {
			continue;
		}

		const text = normalizeMessageContentToString(message.content);
		if (text) {
			return text;
		}
	}

	return "";
};

export const extractFirstUrl = (text) => {
	if (typeof text !== "string") {
		return undefined;
	}

	const match = text.match(/https?:\/\/[^\s)"']+/i);
	return match?.[0];
};

export const inferAutomaticReadOnlyToolCall = ({ toolEntries = [], messages = [], promptText: preferredPromptText, round = 0 } = {}) => {
	const promptText = typeof preferredPromptText === "string" && preferredPromptText.trim() !== ""
		? preferredPromptText.trim()
		: extractLastUserMessageText(messages);
	if (!promptText) {
		return null;
	}

	const normalizedPrompt = promptText.toLowerCase();
	const promptUrl = extractFirstUrl(promptText);
	const candidates = [];

	for (const toolEntry of normalizeArray(toolEntries)) {
		if (!toolEntry || isLikelyMutatingTool(toolEntry)) {
			continue;
		}

		const required = getRequiredToolParameters(toolEntry);
		const properties = getToolSchemaProperties(toolEntry);
		const descriptor = [toolEntry.toolName, toolEntry.title, toolEntry.description]
			.filter((value) => typeof value === "string" && value.trim() !== "")
			.join(" ")
			.toLowerCase();

		let argumentsValue;
		let score = 0;

		const queryOnlyShape = required.every((name) => ["query", "numResults", "maxResults"].includes(name))
			&& Object.prototype.hasOwnProperty.call(properties, "query");
		if (queryOnlyShape) {
			argumentsValue = {
				query: promptText,
			};

			if (Object.prototype.hasOwnProperty.call(properties, "numResults")) {
				argumentsValue.numResults = 5;
			}

			if (Object.prototype.hasOwnProperty.call(properties, "maxResults")) {
				argumentsValue.maxResults = 5;
			}

			score += 3;
			if (/(busca|buscar|search|find|internet|web|who is|quien es|lookup|investiga)/.test(normalizedPrompt)) {
				score += 3;
			}
			if (/(search|find|lookup|web)/.test(descriptor)) {
				score += 2;
			}
		}

		const singleUrlShape = promptUrl
			&& required.every((name) => ["url", "urls", "maxCharacters"].includes(name))
			&& (
				Object.prototype.hasOwnProperty.call(properties, "url")
				|| Object.prototype.hasOwnProperty.call(properties, "urls")
			);
		if (!argumentsValue && singleUrlShape) {
			argumentsValue = Object.prototype.hasOwnProperty.call(properties, "urls")
				? { urls: [promptUrl] }
				: { url: promptUrl };

			if (Object.prototype.hasOwnProperty.call(properties, "maxCharacters")) {
				argumentsValue.maxCharacters = 3000;
			}

			score += 3;
			if (/(fetch|read|url|webpage|page)/.test(descriptor)) {
				score += 2;
			}
		}

		if (!argumentsValue || score <= 0) {
			continue;
		}

		candidates.push({
			toolEntry,
			arguments: argumentsValue,
			score,
		});
	}

	if (candidates.length === 0) {
		return null;
	}

	candidates.sort((left, right) => right.score - left.score);
	if (candidates.length > 1 && candidates[0].score === candidates[1].score) {
		return null;
	}

	return {
		id: `automatic_tool_fallback_${round + 1}`,
		name: candidates[0].toolEntry.alias,
		arguments: candidates[0].arguments,
	};
};

export const LOW_CONFIDENCE_WEB_PATTERNS = [
	/website\s+is\s+for\s+sale/i,
	/domain\s+(?:is\s+)?for\s+sale/i,
	/buy\s+this\s+domain/i,
	/search\s+resources\s+and\s+information/i,
	/related\s+searches/i,
	/domain\s+parking/i,
	/this\s+domain\s+may\s+be\s+for\s+sale/i,
	/parkingcrew/i,
	/sedo/i,
	/afternic/i,
];

export const looksLikeLowConfidenceWebText = (text) => {
	if (typeof text !== "string" || text.trim() === "") {
		return false;
	}

	return LOW_CONFIDENCE_WEB_PATTERNS.some((pattern) => pattern.test(text));
};

export const hasSuccessfulToolExecution = (executionLog = []) => {
	return normalizeArray(executionLog).some((execution) => execution && execution.isError !== true);
};

export const inferLowConfidenceReadOnlyRetryToolCall = ({ toolEntries = [], messages = [], promptText: preferredPromptText, round = 0 } = {}) => {
	const promptText = typeof preferredPromptText === "string" && preferredPromptText.trim() !== ""
		? preferredPromptText.trim()
		: extractLastUserMessageText(messages);
	if (!promptText) {
		return null;
	}

	return inferAutomaticReadOnlyToolCall({
		toolEntries,
		messages: [{
			role: "user",
			content: [
				promptText,
				"Prioriza fuentes oficiales o perfiles verificables.",
				"Ignora dominios en venta, paginas de parking, directorios SEO y resultados ambiguos.",
			].join(" "),
		}],
		round,
	});
};

export const isAzureOpenAIConfig = (providerConfig = {}) => {
	const providerKey = normalizeProviderKey(
		providerConfig.provider
		?? providerConfig.modelProvider
		?? providerConfig.name
		?? providerConfig.vendor,
	) ?? "";
	const baseUrl = String(providerConfig.baseUrl ?? providerConfig.baseURL ?? "")
		.trim()
		.toLowerCase();

	return providerKey === "azure"
		|| providerKey === "azure-openai"
		|| providerKey === "azure_openai"
		|| baseUrl.includes(".openai.azure.com")
		|| baseUrl.includes(".cognitiveservices.azure.com/openai");
};

export const resolveProviderConfig = (providerConfig = {}) => {
	if (!isPlainObject(providerConfig)) {
		throw new Error("AI provider configuration is required.");
	}

	const providerKey = normalizeProviderKey(
		providerConfig.provider
		?? providerConfig.modelProvider
		?? providerConfig.name
		?? providerConfig.vendor,
	) ?? DEFAULT_PROVIDER;

	const preset = BUILTIN_PROVIDER_PRESETS[providerKey] ?? BUILTIN_PROVIDER_PRESETS[DEFAULT_PROVIDER];
	const merged = {
		...preset,
		...providerConfig,
	};

	if (merged.provider == null) {
		merged.provider = merged.modelProvider ?? providerKey;
	}

	if (merged.modelProvider == null) {
		merged.modelProvider = merged.provider ?? providerKey;
	}

	if (merged.baseUrl == null && merged.baseURL == null && typeof preset?.baseUrl === "string") {
		merged.baseUrl = preset.baseUrl;
	}

	if (merged.apiKey == null && merged.api_key == null && typeof preset?.apiKey === "string") {
		merged.apiKey = preset.apiKey;
	}

	if (merged.model == null && typeof preset?.model === "string") {
		merged.model = preset.model;
	}

	return {
		...merged,
		providerKey,
		clientType: merged.clientType
			?? preset?.clientType
			?? (isAzureOpenAIConfig(merged) ? "azure-openai" : "openai-compatible"),
	};
};
