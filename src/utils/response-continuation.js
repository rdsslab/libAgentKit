/**
 * Bounded continuation for truncated single-file web answers (opt-in).
 *
 * The single-call answer remains the baseline artifact. This helper resumes
 * from the last emitted token with a small, fixed token budget and records
 * every deterministic repair separately from the model output.
 */

import { askAgent } from "../agent.js";

export const DEFAULT_CONTINUATION_INSTRUCTION = [
	"The previous answer was cut in the middle of an HTML document.",
	"Continue EXACTLY from the last character, without repeating any of it.",
	"Do not open a Markdown fence and do not add explanations.",
	"Finish the document through </html>.",
].join(" ");

const isPlainObject = (value) => value !== null
	&& typeof value === "object"
	&& !Array.isArray(value);

/** Only the first continuation of a web answer is allowed. */
export function shouldContinueWeb({
	enabled = false,
	taskType,
	truncatedBy = null,
	signals = [],
	attempts = 0,
} = {}) {
	if (!enabled || attempts !== 0 || taskType !== "web") return false;
	return truncatedBy === "tokens" || (Array.isArray(signals) && signals.length > 0);
}

/** Rebuilds the turn without orphan tool messages, then appends the partial answer. */
export function createContinuationMessages(partialText, originalMessages = [], instruction = DEFAULT_CONTINUATION_INSTRUCTION) {
	const base = (Array.isArray(originalMessages) ? originalMessages : [])
		.filter((message) => message?.role === "system" || message?.role === "user" || message?.role === "assistant")
		.map((message) => ({ role: message.role, content: message.content }))
		.filter((message) => !(message.role === "assistant"));
	return [
		...base,
		{ role: "assistant", content: String(partialText ?? "") },
		{ role: "user", content: String(instruction) },
	];
}

/**
 * Joins the two chunks, removing only verified duplication at the boundary.
 * A dangling `<span style="font-size` that the continuation repeats is repaired
 * as a whole so the joined HTML does not contain a second copy of the quote.
 *
 * @returns {{text: string, repairs: string[]}}
 */
export function repairContinuationJoin(partialText, continuationText) {
	let partial = String(partialText ?? "").trimEnd();
	let continuation = String(continuationText ?? "").trim();
	const repairs = [];

	continuation = continuation
		.replace(/^\s*```[a-z0-9-]*\s*\r?\n/i, "")
		.replace(/\r?\n?```\s*$/, "")
		.trim();

	const danglingSpan = /<span\s+style="font-size\s*$/i.exec(partial);
	if (danglingSpan && /^<span\s+style="font-size[^>]*>/i.test(continuation)) {
		// The continuation re-emitted the whole opening tag. Keep the complete
		// version and drop only the truncated copy at the end of the partial.
		partial = partial.slice(0, danglingSpan.index).trimEnd();
		repairs.push("removed duplicated malformed span at the continuation join");
	}
	// When the continuation starts with the missing suffix (`: 2rem">...`),
	// the natural join already reconstructs the tag; no repair is needed.

	// A chunk boundary can fall in the middle of a tag. If the continuation
	// starts with the completed tag, drop the dangling prefix instead of
	// duplicating it (`...</body` + `</body></html>`).
	const danglingTag = /<[^<>]*$/.exec(partial);
	if (danglingTag && continuation.toLowerCase().startsWith(danglingTag[0].toLowerCase())) {
		// Keep the complete tag from the continuation; discard only the cut-off
		// prefix at the end of the partial answer.
		partial = partial.slice(0, danglingTag.index).trimEnd();
		repairs.push(`removed dangling tag fragment at the join: ${danglingTag[0]}`);
	}

	const maxOverlap = Math.min(160, partial.length, continuation.length);
	for (let size = maxOverlap; size >= 12; size -= 1) {
		const tail = partial.slice(-size);
		if (tail && continuation.toLowerCase().startsWith(tail.toLowerCase())) {
			continuation = continuation.slice(size);
			repairs.push(`removed duplicated join of ${size} chars`);
			break;
		}
	}

	return { text: `${partial}${continuation}`.trim(), repairs };
}

/**
 * Some models emit `<div role="form">` where a real `<form>` is required for
 * `submit` and `checkValidity()` to work. Conversion is deterministic and only
 * happens when no real form exists.
 *
 * @returns {{text: string, repairs: string[]}}
 */
export function normalizeRoleForm(text) {
	const source = String(text ?? "");
	const opening = /<div\b([^>]*\brole=["']form["'][^>]*)>/i.exec(source);
	if (!opening || /<form\b/i.test(source)) return { text: source, repairs: [] };

	let depth = 0;
	let closingIndex = -1;
	const tags = /<\/?div\b[^>]*>/gi;
	tags.lastIndex = opening.index;
	let match;
	while ((match = tags.exec(source)) !== null) {
		if (/^<\/div/i.test(match[0])) {
			depth -= 1;
			if (depth === 0) {
				closingIndex = match.index;
				break;
			}
		} else {
			depth += 1;
		}
	}
	if (closingIndex < 0) return { text: source, repairs: [] };

	const attributes = opening[1].replace(/\brole=["']form["']/i, "").trim();
	const openTag = `<form${attributes ? ` ${attributes}` : ""}>`;
	const result = `${source.slice(0, opening.index)}${openTag}`
		+ `${source.slice(opening.index + opening[0].length, closingIndex)}</form>`
		+ source.slice(closingIndex + "</div>".length);
	return { text: result, repairs: ["converted role=form div to a real form"] };
}

/** Adds continuation usage to the first call without losing the raw samples. */
export function mergeContinuationUsage(initial, continuation) {
	if (!continuation) return initial ?? null;
	if (!initial) return { ...continuation, continued: true };
	const sum = (key) => (Number(initial[key]) || 0) + (Number(continuation[key]) || 0);
	return {
		...initial,
		prompt_tokens: sum("prompt_tokens"),
		completion_tokens: sum("completion_tokens"),
		total_tokens: sum("total_tokens"),
		timing_ms: sum("timing_ms"),
		continued: true,
	};
}

/**
 * Resumes a truncated web answer with the same provider/seed and a bounded
 * budget. `askAgentFn` is injectable for tests; no call is made unless the
 * caller opts in.
 */
export async function continueWebAnswer({
	partialText,
	messages = [],
	provider = {},
	instruction = DEFAULT_CONTINUATION_INSTRUCTION,
	maxContinuationTokens = 3072,
	askAgentFn,
	signal,
	askAgentOptions = {},
} = {}) {
	const run = typeof askAgentFn === "function" ? askAgentFn : askAgent;
	const parsedBudget = Number(maxContinuationTokens);
	const budget = Number.isFinite(parsedBudget) && parsedBudget > 0 ? Math.floor(parsedBudget) : 3072;
	const nextProvider = isPlainObject(provider) ? { ...provider } : {};
	nextProvider.num_predict = budget;
	nextProvider.max_tokens = budget;
	nextProvider.maxTokens = budget;

	const result = await run({
		...(isPlainObject(askAgentOptions) ? askAgentOptions : {}),
		provider: nextProvider,
		messages: createContinuationMessages(partialText, messages, instruction),
		includeDiagnostics: true,
		signal,
	});

	const joined = repairContinuationJoin(partialText, result?.text);
	const normalized = normalizeRoleForm(joined.text);
	return {
		text: normalized.text,
		repairs: [...joined.repairs, ...normalized.repairs],
		usage: result?.usage ?? result?.diagnostics?.usage ?? null,
		diagnostics: result?.diagnostics ?? null,
		continuationTokens: budget,
		closesHtml: /<\/html>\s*$/i.test(normalized.text),
	};
}

export default {
	DEFAULT_CONTINUATION_INSTRUCTION,
	shouldContinueWeb,
	createContinuationMessages,
	repairContinuationJoin,
	normalizeRoleForm,
	mergeContinuationUsage,
	continueWebAnswer,
};
