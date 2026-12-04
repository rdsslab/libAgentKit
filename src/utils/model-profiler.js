/**
 * Bounded model profiler.
 *
 * Runs a small set of explicit probes, records evidence and emits a JSON profile
 * that can be loaded by the harness as `runtimeProfile` or `provider.runtime`.
 * No probe runs implicitly: the CLI or the host must call `profileModel()`.
 */

import { validateSelfContainedWeb } from "./web-self-contained.js";

const isPlainObject = (value) => value != null && typeof value === "object" && !Array.isArray(value);
const textOf = (result) => String(
	result?.text ?? result?.diagnostics?.text ?? "",
);
const stripFences = (value) => String(value || "")
	.replace(/^```[a-z]*\s*/i, "")
	.replace(/```\s*$/i, "")
	.trim();

const extractJson = (value) => {
	const text = stripFences(value);
	const start = text.indexOf("{");
	const end = text.lastIndexOf("}");
	if (start < 0 || end <= start) return null;
	try {
		const parsed = JSON.parse(text.slice(start, end + 1));
		return isPlainObject(parsed) ? parsed : null;
	} catch {
		return null;
	}
};

const defaultAskAgent = async (options) => {
	const { askAgent } = await import("../agent.js");
	return askAgent(options);
};

/**
 * Probe definitions. Every probe is small on purpose: this is a capability
 * scanner, not a replacement for the canonical E2E suite.
 */
export const MODEL_PROBES = Object.freeze({
	reasoning: Object.freeze({
		taskType: "reasoning",
		maxTokens: 96,
		messages: [
			{ role: "user", content: "In one sentence, why is the sky blue? Answer directly." },
		],
		evaluate: ({ result, thinking, deltas }) => {
			const chars = Number(thinking.chars) || 0;
			const fromDiagnostics = Number(result?.diagnostics?.runtimeSignals?.chars) || 0;
			const hiddenChars = Math.max(chars, fromDiagnostics);
			return {
				hiddenReasoning: hiddenChars > 0,
				chars: hiddenChars,
				visibleChars: textOf(result).length,
				streamedChars: Number(deltas.chars) || 0,
				confidence: hiddenChars > 10 ? "high" : "medium",
			};
		},
	}),
	json: Object.freeze({
		taskType: "chat",
		maxTokens: 160,
		messages: [
			{
				role: "user",
				content: 'Return only a JSON object with exactly two keys: "summary" (string) and "confidence" (number). No markdown, no commentary.',
			},
		],
		evaluate: ({ result }) => {
			const parsed = extractJson(textOf(result));
			const ok = Boolean(parsed && typeof parsed.summary === "string" && typeof parsed.confidence === "number");
			return { strictJson: ok, confidence: ok ? "high" : "medium", preview: textOf(result).slice(0, 240) };
		},
	}),
	instruction: Object.freeze({
		taskType: "chat",
		maxTokens: 32,
		messages: [
			{ role: "user", content: 'Reply with exactly the word READY. Do not add punctuation, quotes or explanation.' },
		],
		evaluate: ({ result }) => {
			const answer = stripFences(textOf(result));
			const ok = answer.toUpperCase() === "READY";
			return { exactFormat: ok, confidence: "high", preview: answer.slice(0, 120) };
		},
	}),
	tools: Object.freeze({
		taskType: "chat",
		maxTokens: 160,
		options: {
			tools: { echo: true },
			toolHandlers: {
				echo: {
					description: "Repeats the value received.",
					inputSchema: {
						type: "object",
						properties: { value: { type: "string" } },
						required: ["value"],
					},
					handler: async (args) => ({ ok: true, value: args?.value ?? "" }),
				},
			},
		},
		messages: [
			{
				role: "user",
				content: 'Call the echo tool with value "PROBE-EXACTLY". Then answer with only the echoed value.',
			},
		],
		evaluate: ({ result }) => {
			const executions = result?.toolExecutions ?? result?.diagnostics?.toolExecutions ?? [];
			const called = executions.some((execution) => execution?.tool === "echo");
			return {
				nativeToolCall: called,
				confidence: called ? "high" : "medium",
				attempts: executions.length,
				preview: textOf(result).slice(0, 240),
			};
		},
	}),
	web: Object.freeze({
		taskType: "web",
		maxTokens: 768,
		messages: [
			{
				role: "user",
				content: "Return one complete self-contained HTML document for a small contact form. Inline all CSS in <style> and all JavaScript in <script>. Do not reference external files.",
			},
		],
		evaluate: ({ result }) => {
			const text = textOf(result);
			const validation = validateSelfContainedWeb(text);
			return {
				selfContained: validation.ok,
				closedDocument: /<\/html\s*>/i.test(text),
				hasForm: /<form\b/i.test(text),
				problems: validation.problems,
				confidence: "medium",
			};
		},
	}),
	code: Object.freeze({
		taskType: "code",
		maxTokens: 384,
		messages: [
			{
				role: "user",
				content: "Write a JavaScript function isValidEmail(email) that returns a boolean. Return only the complete function in one code block, with no explanation.",
			},
		],
		evaluate: ({ result }) => {
			const text = textOf(result);
			const hasFunction = /\bisValidEmail\s*\(/i.test(text);
			const hasReturn = /\breturn\b/i.test(text);
			return {
				completeFunction: hasFunction && hasReturn,
				confidence: "medium",
				preview: text.slice(0, 240),
			};
		},
	}),
	context: Object.freeze({
		taskType: "chat",
		maxTokens: 64,
		messages: [
			{ role: "user", content: "Remember this code for the next message: ALFA-731. Reply only OK." },
			{ role: "assistant", content: "OK" },
			{ role: "user", content: "What code did I ask you to remember? Reply with only the code." },
		],
		evaluate: ({ result }) => {
			const retained = /ALFA-731/i.test(textOf(result));
			return { shortRangeRecall: retained, confidence: "high", preview: textOf(result).slice(0, 120) };
		},
	}),
});

export const DEFAULT_MODEL_PROBES = Object.freeze([
	"reasoning",
	"json",
	"instruction",
	"tools",
	"web",
	"code",
	"context",
]);

const buildGuidance = (measurements) => {
	const entries = [];
	const add = (text, tags) => entries.push({ text, tags });
	if (measurements.reasoning?.hiddenReasoning === true) {
		add("For short non-reasoning tasks, answer directly and do not spend the output budget on hidden deliberation.", ["reasoning", "chat"]);
	}
	if (measurements.json?.strictJson === false) {
		add("When JSON is requested, return only one valid JSON object: no markdown fences, commentary or trailing text.", ["json"]);
	}
	if (measurements.instruction?.exactFormat === false) {
		add("Follow output constraints exactly. Do not add headings, punctuation or explanations that were not requested.", ["instruction"]);
	}
	if (measurements.tools?.nativeToolCall === false) {
		add("Call a provided tool directly when needed. If tool calling is unavailable, say so explicitly instead of describing the tool catalog.", ["tools"]);
	}
	if (measurements.web?.selfContained === false || measurements.web?.closedDocument === false) {
		add("For web pages, return one complete self-contained HTML document with inline CSS and JavaScript and close all root tags.", ["web", "html", "css", "web-js"]);
	}
	if (measurements.code?.completeFunction === false) {
		add("For code tasks, return complete runnable code in a single block with no surrounding prose.", ["code", "js", "javascript"]);
	}

	const byTaskType = {};
	for (const { text, tags } of entries) {
		for (const tag of tags) {
			byTaskType[tag] ??= [];
			byTaskType[tag].push(text);
		}
	}
	// v0.8.1: `lineTags` is index-aligned with `system` so consumers can scope
	// guidance by tag WITHOUT re-parsing the line text (the old phrase-signature
	// mechanism is gone — the tags travel with the lines that own them).
	return {
		system: entries.map(({ text }) => text),
		lineTags: entries.map(({ tags }) => tags),
		byTaskType,
	};
};

const buildProfile = ({ provider, measurements, startedAt }) => {
	const adapter = String(
		provider?.adapter ?? provider?.providerKey ?? provider?.modelProvider ?? provider?.provider ?? "",
	).trim() || null;
	const reasoning = measurements.reasoning ?? {};
	const tools = measurements.tools ?? {};
	return {
		schemaVersion: 1,
		generatedAt: new Date().toISOString(),
		generator: { name: "@rdsslab/agentkit/model-profiler", version: "0.5.0" },
		source: "probe",
		adapter,
		model: provider?.model ?? null,
		hiddenReasoning: reasoning.hiddenReasoning === true,
		reasoning: {
			mode: reasoning.hiddenReasoning === true ? "hidden" : "unknown",
			chars: reasoning.chars ?? 0,
			confidence: reasoning.confidence ?? "low",
		},
		tools: {
			nativeToolCall: typeof tools.nativeToolCall === "boolean" ? tools.nativeToolCall : null,
			confidence: tools.confidence ?? "low",
		},
		output: {
			strictJson: measurements.json?.strictJson ?? null,
			exactFormat: measurements.instruction?.exactFormat ?? null,
			selfContainedWeb: measurements.web?.selfContained ?? null,
			completeCode: measurements.code?.completeFunction ?? null,
		},
		context: {
			shortRangeRecall: measurements.context?.shortRangeRecall ?? null,
		},
		streaming: {
			observedDeltas: measurements.reasoning?.streamedChars > 0,
			streamedChars: measurements.reasoning?.streamedChars ?? 0,
		},
		measurements,
		guidance: { ...buildGuidance(measurements), suffix: "" },
		confidence: {
			overall: Object.values(measurements).some((item) => item?.ok === false) ? "partial" : "complete",
		},
		generatedFrom: new Date(startedAt).toISOString(),
	};
};

/**
 * Runs the selected probes and returns a JSON-serializable profile.
 *
 * @param {object} options
 * @param {object} options.provider Provider config passed to `askAgent`.
 * @param {Function} [options.askFn] Injectable `askAgent`-compatible function.
 * @param {string[]} [options.probes]
 * @param {number} [options.defaultMaxTokens]
 * @param {AbortSignal} [options.signal]
 * @param {(event: object) => void} [options.onProgress]
 * @returns {Promise<object>}
 */
export const profileModel = async ({
	provider,
	askFn = defaultAskAgent,
	probes = DEFAULT_MODEL_PROBES,
	defaultMaxTokens = 512,
	signal,
	onProgress,
} = {}) => {
	if (!isPlainObject(provider)) throw new Error("profileModel() requires a provider config.");
	if (typeof askFn !== "function") throw new Error("profileModel() requires an askAgent-compatible function.");

	const measurements = {};
	const startedAt = Date.now();
	// The reasoning probe runs first. Once it reports hidden reasoning, later
	// probes reuse that partial profile so each adapter can apply its own
	// non-reasoning default. This keeps the scanner bounded without hardcoding
	// provider wire fields or model names.
	let runtimeProfile = null;
	for (const id of probes) {
		const probe = MODEL_PROBES[id];
		if (!probe) continue;
		const thinking = { chars: 0, chunks: 0 };
		const deltas = { chars: 0 };
		const probeStartedAt = Date.now();
		try {
			const options = {
				provider: { ...provider, maxTokens: probe.maxTokens ?? defaultMaxTokens },
				messages: probe.messages,
				taskType: probe.taskType ?? "chat",
				includeDiagnostics: true,
				signal,
				onThinking: (delta) => {
					if (typeof delta === "string" && delta.length > 0) {
						thinking.chars += delta.length;
						thinking.chunks += 1;
					}
				},
				onTextDelta: (delta) => {
					if (typeof delta === "string") deltas.chars += delta.length;
				},
				...(runtimeProfile ? { runtimeProfile } : {}),
				...(typeof probe.options === "function" ? probe.options({}) : (probe.options ?? {})),
			};
			const result = await askFn(options);
			measurements[id] = {
				ok: true,
				durationMs: Date.now() - probeStartedAt,
				...probe.evaluate({ result, thinking, deltas, options }),
			};
		} catch (error) {
			measurements[id] = {
				ok: false,
				durationMs: Date.now() - probeStartedAt,
				confidence: "low",
				error: String(error?.message ?? error),
			};
		}
		if (typeof measurements[id]?.hiddenReasoning === "boolean") {
			runtimeProfile = {
				source: "probe",
				hiddenReasoning: measurements[id].hiddenReasoning,
				adapter: provider?.adapter ?? provider?.provider ?? null,
			};
		}
		onProgress?.({ id, measurement: measurements[id] });
		if (signal?.aborted) break;
	}

	return buildProfile({ provider, measurements, startedAt });
};

export default profileModel;
