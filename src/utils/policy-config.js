/**
 * Injectable defaults for the deterministic policies.
 *
 * The harness used to carry domain lists (site names, CSS/HTML descriptors,
 * "generic" proper nouns, language markers) inline in `policies.js`. They live
 * here so a host can replace them without forking the library. Every consumer
 * accepts an optional `policyConfig`; when absent, these defaults apply.
 *
 * These are *hints*, not an allow-list of supported services: an unknown site,
 * language or intent still works through the structural rules.
 */

const isPlainObject = (value) => value != null && typeof value === "object" && !Array.isArray(value);
const asList = (value) => (Array.isArray(value) ? value.map((item) => String(item)) : []);

export const DEFAULT_POLICY_CONFIG = Object.freeze({
	/** Sites that a user can name as a destination without saying "search". */
	namedSites: Object.freeze([
		"github", "gitlab", "bitbucket", "linkedin", "youtube", "twitter", "x.com",
		"facebook", "instagram", "tiktok", "stackoverflow", "stackexchange",
		"wikipedia", "reddit", "npm",
	]),

	/** Intent nouns kept when turning a verbose instruction into a query. */
	webIntentTerms: Object.freeze([
		"altitud", "altura", "parque", "clima", "tiempo", "precios?", "distancia",
		"poblaci[oó]n", "capital", "pa[ií]s", "monumento", "historia", "horario",
		"ubicaci[oó]n", "coordenadas", "repositorios?", "perfil", "seguidores",
		"datos\\s*p[uú]blicos", "presidente", "president", "alcalde", "mayor",
		"gobernador", "governor", "primer ministro", "prime minister",
		"campe[oó]n", "ganador", "altitude", "height", "park", "climate",
		"weather", "prices?", "distance", "population", "country", "monument",
		"history", "schedule", "location", "coordinates", "repos?", "profile",
		"followers", "public\\s*data",
	]),

	/** Generic file-name descriptors: noise in a slug, never a search intent. */
	fileDescriptors: Object.freeze([
		"vista", "aerea", "imagen", "image", "foto", "fotos", "video", "webp",
		"jpg", "jpeg", "png", "pdf", "primero", "plano", "centro", "ciudad",
		"calle", "street", "msg", "turn", "usuario", "bot", "resumen", "memoria",
	]),

	/** Capitalized common nouns: formatting artefacts, not invented claims. */
	genericCapitalized: Object.freeze([
		"internet", "web", "google", "youtube", "facebook", "instagram", "twitter",
		"telegram", "whatsapp", "wikipedia", "reddit", "github", "gitlab", "linkedin",
		"pdf", "json", "txt", "csv", "excel", "word", "usb", "led", "wifi", "cpu",
		"gpu", "arduino", "raspberry", "linux", "windows", "mac",
	]),

	/** Words that mark a correction as *code review*, not a factual dispute. */
	codeCorrectionMarkers: Object.freeze([
		"code", "codigo", "codigo fuente", "script", "funcion", "function", "clase", "class",
		"syntax", "sintaxis", "bug", "compila", "compile", "tests?", "pruebas?",
		"archivo", "file", "javascript", "python", "html", "css", "variable",
	]),

	/** Structural hints for routing a prompt to a system-prompt family. */
	taskMarkers: Object.freeze({
		html: Object.freeze(["html", "web page", "webpage", "landing", "page", "p[aá]gina", "formulario", "form"]),
		css: Object.freeze(["css", "stylesheet", "hoja de estilos", "responsive"]),
		js: Object.freeze(["javascript", "dom", "event listener", "addEventListener"]),
		code: Object.freeze(["function", "funcio[nó]n", "script", "programa", "algoritmo", "c[oó]digo"]),
		longContext: Object.freeze(["resume", "summarize", "historial", "previous messages", "conversaci[oó]n larga"]),
		reasoning: Object.freeze(["analiza", "analyze", "razona", "reason", "compara", "compare"]),
	}),

	/** Function words used only when punctuation gives no evidence. */
	languageMarkers: Object.freeze({
		es: Object.freeze([
			"hola", "por favor", "gracias", "podr[ií]as", "puedes", "necesito",
			"quiero", "dame", "escribe", "escribir", "genera", "generar", "crea",
			"crear", "devuelve", "devolver", "resume", "resumir", "explica",
			"explicar", "analiza", "analizar", "funcio[nó]n", "archivo",
			"co[dó]digo", "p[aá]gina", "lista", "siguiente", "b[aá]sico",
			"cl[ií]nica", "veterinaria", "c[oó]mo", "cu[aá]l", "cu[aá]nto",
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
		taskMarkers: (() => {
			const sourceTasks = isPlainObject(source.taskMarkers) ? source.taskMarkers : {};
			const result = {};
			for (const [name, terms] of Object.entries(DEFAULT_POLICY_CONFIG.taskMarkers)) {
				result[name] = asList(sourceTasks[name] ?? terms);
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
