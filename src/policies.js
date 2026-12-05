/**
 * Deterministic policies for agents backed by small or weak models.
 *
 * These are pure functions: no network, no filesystem, no Telegram. They extract
 * the decisions an agent needs to make before/after calling the model, so the
 * same rules can be reused from a bot, an HTTP endpoint or a task.
 *
 * Ported from the ollama-bot harness; kept dependency-free on purpose.
 * Domain lists are injectable through `policyConfig` (see `policy-config.js`).
 */

import { createPolicyConfig, policyConfigFrom, termsPattern } from "./utils/policy-config.js";
import { detectTextLanguage } from "./language-detect.js";

/**
 * Truncates a value with an ellipsis.
 *
 * @param {*} value
 * @param {number} max Maximum output length.
 * @returns {string} Empty string when `max` is not positive.
 */
export const short = (value, max) => {
	const text = String(value == null ? "" : value);
	if (!Number.isFinite(max) || max <= 0) {
		return "";
	}
	if (text.length <= max) return text;
	// The ellipsis is part of the budget: `short(x, 4)` must never return 6 chars.
	return max <= 3 ? text.slice(0, max) : `${text.slice(0, max - 3)}...`;
};

/**
 * Lowercases and strips accents so Spanish/English regexes match either spelling.
 *
 * @param {*} value
 * @returns {string}
 */
export const normalizeForMatch = (value) => String(value || "")
	.normalize("NFD")
	.replace(/[\u0300-\u036f]/g, "")
	.toLowerCase()
	.trim();

// The recall patterns cover the phrasings that were missing and made the bot
// answer "no tengo acceso a las fotos" even though the history search could
// find them: "las ultimas cinco fotos que se revisaron", "todos los autos",
// "las fotos que me mandaste", ...
const RECALL_RE = /(recuerdas|te acuerdas|acuerdas de|te (mande|envie|pase|dije|comente|pregunte|mostre|enviaste)|lo que (hablamos|dijimos|dije|te dije|comentamos|vimos)|conversacion(es)? (pasad|anterior|de antes)|(mensajes?|historial) (anterior(es)?|pasad|viej)|(antes|anteriormente|hace (mucho|dias|semanas|meses|anos|un rato|tiempo))|(esa|aquella|la misma) (foto|imagen|video|audio)|hablamos de|habiamos hablado|como te dije|ayer|antier|la ultima vez|otra vez te|(ultim[ao]s?|anteriores|pasad[ao]s?|tod[ao]s?|revisad[ao]s?|vist[ao]s?|enviad[ao]s?|mandad[ao]s?)[^.]{0,70}(foto(?:s)?|imagen(?:es)?|video(?:s)?|audio(?:s)?|archivo(?:s)?|documento(?:s)?|auto(?:s)?|vehiculo(?:s)?|carro(?:s)?)|(foto(?:s)?|imagen(?:es)?|video(?:s)?|audio(?:s)?|auto(?:s)?|vehiculo(?:s)?|carro(?:s)?)[^.]{0,70}(ultim[ao]s?|anteriores|pasad[ao]s?|revisad[ao]s?|vist[ao]s?|enviad[ao]s?|mandad[ao]s?)|resumen de[^.]{0,50}(foto(?:s)?|imagen(?:es)?|video(?:s)?)|lista de (tod[ao]s? )?(los|las) (auto(?:s)?|vehiculo(?:s)?|carro(?:s)?|foto(?:s)?|imagen(?:es)?)|do you recall|did you (?:recall|remember)|do you remember|what did we (?:discuss|search|talk|see)|(?:we|you) (?:discussed|talked about|saw|searched) earlier|earlier (?:in|conversation|turn)|previous (?:turns?|messages?|conversation)|last time)/i;

const MEDIA_RE = /(foto(?:s)?|imagen(?:es)?|video(?:s)?|audio(?:s)?|nota de voz|voz|grabacion|captura|pantalla|auto(?:s)?|vehiculo(?:s)?|carro(?:s)?|placa(?:s)?|modelo(?:s)?|color(?:es)?)/i;
const COUNT_FOLLOWUP_RE = /(cuant[oa]s?|que (era|fue|dije|te dije|se dijo)|donde (estaba|quedo)|cual (era|fue)|lista|detalles|resumen|todos|todas|modelos|colores|placas)/i;

/**
 * True when the message asks about something said/shown earlier. Kept
 * deliberately conservative: a false positive costs one history lookup.
 *
 * @param {string} text User message.
 * @returns {boolean}
 */
export const looksLikeRecall = (text) => {
	const normalized = normalizeForMatch(text);
	if (normalized.length < 6) {
		return false;
	}
	if (RECALL_RE.test(normalized)) {
		return true;
	}
	// "cuantas gallinas habia?" only makes sense as a recall if it names media.
	return MEDIA_RE.test(normalized) && COUNT_FOLLOWUP_RE.test(normalized);
};

/**
 * Renders the rows returned by a history-search tool into prompt text.
 *
 * @param {{results?: Array<{created_at?: string, role?: string, kind?: string, content?: string, next?: {role?: string, content?: string}}>}} found
 * @param {{title?: string, budget?: number, instructions?: string}} [options]
 * @returns {string} Prompt text, or an empty string when there are no results.
 */
export const formatHistoryRecap = (found, options = {}) => {
	const rows = found && Array.isArray(found.results) ? found.results : [];
	if (!rows.length) {
		return "";
	}

	const budget = Number.isFinite(options.budget) ? options.budget : 1800;
	const lines = [];
	let remaining = budget;

	for (const row of rows) {
		const when = row?.created_at ? String(row.created_at).slice(0, 10) : "";
		const who = row?.role === "assistant" ? "assistant" : "user";
		const kind = row?.kind ? ` [${row.kind}]` : "";
		let line = `- ${when ? `${when} ` : ""}${who}${kind}: ${short(String(row?.content || ""), 320)}`;
		if (row?.next && row.next.content) {
			const whoNext = row.next.role === "assistant" ? "assistant" : "user";
			line += `\n  ${whoNext}: ${short(String(row.next.content), 320)}`;
		}
		if (line.length > remaining) {
			break;
		}
		remaining -= line.length;
		lines.push(line);
	}

	if (!lines.length) {
		return "";
	}

	const title = options.title || "PREVIOUS MESSAGES RECOVERED FROM THE USER HISTORY";
	const instructions = options.instructions
		|| "Use these messages if they answer the question. Do not claim you lack access to photos, audio or earlier conversations: the data is here. If they do not answer, say so and offer to search for something else.";

	return `${title}:\n${lines.join("\n")}\n\n${instructions}`;
};

/**
 * Matches a bare URL or `www.` link in user text.
 *
 * @type {RegExp}
 */
export const URL_RE = /(https?:\/\/\S+|www\.\S+|\b[a-z0-9-]+\.(?:com|net|org|io|co|ai|dev|app|es|com\.br|com\.ar|com\.mx|co\.uk)\/\S*)/i;

// Named destinations are a web query even when the user does not say
// "internet": "busca en github a edwinspire" must not be treated as chit-chat.
// The list is injectable (`policyConfig.namedSites`); the structural action
// rule below does not depend on any particular site.
const SITE_ACTION_RE = /\b(?:busca|buscame|buscar|busque|ver|ve|mira|muestrame|revisa|consulta|investiga|perfil|cuenta|repo|repositorio|canal|video|pagina|sitio|web|user|usuario|datos|publicos|followers|seguidores)\b/i;

// Multilingual trigger words: es, en, pt, fr, de, it. The text is accent
// normalized before matching, so "noticias", "noticias" and "meteo" all hit.
const EXPLICIT_WEB_RE = /\b(busca|buscame|buscar|busque|investiga|investigue|investigar|averigua|averigüe|averiguar|consulta|consultar|googlea|search|look up|find out|cherche|chercher|rechercher|suche|suchen|cerca|cercare|pesquise|pesquisar|procure|procurar|dime|dame|muestrame|show me|tell me)\b[^.]{0,60}\b(internet|la web|web|google|online|en linea|en ligne|im web|na web)\b/;
const FRESH_DATA_RE = /\b(precios?|precos?|prix|preise|cotizaciones?|clima|meteo|meteorologia|weather|pronosticos?|prevision|temperatura|temperature|noticias?|news|nouvelles|nachrichten|notizie|resultados?|marcador|score|posiciones|standings|estrenos?|taquilla|box office|tipo de cambio|exchange rate|dolar|usd|eur|cop|mxn|criptomoneda|bitcoin|crypto|bolsa|stock market)\b/;
const FRESH_WHEN_RE = /\b(hoy|ahora|actual|actualmente|esta semana|este mes|manana|ayer|today|now|current|currently|this week|this month|tomorrow|yesterday|aujourdhui|maintenant|cette semaine|heute|jetzt|aktuell|diese woche|hoje|agora)\b/;
const STANDALONE_WEB_RE = /\b(clima|weather|meteo|precios?|precos?|prix|preise|noticias?|news|nouvelles|nachrichten|tipo de cambio|dolar)\b/;

/**
 * True when the message clearly asks for fresh web data. Small models answer
 * "no tengo acceso a internet" when handed a tool, so the harness searches first
 * and injects the results.
 *
 * A URL pasted by the user always counts as a web query, whatever the language.
 *
 * @param {string} text User message.
 * @returns {boolean}
 */
export const looksLikeWebQuery = (text, options = {}) => {
	const config = policyConfigFrom(options);
	const raw = String(text || "");
	const normalized = normalizeForMatch(raw);
	if (!normalized) {
		return false;
	}
	if (URL_RE.test(raw)) {
		return true;
	}
	if (normalized.length > 300) {
		return false;
	}

	return EXPLICIT_WEB_RE.test(normalized)
		|| STANDALONE_WEB_RE.test(normalized)
		|| (termsPattern(config.namedSites, "i").test(normalized) && SITE_ACTION_RE.test(normalized))
		|| (FRESH_DATA_RE.test(normalized) && FRESH_WHEN_RE.test(normalized));
};

const isPlainObjectSafe = (value) => value != null && typeof value === "object" && !Array.isArray(value);

/**
 * Decides whether the deterministic pre-search should run before the model.
 * `webAllowed` must be computed by the caller with
 * `resolveToolCapability("web_search", caps)`, so a disabled capability cannot
 * be bypassed by a prompt that says "search the internet".
 *
 * @param {object} [options]
 * @param {boolean|"auto"|"always"} [options.preSearch] Harness setting.
 * @param {string} [options.lastUserText] User message to classify.
 * @param {boolean} [options.webAllowed=true] Whether the web capability allows it.
 * @param {object} [options.webSearchConfig] Per-call web options; `query` or
 *   `preSearch: true` forces the search.
 * @param {object} [options.policyConfig] Injectable policy hints, forwarded to
 *   `looksLikeWebQuery()` so host-supplied site/intent lists apply here too.
 * @returns {boolean}
 */
export const shouldRunPreSearch = ({
  preSearch,
  lastUserText,
  webAllowed = true,
  webSearchConfig = {},
  policyConfig,
} = {}) => {
  if (!webAllowed) return false;
  return preSearch === true
    || preSearch === "always"
    || (preSearch === "auto" && looksLikeWebQuery(lastUserText, { policyConfig }))
    || (isPlainObjectSafe(webSearchConfig) && webSearchConfig.preSearch === true);
};

// Relleno que no ayuda a un buscador: "datos verificables sobre el lugar que
// viste en la imagen: altitud..." debe convertirse en "Quito Ecuador altitud".
const WEB_SCAFFOLD_RE = /\b(?:datos|informacion|información|detalles|referencias|data|details|references)\s+(?:verificables?|confiables?|actuales?|verifiable|reliable|current)?\s*(?:sobre|de|acerca\s+de|about|of)?|sobre\s+(?:el\s+)?lugar\s+que\s+viste|sobre\s+lo\s+que\s+viste|que\s+viste\s+en\s+la\s+imagen|que\s+aparece\s+en\s+(?:la\s+imagen|primer\s+plano)|en\s+primer\s+plano|en\s+la\s+imagen|about\s+(?:the\s+)?place\s+in\s+the\s+image|in\s+the\s+foreground|verificables?|verifiable|please|por\s+favor/gi;

const webIntentPattern = (config) => termsPattern(config.webIntentTerms, "gi");

// Regla estructural en lugar de un diccionario de stopwords: una palabra
// capitalizada que ABRE una frase del recap es andamiaje del harness
// ("MENSAJES ANTIGUOS...", "Based on...", "However..."), no una entidad.
// Las palabras que vienen de un slug de archivo o del mensaje del usuario van
// protegidas: son las que de verdad le interesan al buscador.
// El `¿` inicial de las preguntas en español también cuenta como apertura de
// frase: sin él, "¿Recuerdas…" se colaba como entidad del recap.
const SENTENCE_BOUNDARY_RE = /(?:[.!?:;¿¡"'(\n]\s*|[-–—]\s+)$/;

// Único resto de lista, y solo para slugs: descriptores genéricos de archivo
// (`policyConfig.fileDescriptors`, inyectable por el host).

const startsSentence = (text, index) => {
	const prefix = String(text || "").slice(0, index);
	return prefix.trim() === "" || SENTENCE_BOUNDARY_RE.test(prefix);
};

const extractEntities = (value, { protect = false, policyConfig } = {}) => {
	const config = policyConfig ?? createPolicyConfig();
	const fileDescriptors = new Set(config.fileDescriptors.map(normalizeForMatch));
	const text = String(value || "");
	const found = [];
	// Los nombres de archivo llegan como slugs en minúsculas
	// ("vista-aérea-de-quito-..."): el lugar está ahí aunque el modelo pequeño
	// no haya sabido nombrarlo. Van PRIMERO para no quedar fuera del top 5.
	for (const match of text.matchAll(/\b[a-záéíóúüñ]{3,}(?:[-_][a-záéíóúüñ]{2,})+\b/g)) {
		for (const part of match[0].split(/[-_]/)) {
			found.push({
				word: part.charAt(0).toUpperCase() + part.slice(1),
				index: match.index,
				fromSlug: true,
			});
		}
	}
	for (const match of text.matchAll(/\b[A-ZÁÉÍÓÚÜÑ][\wÁÉÍÓÚÜÑáéíóúüñ'-]+\b/g)) {
		found.push({ word: match[0], index: match.index, fromSlug: false });
	}

	const unique = [];
	for (const candidate of found) {
		const word = candidate.word.trim();
		const normalized = normalizeForMatch(word);
		if (word.length < 3 || /^[A-ZÁÉÍÓÚÜÑ]{3,}$/.test(word)) continue; // cabeceras MAYÚSCULAS
		if (candidate.fromSlug) {
			// Artículos y preposiciones del slug son ruido estructural, no léxico.
			if (word.length <= 3 || fileDescriptors.has(normalized)) continue;
		} else if (!protect && startsSentence(text, candidate.index)) {
			continue;
		}
		if (unique.some((item) => normalizeForMatch(item) === normalized)) continue;
		unique.push(word);
	}
	return unique.slice(0, 5);
};

// "en github a edwinspire" carries two entities that extractEntities() misses:
// the site is lowercase and the handle is not capitalised. Keep them explicit
// instead of hoping the search engine infers them from a sentence fragment.
const extractSiteEntities = (text, config = createPolicyConfig()) => {
	const found = [];
	if (!config.namedSites.length) return found;
	const sites = config.namedSites.join("|");
	const pattern = new RegExp(`\\b(?:en|de|del|from|at)\\s+(${sites})\\b(?:\\s*(?:a|de|user|usuario|user:|:|@)\\s*([@\\w][\\w.-]*))?`, "gi");
	for (const match of String(text || "").matchAll(pattern)) {
		found.push(match[1].charAt(0).toUpperCase() + match[1].slice(1).toLowerCase());
		if (match[2] && !/^(?:su|la|el|el|los|las| cuenta| cuenta)$/i.test(match[2])) {
			found.push(match[2].replace(/^@/, ""));
		}
	}
	return found;
};

/**
 * Turns a verbose instruction into a search-engine-friendly query.
 * `options.context` (typically a memory recap) supplies proper nouns the new
 * message only refers to as "the thing in the image".
 *
 * @param {string} text Verbose user instruction.
 * @param {{context?: string}} [options] Extra proper nouns to include.
 * @returns {string} Short query (max 160 chars).
 */
export const cleanWebQuery = (text, options = {}) => {
	const config = policyConfigFrom(options);
	const raw = String(text || "").trim();
	// "quién es X" / "who is X" is already a search query: reducing it to the
	// extracted entity produced "Quien" and killed the lookup.
	if (/^[¿¡\s]*(?:quien(?:es)?|who(?:\s+is)?|que\s+es|qu[eé]\s+es|what\s+is)\b/i.test(raw)) {
		return short(raw.replace(/^[¿¡\s]+/, ""), options.maxQueryChars ?? 160);
	}
	// Un verbo en imperativo al principio es una instrucción, no una entidad:
	// se quita por su POSICIÓN, sin mantener una lista de palabras prohibidas.
	const stripped = raw.replace(
		/^[¿¡\s]*(?:(?:tu|oye|por favor|please|bitte|s'il te plait)\s+)?(?:busca(?:me)?|buscar|investiga(?:r)?|averigua|consulta(?:r)?|dime|dame|search|look up|find out|cherche|rechercher|suche|cerca|pesquise|procure|analiza(?:r)?|describe(?:r)?|resume(?:n|r)?|explica(?:r)?|verifica(?:r)?|confirma(?:r)?|recuerda(?:s|r)?|cu[aá]l|qu[eé])\b(?:\s+(?:en\s+)?(?:internet|la\s+web|web|google|online|en\s+linea|en\s+ligne|im\s+web|na\s+web))?\s*[:,]?\s*/i,
		"",
	).trim();
	const cleaned = stripped
		.replace(WEB_SCAFFOLD_RE, " ")
		.replace(/\s+/g, " ")
		.replace(/^[\s:,.-]+|[\s:,.-]+$/g, "")
		.trim() || stripped;

	const context = isPlainObjectSafe(options) ? options.context : "";
	const entities = [
		...extractSiteEntities(cleaned, config),
		...extractEntities(context, { policyConfig: config }),
		...extractEntities(cleaned, { protect: true, policyConfig: config }),
	].filter((word, index, all) => all.findIndex((item) => normalizeForMatch(item) === normalizeForMatch(word)) === index);
	const intents = [...new Set((cleaned.match(webIntentPattern(config)) || []).map((word) => word.toLowerCase()))];
	const parts = entities.length ? [...entities, ...intents] : [];
	return short(parts.join(" ") || cleaned || raw, 160);
};

const GENERIC_WEB_INSTRUCTION_RE = /^[¿¡\s]*(?:(?:tu|oye|por favor|please)\s+)?(?:busca(?:me)?|buscar|busque|investiga(?:r)?|averigua|consulta(?:r)?|search|look\s+up|find\s+out)\b(?:\s+(?:en\s+)?(?:internet|la\s+web|web|google|online|en\s+linea|en\s+ligne|im\s+web|na\s+web))?[?!.\s]*$/i;

/** True for "busca en internet" with no target: the query lives in the quoted message. */
export const isGenericWebInstruction = (text) => GENERIC_WEB_INSTRUCTION_RE.test(normalizeForMatch(text));

/**
 * Chooses what to search: the user's own words first, then the quoted question
 * when the new text is only an instruction ("busca en internet" replying to a
 * concrete request). A generic instruction never becomes the search query.
 *
 * @param {object} [options]
 * @param {string} [options.ownText] Current user message.
 * @param {string} [options.quotedText] Message the user is quoting.
 * @param {string} [options.context] Proper nouns from memory/attachments.
 * @param {object} [options.policyConfig] Injectable policy hints (v0.8.1).
 * @returns {string} Search query, or an empty string when neither text looks like a web query.
 */
export const pickWebQuery = ({ ownText = "", quotedText = "", context = "", policyConfig } = {}) => {
	const own = String(ownText || "");
	const quoted = String(quotedText || "");
	const ownLooks = looksLikeWebQuery(own, { policyConfig });
	const generic = isGenericWebInstruction(own);
	const ownQuery = ownLooks ? cleanWebQuery(own, { context, policyConfig }) : "";

	if (ownLooks && !generic && ownQuery.length >= 8) {
		return ownQuery;
	}
	if (quoted) {
		const quotedQuery = looksLikeWebQuery(quoted, { policyConfig })
			? cleanWebQuery(quoted, { context, policyConfig })
			: cleanWebQuery(quoted, { context: [ownQuery, context].filter(Boolean).join("\n"), policyConfig });
		if (quotedQuery && quotedQuery.length >= 3) {
			return quotedQuery;
		}
	}
	return generic && !context ? "" : ownQuery;
};

/**
 * Renders web-search results into prompt text.
 *
 * @param {{results?: Array<{title?: string, url?: string, snippet?: string}>, source?: string, query?: string}} found
 * @param {{budget?: number, maxResults?: number, title?: string, instructions?: string}} [options]
 * @returns {string} Prompt text, or an empty string when there are no results.
 */
export const formatWebRecap = (found, options = {}) => {
	const results = found && Array.isArray(found.results) ? found.results : [];
	if (!results.length) {
		return "";
	}

	const budget = Number.isFinite(options.budget) ? options.budget : 2200;
	const maxResults = Number.isFinite(options.maxResults) ? options.maxResults : 6;
	const lines = [];
	let remaining = budget;

	for (let index = 0; index < results.length && index < maxResults; index += 1) {
		const result = results[index] || {};
		const line = `${index + 1}. ${short(String(result.title || "(untitled)"), 160)}`
			+ `\n   ${short(String(result.url || ""), 200)}`
			+ `\n   ${short(String(result.snippet || ""), 320)}`;
		if (line.length > remaining) {
			break;
		}
		remaining -= line.length;
		lines.push(line);
	}

	if (!lines.length) {
		return "";
	}

	const engine = (found && found.source) || "web";
	const queryLabel = found && found.query ? `"${short(String(found.query), 120)}"` : "automatica";
	const title = options.title || `WEB SEARCH RESULTS (${engine}, ${queryLabel})`;
	const instructions = options.instructions
		|| "Use these results to answer and cite the source (title or URL). Do not claim you lack internet access: the data is here. If they do not answer the question, say so.";

	return `${title}:\n${lines.join("\n")}\n\n${instructions}`;
};

/**
 * Deterministic grounding check: every number and proper noun the answer
 * asserts must appear in the web sources we injected. No second LLM call, so
 * it works with tiny local models too.
 *
 * @param {object} [options]
 * @param {string} [options.text] Model answer to verify.
 * @param {Array<object>} [options.webResults] Injected search results.
 * @returns {{ok: boolean|null, unsupported: string[], supported: string[],
 *   coverage: number|null, confidence: "low"|"medium"|"high"|null,
 *   sourceChars: number, checked?: object, reason?: string}}
 */
const groundingNumbers = (text) => {
	// "2. 10 candidatos" used to become the invented number "210": list markers
	// are formatting, not part of the figure that follows them.
	const claimText = String(text || "").replace(/(^|\n)\s*\d{1,3}[.)]\s+/g, "$1");
	const matches = claimText.match(/\d[\d.,\s]{0,12}\d/g) || [];
	const unique = new Set();
	for (const raw of matches) {
		const digits = raw.replace(/[.,\s]/g, "");
		if (digits.length >= 3) unique.add(digits); // 2.850 y 2850 son el mismo dato
	}
	return [...unique];
};

const groundingEntities = (text) => {
	// Negritas, encabezados y citas son formato, no afirmaciones: sin quitarlos,
	// `**City Altitude**:` se marcaba como entidad sin respaldo. Los sustituimos
	// por espacios (no por "") para no pegar palabras vecinas.
	const source = String(text || "").replace(/[*_#~`>]/g, " ");
	const values = [];
	const re = /\b[A-ZÁÉÍÓÚÜÑ][\wÁÉÍÓÚÜÑáéíóúüñ'-]*(?:\s+[A-ZÁÉÍÓÚÜÑ][\wÁÉÍÓÚÜÑáéíóúüñ'-]*)+\b|\b[A-ZÁÉÍÓÚÜÑ][\wÁÉÍÓÚÜÑáéíóúüñ'-]+\b/g;
	for (const match of source.matchAll(re)) {
		const phrase = match[0].trim();
		if (phrase.length < 4 || /^[A-ZÁÉÍÓÚÜÑ\s'-]+$/.test(phrase)) continue;
		if (startsSentence(source, match.index)) continue; // "Based", "The", "However"…
		// "Fuente:" es una etiqueta de cita, no una afirmación que verificar.
		if (source.slice(match.index + match[0].length).trimStart().startsWith(":")) continue;
		values.push(phrase);
	}
	return [...new Set(values)];
};

/**
 * Checks answer claims against injected web sources without a second LLM call.
 *
 * @param {object} [options]
 * @param {string} [options.text] Model answer to verify.
 * @param {Array<object>} [options.webResults] Injected search results.
 * @param {string} [options.userText] Current user message; names it contains are context, not claims.
 * @returns {{ok: boolean|null, unsupported: string[], supported: string[],
 *   coverage: number|null, confidence: string|null, sourceChars: number,
 *   checked?: object, reason?: string}}
 */
// Capitalized common nouns are not claims invented by the model. "Internet"
// appeared as an unsupported entity on every Spanish answer and blocked the
// whole response, so the user got a raw source dump instead of the answer.
const DEFAULT_GENERIC_CAPITALIZED = new Set(createPolicyConfig().genericCapitalized.map(normalizeForMatch));

export const checkGrounding = ({ text = "", webResults = [], userText = "", policyConfig } = {}) => {
	const config = policyConfig ?? createPolicyConfig();
	const genericCapitalized = policyConfig && policyConfig.genericCapitalized
		? new Set(policyConfig.genericCapitalized.map((word) => normalizeForMatch(word)))
		: DEFAULT_GENERIC_CAPITALIZED;
	const rows = Array.isArray(webResults) ? webResults : [];
	const normalizedUser = normalizeForMatch(userText);
	const source = rows
		.map((row) => [row?.title, row?.snippet, row?.text, row?.content].filter(Boolean).join(" "))
		.join(" ");
	// 2.850 y 2850 deben compararse igual; el normalizador general conserva
	// la puntuación porque en texto sirve para delimitar frases.
	const normalizedSource = normalizeForMatch(source).replace(/(\d)[.,](?=\d)/g, "$1");
	if (!normalizedSource.trim()) {
		return {
			ok: null,
			unsupported: [],
			supported: [],
			sourceChars: 0,
			coverage: null,
			confidence: null,
			reason: "no web sources",
		};
	}

	// A URL is a pointer, not a set of claims: digits and capitalized words in
	// its path previously showed up as "unsupported" facts and blocked answers.
	const claimText = String(text || "").replace(/(https?:\/\/|www\.)[^\s<>"')\]]+/gi, " ");
	const numbers = groundingNumbers(claimText);
	const entities = groundingEntities(claimText);
	const unsupported = [];
	const supported = [];
	for (const number of numbers) {
		(normalizedSource.includes(number) ? supported : unsupported).push(number);
	}
	for (const entity of entities) {
		const words = normalizeForMatch(entity).split(/\s+/);
		// A name that came from the user's own question is context, not a claim
		// the model invented. The same applies to generic capitalized nouns.
		if (words.length === 1 && genericCapitalized.has(words[0])) continue;
		if (normalizedUser && normalizedUser.includes(words.join(" "))) continue;
		let found = normalizedSource.includes(words.join(" "));
		if (!found && words.length > 1) {
			// "Quito Central Park": basta con que aparezca "quito central" o
			// "central park" para considerar respaldada la frase.
			for (let index = 0; index < words.length - 1 && !found; index += 1) {
				found = normalizedSource.includes(words.slice(index, index + 2).join(" "));
			}
		}
		(found ? supported : unsupported).push(entity);
	}
	const checkedCount = numbers.length + entities.length;
	const coverage = checkedCount ? Number((supported.length / checkedCount).toFixed(2)) : null;
	// Coverage alone is misleading: one entity in a 40-char snippet is not the
	// same evidence as five claims against a full page. Report both.
	let confidence = "low";
	if (source.length >= 600 && checkedCount >= 3 && coverage === 1) confidence = "high";
	else if (source.length >= 200 && (coverage ?? 0) >= 0.5) confidence = "medium";
	return {
		ok: unsupported.length === 0,
		unsupported,
		supported,
		coverage,
		confidence,
		sourceChars: source.length,
		checked: { numbers: numbers.length, entities: entities.length },
	};
};

/**
 * Check that every URL cited in an answer really came from the injected web
 * results. A made-up domain is a hallucination even when the names around it
 * happen to be right, so this is checked separately from `checkGrounding()`.
 * Pure and provider-agnostic: no network, no bot logic.
 *
 * @param {object} [options]
 * @param {string} [options.text] Model answer to verify.
 * @param {Array<object>} [options.webResults] Injected search results.
 * @returns {{ok: boolean|null, valid: string[], invalid: string[],
 *   cleanedText: string, checked: number, sourceChars: number, reason?: string}}
 */
const SOURCE_URL_KEYS = ["url", "link", "href", "uri", "source_url", "sourceUrl"];

const sourceKey = (value) => {
	let raw = String(value || "").trim().replace(/[),.;]+$/, "");
	if (!raw) return "";
	if (/^www\./i.test(raw)) raw = `https://${raw}`;
	try {
		const parsed = new URL(raw);
		if (!/^https?:$/i.test(parsed.protocol)) return "";
		return `${parsed.hostname.replace(/^www\./i, "").toLowerCase()}${parsed.pathname.replace(/\/+$/, "")}`;
	} catch {
		return normalizeForMatch(raw).replace(/^https?:\/\//, "").replace(/^www\./, "").replace(/\/+$/, "");
	}
};

const citedUrls = (text) => {
	const source = String(text || "");
	const found = [];
	const markdown = /\[([^\]]+)\]\((https?:\/\/[^\s<>"')\]]+|www\.[^\s<>"')\]]+)\)/gi;
	// Mask links already captured as markdown so the generic pass does not
	// count them twice, and so their positions stay valid for the cleanup.
	const rest = source.replace(markdown, (whole, label, url, offset) => {
		found.push({ url, label, start: offset, end: offset + whole.length });
		return " ".repeat(whole.length);
	});
	const bare = /(https?:\/\/|www\.)[^\s<>"')\]]+/gi;
	for (const match of rest.matchAll(bare)) {
		found.push({ url: match[0], label: "", start: match.index, end: match.index + match[0].length });
	}
	return found.sort((a, b) => a.start - b.start);
};

export const checkSources = ({ text = "", webResults = [] } = {}) => {
	const answer = String(text || "");
	const rows = Array.isArray(webResults) ? webResults : [];
	const keys = [];
	let sourceChars = 0;
	for (const row of rows) {
		for (const key of SOURCE_URL_KEYS) {
			const value = sourceKey(row?.[key]);
			if (value) keys.push(value);
		}
		const blob = [row?.title, row?.snippet, row?.text, row?.content].filter(Boolean).join(" ");
		sourceChars += blob.length;
		for (const match of blob.matchAll(/\b(?:https?:\/\/|www\.)[^\s<>"')\]]+/gi)) {
			const value = sourceKey(match[0]);
			if (value) keys.push(value);
		}
	}
	const citations = citedUrls(answer);
	const valid = [];
	const invalid = [];
	const removals = [];
	for (const citation of citations) {
		const key = sourceKey(citation.url);
		const supported = key && keys.some((entry) => (
			entry === key || entry.startsWith(`${key}/`) || key.startsWith(`${entry}/`)
		));
		if (supported) {
			valid.push(citation.url);
			continue;
		}
		invalid.push(citation.url);
		// Keep the markdown label, except when the label is the URL itself:
		// `[https://x](https://x)` would otherwise survive as a bare fake link.
		const replacement = URL_RE.test(citation.label) ? "" : citation.label;
		removals.push({ ...citation, replacement });
	}
	let cleanedText = answer;
	for (const item of removals.sort((a, b) => b.start - a.start)) {
		cleanedText = cleanedText.slice(0, item.start) + item.replacement + cleanedText.slice(item.end);
	}
	cleanedText = cleanedText
		.replace(/[ \t]{2,}/g, " ")
		.replace(/\s+([.,;:])(\s|$)/g, "$1$2")
		.trim();
	if (!citations.length) {
		return { ok: null, valid, invalid, cleanedText, checked: 0, sourceChars, reason: "no cited URLs" };
	}
	if (!keys.length) {
		return { ok: null, valid, invalid, cleanedText, checked: citations.length, sourceChars, reason: "no web sources" };
	}
	return {
		ok: invalid.length === 0,
		valid,
		invalid,
		cleanedText,
		checked: citations.length,
		sourceChars,
	};
};

/**
 * Compact tool payload: what an LLM needs, without dumping full pages (every
 * extra token costs prompt-processing time on CPU models).
 *
 * @param {object} found Raw `webSearch()` result.
 * @param {object} [options] `maxResults`, `snippetLength`, `textLength`.
 * @returns {object} Trimmed result with `ok`, `source`, `results` and `note`.
 */
export const trimWebResults = (found, { maxResults = 4, snippetLength = 300, textLength = 700 } = {}) => {
	const rows = found && Array.isArray(found.results) ? found.results : [];
	return {
		ok: Boolean(found && found.ok),
		source: (found && found.source) || null,
		results: rows.slice(0, maxResults).map((row) => {
			const item = {
				title: short(String(row?.title || ""), 140),
				url: short(String(row?.url || ""), 200),
				snippet: short(String(row?.snippet || ""), snippetLength),
			};
			if (row?.text) {
				item.text = short(String(row.text), textLength);
			}
			return item;
		}),
		note: (found && found.note) || "",
	};
};

/**
 * Detects a request to analyse media that was never attached, so the host can
 * ask for the file instead of letting the model answer "I cannot see images".
 *
 * @param {string} text User message.
 * @returns {boolean}
 */
export const looksLikeMissingMedia = (text) => {
	const normalized = normalizeForMatch(text);
	if (!normalized || normalized.length > 140) {
		return false;
	}
	if (/\b(anterior|ultima|ultimo|de antes|pasada|pasado|recuerda|recuerdas|historial|ayer|envie|mande|pase)\b/.test(normalized)) {
		return false;
	}
	return /(analiza|analizar|describe|describir|mira|mirar|revisa|revisar|lee|leer|transcribe|resume|resumir|que (se )?ve|que hay)\b[^.]{0,40}\b(esta|este|esa|ese|la|el|mi)\b[^.]{0,12}\b(imagen|foto|video|captura|pantalla)\b/.test(normalized);
};

/**
 * Merges a Telegram-style quoted message into the prompt.
 *
 * @param {string} text
 * @param {{text?: string}|null|undefined} quoted
 * @param {{label?: string}} [options]
 * @returns {string} Merged prompt text.
 */
export const mergeQuoted = (text, quoted, options = {}) => {
	const base = String(text || "").trim();
	if (!quoted || !quoted.text) {
		return base;
	}
	const label = options.label || "";

	return base ? `${base}\n\n${label}${quoted.text}` : `${label}${quoted.text}`;
};

const NO_ANSWER_RE = /^(?:no\b[^.]{0,90}\b(?:se|sabe|tengo|dispongo|puedo|encuentro|hay|disponible|acceso|informacion|datos|conozco|confirmar|verificar|respuesta|saber)|no\s+lo\s+se|sin\s+(?:datos|informacion|respuesta)|i\s+(?:do\s+not|don't)\s+know|i\s+(?:cannot|can't|have\s+no)\s+(?:access|information|data)|no\s+answer)\b/i;

/**
 * True when the model only refused or disclaimed knowledge. Used to offer a
 * deterministic web-search retry instead of leaving the user without a path.
 *
 * @param {string} text Model answer.
 * @returns {boolean}
 */
export const looksLikeNoAnswer = (text) => {
	const normalized = normalizeForMatch(text).replace(/^[\s*_#>\-]+/, "");
	if (!normalized) return true;
	return NO_ANSWER_RE.test(normalized);
};

// --- v0.8.3: quality gates -------------------------------------------------
// Tiny models sometimes return text that *looks* like an answer but is
// incoherent: fragment loops (",,", "'s's"), the same word repeated in a row,
// random mid-word capitals, or glyphs from an unrelated script. None of the
// existing refusal/loop guards catch it, so it reached the user verbatim
// (incident 2026-12-05: lfm3-omni gibberish answers).

// Scripts a Spanish/English answer never legitimately mixes in.
const NON_LATIN_SCRIPT_RE = /[\u0590-\u05FF\u0600-\u06FF\u0400-\u04FF\u0370-\u03FF\u3040-\u30FF\u4E00-\u9FFF\uAC00-\uD7AF]/g;
// "sNGi" / "gGER": a lowercase run, then 2+ uppercase, then lowercase again,
// inside one token. Legit acronyms are either short (PNG, URL) or all-caps.
const CASE_CHAOS_RE = /[a-z][A-Z]{2,}[a-z]/;
// Two consecutive ALL-CAPS tokens of shouting length, mid-sentence.
const SHOUT_RUN_RE = /(^|[^A-Za-z0-9])[A-Z]{7,}[^A-Za-z0-9]+[A-Z]{7,}($|[^A-Za-z0-9])/;

/**
 * Detects degenerate model output: incoherent text that is not an exact
 * repetition (which `nonContiguousLoop` already covers) and not a refusal
 * (which `looksLikeNoAnswer` covers). Score-based: two or more independent
 * signals. Fenced code blocks are stripped first, so artifact answers are not
 * penalized for their punctuation.
 *
 * @param {string} text Model answer.
 * @returns {boolean}
 */
export const looksDegenerate = (text) => {
	const value = String(text || "").replace(/```[\s\S]*?```/g, " ").replace(/https?:\/\/\S+/g, " ");
	if (value.length < 60) return false;
	let signals = 0;
	// 1. The same word twice (or more) in a row: "the the", "in in-", "a a a".
	if (/\b([a-z]{3,})(\s+[-–:(]?\s*\1\b){1,}/i.test(value)) signals += 1;
	// 2. Fragment runs: ",," "::" "''s" — never legitimate prose.
	if (/(?:,{2,}|;{2,}|::{2,})/.test(value) || /'s's/.test(value)) signals += 1;
	// 3. Case chaos inside one token, or two shouting-length ALL-CAPS tokens.
	if (CASE_CHAOS_RE.test(value) || SHOUT_RUN_RE.test(value)) signals += 1;
	// 4. Glyphs from an unrelated script in an otherwise Latin answer.
	const foreign = value.match(NON_LATIN_SCRIPT_RE);
	if (foreign && foreign.length >= 2) signals += 1;
	return signals >= 2;
};

// Feedback markers: the whole message is a negative evaluation of the previous
// answer, not a new question. Searching the literal text produced queries like
// "No es una buena respuesta" (incident 2026-12-05). Mechanism vocabulary, like
// WEB_STOPWORDS; hosts can extend via policyConfig.feedbackPhrases.
const ANSWER_FEEDBACK_RE = /\b(?:no es (?:una )?buena respuesta|no es buena (?:la )?respuesta|mala respuesta|respuesta mala|pesima respuesta|respuesta pesima|malisima respuesta|no me sirve|no me sirvio|no responde lo que (?:pedi|pregunte)|no contesta lo que (?:pedi|pregunte)|respuesta equivocada|bad answer|not a good answer|poor answer|wrong answer)\b/i;

/**
 * True when the message is pure negative feedback about the previous answer —
 * no lookup-worthy content besides the marker. "No es una buena respuesta,
 * busca de nuevo" is NOT pure feedback: "busca" survives and the correction
 * path should handle it.
 *
 * @param {string} text User message.
 * @param {{policyConfig?: object}} [options]
 * @returns {boolean}
 */
export const looksLikeAnswerFeedback = (text, options = {}) => {
	const value = String(text || "").trim();
	if (!value || value.length > 140) return false;
	const normalized = normalizeForMatch(value);
	const custom = policyConfigFrom(options).feedbackPhrases;
	const markers = [];
	if (ANSWER_FEEDBACK_RE.test(normalized)) markers.push(ANSWER_FEEDBACK_RE);
	if (Array.isArray(custom) && custom.length) {
		try {
			const customRe = new RegExp(`\\b(?:${custom.map((p) => String(p).trim()).join("|")})\\b`, "i");
			if (customRe.test(normalized)) markers.push(customRe);
		} catch {}
	}
	if (!markers.length) return false;
	let rest = normalized;
	for (const marker of markers) rest = rest.replace(marker, " ");
	rest = rest.replace(/[^a-z0-9\s]/g, " ").replace(/\s+/g, " ").trim();
	return rest.split(" ").filter((token) => token.length >= 4).length === 0;
};

// Explicit language instruction in the request: "responde en español".
const LANGUAGE_REQUEST_RE = /\b(?:responde|contesta|habla|escribe|dime)\s+(?:siempre\s+|solo\s+|exclusivamente\s+)?en\s+(espanol|castellano|spanish|ingles|english)\b/i;
const LANGUAGE_REQUEST_CODES = { espanol: "es", castellano: "es", spanish: "es", ingles: "en", english: "en" };

/**
 * Returns the requested language code when the ANSWER violates an explicit
 * language instruction in the REQUEST, or `null` when compliant. Only fires
 * on explicit instructions ("responde en español") — the host's default
 * language is the host's business. Answers shorter than `minChars` are not
 * reliably classifiable and are always compliant.
 *
 * @param {object} [options]
 * @param {string} [options.request] User message.
 * @param {string} [options.answer] Model answer.
 * @param {number} [options.minChars] Minimum answer length to judge (80).
 * @returns {string|null} Wanted language code, or null.
 */
export const answerLanguageMismatch = ({ request, answer, minChars = 80 } = {}) => {
	const match = LANGUAGE_REQUEST_RE.exec(normalizeForMatch(request));
	if (!match) return null;
	const wanted = LANGUAGE_REQUEST_CODES[match[1]] || null;
	if (!wanted) return null;
	const value = String(answer || "");
	if (value.length < minChars) return null;
	const detected = detectTextLanguage(value, null);
	return detected && detected !== wanted ? wanted : null;
};

// A bare flag must stand alone or be followed by a separator. Otherwise a
// normal Spanish sentence like "no entiendo la pregunta" would be parsed as
// `false` plus a query.
const WEB_DECISION_BOOL_RE = /^(?:true|false|yes|no|si|sí|1|0)\b(?=$|\s*[:;,\-|]\s*|\s*\n\s*)/i;

const webDecisionFlag = (value) => {
	if (value === true || value === 1) return true;
	if (value === false || value === 0) return false;
	if (typeof value !== "string") return null;
	const normalized = normalizeForMatch(value).trim();
	if (/^(?:true|yes|si|1)$/.test(normalized)) return true;
	if (/^(?:false|no|0)$/.test(normalized)) return false;
	return null;
};

/**
 * Parses the router output that decides whether a turn needs a web lookup.
 *
 * The expected shape is one JSON object (`{"search":true,"query":"..."}`), but
 * a bare boolean followed by the query is accepted too. A null result means
 * "unparseable", so the caller can fall back to the deterministic policy.
 *
 * @param {string} text Model output.
 * @param {{maxQueryChars?: number}} [options]
 * @returns {{search: boolean, query: string}|null}
 */
export const parseWebDecision = (text, options = {}) => {
	let value = String(text || "").trim();
	if (!value) return null;
	value = value
		.replace(/^```(?:json)?\s*/i, "")
		.replace(/```$/, "")
		.trim();

	const objectMatch = value.match(/\{[\s\S]*?\}/);
	if (objectMatch) {
		try {
			const parsed = JSON.parse(objectMatch[0]);
			const search = webDecisionFlag(parsed.search ?? parsed.need ?? parsed.web);
			if (search != null) {
				const query = short(String(parsed.query ?? parsed.q ?? "").trim(), options.maxQueryChars ?? 300);
				return { search, query };
			}
		} catch {}
	}

	const bare = value.match(WEB_DECISION_BOOL_RE);
	if (!bare) return null;
	const search = webDecisionFlag(bare[0]);
	if (search == null) return null;
	const rest = value.slice(bare[0].length)
		.replace(/^[\s:;,\-|]+/, "")
		.replace(/^["'`]|["'`]$/g, "")
		.trim();
	return { search, query: short(rest, options.maxQueryChars ?? 300) };
};

// Cheap pre-classifier: it only answers when the message is structurally
// unambiguous. Returning null means "ask the model", which keeps the router as
// the judge for everything that is not an explicit instruction or an obvious
// fresh-data question. A false NO would produce an answer without sources, so
// the NO branch is deliberately limited to greetings and bare arithmetic.
const PREFILTER_SEARCH_VERB_RE = /\b(?:busca(?:me)?|buscar|busque|investiga(?:r)?|investigue|averigua(?:r)?|consulta(?:r)?|googlea|search|look\s+up|find\s+out|cherche|rechercher|suche|pesquise|procure)\b/i;
const PREFILTER_FRESH_RE = /\b(?:noticias?|news|nouvelles|nachrichten|clima|weather|meteo|meteorologia|pronosticos?|forecast|precios?|price|prices|cotizacion(?:es)?|exchange rate|tipo de cambio|resultados?|results?|score|marcador|standings|posiciones|elecciones?|elections?|taquilla|box office|estreno|release|lanzamiento|temperatura|temperature|bitcoin|cripto(?:moneda)?|crypto|dolar|dollar)\b/i;
const PREFILTER_ROLE_RE = /\b(?:quien(?:es)?|who(?:\s+is|\s+are)?|cual\s+es|what\s+is)\b[^.]{0,90}\b(?:presidente|president|alcalde|mayor|primer ministro|prime minister|gobernador|governor|campeon|champion|ganador|winner)\b/i;
// "Quien es edwinspire" should search instead of replying "no tengo esa
// información". Short pronouns ("mi madre") stay out: those are not lookups.
const PREFILTER_IDENTITY_RE = /^[¿¡\s]*(?:(?:quien|quienes)\s+(?:es|son|fue|eran)|who(?:\s+is|\s+are|\s+was))\s+\p{L}[\p{L}\p{N}._-]{2,}/iu;
const PREFILTER_OPINION_RE = /\b(?:opinas?|opinar|opinion|crees|consideras|piensas|think|opinion|would you say)\b/i;
// An explicit correction is a declaration that the previous fact was wrong,
// not a topic hint: "no es correcto, busca otras fuentes" must force a lookup
// even when the router would have believed the contaminated context again.
const PREFILTER_CORRECTION_RE = /\b(?:no es correct[oa]s?|no es asi|no es cierto|no es verdad|no esta bien|esta mal|incorrect[oa]s?|busca otras fuentes|otras fuentes|borra lo que dije|busca de nuevo|busca otra vez|vuelve(?:me)?\s+(?:a\s+)?(?:q(?:ue)?\s+)?intentar(?:lo)?|intenta\s+(?:otra vez|nuevamente|de nuevo)|reintenta(?:r)?|prueba(?:r)?\s+(?:otra vez|nuevamente|de nuevo)|revisa de nuevo|verifica de nuevo|corrige(?:me)?|not correct|that.s wrong|that is wrong|is wrong|wrong answer|wrong information|incorrect|try again|check again|other sources|another source|correct this)\b/i;
const PREFILTER_CORRECTION_STRIP_RE = new RegExp(PREFILTER_CORRECTION_RE.source, "gi");
// "This code is wrong, fix it" is a code-review instruction, not a request to
// verify a fact on the web. The distinction is contextual (code markers), so
// it works in any language without a list of "wrong" phrasings.
const codeCorrectionPattern = (config) => termsPattern(config.codeCorrectionMarkers, "i");

// A correction names a fact, not a request to search for the word "correction".
// Strip the scaffolding before building the query; keep the original text as a
// last resort when the user did not actually name any fact to verify.
const stripLeadingDecorations = (value) => String(value || "").replace(/^[^\p{L}\p{N}]+/u, "").trim();

const correctionQuery = (text, maxQueryChars) => {
	const raw = String(text || "");
	// "Vuelve a intentar" names no topic of its own: when the correction is a
	// reply, the fact to verify lives in the quoted message.
	const quoted = raw.match(/MENSAJE CITADO[^\n]*:\s*\n?\s*"([^"]{3,})"/i);
	const base = stripLeadingDecorations(quoted ? quoted[1] : raw);
	const stripped = base
		.replace(PREFILTER_CORRECTION_STRIP_RE, " ")
		.replace(/\b(?:la\s+|el\s+|las\s+|los\s+|the\s+)?informaci[oó]n\b/gi, " ")
		.replace(/\btranscripcion\b[^:\n]{0,60}:\s*/gi, " ")
		.replace(/MENSAJE CITADO[^\n]*:\s*"?/gi, " ")
		.replace(/IMAGEN CITADA[^\n]*:\s*/gi, " ")
		.replace(/\[Referencia interna de esta imagen:[^\]]*\]/gi, " ")
		.replace(/\b(?:busca(?:me)?|buscar|busque|intenta|nuevamente|revisa|verifica|check|find|look up)\b/gi, " ")
		.replace(/\b(?:toda|todo|todas|todos)\s+(?:la\s+|el\s+|las\s+|los\s+)?/gi, " ")
		.replace(/\bacerca\s+de\b/gi, " ")
		.replace(/^\s*(?:la|el|las|los|the)\s+/i, " ")
		.replace(/[¿¡,;:.!]+/g, " ")
		.replace(/\s+/g, " ")
		.trim();
	const query = short(stripped, maxQueryChars);
	if (query.length >= 3) return query;
	// A bare "intenta otra vez" without a quote names no fact: inventing a
	// query out of the retry verb is worse than letting the router decide.
	if (/^(?:vuelve|intenta|reintenta|prueba)\b/i.test(base)) return "";
	return short(cleanWebQuery(base), maxQueryChars) || short(stripLeadingDecorations(raw), maxQueryChars);
};
// Coincidencia completa anclada: un saludo dentro de una pregunta compuesta no
// debe convertirse en un NO automático. Las variantes largas van primero para
// que la alternancia no se quede con un prefijo más corto.
const PREFILTER_NO_RE = /^[¿¡\s]*(?:gracias por (?:tu|su|la) ayuda|gracias por ayudarme|muchisimas gracias|muchas gracias|thank you very much|thanks a lot|thank you|thanks|buenos dias|buenas tardes|buenas noches|buenas noches a todos|good morning|good afternoon|good evening|good night|hola|hi|hello|hey|ok|vale|genial|adios|nos vemos|hasta luego|hasta pronto|see you|bye|como estas|como va|que tal|que pasa|whats up|hows it going|how are you doing|how are you|bien gracias|muy bien|nice to meet you)\b[\s,!?.-]*(?:(?:how are you doing|how are you|how are you today|que tal|como estas|como va|whats up|a lot|muchas gracias|por (?:tu|su|la) ayuda)\b[\s,!?.-]*)?$/i;
const PREFILTER_MATH_RE = /^[¿¡\s]*(?:(?:cuanto es|calcula|what is|compute)\s+)?\(?\s*-?\d+(?:\s*[+\-*/x×]\s*-?\d+)+\s*\)?\s*[?!=]*$/i;

/**
 * Deterministic pre-classifier for the web decision. It never calls a model.
 *
 * @param {object} [options]
 * @param {string} [options.text] Current user message.
 * @param {string} [options.quotedText] Message the user is replying to.
 * @param {number} [options.maxQueryChars] Query cap.
 * @returns {{search: boolean, query: string, source: string}|null} `null` means
 *   the caller must ask the model; the other values skip that model call.
 */
export const prefilterWebDecision = ({ text = "", quotedText = "", maxQueryChars = 300, policyConfig } = {}) => {
	const config = policyConfigFrom({ policyConfig });
	const own = String(text || "").trim();
	const normalized = normalizeForMatch(own);
	if (!normalized) return null;

	const no = { search: false, query: "", source: "policy-no" };
	if (PREFILTER_NO_RE.test(normalized) || PREFILTER_MATH_RE.test(normalized)) return no;
	// v0.8.3: pure feedback about the previous answer is not a lookup. Searching
	// the literal text sent "No es una buena respuesta" to a search engine.
	if (looksLikeAnswerFeedback(own, { policyConfig: config })) {
		return { search: false, query: "", source: "policy-feedback" };
	}

	const quoted = String(quotedText || "").trim();
	// The user's own correction (or one in the message they reply to) skips the
	// router: it is an explicit instruction to verify, not a debatable topic.
	const quotedNormalized = quoted ? normalizeForMatch(quoted) : "";
	const correction = PREFILTER_CORRECTION_RE.test(normalized)
		|| (!!quotedNormalized && PREFILTER_CORRECTION_RE.test(quotedNormalized));
	if (correction) {
		const codeReview = codeCorrectionPattern(config).test(normalized)
			|| (!!quotedNormalized && codeCorrectionPattern(config).test(quotedNormalized));
		const explicitLookup = PREFILTER_SEARCH_VERB_RE.test(normalized)
			|| URL_RE.test(own)
			|| PREFILTER_FRESH_RE.test(normalized)
			|| (!!quotedNormalized && PREFILTER_SEARCH_VERB_RE.test(quotedNormalized));
		// A code correction is a task for the model/repair loop. Sending it to
		// a search engine produced queries like "This code fix it".
		if (codeReview && !explicitLookup) return null;
		// Keep both sides: the correction may be in our own message and the
		// subject in the quote, or the other way round.
		const base = quoted
			? (PREFILTER_CORRECTION_RE.test(normalized) ? `${own}\nMENSAJE CITADO:\n"${quoted}"` : `${quoted}\n${own}`)
			: own;
		const query = correctionQuery(base, maxQueryChars);
		if (query) return { search: true, query, source: "policy-yes" };
	}

	// An opinion question must not be classified only by the nouns it mentions:
	// "¿qué opinas de las noticias de hoy?" is a request for a view, not a lookup.
	const opinion = PREFILTER_OPINION_RE.test(normalized);
	const explicit = PREFILTER_SEARCH_VERB_RE.test(normalized)
		|| isGenericWebInstruction(own)
		|| (!!quoted && PREFILTER_SEARCH_VERB_RE.test(normalizeForMatch(quoted)));
	// "quién es <nombre>" is a lookup even without "busca" or a role word. The
	// old router guessed wrong and produced "No tengo esa información".
	const identity = !opinion && PREFILTER_IDENTITY_RE.test(normalized);
	const fresh = !opinion && (PREFILTER_FRESH_RE.test(normalized) || PREFILTER_ROLE_RE.test(normalized));
	const url = URL_RE.test(own);
	if (!explicit && !fresh && !identity && !url) return null;

	const query = short(
		cleanWebQuery(
			url ? own : (explicit ? (isGenericWebInstruction(own) && quoted ? quoted : own) : own),
			{ policyConfig: config },
		),
		maxQueryChars,
	);
	if (!query) return null;
	return { search: true, query, source: "policy-yes" };
};

/* ------------------------------------------------------------------ */
/* Grounding extras (moved from the Telegram bot harness v258).         */
/* Complement `checkSources`/`checkGrounding`: placeholder citations    */
/* without a URL, markdown labels naming a real result, and candidate   */
/* lists whose proper names must be grounded in THIS turn's sources     */
/* (or come from the user's own question).                              */
/* ------------------------------------------------------------------ */
/**
 * Strong normalizer for substring comparisons (bot harness): lowercases,
 * strips accents AND punctuation, collapses whitespace. `normalizeForMatch`
 * keeps punctuation because sentence delimiters matter in prose; this one
 * exists so invented-name checks compare content only.
 */
export const normalizeForCompare = (text) => String(text || "")
	.toLowerCase()
	.normalize("NFD")
	.replace(/[\u0300-\u036f]/g, "")
	.replace(/[^a-z0-9\s]/g, " ")
	.replace(/\s+/g, " ")
	.trim();

export const PLACEHOLDER_CITATION_RE =
  // v258: `segu[nú]n` nunca matcheaba "según" (la clase caía sobre la vocal
  // equivocada); la rama entera estaba muerta desde v257.
  /(?:\b(?:(?:segun|seg[uú]n)|de\s+acuerdo\s+con|con\s+base\s+en|por|en)\s+(?:el|la|los|las|una|un)?\s*(?:enlace|link|fuente|source|sitio|pagina|p[aá]gina|web)\b)|(?:\((?:ver\s+)?(?:el\s+|la\s+)?(?:enlace|link|fuente|source)\))|(?:\[(?:enlace|link|fuente|source)\])/i;

export const CITATION_LIKE_RE =
  /(?:https?:\/\/|www\.)|(?:\[[^\]]+\]\([^)]+\))|\b(?:segu[nú]n|de\s+acuerdo\s+con|con\s+base\s+en)\b|\b(?:enlace|link|fuente|source)\b/i;

export const CANDIDATE_CONTEXT_RE = /\b(?:candidat[oa]s?|aspirantes?|postulantes?|alcaldes?|alcald[ií]a)\b/i;

export const NAME_STOPWORDS = new Set([
  'los', 'las', 'la', 'el', 'candidatos', 'candidatas', 'aspirantes', 'postulantes',
  'alcalde', 'alcaldesa', 'alcaldes', 'alcaldia', 'elecciones', 'son', 'seran',
  'segun', 'actual', 'para', 'por', 'del', 'los candidatos', 'fuente', 'fuentes',
  'esto', 'esto es lo que dicen las fuentes', 'web', 'search', 'results', 'link', 'url'
]);

export function webSourceEntries(results) {
  const out = [];
  for (const r of (Array.isArray(results) ? results : [])) {
    if (!r) continue;
    const url = String(r.url || r.link || '').trim();
    const title = String(r.title || '').trim();
    if (url || title) out.push({ url: url, title: title });
  }
  return out;
}

export function sameHostOrUrl(candidate, sourceUrl) {
  const a = String(candidate || '').trim().toLowerCase().replace(/^https?:\/\//, '').replace(/^www\./, '');
  const b = String(sourceUrl || '').trim().toLowerCase().replace(/^https?:\/\//, '').replace(/^www\./, '');
  if (!a || !b) return false;
  return a === b || b.startsWith(a + '/') || a.startsWith(b + '/');
}

export function editDistance(a, b) {
  if (a === b) return 0;
  let prev = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i++) {
    const row = [i];
    for (let j = 1; j <= b.length; j++) {
      row[j] = Math.min(
        prev[j] + 1,
        row[j - 1] + 1,
        prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1)
      );
    }
    prev = row;
  }
  return prev[b.length];
}

export function isSourceLikeName(name, sources) {
  const compact = normalizeForCompare(name).replace(/ /g, '');
  if (compact.length < 5) return false;
  for (const r of (Array.isArray(sources) ? sources : [])) {
    const host = normalizeForCompare(
      String((r && (r.url || r.link || r.href)) || '')
        .replace(/^https?:\/\//, '').replace(/^www\./, '').split(/[.\/]/)[0] || ''
    ).replace(/ /g, '');
    // Only the domain identifies a source. A city or candidate may appear in a
    // headline, so matching the whole title would reject real people too.
    if (host.length >= 5 && (host === compact || editDistance(host, compact) <= 2)) return true;
  }
  return false;
}

// v0.8.2: dictionary RESTORED — v0.7.0 referenced WEB_STOPWORDS without ever
// defining it, so questionEntityTokens() threw ReferenceError at call time.
// Linguistic mechanism vocabulary (like NAME_STOPWORDS): lives in the kit.
const WEB_STOPWORDS = new Set([
  'candidato', 'candidatos', 'candidata', 'candidatas', 'aspirantes', 'postulantes',
  'alcalde', 'alcaldesa', 'alcaldes', 'alcaldia', 'elecciones', 'eleccion', 'comicios',
  'lista', 'listado', 'nombres', 'nombre', 'quienes', 'cuales', 'buscar', 'busca',
  'informacion', 'datos', 'actual', 'partido', 'partidos', 'resultados', 'resultado',
  'internet', 'mundo', 'todos', 'todas', 'para', 'como', 'sobre', 'según', 'segun',
  'quiero', 'necesito', 'dame', 'buscame', 'verdad', 'nuevos',
  'extraigas', 'extraer', 'extrae', 'enlace', 'enlaces', 'link', 'links', 'url', 'urls',
  'mensaje', 'anterior', 'respuesta', 'correcta', 'incorrecta', 'puedo', 'podria', 'podrias',
  'hacer', 'crear', 'tener', 'tiene', 'tengo', 'desde', 'donde', 'cuando', 'porque',
  'quien', 'cual', 'esta', 'este', 'esto', 'esas', 'esos', 'aqui', 'alla', 'tambien',
  'solo', 'quieres', 'decir', 'paso', 'pasos', 'forma', 'manera', 'ayuda', 'favor'
]);

export function questionEntityTokens(text) {
  const raw = String(text || '')
    .replace(/^[¿¡\s]*(?:(?:por\s+favor|me\s+podr[ií]as)\s+)?(?:busca|buscar|investiga|investigar|averigua|averiguar|dime|consulta)\s+/i, '');
  const tokens = raw.toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '')
    .match(/[a-z0-9]{4,}/g) || [];
  return [...new Set(tokens.filter((t) => !WEB_STOPWORDS.has(t) && !/^\d+$/.test(t)))].slice(0, 6);
}

export function hasBarePlaceholderCitation(text) {
  const value = String(text || '');
  if (/https?:\/\//i.test(value)) return false;
  // v258: `seg[uú]` cortaba antes de la "n", "según" escapaba.
  return /\b(?:(?:segun|seg[uú]n)|de acuerdo (?:a|con))\s+(?:(?:el|la|los|las|este|esta)\s+)?(?:enlace|link|fuente|resultado|art[ií]culo|p[aá]gina)\b/i.test(value)
    || /\b(?:segun|seg[uú]n)\s+(?:este|esta|eso)\b/i.test(value);
}

export function validateCandidateEntities(text, sources, ownText) {
  if (!CANDIDATE_CONTEXT_RE.test(String(text || ''))) return { ok: true };
  const list = Array.isArray(sources) ? sources : [];
  if (!list.length) return { ok: true };
  const verified = normalizeForCompare(list.map((r) => [
    r && (r.title || r.name), r && (r.snippet || r.description || r.text), r && (r.url || r.link || r.href)
  ].filter(Boolean).join(' ')).join(' '));
  const own = normalizeForCompare(ownText);
  for (const line of String(text || '').split('\n')) {
    if (!CANDIDATE_CONTEXT_RE.test(line)) continue;
    if (!/[:,]\s*\S/.test(line) && !/\b(?:son|ser[aá]n|incluye|entre)\b/i.test(line)) continue;
    const names = line.match(/\b[A-ZÁÉÍÓÚÑ][\p{L}]+(?:\s+[A-ZÁÉÍÓÚÑ][\p{L}]+){0,3}/gu) || [];
    for (const raw of names) {
      const name = raw.trim();
      if (NAME_STOPWORDS.has(name.toLowerCase()) || /^[A-ZÁÉÍÓÚÑ]{2,5}$/.test(name)) continue;
      if (isSourceLikeName(name, list)) {
        return { ok: false, reason: 'fuente presentada como candidato: ' + name };
      }
      const norm = normalizeForCompare(name);
      if (norm.length >= 4 && !verified.includes(norm) && !own.includes(norm)) {
        return { ok: false, reason: 'candidato no verificado: ' + name };
      }
    }
  }
  return { ok: true };
}

/**
 * Full citation gate (moved from the Telegram bot harness v259).
 *
 * Complements `checkSources()` with two things the URL-only check cannot see:
 *   1. Placeholder citations with no URL at all ("según el enlace", "[fuente]",
 *      "(ver la fuente)") — the exact shape small models use to sound grounded.
 *   2. Markdown link LABELS: `[titulo inventado](url-valida)` is rejected when
 *      the label names nothing in this turn's results (title or host).
 * Returns `{ ok, reason }`; an empty source list plus any citation is always a
 * fabrication. Pure and provider-agnostic.
 *
 * @param {string} text Model answer.
 * @param {Array<object>} sources Web results injected in THIS turn.
 * @returns {{ok: boolean, reason?: string}}
 */
export function validateAnswerSources(text, sources) {
	const answer = String(text || "").trim();
	if (!answer) return { ok: true };
	if (PLACEHOLDER_CITATION_RE.test(answer)) {
		return { ok: false, reason: "cita placeholder sin URL verificada" };
	}
	if (!CITATION_LIKE_RE.test(answer)) return { ok: true };
	const entries = webSourceEntries(sources);
	if (!entries.length) return { ok: false, reason: "cita sin resultados de busqueda en este turno" };

	const urls = answer.match(/(?:https?:\/\/|www\.)[^\s\])>]+/gi) || [];
	for (const raw of urls) {
		const clean = raw.replace(/[.,;:!?]+$/, "");
		if (!entries.some((entry) => sameHostOrUrl(clean, entry.url))) {
			return { ok: false, reason: "URL no presente en los resultados: " + short(clean, 80) };
		}
	}
	const mdLabels = [];
	const mdRe = /\[([^\]]+)\]\(([^)]+)\)/g;
	let match;
	while ((match = mdRe.exec(answer)) !== null) mdLabels.push(String(match[1]));
	for (const label of mdLabels) {
		const norm = normalizeForCompare(label);
		if (!norm) continue;
		const known = entries.some((entry) => {
			const title = normalizeForCompare(entry.title);
			const url = normalizeForCompare(
				String(entry.url || "").replace(/^https?:\/\//, "").replace(/^www\./, "").split("/")[0]
			);
			return (title && (title.includes(norm) || norm.includes(title))) || (url && norm.includes(url));
		});
		if (!known) return { ok: false, reason: "titulo de cita no verificado: " + short(label, 80) };
	}
	return { ok: true };
}
