/**
 * Capability/limitation profile used by the harness before the first prompt.
 *
 * No model name is interpreted here. A profile comes, in order, from an
 * explicit `provider.runtime` object, a detector registered by the host,
 * observed provider signals, or conservative adapter defaults. Consumers only
 * see semantic flags such as `reasoning.hidden`; each wire protocol maps them
 * to its own request fields.
 */

const isPlainObject = (value) => value != null && typeof value === "object" && !Array.isArray(value);
const normalizeKey = (value) => String(value || "")
	.trim()
	.toLowerCase()
	.replace(/[^a-z0-9]+/g, "-")
	.replace(/^-+|-+$/g, "");

/** Semantic defaults by adapter. `null` means "unknown, let signals decide". */
export const ADAPTER_RUNTIME_CAPABILITIES = Object.freeze({
	google: Object.freeze({ hiddenReasoning: false }),
	"google-gemini": Object.freeze({ hiddenReasoning: false }),
	gemini: Object.freeze({ hiddenReasoning: false }),
	anthropic: Object.freeze({ hiddenReasoning: false }),
	claude: Object.freeze({ hiddenReasoning: false }),
	openai: Object.freeze({ hiddenReasoning: null }),
	"openai-compatible": Object.freeze({ hiddenReasoning: null }),
	azure: Object.freeze({ hiddenReasoning: null }),
	"azure-openai": Object.freeze({ hiddenReasoning: null }),
	openrouter: Object.freeze({ hiddenReasoning: null }),
	deepseek: Object.freeze({ hiddenReasoning: null }),
	groq: Object.freeze({ hiddenReasoning: null }),
	mistral: Object.freeze({ hiddenReasoning: null }),
	xai: Object.freeze({ hiddenReasoning: null }),
	ollama: Object.freeze({ hiddenReasoning: null }),
	"ollama-native": Object.freeze({ hiddenReasoning: null }),
});

const DEFAULT_PROFILE = Object.freeze({ hiddenReasoning: false });

/** @type {Map<string, function>} */
const runtimeProfileDetectors = new Map();

const asBoolean = (value) => {
	if (typeof value === "boolean") return value;
	if (typeof value === "number") return value !== 0;
	if (typeof value === "string") {
		const normalized = value.trim().toLowerCase();
		if (["true", "1", "yes", "on"].includes(normalized)) return true;
		if (["false", "0", "no", "off"].includes(normalized)) return false;
	}
	return null;
};

const resolveAdapter = (provider) => normalizeKey(
	provider?.adapter
	?? provider?.providerKey
	?? provider?.modelProvider
	?? provider?.provider
	?? provider?.name
	?? provider?.vendor,
) || null;

const normalizeProfile = (profile, source, adapter, reason) => ({
	...(isPlainObject(profile) ? profile : {}),
	hiddenReasoning: asBoolean(profile?.hiddenReasoning) ?? DEFAULT_PROFILE.hiddenReasoning,
	source: profile?.source ?? source,
	adapter: profile?.adapter ?? adapter,
	reason: profile?.reason ?? reason ?? null,
});

/**
 * Registers a detector that turns provider configuration into a runtime profile.
 * Detectors are public extensions: the core never guesses from a model name.
 *
 * @param {string} name Unique detector name.
 * @param {(provider: object) => object|null|undefined} detector
 * @returns {function} The same detector, for direct use or tests.
 */
export const registerRuntimeProfile = (name, detector) => {
	const key = normalizeKey(name);
	if (!key) throw new Error("A runtime profile detector needs a non-empty name.");
	if (typeof detector !== "function") throw new Error("A runtime profile detector must be a function.");
	runtimeProfileDetectors.set(key, detector);
	return detector;
};

/** Removes a registered detector. Mainly useful for tests and hot reloads. */
export const unregisterRuntimeProfile = (name) => runtimeProfileDetectors.delete(normalizeKey(name));

/** @returns {string[]} Names of registered detectors, in registration order. */
export const listRuntimeProfileDetectors = () => [...runtimeProfileDetectors.keys()];

/** Clears all registered detectors. */
export const clearRuntimeProfileDetectors = () => runtimeProfileDetectors.clear();

/**
 * Resolves the profile available without making a provider call.
 *
 * Precedence: explicit `provider.runtime` → registered detector → adapter
 * registry → conservative default. Signals from earlier responses can be
 * passed in `signals` to override the static guess.
 *
 * @param {object} [provider]
 * @param {object} [signals] Observed response signals.
 * @returns {{hiddenReasoning: boolean, source: string, adapter: string|null, reason: string|null}}
 */
export const resolveRuntimeProfile = (provider = {}, signals = {}) => {
	const adapter = resolveAdapter(provider);
	const explicit = provider?.runtime ?? provider?.runtimeProfile;
	if (isPlainObject(explicit) && asBoolean(explicit.hiddenReasoning) !== null) {
		return normalizeProfile(explicit, "provider", adapter, explicit.reason);
	}

	for (const [name, detector] of runtimeProfileDetectors) {
		const detected = detector(provider);
		if (isPlainObject(detected) && asBoolean(detected.hiddenReasoning) !== null) {
			return normalizeProfile(detected, `detector:${name}`, adapter, detected.reason);
		}
	}

	const observed = asBoolean(signals?.hiddenReasoning);
	if (observed !== null) {
		return normalizeProfile({ hiddenReasoning: observed }, "observed", adapter, signals.reason);
	}

	const adapterCapabilities = adapter ? ADAPTER_RUNTIME_CAPABILITIES[adapter] : null;
	if (adapterCapabilities && asBoolean(adapterCapabilities.hiddenReasoning) !== null) {
		return normalizeProfile(adapterCapabilities, "adapter", adapter, null);
	}
	return normalizeProfile(DEFAULT_PROFILE, "default", adapter, null);
};

/**
 * Semantic request defaults derived from a profile. Adapters translate this to
 * provider-specific fields (`think:false` on Ollama native, for example).
 *
 * @param {object} [profile]
 * @param {string} [taskType]
 * @returns {{reasoning: boolean|null}} `null` means "do not add a request field".
 */
export const resolveRuntimeDefaults = (profile = {}, taskType) => {
	// Unknown/default profiles must not change the wire request. Only a profile
	// resolved from explicit config, a detector, a probe or observed signals may
	// set a semantic default.
	const source = String(profile.source ?? "");
	const known = source === "provider" || source === "observed" || source === "probe"
		|| source.startsWith("detector:");
	if (!known) return { reasoning: null };
	if (String(taskType || "").toLowerCase() === "reasoning") return { reasoning: true };
	return { reasoning: profile.hiddenReasoning === true ? false : null };
};

/**
 * Reduces observed thinking deltas into a reusable runtime signal.
 *
 * @param {{chars?: number, chunks?: number}} [signals]
 * @returns {{hiddenReasoning: boolean, reason: string}|null}
 */
export const detectHiddenReasoning = (signals = {}) => {
	const chars = Math.max(0, Number(signals.chars) || 0);
	const chunks = Math.max(0, Number(signals.chunks) || 0);
	if (chars === 0 && chunks === 0) return null;
	return {
		hiddenReasoning: true,
		reason: `observed reasoning signal: ${chunks} chunk(s), ${chars} char(s)`,
	};
};

/**
 * Parses a saved profiler JSON (object or JSON string) into a profile usable by
 * the harness. Extra fields such as `guidance` and `measurements` are preserved.
 *
 * @param {object|string} value
 * @returns {object}
 */
export const parseRuntimeProfile = (value) => {
	let parsed = value;
	if (typeof parsed === "string") {
		try {
			parsed = JSON.parse(parsed);
		} catch (error) {
			throw new Error(`Invalid runtime profile JSON: ${error.message}`);
		}
	}
	if (!isPlainObject(parsed)) throw new Error("A runtime profile must be a JSON object.");
	return normalizeProfile(parsed, parsed.source ?? "probe", parsed.adapter ?? null, parsed.reason ?? null);
};

/**
 * Converts profile guidance into system-prompt lines. Unknown or empty profiles
 * produce no text, so existing prompts and baselines are unchanged.
 *
 * Passing `{ taskScoped: true, taskType }` keeps only the lines tagged for that
 * task. Profiles created by the model profiler carry `guidance.byTaskType`;
 * older saved profiles fall back to deterministic signatures of the generated
 * lines. No model name is involved in either path.
 *
 * @param {object} [profile]
 * @param {{taskType?: string, tags?: string[], taskScoped?: boolean}|string} [options]
 * @returns {{system: string[], suffix: string}}
 */
const GUIDANCE_TASK_ALIASES = Object.freeze({
	reasoning: ["reasoning", "chat"],
	chat: ["chat"],
	json: ["json"],
	instruction: ["instruction"],
	context: ["context"],
	"long-context": ["context"],
	tools: ["tools"],
	web: ["web", "html", "css", "web-js"],
	html: ["html", "web"],
	css: ["css", "web"],
	"web-js": ["web-js", "web"],
	js: ["js", "code"],
	javascript: ["js", "code"],
	code: ["code", "js"],
	python: ["code"],
	py: ["code"],
	"web-complex": ["web"],
});

// v0.8.1: the phrase-signature list is gone. Guidance tags now travel WITH the
// lines that own them: `guidance.lineTags` (index-aligned with `guidance.system`,
// emitted by the generator) or the host's explicit `guidance.byTaskType` map.
// No model-family phrases are matched anywhere in the kit.
const guidanceTagsForLine = (line, profile) => {
	const guidance = isPlainObject(profile?.guidance) ? profile.guidance : {};
	const byTaskType = guidance.byTaskType;
	if (isPlainObject(byTaskType)) {
		const explicit = Object.entries(byTaskType)
			.filter(([, lines]) => (Array.isArray(lines) ? lines : [lines])
				.map((item) => String(item).trim())
				.includes(line))
			.map(([tag]) => tag);
		if (explicit.length) return explicit;
	}
	const system = Array.isArray(guidance.system) ? guidance.system.map((item) => String(item).trim()) : [];
	const lineTags = Array.isArray(guidance.lineTags) ? guidance.lineTags : [];
	const index = system.indexOf(line);
	return index >= 0 && Array.isArray(lineTags[index]) ? lineTags[index] : [];
};

const expandGuidanceTags = (taskType) => {
	const key = normalizeKey(taskType);
	return GUIDANCE_TASK_ALIASES[key] ?? (key ? [key] : []);
};

export const resolveRuntimeGuidance = (profile = {}, options = {}) => {
	const config = typeof options === "string"
		? { taskType: options }
		: (isPlainObject(options) ? options : {});
	const guidance = isPlainObject(profile.guidance) ? profile.guidance : {};
	const system = (Array.isArray(guidance.system)
		? guidance.system
		: typeof guidance.system === "string" ? [guidance.system] : [])
		.map((line) => String(line).trim())
		.filter(Boolean);
	const suffix = String(guidance.suffix ?? "").trim();

	if (config.taskScoped !== true) return { system, suffix };
	const requested = [
		...(Array.isArray(config.tags) ? config.tags : []),
		...(config.taskType ? expandGuidanceTags(config.taskType) : []),
	].map(normalizeKey).filter(Boolean);
	// Scope without a usable tag must not silently drop guidance.
	if (!requested.length) return { system, suffix };
	const wanted = new Set(requested);
	return {
		system: system.filter((line) => guidanceTagsForLine(line, profile)
			.some((tag) => wanted.has(normalizeKey(tag)))),
		suffix,
	};
};

/**
 * Derives an opt-in web strategy from measured profile evidence. A slow web
 * probe or a document that did not close itself selects bounded per-file
 * generation; other measured profiles keep the single-document path. Unknown
 * profiles are a no-op so no default request changes.
 *
 * @param {object} [profile]
 * @param {{maxDurationMs?: number}} [options]
 * @returns {{generation: "single"|"per-file", continueWebTruncation: boolean,
 *   requireSelfContained: boolean, maxTokensPerFile: number|null,
 *   timeoutMsPerFile: number|null, source: string, reason: string,
 *   measuredDurationMs: number|null}}
 */
export const resolveWebStrategy = (profile = {}, options = {}) => {
	const source = String(profile?.source ?? "");
	const known = source === "probe" || source === "provider" || source === "observed"
		|| source.startsWith("detector:");
	const measurement = isPlainObject(profile?.measurements?.web) ? profile.measurements.web : null;
	if (!known || !measurement) {
		return {
			generation: "single",
			continueWebTruncation: false,
			requireSelfContained: false,
			maxTokensPerFile: null,
			timeoutMsPerFile: null,
			source: "default",
			reason: "no measured web capability",
			measuredDurationMs: null,
		};
	}

	const durationMs = Math.max(0, Number(measurement.durationMs) || 0);
	const configuredThreshold = Number(options?.maxDurationMs ?? 120000);
	const thresholdMs = Number.isFinite(configuredThreshold) && configuredThreshold > 0
		? configuredThreshold
		: 120000;
	const closedDocument = measurement.closedDocument === true;
	const selfContained = measurement.selfContained === true;
	const incomplete = !closedDocument && !selfContained;
	const generation = durationMs > thresholdMs || incomplete ? "per-file" : "single";
	return {
		generation,
		continueWebTruncation: !closedDocument,
		requireSelfContained: !selfContained,
		// The web probe used 768 output tokens. Slow profiles keep that bound
		// per file instead of asking for the larger 900/1400 canonical budgets.
		maxTokensPerFile: generation === "per-file"
			? Math.max(1, Number(options?.maxTokensPerFile) || 768)
			: null,
		timeoutMsPerFile: generation === "per-file"
			? Math.max(1, Number(options?.timeoutMsPerFile) || 300000)
			: null,
		source: "profile",
		reason: `web probe ${durationMs}ms (threshold ${thresholdMs}ms), closedDocument=${closedDocument}, selfContained=${selfContained}`,
		measuredDurationMs: durationMs,
	};
};

/**
 * Optional pre-prompt probe. It only exists when the host supplies a `probe`
 * function, so the harness never makes an extra provider call by itself.
 *
 * @param {object} [options]
 * @param {(context: object) => Promise<object|void>} [options.probe]
 * @param {object} [options.provider]
 * @param {string} [options.prompt]
 * @param {AbortSignal} [options.signal]
 * @returns {Promise<object|null>} Normalized profile, or null when no probe ran.
 */
export const probeRuntimeProfile = async ({ probe, provider, prompt, signal } = {}) => {
	if (typeof probe !== "function") return null;
	const observed = await probe({ provider, prompt, signal });
	if (!isPlainObject(observed)) return null;
	const profile = observed.profile ?? observed;
	if (!isPlainObject(profile) || asBoolean(profile.hiddenReasoning) === null) return null;
	return normalizeProfile(profile, observed.profile ? "probe" : (profile.source ?? "probe"), resolveAdapter(provider), profile.reason);
};

export default {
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
};
