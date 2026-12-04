// Tests de los módulos migrados desde el harness del bot (v258).
//   node --test tests/migrated-modules.test.js
import { test } from "node:test";
import assert from "node:assert/strict";

import {
	runCalculateTool,
	tryMathAnswer,
	wantsMathSteps,
	isMediaInstructionEcho,
	isMediaMetadataEcho,
	stripHarnessEcho,
	stripParadoxicalRefusal,
	cssBlocksBalanced,
	codeCompletionNeeded,
	looksIncompleteCode,
	detectTextLanguage,
	langBase,
	spanishCardinal,
	numbersForSpeech,
	cleanForSpeech,
	splitForSpeech,
	isOfficialDocUrl,
	onlyOfficialDocCitations,
	techSourcesRelevant,
	techHowToQuery,
	enrichWebResults,
	detectAnswerFormat,
	detectFileRequestFormat,
	creationFormat,
	detectArtifactTurn,
	requestedParagraphs,
	countParagraphs,
	trimIncompleteTail,
	repetitionCut,
	nonContiguousLoop,
	normalizeForCompare,
	hasBarePlaceholderCitation,
	validateCandidateEntities,
	isSourceLikeName,
	validateAnswerSources,
	verifyUnverifiedCitations,
	AgentSession,
} from "../src/index.js";
import { createPolicyConfig } from "../src/utils/policy-config.js";
import { TECH_PRODUCTS } from "./helpers/host-policy.js";

test("math-exact: aritmetica exacta con fracciones", () => {
	assert.equal(runCalculateTool({ expression: "2+2*3" }).result, "8.");
	assert.equal(runCalculateTool({ expression: "10/4" }).result, "5/2 (2.5).");
	assert.equal(runCalculateTool({ expression: "2x+3=11" }).result, "4.");
	assert.equal(runCalculateTool({ expression: "sqrt(16)+2^3" }).result, "12.");
	assert.equal(runCalculateTool({ expression: "1/0" }).ok, false);
	assert.equal(tryMathAnswer("hola"), "");
});

test("math-exact: deteccion de pasos explicativos", () => {
	assert.equal(wantsMathSteps("explicame paso a paso 12*7"), true);
	assert.equal(wantsMathSteps("hola"), false);
});

test("echo-guard: detecta eco de andamiaje de medios", () => {
	assert.equal(isMediaInstructionEcho("FOTOGRAMAS DEL VIDEO: te adjunto 7 imagenes", {}), true);
	assert.equal(isMediaInstructionEcho("Un perro corre por el parque", { ownText: "describe el video" }), false);
	assert.equal(isMediaMetadataEcho("7 fotogramas extraidos: un PNG y un JPG"), true);
	assert.equal(stripHarnessEcho("Describe la imagen: la imagen adjunta es la del mensaje al que respondes. Un perro Corre"), "Un perro Corre");
});

test("echo-guard: rechazo paradójico se recorta", () => {
	const value = "No tengo información. Sin embargo, la capital es Quito.";
	assert.equal(stripParadoxicalRefusal(value, [{ url: "https://a.ec/x" }]), "la capital es Quito.");
});

test("code-completeness: JS/HTML incompleto se detecta", () => {
	assert.equal(codeCompletionNeeded("const a = {"), true);
	assert.equal(codeCompletionNeeded("<html><body><p>hola"), true);
	assert.equal(codeCompletionNeeded("const a = { b: 1 };"), false);
	assert.equal(cssBlocksBalanced("<style>.a{color:red}</style>"), true);
	assert.equal(cssBlocksBalanced("<style>.a{color:red</style>"), false);
	assert.ok(looksIncompleteCode('{"a": 1', "json").includes("JSON"));
});

test("language-detect: marcadores ES/EN", () => {
	assert.equal(langBase("es-MX"), "es");
	assert.equal(detectTextLanguage("the cat is on the roof and that is all", "es"), "en");
	assert.equal(detectTextLanguage("el perro de la casa que compramos", "en"), "es");
});

test("speech-normalizer: cardinales y numeros a palabras", () => {
	assert.equal(spanishCardinal(1234), "mil doscientos treinta y cuatro");
	assert.match(numbersForSpeech("tengo 12 manzanas y 3 peras", "es"), /doce manzanas/);
	assert.ok(cleanForSpeech("ver **negrita** y https://x.ec", "es").includes("enlace"));
	const chunks = splitForSpeech("Primera frase. Segunda frase. Tercera muy larga que sigue y sigue y sigue aqui.", "es", 30);
	assert.ok(Array.isArray(chunks) && chunks.length >= 1);
});

test("web-source-quality: politica de dominios la aporta el host (sin listas de fabrica)", () => {
	// Default vacio: nada es "oficial" sin configuracion.
	assert.equal(isOfficialDocUrl("https://docs.github.com/es/actions"), false);
	// La lista la pasa el host.
	assert.equal(isOfficialDocUrl("https://docs.github.com/es/actions", { hosts: ["docs.github.com"] }), true);
	assert.equal(isOfficialDocUrl("https://rust-docs.example.com/book", { hosts: ["example.com"] }), true, "subdominios heredan");
	assert.equal(isOfficialDocUrl("https://blog.example.com/docs", { hosts: ["github.com"] }), false);
	// Patrones glob sobre la URL completa.
	assert.equal(isOfficialDocUrl("https://docs.rust-lang.org/book", { patterns: ["https://docs.rust-lang.org/*"] }), true);
	assert.equal(isOfficialDocUrl("ftp://docs.rust-lang.org/book", { hosts: ["docs.rust-lang.org"] }), false, "protocolo no http(s)");
	assert.equal(onlyOfficialDocCitations({ invalid: ["https://docs.github.com/x"] }), false, "sin policy no rescata");
	assert.equal(onlyOfficialDocCitations({ invalid: ["https://docs.github.com/x"] }, { hosts: ["docs.github.com"] }), true);
	assert.equal(onlyOfficialDocCitations({ invalid: ["https://docs.github.com/x", "https://spam.example/y"] }, { hosts: ["docs.github.com"] }), false);
	assert.equal(techSourcesRelevant("como uso express en node", [{ title: "Express framework", url: "https://expressjs.com", text: "Express" }]), true);
	// v0.8.1: la lista de productos la aporta el host; sin ella no hay how-to.
	assert.equal(techHowToQuery("como integrar la api de github"), "", "sin products no califica");
	const howTo = techHowToQuery("como integrar la api de github", { products: TECH_PRODUCTS });
	assert.ok(howTo.includes("github"));
	assert.ok(!howTo.includes("site:"), "sin config no hay site: quemado");
	assert.ok(techHowToQuery("como integrar la api de github", { products: TECH_PRODUCTS, docsHosts: [{ pattern: "github", host: "docs.github.com" }] }).includes("site:docs.github.com"));
});

test("web-source-quality: verificacion por fetch (confianza por evidencia)", async () => {
	const goodPage = "<html><body><p>Noboa es presidente del Ecuador desde 2023 y gano las elecciones.</p></body></html>";
	const fakeFetchOk = async () => ({ ok: true, headers: { get: () => "text/html; charset=utf-8" }, text: async () => goodPage });
	const fakeFetch404 = async () => ({ ok: false, status: 404, headers: { get: () => "text/html" }, text: async () => "" });
	const fakeFetchParking = async () => ({ ok: true, headers: { get: () => "text/html" }, text: async () => "<html><body></body></html>" });

	const ok = await verifyUnverifiedCitations({
		sourceCheck: { invalid: ["https://docs.ejemplo.ec/presidencia"] },
		grounding: { unsupported: ["Noboa"] },
		fetchImpl: fakeFetchOk,
	});
	assert.equal(ok.ok, true, "pagina real y pertinente verifica");

	const notFound = await verifyUnverifiedCitations({
		sourceCheck: { invalid: ["https://inventado.example/x"] },
		fetchImpl: fakeFetch404,
	});
	assert.equal(notFound.ok, false);

	const parking = await verifyUnverifiedCitations({
		sourceCheck: { invalid: ["https://parking.example/x"] },
		grounding: { unsupported: ["Noboa"] },
		fetchImpl: fakeFetchParking,
	});
	assert.equal(parking.ok, false, "pagina sin contenido ni afirmaciones no verifica");

	const networkDown = await verifyUnverifiedCitations({
		sourceCheck: { invalid: ["https://x.example/a"] },
		fetchImpl: async () => { throw new Error("ECONNREFUSED"); },
	});
	assert.equal(networkDown.ok, false, "sin red no hay rescate");
});

test("web-source-quality: enrichWebResults nunca lanza y respeta el limite", async () => {
	const rows = [{ url: "https://x.ec/a" }, { url: "https://x.ec/b" }, { url: "https://x.ec/c" }, { url: "https://x.ec/d" }];
	const out = await enrichWebResults(rows, { fetchImpl: async () => { throw new Error("red caida"); } });
	assert.equal(out.length, 4);
	assert.equal(out[0].text, undefined, "con red caida no adjunta texto");
});

test("file-intent: formatos pedidos con palabras", () => {
	assert.equal(detectAnswerFormat("dame la respuesta en pdf"), "pdf");
	assert.equal(detectFileRequestFormat("crea un archivo js con hola mundo"), "js");
	assert.equal(creationFormat("crea una landing de aterrizaje"), "html");
	assert.equal(creationFormat("escribe un script python"), "py");
	assert.equal(detectArtifactTurn([{ role: "user", content: "crea un archivo html con una landing" }]), true);
});

test("answer-budget: parrafos, cortes de bucle y cola incompleta", () => {
	assert.equal(requestedParagraphs("responde en 3 parrafos sobre Quito"), 3);
	assert.equal(requestedParagraphs("al menos 2 parrafos"), 2);
	assert.equal(countParagraphs("a\n\nb\n\nc"), 3);
	assert.equal(trimIncompleteTail("texto completo."), "texto completo.");
	const loop = repetitionCut("esto esta bien y luego la la la la la la la la la");
	assert.equal(loop.runs, 9);
	const inter = nonContiguousLoop("x y luego noche noche y luego noche noche y luego noche noche y luego noche noche");
	assert.equal(inter.runs, 4);
	assert.equal(nonContiguousLoop("corta"), null);
});

test("policies: grounding extras migrados", () => {
	assert.equal(hasBarePlaceholderCitation("Según la fuente, ganó X."), true);
	assert.equal(hasBarePlaceholderCitation("Según el enlace: https://a.ec/x"), false);
	assert.equal(normalizeForCompare("Árbol Ñandú!"), "arbol nandu");
	assert.equal(isSourceLikeName("Ecuavisa", [{ url: "https://www.ecuavisa.com/nota" }]), true);
	const r = validateCandidateEntities(
		"Candidatos: Ecuavisa.",
		[{ title: "Ecuavisa", url: "https://www.ecuavisa.com/nota", text: "Ecuavisa informó." }],
		"candidatos guayaquil"
	);
	assert.equal(r.ok, false);
});

const QUITO = {
	title: "Resultados elecciones en Quito, Pabel Muñoz es el ganador",
	url: "https://www.primicias.ec/politica/elecciones/quito-alcalde/",
	snippet: "Pabel Muñoz consiguió la reelección.",
	text: "Pabel Muñoz consiguió la reelección en las seccionales."
};

test("policies: validateAnswerSources completa migrada", () => {
	// Placeholder sin URL: siempre rechazo.
	assert.equal(validateAnswerSources("Ganó Pabel Muñoz, según la fuente.", [QUITO]).ok, false);
	// Sin ninguna cita: pasa.
	assert.equal(validateAnswerSources("Ganó Pabel Muñoz por amplia diferencia.", [QUITO]).ok, true);
	// URL del turno: pasa.
	assert.equal(
		validateAnswerSources("Ganó Muñoz: https://www.primicias.ec/politica/elecciones/quito-alcalde/", [QUITO]).ok,
		true
	);
	// URL inventada: rechazo.
	assert.equal(validateAnswerSources("Ganó Muñoz: https://inventado.example/x", [QUITO]).ok, false);
	// Markdown con label que no nombra ningún resultado: rechazo.
	assert.equal(
		validateAnswerSources("Ganó Muñoz. [ver datos](https://www.primicias.ec/politica/elecciones/quito-alcalde/)", [QUITO]).ok,
		false,
		"label no verificado"
	);
	// Con cita pero SIN resultados en el turno: rechazo.
	assert.equal(validateAnswerSources("Mira https://real.example/x", []).ok, false);
});

const rescueSession = async (officialDocsRescue, askText, extra = {}) => {
	const events = [];
	const provider = { provider: "fake-session", model: "fake-1", contextLength: 100000 };
	const session = new AgentSession({
		provider,
		system: "Asistente de prueba.",
		config: {},
		onEvent: (event) => events.push(event),
		webSearchFn: async () => ({
			ok: true,
			source: "fixture",
			results: [{ title: "Presidencia", url: "https://www.presidencia.gob.ec/", snippet: "Noboa es presidente." }],
		}),
		askAgentFn: async () => ({ text: askText }),
		webDecisionPrefilter: true,
		groundingPolicy: { mode: "block", officialDocsRescue, fallback: () => "No verificado con las fuentes disponibles." },
		...extra,
	});
	const result = await session.ask("¿quién es el presidente del Ecuador?");
	return { session, events, result };
};

const fakeDocsFetch = async () => ({
	ok: true,
	headers: { get: () => "text/html; charset=utf-8" },
	text: async () => "<html><body><p>Documentacion oficial: Noboa es presidente del Ecuador.</p></body></html>",
});

test("AgentSession: officialDocsRescue verifica por fetch la cita rechazada", async () => {
	const { session, events, result } = await rescueSession(
		{ verify: true, verifyFetchImpl: fakeDocsFetch },
		"Guía oficial: [docs](https://docs.github.com/es/actions)."
	);
	assert.equal(result.grounding.officialDocsRescued, true, "el rescate por fetch no se aplicó");
	assert.equal(result.grounding.blocked, false);
	assert.ok(result.text.includes("docs.github.com"), "la cita verificada sobrevive");
	assert.equal(session.history[1].content, result.text);
	assert.equal(events.find((event) => event.type === "grounding").officialDocsRescued, true);
});

test("AgentSession: officialDocsRescue con hosts del host-app (sin fetch)", async () => {
	const { result } = await rescueSession(
		{ verify: false, hosts: ["docs.github.com"] },
		"Guía oficial: [docs](https://docs.github.com/es/actions)."
	);
	assert.equal(result.grounding.officialDocsRescued, true);
	assert.equal(result.grounding.blocked, false);
});

test("AgentSession: sin officialDocsRescue el mismo turno se bloquea (comportamiento previo intacto)", async () => {
	const { result } = await rescueSession(
		undefined,
		"Guía oficial: [docs](https://docs.github.com/es/actions)."
	);
	assert.equal(result.grounding.blocked, true);
	assert.equal(result.grounding.officialDocsRescued, false);
	assert.equal(result.text, "No verificado con las fuentes disponibles.");
});

test("AgentSession: officialDocsRescue con politica vacia nunca rescata (default seguro)", async () => {
	const { result } = await rescueSession(
		{ verify: false },
		"Guía oficial: [docs](https://docs.github.com/es/actions)."
	);
	assert.equal(result.grounding.officialDocsRescued, false);
	assert.equal(result.grounding.blocked, true);
});

test("AgentSession: onVerifiedHosts emite los dominios que pasaron la verificación fetch", async () => {
	// v0.8.1: bucle de confianza por evidencia — el host decide persistir.
	const learned = [];
	const { result } = await rescueSession(
		{ verify: true, verifyFetchImpl: fakeDocsFetch },
		"Guía oficial: [docs](https://docs.github.com/es/actions).",
		{ onVerifiedHosts: (hosts) => learned.push(...hosts) }
	);
	assert.equal(result.grounding.officialDocsRescued, true);
	assert.deepEqual(learned, ["docs.github.com"]);
});

test("policy-config: los defaults de conocimiento van vacíos y el host inyecta", () => {
	// v0.8.1: sin listas de dominios de fábrica (modelo OpenCode/Claude Code).
	const defaults = createPolicyConfig();
	assert.deepEqual(defaults.namedSites, []);
	assert.deepEqual(defaults.webIntentTerms, []);
	assert.deepEqual(defaults.fileDescriptors, []);
	assert.deepEqual(defaults.genericCapitalized, []);
	// El vocabulario de mecanismo sí viaja con el kit (diccionarios/técnicos).
	assert.ok(defaults.codeCorrectionMarkers.includes("bug"));
	assert.ok(defaults.taskMarkers.html.includes("html"));
	// El host sustituye sin tocar el resto.
	const host = createPolicyConfig({ namedSites: ["misitio"] });
	assert.deepEqual(host.namedSites, ["misitio"]);
	assert.ok(host.taskMarkers.html.includes("html"), "las familias default sobreviven al merge");
	assert.ok(host.taskMarkers.custom === undefined);
	const hostFamily = createPolicyConfig({ taskMarkers: { custom: ["mimarker"] } });
	assert.deepEqual(hostFamily.taskMarkers.custom, ["mimarker"]);
});

test("web-source-quality: enrichWebResults respeta skipHosts del host", async () => {
	const longText = "<html><body><p>" + "guia completa de integracion con ejemplos detallados y explicaciones paso a paso para desarrolladores que necesitan resultados. ".repeat(3) + "</p></body></html>";
	const fetchSpy = async () => ({ ok: true, headers: { get: () => "text/html" }, text: async () => longText });
	const rows = [
		{ title: "video", url: "https://www.youtube.com/watch?v=x" },
		{ title: "docs", url: "https://example.com/guia" },
	];
	const skipped = await enrichWebResults(rows, { fetchImpl: fetchSpy, skipHosts: ["youtube.com", "youtu.be"] });
	assert.equal(skipped[0].text, undefined, "youtube se salta por config del host");
	assert.ok(skipped[1].text && skipped[1].text.length > 120, "example.com se enriquece");
	// Sin config no se salta nada (default vacío).
	const none = await enrichWebResults(rows, { fetchImpl: fetchSpy });
	assert.ok(none[0].text && none[0].text.length > 120, "sin skipHosts nada se excluye");
});
