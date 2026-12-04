import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import {
	createPolicyConfig,
	createIntentRouter,
	detectIntent,
	registerValidator,
	resolveValidators,
	VALIDATOR_PRESETS,
	resolveInjectionBudget,
	resolveAdapterCapabilities,
	adapterSupportsMedia,
	onInternalError,
	reportInternalError,
	getInternalErrors,
	clearInternalErrors,
	createModelRegistry,
	AgentSession,
} from "../src/index.js";
import { short, checkGrounding, looksLikeWebQuery, prefilterWebDecision } from "../src/policies.js";
import { prepareMediaContext } from "../src/media-context.js";
import { detectPromptLanguage } from "../src/utils/system-prompts-en.js";
import { enhancedAskAgent } from "../src/utils/harness-improvements.js";
import { webSearch } from "../src/websearch.js";
import { MULTI_FILE_TEMPLATES, generateMultiFile } from "../src/utils/multi-file-generator.js";
import { registerAIProviderAdapter } from "../src/ia.js";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
let fakeCounter = 0;
const fakeProvider = (run) => {
	const name = `roadmap-fake-${fakeCounter++}`;
	registerAIProviderAdapter(name, () => ({ run }));
	return { provider: name, model: "fake-model" };
};

test("package: declara Node 22 porque el código usa Promise.withResolvers", () => {
	const pkg = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, "package.json"), "utf8"));
	assert.equal(pkg.engines.node, ">=22");
});

test("policies: short respeta el presupuesto incluida la elipsis", () => {
	assert.equal(short("abcdef", 4), "a...");
	assert.equal(short("abcdef", 3), "abc");
	assert.equal(short("abc", 4), "abc");
	assert.equal(short("abc", 0), "");
});

test("policies: una corrección de código no fuerza búsqueda web", () => {
	assert.equal(prefilterWebDecision({ text: "This code is wrong, fix it" }), null);
	assert.equal(prefilterWebDecision({ text: "¿Qué está mal en este código?" }), null);
	const factual = prefilterWebDecision({ text: "La información no es correcta, busca otras fuentes" });
	assert.equal(factual?.search, true);
});

test("policies: el idioma se detecta por puntuación y marcadores generales", () => {
	assert.equal(detectPromptLanguage("¿Podrías resumir esto?"), "es");
	assert.equal(detectPromptLanguage("Could you summarize this?"), "en");
	assert.equal(detectPromptLanguage(""), null);
	const custom = createPolicyConfig({ languageMarkers: { es: ["kumusta"], en: ["please"] } });
	assert.equal(detectPromptLanguage("Kumusta", { policyConfig: custom }), "es");
});

test("policies: listas inyectables sustituyen a los defaults", () => {
	const config = createPolicyConfig({ namedSites: ["myinventedsite"], genericCapitalized: ["nada"] });
	assert.equal(looksLikeWebQuery("busca en myinventedsite", { policyConfig: config }), true);
	assert.equal(looksLikeWebQuery("busca en github", { policyConfig: config }), false);

	// v0.8.1: sin config NO hay sustantivos protegidos (grounding estricto);
	// el host recupera el comportamiento antiguo inyectando su lista.
	const results = [{ title: "Fuente", url: "https://example.org", snippet: "contenido" }];
	assert.equal(checkGrounding({ text: "Datos de Internet aquí.", webResults: results }).ok, false);
	const lenient = checkGrounding({
		text: "Datos de Internet aquí.",
		webResults: results,
		policyConfig: createPolicyConfig({ genericCapitalized: ["internet"] }),
	});
	assert.equal(lenient.ok, true);
});

test("media-context: una imagen no se envía a un adaptador que no la soporta", async () => {
	const provider = { provider: "solo-texto", media: { supportedMedia: [] } };
	const result = await prepareMediaContext({
		provider,
		attachments: [{
			kind: "image",
			name: "foto.png",
			mimeType: "image/png",
			data: Buffer.from([0x89, 0x50, 0x4e, 0x47]),
		}],
	});
	assert.equal(result.images.length, 0);
	assert.equal(result.media.processed[0].strategy, "degraded");
	assert.ok(result.media.warnings.some((item) => item.code === "NATIVE_MEDIA_UNSUPPORTED"));
});

test("capabilities: el registry es por adaptador y admite override del host", () => {
	assert.deepEqual(resolveAdapterCapabilities({ provider: "google", model: "cualquiera" }).media, ["image", "audio", "video"]);
	assert.equal(adapterSupportsMedia({ provider: "ollama" }, "audio"), false);
	assert.equal(adapterSupportsMedia({
		provider: "ollama",
		media: { supportedMedia: ["image", "audio"] },
	}, "audio"), true);
});

test("telemetría: errores internos de cierre quedan registrados", () => {
	clearInternalErrors();
	const events = [];
	onInternalError((event) => events.push(event));
	reportInternalError("mcp.runtime.close_failed", new Error("boom"), { serverName: "demo" });
	reportInternalError("mcp.runtime.close_failed", new Error("boom2"));
	assert.equal(getInternalErrors().length, 2);
	assert.equal(getInternalErrors()[0].serverName, "demo");
	assert.equal(events.length, 2);
	onInternalError(null);
	clearInternalErrors();
	assert.equal(getInternalErrors().length, 0);
});

test("intent-router: detecta tareas, idioma y preserva alias canónicos", () => {
	assert.equal(detectIntent({ text: "<form>..." }).taskType, "html");
	assert.equal(detectIntent({ text: "@media (max-width: 600px) { body { color: red } }" }).taskType, "css");
	assert.equal(detectIntent({ text: "why is the sky blue?" }).taskType, "chat");
	assert.equal(detectIntent({ text: "hola", taskType: "javascript" }).taskType, "js");
	assert.equal(detectIntent({ text: "hola", taskType: "landing" }).taskType, "landing");
	const router = createIntentRouter({ languageHint: "es" });
	assert.equal(router({ text: "create a function" }).language, "es");
});

test("validators: plugins, preset webTriad y validador por taskType", async () => {
	assert.deepEqual(Object.keys(MULTI_FILE_TEMPLATES), ["webTriad"]);
	assert.ok(VALIDATOR_PRESETS.webTriad.html);
	assert.equal(typeof resolveValidators({ taskType: "html" }).html, "function");
	let llamadas = 0;
	registerValidator("roadmap-html", () => {
		llamadas += 1;
		return { valido: true, puntuacion: 100, problemas: [] };
	});
	const map = resolveValidators({ preset: "webTriad", validators: { html: "roadmap-html" } });
	assert.equal(typeof map.html, "function");
	// El resultado del validador se comprueba a través de enhancedAskAgent.
	const provider = fakeProvider(async () => "ok");
	await enhancedAskAgent({
		provider,
		messages: [{ role: "user", content: "genera html" }],
		taskType: "html",
		autoCorrect: true,
		validators: { html: "roadmap-html" },
		validatorPreset: "webTriad",
	});
	assert.ok(llamadas > 0);
});

test("enhancedAskAgent: languageHint e intentRouter son inyectables", async () => {
	const provider = fakeProvider(async () => "ok");
	const result = await enhancedAskAgent({
		provider,
		messages: [{ role: "user", content: "create a page" }],
		languageHint: "es",
	});
	assert.equal(result.diagnosticos.idiomaEfectivo, "es");
	assert.equal(result.diagnosticos.taskType, "html");

	const routed = await enhancedAskAgent({
		provider,
		messages: [{ role: "user", content: "texto libre" }],
		intentRouter: () => ({ taskType: "code", language: "es" }),
	});
	assert.equal(routed.diagnosticos.taskType, "code");
	assert.equal(routed.diagnosticos.idiomaEfectivo, "es");
});

test("generateMultiFile: usa el preset por defecto y acepta validadores por nombre", async () => {
	const files = [{ key: "html", fileName: "index.html", language: "html", instruction: "x" }];
	const provider = fakeProvider(async () => "// ok");
	const result = await generateMultiFile({
		provider,
		brief: "demo",
		files,
		validators: { html: "roadmap-html" },
	});
	assert.equal(result.files.html.ok, true);
	assert.equal(result.missing.length, 0);
});

test("presupuesto: la inyección deja reserva para la respuesta", () => {
	const budget = resolveInjectionBudget({ contextLimit: 1000, promptTokens: 100, ratio: 0.5 });
	assert.equal(budget.reserveTokens, 150);
	assert.equal(budget.freeTokens, 750);
	assert.equal(budget.chars, 750);
	const capped = resolveInjectionBudget({ contextLimit: 1000, maxChars: 100 });
	assert.equal(capped.chars, 100);
	assert.equal(capped.capped, true);
});

test("grounding: minConfidence evita bloquear con fuentes demasiado cortas", async () => {
	const session = new AgentSession({
		provider: { provider: "fake", model: "fake", contextLength: 100000 },
		config: {},
		memory: { mode: "lexical" },
		groundingPolicy: { mode: "block", minConfidence: "high" },
		askAgentFn: async () => ({ text: "3165 m en el parque Quito Central" }),
		webSearchFn: async () => ({ ok: true, source: "fixture", results: [{ title: "Fuente", url: "https://example.org", snippet: "2850 m Itchimbía" }] }),
	});
	const result = await session.ask("busca la altitud", { preSearch: "always" });
	assert.equal(result.grounding.blocked, false);
	assert.equal(result.grounding.evidenceStrongEnough, false);
	assert.match(result.text, /3165/);
});

test("websearch: un proveedor JSON configurado va antes que el scraping HTML", async () => {
	const urls = [];
	const result = await webSearch("clima hoy", {
		providers: {
			"mi-json": { type: "http-json", url: "https://example.test/search" },
			duckduckgo: { type: "duckduckgo", baseUrl: "https://html.invalid/" },
		},
		fetchImpl: async (url) => {
			urls.push(String(url));
			return {
				ok: true,
				json: async () => ({ results: [{ title: "Clima", url: "https://example.test/clima", snippet: "soleado" }] }),
			};
		},
	});
	assert.equal(result.ok, true);
	assert.match(urls[0], /example\.test\/search/);
});

test("model-registry: el ranking acepta mediciones inyectadas", () => {
	const registry = createModelRegistry([
		{ model: "modelo-local", environment: "local", tasks: ["chat"], score: 95 },
	]);
	assert.equal(registry.recommend({ taskType: "chat", environment: "local" })[0].model, "modelo-local");
});
