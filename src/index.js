/**
 * @rdsslab/agentkit — provider-agnostic agent toolkit.
 *
 * Building blocks that work the same from a bot worker, an HTTP endpoint, a
 * CLI or a scheduled task:
 *
 * - policies: deterministic decisions (web/recall detection, prompt recaps)
 * - websearch: DuckDuckGo/Bing/HTTP-JSON search with a browser User-Agent
 * - documents: in-memory PDF/DOCX/text extraction (no filesystem)
 * - media: images, STT/TTS provider registries, video frames via ffmpeg
 * - artifacts: the `create_file` contract (PDF, image, html, text, json, md, csv)
 * - agent: `askAgent()` orchestration returning a single envelope
 *
 * The provider layer lives in `./ia.js` and is loaded on demand, so importing
 * this package does not pull the OpenAI/Anthropic/Google/MCP SDKs. Import it
 * directly when you need it:
 *
 *   import { askIAWithProviderMCP } from "@rdsslab/agentkit/ia";
 */

/** Capability flags so harnesses can feature-detect an older installed kit. */
export const AGENTKIT_FEATURES = Object.freeze({
	sessionWebSearch: true,
	noAnswerSuggestion: true,
	agentWebDecision: true,
	agentWebDecisionPrefilter: true,
	agentGroundingPolicy: true,
	noAnswerAfterSearchFallback: true,
	// Auditoría 2026-12 (docs/AUDIT_2026-12.md):
	modelCapabilityDetection: true,   // H14: capacidades reales de /api/tags gobiernan medios/tools
	officialDocsRescue: true,         // rescate SIN listas: verificación fetch de las citas + hosts/patterns del host (default vacío)
	validateAnswerSources: true,      // policies.validateAnswerSources: gate completo de citas (placeholder + labels)
	botHarnessModules: true,          // math-exact, echo-guard, code-completeness, language, speech, web-quality, file-intent, answer-budget
	providerChangeRedetection: true,  // setProvider() re-detecta capacidades y emite provider_changed
	modelDrivenWebDecision: true,     // P1: el modelo decide la búsqueda con la tool (sin regex)
	effectiveContextFallback: true,   // H2: ventana conservadora por familia sin contextLength
	ollamaTagsCache: true,            // H4: /api/tags con caché por URL (60 s)
	adapterUsageParity: true,         // H6: usage/streamedOutput en Anthropic y Gemini
	unifiedRequestTimeout: true,      // H17: responseTimeout alimenta al SDK; media → 240 s
	embeddingTimeout: true,           // H1: timeout + backoff en embeddings de memoria
	mcpPersistentRuntime: true,       // O1: runtime MCP persistente (setToolHandlers/mcpClient)
});

export {
	short,
	normalizeForMatch,
	looksLikeRecall,
	formatHistoryRecap,
	looksLikeWebQuery,
	cleanWebQuery,
	checkGrounding,
	checkSources,
	shouldRunPreSearch,
	pickWebQuery,
	isGenericWebInstruction,
	looksLikeNoAnswer,
	looksDegenerate,
	looksLikeAnswerFeedback,
	answerLanguageMismatch,
	parseWebDecision,
	prefilterWebDecision,
	formatWebRecap,
	trimWebResults,
	looksLikeMissingMedia,
	mergeQuoted,
	URL_RE,
	normalizeForCompare,
	PLACEHOLDER_CITATION_RE,
	CITATION_LIKE_RE,
	CANDIDATE_CONTEXT_RE,
	NAME_STOPWORDS,
	webSourceEntries,
	sameHostOrUrl,
	editDistance,
	isSourceLikeName,
	questionEntityTokens,
	hasBarePlaceholderCitation,
	validateCandidateEntities,
	validateAnswerSources,
} from "./policies.js";

export {
	guessMimeTypeFromName,
	isDataUrl,
	parseDataUrl,
	toBuffer,
	toDataUrl,
	normalizeBinaryDescriptor,
	isTextMimeType,
	isImageMimeType,
	isAudioMimeType,
	isVideoMimeType,
} from "./buffers.js";

export {
	webSearch,
	createWebSearch,
	listWebSearchEngines,
	extractDuckDuckGoResults,
	extractDuckDuckGoLiteResults,
	extractBingResults,
	extractGoogleNewsResults,
	WebSearchError,
} from "./websearch.js";

export {
	extractDocumentText,
	createDocumentReader,
	DocumentReader,
	detectDocumentKind,
	docxToText,
	htmlToText,
	DocumentExtractionError,
	SUPPORTED_DOCUMENT_TYPES,
} from "./documents.js";

export {
	MediaProviderError,
	imageToDataUrl,
	normalizeImageList,
	createSpeechToText,
	SpeechToText,
	registerSttProviderType,
	listSttProviderTypes,
	createTextToSpeech,
	TextToSpeech,
	registerTtsProviderType,
	listTtsProviderTypes,
	sanitizeForTts,
	extractVideoFrames,
	extractAudio,
	mediaDuration,
	mp4Faststart,
	mp4Duration,
	splitJpegStream,
	runProcess,
	describeMediaSupport,
} from "./media.js";

export {
	askAgent,
	AgentError,
	estimateMessagesTokens,
	parseTextToolCall,
	resolveContextLimit,
	resolveEffectiveContextLimit,
	withDetectedCapabilities,
	withResolvedContextLimit,
} from "./agent.js";

export {
	AgentSession,
	createAgentSession,
} from "./session.js";

export {
	createOllamaTokenCounter,
} from "./token-counter.js";

// H4/H14 (docs/AUDIT_2026-12.md): capacidad real de modelos Ollama para hosts
// externos. El bot de Telegram consulta /api/tags y /api/show con su propio
// cacheo; con estos re-exports puede delegar en el kit (listOllamaModelsCached
// ya trae TTL 60 s por URL y ollamaCapabilitiesToSemantic mapea vision/audio/
// tools/thinking a los flags semanticos).
export {
	listOllamaModels,
	listOllamaModelsCached,
	showOllamaModel,
	ollamaCapabilitiesToSemantic,
	clearOllamaModelCache,
	ollamaModelCacheSize,
} from "./ollama.js";

export {
	MemoryStore,
	resolveEmbeddings,
} from "./memory.js";

export {
	prepareVideoContext,
	analyzeVideo,
} from "./video.js";

export {
	prepareMediaContext,
	providerSupportedMedia,
	resolveSttFromConfig,
} from "./media-context.js";

// Bloques migrados del harness del bot de Telegram (v258): exact math,
// anti-eco, completitud de código, idioma/TTS, calidad de fuentes web,
// intención de archivos y presupuestos de respuesta. Comunes a cualquier
// host que atienda conversaciones con modelos pequeños.
export {
	runCalculateTool,
	tryMathAnswer,
	tryMathExplanation,
	wantsMathSteps,
	normalizeMathText,
	normalizeMathExplanationText,
	formatMathValue,
	solveLinearEquation,
	mathTokenize,
	mathParse,
	mathEval,
	runMathProgram,
} from "./math-exact.js";

export {
	isMediaInstructionEcho,
	isMediaMetadataEcho,
	stripParadoxicalRefusal,
	stripHarnessEcho,
	ANSWER_META_RE,
	MEDIA_ECHO_PHRASES,
	MEDIA_METADATA_TERMS,
} from "./utils/echo-guard.js";

export {
	cssBlocksBalanced,
	codeCompletionNeeded,
	looksIncompleteCode,
} from "./utils/code-completeness.js";

export {
	langBase,
	detectTextLanguage,
} from "./language-detect.js";

export {
	spanishCardinal,
	numbersForSpeech,
	cleanForSpeech,
	splitSentences,
	splitForSpeech,
} from "./speech-normalizer.js";

export {
	isOfficialDocUrl,
	onlyOfficialDocCitations,
	verifyUnverifiedCitations,
	techSourcesRelevant,
	techHowToQuery,
	enrichWebResults,
} from "./web-source-quality.js";

export {
	FILE_REQUEST_RE,
	normalizeFileFormat,
	detectFileRequestFormat,
	detectAnswerFormat,
	creationFormat,
	detectArtifactTurn,
} from "./file-intent.js";

export {
	requestedParagraphs,
	countParagraphs,
	trimIncompleteTail,
	repetitionCut,
	nonContiguousLoop,
	LOOP_STOPWORDS,
} from "./answer-budget.js";

export {
	ARTIFACT_FORMATS,
	FILE_TOOL_DESCRIPTION,
	FILE_TOOL_PARAMETERS,
	artifactHtml,
	buildArtifact,
	createFileTool,
	loadDefaultRenderer,
	looksLikeHtml,
	safeFileName,
} from "./artifacts.js";

export {
	DEFAULT_MAX_CALLS_PER_TURN,
	DEFAULT_MAX_OUTPUT_BYTES,
	DEFAULT_SEARCH_PATH,
	DEFAULT_TIMEOUT_MS,
	TERMINAL_TOOL_NAME,
	TERMINAL_TOOL_PARAMETERS,
	buildChildEnv,
	createTerminalTool,
	isInsideRoot,
	resolveBinary,
	scrubSecrets,
} from "./terminal.js";

export {
	DEFAULT_TRUST_LEVEL,
	MCP_TRUST_LEVELS,
	PROJECT_CONFIG_FILES,
	USER_CONFIG_FILE,
	describeTrust,
	findMcpConfig,
	loadMcpConfig,
	loadMcpServers,
	normalizeMcpServer,
	normalizeMcpServers,
} from "./mcp.js";

export {
	CAPABILITY_CATEGORIES,
	applyCapabilitiesToToolHandlers,
	applyCapabilityToToolHandler,
	capabilityDeniedResult,
	capabilityEnabled,
	defaultCapabilitiesFor,
	normalizeCapabilities,
	resolveToolCapability,
} from "./capabilities.js";

export {
	shouldAutoCompact,
	compactMessages,
	compactMessagesTruncate,
	compactMessagesWithSummary,
	buildCompactionSummaryPrompt,
} from "./compaction.js";

export {
	MODEL_PRESETS,
	getModelConfig,
	listTaskTypes as listPresetTaskTypes,
} from "./config/presets.js";

export {
	extractCodeBlock,
	extractCodeBlocks,
	detectRefusal,
	validateMinimumContent,
} from "./utils/response-cleaner.js";

export {
	getSystemPrompt,
	getDecompositionPrompt,
	detectPromptLanguage,
	SYSTEM_PROMPTS_EN,
	SYSTEM_PROMPTS_ES,
} from "./utils/system-prompts-en.js";

export {
	enriquecerMensajes,
	addSystemInstruction,
	getFewShotExample,
} from "./utils/task-enhancer.js";

export {
	validarHTMLSalida,
	validarCSSSalida,
	validarJSSalida,
	validarCodigoSalida,
	generarPromptCorreccion,
	necesitaCorreccion,
} from "./utils/output-validator.js";

export {
	validateSyntax,
	validateCodeBlocks,
} from "./utils/syntax-validator.js";

export {
	createCacheKey,
	ResponseCache,
} from "./utils/response-cache.js";

export {
	suggestTimeoutMs,
	TimeoutPolicy,
} from "./utils/adaptive-timeout.js";

export {
	MODEL_RECOMMENDATIONS,
	createModelRegistry,
} from "./utils/model-registry.js";

export {
	enhancedAskAgent,
	createIntentRouter,
	detectIntent,
	registerValidator,
	resolveValidators,
	VALIDATOR_PRESETS,
} from "./utils/harness-improvements.js";

export {
	DEFAULT_POLICY_CONFIG,
	createPolicyConfig,
	policyConfigFrom,
	termsPattern,
} from "./utils/policy-config.js";

export {
	isPrivateHost,
	isPublicHttpUrl,
} from "./utils/network.js";

export {
	HARNESS_FEATURE_STATUSES,
	createHarnessContext,
	mergeHarnessContext,
	harnessSnapshot,
	restoreHarnessContext,
	normalizeVerificationResult,
	renderHarnessPrompt,
} from "./harness.js";

export {
	validateSelfContainedWeb,
} from "./utils/web-self-contained.js";

export {
	shouldContinueWeb,
	createContinuationMessages,
	repairContinuationJoin,
	normalizeRoleForm,
	mergeContinuationUsage,
	continueWebAnswer,
} from "./utils/response-continuation.js";

export {
	MODEL_PROBES,
	DEFAULT_MODEL_PROBES,
	profileModel,
} from "./utils/model-profiler.js";

export {
	ADAPTER_RUNTIME_CAPABILITIES,
	registerRuntimeProfile,
	unregisterRuntimeProfile,
	listRuntimeProfileDetectors,
	clearRuntimeProfileDetectors,
	resolveRuntimeProfile,
	resolveRuntimeDefaults,
	detectHiddenReasoning,
	parseRuntimeProfile,
	resolveRuntimeGuidance,
	resolveWebStrategy,
	probeRuntimeProfile,
} from "./utils/runtime-profile.js";

export {
	ADAPTER_MEDIA_CAPABILITIES,
	resolveAdapterCapabilities,
	adapterSupportsMedia,
} from "./utils/capability-registry.js";

export { resolveInjectionBudget } from "./utils/injection-budget.js";
export {
	onInternalError,
	reportInternalError,
	getInternalErrors,
	clearInternalErrors,
} from "./utils/internal-errors.js";

export {
	unwrapToolArgumentValue,
	normalizeToolArguments,
} from "./utils/tool-arguments.js";

export {
	MULTI_FILE_TEMPLATES,
	taskTypeForLanguage,
	buildBlockBundle,
	stripWrapperTags,
	generateMultiFile,
} from "./utils/multi-file-generator.js";

export {
	GLOBAL_CONFIG_MODE,
	PROJECT_CONFIG_CANONICAL,
	defaultConfig,
	findProjectConfigPath,
	getGlobalConfigDir,
	getGlobalConfigPath,
	loadEffectiveConfig,
	loadGlobalConfig,
	loadProjectConfig,
	readJsonFile,
	readJsonFileIfExists,
	resolveConfigSecrets,
	resolveSecretReference,
	saveGlobalConfig,
	saveProjectConfig,
	writeJsonFile,
} from "./config.js";
