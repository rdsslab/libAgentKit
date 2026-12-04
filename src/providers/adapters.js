/**
 * Provider adapters.
 *
 * Extracted from the old `src/ia.js` monolith. Every adapter implements the
 * same `BaseProviderAdapter` contract (chat completion, streaming, tool calls,
 * usage), so `askIAWithProviderMCP()` can treat OpenAI-compatible, Ollama
 * native, Anthropic and Google GenAI providers uniformly.
 */

import OpenAI, { AzureOpenAI } from "openai";
import Anthropic from "@anthropic-ai/sdk";
import {
	createPartFromFunctionCall,
	createPartFromFunctionResponse,
	FunctionCallingConfigMode,
	GoogleGenAI,
} from "@google/genai";

import {
	resolveRuntimeDefaults,
	resolveRuntimeProfile,
} from "../utils/runtime-profile.js";
import {
	DEFAULT_ANTHROPIC_MAX_TOKENS,
	DEFAULT_GEMINI_MODEL,
	DEFAULT_MAX_TOOL_ROUNDS,
	DEFAULT_PLACEHOLDER_API_KEY,
	DEFAULT_PROVIDER,
	DEFAULT_TIMEOUT,
	appendMediaToMessages,
	buildRuntimeDiagnostics,
	collectAnthropicStream,
	collectGeminiStream,
	collectOpenAIStream,
	createExecutionSignal,
	createStreamedTextCollector,
	extractLastUserMessageText,
	getGeminiThoughtText,
	hasSuccessfulToolExecution,
	imageDescriptorToDataUrl,
	inferAutomaticReadOnlyToolCall,
	inferLowConfidenceReadOnlyRetryToolCall,
	isAzureOpenAIConfig,
	isLikelyToolCatalogDump,
	isPlainObject,
	looksLikeLowConfidenceWebText,
	mergeUsageSamples,
	normalizeAnthropicUsage,
	normalizeArray,
	normalizeContentParts,
	normalizeDefaultQueryObject,
	normalizeGeminiUsage,
	normalizeHeadersObject,
	normalizeMessageContentToString,
	normalizeOpenAIBaseUrl,
	normalizePromptMessages,
	normalizeToolSchema,
	normalizeUsagePayload,
	parseAssistantToolIntent,
	resolveProviderConfig,
	resolveResponseTimeoutMs,
	runWithAbortSignal,
	safeJsonParse,
	shouldFallbackStreaming,
	splitSystemMessages,
	toFiniteNumber,
} from "./core.js";

export const MEDIA_REQUEST_TIMEOUT_MS = 240000;

export class BaseProviderAdapter {
	constructor(providerConfig) {
		this.providerConfig = resolveProviderConfig(providerConfig);
		this.responseTimeoutMs = resolveResponseTimeoutMs(this.providerConfig);
		const explicitSdkTimeout = toFiniteNumber(this.providerConfig.timeout);
		// Un único knob: responseTimeout gana; si no, `timeout`; si no, 60 s.
		this.sdkTimeoutMs = this.responseTimeoutMs ?? (explicitSdkTimeout && explicitSdkTimeout > 0 ? explicitSdkTimeout : DEFAULT_TIMEOUT);
	}

	/**
	 * Techo efectivo para ESTE turno. La media amplifica el default SOLO
	 * cuando el host no fijó un `responseTimeout` explícito.
	 */
	effectiveTimeoutMs({ mediaCount = 0 } = {}) {
		const base = this.responseTimeoutMs ?? this.sdkTimeoutMs;
		if (mediaCount > 0 && this.responseTimeoutMs == null) {
			return Math.max(base, MEDIA_REQUEST_TIMEOUT_MS);
		}
		return base;
	}

	buildDiagnostics(includeDiagnostics, result) {
		if (!includeDiagnostics) {
			return result.text;
		}

		return result;
	}

	createRequestSignal(signal, { mediaCount = 0 } = {}) {
		return createExecutionSignal(signal, this.effectiveTimeoutMs({ mediaCount }));
	}

	getTimeoutMessage({ mediaCount = 0 } = {}) {
		const timeout = this.effectiveTimeoutMs({ mediaCount });
		if (timeout) {
			return `The AI response timed out after ${timeout}ms.`;
		}

		return "The AI request was aborted.";
	}

	async runProviderRequest(run, { signal, mediaCount = 0 } = {}) {
		const requestSignal = this.createRequestSignal(signal, { mediaCount });

		return runWithAbortSignal(run, {
			signal: requestSignal,
			timeoutMessage: this.getTimeoutMessage({ mediaCount }),
		});
	}
}

/** OpenAI's `input_audio` only accepts wav/mp3; anything else is sent as wav. */
export const audioFormatFromMime = (mimeType) => {
	const value = String(mimeType || "").toLowerCase();
	return value.includes("mpeg") || value.includes("mp3") ? "mp3" : "wav";
};

export const toOpenAIMessages = (messages) => messages.map((message) => {
	if (message.role === "tool") {
		return message;
	}

	const parts = normalizeContentParts(message.content);
	const hasMedia = parts.images.length || parts.audio.length || parts.video.length;

	if (!hasMedia) {
		return {
			...message,
			content: parts.text,
		};
	}

	const content = [];

	if (parts.text) {
		content.push({ type: "text", text: parts.text });
	}

	for (const image of parts.images) {
		content.push({
			type: "image_url",
			image_url: { url: imageDescriptorToDataUrl(image) },
		});
	}

	for (const audio of parts.audio) {
		if (audio.base64) {
			content.push({
				type: "input_audio",
				input_audio: {
					data: audio.base64,
					format: audioFormatFromMime(audio.mimeType),
				},
			});
		}
	}

	// OpenAI-compatible chat completions have no `input_video` part. Video is
	// only forwarded by adapters that declare it in providerSupportedMedia().
	return {
		...message,
		content,
	};
});

export class OpenAICompatibleAdapter extends BaseProviderAdapter {
	constructor(providerConfig) {
		super(providerConfig);

		if (typeof this.providerConfig.model !== "string" || this.providerConfig.model.trim() === "") {
			throw new Error("AI provider configuration requires a non-empty `model`.");
		}

		const isAzure = this.providerConfig.clientType === "azure-openai" || isAzureOpenAIConfig(this.providerConfig);
		const baseURL = normalizeOpenAIBaseUrl(this.providerConfig.baseUrl ?? this.providerConfig.baseURL, {
			preservePath: isAzure,
		});
		const timeout = Number(this.providerConfig.timeout ?? DEFAULT_TIMEOUT);
		const azureApiKey = this.providerConfig.azureApiKey ?? this.providerConfig.azure_api_key;
		const apiVersion = this.providerConfig.apiVersion
			?? this.providerConfig.api_version
			?? this.providerConfig["api-version"];
		const apiKey = this.providerConfig.apiKey
			?? this.providerConfig.api_key
			?? azureApiKey
			?? (baseURL ? DEFAULT_PLACEHOLDER_API_KEY : undefined);

		if (!apiKey) {
			throw new Error("AI provider configuration requires `apiKey` or `baseUrl`/`baseURL`.");
		}

		const defaultHeaders = normalizeHeadersObject(this.providerConfig.headers);
		const defaultQuery = normalizeDefaultQueryObject(this.providerConfig.defaultQuery ?? this.providerConfig.default_query);

		// The platform installs JSDOM globals (`window`, `document`, `self`) so
		// JS handlers can use browser libraries. The OpenAI SDK then concludes it is
		// running in a browser and refuses to start, which broke MCP calls from
		// handlers and bot workers. This code only ever runs server-side, so the
		// browser guard is explicitly disabled.
		const dangerouslyAllowBrowser = true;

		this.client = isAzure
			? new AzureOpenAI({
				apiKey,
				apiVersion,
				baseURL,
				// H17: el timeout del SDK sigue al knob unificado (responseTimeout).
				timeout: this.sdkTimeoutMs,
				defaultHeaders,
				defaultQuery,
				organization: this.providerConfig.organization,
				project: this.providerConfig.project,
				dangerouslyAllowBrowser,
			})
			: new OpenAI({
				apiKey,
				baseURL,
				timeout: this.sdkTimeoutMs,
				defaultHeaders,
				defaultQuery,
				organization: this.providerConfig.organization,
				project: this.providerConfig.project,
				dangerouslyAllowBrowser,
			});

		this.model = this.providerConfig.model.trim();
		this.temperature = this._clamp(this.providerConfig.temperature, 0, 2, 0.7);
		this.maxTokens = this.providerConfig.maxTokens ?? this.providerConfig.max_tokens;
		this.topP = this._clamp(this.providerConfig.topP ?? this.providerConfig.top_p, 0, 1, 0.9);
		this.topK = this._clamp(Math.floor(this.providerConfig.topK ?? this.providerConfig.top_k ?? 0), 1, 100, 40);
		this.repeatPenalty = this._clamp(this.providerConfig.repeatPenalty ?? this.providerConfig.repeat_penalty, 1, 2, 1.1);
		this.seed = this.providerConfig.seed;
		this.toolChoice = this.providerConfig.toolChoice ?? this.providerConfig.tool_choice;
		this.provider = this.providerConfig.modelProvider ?? this.providerConfig.provider ?? (isAzure ? "azure-openai" : DEFAULT_PROVIDER);
		// Ollama's OpenAI-compatible endpoint rejects top_k / repeat_penalty /
		// options.num_ctx. They are accepted in config but only sent when the
		// caller explicitly opts into a server that supports them.
		this.sendNativeProviderParams = this.providerConfig.sendNativeProviderParams === true
			|| this.providerConfig.nativeProviderParams === true;
		this.runtimeProfile = resolveRuntimeProfile(this.providerConfig);
	}

	/**
	 * Construye el cuerpo de la petición. Los parámetros específicos de Ollama
	 * (top_k, repeat_penalty, options.num_ctx) NO se envían por defecto.
	 * `num_ctx` sigue usándose como límite para métricas/compactación.
	 */
	buildCompletionRequest(messages, tools = [], taskType) {
		const request = {
			model: this.model,
			temperature: this.temperature,
			max_tokens: this.maxTokens,
			top_p: this.topP,
			seed: this.seed,
			messages: toOpenAIMessages(messages),
			tools: tools.length > 0 ? tools : undefined,
			tool_choice: tools.length > 0 ? this.toolChoice : undefined,
		};

		if (this.sendNativeProviderParams) {
			request.top_k = this.topK;
			request.repeat_penalty = this.repeatPenalty;
			const numCtx = Number(this.providerConfig.num_ctx);
			if (Number.isFinite(numCtx) && numCtx > 0) {
				request.options = { num_ctx: numCtx };
			}
		}

		return request;
	}

	/**
	 * Clampa un valor numérico entre min y max, devolviendo default si es NaN o null.
	 */
	_clamp(value, min, max, defaultValue) {
		const n = Number(value);
		if (!Number.isFinite(n)) return defaultValue;
		return Math.min(Math.max(n, min), max);
	}

	async run({ prompts, images, audio, video, runtime, maxToolRounds = DEFAULT_MAX_TOOL_ROUNDS, includeDiagnostics = false, signal, onTextDelta, onThinking, taskType, runtimeProfile, runtimeSignals } = {}) {
		const messages = appendMediaToMessages(normalizePromptMessages(prompts), { images, audio, video });
		const profile = isPlainObject(runtimeProfile) ? runtimeProfile : this.runtimeProfile;
		this.runtimeProfile = profile;
		const reasoningSignals = {
			chars: Math.max(0, Number(runtimeSignals?.chars) || 0),
			chunks: Math.max(0, Number(runtimeSignals?.chunks) || 0),
		};
		const observeThinking = (delta) => {
			if (typeof delta === "string" && delta.length > 0) {
				reasoningSignals.chars += delta.length;
				reasoningSignals.chunks += 1;
			}
		};
		const thinkingObserver = typeof onThinking === "function"
			? (delta, meta) => {
				observeThinking(delta);
				onThinking(delta, meta);
			}
			: observeThinking;

		if (messages.length === 0) {
			throw new Error("At least one prompt/message is required.");
		}

		const originalUserPromptText = extractLastUserMessageText(messages);

		const toolGuidance = runtime.getToolUsageGuidance();
		if (toolGuidance) {
			// Some chat templates (MiniCPM) return empty content when they receive two
			// system messages, so merge the guidance into the leading system message.
			const leading = messages[0];
			if (leading?.role === "system" && typeof leading.content === "string") {
				messages[0] = { ...leading, content: `${leading.content}\n\n${toolGuidance}` };
			} else {
				messages.unshift({ role: "system", content: toolGuidance });
			}
		}

		const roundsLimit = Number.isFinite(Number(maxToolRounds))
			? Math.max(1, Number(maxToolRounds))
			: DEFAULT_MAX_TOOL_ROUNDS;
		const tools = runtime.getOpenAITools();
		let toolCatalogRetryUsed = false;
		let automaticToolFallbackUsed = false;
		let lowConfidenceWebRetryUsed = false;
		const usageSamples = [];
		const streamCollector = createStreamedTextCollector(onTextDelta);
		let lastFinishReason = null;
		const contextLimit = toFiniteNumber(
			this.providerConfig.contextLength
			?? this.providerConfig.context_length
			?? this.providerConfig.num_ctx
			?? this.providerConfig.maxContextTokens,
		);

		for (let round = 0; round < roundsLimit; round += 1) {
			// H17: los turnos con imágenes/audio/video reciben un techo mayor por
			// defecto (la evaluación en CPU supera los 60 s).
			const mediaCount = images.length + audio.length + video.length
				+ messages.reduce((count, message) => {
					const parts = normalizeContentParts(message.content);
					return count + parts.images.length + parts.audio.length + parts.video.length;
				}, 0);
			const requestSignal = this.createRequestSignal(signal, { mediaCount });
			const completionRequest = this.buildCompletionRequest(messages, tools, taskType);

			const requestStartedAt = Date.now();
			const effectiveTimeout = this.effectiveTimeoutMs({ mediaCount });
			const requestOptions = requestSignal
				? { signal: requestSignal, timeout: effectiveTimeout }
				: (effectiveTimeout ? { timeout: effectiveTimeout } : undefined);
			const meta = { provider: this.provider, model: this.model, round: round + 1 };
			let streamEmitted = false;
			let completion;
			if (typeof onTextDelta !== "function" && typeof onThinking !== "function") {
				completion = await this.runProviderRequest(
					() => this.client.chat.completions.create(completionRequest, requestOptions),
					{ signal, mediaCount },
				);
			} else {
				try {
					const stream = await this.runProviderRequest(
						() => this.client.chat.completions.create({
							...completionRequest,
							stream: true,
							stream_options: { include_usage: true },
						}, requestOptions),
						{ signal, mediaCount },
					);
					const collected = await collectOpenAIStream(stream, (delta, eventMeta) => {
						if (typeof delta === "string" && delta.length > 0) streamEmitted = true;
						streamCollector.emit(delta, eventMeta);
					}, meta, thinkingObserver);
					completion = collected.completion;
				} catch (error) {
					if (!shouldFallbackStreaming(error, streamEmitted, signal)) {
						streamCollector.attachToError(error);
						throw error;
					}
					// Some OpenAI-compatible servers advertise but do not implement
					// SSE. Retry once without streaming, as if no observer existed.
					completion = await this.runProviderRequest(
						() => this.client.chat.completions.create(completionRequest, requestOptions),
						{ signal, mediaCount },
					);
				}
			}
			usageSamples.push(normalizeUsagePayload(completion?.usage, {
				response: completion,
				timingMs: Date.now() - requestStartedAt,
				messages,
				contextLimit,
			}));
			lastFinishReason = completion?.choices?.[0]?.finish_reason ?? null;

			const assistantMessage = completion?.choices?.[0]?.message;
			const nonStreamReasoning = assistantMessage?.reasoning_content ?? assistantMessage?.reasoning;
			if (typeof nonStreamReasoning === "string" && nonStreamReasoning.length > 0) {
				thinkingObserver(nonStreamReasoning, meta);
			}
			if (!assistantMessage) {
				throw new Error("The AI service returned a completion without message.");
			}

			let assistantText = normalizeMessageContentToString(assistantMessage.content);
			const assistantHasToolCalls = Array.isArray(assistantMessage.tool_calls)
				&& assistantMessage.tool_calls.length > 0;

			// Retry automático con temperatura reducida si la respuesta está vacía
			// o es demasiado corta. Si ya hay tool calls, el texto suele estar
			// vacío por diseño: reintentar duplicaba la petición (y podía repetir
			// la herramienta) antes de ejecutarla.
			if (
				round < roundsLimit - 1 &&
				!assistantHasToolCalls &&
				(!assistantText || assistantText.trim().length < 10)
			) {
				// temperature=0 es una configuración válida y debe conservarse.
				const retryTemperature = this.temperature > 0
					? Math.max(0, this.temperature * 0.5)
					: 0;
				const retryRequest = {
					...completionRequest,
					temperature: retryTemperature,
					max_tokens: this.maxTokens,
				};
				const retryStartedAt = Date.now();
				const retryCompletion = await this.runProviderRequest(
					() => this.client.chat.completions.create(retryRequest, requestOptions),
					{ signal },
				);
				const retryMessage = retryCompletion?.choices?.[0]?.message;
				if (retryMessage) {
					const retryText = normalizeMessageContentToString(retryMessage.content);
					if (retryText && retryText.trim().length >= 10) {
						usageSamples.push(normalizeUsagePayload(retryCompletion?.usage, {
							response: retryCompletion,
							timingMs: Date.now() - retryStartedAt,
							messages,
							contextLimit,
						}));
						// Conservar los tool calls originales: un reintento por texto
						// vacío no debe descartar una llamada a herramienta válida.
						assistantMessage.content = retryText;
						if (!assistantMessage.tool_calls && retryMessage.tool_calls) {
							assistantMessage.tool_calls = retryMessage.tool_calls;
						}
						assistantText = retryText;
						// No hacer `continue`: el flujo normal registrará el mensaje
						// y procesará los tool calls.
					}
				}
			}

			const explicitToolCalls = Array.isArray(assistantMessage.tool_calls)
				? assistantMessage.tool_calls
				: [];
			const syntheticToolIntent = explicitToolCalls.length === 0
				? parseAssistantToolIntent(normalizeMessageContentToString(assistantMessage.content))
				: null;
			const toolCalls = explicitToolCalls.length > 0
				? explicitToolCalls.map((toolCall) => ({
					id: toolCall.id,
					name: toolCall?.function?.name,
					arguments: toolCall?.function?.arguments,
				}))
				: syntheticToolIntent
					? [{
						id: `synthetic_tool_call_${round + 1}`,
						name: syntheticToolIntent.name,
						arguments: syntheticToolIntent.parameters,
					}]
					: [];

			if (toolCalls.length > 0 && syntheticToolIntent && explicitToolCalls.length === 0) {
				messages.push({
					role: "assistant",
					content: assistantMessage.content ?? "",
					tool_calls: toolCalls.map((toolCall) => ({
						id: toolCall.id,
						type: "function",
						function: {
							name: toolCall.name,
							arguments: typeof toolCall.arguments === "string"
								? toolCall.arguments
								: JSON.stringify(toolCall.arguments ?? {}),
						},
					})),
				});
			} else {
				messages.push({
					role: "assistant",
					content: assistantMessage.content ?? "",
					tool_calls: assistantMessage.tool_calls,
				});
			}

			if (toolCalls.length === 0) {
				const assistantText = normalizeMessageContentToString(assistantMessage.content);
				const assistantLooksLikeToolCatalog = isLikelyToolCatalogDump(assistantText, tools);
				const assistantLooksLowConfidence = hasSuccessfulToolExecution(runtime.executionLog)
					&& looksLikeLowConfidenceWebText(assistantText);

				if (
					tools.length > 0
					&& round < roundsLimit - 1
					&& !toolCatalogRetryUsed
					&& assistantLooksLikeToolCatalog
				) {
					toolCatalogRetryUsed = true;
					messages.push({
						role: "user",
						content: [
							"You described the available tools instead of using one.",
							"Do not enumerate or explain tools.",
							"If external information is needed, call exactly one relevant tool now.",
							"If no tool is needed, answer directly in plain text.",
						].join(" "),
					});
					continue;
				}

				if (
					tools.length > 0
					&& round < roundsLimit - 1
					&& !automaticToolFallbackUsed
					&& (assistantLooksLikeToolCatalog || toolCatalogRetryUsed)
				) {
					const automaticToolCall = inferAutomaticReadOnlyToolCall({
						toolEntries: runtime.toolEntries,
						messages,
						promptText: originalUserPromptText,
						round,
					});

					if (automaticToolCall) {
						automaticToolFallbackUsed = true;
						const executions = await runtime.executeToolCalls([automaticToolCall]);

						for (const execution of executions) {
							messages.push({
								role: "tool",
								tool_call_id: execution.callId,
								content: [
									"Automatic read-only tool fallback executed because the assistant described tools instead of calling one directly.",
									"Use this result to answer the user and do not describe the tool catalog again.",
									execution.textResult || JSON.stringify(execution.rawResult),
								].join("\n\n"),
							});
						}

						continue;
					}
				}

				if (
					tools.length > 0
					&& round < roundsLimit - 1
					&& !lowConfidenceWebRetryUsed
					&& assistantLooksLowConfidence
				) {
					lowConfidenceWebRetryUsed = true;
					const retryToolCall = inferLowConfidenceReadOnlyRetryToolCall({
						toolEntries: runtime.toolEntries,
						messages,
						promptText: originalUserPromptText,
						round,
					});

					if (retryToolCall) {
						const executions = await runtime.executeToolCalls([retryToolCall]);

						for (const execution of executions) {
							messages.push({
								role: "tool",
								tool_call_id: execution.callId,
								content: [
									"Automatic read-only tool retry executed because the previous answer looked grounded on low-confidence web results.",
									"Ignore parked domains, domain-sale pages, SEO placeholders, and ambiguous pages.",
									"Answer only with information supported by clearly relevant sources. If the evidence stays weak, say that you could not verify it reliably.",
									execution.textResult || JSON.stringify(execution.rawResult),
								].join("\n\n"),
							});
						}

						continue;
					}

					messages.push({
						role: "user",
						content: [
							"Your previous answer appears to rely on low-confidence or low-quality web results.",
							"Ignore parked domains, domain-sale pages, SEO placeholders, and unrelated pages.",
							"If you cannot verify the answer from reliable evidence already available, say so clearly.",
						].join(" "),
					});
					continue;
				}

				return this.buildDiagnostics(includeDiagnostics, {
					text: assistantText,
					provider: this.provider,
					model: this.model,
					messages,
					toolExecutions: runtime.executionLog,
					mcpServers: runtime.getDiagnosticsServers(),
					assistantDumpedToolCatalog: toolCatalogRetryUsed && assistantLooksLikeToolCatalog,
					automaticToolFallbackUsed,
					lowConfidenceWebRetryUsed,
					usage: mergeUsageSamples(usageSamples),
					streamedOutput: streamCollector.snapshot({ finishReason: lastFinishReason }),
					...buildRuntimeDiagnostics(profile, reasoningSignals),
				});
			}

			const executions = await runtime.executeToolCalls(toolCalls);

			for (const execution of executions) {
				const toolMessageContent = execution.isError
					? `Tool execution failed. Choose a different tool or fix the arguments before trying again.\n\n${execution.textResult || JSON.stringify(execution.rawResult)}`
					: execution.deduplicated
						? `This tool call was skipped because it repeated a previous successful call with the same arguments. Use the existing result to answer the user unless you need different arguments.\n\n${execution.textResult || JSON.stringify(execution.rawResult)}`
					: `Tool execution succeeded. Use this result to answer the user. Do not repeat the same tool call with the same arguments unless you truly need different data.\n\n${execution.textResult || JSON.stringify(execution.rawResult)}`;

				messages.push({
					role: "tool",
					tool_call_id: execution.callId,
					content: toolMessageContent,
				});
			}

			if (runtime.shouldStopAfterToolSuccess(executions)) {
				return this.buildDiagnostics(includeDiagnostics, {
					text: executions
						.filter((execution) => !execution.isError)
						.map((execution) => execution.textResult)
						.filter(Boolean)
						.join("\n\n"),
					provider: this.provider,
					model: this.model,
					messages,
					toolExecutions: runtime.executionLog,
					mcpServers: runtime.getDiagnosticsServers(),
					stoppedAfterToolSuccess: true,
					usage: mergeUsageSamples(usageSamples),
					streamedOutput: streamCollector.snapshot({ finishReason: lastFinishReason }),
					...buildRuntimeDiagnostics(profile, reasoningSignals),
				});
			}
		}

		return this.buildDiagnostics(includeDiagnostics, {
			text: `The AI did not finish after ${roundsLimit} tool rounds.`,
			provider: this.provider,
			model: this.model,
			messages,
			toolExecutions: runtime.executionLog,
			mcpServers: runtime.getDiagnosticsServers(),
			incomplete: true,
			reason: "max_tool_rounds_exceeded",
			usage: mergeUsageSamples(usageSamples),
			streamedOutput: streamCollector.snapshot({ finishReason: lastFinishReason }),
			...buildRuntimeDiagnostics(profile, reasoningSignals),
		});
	}
}

/**
 * Adapter nativo de Ollama (`/api/chat`).
 *
 * El endpoint `/v1/chat/completions` de Ollama ignora `options`, `top_k` y
 * `repeat_penalty`, así que `num_ctx` solo servía para métricas. Este adapter
 * habla el endpoint nativo, donde esas opciones SÍ cambian la ventana real.
 * Reutiliza el bucle de herramientas de `OpenAICompatibleAdapter` mediante un
 * cliente con la misma forma (`chat.completions.create`).
 */
export const normalizeOllamaBaseUrl = (value) => String(value || "http://localhost:11434")
	.trim()
	.replace(/\/+$/, "")
	.replace(/\/v1$/i, "");

export const parseNativeToolArguments = (value) => {
	if (isPlainObject(value)) return value;
	const parsed = safeJsonParse(value, {});
	return isPlainObject(parsed) ? parsed : {};
};

export const toNativeMessages = (messages = []) => {
	const toolNamesById = new Map();
	return messages.map((message) => {
		if (message.role === "tool") {
			return {
				role: "tool",
				content: normalizeMessageContentToString(message.content),
				tool_name: toolNamesById.get(message.tool_call_id) || "tool",
			};
		}

		const parts = normalizeContentParts(message.content);
		const images = (parts.images || [])
			.map((image) => {
				const url = String(imageDescriptorToDataUrl(image) || "");
				return url.startsWith("data:") ? url.slice(url.indexOf(",") + 1) : url;
			})
			.filter(Boolean);
		const native = { role: message.role, content: parts.text || "" };
		if (images.length) native.images = images;

		const calls = Array.isArray(message.tool_calls) ? message.tool_calls : [];
		if (calls.length) {
			native.tool_calls = calls.map((call) => {
				const name = call?.function?.name || call?.name || "tool";
				if (call?.id) toolNamesById.set(call.id, name);
				return {
					function: {
						name,
						arguments: parseNativeToolArguments(call?.function?.arguments),
					},
				};
			});
		}
		return native;
	});
};

export const toNativeTools = (tools = []) => tools.map((tool) => ({
	type: "function",
	function: {
		name: tool?.function?.name,
		description: tool?.function?.description,
		parameters: normalizeToolSchema(tool?.function?.parameters),
	},
}));

export const toNativeToolChoice = (toolChoice) => {
	if (toolChoice == null) return undefined;
	if (typeof toolChoice === "string") {
		const value = toolChoice.trim().toLowerCase();
		return ["auto", "none", "required"].includes(value) ? value : undefined;
	}
	if (isPlainObject(toolChoice)) {
		// Ollama admite "required" pero no forzar una función concreta.
		if (toolChoice.type === "function") return "required";
		const value = String(toolChoice.type || "").trim().toLowerCase();
		return ["auto", "none", "required"].includes(value) ? value : undefined;
	}
	return undefined;
};

export const normalizeNativeThink = (value) => {
	if (typeof value === "boolean") return value;
	if (typeof value === "number") return value !== 0;
	if (typeof value !== "string") return undefined;
	const normalized = value.trim().toLowerCase();
	if (["true", "1", "yes", "on"].includes(normalized)) return true;
	if (["false", "0", "no", "off"].includes(normalized)) return false;
	return undefined;
};

export const buildNativeOptions = (request = {}, providerConfig = {}) => {
	const options = {};
	const add = (key, value) => {
		const number = Number(value);
		if (Number.isFinite(number)) options[key] = number;
	};
	add("temperature", request.temperature);
	add("top_p", request.top_p);
	add("top_k", request.top_k);
	add("repeat_penalty", request.repeat_penalty);
	add("seed", request.seed);

	// The native endpoint only reads `num_predict` from `options`. The caller may
	// supply either the Ollama name or the OpenAI-compatible `max_tokens` name,
	// at request level (highest priority) or in the provider config.
	const numPredict = toFiniteNumber(
		request.num_predict
		?? request.max_tokens
		?? providerConfig.num_predict
		?? providerConfig.numPredict
		?? providerConfig.max_tokens
		?? providerConfig.maxTokens,
	);
	if (numPredict != null && (numPredict > 0 || numPredict === -1)) {
		options.num_predict = numPredict;
	}
	add("num_ctx", request.options?.num_ctx ?? providerConfig.num_ctx ?? providerConfig.numCtx);
	return Object.keys(options).length ? options : undefined;
};

export const buildNativeBody = (request = {}, providerConfig = {}) => {
	const body = {
		model: request.model,
		messages: toNativeMessages(request.messages),
		stream: Boolean(request.stream),
	};
	const options = buildNativeOptions(request, providerConfig);
	if (options) body.options = options;

	// `think` is a top-level field in /api/chat. Semantic runtime profiles are
	// mapped to it by OllamaNativeAdapter; explicit provider/request values win.
	const think = normalizeNativeThink(
		request.think
		?? request.options?.think
		?? providerConfig.think
		?? providerConfig.reasoning,
	);
	if (think !== undefined) body.think = think;

	if (Array.isArray(request.tools) && request.tools.length) body.tools = toNativeTools(request.tools);
	const choice = toNativeToolChoice(request.tool_choice);
	if (choice) body.tool_choice = choice;
	if (providerConfig.keep_alive != null) body.keep_alive = providerConfig.keep_alive;
	return body;
};

export const nativeUsage = (data = {}) => {
	const prompt = Number(data.prompt_eval_count) || 0;
	const completion = Number(data.eval_count) || 0;
	const durations = {};
	for (const key of ["load_duration", "prompt_eval_duration", "eval_duration"]) {
		const value = toFiniteNumber(data?.[key]);
		if (value != null) durations[key] = value;
	}
	return {
		prompt_tokens: prompt,
		completion_tokens: completion,
		total_tokens: prompt + completion,
		...durations,
	};
};

/**
 * Ollama reports why generation ended in `done_reason`. Preserve the one value
 * callers can act on (`length`: the answer was cut by num_predict and may be
 * resumable) as its OpenAI-compatible `finish_reason` instead of always saying
 * "stop". Tool calls keep their own sentinel when generation was not truncated.
 *
 * @param {object} [data] Raw Ollama response (or stream event).
 * @param {boolean} [hasToolCalls] Whether the message carried tool calls.
 * @returns {string} A finish_reason string.
 */
export const nativeFinishReason = (data = {}, hasToolCalls = false) => {
	if (String(data?.done_reason || "") === "length") return "length";
	return hasToolCalls ? "tool_calls" : "stop";
};

export const nativeCompletionFromResponse = (data = {}, model = "") => {
	const message = data?.message || {};
	const toolCalls = (Array.isArray(message.tool_calls) ? message.tool_calls : []).map((call, index) => ({
		id: call?.id || `call_native_${index + 1}`,
		type: "function",
		function: {
			name: call?.function?.name || call?.name || "tool",
			arguments: JSON.stringify(parseNativeToolArguments(call?.function?.arguments ?? call?.arguments)),
		},
	}));
	return {
		id: data?.id || `chatcmpl-native-${Date.now()}`,
		object: "chat.completion",
		model: data?.model || model,
		choices: [{
			index: 0,
			message: {
				role: "assistant",
				content: typeof message.content === "string" ? message.content : "",
				tool_calls: toolCalls.length ? toolCalls : undefined,
			},
			finish_reason: nativeFinishReason(data, toolCalls.length > 0),
		}],
		usage: nativeUsage(data),
	};
};

export const requestNativeChat = async ({ baseUrl, headers, body, signal }) => {
	const response = await fetch(`${baseUrl}/api/chat`, {
		method: "POST",
		headers: { "Content-Type": "application/json", ...headers },
		body: JSON.stringify(body),
		signal,
	});
	if (!response.ok) {
		const detail = (await response.text()).slice(0, 500);
		throw new Error(`Native Ollama returned ${response.status}: ${detail}`);
	}
	return response;
};

async function* streamNativeChatCompletion({ baseUrl, headers, body, signal }) {
	const response = await requestNativeChat({ baseUrl, headers, body, signal });
	const reader = response.body?.getReader();
	if (!reader) throw new Error("Native Ollama did not return a readable stream.");

	const decoder = new TextDecoder();
	let buffer = "";
	while (true) {
		const { done, value } = await reader.read();
		if (done) break;
		buffer += decoder.decode(value, { stream: true });
		let newlineIndex;
		while ((newlineIndex = buffer.indexOf("\n")) >= 0) {
			const line = buffer.slice(0, newlineIndex).trim();
			buffer = buffer.slice(newlineIndex + 1);
			if (!line) continue;
			let event;
			try {
				event = JSON.parse(line);
			} catch {
				continue;
			}
			const delta = {};
			if (typeof event?.message?.content === "string" && event.message.content) {
				delta.content = event.message.content;
			}
			// El endpoint nativo expone `thinking`; otros adaptadores usan
			// `reasoning`. Ambos son la misma señal semántica.
			const thinking = event?.message?.thinking ?? event?.message?.reasoning;
			if (typeof thinking === "string" && thinking) {
				delta.reasoning = thinking;
			}
			const calls = Array.isArray(event?.message?.tool_calls) ? event.message.tool_calls : [];
			if (calls.length) {
				delta.tool_calls = calls.map((call, index) => ({
					index,
					id: call?.id || `call_native_${index + 1}`,
					type: "function",
					function: {
						name: call?.function?.name || call?.name || "tool",
						arguments: JSON.stringify(parseNativeToolArguments(call?.function?.arguments)),
					},
				}));
			}
			yield {
				choices: [{
					index: 0,
					delta,
					finish_reason: event?.done ? nativeFinishReason(event, calls.length > 0) : null,
				}],
				usage: event?.done ? nativeUsage(event) : undefined,
			};
		}
	}
}

export class OllamaNativeAdapter extends OpenAICompatibleAdapter {
	/** Maps the semantic reasoning default to Ollama's native `think` field. */
	buildCompletionRequest(messages, tools = [], taskType) {
		const request = super.buildCompletionRequest(messages, tools, taskType);
		const explicitThink = this.providerConfig.think ?? this.providerConfig.reasoning;
		const semanticReasoning = resolveRuntimeDefaults(this.runtimeProfile, taskType).reasoning;
		if (request.think === undefined && explicitThink === undefined && typeof semanticReasoning === "boolean") {
			request.think = semanticReasoning;
		}
		return request;
	}

	constructor(providerConfig) {
		super(providerConfig);
		const baseUrl = normalizeOllamaBaseUrl(
			this.providerConfig.baseUrl ?? this.providerConfig.baseURL ?? "http://localhost:11434",
		);
		const headers = normalizeHeadersObject(this.providerConfig.headers);
		const create = (request, requestOptions = {}) => {
			const body = buildNativeBody(request, this.providerConfig);
			if (body.stream) {
				return streamNativeChatCompletion({ baseUrl, headers, body, signal: requestOptions.signal });
			}
			return requestNativeChat({ baseUrl, headers, body, signal: requestOptions.signal })
				.then((response) => response.json())
				.then((data) => nativeCompletionFromResponse(data, request.model));
		};
		this.client = { chat: { completions: { create } } };
		// En el endpoint nativo las opciones sí son reales: num_ctx, top_k, etc.
		this.sendNativeProviderParams = true;
		this.provider = "ollama-native";
	}
}

export const normalizeAnthropicToolChoice = (toolChoice) => {
	if (toolChoice == null) {
		return undefined;
	}

	if (isPlainObject(toolChoice)) {
		return toolChoice;
	}

	const normalized = String(toolChoice).trim().toLowerCase();
	if (!normalized) {
		return undefined;
	}

	if (normalized === "required" || normalized === "any") {
		return { type: "any" };
	}

	if (normalized === "none") {
		return { type: "none" };
	}

	if (normalized === "auto") {
		return { type: "auto" };
	}

	return undefined;
};

export const convertToAnthropicMessages = (messages, toolGuidance) => {
	const { systemText, messages: nonSystemMessages } = splitSystemMessages(messages, toolGuidance);

	return {
		systemText,
		messages: nonSystemMessages
			.filter((message) => message.role === "user" || message.role === "assistant")
			.map((message) => {
				const parts = normalizeContentParts(message.content);
				const blocks = [];

				if (parts.text) {
					blocks.push({ type: "text", text: parts.text });
				}

				for (const image of parts.images) {
					if (image.base64) {
						blocks.push({
							type: "image",
							source: {
								type: "base64",
								media_type: image.mimeType || "image/jpeg",
								data: image.base64,
							},
						});
					} else if (image.url) {
						blocks.push({
							type: "image",
							source: { type: "url", url: image.url },
						});
					}
				}

				return {
					role: message.role,
					content: blocks.length === 1 && blocks[0].type === "text" ? blocks[0].text : blocks,
				};
			})
			.filter((message) => (Array.isArray(message.content) ? message.content.length > 0 : message.content !== "")),
	};
};

export const extractAnthropicText = (contentBlocks) => {
	return normalizeArray(contentBlocks)
		.filter((block) => block?.type === "text" && typeof block.text === "string")
		.map((block) => block.text)
		.join("\n")
		.trim();
};

export class AnthropicAdapter extends BaseProviderAdapter {
	constructor(providerConfig) {
		super(providerConfig);

		if (typeof this.providerConfig.model !== "string" || this.providerConfig.model.trim() === "") {
			throw new Error("Anthropic provider configuration requires a non-empty `model`.");
		}

		const apiKey = this.providerConfig.apiKey ?? this.providerConfig.api_key;
		if (!apiKey) {
			throw new Error("Anthropic provider configuration requires `apiKey`.");
		}

		const timeout = Number(this.providerConfig.timeout ?? DEFAULT_TIMEOUT);
		this.client = new Anthropic({
			apiKey,
			baseURL: this.providerConfig.baseUrl ?? this.providerConfig.baseURL,
			// H17: mismo knob unificado que el resto de adapters.
			timeout: this.sdkTimeoutMs,
			defaultHeaders: normalizeHeadersObject(this.providerConfig.headers),
			// Same reason as the OpenAI adapter: the host sets JSDOM globals and
			// this only runs server-side.
			dangerouslyAllowBrowser: true,
		});
		this.model = this.providerConfig.model.trim();
		this.temperature = this.providerConfig.temperature;
		this.maxTokens = this.providerConfig.maxTokens
			?? this.providerConfig.max_tokens
			?? DEFAULT_ANTHROPIC_MAX_TOKENS;
		this.toolChoice = normalizeAnthropicToolChoice(
			this.providerConfig.toolChoice ?? this.providerConfig.tool_choice,
		);
		this.provider = this.providerConfig.modelProvider ?? this.providerConfig.provider ?? "anthropic";
		// H6: paridad de diagnóstico con los adapters OpenAI-compatibles.
		this.runtimeProfile = resolveRuntimeProfile(this.providerConfig);
	}

	async run({ prompts, images, audio, video, runtime, maxToolRounds = DEFAULT_MAX_TOOL_ROUNDS, includeDiagnostics = false, signal, onTextDelta, onThinking, taskType, runtimeProfile, runtimeSignals } = {}) {
		const normalizedMessages = appendMediaToMessages(normalizePromptMessages(prompts), { images, audio, video });

		if (normalizedMessages.length === 0) {
			throw new Error("At least one prompt/message is required.");
		}

		const anthropicInput = convertToAnthropicMessages(normalizedMessages, runtime.getToolUsageGuidance());
		const messages = [...anthropicInput.messages];
		const tools = runtime.getAnthropicTools();
		const roundsLimit = Number.isFinite(Number(maxToolRounds))
			? Math.max(1, Number(maxToolRounds))
			: DEFAULT_MAX_TOOL_ROUNDS;
		// H6: usage, streamedOutput y señales de reasoning como en OpenAI.
		const profile = isPlainObject(runtimeProfile) ? runtimeProfile : this.runtimeProfile;
		const contextLimit = toFiniteNumber(
			this.providerConfig.contextLength
			?? this.providerConfig.context_length
			?? this.providerConfig.maxContextTokens,
		);
		const usageSamples = [];
		const streamCollector = createStreamedTextCollector(onTextDelta);
		const reasoningSignals = {
			chars: Math.max(0, Number(runtimeSignals?.chars) || 0),
			chunks: Math.max(0, Number(runtimeSignals?.chunks) || 0),
		};
		const observeThinking = (delta) => {
			if (typeof delta === "string" && delta.length > 0) {
				reasoningSignals.chars += delta.length;
				reasoningSignals.chunks += 1;
			}
		};
		const thinkingObserver = typeof onThinking === "function"
			? (delta, meta) => {
				observeThinking(delta);
				onThinking(delta, meta);
			}
			: observeThinking;
		const finishDiagnostics = (extra = {}) => ({
			provider: this.provider,
			model: this.model,
			messages,
			toolExecutions: runtime.executionLog,
			mcpServers: runtime.getDiagnosticsServers(),
			usage: mergeUsageSamples(usageSamples),
			streamedOutput: streamCollector.snapshot({ finishReason: null }),
			...buildRuntimeDiagnostics(profile, reasoningSignals),
			...extra,
		});

		for (let round = 0; round < roundsLimit; round += 1) {
			const params = {
				model: this.model,
				max_tokens: this.maxTokens,
				temperature: this.temperature,
				system: anthropicInput.systemText,
				messages,
				tools: tools.length > 0 ? tools : undefined,
				tool_choice: tools.length > 0 ? this.toolChoice : undefined,
			};
			const requestStartedAt = Date.now();
			const requestSignal = this.createRequestSignal(signal);
			const requestOptions = requestSignal ? { signal: requestSignal } : undefined;
			const meta = { provider: this.provider, model: this.model, round: round + 1 };
			let streamEmitted = false;
			let response;
			if (typeof onTextDelta !== "function" && typeof onThinking !== "function") {
				// H7: el signal viaja al SDK; sin él, un timeout dejaba una
				// generación zombie consumiendo el servidor.
				response = await this.runProviderRequest(
					() => this.client.messages.create(params, requestOptions ?? undefined),
					{ signal },
				);
			} else {
				try {
					const stream = await this.runProviderRequest(
						() => this.client.messages.stream(params, requestOptions),
						{ signal },
					);
					const collected = await collectAnthropicStream(stream, (delta, eventMeta) => {
						if (typeof delta === "string" && delta.length > 0) streamEmitted = true;
						streamCollector.emit(delta, eventMeta);
					}, meta, thinkingObserver);
					response = collected.response;
				} catch (error) {
					if (!shouldFallbackStreaming(error, streamEmitted, signal)) throw error;
					response = await this.runProviderRequest(() => this.client.messages.create(params, requestOptions ?? undefined), { signal });
				}
			}
			usageSamples.push(normalizeAnthropicUsage(response, {
				timingMs: Date.now() - requestStartedAt,
				messages,
				contextLimit,
			}));

			const assistantContent = Array.isArray(response?.content) ? response.content : [];
			for (const block of assistantContent) {
				if (block?.type === "thinking" && typeof block.thinking === "string" && block.thinking) {
					thinkingObserver(block.thinking, meta);
				}
			}
			messages.push({
				role: "assistant",
				content: assistantContent,
			});

			const toolCalls = assistantContent
				.filter((block) => block?.type === "tool_use")
				.map((block) => ({
					id: block.id,
					name: block.name,
					arguments: block.input,
				}));

			if (toolCalls.length === 0) {
				return this.buildDiagnostics(includeDiagnostics, finishDiagnostics({
					text: extractAnthropicText(assistantContent),
				}));
			}

			const executions = await runtime.executeToolCalls(toolCalls);
			messages.push({
				role: "user",
				content: executions.map((execution) => ({
					type: "tool_result",
					tool_use_id: execution.callId,
					content: execution.textResult || JSON.stringify(execution.rawResult),
					is_error: execution.isError || undefined,
				})),
			});

			if (runtime.shouldStopAfterToolSuccess(executions)) {
				return this.buildDiagnostics(includeDiagnostics, finishDiagnostics({
					text: executions
						.filter((execution) => !execution.isError)
						.map((execution) => execution.textResult)
						.filter(Boolean)
						.join("\n\n"),
					stoppedAfterToolSuccess: true,
				}));
			}
		}

		return this.buildDiagnostics(includeDiagnostics, finishDiagnostics({
			text: `The AI did not finish after ${roundsLimit} tool rounds.`,
			incomplete: true,
			reason: "max_tool_rounds_exceeded",
		}));
	}
}

export const normalizeGeminiToolConfig = (toolChoice, allowedFunctionNames) => {
	if (!Array.isArray(allowedFunctionNames) || allowedFunctionNames.length === 0) {
		return undefined;
	}

	if (toolChoice == null) {
		return {
			functionCallingConfig: {
				mode: FunctionCallingConfigMode.AUTO,
			},
		};
	}

	if (isPlainObject(toolChoice)) {
		if (typeof toolChoice.name === "string" && toolChoice.name.trim() !== "") {
			return {
				functionCallingConfig: {
					mode: FunctionCallingConfigMode.ANY,
					allowedFunctionNames: [toolChoice.name.trim()],
				},
			};
		}

		return {
			functionCallingConfig: {
				mode: FunctionCallingConfigMode.AUTO,
				...toolChoice,
			},
		};
	}

	const normalized = String(toolChoice).trim().toLowerCase();
	if (normalized === "none") {
		return {
			functionCallingConfig: {
				mode: FunctionCallingConfigMode.NONE,
			},
		};
	}

	if (normalized === "required" || normalized === "any") {
		return {
			functionCallingConfig: {
				mode: FunctionCallingConfigMode.ANY,
				allowedFunctionNames,
			},
		};
	}

	if (normalized === "validated") {
		return {
			functionCallingConfig: {
				mode: FunctionCallingConfigMode.VALIDATED,
				allowedFunctionNames,
			},
		};
	}

	return {
		functionCallingConfig: {
			mode: FunctionCallingConfigMode.AUTO,
		},
	};
};

export const convertToGeminiContents = (messages) => {
	const contents = [];

	for (const message of messages) {
		if (message.role === "system") {
			continue;
		}

		const parts = normalizeContentParts(message.content);
		const geminiParts = [];

		if (parts.text) {
			geminiParts.push({ text: parts.text });
		}

		for (const image of parts.images) {
			if (image.base64) {
				geminiParts.push({
					inlineData: {
						mimeType: image.mimeType || "image/jpeg",
						data: image.base64,
					},
				});
			} else if (image.url) {
				geminiParts.push({
					fileData: {
						mimeType: image.mimeType || "image/jpeg",
						fileUri: image.url,
					},
				});
			}
		}

		for (const [items, fallbackMimeType] of [
			[parts.audio, "audio/wav"],
			[parts.video, "video/mp4"],
		]) {
			for (const item of items) {
				const mimeType = item.mimeType || fallbackMimeType;
				if (item.base64) {
					geminiParts.push({ inlineData: { mimeType, data: item.base64 } });
				} else if (item.url) {
					geminiParts.push({ fileData: { mimeType, fileUri: item.url } });
				}
			}
		}

		if (!geminiParts.length) {
			continue;
		}

		contents.push({
			role: message.role === "assistant" ? "model" : "user",
			parts: geminiParts,
		});
	}

	return contents;
};

export class GoogleGenAIAdapter extends BaseProviderAdapter {
	constructor(providerConfig) {
		super(providerConfig);

		const apiKey = this.providerConfig.apiKey ?? this.providerConfig.api_key;
		const isVertex = Boolean(this.providerConfig.vertexai ?? this.providerConfig.vertexAI);
		const httpOptions = this.providerConfig.httpOptions ?? this.providerConfig.http_options;

		if (!apiKey && !isVertex) {
			throw new Error("Google GenAI provider configuration requires `apiKey` or Vertex AI settings.");
		}

		this.client = new GoogleGenAI({
			apiKey,
			vertexai: isVertex,
			project: this.providerConfig.project,
			location: this.providerConfig.location,
			// `httpOptions` lets a deployment point the SDK at a proxy or a fake
			// server in tests (baseUrl, headers, timeout). Passing it only when it is
			// an object keeps the SDK defaults untouched otherwise. (H17: el
			// timeout unificado alimenta aquí también.)
			...(isPlainObject(httpOptions) ? { httpOptions } : {}),
		});
		this.model = this.providerConfig.model || DEFAULT_GEMINI_MODEL;
		this.temperature = this.providerConfig.temperature;
		this.maxTokens = this.providerConfig.maxTokens ?? this.providerConfig.max_tokens;
		this.topP = this.providerConfig.topP ?? this.providerConfig.top_p;
		this.toolChoice = this.providerConfig.toolChoice ?? this.providerConfig.tool_choice;
		this.provider = this.providerConfig.modelProvider ?? this.providerConfig.provider ?? "google-gemini";
		// H6: paridad de diagnóstico con los adapters OpenAI-compatibles.
		this.runtimeProfile = resolveRuntimeProfile(this.providerConfig);
	}

	async run({ prompts, images, audio, video, runtime, maxToolRounds = DEFAULT_MAX_TOOL_ROUNDS, includeDiagnostics = false, signal, onTextDelta, onThinking, taskType, runtimeProfile, runtimeSignals } = {}) {
		const normalizedMessages = appendMediaToMessages(normalizePromptMessages(prompts), { images, audio, video });

		if (normalizedMessages.length === 0) {
			throw new Error("At least one prompt/message is required.");
		}

		const { systemText, messages } = splitSystemMessages(
			normalizedMessages,
			runtime.getToolUsageGuidance(),
		);
		const contents = convertToGeminiContents(messages);
		const tools = runtime.getGeminiTools();
		const toolConfig = normalizeGeminiToolConfig(
			this.toolChoice,
			runtime.getGeminiAllowedFunctionNames(),
		);
		const roundsLimit = Number.isFinite(Number(maxToolRounds))
			? Math.max(1, Number(maxToolRounds))
			: DEFAULT_MAX_TOOL_ROUNDS;
		// H6: usage, streamedOutput y señales de reasoning como en OpenAI.
		const profile = isPlainObject(runtimeProfile) ? runtimeProfile : this.runtimeProfile;
		const contextLimit = toFiniteNumber(
			this.providerConfig.contextLength
			?? this.providerConfig.context_length
			?? this.providerConfig.maxContextTokens,
		);
		const usageSamples = [];
		const streamCollector = createStreamedTextCollector(onTextDelta);
		const reasoningSignals = {
			chars: Math.max(0, Number(runtimeSignals?.chars) || 0),
			chunks: Math.max(0, Number(runtimeSignals?.chunks) || 0),
		};
		const observeThinking = (delta) => {
			if (typeof delta === "string" && delta.length > 0) {
				reasoningSignals.chars += delta.length;
				reasoningSignals.chunks += 1;
			}
		};
		const thinkingObserver = typeof onThinking === "function"
			? (delta, meta) => {
				observeThinking(delta);
				onThinking(delta, meta);
			}
			: observeThinking;
		const finishDiagnostics = (extra = {}) => ({
			provider: this.provider,
			model: this.model,
			contents,
			toolExecutions: runtime.executionLog,
			mcpServers: runtime.getDiagnosticsServers(),
			usage: mergeUsageSamples(usageSamples),
			streamedOutput: streamCollector.snapshot({ finishReason: null }),
			...buildRuntimeDiagnostics(profile, reasoningSignals),
			...extra,
		});

		for (let round = 0; round < roundsLimit; round += 1) {
			const requestSignal = this.createRequestSignal(signal);
			const params = {
				model: this.model,
				contents,
				config: {
					systemInstruction: systemText,
					temperature: this.temperature,
					maxOutputTokens: this.maxTokens,
					topP: this.topP,
					tools: tools.length > 0 ? tools : undefined,
					toolConfig: tools.length > 0 ? toolConfig : undefined,
					// H7: abortar de verdad la petición subyacente.
					...(requestSignal ? { abortSignal: requestSignal } : {}),
				},
			};
			const requestStartedAt = Date.now();
			const meta = { provider: this.provider, model: this.model, round: round + 1 };
			let streamEmitted = false;
			let response;
			if (typeof onTextDelta !== "function" && typeof onThinking !== "function") {
				response = await this.runProviderRequest(() => this.client.models.generateContent(params), { signal });
			} else {
				try {
					const stream = await this.runProviderRequest(
						() => this.client.models.generateContentStream(params),
						{ signal },
					);
					const collected = await collectGeminiStream(stream, (delta, eventMeta) => {
						if (typeof delta === "string" && delta.length > 0) streamEmitted = true;
						streamCollector.emit(delta, eventMeta);
					}, meta, thinkingObserver);
					response = collected.response;
				} catch (error) {
					if (!shouldFallbackStreaming(error, streamEmitted, signal)) throw error;
					response = await this.runProviderRequest(() => this.client.models.generateContent(params), { signal });
				}
			}
			usageSamples.push(normalizeGeminiUsage(response, {
				timingMs: Date.now() - requestStartedAt,
				messages,
				contextLimit,
			}));

			const nonStreamThought = getGeminiThoughtText(response);
			if (nonStreamThought) thinkingObserver(nonStreamThought, meta);
			const functionCalls = Array.isArray(response?.functionCalls) ? response.functionCalls : [];
			const modelParts = [];

			if (typeof response?.text === "string" && response.text.trim() !== "") {
				modelParts.push({ text: response.text.trim() });
			}

			for (const functionCall of functionCalls) {
				modelParts.push(createPartFromFunctionCall(functionCall.name, functionCall.args ?? {}));
			}

			if (modelParts.length > 0) {
				contents.push({
					role: "model",
					parts: modelParts,
				});
			}

			if (functionCalls.length === 0) {
				return this.buildDiagnostics(includeDiagnostics, finishDiagnostics({
					text: response?.text ?? "",
				}));
			}

			const executions = await runtime.executeToolCalls(
				functionCalls.map((functionCall, index) => ({
					id: functionCall.id ?? `gemini_tool_call_${round + 1}_${index + 1}`,
					name: functionCall.name,
					arguments: functionCall.args ?? {},
				})),
			);

			contents.push({
				role: "user",
				parts: executions.map((execution) => createPartFromFunctionResponse(
					execution.callId,
					execution.toolAlias,
					{
						result: execution.rawResult,
						text: execution.textResult,
						is_error: execution.isError,
					},
				)),
			});

			if (runtime.shouldStopAfterToolSuccess(executions)) {
				return this.buildDiagnostics(includeDiagnostics, finishDiagnostics({
					text: executions
						.filter((execution) => !execution.isError)
						.map((execution) => execution.textResult)
						.filter(Boolean)
						.join("\n\n"),
					stoppedAfterToolSuccess: true,
				}));
			}
		}

		return this.buildDiagnostics(includeDiagnostics, finishDiagnostics({
			text: `The AI did not finish after ${roundsLimit} tool rounds.`,
			incomplete: true,
			reason: "max_tool_rounds_exceeded",
		}));
	}
}
