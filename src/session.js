/**
 * Stateful, self-compacting conversation session over the stateless `askAgent()`.
 *
 * `askAgent()` is a pure function: every turn must re-send the whole history.
 * `AgentSession` owns that history, searches it when the user asks about the
 * past, and compacts it at 90% of the context window. Every meaningful step is
 * reported through ONE `onEvent({ type, ...data })` callback.
 *
 * Typical use:
 *
 *   const session = new AgentSession({ provider, system, onEvent: (e) => ui(e) });
 *   const r1 = await session.ask("Hola, soy Ana");
 *   const r2 = await session.ask("¿Cómo me llamo?"); // history is internal
 *
 * Events (all include `type`, `at` and `turn`):
 *   context_warning  { reason, usedPercent, estimatedTokens, contextLimit, incomingShare, compactionSkipped, ... }
 *   context_verified { source: "countTokens", exactTokens, usedPercentBefore, usedPercent }
 *   grounding        { ok, unsupported, supported, sourceChars, checked }
 *   web_search       { query, used, source, results, chars, errors, preview }
 *   web_decision     { search, query, chars, preview, message }  (model router)
 *   no_answer        { type, query, message, preview, replaced?, reason? }
 *   compaction_start { reason, usedPercent, estimatedTokens, contextLimit, messagesBefore, preview }
 *   compaction_end   { reason, summaryChars, removedMessages, messagesAfter, usedPercentAfter, indexEpisodes, preview }
 *   recall           { matches, mode, usedEmbeddings, embeddingReason, chars, scores, preview }
 *   thinking         { phase: "request"|"provider", text?, provider, model, ... }
 *   answer_delta     { text, provider, model, round }   (only when streaming is on)
 *   answer_text      { text, chars, streamedChars }     (only with eventLevel: "compact")
 *   tool             { phase: "start"|"finish", tool, server, ok?, durationMs?, ... }
 *   done             { text, chars, provider, model, usage, toolCount, mediaStrategy, ... }
 *   error            { code, message, phase }
 *   reset            { reason }
 *   provider_changed { provider, model, message }  (setProvider: re-detects capabilities)
 */

import {
	askAgent as defaultAskAgent,
	estimateMessagesTokens,
	resolveEffectiveContextLimit,
	withDetectedCapabilities,
} from "./agent.js";
import { clearOllamaModelCache } from "./ollama.js";
import { MemoryStore } from "./memory.js";
import { resolveToolCapability } from "./capabilities.js";
import {
	answerLanguageMismatch,
	checkGrounding,
	checkSources,
	formatWebRecap,
	looksDegenerate,
	looksLikeNoAnswer,
	looksLikeRecall,
	looksLikeWebQuery,
	normalizeForMatch,
	parseWebDecision,
	prefilterWebDecision,
	pickWebQuery,
	short,
} from "./policies.js";

// v0.8.3: corrective instructions for the opt-in quality gates. They are the
// same sentences for every host: mechanism wording, not domain knowledge.
const QUALITY_RETRY_DEGENERATE =
	"Reescribe tu respuesta: breve, coherente y en español correcto. Sin fragmentos repetidos ni palabras inventadas. Si no puedes responder bien, responde exactamente: NO_SE.";
const QUALITY_RETRY_LANGUAGE =
	"Responde exclusivamente en %LANG%. Traduce al %LANG% tu respuesta anterior y entrega solo esa version.";

// NO_SE marker: the retry instruction gives the model an honest escape hatch;
// looksLikeNoAnswer must recognize it so the fallback machinery runs.
const QUALITY_ESCAPE_RE = /^\s*NO_SE\s*$/;
import { webSearch as defaultWebSearch } from "./websearch.js";
import { onlyOfficialDocCitations, verifyUnverifiedCitations } from "./web-source-quality.js";
import { policyConfigFrom } from "./utils/policy-config.js";
import {
	createHarnessContext,
	mergeHarnessContext,
	harnessSnapshot,
	restoreHarnessContext,
	normalizeVerificationResult,
	renderHarnessPrompt,
} from "./harness.js";
import { resolveInjectionBudget } from "./utils/injection-budget.js";
import {
	detectHiddenReasoning,
	probeRuntimeProfile,
	resolveRuntimeGuidance,
	resolveRuntimeProfile,
} from "./utils/runtime-profile.js";

const isPlainObject = (value) => value != null && typeof value === "object" && !Array.isArray(value);

const capInjectedText = (text, maxChars) => {
	const source = String(text || "");
	const limit = finite(maxChars, 2200);
	return source.length > limit ? `${source.slice(0, Math.max(0, limit - 3))}...` : source;
};

const finite = (value, fallback) => {
	const number = Number(value);
	return Number.isFinite(number) ? number : fallback;
};

const messageText = (message) => {
	const content = message?.content;
	if (typeof content === "string") return content;
	if (Array.isArray(content)) {
		return content.map((part) => {
			if (typeof part === "string") return part;
			if (part?.type === "text") return part.text || "";
			return "";
		}).filter(Boolean).join("\n");
	}
	try { return String(content ?? ""); } catch { return ""; }
};

const defaultSummarize = async (messages = []) => messages
	.map((message) => `- ${message?.role || "unknown"}: ${short(messageText(message), 320)}`)
	.join("\n");

// Optional model-written summaries live here, next to the history they use.
// The host only enables the mode; it does not supply the prompt or re-read SQL.
const MODEL_SUMMARY_MAX_INPUT_CHARS = 12000;
const MODEL_SUMMARY_MAX_LINE_CHARS = 900;
const MODEL_SUMMARY_REFUSAL_RE = /^(?:unable\s+to\s+summariz|cannot\s+summariz|can't\s+summariz|no\s+puedo\s+resumir|no\s+puedo\s+ayudar)\b/i;

const modelSummaryPrompt = (maxChars) =>
	"You are a conversation archivist. Extract only what a future agent needs to continue: " +
	"names, concrete facts, preferences, decisions, pending tasks and useful context. " +
	`Write at most ${maxChars} characters, in short lines starting with "- ", ` +
	"in the same language as the conversation. Do not answer the questions, do not invent facts, " +
	"do not explain this task, do not repeat greetings and never include refusal phrases. " +
	"Return an empty string if there is nothing useful.";

const buildModelSummaryTranscript = (messages = [], maxChars = MODEL_SUMMARY_MAX_INPUT_CHARS) => {
	const lines = [];
	let used = 0;
	const list = Array.isArray(messages) ? messages : [];
	for (let index = list.length - 1; index >= 0; index -= 1) {
		const message = list[index] || {};
		const role = message.role === "assistant" ? "assistant" : message.role === "system" ? "system" : "user";
		const text = messageText(message).replace(/\s+/g, " ").trim();
		if (!text) continue;
		const line = `- ${role}: ${short(text, MODEL_SUMMARY_MAX_LINE_CHARS)}`;
		if (used + line.length + 1 > maxChars) break;
		lines.push(line);
		used += line.length + 1;
	}
	return lines.reverse().join("\n");
};

const boundModelSummary = (text, maxChars) => {
	const kept = [];
	let used = 0;
	for (const raw of String(text || "").replace(/\r/g, "").split(/\n+/)) {
		const line = raw.trim();
		if (!line) continue;
		if (used + line.length + 1 > maxChars) break;
		kept.push(line);
		used += line.length + 1;
	}
	return kept.join("\n");
};

const looksLikeModelSummaryRefusal = (text) => {
	const value = String(text || "").trim();
	if (!value) return true;
	if (looksLikeNoAnswer(value)) return true;
	return MODEL_SUMMARY_REFUSAL_RE.test(normalizeForMatch(value));
};

// Optional model-written web decisions. Like summaries, they are made by the
// session with its own provider and never through the host's chat callback:
// that callback owns tools, files and the user-facing answer.
const WEB_DECISION_MAX_INPUT_CHARS = 4000;
const WEB_DECISION_MAX_QUERY_CHARS = 300;

const webDecisionPrompt = (maxQueryChars) =>
	"You are a web-search router. Decide whether the user's message needs an " +
	"internet lookup before it can be answered reliably. Return ONLY one compact " +
	'JSON object, with no markdown and no explanation: {"search":true,"query":"..."} ' +
	'or {"search":false,"query":""}. ' +
	"Set search=true only when the answer depends on facts that may have changed " +
	"or cannot be known from the conversation alone: current events, people " +
	"currently in office, prices, weather, schedules, recent results, software " +
	"versions, specific websites or profiles, or when the user says a previous " +
	"answer is wrong and asks to verify it or find other sources. " +
	"Set search=false for greetings, general knowledge, translation, math, " +
	"creative writing, opinions, and questions already answered by the supplied " +
	"conversation or quoted text. " +
	"When search=true, write a standalone query of at most " + maxQueryChars +
	" characters with the proper nouns, place names and time hints that a search " +
	"engine needs. Remove instructions such as 'busca', 'dime' or 'investiga' and " +
	"harness scaffolding such as 'MENSAJE CITADO'. Never answer the question.";

const buildWebDecisionInput = ({ text, quotedText, context }, maxChars) => {
	const parts = [`USER MESSAGE:\n${String(text || "").trim()}`];
	if (quotedText) parts.push(`QUOTED MESSAGE:\n${String(quotedText).trim()}`);
	if (context) parts.push(`CONTEXT HINTS:\n${String(context).trim()}`);
	return short(parts.join("\n\n"), maxChars);
};

/**
 * P1 (docs/AUDIT_2026-12.md): guía genérica y sin listas de temas para el
 * modo model-driven. Reemplaza a las listas de palabras del prefiltrado y de
 * la regex de respaldo: el modelo decide con su criterio, y si no puede
 * buscar, pregunta antes de inventar.
 */
const MODEL_WEB_TOOL_GUIDANCE = [
	"Web search guidance: if the answer depends on facts that may have changed,",
	"or on data you cannot know from this conversation alone, call the `web_search`",
	"tool with a compact standalone query before answering. Use it at most once per",
	"turn unless the first search clearly failed. If you cannot search and you do",
	"not know, say so honestly and offer to search (or ask the user through",
	"`request_user_input`): never invent data, figures or sources.",
].join(" ");

const INJECTION_TYPES = ["media", "documents", "web", "tools"];
const DEFAULT_CHARS_PER_TOKEN = { media: 4, documents: 4, web: 2, tools: 2 };

const createEmptyTypeCalibration = () => Object.fromEntries(
	INJECTION_TYPES.map((type) => [type, { samples: 0, chars: 0, tokens: 0, charsPerToken: null }]),
);

/**
 * Stateful conversation session. See the module header for the event contract.
 * The constructor accepts the same options as `askAgent()` plus session-specific
 * `memory`, `context`, `countTokens` and `eventLevel` settings.
 */
export class AgentSession {
	/**
	 * @param {object} [options]
	 * @param {object} options.provider Provider config passed to `askAgent()`.
	 * @param {string} [options.system] System prompt prepended to every turn.
	 * @param {(event: object) => void} [options.onEvent] Receives one event per
	 *   meaningful step (`recall`, `grounding`, `compaction_start`, `done`, ...).
	 * @param {object|MemoryStore} [options.memory] Memory config or an existing store.
	 * @param {object} [options.context] `limit`, `thresholdPercent`, `maxSummaryChars`,
	 *   `injectionBudgetRatio`, `compactionCooldownTurns` and verification band.
	 * @param {(messages: Array, options: object) => Promise<string>} [options.summarize]
	 * @param {boolean|object} [options.summarizeWithModel] Let the session write
	 *   compactions with its own provider. An object may carry `askFn`, `prompt`,
	 *   `provider`, `maxInputChars` and `maxOutputChars`.
	 * @param {boolean|object} [options.webDecisionWithModel] Let the session ask
	 *   its own provider whether the turn needs a web lookup. An object may carry
	 *   `askFn`, `prompt`, `provider`, `maxInputChars` and `maxQueryChars`.
	 * @param {boolean|object} [options.webDecisionPrefilter] Try the cheap
	 *   deterministic classifier first. It only decides obvious turns; anything
	 *   ambiguous still goes to `webDecisionWithModel`. An object may carry
	 *   `maxQueryChars`.
	 * @param {"off"|"block"|object} [options.groundingPolicy] `block` verifies
	 *   claims and cited URLs BEFORE the answer enters history/memory and
	 *   replaces unsupported answers with an honest fallback. An object may
	 *   carry `mode`, `fallback` (string or function), `minConfidence` and
	 *   `officialDocsRescue` (`true` or `{ verify, verifyFetchImpl,
	 *   verifyTimeoutMs, maxVerifyPages, hosts, patterns }`): rescue answers
	 *   whose only unverified citations check out by FETCHING the cited pages
	 *   (default) or against a caller-supplied host/pattern policy. The kit
	 *   ships no domain lists. Default: `off`.
	 * @param {"auto"|"model"|"deterministic"} [options.webDecision="auto"] How the
	 *   turn decides web search. `"auto"` keeps the legacy chain (prefilter →
	 *   router → regex) EXCEPT when the turn carries the `web_search` tool and
	 *   native tool calling is detected, in which case the model decides.
	 *   `"model"` always lets the model decide; `"deterministic"` is the 0.4
	 *   behaviour.
	 * @param {(options: object) => Promise<object>} [options.webSearchFn] Search implementation. Defaults to `webSearch()`.
	 * @param {Function} [options.countTokens] `async ({text, provider, signal}) => number`.
	 * @param {"full"|"compact"} [options.eventLevel] `compact` buffers deltas into
	 *   one `answer_text` event; `full` is the default.
	 * @param {boolean|object} [options.runtimeProfiling] Optional pre-prompt probe. An object may carry `probe`, `prompt` and `signal`. Without `probe`, the profile is static and makes no provider call.
	 *   Changing the provider/model with `setProvider()` emits `provider_changed`
	 *   and forces capability re-detection for the next turn.
	 */
	constructor(sessionOptions = {}) {
		const {
		provider,
		system = "",
		onEvent,
		memory = {},
		context = {},
		summarize,
		summarizeWithModel = false,
		webDecisionWithModel = false,
		webDecisionPrefilter = false,
		groundingPolicy = "off",
		/**
		 * v0.8.1: host-supplied policy hints for the deterministic policies
		 * (namedSites, webIntentTerms, fileDescriptors, genericCapitalized,
		 * codeCorrectionMarkers, taskMarkers, languageMarkers). Empty defaults:
		 * without config only the structural rules apply.
		 */
		policyConfig,
		/**
		 * v0.8.1: `(hosts: string[]) => void` — trust-by-evidence feedback.
		 * Called with the hostnames whose citations PASSED fetch verification,
		 * so the host can persist them (the "Allow always" pattern) and skip
		 * re-fetching on later turns. The kit never stores them itself.
		 */
		onVerifiedHosts,
		/**
		 * In-memory harness context (AGENTS.md / PROGRESS.md / feature list /
		 * DECISIONS.md / verification command equivalents). The kit never reads
		 * files: the host passes the data and may persist snapshots through
		 * `onHarnessStateChange`.
		 */
		harness = {},
		onHarnessStateChange,
		/**
		 * P1: cómo se decide la búsqueda web.
		 * - "auto" (default): cadena legacy (prefilter → router → regex), con un
		 *   cambio: si el turno lleva tool web_search y el modelo tiene tool
		 *   calling nativo DETECTADO, el modelo decide (sin pre-search ni regex).
		 * - "model": siempre model-driven para turnos con la tool disponible.
		 * - "deterministic": comportamiento 0.4 (regex decide).
		 */
		webDecision = "auto",
		/**
		 * v0.8.3: opt-in quality gates, checked on the non-streaming answer.
		 * `{ degenerate: true }` retries once when `looksDegenerate()` fires;
		 * `language: "es"` retries once when the answer violates an explicit
		 * "responde en español" in the request. A still-unusable retry becomes
		 * an empty answer so the existing no-answer machinery takes over.
		 * @type {object|undefined}
		 */
		qualityGate,
		config,
		configOptions,
		webSearchFn,
		askAgentFn = defaultAskAgent,
		streaming = true,
		countTokens,
		eventLevel = "full",
		runtimeProfiling = null,
		...defaults
		} = sessionOptions;
		this.provider = provider;
		this.system = system;
		this.onEvent = typeof onEvent === "function" ? onEvent : null;
		this.defaults = defaults;
		this.askAgentFn = askAgentFn;
		this.webSearchFn = typeof webSearchFn === "function" ? webSearchFn : null;
		this.streaming = streaming !== false;
		this.summarize = typeof summarize === "function" ? summarize : null;
		this.summarizeWithModel = summarizeWithModel === true || isPlainObject(summarizeWithModel);
		this.summarizeModelOptions = isPlainObject(summarizeWithModel) ? summarizeWithModel : {};
		this.webDecisionWithModel = webDecisionWithModel === true || isPlainObject(webDecisionWithModel);
		this.webDecisionOptions = isPlainObject(webDecisionWithModel) ? webDecisionWithModel : {};
		this.webDecisionPrefilter = webDecisionPrefilter === true || isPlainObject(webDecisionPrefilter);
		this.webDecisionPrefilterOptions = isPlainObject(webDecisionPrefilter) ? webDecisionPrefilter : {};
		this.webDecision = ["auto", "model", "deterministic"].includes(webDecision) ? webDecision : "auto";
		this.groundingPolicyMode = (isPlainObject(groundingPolicy)
			? (groundingPolicy.mode ?? groundingPolicy.policy)
			: groundingPolicy) === "block" ? "block" : "off";
		this.groundingPolicyOptions = isPlainObject(groundingPolicy) ? groundingPolicy : {};
		// v0.8.1: policy hints are HOST-supplied (empty defaults, like the
		// permission models of OpenCode/Claude Code). `onVerifiedHosts` closes
		// the trust-by-evidence loop: domains that passed fetch verification.
		this.policyConfig = policyConfigFrom(sessionOptions);
		this.onVerifiedHosts = typeof onVerifiedHosts === "function" ? onVerifiedHosts : null;
		this.qualityGate = isPlainObject(qualityGate)
			? { degenerate: qualityGate.degenerate === true, language: typeof qualityGate.language === "string" ? qualityGate.language : null }
			: null;
		// Harness context is host-owned data. No filesystem access happens here;
		// persistence is delegated to `onHarnessStateChange` when provided.
		this.harness = createHarnessContext(harness);
		this.onHarnessStateChange = typeof onHarnessStateChange === "function"
			? onHarnessStateChange
			: null;
		// `minConfidence` avoids discarding an answer when the injected sources
		// are too thin to support a strong claim. Default keeps legacy behaviour.
		const requestedConfidence = String(this.groundingPolicyOptions.minConfidence ?? "low").toLowerCase();
		this.minGroundingConfidence = ["low", "medium", "high"].includes(requestedConfidence) ? requestedConfidence : "low";
		this.config = config ?? null;
		this.configOptions = configOptions;

		// The profile exists immediately: explicit config, registered detectors
		// and adapter capabilities need no provider call. An optional probe can
		// refine it before the first prompt without changing the default path.
		this.runtimeProfiling = runtimeProfiling === true
			? {}
			: (isPlainObject(runtimeProfiling) ? runtimeProfiling : null);
		this.runtimeSignals = { chars: 0, chunks: 0 };
		this.runtimeProfile = resolveRuntimeProfile(provider, this.runtimeSignals);
		this.runtimeProfilePromise = this.startRuntimeProfileProbe(provider);

		this.contextOptions = isPlainObject(context) ? context : {};
		this.thresholdPercent = finite(this.contextOptions.thresholdPercent ?? 90, 90);
		this.maxSummaryChars = finite(this.contextOptions.maxSummaryChars ?? 2400, 2400);
		// Histeresis: no compactar dos turnos seguidos salvo que el uso sea
		// extremo. Evita la cascada de compactaciones que vimos con el modelo
		// pequeño cuando un turno largo disparaba el umbral una y otra vez.
		this.compactionCooldownTurns = finite(this.contextOptions.compactionCooldownTurns ?? 2, 2);
		this.urgentCompactionPercent = finite(this.contextOptions.urgentCompactionPercent ?? 150, 150);
		// Banda de incertidumbre: si el estimado cae aquí y hay un contador de
		// tokens del proveedor, se cuenta de verdad ANTES de decidir.
		this.verifyBandStartPercent = finite(
			this.contextOptions.verifyBandStartPercent ?? this.thresholdPercent - 20,
			this.thresholdPercent - 20,
		);
		this.verifyBandEndPercent = finite(
			this.contextOptions.verifyBandEndPercent ?? this.thresholdPercent + 40,
			this.thresholdPercent + 40,
		);
		// Fraction of the free context that may be filled by injected recaps.
		// The rest is reserved for the answer and for other injections (tools,
		// recall) that `askAgent()` appends after this decision.
		this.injectionBudgetRatio = Math.min(1, Math.max(0, finite(
			this.contextOptions.injectionBudgetRatio ?? 0.6,
			0.6,
		)));
		// Tokens reserved for the model's answer before any recap is injected.
		const reserve = this.contextOptions.outputReserveTokens ?? this.contextOptions.reserveOutputTokens;
		this.outputReserveTokens = Number.isFinite(Number(reserve)) && Number(reserve) >= 0 ? Number(reserve) : null;
		const counter = countTokens ?? this.contextOptions.countTokens;
		this.countTokens = typeof counter === "function" ? counter : null;
		this.eventLevel = eventLevel === "compact" ? "compact" : "full";
		this.contextLimitOverride = finite(
			this.contextOptions.limit ?? this.contextOptions.limitTokens ?? this.contextOptions.contextLength,
			null,
		);

		this.history = [];
		this.turn = 0;
		this.lastCompactionTurn = -Infinity;
		this.lastProviderUsedPercent = null;
		this.grounding = null;
		this.deltaBuffer = "";
		// Nombres de adjuntos vistos en turnos anteriores. El presupuesto del
		// recap de memoria puede recortar el primer turno, pero el filename es
		// la pista más fiable sobre el lugar de una imagen. (H11) se recorta.
		this.entityHints = [];
		// Calibración del tokenizador: `delta = real − local` CON SIGNO. Guardar
		// solo `max(0, delta)` nos impedía aprender que sobreestimamos. `byType`
		// separa media/docs/web/tools porque su coste por carácter es muy
		// distinto (las URLs y el markdown de una búsqueda tokenizan mal).
		this.calibration = {
			samples: 0,
			delta: 0,
			charsPerToken: null,
			imageTokens: null,
			byType: createEmptyTypeCalibration(),
			last: null,
		};
		this.memory = memory instanceof MemoryStore
			? memory
			: new MemoryStore({
				...(isPlainObject(memory) ? memory : {}),
				config: memory?.config ?? config,
				configOptions: memory?.configOptions ?? configOptions,
			});
	}

	/**
	 * @returns {object} JSON-serializable harness snapshot.
	 */
	harnessState() {
		return harnessSnapshot(this.harness);
	}

	/**
	 * Merges a partial harness update (progress, features, decisions,
	 * instructions, verification commands) and notifies the host.
	 *
	 * @param {object} [patch]
	 * @returns {object} The new snapshot.
	 */
	updateHarness(patch = {}) {
		this.harness = mergeHarnessContext(this.harness, patch);
		const snapshot = harnessSnapshot(this.harness);
		this.emit("harness_state", { harness: snapshot });
		this.notifyHarnessChange(snapshot);
		return snapshot;
	}

	/**
	 * Stores a verification result and notifies the host. Persistence failures
	 * never break a turn.
	 *
	 * @param {boolean|object} result
	 * @returns {object} The new snapshot.
	 */
	setVerification(result) {
		const normalized = normalizeVerificationResult(result);
		this.harness = mergeHarnessContext(this.harness, { verification: { last: normalized } });
		const snapshot = harnessSnapshot(this.harness);
		this.emit("verification", { verification: normalized });
		this.notifyHarnessChange(snapshot);
		return snapshot;
	}

	/**
	 * Runs the host-supplied `harness.verify()` (e.g. `make check`) and records
	 * the result. Never throws: a failing verifier is reported as `ok: false`.
	 *
	 * @returns {Promise<object>}
	 */
	async runVerification() {
		if (typeof this.harness.verify !== "function") {
			return { skipped: true, reason: "no harness.verify function configured" };
		}
		try {
			const result = await this.harness.verify();
			this.setVerification(result);
			return { skipped: false, ...normalizeVerificationResult(result) };
		} catch (error) {
			this.setVerification({ ok: false, output: String(error?.message || error) });
			return { skipped: false, ...normalizeVerificationResult({ ok: false }) };
		}
	}

	/**
	 * @returns {string} Harness block for the system prompt ("" when empty).
	 */
	renderHarnessPrompt() {
		return renderHarnessPrompt(this.harness);
	}

	/** @param {object} snapshot @returns {void} */
	notifyHarnessChange(snapshot) {
		if (typeof this.onHarnessStateChange !== "function") return;
		try {
			const result = this.onHarnessStateChange(snapshot);
			if (result && typeof result.catch === "function") result.catch(() => {});
		} catch (_error) {
			// Host persistence must never break the agent loop.
		}
	}

	/**
	 * Serializes the live conversation (history, calibration, harness, memory
	 * episodes) so a host without a filesystem can persist it wherever it wants.
	 *
	 * @returns {object}
	 */
	toJSON() {
		return {
			version: 1,
			provider: this.provider,
			system: this.system,
			turn: this.turn,
			history: this.history.map((message) => ({ ...message })),
			entityHints: [...this.entityHints],
			calibration: JSON.parse(JSON.stringify(this.calibration)),
			harness: harnessSnapshot(this.harness),
			memory: typeof this.memory.toJSON === "function"
				? this.memory.toJSON()
				: { episodes: [] },
		};
	}

	/**
	 * Rebuilds a session from `toJSON()`. Pass `verify` to re-attach the
	 * host-run verification callback (functions do not survive JSON).
	 *
	 * @param {object} [snapshot]
	 * @param {object} [options] Extra AgentSession options / overrides.
	 * @returns {AgentSession}
	 */
	static restore(snapshot = {}, options = {}) {
		const session = new AgentSession({
			...options,
			provider: options.provider ?? snapshot.provider,
			system: options.system ?? snapshot.system,
			harness: options.harness ?? restoreHarnessContext(snapshot.harness, { verify: options.verify }),
		});
		session.turn = Number(snapshot.turn) || 0;
		session.history = Array.isArray(snapshot.history)
			? snapshot.history.map((message) => ({ ...message }))
			: [];
		session.entityHints = Array.isArray(snapshot.entityHints) ? [...snapshot.entityHints] : [];
		if (isPlainObject(snapshot.calibration)) {
			session.calibration = { ...session.calibration, ...snapshot.calibration };
		}
		if (snapshot.memory && typeof session.memory.restore === "function") {
			session.memory.restore(snapshot.memory);
		}
		return session;
	}

	/**
	 * Starts an optional probe at construction/model change. With no configured
	 * probe this resolves immediately and makes no provider call.
	 *
	 * @param {object} provider
	 * @param {object} [options]
	 * @returns {Promise<object>} The current profile.
	 */
	startRuntimeProfileProbe(provider, { prompt, signal } = {}) {
		const probe = this.runtimeProfiling?.probe;
		if (typeof probe !== "function") {
			return Promise.resolve(this.runtimeProfile);
		}
		const probePrompt = prompt ?? this.runtimeProfiling.prompt ?? null;
		const probeSignal = signal ?? this.runtimeProfiling.signal ?? null;
		return probeRuntimeProfile({
			probe,
			provider,
			prompt: probePrompt,
			signal: probeSignal,
		}).then((profile) => {
			if (profile) {
				this.runtimeProfile = profile;
				this.emit("runtime_profile", { profile, source: profile.source, reason: profile.reason });
			}
			return this.runtimeProfile;
		}).catch((error) => {
			this.emit("runtime_profile_error", {
				code: error?.code ?? "RUNTIME_PROFILE_ERROR",
				message: String(error?.message ?? error),
			});
			return this.runtimeProfile;
		});
	}

	/**
	 * Returns the profile, awaiting an opt-in probe when configured.
	 *
	 * @param {object} [options]
	 * @param {string} [options.prompt]
	 * @param {AbortSignal} [options.signal]
	 * @returns {Promise<object>}
	 */
	async profileModel({ prompt, signal } = {}) {
		if (this.runtimeProfiling?.probe && (prompt != null || signal != null)) {
			this.runtimeProfilePromise = this.startRuntimeProfileProbe(this.provider, { prompt, signal });
		}
		if (this.runtimeProfilePromise) await this.runtimeProfilePromise;
		return this.runtimeProfile;
	}

	/**
	 * Changes the provider/model for subsequent turns and refreshes the profile
	 * synchronously. Call `await session.profileModel()` to include an opt-in
	 * probe before the next prompt.
	 *
	 * Requisito explícito del host: al cambiar de proveedor/modelo las
	 * capacidades se vuelven a detectar. La detección por turno ya re-resuelve
	 * (`resolveProviderAndLimit` usa la caché por URL); aquí además se
	 * INVALIDA la caché de `/api/tags` para forzar una lectura fresca del
	 * servidor (un modelo puede haberse descargado justo ahora).
	 *
	 * @param {object} provider
	 * @returns {object} The freshly resolved static profile.
	 */
	setProvider(provider) {
		this.provider = provider;
		this.runtimeSignals = { chars: 0, chunks: 0 };
		this.runtimeProfile = resolveRuntimeProfile(provider, this.runtimeSignals);
		this.runtimeProfilePromise = this.startRuntimeProfileProbe(provider);
		const baseUrl = isPlainObject(provider) ? (provider.baseUrl ?? provider.baseURL) : undefined;
		if (baseUrl || (isPlainObject(provider) && String(provider?.provider ?? "").toLowerCase().includes("ollama"))) {
			clearOllamaModelCache(baseUrl);
		}
		this.emit("provider_changed", {
			provider: isPlainObject(provider) ? (provider.provider ?? provider.modelProvider ?? null) : String(provider ?? null),
			model: isPlainObject(provider) ? (provider.model ?? null) : null,
			message: "Provider changed: capabilities will be re-detected on the next turn.",
		});
		return this.runtimeProfile;
	}

	/** @returns {string|null} The compacted summary, or null before any compaction. */
	get summary() {
		const summaries = this.history
			.filter((message) => message?.role === "system")
			.map(messageText)
			.filter(Boolean);
		return summaries.length ? summaries.join("\n\n") : null;
	}

	/**
	 * Emits one aggregated event. In `compact` mode, answer deltas and provider
	 * thinking are buffered instead of forwarded.
	 *
	 * @param {string} type Event name.
	 * @param {object} [data] Event payload; `at` and `turn` are added here.
	 * @returns {object} The assembled event.
	 */
	emit(type, data = {}) {
		const event = { type, at: new Date().toISOString(), turn: this.turn, ...data };
		// Los deltas son útiles para la UI en vivo, pero inundan a cualquier
		// consumidor que solo quiere hitos. `eventLevel: "compact"` los acumula
		// y emite un único `answer_text` al terminar. El modo completo sigue
		// siendo el default para no romper integraciones existentes.
		if (this.eventLevel === "compact"
			&& (type === "answer_delta" || (type === "thinking" && data.phase === "provider"))) {
			if (type === "answer_delta" && typeof data.text === "string") this.deltaBuffer += data.text;
			return event;
		}
		if (typeof this.onEvent === "function") {
			try { this.onEvent(event); } catch {}
		}
		return event;
	}

	/**
	 * Honest replacement for an answer that failed grounding. The host can pass
	 * its own string/function via `groundingPolicy.fallback`; the default keeps
	 * the toolkit language-neutral and still shows what the sources actually
	 * said instead of a bare refusal.
	 */
	async buildGroundingFallback({ answer, grounding, sourceCheck, recap }) {
		const context = { answer, grounding, sourceCheck, recap, reason: "grounding", short };
		const custom = this.groundingPolicyOptions.fallback;
		if (typeof custom === "function") {
			try {
				const text = String((await custom(context)) || "").trim();
				if (text) return text;
			} catch {}
		}
		if (typeof custom === "string" && custom.trim()) return custom.trim();
		// Deliberately do NOT repeat the unsupported names or URLs here: the
		// fallback itself is persisted, and echoing the hallucination would seed
		// it back into the next turn. Details stay in the `grounding` event.
		const lines = ["I can't verify all of that answer from the sources I found, so I won't present it as a fact."];
		const facts = String(recap || "").split(/\n\n(?:Use these results|Usa estos resultados)/i)[0].trim();
		if (facts) lines.push(`What the sources say:\n${short(facts, 1200)}`);
		return lines.join("\n\n");
	}

	/**
	 * A refusal emitted AFTER a successful lookup is different from a refusal
	 * with no data: the sources are already in the prompt, so persisting the
	 * bare "I don't know" only teaches the small model to repeat it forever.
	 * Replace it with what the sources actually said, using the same host
	 * fallback hook as grounding (with an explicit `reason`).
	 */
	async buildNoAnswerAfterSearchFallback({ answer, recap, query }) {
		const context = { answer, recap, query, reason: "no-answer-after-search", short };
		const custom = this.groundingPolicyOptions.fallback;
		if (typeof custom === "function") {
			try {
				const text = String((await custom(context)) || "").trim();
				if (text) return text;
			} catch {}
		}
		if (typeof custom === "string" && custom.trim()) return custom.trim();
		const facts = String(recap || "").split(/\n\n(?:Use these results|Usa estos resultados)/i)[0].trim();
		return facts
			? `The lookup returned these sources:\n${short(facts, 1200)}`
			: "The lookup returned no usable text.";
	}

	/** @returns {object} Turn count, history size, memory stats, calibration and last grounding. */
	stats() {
		return {
			turns: this.turn,
			historyMessages: this.history.length,
			memory: this.memory.stats(),
			calibration: { ...this.calibration },
			lastCompactionTurn: Number.isFinite(this.lastCompactionTurn) ? this.lastCompactionTurn : null,
			grounding: this.grounding ? {
				ok: this.grounding.ok,
				unsupported: this.grounding.unsupported,
				blocked: this.grounding.blocked === true,
				sourceOk: this.grounding.sourceCheck?.ok ?? null,
			} : null,
			noAnswerReplaced: this.lastNoAnswerReplaced === true,
		};
	}

	/**
	 * Resolves the effective provider and its context limit.
	 *
	 * @param {object} provider Provider config.
	 * @param {AbortSignal} [signal]
	 * @returns {Promise<{provider: object, limit: number|null}>}
	 */
	async resolveProviderAndLimit(provider, signal) {
		// H14: la detección trae ventana Y capacidades reales del modelo; la
		// caché por URL la hace barata. H2: fallback conservador por familia.
		const enriched = await withDetectedCapabilities(provider, { signal });
		const limit = this.contextLimitOverride ?? resolveEffectiveContextLimit(enriched);
		return { provider: enriched, limit: finite(limit, null) };
	}

	/**
 * @param {string} type Injection type: `media`, `documents`, `web` or `tools`.
 * @returns {number} Learned chars/token or a conservative default.
 */
	typeCharsPerToken(type) {
		const learned = this.calibration.byType?.[type]?.charsPerToken;
		if (Number.isFinite(learned) && learned > 0) return learned;
		return DEFAULT_CHARS_PER_TOKEN[type] ?? 4;
	}

	/**
	 * Tokens that `estimateMessagesTokens()` cannot see: web/tool recaps,
	 * documents and image buffers are appended later by `askAgent()`.
	 *
	 * @param {string} text Incoming user text.
	 * @param {object} [askOptions] Per-turn `askAgent()` options.
	 * @returns {number} Predicted extra tokens.
	 */
	predictInjectionTokens(text, askOptions = {}) {
		const web = isPlainObject(askOptions.webSearch) ? askOptions.webSearch : {};
		const wantsWeb = askOptions.preSearch === true
			|| askOptions.preSearch === "always"
			|| looksLikeWebQuery(String(text ?? ""), { policyConfig: this.policyConfig })
			|| web.preSearch === true;
		const webChars = wantsWeb ? finite(web.maxInjectedContextChars, 2200) : 0;
		const docChars = Math.min(4000, Array.isArray(askOptions.documents) ? askOptions.documents.length * 1200 : 0);
		const images = (Array.isArray(askOptions.images) ? askOptions.images.length : 0)
			+ (Array.isArray(askOptions.attachments)
				? askOptions.attachments.filter((item) => item?.kind === "image").length
				: 0);
		const imageTokens = Number.isFinite(this.calibration.imageTokens) && this.calibration.imageTokens > 0
			? this.calibration.imageTokens
			: 384;
		return Math.round(webChars / this.typeCharsPerToken("web"))
			+ Math.round(docChars / this.typeCharsPerToken("documents"))
			+ Math.round(images * imageTokens);
	}

	/**
 * @param {string} text Incoming user text.
 * @param {string} [systemText] Effective system prompt.
 * @param {boolean} [includeHistory=true]
 * @returns {number} Estimated tokens of the pre-injection prompt.
 */
	estimatePromptTokens(text, systemText = "", includeHistory = true) {
		const messages = [];
		if (systemText) messages.push({ role: "system", content: systemText });
		if (includeHistory) messages.push(...this.history);
		if (text != null && String(text) !== "") {
			messages.push({ role: "user", content: String(text) });
		}
		return estimateMessagesTokens(messages);
	}

	/**
	 * Estimates prompt usage before asking the model.
	 *
	 * @param {string} text Incoming user text.
	 * @param {string} systemText Effective system prompt.
	 * @param {number|null} limit Context limit.
	 * @param {number} [injectedTokens] Predicted recap/tool injection cost.
	 * @returns {object} `estimatedTokens`, `usedPercent`, `contextLimit` and `injectedTokens`.
	 */
	estimateUsage(text, systemText, limit, injectedTokens = 0) {
		const messages = [];
		if (systemText) messages.push({ role: "system", content: systemText });
		messages.push(...this.history);
		if (text != null && String(text) !== "") {
			messages.push({ role: "user", content: String(text) });
		}
		const injected = Math.max(0, finite(injectedTokens, 0));
		const estimatedTokens = estimateMessagesTokens(messages) + injected;
		const contextLimit = finite(limit, null);
		const usedPercent = contextLimit ? (estimatedTokens / contextLimit) * 100 : 0;
		return {
			estimatedTokens,
			contextLimit,
			usedPercent: Number(usedPercent.toFixed(2)),
			injectedTokens: injected,
			messageCount: messages.length,
		};
	}

	/** Counts the real prompt in the uncertainty band, before compacting. */
	/**
	 * Replaces the heuristic estimate with an exact count when `countTokens` is
	 * configured and the estimate falls in the uncertainty band. Agents should
	 * rely on the `context_verified` event to observe this decision.
	 *
	 * @param {object} options
	 * @param {object} options.usage Previous estimate.
	 * @param {string} options.text Incoming text.
	 * @param {string} options.systemText Effective system prompt.
	 * @param {object} options.provider Provider config.
	 * @param {AbortSignal} [options.signal]
	 * @returns {Promise<object>} The verified or original usage.
	 */
	async verifyUsageWithCounter({ usage, text, systemText, provider, signal }) {
		if (!this.countTokens || !usage.contextLimit) return usage;
		if (usage.usedPercent < this.verifyBandStartPercent || usage.usedPercent > this.verifyBandEndPercent) {
			return usage;
		}
		const messages = [];
		if (systemText) messages.push({ role: "system", content: systemText });
		messages.push(...this.history, { role: "user", content: String(text ?? "") });
		try {
			const counted = await this.countTokens({
				messages,
				text,
				system: systemText,
				provider,
				signal,
			});
			const tokens = finite(counted?.tokens ?? counted, null);
			if (!Number.isFinite(tokens) || tokens < 0) return usage;
			// `countTokens` only sees the messages we build here; `askAgent()`
			// appends recaps afterwards. Dropping `injectedTokens` here made a
			// verified turn look smaller than the prompt the provider receives.
			const injectedTokens = finite(usage.injectedTokens, 0);
			const estimatedTokens = tokens + injectedTokens;
			const usedPercent = Number(((estimatedTokens / usage.contextLimit) * 100).toFixed(2));
			this.emit("context_verified", {
				source: "countTokens",
				estimatedTokensBefore: usage.estimatedTokens,
				usedPercentBefore: usage.usedPercent,
				exactMessageTokens: tokens,
				injectedTokens,
				exactTokens: estimatedTokens,
				usedPercent,
			});
			return { ...usage, estimatedTokens, usedPercent, verified: true };
		} catch (error) {
			this.emit("context_verification_failed", {
				message: error?.message ?? String(error),
				fallback: "heuristic",
			});
			return usage;
		}
	}

	/**
	 * Learns from the provider's `prompt_tokens`. The delta keeps its sign so a
	 * persistent overestimate can be corrected too.
	 */
	recordCalibration({
		delta,
		injectedChars = 0,
		images = 0,
		estimatedByProvider = false,
		injectedContext = {},
	} = {}) {
		const calibration = this.calibration;
		if (!Number.isFinite(delta) || estimatedByProvider) return calibration;
		const previousDelta = calibration.samples ? calibration.delta : delta;
		calibration.delta = Number((0.3 * delta + 0.7 * previousDelta).toFixed(2));
		calibration.samples += 1;
		const breakdown = isPlainObject(injectedContext) ? injectedContext : {};
		const charsByType = Object.fromEntries(INJECTION_TYPES.map((type) => [
			type,
			finite(breakdown[type], 0),
		]));
		const totalChars = INJECTION_TYPES.reduce((sum, type) => sum + charsByType[type], 0);
		const effectiveChars = totalChars > 0 ? totalChars : finite(injectedChars, 0);
		calibration.last = { turn: this.turn, delta, injectedChars: effectiveChars, images, injectedContext: charsByType };

		if (effectiveChars > 0 && delta > 0) {
			const observed = effectiveChars / delta;
			calibration.charsPerToken = calibration.charsPerToken == null
				? observed
				: Number((0.3 * observed + 0.7 * calibration.charsPerToken).toFixed(3));
			// Reparto proporcional por tipo. No es una medición directa, pero
			// evita que una búsqueda con URLs contamine el coste de los documentos.
			for (const type of INJECTION_TYPES) {
				const chars = charsByType[type];
				if (chars <= 0) continue;
				const tokens = (delta * chars) / effectiveChars;
				if (!(tokens > 0)) continue;
				const observedType = chars / tokens;
				const entry = calibration.byType[type];
				entry.charsPerToken = entry.samples === 0
					? observedType
					: Number((0.3 * observedType + 0.7 * entry.charsPerToken).toFixed(3));
				entry.samples += 1;
				entry.chars += chars;
				entry.tokens = Number((entry.tokens + tokens).toFixed(1));
			}
		}
		if (images > 0 && delta > 0) {
			const textChars = charsByType.media > 0 ? charsByType.media : effectiveChars;
			const textTokens = textChars / this.typeCharsPerToken("media");
			const perImage = Math.max(0, (delta - textTokens) / images);
			calibration.imageTokens = calibration.imageTokens == null
				? perImage
				: Number((0.3 * perImage + 0.7 * calibration.imageTokens).toFixed(1));
		}
		return calibration;
	}

	/**
	 * Writes the compaction summary with the session's own provider. It calls
	 * `askAgent()` directly, never `askAgentFn`: that callback belongs to the
	 * host's chat turn (tools, files, web search) and must not run to summarize.
	 *
	 * @param {Array<object>} messages
	 * @param {object} [options]
	 * @param {AbortSignal} [options.signal]
	 * @returns {Promise<string>} Empty text means "use defaultSummarize".
	 */
	async modelSummarize(messages = [], { signal } = {}) {
		const options = this.summarizeModelOptions;
		const maxInputChars = Math.max(1000, finite(options.maxInputChars ?? MODEL_SUMMARY_MAX_INPUT_CHARS, MODEL_SUMMARY_MAX_INPUT_CHARS));
		const maxOutputChars = Math.min(this.maxSummaryChars, Math.max(200, finite(options.maxOutputChars ?? this.maxSummaryChars, this.maxSummaryChars)));
		const transcript = buildModelSummaryTranscript(messages, maxInputChars);
		if (!transcript) return "";
		const askFn = typeof options.askFn === "function" ? options.askFn : defaultAskAgent;
		try {
			const result = await askFn({
				provider: isPlainObject(options.provider) ? options.provider : this.provider,
				system: String(options.prompt || modelSummaryPrompt(maxOutputChars)),
				messages: [{ role: "user", content: `CONVERSACIÓN:\n${transcript}` }],
				preSearch: false,
				tools: {},
				maxToolRounds: 1,
				signal,
			});
			const text = String((result && result.text) || "");
			if (looksLikeModelSummaryRefusal(text)) return "";
			return boundModelSummary(text, maxOutputChars);
		} catch {
			// The deterministic summarizer is the safety net for provider errors.
			return "";
		}
	}

	/**
	 * Cheap first pass. It only answers for structurally unambiguous turns, so
	 * the model router is still consulted for everything in between. Returning
	 * a decision here skips one provider call for that turn.
	 *
	 * @param {object} input Same shape as `decideWebSearch()`.
	 * @returns {{search: boolean, query: string, source: string}|null}
	 */
	prefilterWebSearch({ text, quotedText = "" }) {
		if (!this.webDecisionPrefilter) return null;
		const maxQueryChars = Math.min(
			1000,
			Math.max(40, finite(this.webDecisionPrefilterOptions.maxQueryChars ?? WEB_DECISION_MAX_QUERY_CHARS, WEB_DECISION_MAX_QUERY_CHARS)),
		);
		const decision = prefilterWebDecision({ text, quotedText, maxQueryChars, policyConfig: this.policyConfig });
		if (!decision) return null;
		this.emit("web_decision", {
			...decision,
			preview: short(String(text ?? ""), 240),
			message: decision.search
				? `Policy requires web search for "${short(decision.query, 120)}".`
				: "Policy decided no web search is needed.",
		});
		return decision;
	}

	/**
	 * Asks the session's own provider whether this turn needs a web lookup and,
	 * when it does, for a compact standalone query. This replaces topic lists
	 * with a generic decision: new domains and languages need no regex changes.
	 *
	 * It calls `askAgent()` directly, never `askAgentFn`: the host callback is
	 * the chat turn (tools, files, delivery) and must not run to classify a turn.
	 * No tools and no pre-search are passed, so the router cannot recurse.
	 *
	 * @param {object} input
	 * @param {string} input.text User message.
	 * @param {string} [input.quotedText] Message the user is replying to.
	 * @param {string} [input.context] Proper nouns from memory/attachments.
	 * @param {object} [input.provider] Effective provider for this turn.
	 * @param {AbortSignal} [input.signal]
	 * @returns {Promise<{search: boolean, query: string}|null>} Null means the
	 *   deterministic policy should decide (provider error or bad output).
	 */
	async decideWebSearch({ text, quotedText = "", context = "", provider, signal } = {}) {
		if (!this.webDecisionWithModel || !String(text || "").trim()) return null;
		const options = this.webDecisionOptions;
		const maxInputChars = Math.max(500, finite(options.maxInputChars ?? WEB_DECISION_MAX_INPUT_CHARS, WEB_DECISION_MAX_INPUT_CHARS));
		const maxQueryChars = Math.min(1000, Math.max(40, finite(options.maxQueryChars ?? WEB_DECISION_MAX_QUERY_CHARS, WEB_DECISION_MAX_QUERY_CHARS)));
		const askFn = typeof options.askFn === "function" ? options.askFn : defaultAskAgent;
		const input = buildWebDecisionInput({ text, quotedText, context }, maxInputChars);
		if (!input) return null;

		try {
			const result = await askFn({
				provider: isPlainObject(options.provider) ? options.provider : (provider ?? this.provider),
				system: String(options.prompt || webDecisionPrompt(maxQueryChars)),
				messages: [{ role: "user", content: input }],
				preSearch: false,
				tools: {},
				maxToolRounds: 1,
				signal,
			});
			const decision = parseWebDecision(result?.text ?? result, { maxQueryChars });
			this.emit("web_decision", {
				source: "model",
				deprecated: true,
				search: decision?.search ?? null,
				query: decision?.query ?? "",
				chars: input.length,
				preview: input.slice(0, 240),
				message: decision
					? (decision.search
						? `Model requires web search for "${short(decision.query, 120)}".`
						: "Model decided no web search is needed.")
					: "Model web decision was unparseable; using the deterministic policy.",
			});
			return decision;
		} catch {
			this.emit("web_decision", {
				source: "fallback",
				search: null,
				query: "",
				preview: input.slice(0, 240),
				message: "Model web decision failed; using the deterministic policy.",
			});
			return null;
		}
	}

	/**
	 * Builds one flat, bounded summary message. Prior summaries are flattened,
	 * never nested, so repeated compactions do not grow without limit.
	 *
	 * @param {object} options
	 * @param {string} [options.text] Incoming turn to include.
	 * @param {Array<object>} options.turns Live history messages.
	 * @param {Array<string>} options.priorSummaries Older summary messages.
	 * @param {Function} [options.summarize] Custom summarizer; falls back to a deterministic one.
	 * @param {AbortSignal} [options.signal]
	 * @returns {Promise<string>} The summary text, capped at `context.maxSummaryChars`.
	 */
	async buildSummary({ text, turns, priorSummaries, summarize, signal }) {
		// Un resumen previo se reutiliza como texto, no como un turno más: si se
		// volviera a resumir aparecería "- user: Resumen anterior..." anidado en
		// cada compactación y el contenido original se perdería en pocos ciclos.
		// Both headers are accepted so summaries produced by older versions are
		// still flattened instead of nested on the next compaction.
		const headerRe = /^(?:Conversation summary \(compacted context\):|Previous summary:|Recent turns:|Resumen de la conversación \(contexto compactado\):|Resumen anterior:|Turnos recientes:)\s*/i;
		const lines = [];
		const seen = new Set();
		const addLines = (value) => {
			for (const raw of String(value || "").split(/\r?\n/)) {
				const line = short(raw.trim(), 360);
				if (!line) continue;
				// El mismo mensaje resumido en dos ciclos cambia solo el final
				// del truncamiento: compara el inicio normalizado para no
				// duplicarlo y que el resumen no crezca sin límite.
				const key = normalizeForMatch(line.slice(0, 100));
				if (seen.has(key)) continue;
				seen.add(key);
				lines.push(line);
			}
		};

		for (const prior of priorSummaries) {
			let cleaned = String(prior);
			// Cabeceras de compactaciones anteriores; se quitan en bucle porque
			// cada ciclo podía añadir una nueva capa.
			for (let pass = 0; pass < 4; pass += 1) {
				const next = cleaned.replace(headerRe, "");
				if (next === cleaned) break;
				cleaned = next;
			}
			addLines(cleaned);
		}

		const source = [
			...turns,
			...(text ? [{ role: "user", content: String(text) }] : []),
		];
		if (source.length) {
			const summarizer = typeof summarize === "function"
				? summarize
				: this.summarizeWithModel
					? (messages, summaryOptions) => this.modelSummarize(messages, summaryOptions)
					: defaultSummarize;
			let recent = "";
			try {
				recent = String(await summarizer(source, { signal }) || "").trim();
			} catch (error) {
				recent = `[Summary unavailable: ${error?.message || error}]`;
			}
			if (!recent) recent = await defaultSummarize(source);
			addLines(recent);
		}

		// Un único resumen plano y acotado: evita que cada compactación añada
		// secciones ("Resumen anterior" + "Turnos recientes") hasta duplicar
		// el tamaño. Si se excede el presupuesto se descartan las líneas
		// más antiguas, que son las menos útiles para el turno siguiente.
		let total = lines.reduce((sum, line) => sum + line.length + 1, 0);
		let first = 0;
		while (total > this.maxSummaryChars && first < lines.length) {
			total -= lines[first].length + 1;
			first += 1;
		}
		return lines.slice(first).join("\n");
	}

	/**
	 * Replaces the whole live history with one system message holding the
	 * summary, and purges the search index down to that single episode.
	 */
	/**
	 * Replaces live history with a single system message and purges the memory
	 * index down to that summary. Emits `compaction_start`/`compaction_end`.
	 *
	 * @param {object} [options]
	 * @param {string} [options.reason] `context_threshold`, `manual`, etc.
	 * @param {string} [options.text] Incoming turn to preserve in the summary.
	 * @param {string} [options.preview] Short preview for the start event.
	 * @param {object} [options.usage] Usage at the moment compaction was decided.
	 * @param {object} [options.provider]
	 * @param {AbortSignal} [options.signal]
	 * @param {Function} [options.summarize]
	 * @returns {Promise<object>} `{summary, removedMessages, indexEpisodes, usage}`.
	 */
	async runCompaction({ reason, text = "", preview, usage, provider, signal, summarize } = {}) {
		const priorSummaries = this.history
			.filter((message) => message?.role === "system")
			.map(messageText)
			.filter(Boolean);
		const turns = this.history.filter((message) => message?.role !== "system");
		const messagesBefore = this.history.length;
		this.lastCompactionTurn = this.turn;

		this.emit("compaction_start", {
			reason,
			usedPercent: usage?.usedPercent ?? 0,
			estimatedTokens: usage?.estimatedTokens ?? 0,
			contextLimit: usage?.contextLimit ?? null,
			messagesBefore,
			preview: short(String(preview ?? text ?? turns.at(-1)?.content ?? ""), 240),
			message: "Compaction started: only the conversation summary will be kept.",
		});

		const summaryText = await this.buildSummary({
			text,
			turns,
			priorSummaries,
			summarize: summarize ?? this.summarize,
			signal,
		});

		this.history = [{ role: "system", content: `Conversation summary (compacted context):\n${summaryText}` }];
		await this.memory.replaceWithSummary(summaryText, { createdAt: new Date().toISOString() });

		const afterUsage = this.estimateUsage("", this.system, usage?.contextLimit ?? null);
		this.emit("compaction_end", {
			reason,
			summaryChars: summaryText.length,
			removedMessages: messagesBefore,
			archivedTurns: turns.length,
			messagesAfter: this.history.length,
			estimatedTokensAfter: afterUsage.estimatedTokens,
			usedPercentAfter: afterUsage.usedPercent,
			contextLimit: afterUsage.contextLimit,
			indexEpisodes: this.memory.size,
			preview: short(summaryText, 240),
			message: "Compaction finished: the history is now reduced to the summary.",
		});

		return {
			summary: summaryText,
			removedMessages: messagesBefore,
			indexEpisodes: this.memory.size,
			usage: afterUsage,
		};
	}

	/**
	 * Manually compacts the current history.
	 *
	 * @param {object} [options] `reason`, `text`, `provider`, `signal`, `summarize`.
	 * @returns {Promise<object>} The same payload emitted in `compaction_end`.
	 */
	async compact(options = {}) {
		const { provider: providerOverride, signal } = options;
		const provider = providerOverride ?? this.provider;
		const resolved = await this.resolveProviderAndLimit(provider, signal);
		const usage = this.estimateUsage(options.text ?? "", this.system, resolved.limit);
		return this.runCompaction({
			reason: options.reason ?? "manual",
			text: options.text ?? "",
			usage,
			provider: resolved.provider,
			signal,
			summarize: options.summarize,
		});
	}

	/**
	 * Clears history, turn counter and memory index, then emits a `reset` event.
	 *
	 * @param {string} [reason] Why the session was reset.
	 * @returns {void}
	 */
	reset(reason = "manual") {
		this.history = [];
		this.turn = 0;
		this.grounding = null;
		this.deltaBuffer = "";
		this.memory.reset();
		this.emit("reset", { reason, message: "History and memory reset." });
	}

	/**
	 * Processes one turn: optional recall, context compaction, web pre-search,
	 * the model call, grounding and history/memory updates.
	 *
	 * `history`, `prompt`, `messages` and callback options are ignored here,
	 * because the session owns them; all other `askAgent()` options pass through.
	 *
	 * @param {string} text User message.
	 * @param {object} [options]
	 * @param {boolean} [options.recall=true] Search memory before the model call.
	 * @param {object} [options.provider] Per-turn provider override.
	 * @param {boolean|"always"} [options.preSearch] Force deterministic web search.
	 * @param {Array<object>} [options.attachments] Images/documents/audio/video.
	 * @param {AbortSignal} [options.signal]
	 * @returns {Promise<object>} The full `askAgent()` envelope (text, web/tools,
	 *   media, usage, diagnostics). Errors emit an `error` event and are rethrown.
	 */
	async ask(text, options = {}) {
		this.turn += 1;
		const {
			provider: providerOverride,
			system: systemOverride,
			history: _ignoredHistory,
			prompt: _ignoredPrompt,
			messages: _ignoredMessages,
			onEvent: _ignoredOnEvent,
			onTextDelta: _ignoredTextDelta,
			onThinking: _ignoredThinking,
			onToolStart: _ignoredToolStart,
			onToolFinish: _ignoredToolFinish,
			recall = true,
			...askOptions
		} = options;

		try {
			await this.runtimeProfilePromise;
			const provider = providerOverride ?? this.provider;
			const runtimeProfile = providerOverride && providerOverride !== this.provider
				? resolveRuntimeProfile(providerOverride, this.runtimeSignals)
				: this.runtimeProfile;
			const resolved = await this.resolveProviderAndLimit(provider, askOptions.signal);
			const baseSystem = [
				this.system,
				systemOverride,
				this.renderHarnessPrompt(),
				resolveRuntimeGuidance(runtimeProfile).system.join("\n\n"),
			].filter(Boolean).join("\n\n");
			// Cap web injections to the space actually free in this turn. The
			// old fixed limit let a 2k-char recap push the provider past its
			// context window even when the pre-call estimate looked safe.
			const webPrefsForBudget = isPlainObject(askOptions.webSearch) ? askOptions.webSearch : {};
			// Explicit harness settings win over the router. Everything else is
			// decided by the model when the feature is on; the regex remains the
			// fallback for older kits, provider errors and unparseable output.
			const explicitWeb = askOptions.preSearch === true
				|| askOptions.preSearch === "always"
				|| webPrefsForBudget.preSearch === true
				|| Boolean(String(webPrefsForBudget.query || "").trim());
			if (explicitWeb && this.webDecisionWithModel) {
				this.emit("web_decision", {
					source: "explicit",
					search: true,
					query: String(webPrefsForBudget.query || "").trim(),
					preview: short(String(text ?? ""), 240),
					message: "An explicit pre-search/query override wins over the router.",
				});
			}
			const effectiveCapsForDecision = askOptions.capabilities ?? this.defaults.capabilities ?? null;
			// U4: una sola resolución por turno; se reutiliza más abajo.
			const webAllowedForDecision = effectiveCapsForDecision
				? resolveToolCapability("web_search", effectiveCapsForDecision).allowed !== false
				: true;
			const webAllowed = webAllowedForDecision;
			const decisionContext = [
				String(webPrefsForBudget.context || ""),
				...this.entityHints.slice(-4),
				...(Array.isArray(askOptions.attachments)
					? askOptions.attachments.map((item) => String(item?.name || "")).filter(Boolean)
					: []),
			].filter(Boolean).join("\n");
			const decisionQuotedText = String(askOptions.quotedText ?? webPrefsForBudget.quotedText ?? "");
			// P1: el modelo con tool nativa decide por sí mismo; prefilter, router
			// y regex quedan fuera del turno. Sin detección (host custom/mock), la
			// cadena legacy se conserva intacta.
			const turnHasWebTool = (isPlainObject(askOptions.tools) && Boolean(askOptions.tools.web_search))
				|| (isPlainObject(this.defaults.tools) && Boolean(this.defaults.tools.web_search));
			const detectedNativeToolCall = resolved.provider?.runtime?.tools?.nativeToolCall === true
				|| runtimeProfile?.tools?.nativeToolCall === true;
			const modelDrivenTurn = webAllowedForDecision && turnHasWebTool
				&& (this.webDecision === "model" || (this.webDecision === "auto" && detectedNativeToolCall));
			// Cheap policy first: only obvious turns are resolved here, so most
			// chit-chat and every explicit web request skip the router call.
			const policyDecision = webAllowedForDecision && !explicitWeb && !modelDrivenTurn
				? this.prefilterWebSearch({ text, quotedText: decisionQuotedText })
				: null;
			const modelWebDecision = webAllowedForDecision && !explicitWeb && !policyDecision && !modelDrivenTurn
				? await this.decideWebSearch({
					text,
					quotedText: decisionQuotedText,
					context: decisionContext,
					provider: resolved.provider,
					signal: askOptions.signal,
				})
				: null;
			const turnDecision = policyDecision ?? modelWebDecision;
			const deterministicWeb = modelDrivenTurn ? false : looksLikeWebQuery(String(text ?? ""), { policyConfig: this.policyConfig });
			const decisionQuery = turnDecision?.search === true
				? String(turnDecision.query || "").trim()
				: "";
			if (decisionQuery) {
				askOptions.webSearch = { ...webPrefsForBudget, query: decisionQuery };
			}
			// One decision for the whole turn: explicit overrides win, then the
			// cheap policy, then the model router, then the regex fallback.
			const wantsWeb = explicitWeb
				|| (turnDecision == null ? deterministicWeb : turnDecision.search === true);
			if (wantsWeb && resolved.limit) {
				// One budget function for every injection: leaves room for the
				// answer instead of filling the whole context with search results.
				const budget = resolveInjectionBudget({
					contextLimit: resolved.limit,
					promptTokens: this.estimatePromptTokens(text, baseSystem),
					ratio: this.injectionBudgetRatio,
					charsPerToken: this.typeCharsPerToken("web"),
					outputReserveTokens: this.outputReserveTokens,
					maxChars: finite(webPrefsForBudget.maxInjectedContextChars, null),
				});
				if (budget.chars > 0) {
					// Preserve the query written by the router above: rebuilding from
					// `webPrefsForBudget` would drop it and skip the search.
					const currentWebPrefs = isPlainObject(askOptions.webSearch) ? askOptions.webSearch : webPrefsForBudget;
					askOptions.webSearch = { ...currentWebPrefs, maxInjectedContextChars: budget.chars };
				}
			}
			const predictedInjection = this.predictInjectionTokens(text, askOptions);
			let usage = this.estimateUsage(text, baseSystem, resolved.limit, predictedInjection);
			usage = await this.verifyUsageWithCounter({
				usage,
				text,
				systemText: baseSystem,
				provider: resolved.provider,
				signal: askOptions.signal,
			});

			if (resolved.limit && usage.usedPercent >= this.thresholdPercent) {
				const historyTokens = this.estimatePromptTokens("", baseSystem);
				const incomingTokens = this.estimatePromptTokens(text, "", false);
				const messageTokens = Math.max(1, usage.estimatedTokens - usage.injectedTokens);
				const incomingShare = incomingTokens / messageTokens;
				const thresholdTokens = (resolved.limit * this.thresholdPercent) / 100;
				const coolingDown = (this.turn - this.lastCompactionTurn) < this.compactionCooldownTurns;
				// H10: algunos proveedores computan used_percent sobre prompt+reserva
				// de completion y superan 100 sin que el prompt se desborde. La
				// urgencia exige evidencia de desborde real (o límite desconocido).
				const providerOverflowEvidenced = this.lastProviderUsedPercent != null
					&& this.lastProviderUsedPercent >= 98
					&& (resolved.limit == null
						|| this.lastProviderPromptTokens == null
						|| this.lastProviderPromptTokens > resolved.limit);
				const urgent = usage.usedPercent >= this.urgentCompactionPercent
					|| providerOverflowEvidenced;
				// Si el culpables es el turno entrante, compactar el historial
				// apenas libera tokens: avisar pero no destruir el resumen.
				const reason = incomingShare >= 0.7 && incomingTokens >= thresholdTokens * 0.5
					? "incoming_turn_too_large"
					: (coolingDown && !urgent ? null : "context_threshold");

				const shouldCompact = reason === "context_threshold";
				this.emit("context_warning", {
					reason: reason ?? "compaction_cooldown",
					usedPercent: usage.usedPercent,
					estimatedTokens: usage.estimatedTokens,
					contextLimit: resolved.limit,
					thresholdPercent: this.thresholdPercent,
					incomingTokens,
					historyTokens,
					incomingShare: Number(incomingShare.toFixed(2)),
					compactionSkipped: !shouldCompact,
					verified: usage.verified === true,
					preview: short(String(text ?? ""), 240),
					message: reason === "incoming_turn_too_large"
						? "The incoming turn fills most of the context; compacting the history would not help."
						: reason
							? `Context at ${usage.usedPercent}% of the limit (${this.thresholdPercent}%); compacting before the answer.`
							: `Context at ${usage.usedPercent}% of the limit (${this.thresholdPercent}%); compaction postponed by hysteresis.`,
				});

				if (shouldCompact) {
					await this.runCompaction({
						reason,
						// El turno entrante NO va al resumen: se reenvía como prompt y
						// se guardará como turno normal justo después de la respuesta.
						text: "",
						preview: String(text ?? ""),
						usage,
						provider: resolved.provider,
						signal: askOptions.signal,
					});
					usage = this.estimateUsage(text, baseSystem, resolved.limit, predictedInjection);
				}
			}

			let recallSystem = "";
			if (recall && looksLikeRecall(String(text ?? "")) && this.memory.size > 0) {
				const found = await this.memory.search(text, {
					topK: options.memoryTopK,
					budget: options.memoryBudget,
				});
				if (found.results.length > 0 && found.recap) {
					recallSystem = [
						"Memory from previous conversations (use it only if it answers the current question):",
						found.recap,
					].join("\n\n");
					this.emit("recall", {
						matches: found.results.length,
						mode: found.mode,
						usedEmbeddings: found.usedEmbeddings,
						embeddingReason: found.embeddingReason,
						chars: found.recap.length,
						scores: found.scored.map((item) => item.score),
						// `preview` is the head of the whole recap, which may be
						// dominated by one long episode. Per-match previews let a
						// consumer verify that a specific fact was retrieved.
						matchesPreview: found.scored.map((item) => short(messageText(item.episode), 240)),
						preview: short(found.recap, 240),
						message: `Recovered ${found.results.length} previous episodes from memory.`,
					});
				}
			}

			// "Busca datos de lo que viste en la imagen" no nombra el lugar; el
			// recap de memoria aporta los sustantivos propios para la query web.
			let webOptions = askOptions.webSearch;
			const webPrefs = isPlainObject(webOptions) ? webOptions : {};
			const attachments = Array.isArray(askOptions.attachments) ? askOptions.attachments : [];
			for (const attachment of attachments) {
				const name = String(attachment?.name ?? "");
				if (name && !this.entityHints.includes(name)) this.entityHints.push(name);
			}
			// H11: sin recorte, el array crecía un elemento por adjunto a lo largo
			// de toda la vida de la sesión.
			if (this.entityHints.length > 16) this.entityHints = this.entityHints.slice(-16);
			if (wantsWeb && !webPrefs.query && (this.memory.size > 0 || this.entityHints.length)) {
				const contextHit = this.memory.size > 0
					? await this.memory.search(text, { topK: 2, budget: 600 })
					: { recap: "" };
				const contextParts = [...this.entityHints.slice(-4), contextHit.recap].filter(Boolean);
				if (contextParts.length) webOptions = { ...webPrefs, context: contextParts.join("\n") };
			}

			// Deterministic pre-search belongs to the session, not to askAgent().
			// A harness that injects its own askAgentFn (native Ollama, custom
			// providers, tests) still gets the same web context and grounding.
			const effectiveWebOptions = isPlainObject(webOptions) ? webOptions : webPrefs;
			// (U4) `webAllowed` ya se resolvió al inicio del turno.
			const runWebSearch = typeof askOptions.webSearchFn === "function"
				? askOptions.webSearchFn
				: (this.webSearchFn || defaultWebSearch);
			const sessionWeb = {
				attempted: false,
				used: false,
				query: "",
				results: [],
				source: null,
				recap: "",
				errors: [],
			};
			if (wantsWeb && webAllowed) {
				const quotedText = String(askOptions.quotedText ?? effectiveWebOptions.quotedText ?? "");
				const query = String(effectiveWebOptions.query || "").trim()
					|| pickWebQuery({
						ownText: String(text ?? ""),
						quotedText,
						context: String(effectiveWebOptions.context || ""),
						policyConfig: this.policyConfig,
					});
				if (query) {
					sessionWeb.attempted = true;
					sessionWeb.query = query;
					try {
						const found = await runWebSearch({
							...effectiveWebOptions,
							query,
							signal: askOptions.signal,
						});
						sessionWeb.results = Array.isArray(found?.results) ? found.results : [];
						sessionWeb.source = found?.source ?? null;
						sessionWeb.errors = Array.isArray(found?.errors) ? found.errors : [];
						sessionWeb.used = Boolean(found?.ok && sessionWeb.results.length);
						if (sessionWeb.used) {
							const budget = finite(effectiveWebOptions.maxInjectedContextChars, 2200);
							sessionWeb.recap = capInjectedText(
								formatWebRecap(found, { budget }),
								budget,
							);
						}
					} catch (error) {
						sessionWeb.errors = [error?.message || String(error)];
					}
					this.emit("web_search", {
						query,
						used: sessionWeb.used,
						source: sessionWeb.source,
						results: sessionWeb.results.length,
						chars: sessionWeb.recap.length,
						errors: sessionWeb.errors,
						preview: short(sessionWeb.recap, 240),
						message: sessionWeb.used
							? `Web search injected ${sessionWeb.results.length} result(s).`
							: "Web search did not return usable results.",
					});
				}
			}

			const recallTokens = Math.round(recallSystem.length / 4);
			const webTokens = Math.round(sessionWeb.recap.length / this.typeCharsPerToken("web"));
			const injectedTokens = recallTokens + webTokens;
			if (injectedTokens) {
				const estimatedTokens = usage.estimatedTokens + injectedTokens;
				usage = {
					...usage,
					estimatedTokens,
					usedPercent: usage.contextLimit
						? Number(((estimatedTokens / usage.contextLimit) * 100).toFixed(2))
						: 0,
					injectedTokens: usage.injectedTokens + injectedTokens,
				};
			}

			const systemParts = [
				this.system,
				systemOverride,
				this.renderHarnessPrompt(),
				recallSystem,
				sessionWeb.recap,
				...(modelDrivenTurn ? [MODEL_WEB_TOOL_GUIDANCE] : []),
			].filter(Boolean);
			const requestMeta = {
				provider: resolved.provider?.provider ?? resolved.provider?.modelProvider ?? null,
				model: resolved.provider?.model ?? null,
			};

			this.emit("thinking", {
				phase: "request",
				reason: this.streaming ? "streaming_started" : "request_started",
				...requestMeta,
				estimatedTokens: usage.estimatedTokens,
				usedPercent: usage.usedPercent,
				contextLimit: usage.contextLimit,
				injectedTokens: usage.injectedTokens,
				preview: short(String(text ?? ""), 200),
				message: "The model is processing the question.",
			});

			const askArgs = {
				provider: resolved.provider,
				system: systemParts.join("\n\n"),
				history: [...this.history],
				prompt: text,
				autoCompact: false,
				...this.defaults,
				...askOptions,
				runtimeProfile,
				runtimeSignals: { ...this.runtimeSignals },
				webSearch: effectiveWebOptions,
				// Host policy hints are a session-level contract: forward them so
				// askAgent()'s own pre-search uses the same vocabulary.
				policyConfig: askOptions.policyConfig ?? this.policyConfig,
				// The session already searched. askAgent() must not do it twice;
				// tool-calling web_search is still available through its config.
				preSearch: sessionWeb.attempted ? false : (askOptions.preSearch ?? this.defaults.preSearch),
				onTextDelta: this.streaming
					? (delta, meta) => this.emit("answer_delta", { text: delta, ...(meta || {}) })
					: undefined,
				onThinking: this.streaming
					? (delta, meta) => this.emit("thinking", {
						phase: "provider",
						text: delta,
						...(meta || {}),
					})
					: undefined,
				onToolStart: (event) => this.emit("tool", { phase: "start", ...(event || {}) }),
				onToolFinish: (event) => this.emit("tool", { phase: "finish", ...(event || {}) }),
			};
			const result = await this.askAgentFn(askArgs);

			let answer = typeof result === "string" ? result : String(result?.text ?? "");
			let finalResult = result;
			let suggestion = null;

			// v0.8.3: opt-in quality gates. A tiny model can return coherent-looking
			// garbage (fragment loops, mixed scripts) or violate an explicit
			// "responde en español". Both used to reach the user verbatim. ONE
			// retry with a corrective instruction; if the retry is still degenerate
			// the answer becomes empty and the existing no-answer machinery
			// (suggestion / sources fallback) takes over. Never runs while
			// streaming: deltas would already have been delivered.
			const gate = isPlainObject(this.qualityGate) ? this.qualityGate : null;
			if (gate && !this.streaming) {
				let retryInstruction = "";
				if (gate.degenerate && looksDegenerate(answer)) {
					retryInstruction = QUALITY_RETRY_DEGENERATE;
					this.emit("quality_gate", {
						kind: "degenerate",
						accepted: false,
						preview: short(answer, 160),
						message: "Degenerate output detected; retrying once with a coherence instruction.",
					});
				} else if (gate.language) {
					const wanted = answerLanguageMismatch({ request: String(text ?? ""), answer });
					if (wanted) {
						retryInstruction = QUALITY_RETRY_LANGUAGE.replace("%LANG%", wanted);
						this.emit("quality_gate", {
							kind: "language",
							wanted,
							preview: short(answer, 160),
							message: `Answer violates the explicit language instruction; retrying in ${wanted}.`,
						});
					}
				}
				if (retryInstruction) {
					const retryResult = await this.askAgentFn({
						...askArgs,
						system: askArgs.system + "\n\n" + retryInstruction,
					});
					const retryAnswer = typeof retryResult === "string" ? retryResult : String(retryResult?.text ?? "");
					const retryUsable = retryAnswer.trim()
						&& !QUALITY_ESCAPE_RE.test(retryAnswer)
						&& !looksDegenerate(retryAnswer);
					this.emit("quality_gate", {
						kind: gate.degenerate && looksDegenerate(answer) ? "degenerate" : "language",
						accepted: Boolean(retryUsable),
						preview: short(retryAnswer, 160),
						message: retryUsable
							? "Quality retry produced a usable answer."
							: "Quality retry still unusable; falling back to the no-answer path.",
					});
					if (retryUsable) {
						answer = retryAnswer;
						finalResult = retryResult;
					} else {
						// Empty => looksLikeNoAnswer('') is true => suggestion/fallback.
						answer = "";
						if (isPlainObject(finalResult)) finalResult.text = "";
						else finalResult = "";
					}
				}
			}

			// A small model often answers "no tengo acceso" even when a deterministic
			// query exists. If the lookup DID succeed, a bare refusal must not be
			// persisted: it becomes the next turn's context and the bot loops on
			// "No tengo esa información" forever. Show the sources instead.
			let noAnswerReplaced = false;
			if (looksLikeNoAnswer(answer) && sessionWeb.used) {
				const refused = answer;
				answer = await this.buildNoAnswerAfterSearchFallback({
					answer: refused,
					recap: sessionWeb.recap,
					query: sessionWeb.query,
				});
				noAnswerReplaced = true;
				if (!isPlainObject(finalResult)) finalResult = { text: answer };
				finalResult.text = answer;
				this.emit("no_answer", {
					replaced: true,
					reason: "web-search-succeeded",
					query: sessionWeb.query,
					results: Array.isArray(sessionWeb.results) ? sessionWeb.results.length : 0,
					preview: short(refused, 240),
					message: `Model refused after a successful web search; source recap persisted instead.`,
				});
			} else if (looksLikeNoAnswer(answer) && !sessionWeb.used) {
				const quotedText = String(askOptions.quotedText ?? effectiveWebOptions.quotedText ?? "");
				const retryQuery = sessionWeb.query
					|| String(effectiveWebOptions.query || "").trim()
					|| pickWebQuery({
						ownText: String(text ?? ""),
						quotedText,
						context: String(effectiveWebOptions.context || ""),
						policyConfig: this.policyConfig,
					});
				if (retryQuery) {
					suggestion = {
						type: "web_search",
						query: retryQuery,
						message: "No encontré una respuesta con lo que tengo. ¿Quieres que busque en internet?",
					};
					this.emit("no_answer", {
						query: suggestion.query,
						suggestionMessage: suggestion.message,
						preview: short(answer, 240),
						message: `Offer web retry for "${short(retryQuery, 120)}".`,
					});
					finalResult = {
						...(isPlainObject(result) ? result : { text: answer }),
						text: answer,
						suggestion,
					};
				}
			}

			if (sessionWeb.attempted) {
				if (!isPlainObject(finalResult)) finalResult = { text: answer };
				finalResult.webSearch = {
					attempted: true,
					used: sessionWeb.used,
					query: sessionWeb.query,
					source: sessionWeb.source,
					results: Array.isArray(sessionWeb.results) ? sessionWeb.results.length : 0,
					errors: sessionWeb.errors,
					recapChars: sessionWeb.recap.length,
				};
			}
			if (noAnswerReplaced) {
				if (!isPlainObject(finalResult)) finalResult = { text: answer };
				finalResult.noAnswerReplaced = true;
			}
			this.lastNoAnswerReplaced = noAnswerReplaced;

			// ANTES de añadir el turno al historial: si se calcula después, el
			// mensaje entrante se cuenta dos veces y el delta sale negativo.
			const localPromptTokens = this.estimatePromptTokens(text, systemParts.join("\n\n"));
			if (isPlainObject(finalResult?.runtimeSignals)) {
				// The adapter returns cumulative signals, including what this
				// session passed in; replace rather than add to avoid double
				// counting across tool rounds.
				this.runtimeSignals = {
					chars: Math.max(0, Number(finalResult.runtimeSignals.chars) || 0),
					chunks: Math.max(0, Number(finalResult.runtimeSignals.chunks) || 0),
				};
				const observed = detectHiddenReasoning(this.runtimeSignals);
				if (observed) {
					this.runtimeProfile = { ...this.runtimeProfile, ...observed, source: "observed" };
					this.emit("runtime_profile", {
						profile: this.runtimeProfile,
						source: "observed",
						reason: observed.reason,
					});
				}
			}
			const providerUsage = isPlainObject(finalResult) ? finalResult.usage ?? null : null;
			const realPromptTokens = finite(providerUsage?.prompt_tokens, null);
			const estimatedByProvider = providerUsage?.context?.estimated === true;
			// Delta CON SIGNO: una sobreestimación también es información útil.
			const observedInjection = realPromptTokens != null && !estimatedByProvider
				? realPromptTokens - localPromptTokens
				: null;
			const injectedChars = finite(finalResult?.injectedContextChars, 0);
			const imageCount = (Array.isArray(finalResult?.media?.processed)
				? finalResult.media.processed.filter((item) => item?.strategy === "native-image").length
				: 0) + (Array.isArray(askOptions.images) ? askOptions.images.length : 0);
			this.recordCalibration({
				delta: observedInjection,
				injectedChars,
				images: imageCount,
				estimatedByProvider,
				injectedContext: finalResult?.injectedContext,
			});
			this.lastProviderUsedPercent = finite(providerUsage?.context?.used_percent, null);
			// H10: memoria del prompt real del turno para calificar el % del
			// proveedor en la siguiente decisión de urgencia.
			this.lastProviderPromptTokens = finite(providerUsage?.prompt_tokens, null);
			// Some providers compute `used_percent` over (prompt + reserved
			// completion) tokens, so it can exceed 100% while the prompt itself
			// still fits. Only report an overflow when the real prompt token
			// count also exceeds the known limit (or no limit is known and we
			// have to trust the provider's percentage).
			const promptExceedsLimit = resolved.limit != null
				&& realPromptTokens != null
				&& realPromptTokens > resolved.limit;
			if (this.lastProviderUsedPercent != null
				&& this.lastProviderUsedPercent > 100
				&& (resolved.limit == null || promptExceedsLimit)) {
				this.emit("context_overflow", {
					usedPercent: this.lastProviderUsedPercent,
					promptTokens: realPromptTokens,
					contextLimit: resolved.limit,
					injectedContextChars: injectedChars,
					injectedContext: isPlainObject(finalResult?.injectedContext) ? finalResult.injectedContext : null,
					message: `Provider prompt used ${this.lastProviderUsedPercent}% of the ${resolved.limit}-token context.`,
				});
			}

			// Verificación determinista ANTES de persistir: el modelo pequeño
			// afirmó 3165 m y "Quito Central Park" aunque las fuentes decían
			// 2850 m e Itchimbía. Con `groundingPolicy: "block"` esa respuesta
			// nunca entra en history/memory, de modo que no puede envenenar el
			// resumen ni el recall del siguiente turno.
			const groundingResults = sessionWeb.used
				? sessionWeb.results
				: (Array.isArray(finalResult?.webResults) ? finalResult.webResults : []);
			const grounding = checkGrounding({ text: answer, webResults: groundingResults, userText: text, policyConfig: this.policyConfig });
			const sourceCheck = checkSources({ text: answer, webResults: groundingResults, policyConfig: this.policyConfig });
			const searchedTurn = sessionWeb.used
				|| finalResult?.usedWeb === true
				|| groundingResults.length > 0;
			// Un enlace truncado no debe costar toda la respuesta: antes se
			// descartaba el texto y el usuario recibía un volcado de fuentes.
			// Solo se limpian las citas no verificables cuando el resto sigue
			// siendo sustancial y no hay ninguna afirmación sin respaldo.
			const originalAnswer = answer;
			const answerText = String(answer || "");
			const proseLength = answerText.replace(/(https?:\/\/|www\.)[^\s<>"')\]]+/gi, " ").trim().length;
			const cleanedSourceText = String(sourceCheck.cleanedText || "").trim();
			const enoughLeft = proseLength >= 40
				&& cleanedSourceText.length >= Math.max(40, Math.floor(proseLength * 0.6));
			let sourceCleaned = false;
			if (sourceCheck.ok === false && grounding.ok !== false
				&& enoughLeft && cleanedSourceText !== String(answer || "").trim()) {
				answer = cleanedSourceText;
				if (isPlainObject(finalResult)) finalResult.text = answer;
				sourceCleaned = true;
			}
			const confidenceRank = { low: 0, medium: 1, high: 2 };
			const evidenceStrongEnough = (confidenceRank[grounding.confidence] ?? 0)
				>= (confidenceRank[this.minGroundingConfidence] ?? 0);
			// Rescate de citas no verificables, SIN listas quemadas. La política
			// sigue el modelo de permisos de los harness (OpenCode/Claude Code):
			// el kit provee el mecanismo, el host aporta la política por config.
			// `officialDocsRescue: true | { verify, verifyFetchImpl, verifyTimeoutMs,
			// maxVerifyPages, hosts, patterns }`:
			//   1. (default) verify: se descargan las citas rechazadas y se
			//      comprueba que la página existe y es pertinente a las afirmaciones
			//      (confianza por evidencia, no por reputación de dominio).
			//   2. hosts/patterns: lista QUE APORTA EL HOST (default vacío); con
			//      ella, onlyOfficialDocCitations decide sin red.
			const rescueRaw = this.groundingPolicyOptions.officialDocsRescue;
			const rescueConfig = rescueRaw === true ? {} : (isPlainObject(rescueRaw) ? rescueRaw : null);
			let officialDocsRescued = false;
			if (this.groundingPolicyMode === "block" && rescueConfig
				&& searchedTurn && grounding.ok !== false && sourceCheck.ok === false) {
				if (rescueConfig.verify !== false) {
					try {
						const verification = await verifyUnverifiedCitations({
							sourceCheck,
							grounding,
							fetchImpl: typeof rescueConfig.verifyFetchImpl === "function" ? rescueConfig.verifyFetchImpl : undefined,
							timeoutMs: rescueConfig.verifyTimeoutMs,
							maxPages: rescueConfig.maxVerifyPages,
							allowPrivateNetwork: rescueConfig.allowPrivateNetwork === true,
						});
						officialDocsRescued = verification.ok;
						// v0.8.1: trust-by-evidence feedback loop — the host may
						// persist domains that PASSED fetch verification (the
						// "Allow always" pattern). The kit stays storage-agnostic;
						// without the callback the evidence is simply not kept.
						if (officialDocsRescued && typeof this.onVerifiedHosts === "function") {
							try {
								const hosts = [...new Set((verification.verified || [])
									.map((url) => { try { return new URL(url).hostname.toLowerCase().replace(/^www\./, ""); } catch (_) { return ""; } })
									.filter(Boolean))];
								if (hosts.length) this.onVerifiedHosts(hosts);
							} catch {}
						}
					} catch {}
				}
				if (!officialDocsRescued
					&& ((rescueConfig.hosts?.length || 0) + (rescueConfig.patterns?.length || 0)) > 0) {
					officialDocsRescued = onlyOfficialDocCitations(sourceCheck, rescueConfig);
				}
			}
			if (officialDocsRescued && sourceCleaned && originalAnswer) {
				answer = originalAnswer;
				if (isPlainObject(finalResult)) finalResult.text = answer;
			}
			const shouldBlock = this.groundingPolicyMode === "block" && searchedTurn && evidenceStrongEnough
				&& !officialDocsRescued
				&& (grounding.ok === false || (sourceCheck.ok === false && !sourceCleaned));
			if (shouldBlock) {
				const fallback = await this.buildGroundingFallback({
					answer,
					grounding,
					sourceCheck,
					recap: sessionWeb.recap,
				});
				answer = fallback || "I can't verify that answer from the sources I found.";
				if (!isPlainObject(finalResult)) finalResult = { text: answer };
				finalResult.text = answer;
			}
			this.grounding = {
				...grounding,
				sourceCheck,
				sourceCleaned,
				officialDocsRescued,
				blocked: shouldBlock,
			};
			if (!isPlainObject(finalResult)) finalResult = { text: answer };
			finalResult.grounding = {
				ok: grounding.ok,
				confidence: grounding.confidence,
				evidenceStrongEnough,
				unsupported: grounding.unsupported,
				sourceOk: sourceCheck.ok,
				invalidSources: sourceCheck.invalid,
				sourceCleaned,
				officialDocsRescued,
				blocked: shouldBlock,
				noAnswerReplaced,
			};

			this.history.push(
				{ role: "user", content: String(text ?? "") },
				{ role: "assistant", content: answer },
			);
			await this.memory.addTurn(text, answer, {
				createdAt: new Date().toISOString(),
				...requestMeta,
			});

			if (searchedTurn) {
				this.emit("grounding", {
					ok: grounding.ok,
					unsupported: grounding.unsupported,
					supported: grounding.supported,
					sourceChars: grounding.sourceChars,
					checked: grounding.checked,
					coverage: grounding.coverage,
					confidence: grounding.confidence,
					minConfidence: this.minGroundingConfidence,
					evidenceStrongEnough,
					sourceOk: sourceCheck.ok,
					invalidSources: sourceCheck.invalid,
					sourceCleaned,
					officialDocsRescued,
					blocked: shouldBlock,
					noAnswerReplaced,
					preview: short(answer, 240),
					message: shouldBlock
						? "The answer failed grounding and was replaced before being saved."
						: sourceCleaned
							? `Removed ${sourceCheck.invalid.length} unverifiable citation(s); kept the grounded answer.`
							: sourceCheck.ok === false
								? `Citations missing from the sources: ${sourceCheck.invalid.join(", ")}`
								: grounding.ok
									? "All figures and proper nouns in the answer appear in the injected sources."
									: `Unsupported by the sources: ${grounding.unsupported.join(", ")}`,
				});
				if (sourceCleaned) {
					this.emit("source_cleanup", {
						invalidSources: sourceCheck.invalid,
						removed: sourceCheck.invalid.length,
						charsBefore: String(originalAnswer || "").length,
						charsAfter: answer.length,
						preview: short(answer, 240),
						message: "Removed unverifiable citations without discarding the answer.",
					});
				}
			}

			if (this.eventLevel === "compact") {
				// Always emit, even when the provider sent no deltas (non-streaming
				// fallback): a compact-mode consumer must never lose the answer.
				this.emit("answer_text", {
					text: answer,
					chars: answer.length,
					streamedChars: this.deltaBuffer.length,
				});
				this.deltaBuffer = "";
			}

			const afterUsage = this.estimateUsage(
				"",
				systemParts.join("\n\n"),
				resolved.limit,
				usage.injectedTokens,
			);
			this.emit("done", {
				text: answer,
				chars: answer.length,
				...requestMeta,
				usage: providerUsage,
				// El proveedor conoce el prompt real (incluye recap web/tools); nuestra
				// estimación solo ve mensajes. Publicamos ambos para que la UI no
				// subestime el consumo cuando hay inyecciones de contexto.
				providerUsedPercent: this.lastProviderUsedPercent,
				providerTokensEstimated: providerUsage?.context?.estimated ?? null,
				injectedTokens: afterUsage.injectedTokens,
				injectedContextChars: injectedChars,
				observedInjectionTokens: observedInjection,
				calibration: { ...this.calibration },
				grounding: this.grounding.ok === null ? null : {
					ok: this.grounding.ok,
					unsupported: this.grounding.unsupported,
					sourceOk: this.grounding.sourceCheck?.ok ?? null,
					invalidSources: this.grounding.sourceCheck?.invalid ?? [],
					blocked: this.grounding.blocked === true,
				},
				toolCount: Array.isArray(finalResult?.toolExecutions) ? finalResult.toolExecutions.length : 0,
				runtimeProfile: { ...this.runtimeProfile },
				runtimeSignals: { ...this.runtimeSignals },
				mediaStrategy: finalResult?.media?.strategy ?? null,
				webSearch: sessionWeb.attempted
					? {
						query: sessionWeb.query,
						used: sessionWeb.used,
						source: sessionWeb.source,
						results: sessionWeb.results.length,
						errors: sessionWeb.errors,
					}
					: null,
				suggestion: suggestion ? { type: suggestion.type, query: suggestion.query } : null,
				estimatedTokens: afterUsage.estimatedTokens,
				usedPercent: afterUsage.usedPercent,
				contextLimit: afterUsage.contextLimit,
				historyMessages: this.history.length,
				preview: short(answer, 240),
			});

			return finalResult;
		} catch (error) {
			this.emit("error", {
				code: error?.code ?? "SESSION_ERROR",
				message: error?.message ?? String(error),
				phase: "ask",
			});
			throw error;
		}
	}
}

/**
 * Factory equivalent to `new AgentSession(options)`.
 *
 * @param {object} [options] Same options as the `AgentSession` constructor.
 * @returns {AgentSession}
 */
export const createAgentSession = (options = {}) => new AgentSession(options);

export default AgentSession;
