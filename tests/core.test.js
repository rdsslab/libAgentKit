import { test } from "node:test";
import assert from "node:assert";
import {
	loadEffectiveConfig,
	defaultConfig,
	saveGlobalConfig,
	loadGlobalConfig,
	findProjectConfigPath,
	resolveSecretReference,
	resolveConfigSecrets,
} from "../src/config.js";
import {
	defaultCapabilitiesFor,
	capabilityEnabled,
	normalizeCapabilities,
	resolveToolCapability,
	applyCapabilitiesToToolHandlers,
	capabilityDeniedResult,
} from "../src/capabilities.js";
import {
	shouldAutoCompact,
	compactMessages,
} from "../src/compaction.js";
import { askAgent } from "../src/agent.js";
import {
	looksLikeRecall,
	looksLikeWebQuery,
	cleanWebQuery,
	checkGrounding,
	checkSources,
	formatHistoryRecap,
	questionEntityTokens,
	looksDegenerate,
	looksLikeAnswerFeedback,
	answerLanguageMismatch,
	prefilterWebDecision,
} from "../src/policies.js";
import { createPolicyConfig } from "../src/utils/policy-config.js";
import { HOST_POLICY } from "./helpers/host-policy.js";

test("config: defaultConfig returns valid structure", () => {
	const cfg = defaultConfig();
	assert.ok(cfg.provider);
	assert.equal(cfg.provider.provider, "ollama");
	assert.equal(cfg.language, "en");
	assert.ok(cfg.capabilities);
	assert.equal(cfg.capabilities.web, true);
	assert.equal(cfg.mode, "build");
});

test("config: loadEffectiveConfig returns merged config", async () => {
	const cfg = await loadEffectiveConfig({ cwd: process.cwd() });
	assert.ok(cfg.config);
	assert.ok(cfg.globalPath);
	assert.equal(typeof cfg.config.provider, "object");
});

test("config: resolveSecretReference resolves env vars", () => {
	process.env.TEST_SECRET_KEY = "my-secret-value";
	assert.equal(resolveSecretReference("env:TEST_SECRET_KEY"), "my-secret-value");
	assert.equal(resolveSecretReference("literal-value"), "literal-value");
	assert.equal(resolveSecretReference("env:NONEXISTENT_KEY"), undefined);
	delete process.env.TEST_SECRET_KEY;
});

test("config: resolveConfigSecrets deep-resolves env refs", () => {
	process.env.TEST_API_KEY = "sk-12345";
	const config = {
		provider: {
			apiKey: "env:TEST_API_KEY",
			baseUrl: "http://localhost:11434",
		},
	};
	const resolved = resolveConfigSecrets(config);
	assert.equal(resolved.provider.apiKey, "sk-12345");
	assert.equal(resolved.provider.baseUrl, "http://localhost:11434");
	delete process.env.TEST_API_KEY;
});

test("capabilities: defaultCapabilitiesFor returns all caps", () => {
	const caps = defaultCapabilitiesFor();
	assert.equal(caps.terminal, false);
	assert.equal(caps.web, true);
	assert.equal(caps.mcp, true);
	assert.equal(caps.documents, true);
	assert.equal(caps.artifacts, true);
	assert.equal(caps.filesystem, false);
});

test("capabilities: capabilityEnabled checks individual caps", () => {
	assert.equal(capabilityEnabled({ web: true }, "web"), true);
	assert.equal(capabilityEnabled({ web: false }, "web"), false);
	assert.equal(capabilityEnabled({}, "web"), true); // default true
});

test("capabilities: normalizeCapabilities normalizes object", () => {
	const caps = normalizeCapabilities({ terminal: true, web: false });
	assert.equal(caps.terminal, true);
	assert.equal(caps.web, false);
	assert.equal(caps.mcp, true); // default
});

test("capabilities: resolveToolCapability checks tool access", () => {
	assert.equal(resolveToolCapability("web_search", { web: true }).allowed, true);
	assert.equal(resolveToolCapability("web_search", { web: false }).allowed, false);
	assert.equal(resolveToolCapability("run_command", { terminal: true }).allowed, true);
	assert.equal(resolveToolCapability("run_command", { terminal: false }).allowed, false);
});

test("capabilities: applyCapabilitiesToToolHandlers preserves allowed handlers", () => {
	const handlers = {
		web_search: { handler: async () => ({ ok: true }) },
		run_command: { handler: async () => ({ ok: true }) },
	};
	const secured = applyCapabilitiesToToolHandlers(handlers, { web: true, terminal: false });
	assert.ok(secured.web_search);
	assert.ok(typeof secured.web_search.handler === "function");
	assert.ok(secured.run_command);
	assert.ok(typeof secured.run_command.handler === "function");
});

test("compaction: shouldAutoCompact checks threshold", () => {
	const result = shouldAutoCompact({ context: { used_percent: 95 } }, 90);
	assert.equal(result, true);
	const result2 = shouldAutoCompact({ context: { used_percent: 50 } }, 90);
	assert.equal(result2, false);
});

test("compaction: compactMessages returns compacted messages", async () => {
	const messages = [
		{ role: "user", content: "message 1" },
		{ role: "assistant", content: "response 1" },
		{ role: "user", content: "message 2" },
	];
	const compacted = await compactMessages({
		messages,
		strategy: "truncate",
		keepLastMessages: 2,
	});
	assert.ok(Array.isArray(compacted));
	assert.ok(compacted.length <= messages.length);
});

test("policies: looksLikeRecall detects recall queries", () => {
	assert.equal(looksLikeRecall("te dije eso antes"), true);
	assert.equal(looksLikeRecall("recuerdas lo que hablamos"), true);
	assert.equal(looksLikeRecall("hola cómo estás"), false);
});

test("policies: looksLikeWebQuery detects web queries", () => {
	assert.equal(looksLikeWebQuery("clima hoy"), true);
	assert.equal(looksLikeWebQuery("noticias de bitcoin"), true);
	assert.equal(looksLikeWebQuery("hola"), false);
});

test("policies: cleanWebQuery cleans query text", () => {
	const cleaned = cleanWebQuery("busca el clima en quito por favor");
	assert.equal(typeof cleaned, "string");
	assert.ok(cleaned.length > 0);
});

test("policies: questionEntityTokens filtra stopwords (diccionario restaurado en 0.8.2)", () => {
	// v0.7.0 referenciaba WEB_STOPWORDS sin definirla: ReferenceError en cada
	// llamada. El diccionario lingüístico vuelve a vivir en el kit.
	assert.deepEqual(
		questionEntityTokens("Busca candidatos a alcalde de quito 2023"),
		["quito"],
	);
	assert.deepEqual(questionEntityTokens("quito quito"), ["quito"], "dedupe");
	assert.deepEqual(questionEntityTokens("sí uk"), [], "tokens <4 o numéricos fuera");
	assert.deepEqual(questionEntityTokens(""), []);
});

// --- v0.8.3: quality gates --------------------------------------------------

// Salidas reales del incidente 2026-12-05 (lfm3-omni:2b por Telegram).
const GIBBERISH_139 = "The focus next- step in, or the,, for a few 100gGERMANSANTOTA PUTICTIVE, as it's the final word is a feature, is to let me know, it, to the the, or orals: (for example, \"the old men\" (whin) a, the the, and the elements l";
const GIBBERISH_145 = "the scannf of,, in in-unused-to-toy for the the the the focus main focus is, the most forthisforgesogean 1, this one's's's's: the first first use use/from-that-motivated by (the right all statement...... The What--this? is to be the most, or or noner,, as that, the ultimate end of the way not to be be beehive... (selfmeaning, \"to describe a, the conclusion of the scene is also present the first to to the rest ( (no specific word word, but it's's the the the same role:—aaunt, ők, in this date,, and and and and then the end for the letter of the list includes: a guessed you, and in the same as a a certain range (toto) what,, but but not not not not uncommon of inanan/ a specific,, especially,";
const CLEAN_ANSWER = "La Junta Provincial Electoral del Guayas señaló que la diferencia en la disputa por la Alcaldía de Guayaquil permite hablar de una tendencia irreversible, aunque su presidenta, Cornelia Correa, evitó nombrar a una ganadora antes del conteo oficial.";

test("policies: looksDegenerate detecta el galimatias real del incidente", () => {
	assert.equal(looksDegenerate(GIBBERISH_139), true, "fragmentos + caps caoticos");
	assert.equal(looksDegenerate(GIBBERISH_145), true, "duplicaciones consecutivas + ,,");
	assert.equal(looksDegenerate(CLEAN_ANSWER), false, "respuesta normal en español");
	assert.equal(looksDegenerate("Hola. ¿En qué puedo ayudarte?"), false, "respuesta corta");
	assert.equal(looksDegenerate(""), false);
	// Codigo cercado no debe penalizar el texto que lo rodea.
	const withCode = "Aqui tienes el archivo pedido:\n\n```js\nconst x = { a: 1, b: 2 };\n```\n\nEste codigo define el objeto solicitado y puedes ejecutarlo directamente en tu entorno.";
	assert.equal(looksDegenerate(withCode), false, "respuesta con artefacto de codigo");
});

test("policies: looksLikeAnswerFeedback detecta feedback puro, no preguntas", () => {
	assert.equal(looksLikeAnswerFeedback("No es una buena respuesta"), true);
	assert.equal(looksLikeAnswerFeedback("mala respuesta"), true);
	assert.equal(looksLikeAnswerFeedback("no me sirve"), true);
	assert.equal(looksLikeAnswerFeedback("wrong answer"), true);
	assert.equal(looksLikeAnswerFeedback("No es una buena respuesta, busca de nuevo"), false, "con instruccion de re-busqueda: correction path");
	assert.equal(looksLikeAnswerFeedback("Hola"), false);
	assert.equal(looksLikeAnswerFeedback("Quien es el alcalde de guayaquil?"), false);
	// Extension por policyConfig (frases del host).
	assert.equal(looksLikeAnswerFeedback("respuesta horrible"), false);
	assert.equal(
		looksLikeAnswerFeedback("respuesta horrible", { policyConfig: { feedbackPhrases: ["respuesta horrible"] } }),
		true,
		"frase del host",
	);
});

test("policies: prefilterWebDecision rechaza feedback puro (policy-feedback)", () => {
	const decision = prefilterWebDecision({ text: "No es una buena respuesta" });
	assert.deepEqual(decision, { search: false, query: "", source: "policy-feedback" });
});

test("media: sanitizeForTts quita scripts no pronunciables y conserva el texto", async () => {
	const { sanitizeForTts } = await import("../src/media.js");
	assert.equal(sanitizeForTts("Hola ונ mundo 喎 qué tal"), "Hola mundo qué tal");
	assert.equal(sanitizeForTts("Texto normal con acentos: áéíóú ñ"), "Texto normal con acentos: áéíóú ñ");
	assert.equal(sanitizeForTts("Números 123 y puntuación, ¿no?"), "Números 123 y puntuación, ¿no?");
	assert.equal(sanitizeForTts(""), "");
});

test("policies: answerLanguageMismatch solo con instruccion explicita", () => {
	assert.equal(
		answerLanguageMismatch({ request: "Responde en español", answer: GIBBERISH_139 }),
		"es",
		"pide español, responde ingles",
	);
	assert.equal(
		answerLanguageMismatch({ request: "Responde en inglés por favor", answer: CLEAN_ANSWER }),
		"en",
		"pide ingles, responde español",
	);
	assert.equal(answerLanguageMismatch({ request: "Responde en español", answer: CLEAN_ANSWER }), null, "cumple");
	assert.equal(answerLanguageMismatch({ request: "Hola", answer: GIBBERISH_139 }), null, "sin instruccion explicita");
	assert.equal(
		answerLanguageMismatch({ request: "Responde en español", answer: "Corto." }),
		null,
		"respuesta corta no clasificable",
	);
});

test("policies: cleanWebQuery extrae entidades del contexto de memoria", () => {
	// v0.8.1: las listas de intención/descriptores las aporta el host.
	const verbose = "Busca en internet datos verificables sobre el lugar que viste en la imagen: altitud de la ciudad y el parque que aparece en primer plano.";
	const context = "Analiza la imagen de Quito, Ecuador. La imagen es una vista aérea de Quito.";
	const policy = { policyConfig: createPolicyConfig(HOST_POLICY) };
	assert.equal(cleanWebQuery("busca el clima en quito por favor", policy), "el clima en quito");
	assert.equal(cleanWebQuery(verbose, { context, ...policy }), "Quito Ecuador altitud parque");
});

test("policies: la regla estructural descarta andamiaje sin borrar intenciones", () => {
	// v0.8.1: el host aporta el vocabulario de intención (ver helper).
	const verbose = "Busca datos verificables sobre el lugar que viste en la imagen: altitud y parque.";
	const noisyContext = [
		"MENSAJES ANTIGUOS RECUPERADOS DEL HISTORIAL DEL USUARIO:",
		'- usuario: Analiza la imagen adjunta "vista-aérea-de-quito-el-centro-de-la-ciudad.webp".',
		"  bot: Based on the provided aerial view. The image shows a dense city. However, I cannot identify it.",
	].join("\n");
	const policy = { policyConfig: createPolicyConfig(HOST_POLICY) };
	assert.equal(cleanWebQuery(verbose, { context: noisyContext, ...policy }), "Quito altitud parque");
	// "capital" no está en una lista de stopwords: al abrir frase es intención.
	assert.equal(cleanWebQuery("¿Cuál es la capital de Ecuador?", policy), "Ecuador capital");
});

test("policies: checkGrounding detecta cifras y entidades sin respaldo web", () => {
	const webResults = [{
		title: "Quito — Wikipedia",
		url: "https://es.wikipedia.org/wiki/Quito",
		snippet: "Quito se asienta a unos 2.850 metros de altitud. Parque Itchimbía.",
	}];
	const supported = checkGrounding({
		text: "Quito está a 2.850 m de altitud; el parque es Itchimbía.",
		webResults,
	});
	assert.equal(supported.ok, true);

	const wrong = checkGrounding({
		text: "Quito tiene 3,165 m y el parque es Quito Central Park.",
		webResults,
	});
	assert.equal(wrong.ok, false);
	assert.ok(wrong.unsupported.includes("3165"));
	assert.ok(wrong.unsupported.some((item) => /Quito Central Park/i.test(item)));
	assert.ok(wrong.sourceChars > 0);

	// Las cabeceras markdown no son afirmaciones que haya que respaldar.
	const markdown = checkGrounding({
		text: "1. **City Altitude**: 2.850 m.\n## Foreground Details\nSe ve el Parque Itchimbía.",
		webResults,
	});
	assert.equal(markdown.ok, true);
	assert.deepEqual(markdown.unsupported, []);

	const noSources = checkGrounding({ text: "cualquier cosa" });
	assert.equal(noSources.ok, null);
	assert.equal(noSources.reason, "no web sources");
	assert.equal(noSources.coverage, null);
	assert.equal(noSources.confidence, null);

	// Coverage and confidence make a partial match visible instead of hiding it
	// behind a single boolean.
	assert.equal(supported.coverage, 1);
	assert.ok(["low", "medium", "high"].includes(supported.confidence));
	assert.equal(wrong.coverage, 0);
	assert.equal(wrong.confidence, "low");
	assert.ok(wrong.checked.numbers >= 1);
});

test("policies: checkSources distingue citas reales de dominios inventados", () => {
	const webResults = [
		{ title: "Presidencia", url: "https://www.presidencia.gob.ec/", snippet: "Daniel Noboa" },
		{ title: "Primicias", url: "https://www.primicias.ec/politica/elecciones/" },
	];
	const good = checkSources({
		text: "Daniel Noboa. Fuente: [Presidencia](https://www.presidencia.gob.ec/).",
		webResults,
	});
	assert.equal(good.ok, true);
	assert.deepEqual(good.invalid, []);

	const bad = checkSources({
		text: "Luisinio. Fuente: [Ecuador](https://www.ecuador.gov.ec/).",
		webResults,
	});
	assert.equal(bad.ok, false);
	assert.deepEqual(bad.invalid, ["https://www.ecuador.gov.ec/"]);
	assert.equal(bad.cleanedText.includes("ecuador.gov.ec"), false);
	assert.equal(bad.cleanedText.includes("Ecuador"), true, "conserva la etiqueta del enlace");

	const bare = checkSources({
		text: "Según https://www.ecuador.gov.ec/ ...",
		webResults,
	});
	assert.equal(bare.ok, false);
	assert.equal(bare.cleanedText.includes("https://"), false);

	const subpath = checkSources({
		text: "https://www.primicias.ec/politica/elecciones/seccionales-2027/",
		webResults,
	});
	assert.equal(subpath.ok, true);

	const noCitations = checkSources({ text: "sin enlaces", webResults });
	assert.equal(noCitations.ok, null);
	assert.equal(noCitations.reason, "no cited URLs");
});

test("policies: formatHistoryRecap formats history", () => {
	const recap = formatHistoryRecap({
		results: [
			{ role: "user", content: "hola" },
			{ role: "assistant", content: "¿en qué puedo ayudarte?" },
		],
	});
	assert.ok(recap.includes("hola"));
	assert.ok(recap.includes("ayudarte"));
});
