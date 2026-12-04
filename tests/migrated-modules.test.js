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
	AgentSession,
} from "../src/index.js";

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

test("web-source-quality: docs oficiales y relevancia técnica", () => {
	assert.equal(isOfficialDocUrl("https://docs.github.com/es/actions"), true);
	assert.equal(isOfficialDocUrl("https://blog.example.com/docs"), false);
	assert.equal(onlyOfficialDocCitations({ invalid: ["https://docs.github.com/x"] }), true);
	assert.equal(techSourcesRelevant("como uso express en node", [{ title: "Express framework", url: "https://expressjs.com", text: "Express" }]), true);
	assert.ok(techHowToQuery("como integrar la api de github").includes("github"));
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

test("AgentSession: officialDocsRescue acepta citas de documentación oficial", async () => {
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
		askAgentFn: async () => ({
			text: "Guía oficial: [docs](https://docs.github.com/es/actions).",
		}),
		webDecisionPrefilter: true,
		groundingPolicy: {
			mode: "block",
			officialDocsRescue: true,
			fallback: () => "No verificado con las fuentes disponibles.",
		},
	});
	const result = await session.ask("¿quién es el presidente del Ecuador?");
	assert.equal(result.grounding.officialDocsRescued, true, "el rescate no se aplicó");
	assert.equal(result.grounding.blocked, false);
	assert.ok(result.text.includes("docs.github.com"), "la cita oficial sobrevive");
	assert.equal(session.history[1].content, result.text);
	assert.equal(events.find((event) => event.type === "grounding").officialDocsRescued, true);
});

test("AgentSession: sin officialDocsRescue el mismo turno se bloquea (comportamiento previo intacto)", async () => {
	const provider = { provider: "fake-session", model: "fake-1", contextLength: 100000 };
	const session = new AgentSession({
		provider,
		system: "Asistente de prueba.",
		config: {},
		onEvent: () => {},
		webSearchFn: async () => ({
			ok: true,
			source: "fixture",
			results: [{ title: "Presidencia", url: "https://www.presidencia.gob.ec/", snippet: "Noboa es presidente." }],
		}),
		askAgentFn: async () => ({
			text: "Guía oficial: [docs](https://docs.github.com/es/actions).",
		}),
		webDecisionPrefilter: true,
		groundingPolicy: {
			mode: "block",
			fallback: () => "No verificado con las fuentes disponibles.",
		},
	});
	const result = await session.ask("¿quién es el presidente del Ecuador?");
	assert.equal(result.grounding.blocked, true);
	assert.equal(result.grounding.officialDocsRescued, false);
	assert.equal(result.text, "No verificado con las fuentes disponibles.");
});
