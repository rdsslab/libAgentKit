/**
 * Provider-agnostic model layer.
 *
 * One call (`askIAWithProviderMCP`) covers every provider: the OpenAI-compatible
 * family (OpenAI, OpenRouter, DeepSeek, Groq, Mistral, xAI, Azure, Ollama,
 * vLLM, ...), Anthropic and Google GenAI. Remote MCP servers are attached to
 * the same turn, so their tools are offered to the model together with the
 * local ones.
 *
 * The provider is always explicit: the layer never reads credentials from a
 * database, from the environment or from a config file. The caller passes
 * `{ provider, model, apiKey, baseUrl }`.
 *
 * This file is the public facade: the heavy lifting lives in `providers/core.js`
 * (shared helpers), `providers/mcp.js` (MCP runtime) and `providers/adapters.js`
 * (one adapter per provider family). They are re-exported below so existing
 * imports from `ia.js` keep working.
 */

import {
	DEFAULT_CLIENT_NAME,
	DEFAULT_CLIENT_VERSION,
	DEFAULT_MAX_TOOL_ROUNDS,
	DEFAULT_PROVIDER,
	appendMediaToMessages,
	buildToolCallFingerprint,
	buildToolUsageGuidance,
	collectAnthropicStream,
	collectGeminiStream,
	collectOpenAIStream,
	createExecutionSignal,
	createStreamedTextCollector,
	emitTextDelta,
	emitThinking,
	getGeminiThoughtText,
	inferAutomaticReadOnlyToolCall,
	isLikelyToolCatalogDump,
	mergeUsageSamples,
	normalizeAnthropicUsage,
	normalizeContentParts,
	normalizeGeminiUsage,
	normalizeImageDescriptor,
	normalizeMediaOption,
	normalizeProviderKey,
	normalizeUsagePayload,
	parseAssistantToolIntent,
	providerAdapterFactories,
	resolveProviderConfig,
	resolveResponseTimeoutMs,
	runWithAbortSignal,
	splitSystemMessages,
} from "./providers/core.js";
import { MCPToolRuntime } from "./providers/mcp.js";
import {
	AnthropicAdapter,
	GoogleGenAIAdapter,
	OllamaNativeAdapter,
	OpenAICompatibleAdapter,
	buildNativeBody,
	buildNativeOptions,
	convertToAnthropicMessages,
	convertToGeminiContents,
	nativeCompletionFromResponse,
	nativeFinishReason,
	toOpenAIMessages,
} from "./providers/adapters.js";

export { AI_PROVIDER_PRESETS } from "./providers/core.js";

const registerBuiltinAdapter = (providerKey, factory) => {
	providerAdapterFactories.set(providerKey, factory);
};

registerBuiltinAdapter("openai", (providerConfig) => new OpenAICompatibleAdapter(providerConfig));
registerBuiltinAdapter("openai-compatible", (providerConfig) => new OpenAICompatibleAdapter(providerConfig));
registerBuiltinAdapter("azure", (providerConfig) => new OpenAICompatibleAdapter(providerConfig));
registerBuiltinAdapter("azure-openai", (providerConfig) => new OpenAICompatibleAdapter(providerConfig));
registerBuiltinAdapter("ollama", (providerConfig) => new OpenAICompatibleAdapter(providerConfig));
registerBuiltinAdapter("ollama-native", (providerConfig) => new OllamaNativeAdapter(providerConfig));
registerBuiltinAdapter("ollama_native", (providerConfig) => new OllamaNativeAdapter(providerConfig));
registerBuiltinAdapter("openrouter", (providerConfig) => new OpenAICompatibleAdapter(providerConfig));
registerBuiltinAdapter("deepseek", (providerConfig) => new OpenAICompatibleAdapter(providerConfig));
registerBuiltinAdapter("groq", (providerConfig) => new OpenAICompatibleAdapter(providerConfig));
registerBuiltinAdapter("mistral", (providerConfig) => new OpenAICompatibleAdapter(providerConfig));
registerBuiltinAdapter("xai", (providerConfig) => new OpenAICompatibleAdapter(providerConfig));
registerBuiltinAdapter("anthropic", (providerConfig) => new AnthropicAdapter(providerConfig));
registerBuiltinAdapter("claude", (providerConfig) => new AnthropicAdapter(providerConfig));
registerBuiltinAdapter("google", (providerConfig) => new GoogleGenAIAdapter(providerConfig));
registerBuiltinAdapter("gemini", (providerConfig) => new GoogleGenAIAdapter(providerConfig));
registerBuiltinAdapter("google-gemini", (providerConfig) => new GoogleGenAIAdapter(providerConfig));

/**
 * Registers or replaces an adapter factory for a provider name.
 *
 * @param {string} providerName
 * @param {(config: object) => object} factory Returns an adapter with `run()`.
 * @returns {void}
 */
export const registerAIProviderAdapter = (providerName, factory) => {
	const providerKey = normalizeProviderKey(providerName);

	if (!providerKey) {
		throw new Error("A non-empty provider name is required.");
	}

	if (typeof factory !== "function") {
		throw new Error("Adapter factory must be a function.");
	}

	providerAdapterFactories.set(providerKey, factory);
};

/**
 * Resolves the config and returns the matching provider adapter.
 *
 * @param {object} [providerConfig]
 * @returns {object} Adapter with `run()`.
 */
export const createAIProviderAdapter = (providerConfig = {}) => {
	const resolvedConfig = resolveProviderConfig(providerConfig);
	const providerKey = normalizeProviderKey(
		resolvedConfig.provider
		?? resolvedConfig.modelProvider
		?? resolvedConfig.name
		?? resolvedConfig.vendor,
	) ?? DEFAULT_PROVIDER;

	const factory = providerAdapterFactories.get(providerKey)
		?? providerAdapterFactories.get(resolvedConfig.providerKey)
		?? providerAdapterFactories.get(DEFAULT_PROVIDER);

	if (!factory) {
		throw new Error(`No AI provider adapter is registered for ${providerKey}.`);
	}

	return factory(resolvedConfig);
};

/** Persistent provider client with attached local tools and MCP servers. */
export class AIProviderMCPClient {
	/**
	 * @param {object} [options]
	 * @param {object} [options.provider] Provider config.
	 * @param {Array<object>} [options.mcpServers]
	 * @param {object} [options.toolHandlers] Local tool handlers.
	 * @param {string} [options.clientName]
	 * @param {string} [options.clientVersion]
	 * @param {number} [options.maxToolRounds=6]
	 * @param {boolean} [options.includeDiagnostics=false]
	 * @param {Function} [options.approveToolCall]
	 */
	constructor({
		provider,
		mcpServers = [],
		toolHandlers = {},
		clientName = DEFAULT_CLIENT_NAME,
		clientVersion = DEFAULT_CLIENT_VERSION,
		maxToolRounds = DEFAULT_MAX_TOOL_ROUNDS,
		includeDiagnostics = false,
		approveToolCall,
	} = {}) {
		this.provider = provider;
		this.maxToolRounds = maxToolRounds;
		this.includeDiagnostics = includeDiagnostics;
		this.runtime = new MCPToolRuntime({
			mcpServers,
			toolHandlers,
			clientName: provider?.clientName ?? clientName,
			clientVersion: provider?.clientVersion ?? clientVersion,
			approveToolCall,
		});
		this.adapter = createAIProviderAdapter(provider);
	}

	/**
	 * Connects MCP servers once and returns the client for chaining.
	 *
	 * @returns {Promise<AIProviderMCPClient>}
	 */
	async connect() {
		await this.runtime.connect();
		return this;
	}

	/** @returns {Promise<Array<object>>} Tools offered by local handlers and MCP servers. */
	async listTools() {
		await this.connect();
		return this.runtime.getToolCatalog();
	}

	/**
	 * O1: actualiza las tools locales de un cliente persistente sin
	 * reconectar los servidores MCP.
	 */
	updateToolHandlers(toolHandlers = {}) {
		this.runtime.setToolHandlers(toolHandlers);
		return this;
	}

	/**
	 * Runs one model turn with the attached tools.
	 *
	 * @param {object} [options]
	 * @param {Array<object>} [options.prompts]
	 * @param {Array} [options.images]
	 * @param {Array} [options.audio]
	 * @param {Array} [options.video]
	 * @param {number} [options.maxToolRounds]
	 * @param {boolean} [options.includeDiagnostics]
	 * @param {AbortSignal} [options.signal]
	 * @param {Function} [options.onTextDelta]
	 * @param {Function} [options.onThinking]
	 * @param {string} [options.taskType] Task hint for the semantic reasoning default.
	 * @param {object} [options.runtimeProfile] Profile resolved before the first prompt.
	 * @param {object} [options.runtimeSignals] Observed reasoning signals.
	 * @returns {Promise<object>} Provider diagnostics envelope with `text` and `toolExecutions`.
	 */
	async run({
		prompts,
		images,
		audio,
		video,
		maxToolRounds = this.maxToolRounds,
		includeDiagnostics = this.includeDiagnostics,
		signal,
		onTextDelta,
		onThinking,
		taskType,
		runtimeProfile,
		runtimeSignals,
	} = {}) {
		await this.connect();

		return this.adapter.run({
			prompts,
			images,
			audio,
			video,
			runtime: this.runtime,
			maxToolRounds,
			includeDiagnostics,
			signal,
			onTextDelta,
			onThinking,
			taskType,
			runtimeProfile,
			runtimeSignals,
		});
	}

	/** @returns {Promise<void>} Closes MCP transports. */
	async close() {
		await this.runtime.close();
	}
}

/**
 * @param {object} [options] Same options as the `AIProviderMCPClient` constructor.
 * @returns {AIProviderMCPClient}
 */
export const createAIProviderMCPClient = (options = {}) => {
	return new AIProviderMCPClient(options);
};

/**
 * Lists tools available to a provider, closing the client afterwards.
 *
 * @param {object} [options]
 * @param {object} [options.provider]
 * @param {Array<object>} [options.mcpServers]
 * @param {string} [options.clientName]
 * @param {string} [options.clientVersion]
 * @param {Function} [options.approveToolCall]
 * @returns {Promise<Array<object>>}
 */
export const listMcpToolsForProvider = async ({
	provider,
	mcpServers = [],
	clientName = DEFAULT_CLIENT_NAME,
	clientVersion = DEFAULT_CLIENT_VERSION,
	approveToolCall,
} = {}) => {
	const client = new AIProviderMCPClient({
		provider,
		mcpServers,
		clientName,
		clientVersion,
		approveToolCall,
	});

	try {
		return await client.listTools();
	} finally {
		await client.close();
	}
};

/**
 * Lists tools from MCP servers without creating a provider adapter.
 *
 * @param {object} [options]
 * @param {Array<object>} [options.mcpServers]
 * @param {string} [options.clientName]
 * @param {string} [options.clientVersion]
 * @returns {Promise<Array<object>>}
 */
export const listMcpTools = async ({
	mcpServers = [],
	clientName = DEFAULT_CLIENT_NAME,
	clientVersion = DEFAULT_CLIENT_VERSION,
} = {}) => {
	const runtime = new MCPToolRuntime({
		mcpServers,
		clientName,
		clientVersion,
	});

	try {
		await runtime.connect();
		return runtime.getToolCatalog();
	} finally {
		await runtime.close();
	}
};

/**
 * Raw provider call with local tools and MCP servers attached.
 * Unlike `askAgent()`, this applies no policies, memory, grounding or compaction.
 *
 * @param {object} [options]
 * @param {object} [options.provider] Explicit provider config.
 * @param {Array<object>} [options.mcpServers]
 * @param {object} [options.toolHandlers]
 * @param {Array<object>} [options.prompts] Provider-ready prompt messages.
 * @param {Array} [options.images]
 * @param {Array} [options.audio]
 * @param {Array} [options.video]
 * @param {string} [options.clientName]
 * @param {string} [options.clientVersion]
 * @param {number} [options.maxToolRounds=6]
 * @param {boolean} [options.includeDiagnostics=false]
 * @param {Function} [options.approveToolCall]
 * @param {AbortSignal} [options.signal]
 * @param {Function} [options.onTextDelta] Also enables streaming. Required for `ollama-native` calls that may exceed undici's 300 s headers timeout.
 * @param {Function} [options.onThinking]
 * @param {string} [options.taskType] Task hint for the semantic reasoning default.
 * @param {object} [options.runtimeProfile] Profile resolved before the first prompt.
 * @param {object} [options.runtimeSignals] Observed reasoning signals.
 * @returns {Promise<object>} Provider diagnostics envelope with `text`.
 */
export const askIAWithProviderMCP = async ({
	provider,
	mcpServers = [],
	toolHandlers = {},
	/**
	 * O1: cliente persistente opcional (ya conectado). Cuando se inyecta, la
	 * llamada solo actualiza sus tool handlers locales y NO lo cierra: el
	 * dueño de la conexión es quien lo creó (una sesión de larga vida).
	 */
	mcpClient,
	prompts,
	images,
	audio,
	video,
	clientName = DEFAULT_CLIENT_NAME,
	clientVersion = DEFAULT_CLIENT_VERSION,
	maxToolRounds = DEFAULT_MAX_TOOL_ROUNDS,
	includeDiagnostics = false,
	approveToolCall,
	signal,
	onTextDelta,
	onThinking,
	taskType,
	runtimeProfile,
	runtimeSignals,
} = {}) => {
	if (mcpClient && typeof mcpClient.run === "function") {
		if (typeof mcpClient.updateToolHandlers === "function") {
			mcpClient.updateToolHandlers(toolHandlers);
		}
		return mcpClient.run({
			prompts,
			images,
			audio,
			video,
			maxToolRounds,
			includeDiagnostics,
			signal,
			onTextDelta,
			onThinking,
			taskType,
			runtimeProfile,
			runtimeSignals,
		});
	}

	const client = new AIProviderMCPClient({
		provider,
		mcpServers,
		toolHandlers,
		clientName,
		clientVersion,
		maxToolRounds,
		includeDiagnostics,
		approveToolCall,
	});

	try {
		return await client.run({
			prompts,
			images,
			audio,
			video,
			maxToolRounds,
			includeDiagnostics,
			signal,
			onTextDelta,
			onThinking,
			taskType,
			runtimeProfile,
			runtimeSignals,
		});
	} finally {
		await client.close();
	}
};

/** Internal seams exposed only for unit tests. @type {Readonly<object>} */
export const __internalIAForTests = Object.freeze({
	normalizeAnthropicUsage,
	normalizeGeminiUsage,
	effectiveTimeoutOf: (adapter, mediaCount = 0) => adapter.effectiveTimeoutMs({ mediaCount }),
	emitTextDelta,
	emitThinking,
	collectOpenAIStream,
	collectAnthropicStream,
	collectGeminiStream,
	getGeminiThoughtText,
	parseAssistantToolIntent,
	isLikelyToolCatalogDump,
	inferAutomaticReadOnlyToolCall,
	buildToolUsageGuidance,
	buildToolCallFingerprint,
	resolveResponseTimeoutMs,
	createExecutionSignal,
	runWithAbortSignal,
	normalizeContentParts,
	normalizeImageDescriptor,
	appendMediaToMessages,
	normalizeMediaOption,
	toOpenAIMessages,
	convertToAnthropicMessages,
	convertToGeminiContents,
	splitSystemMessages,
	OpenAICompatibleAdapter,
	OllamaNativeAdapter,
	buildNativeOptions,
	buildNativeBody,
	normalizeUsagePayload,
	mergeUsageSamples,
	createStreamedTextCollector,
	nativeFinishReason,
	nativeCompletionFromResponse,
	MCPToolRuntime,
});

export default askIAWithProviderMCP;