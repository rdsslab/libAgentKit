/**
 * Single budget calculation for prompt injections (web/history/tool recaps).
 *
 * The context limit is shared with the answer, so every injection must leave a
 * reserve for generated tokens. One function is used by the session so that
 * web recaps, recall and future tool injections cannot silently overspend.
 */

const finite = (value, fallback) => (Number.isFinite(Number(value)) ? Number(value) : fallback);

/**
 * @param {object} [options]
 * @param {number} [options.contextLimit] Total context in tokens.
 * @param {number} [options.promptTokens=0] Tokens already used by system+turn.
 * @param {number} [options.ratio=0.6] Fraction of the *free* space injectable.
 * @param {number} [options.charsPerToken=2] Serialization estimate for recaps.
 * @param {number} [options.outputReserveTokens] Tokens kept for the answer.
 *   Defaults to 15% of the context limit.
 * @param {number} [options.maxChars] Hard cap supplied by the caller.
 * @returns {{chars: number, freeTokens: number, reserveTokens: number, capped: boolean}}
 */
export const resolveInjectionBudget = ({
	contextLimit,
	promptTokens = 0,
	ratio = 0.6,
	charsPerToken = 2,
	outputReserveTokens,
	maxChars,
} = {}) => {
	const limit = finite(contextLimit, 0);
	if (limit <= 0) return { chars: 0, freeTokens: 0, reserveTokens: 0, capped: false };

	const requestedReserve = finite(outputReserveTokens, null);
	const reserveTokens = requestedReserve != null && requestedReserve >= 0
		? Math.min(requestedReserve, limit)
		: Math.ceil(limit * 0.15);
	const freeTokens = Math.max(0, limit - Math.max(0, finite(promptTokens, 0)) - reserveTokens);
	const fraction = Math.min(1, Math.max(0, finite(ratio, 0.6)));
	const perToken = Math.max(0.1, finite(charsPerToken, 2));
	const chars = Math.max(0, Math.floor(freeTokens * fraction * perToken));
	const configured = finite(maxChars, null);
	const capped = configured != null && configured > 0 && configured < chars;
	return {
		chars: capped ? Math.floor(configured) : chars,
		freeTokens,
		reserveTokens,
		capped,
	};
};

export default { resolveInjectionBudget };
