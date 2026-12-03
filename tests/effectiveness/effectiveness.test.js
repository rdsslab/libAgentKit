/**
 * Suite de EFECTIVIDAD de la auditoría 2026-12 (docs/AUDIT_2026-12.md).
 *
 * Mide, con números, si cada fix hizo lo que prometía. 100% offline.
 * Línea base (medida durante la auditoría, estado previo):
 *   - H1  MemoryStore.addTurn con endpoint caído: 10.532 ms
 *   - H4  /api/tags por turno: 1 petición POR llamada
 *   - H2  autoCompact sin contextLength en no-Ollama: nunca dispara
 *   - H6  Anthropic/Gemini: envelope sin usage
 *   - H17 timeout de visión/video en CPU: corte a los 60 s pese a responseTimeout
 *   - P1  el harness decidía la búsqueda (regex) aunque el modelo tuviera tools
 *
 * Ejecutar: node --test tests/effectiveness/
 */

import { test } from "node:test";
import { askAgent, parseTextToolCall, resolveEffectiveContextLimit, withResolvedContextLimit, withDetectedCapabilities } from "../../src/agent.js";
import { AgentSession } from "../../src/session.js";
import { MemoryStore } from "../../src/memory.js";
import { clearOllamaModelCache } from "../../src/ollama.js";
import { __internalIAForTests } from "../../src/ia.js";
const { collectOpenAIStream } = __internalIAForTests;
import { createTerminalTool } from "../../src/terminal.js";
import { assert, registerScriptedAdapter, offlineMemory, makePng, BLUE_YELLOW_PIXEL } from "../use-cases/helpers.js";
import { registerAIProviderAdapter } from "../../src/ia.js";

const results = [];
const measure = (id, label, value, unit) => {
	results.push({ id, label, value, unit });
	console.log(`  [${id}] ${label}: ${value}${unit ? ` ${unit}` : ""}`);
};

/* H1 — timeout + backoff de embeddings */
test("H1: embeddings con endpoint caído dejan de bloquear el turno", async () => {
	const dead = "http://127.0.0.1:9";
	const store = new MemoryStore({
		embeddings: { provider: "ollama", model: "inexistente", baseUrl: dead },
		timeoutMs: 1500,
		backoffMs: 30000,
	});
	const t0 = Date.now();
	await store.addTurn("hola", "mundo");
	const first = Date.now() - t0;
	const t1 = Date.now();
	await store.addTurn("otra", "cosa");
	const second = Date.now() - t1;
	measure("H1", "1er addTurn con endpoint caído", first, "ms (antes: 10532)");
	measure("H1", "2º addTurn con backoff", second, "ms (antes: ~10500)");
	assert.ok(first < 5000, `antes tardaba 10.5 s; ahora ${first} ms (timeout 1.5 s)`);
	assert.ok(second < 200, `el backoff debe evitar el reintento: ${second} ms`);
	assert.equal(store.embeddingsInBackoff(), true);
	assert.match(store.stats().embeddingReason, /failed/);
});

/* H4 — caché de /api/tags + re-detección al cambiar de modelo */
test("H4: la ventana/capacidades se resuelven con UNA petición (caché) y se re-detectan al cambiar de modelo", async () => {
	let fetches = 0;
	const originalFetch = globalThis.fetch;
	const tags = { models: [{ name: "modelo-a", model: "modelo-a", details: { context_length: 8192 }, capabilities: ["completion", "tools"] }] };
	globalThis.fetch = async () => {
		fetches += 1;
		return { ok: true, status: 200, json: async () => tags };
	};
	try {
		clearOllamaModelCache("http://127.0.0.1:11434");
		const providerA = { provider: "ollama", model: "modelo-a", baseUrl: "http://127.0.0.1:11434" };
		await withDetectedCapabilities(providerA);
		await withDetectedCapabilities(providerA);
		await withDetectedCapabilities(providerA);
		measure("H4", "peticiones /api/tags para 3 turnos", fetches, "antes: 3");
		assert.equal(fetches, 1, "la caché por URL evita el fetch por turno");

		// setProvider (cambio de modelo) invalida la caché: re-detección forzada.
		const session = new AgentSession({ provider: providerA, memory: offlineMemory() });
		const before = fetches;
		session.setProvider({ provider: "ollama", model: "modelo-a", baseUrl: "http://127.0.0.1:11434" });
		await withDetectedCapabilities(session.provider);
		measure("H4", "re-detección tras setProvider", fetches - before, "petición extra (forzada)");
		assert.equal(fetches - before, 1, "cambiar de modelo fuerza una lectura fresca");
	} finally {
		globalThis.fetch = originalFetch;
		clearOllamaModelCache("http://127.0.0.1:11434");
	}
});

/* H14 — capacidades reales del modelo gobiernan el medio */
test("H14: un modelo SIN visión degrada la imagen y uno CON audio la envía nativa", async () => {
	const originalFetch = globalThis.fetch;
	globalThis.fetch = async () => ({
		ok: true,
		status: 200,
		json: async () => ({ models: [
			{ name: "solo-texto", model: "solo-texto", details: { context_length: 4096 }, capabilities: ["completion"] },
			{ name: "omni", model: "omni", details: { context_length: 4096 }, capabilities: ["completion", "vision", "audio", "speech", "tools"] },
		] }),
	});
	// La llamada de chat también se simula: el objetivo es el DECISOR de medios.
	const { OpenAICompatibleAdapter } = __internalIAForTests;
	registerScriptedAdapter("ollama", [{ text: "ok" }]);
	try {
		const png = makePng({ pixel: BLUE_YELLOW_PIXEL });
		const degraded = await askAgent({
			provider: { provider: "ollama", model: "solo-texto", baseUrl: "http://127.0.0.1:11434" },
			attachments: [{ kind: "image", data: png, mimeType: "image/png", name: "foto.png" }],
			messages: [{ role: "user", content: "¿qué ves?" }],
		});
		const warningCodes = (degraded.media?.warnings ?? []).map((w) => w.code);
		measure("H14", "modelo sin visión: imagen degradada con aviso", warningCodes.includes("NATIVE_MEDIA_UNSUPPORTED") ? "sí" : "no");
		assert.ok(warningCodes.includes("NATIVE_MEDIA_UNSUPPORTED"), "antes las imágenes se enviaban igual al modelo sin visión");

		const audioOk = await askAgent({
			provider: { provider: "ollama", model: "omni", baseUrl: "http://127.0.0.1:11434", media: { audio: true } },
			attachments: [{ kind: "audio", data: Buffer.from("fake-wav"), mimeType: "audio/wav", name: "nota.wav" }],
			messages: [{ role: "user", content: "transcribe" }],
			includeDiagnostics: true,
			config: { stt: { providers: {} } },
		});
		const strategy = audioOk.media?.processed?.[0]?.strategy;
		measure("H14", "modelo con audio: estrategia", strategy, "antes: stt-only (registry ollama→[image])");
		assert.equal(strategy, "native-audio", "las capabilities reales habilitan el audio nativo");
	} finally {
		registerAIProviderAdapter("ollama", (cfg) => new OpenAICompatibleAdapter(cfg));
		globalThis.fetch = originalFetch;
		clearOllamaModelCache("http://127.0.0.1:11434");
	}
});

/* H17 — timeout unificado */
test("H17: responseTimeout alimenta al SDK y la media amplifica solo los defaults", async () => {
	const { OpenAICompatibleAdapter } = __internalIAForTests;
	const withExplicit = new OpenAICompatibleAdapter({ provider: "ollama", model: "m", baseUrl: "http://127.0.0.1:1", responseTimeout: 300000 });
	measure("H17", "SDK timeout con responseTimeout=300000", withExplicit.client.timeout, "ms (antes: 60000 fijo)");
	assert.equal(withExplicit.client.timeout, 300000, "un solo knob alimenta al SDK");
	assert.equal(__internalIAForTests.effectiveTimeoutOf(withExplicit, 3), 300000, "el valor explícito del host no se amplifica");

	const withMediaDefault = new OpenAICompatibleAdapter({ provider: "ollama", model: "m", baseUrl: "http://127.0.0.1:1" });
	measure("H17", "turno con media, sin responseTimeout", __internalIAForTests.effectiveTimeoutOf(withMediaDefault, 3), "ms (antes: 60000)");
	assert.equal(__internalIAForTests.effectiveTimeoutOf(withMediaDefault, 3), 240000);
	assert.equal(__internalIAForTests.effectiveTimeoutOf(withMediaDefault, 0), 60000);
});

/* H2 — fallback por familia */
test("H2: autoCompact funciona para no-Ollama con el fallback de familia", async () => {
	measure("H2", "fallback openai-compatible", resolveEffectiveContextLimit({ provider: "openai-compatible" }), "tokens (antes: null)");
	assert.equal(resolveEffectiveContextLimit({ provider: "openai-compatible" }), 8192);
	assert.equal(resolveEffectiveContextLimit({ provider: "anthropic" }), 200000);
	assert.equal(resolveEffectiveContextLimit({ provider: "familia-desconocida" }), null);

	const log = [];
	const provider = registerScriptedAdapter("mock-efect-h2", [{ text: "ok" }], log);
	const history = Array.from({ length: 6 }, (_, i) => ({ role: i % 2 ? "assistant" : "user", content: "x".repeat(2500) }));
	const result = await askAgent({
		provider: { provider }, // familia desconocida NO cambia
		messages: [{ role: "user", content: "hola" }],
		autoCompact: true,
		compactionThresholdPercent: 10,
	});
	assert.equal(result.compaction?.triggered, false);
	// Override temporal del adapter openai-compatible con uno scripted: el
	// objetivo es el DECISOR de compactación, no la red.
	const { OpenAICompatibleAdapter } = __internalIAForTests;
	registerScriptedAdapter("openai-compatible", [{ text: "ok" }]);
	try {
		const result2 = await askAgent({
			provider: { provider: "openai-compatible", model: "gpt" },
			messages: [{ role: "user", content: "hola" }],
			autoCompact: true,
			compactionThresholdPercent: 10,
			compactionStrategy: "truncate",
			compactionKeepLastMessages: 2,
			history,
		});
		measure("H2", "autoCompact openai-compatible sin contextLength", result2.compaction?.triggered === true ? "disparó" : "no");
		assert.equal(result2.compaction?.triggered, true, "antes nunca disparaba sin contextLength");
	} finally {
		registerAIProviderAdapter("openai-compatible", (cfg) => new OpenAICompatibleAdapter(cfg));
	}
});

/* H5 — nombre de tool duplicado en streaming */
test("H5: un servidor que reenvía el nombre completo ya no duplica la tool", async () => {
	async function* stream() {
		for (let i = 0; i < 3; i += 1) {
			yield { choices: [{ delta: { tool_calls: [{ index: 0, function: { name: "web_search" } }] } }] };
		}
	}
	const collected = await collectOpenAIStream(stream(), null, {}, null);
	const name = collected.completion.choices[0].message.tool_calls[0].function.name;
	measure("H5", "nombre acumulado del tool call", name, "antes: web_searchweb_searchweb_search");
	assert.equal(name, "web_search");
});

/* H8 — parser textual endurecido */
test("H8: prosa con dos puntos ya no ejecuta tools sin el prefijo TOOL_CALL:", () => {
	const handlers = { web_search: { inputSchema: { type: "object", properties: { query: { type: "string" } } } } };
	assert.equal(parseTextToolCall("web_search: cómo llegar al centro", handlers), null);
	assert.deepEqual(
		parseTextToolCall('web_search: {"query": "capital de Ecuador"}', handlers),
		{ tool: "web_search", args: { query: "capital de Ecuador" } },
	);
	assert.deepEqual(
		parseTextToolCall("TOOL_CALL:web_search:capital de Ecuador", handlers),
		{ tool: "web_search", args: { query: "capital de Ecuador" } },
	);
	measure("H8", "prosa sin prefijo ejecuta tool", "no (antes: sí)");
});

/* H9 — reroute de tool desconocida, fail-closed */
test("H9: una tool alucinada solo se ejecuta como comando si run_command lo permite", async () => {
	const log = [];
	const provider = registerScriptedAdapter("mock-efect-h9", [{
		toolCalls: [{ name: "nmap", arguments: {} }],
		finalText: "informo",
	}], log);
	const customRun = { description: "run", handler: async () => ({ ok: true }) };
	const result = await askAgent({
		provider: { provider },
		messages: [{ role: "user", content: "escanea" }],
		tools: { run_command: customRun },
		capabilities: { terminal: true },
		includeDiagnostics: true,
	});
	const raw = log.find((e) => e.toolExecutions)?.toolExecutions?.[0];
	measure("H9", "run_command custom sin opt-in: tool alucinada", raw?.raw?.error ?? "?", "antes: se ejecutaba como binario");
	assert.equal(raw?.raw?.error, "UNKNOWN_TOOL");

	const log2 = [];
	const provider2 = registerScriptedAdapter("mock-efect-h9b", [{
		toolCalls: [{ name: "ls", arguments: {} }],
		finalText: "informo",
	}], log2);
	const terminal = createTerminalTool({ allowedBinaries: ["uname"] });
	const result2 = await askAgent({
		provider: { provider: provider2 },
		messages: [{ role: "user", content: "lista archivos" }],
		tools: { run_command: terminal },
		capabilities: { terminal: true },
		includeDiagnostics: true,
	});
	const raw2 = log2.find((e) => e.toolExecutions)?.toolExecutions?.[0];
	// `ls` existe en cualquier sistema pero NO está en la allowlist: el reroute
	// sí se intenta y la barrera real es la allowlist (COMMAND_NOT_ALLOWED),
	// independientemente de qué binarios tenga instalados la máquina.
	measure("H9", "terminal oficial: reroute permitido pero allowlist decide", raw2?.raw?.code ?? "?");
	assert.equal(raw2?.raw?.code, "COMMAND_NOT_ALLOWED", "la allowlist sigue siendo la barrera real");
});

/* H6 — paridad de usage Anthropic/Gemini */
test("H6: Anthropic y Gemini producen la misma forma de usage que OpenAI", () => {
	const ctx = { timingMs: 100, messages: [], contextLimit: 1000 };
	const anthropic = __internalIAForTests.normalizeAnthropicUsage({ usage: { input_tokens: 120, output_tokens: 30 } }, ctx);
	const gemini = __internalIAForTests.normalizeGeminiUsage({ usageMetadata: { promptTokenCount: 120, candidatesTokenCount: 30, totalTokenCount: 150 } }, ctx);
	measure("H6", "usage Anthropic/Gemini", "prompt+completion+context (antes: ausente)");
	assert.equal(anthropic.prompt_tokens, 120);
	assert.equal(anthropic.completion_tokens, 30);
	assert.ok(anthropic.context.used_percent > 0);
	assert.equal(gemini.total_tokens, 150);
	assert.ok(gemini.context.used_percent > 0);
});

/* H10 — urgencia de compactación con % "reservado" */
test("H10: un used_percent>100 sin desborde real ya no fuerza compactación urgente", async () => {
	const events = [];
	const askFn = async () => ({
		text: "ok",
		toolExecutions: [],
		// Proveedor que cuenta prompt+reserva: 120% con prompt de solo 100 tokens.
		usage: { prompt_tokens: 100, completion_tokens: 10, total_tokens: 110, context: { used_tokens: 110, limit_tokens: 1000, used_percent: 120, estimated: false } },
		injectedContextChars: 0,
		injectedContext: {},
		media: { strategy: "fallback", processed: [], warnings: [] },
		documents: [],
		webResults: [],
		usedWeb: false,
	});
	const session = new AgentSession({
		provider: { provider: "mock-h10", model: "x" },
		askAgentFn: askFn,
		memory: offlineMemory(),
		system: "sistema ".repeat(30), // el sistema domina el turno, no el entrante
		context: { limit: 200, thresholdPercent: 20, compactionCooldownTurns: 3 },
		onEvent: (e) => events.push(e),
	});
	// Una compactación manual activa la histéresis para los turnos siguientes.
	await session.compact({ reason: "manual" });
	await session.ask("hola"); // turno corto: incoming < 50% del umbral
	const warning = events.filter((e) => e.type === "context_warning").at(-1);
	measure("H10", "reason con %120 y prompt real 100", warning?.reason ?? "?", "antes: compactaba urgente");
	assert.equal(warning?.reason, "compaction_cooldown", "sin desborde real, la histeresis manda");
	assert.ok(!events.some((e) => e.type === "compaction_start" && e.reason === "context_threshold"));
});

/* P1 — model-driven por detección */
test("P1: con tool web_search + tools nativas detectadas, el modelo decide (sin regex ni pre-search)", async () => {
	const originalFetch = globalThis.fetch;
	globalThis.fetch = async () => ({
		ok: true,
		status: 200,
		json: async () => ({ models: [{ name: "con-tools", model: "con-tools", details: { context_length: 8192 }, capabilities: ["completion", "tools"] }] }),
	});
	try {
		clearOllamaModelCache("http://127.0.0.1:11434");
		const webCalls = [];
		const askFn = async (options) => {
			webCalls.push(options);
			return {
				text: "el modelo respondió con su propio criterio",
				toolExecutions: [],
				usage: { prompt_tokens: 50, completion_tokens: 5, total_tokens: 55, context: { used_tokens: 55, limit_tokens: 8192, used_percent: 1, estimated: false } },
				injectedContextChars: 0,
				injectedContext: {},
				media: { strategy: "fallback", processed: [], warnings: [] },
				documents: [],
				webResults: [],
				usedWeb: false,
			};
		};
		const session = new AgentSession({
			provider: { provider: "ollama", model: "con-tools", baseUrl: "http://127.0.0.1:11434" },
			askAgentFn: askFn,
			webSearchFn: async (opts) => {
				webCalls.push({ __webSearch: opts.query });
				return { ok: true, source: "fake", results: [], errors: [] };
			},
			memory: offlineMemory(),
		});
		await session.ask("clima de hoy", { tools: { web_search: true } });
		const didAutoSearch = webCalls.some((call) => call.__webSearch != null);
		const guidanceInjected = webCalls.some((call) => String(call.system || "").includes("Web search guidance"));
		const preSearchSent = webCalls.some((call) => call.preSearch !== false && call.preSearch !== undefined);
		measure("P1", "pre-search determinista con modelo con tools", didAutoSearch ? "sí (mal)" : "no", "antes: la regex decidía");
		measure("P1", "guía honesta inyectada", guidanceInjected ? "sí" : "no");
		assert.equal(didAutoSearch, false, "el modelo decide; el harness no busca por él");
		assert.equal(guidanceInjected, true);
		assert.equal(preSearchSent, false);
	} finally {
		globalThis.fetch = originalFetch;
		clearOllamaModelCache("http://127.0.0.1:11434");
	}
});

/* H16 — tool_call_id preservado en historiales crudos */
test("H16: los mensajes tool del historial conservan tool_call_id", async () => {
	const log = [];
	const provider = registerScriptedAdapter("mock-efect-h16", [{ text: "ok" }], log);
	await askAgent({
		provider: { provider },
		messages: [
			{ role: "user", content: "pregunta" },
			{ role: "assistant", content: "", tool_calls: [{ id: "call_1", type: "function", function: { name: "eco", arguments: "{}" } }] },
			{ role: "tool", tool_call_id: "call_1", content: "resultado" },
			{ role: "user", content: "sigue" },
		],
		includeDiagnostics: true,
	});
	const prompt = log[0]?.prompts ?? [];
	const toolMessage = prompt.find((m) => m.role === "tool");
	measure("H16", "tool_call_id en historial crudo", toolMessage?.tool_call_id ?? "PERDIDO", "antes: se perdía");
	assert.equal(toolMessage?.tool_call_id, "call_1");
});

test("RESUMEN de efectividad", () => {
	console.log("\n===== MEDICIONES DE EFECTIVIDAD (offline) =====");
	for (const item of results) {
		console.log(`  ${item.id.padEnd(4)} ${item.label}: ${item.value}${item.unit ? ` ${item.unit}` : ""}`);
	}
	console.log("===============================================\n");
	assert.ok(results.length >= 10);
});
