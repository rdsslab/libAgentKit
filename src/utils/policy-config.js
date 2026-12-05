/**
 * Injectable policy hints for the deterministic policies.
 *
 * v0.8.1 (aligned with OpenCode/Claude Code): the kit ships NO domain lists.
 * Vendor/site names and intent phrases are CONFIG, not code: those defaults
 * are EMPTY and hosts supply their own lists (AppVars, config files). What
 * remains as a kit default is mechanism vocabulary only (technical enums and
 * linguistic dictionaries), the same category as Claude Code's built-in
 * read-only command set.
 *
 * These are *hints*, not an allow-list of supported services: an unknown site,
 * language or intent still works through the structural rules. Model-guidance
 * scoping needs no lists at all: tags travel index-aligned with the guidance
 * lines (see model-profiler `lineTags`).
 */

const isPlainObject = (value) => value != null && typeof value === "object" && !Array.isArray(value);
const asList = (value) => (Array.isArray(value) ? value.map((item) => String(item)) : []);

export const DEFAULT_POLICY_CONFIG = Object.freeze({
	/** Sites that a user can name as a destination without saying "search".
	 * DOMAIN KNOWLEDGE — ships empty; the host supplies its own. */
	namedSites: Object.freeze([]),

	/** Intent nouns kept when turning a verbose instruction into a query.
	 * DOMAIN KNOWLEDGE — ships empty. */
	webIntentTerms: Object.freeze([]),

	/** Generic file-name descriptors: noise in a slug, never a search intent.
	 * DOMAIN KNOWLEDGE — ships empty. */
	fileDescriptors: Object.freeze([]),

	/** Capitalized common nouns: formatting artefacts, not invented claims.
	 * DOMAIN KNOWLEDGE (brand/site nouns) — ships empty. */
	genericCapitalized: Object.freeze([]),

	/** Words that mark a correction as *code review*, not a factual dispute.
	 * TECHNICAL VOCABULARY (like Claude Code's read-only command set): stays
	 * as a kit default; hosts may replace it. */
	codeCorrectionMarkers: Object.freeze([
		"code", "codigo", "codigo fuente", "script", "funcion", "function", "clase", "class",
		"syntax", "sintaxis", "bug", "compila", "compile", "tests?", "pruebas?",
		"archivo", "file", "javascript", "python", "html", "css", "variable",
	]),

	/** Host phrasings for pure negative feedback (looksLikeAnswerFeedback).
	 * DOMAIN KNOWLEDGE — ships empty; the universal es/en set is in policies.js. */
	feedbackPhrases: Object.freeze([]),

	/** Structural hints for routing a prompt to a system-prompt family.
	 * TECHNICAL VOCABULARY (format/technology enums) — stays as a kit default. */
	taskMarkers: Object.freeze({
		html: Object.freeze(["html", "web page", "webpage", "landing", "page", "p[aá]gina", "formulario", "form"]),
		css: Object.freeze(["css", "stylesheet", "hoja de estilos", "responsive"]),
		js: Object.freeze(["javascript", "dom", "event listener", "addEventListener"]),
		code: Object.freeze(["function", "funcio[nó]n", "script", "programa", "algoritmo", "c[oó]digo"]),
		longContext: Object.freeze(["resume", "summarize", "historial", "previous messages", "conversaci[oó]n larga"]),
		reasoning: Object.freeze(["analiza", "analyze", "razona", "reason", "compara", "compare"]),
	}),

	/** Function words used only when punctuation gives no evidence.
	 * LINGUISTIC DICTIONARY (like stopwords) — stays as a kit default. */
	languageMarkers: Object.freeze({
		es: Object.freeze([
			"hola", "por favor", "gracias", "podr[ií]as", "puedes", "necesito",
			"quiero", "dame", "escribe", "escribir", "genera", "generar", "crea",
			"crear", "devuelve", "devolver", "resume", "resumir", "explica",
			"explicar", "analiza", "analizar", "funcio[nó]n", "archivo",
			"co[dó]digo", "p[aá]gina", "lista", "siguiente", "b[aá]sico",
			"c[oó]mo", "cu[aá]l", "cu[aá]nto",
		]),
		en: Object.freeze([
			"hello", "please", "thank you", "could you", "can you", "create",
			"generate", "write", "return", "function", "file", "page", "build",
			"implement", "need", "want", "give", "list", "next", "email", "code",
			"script", "responsive", "only", "explain", "summarize", "analyze",
		]),
	}),
});

/**
 * Returns a fresh, normalized policy configuration. Arrays passed by the host
 * replace the defaults (an empty array disables that list); missing keys keep
 * the default. Regex fragments are allowed in `webIntentTerms`.
 *
 * @param {object} [overrides]
 * @returns {typeof DEFAULT_POLICY_CONFIG}
 */
export const createPolicyConfig = (overrides = {}) => {
	const source = isPlainObject(overrides) ? overrides : {};
	const language = isPlainObject(source.languageMarkers) ? source.languageMarkers : {};
	return Object.freeze({
		namedSites: asList(source.namedSites ?? DEFAULT_POLICY_CONFIG.namedSites),
		webIntentTerms: asList(source.webIntentTerms ?? DEFAULT_POLICY_CONFIG.webIntentTerms),
		fileDescriptors: asList(source.fileDescriptors ?? DEFAULT_POLICY_CONFIG.fileDescriptors),
		genericCapitalized: asList(source.genericCapitalized ?? DEFAULT_POLICY_CONFIG.genericCapitalized),
		codeCorrectionMarkers: asList(source.codeCorrectionMarkers ?? DEFAULT_POLICY_CONFIG.codeCorrectionMarkers),
		// v0.8.3: host feedback markers for looksLikeAnswerFeedback(). The kit
		// ships the universal es/en set; this list only ADDS host phrasings.
		feedbackPhrases: asList(source.feedbackPhrases ?? DEFAULT_POLICY_CONFIG.feedbackPhrases),
		taskMarkers: (() => {
			const sourceTasks = isPlainObject(source.taskMarkers) ? source.taskMarkers : {};
			// Merge mechanism defaults with host families: iterate BOTH key sets so
			// a host can add new families without dropping the kit vocabulary.
			const names = new Set([
				...Object.keys(DEFAULT_POLICY_CONFIG.taskMarkers),
				...Object.keys(sourceTasks),
			]);
			const result = {};
			for (const name of names) {
				result[name] = asList(sourceTasks[name] ?? DEFAULT_POLICY_CONFIG.taskMarkers[name]);
			}
			return Object.freeze(result);
		})(),
		languageMarkers: Object.freeze({
			es: asList(language.es ?? DEFAULT_POLICY_CONFIG.languageMarkers.es),
			en: asList(language.en ?? DEFAULT_POLICY_CONFIG.languageMarkers.en),
		}),
	});
};

/** Extracts `policyConfig` from common option shapes used across the harness. */
export const policyConfigFrom = (options) => createPolicyConfig(
	isPlainObject(options) ? (options.policyConfig ?? options.config ?? {}) : {},
);

const patternCache = new Map();

/**
 * Word-boundary alternation built from an injected list. Cached by terms+flags
 * so the hot policy path does not recompile a regex on every message.
 *
 * @param {string[]} terms
 * @param {string} [flags]
 * @returns {RegExp}
 */
export const termsPattern = (terms, flags = "gi") => {
	const values = asList(terms);
	const key = `${flags}\u0000${values.join("\u0000")}`;
	let pattern = patternCache.get(key);
	if (!pattern) {
		const source = values.length ? values.join("|") : "(?!)";
		pattern = new RegExp(`\\b(?:${source})\\b`, flags);
		patternCache.set(key, pattern);
	}
	return pattern;
};

export default { DEFAULT_POLICY_CONFIG, createPolicyConfig, policyConfigFrom, termsPattern };
