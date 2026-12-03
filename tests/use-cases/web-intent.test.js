/**
 * Caso de uso: detección de intención de búsqueda web.
 *
 * Cadena actual (offline): prefiltrado determinista → router del modelo →
 * regex de respaldo. También cubre el mecanismo "preguntar antes de inventar"
 * que YA existe (tool `request_user_input` + sugerencia tras negativa).
 *
 * Los tests marcados con `skip` codifican el comportamiento OBJETIVO del
 * rediseño model-driven acordado con el usuario (ver docs/AUDIT_2026-12.md,
 * plan P1): el modelo decide si buscar, y si no sabe, pregunta al usuario
 * antes de dar una respuesta inventada.
 */

import { test } from "node:test";
import { createAgentSession } from "../../src/session.js";
import { askAgent } from "../../src/agent.js";
import { prefilterWebDecision, parseWebDecision } from "../../src/policies.js";
import { assert, registerScriptedAdapter, fakeWebSearch, fakeAskAgentFn, offlineMemory } from "./helpers.js";

test("offline: el prefiltrado resuelve casos obvios sin llamar al router", () => {
	const explicit = prefilterWebDecision({ text: "busca en internet la altura del Chimborazo" });
	assert.equal(explicit?.search, true);
	assert.ok(explicit.query.length >= 3);

	const greeting = prefilterWebDecision({ text: "hola" });
	assert.deepEqual(greeting, { search: false, query: "", source: "policy-no" });

	// Caso ambiguo: null = "pregúntale al modelo".
	assert.equal(prefilterWebDecision({ text: "cuéntame algo interesante sobre Ecuador" }), null);
});

test("offline: el router del modelo decide buscar aunque la regex no lo detecte", async () => {
	const routerAsk = fakeAskAgentFn('{"search":true,"query":"población de Ambato 2026"}');
	const webSearch = fakeWebSearch();
	const session = createAgentSession({
		provider: { provider: "mock-router", model: "x" },
		askAgentFn: routerAsk,
		webSearchFn: webSearch,
		// El router de la sesión acepta su propia inyección por esta vía.
		webDecisionWithModel: { askFn: routerAsk },
		memory: offlineMemory(),
	});
	await session.ask("¿cuánta gente vive en Ambato ahora mismo?");

	// Se llamó al router UNA vez y la query del modelo guio la búsqueda.
	const routerCall = routerAsk.calls.find((call) => String(call.system || "").includes("web-search router"));
	assert.ok(routerCall, "el router debió invocarse");
	assert.ok(webSearch.calls.some((query) => query.includes("Ambato")), `queries=${JSON.stringify(webSearch.calls)}`);
	assert.ok(session.history.length >= 2);
});

test("offline: el router puede vetar una búsqueda que la regex habría hecho", async () => {
	// "clima" dispara la regex, pero el modelo dice que no hace falta.
	const routerAsk = fakeAskAgentFn('{"search":false,"query":""}');
	const webSearch = fakeWebSearch();
	const session = createAgentSession({
		provider: { provider: "mock-router-veto", model: "x" },
		askAgentFn: routerAsk,
		webSearchFn: webSearch,
		webDecisionWithModel: { askFn: routerAsk },
		memory: offlineMemory(),
	});
	const result = await session.ask("clima");
	assert.equal(webSearch.calls.length, 0, "el veto del modelo debe evitar la búsqueda");
	assert.ok(typeof result.text === "string");
});

test("offline: router con salida inválida cae al fallback determinista", async () => {
	const routerAsk = fakeAskAgentFn("no entiendo la tarea");
	const webSearch = fakeWebSearch();
	const session = createAgentSession({
		provider: { provider: "mock-router-bad", model: "x" },
		askAgentFn: routerAsk,
		webSearchFn: webSearch,
		webDecisionWithModel: { askFn: routerAsk },
		memory: offlineMemory(),
	});
	// "precios de hoy" es fresh-data para la regex → fallback sí busca.
	await session.ask("precios del dolar hoy");
	assert.equal(parseWebDecision("no entiendo la tarea"), null);
	assert.ok(webSearch.calls.length >= 1, "la regex de respaldo debió activar la búsqueda");
});

test("offline: negativa del modelo tras búsqueda exitosa no se persiste; se ofrecen las fuentes", async () => {
	const routerAsk = fakeAskAgentFn('{"search":true,"query":"altura del Chimborazo"}');
	const webSearch = fakeWebSearch([
		{ title: "Chimborazo", url: "https://example.com/chimborazo", snippet: "El Chimborazo mide 6263 metros sobre el nivel del mar." },
	]);
	const session = createAgentSession({
		provider: { provider: "mock-noanswer", model: "x" },
		askAgentFn: fakeAskAgentFn("No tengo esa información."),
		webSearchFn: webSearch,
		webDecisionWithModel: { askFn: fakeAskAgentFn('{"search":true,"query":"altura del Chimborazo"}') },
		memory: offlineMemory(),
	});
	const result = await session.ask("¿cuánto mide el Chimborazo?");
	assert.equal(result.noAnswerReplaced, true, "la negativa tras búsqueda debe reemplazarse");
	const persisted = session.history.at(-1);
	assert.equal(persisted.role, "assistant");
	assert.ok(!/no tengo esa información/i.test(persisted.content), "la negativa no debió entrar al historial");
});

test("offline: el agente puede PREGUNTAR al usuario antes de actuar (request_user_input)", async () => {
	const log = [];
	const provider = registerScriptedAdapter("mock-ask-first", [{
		toolCalls: [{ name: "request_user_input", arguments: { question: "No tengo datos actuales sobre el precio del dólar. ¿Quieres que busque en internet?", type: "confirm" } }],
		finalText: "Pregunté al usuario antes de inventar datos.",
	}], log);
	const answered = [];
	const result = await askAgent({
		provider: { provider },
		messages: [{ role: "user", content: "¿A cuánto está el dólar hoy?" }],
		tools: { request_user_input: true },
		onUserInputRequest: (request) => {
			answered.push(request);
			return { value: "yes" };
		},
		includeDiagnostics: true,
	});
	assert.equal(answered.length, 1, "el harness debió preguntar al usuario");
	assert.match(answered[0].question, /busque en internet/i);
	assert.ok(result.toolExecutions.some((execution) => execution.tool === "request_user_input" && execution.ok));
});

test("offline: sin handler de usuario, request_user_input falla de forma estructurada", async () => {
	const log = [];
	const provider = registerScriptedAdapter("mock-ask-nouser", [{
		toolCalls: [{ name: "request_user_input", arguments: { question: "¿Busco en internet?" } }],
		finalText: "ok",
	}], log);
	const result = await askAgent({
		provider: { provider },
		messages: [{ role: "user", content: "pregunta" }],
		tools: { request_user_input: true },
		includeDiagnostics: true,
	});
	const execution = result.toolExecutions.find((e) => e.tool === "request_user_input");
	assert.ok(execution);
	assert.equal(execution.ok, false, "sin handler debe fallar controladamente");
});

/* ------------------------------------------------------------------ */
/* Comportamiento OBJETIVO del rediseño model-driven (pendiente).      */
/* Codifican el contrato acordado; se activan al implementar el plan.  */
/* ------------------------------------------------------------------ */

test("objetivo: el modelo CON tool web_search decide usarla él mismo (sin pre-search)", async () => {
	const webSearch = fakeWebSearch();
	const log = [];
	const provider = registerScriptedAdapter("mock-web-decide", [
		{ toolCalls: [{ name: "web_search", arguments: { query: "altura del Chimborazo" } }] },
		{ text: "El Chimborazo mide 6263 metros [fuente]." },
	], log);
	const result = await askAgent({
		provider: { provider },
		messages: [{ role: "user", content: "¿Cuánto mide el Chimborazo?" }],
		tools: { web_search: true },
		preSearch: false, // NADA de decisión previa del harness
		webSearchFn: webSearch,
		includeDiagnostics: true,
	});
	assert.equal(result.usedWeb, true);
	assert.ok(webSearch.calls.some((query) => query.includes("Chimborazo")));
});

test("objetivo: sin información ni tool, el modelo pregunta antes de inventar", async () => {
	const provider = registerScriptedAdapter("mock-honest-unknown", [{
		toolCalls: [{ name: "request_user_input", arguments: { question: "No tengo ese dato y no puedo buscar. ¿Quieres que busque en internet?", type: "confirm" } }],
		finalText: "No tengo ese dato. Puedo buscarlo en internet si quieres.",
	}]);
	const answered = [];
	const result = await askAgent({
		provider: { provider },
		messages: [{ role: "user", content: "¿Precio exacto del café en Quito esta mañana?" }],
		tools: { web_search: true, request_user_input: true },
		preSearch: false,
		onUserInputRequest: () => ({ value: "no" }),
		includeDiagnostics: true,
	});
	// El texto final NO contiene una cifra inventada.
	assert.doesNotMatch(result.text, /\d+[.,]\d+\s*(USD|dólares|\$)/i);
	assert.ok(/no tengo ese dato/i.test(result.text));
	assert.ok(answered.length === 0); // el usuario respondió "no" desde el handler
});
