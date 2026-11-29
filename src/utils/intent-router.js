/**
 * Small, deterministic intent router for harness callers.
 *
 * It does not call a model: it combines syntax (markup, CSS, code) with
 * injectable lexical hints to pick a system-prompt family, and resolves the
 * response language from punctuation, function words or an explicit hint.
 * Hosts can inject `taskType`, `languageHint`, `policyConfig` or a whole
 * `createIntentRouter()` instance.
 */

import { policyConfigFrom, termsPattern } from "./policy-config.js";
import { detectPromptLanguage } from "./system-prompts-en.js";

/** Canonical task-type aliases accepted by the generic task API. */
export const TASK_TYPE_ALIASES = Object.freeze({
	javascript: "js",
	python: "code",
	py: "code",
	summarize: "longContext",
});

export const normalizeTaskType = (value) => {
	const key = String(value || "").trim().toLowerCase();
	return TASK_TYPE_ALIASES[key] ?? key ?? "";
};

// Syntax is stronger than vocabulary: a prompt that already contains `<form>`
// or `@media` needs no list of page-related words.
const SYNTAX_SIGNALS = Object.freeze({
	html: /<!doctype\s+html|<html\b|<\/?(?:header|footer|form|main|section|nav|article)\b/i,
	css: /(?:@media\b|:hover\b|\bbox-sizing\s*:|--[\w-]+\s*:|\b[\w.-]+\s*\{[\s\S]*\})/i,
	js: /\b(?:function\s+\w+|=>|addEventListener|querySelector|getElementById|document\.|console\.)\b/i,
	code: /\b(?:def\s+\w+|function\s+\w+|import\s+\w+|class\s+\w+)\b/i,
});

const TASK_TYPES = Object.freeze(["html", "css", "js", "code", "longContext", "reasoning"]);

/**
 * @param {object} [options]
 * @param {string} [options.text] Last user message.
 * @param {string} [options.taskType] Explicit override from the caller.
 * @param {string} [options.languageHint] Explicit language override (`en`/`es`).
 * @param {object} [options.policyConfig] Injectable marker lists.
 * @returns {{taskType: string, language: string|null, source: string,
 *   confidence: "explicit"|"syntax"|"lexical"|"default", scores: object}}
 */
export const detectIntent = ({ text = "", taskType, languageHint, policyConfig } = {}) => {
	const config = policyConfigFrom({ policyConfig });
	const value = String(text || "");
	const language = languageHint
		? String(languageHint).toLowerCase()
		: detectPromptLanguage(value, { policyConfig: config });

	if (taskType) {
		return {
			taskType: normalizeTaskType(taskType),
			language,
			source: "caller",
			confidence: "explicit",
			scores: {},
		};
	}

	const scores = {};
	for (const type of TASK_TYPES) {
		let score = SYNTAX_SIGNALS[type]?.test(value) ? 3 : 0;
		const matches = value.match(termsPattern(config.taskMarkers[type] ?? [], "gi"));
		score += matches ? Math.min(2, matches.length) : 0;
		scores[type] = score;
	}
	const best = TASK_TYPES.reduce((winner, type) => (scores[type] > scores[winner] ? type : winner), TASK_TYPES[0]);
	return {
		taskType: scores[best] > 0 ? best : "chat",
		language,
		source: scores[best] > 0 ? (SYNTAX_SIGNALS[best]?.test(value) ? "syntax" : "lexical") : "default",
		confidence: scores[best] > 0 ? (SYNTAX_SIGNALS[best]?.test(value) ? "syntax" : "lexical") : "default",
		scores,
	};
};

/**
 * @param {object} [defaults] Options merged before every call.
 * @returns {(options?: object) => ReturnType<typeof detectIntent>}
 */
export const createIntentRouter = (defaults = {}) => (options = {}) => detectIntent({ ...defaults, ...options });

export default { TASK_TYPE_ALIASES, normalizeTaskType, detectIntent, createIntentRouter };
