/**
 * Caso de uso: autodetección de características y límites del modelo.
 *
 * Offline: resolución de la ventana de contexto desde los alias comunes,
 * registro de capacidades por adaptador y enriquecimiento de Ollama con fetch
 * simulado. Live (AGENTKIT_LIVE=1): la ventana real de qwen3.5:4b/lfm3-omni:2b
 * vía /api/tags y las capabilities reales del modelo.
 */

import { test } from "node:test";
import { askAgent, resolveContextLimit, withResolvedContextLimit, estimateMessagesTokens } from "../../src/agent.js";
import { listOllamaModels } from "../../src/ollama.js";
import { resolveAdapterCapabilities } from "../../src/utils/capability-registry.js";
import { resolveInjectionBudget } from "../../src/utils/injection-budget.js";
import { assert, registerScriptedAdapter, isLive, liveSkipReason, liveModels, liveOllamaBaseUrl } from "./helpers.js";

test("offline: resolveContextLimit lee todos los alias documentados", () => {
	assert.equal(resolveContextLimit({ contextLength: 4096 }), 4096);
	assert.equal(resolveContextLimit({ num_ctx: 8192 }), 8192);
	assert.equal(resolveContextLimit({ maxContextTokens: 16384 }), 16384);
	assert.equal(resolveContextLimit({}), null);
	assert.equal(resolveContextLimit({ contextLength: -1 }), null);
});

/** Sustituye fetch global de forma segura durante una prueba. */
async function withFetchStub(stub, run) {
	const original = globalThis.fetch;
	globalThis.fetch = stub;
	try {
		return await run();
	} finally {
		globalThis.fetch = original;
	}
}

test("offline: withResolvedContextLimit enriquece Ollama con la ventana real (fetch simulado)", async () => {
	const tagsPayload = {
		models: [{
			name: "qwen3.5:4b",
			model: "qwen3.5:4b",
			details: { context_length: 262144 },
			capabilities: ["completion", "vision", "tools", "thinking"],
		}],
	};
	await withFetchStub(async () => ({ ok: true, status: 200, json: async () => tagsPayload }), async () => {
		const enriched = await withResolvedContextLimit({
			provider: "ollama",
			model: "qwen3.5:4b",
			baseUrl: "http://127.0.0.1:11434",
		});
		assert.equal(enriched.contextLength, 262144);
	});
});

test("offline: withoutResolvedContextLimit no toca la red si ya hay límite", async () => {
	let calls = 0;
	await withFetchStub(async (url) => {
		calls += 1;
		throw new Error("no debió llamarse");
	}, async () => {
		const provider = { provider: "ollama", model: "x", contextLength: 4096 };
		const enriched = await withResolvedContextLimit(provider);
		assert.equal(enriched.contextLength, 4096);
		assert.equal(calls, 0);
	});
});

test("offline: no-Ollama no se enriquece (degrada a sin límite conocido)", async () => {
	let calls = 0;
	await withFetchStub(async () => {
		calls += 1;
		throw new Error("no debió llamarse para proveedores no-Ollama");
	}, async () => {
		const provider = { provider: "openai-compatible", model: "gpt-x" };
		const enriched = await withResolvedContextLimit(provider);
		assert.equal(enriched.contextLength, undefined);
		assert.equal(calls, 0);
	});
});

test("offline: askAgent publica usage.context.limit cuando conoce la ventana", async () => {
	const provider = registerScriptedAdapter("mock-ctx", [{ text: "ok" }]);
	const result = await askAgent({
		provider: { provider, contextLength: 8192 },
		messages: [{ role: "user", content: "hola" }],
		includeDiagnostics: true,
	});
	assert.equal(result.usage?.context?.limit_tokens, 8192);
	assert.ok(result.usage?.context?.used_percent > 0);
});

test("offline: el presupuesto de inyección reserva espacio para la respuesta", () => {
	const budget = resolveInjectionBudget({ contextLimit: 8192, promptTokens: 1000, ratio: 0.6 });
	// reserva 15% → libres 8192-1000-1228 ≈ 5964 → chars ≈ 5964*0.6*2
	assert.equal(budget.reserveTokens, 1229);
	assert.ok(budget.chars > 0 && budget.chars < 8192 * 2);
	const maxed = resolveInjectionBudget({ contextLimit: 1000, promptTokens: 950 });
	assert.equal(maxed.chars, 0, "sin espacio libre no hay inyección");
});

test("offline: estimateMessagesTokens es la base del auto-compact", () => {
	const tokens = estimateMessagesTokens([{ role: "user", content: "x".repeat(400) }]);
	assert.ok(tokens >= 100 && tokens <= 120, `tokens=${tokens}`);
});

test("offline: el registro de medios es por adaptador y sobreescribible", () => {
	assert.deepEqual(resolveAdapterCapabilities("ollama-native").media, ["image"]);
	const declared = resolveAdapterCapabilities({
		provider: "ollama",
		capabilities: { media: { supportedMedia: ["image", "audio"] } },
	});
	assert.equal(declared.source, "provider");
});

/* Live: datos reales de /api/tags */

test("live: /api/tags expone la ventana de contexto y capabilities del modelo", { skip: liveSkipReason(), timeout: 30_000 }, async () => {
	const models = await listOllamaModels({ baseUrl: liveOllamaBaseUrl() });
	assert.ok(models.length > 0);
	for (const model of liveModels()) {
		const found = models.find((entry) => entry.name === model || entry.model === model);
		assert.ok(found, `${model} no está instalado en Ollama`);
		assert.ok(found.contextLength > 0, `[${model}] contextLength=${found.contextLength}`);
		assert.ok(Array.isArray(found.capabilities) && found.capabilities.length > 0);
	}
});

test("live: withResolvedContextLimit devuelve la ventana REAL del modelo", { skip: liveSkipReason(), timeout: 30_000 }, async () => {
	for (const model of liveModels()) {
		const enriched = await withResolvedContextLimit({ provider: "ollama", model, baseUrl: liveOllamaBaseUrl() });
		assert.ok(
			Number(enriched.contextLength) > 0,
			`[${model}] esperaba contextLength real, obtuve ${enriched.contextLength}`,
		);
	}
});

test("objetivo: las capabilities del modelo (vision/tools/audio) deben gobernar el harness", { skip: "pendiente: consumir /api/tags capabilities (plan P2 del informe)" }, async () => {
	// Contrato objetivo: un modelo con capabilities ["vision","tools"] debe
	// aceptar imágenes y tools sin configuración extra; uno sin "vision" debe
	// degradar con aviso. Hoy el registro es estático por adaptador y las
	// capabilities reales de Ollama no se consumen en ninguna decisión.
	const models = await listOllamaModels({ baseUrl: liveOllamaBaseUrl() });
	const visionModel = models.find((m) => m.capabilities?.includes("vision"));
	assert.ok(visionModel, "se necesita un modelo con visión para este contrato");
	const supported = resolveAdapterCapabilities({ provider: "ollama", model: visionModel.name }).media;
	assert.ok(supported.includes("image"), `capabilities=${JSON.stringify(visionModel.capabilities)} pero media=${JSON.stringify(supported)}`);
});
