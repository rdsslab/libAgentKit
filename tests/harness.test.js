import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createServer } from "node:http";

import { askAgent } from "../src/agent.js";
import {
	createAIProviderAdapter,
	registerAIProviderAdapter,
	__internalIAForTests,
} from "../src/ia.js";
import { getModelConfig } from "../src/config/presets.js";
import { shouldRunPreSearch } from "../src/policies.js";
import {
	extractCodeBlock,
	extractCodeBlocks,
	detectRefusal,
} from "../src/utils/response-cleaner.js";
import { validateSyntax } from "../src/utils/syntax-validator.js";
import { ResponseCache, createCacheKey } from "../src/utils/response-cache.js";
import { suggestTimeoutMs, TimeoutPolicy } from "../src/utils/adaptive-timeout.js";
import { createModelRegistry } from "../src/utils/model-registry.js";
import { enhancedAskAgent } from "../src/utils/harness-improvements.js";
import { enriquecerMensajes, addSystemInstruction } from "../src/utils/task-enhancer.js";
import {
  detectPromptLanguage,
  getSystemPrompt,
  getDecompositionPrompt,
} from "../src/utils/system-prompts-en.js";
import { normalizeToolArguments } from "../src/utils/tool-arguments.js";
import { generateMultiFile, stripWrapperTags } from "../src/utils/multi-file-generator.js";
import {
  detectarTruncamiento,
  repararRespuesta,
  stripTrailingTopLevelCalls,
  fenceBalance as fenceBalanceRespuesta,
} from "../src/utils/response-repair.js";
import {
  aggregateRuns,
  blockForPath,
  blockTagForPath,
  blocksByLanguage,
  blocksByPath,
  debeReintentarPorTruncamiento,
  extractEmbeddedAssets,
  fenceBalance,
  firstBlock,
  isCompleteBlock,
  mergeBlocks,
  mergePathBlocks,
  missingBlockLanguages,
  missingBlockPaths,
  MULTIPAGE_BLOCKS,
  normalizeBlockKey,
  sanitizeToolName,
} from "./utils/e2e-helpers.js";
import {
  validateEmailBehavior,
  validateReadFileBehavior,
  validateLandingWiring,
  validateMultiPage,
} from "./utils/code-behavior.js";
import {
  buildDiagnostico,
  resumirDiagnostico,
} from "./utils/e2e-diagnostico.js";
import { validateSelfContainedWeb } from "../src/utils/web-self-contained.js";
import {
  shouldContinueWeb,
  createContinuationMessages,
  repairContinuationJoin,
  normalizeRoleForm,
  mergeContinuationUsage,
  continueWebAnswer,
  DEFAULT_CONTINUATION_INSTRUCTION,
} from "../src/utils/response-continuation.js";
import {
  clearRuntimeProfileDetectors,
  detectHiddenReasoning,
  probeRuntimeProfile,
  registerRuntimeProfile,
  resolveRuntimeDefaults,
  resolveRuntimeProfile,
} from "../src/utils/runtime-profile.js";
import { VALIDATOR_PRESETS, resolveValidators } from "../src/utils/validator-registry.js";

const fakeProviderNamePrefix = "test-harness-";
let fakeProviderCounter = 0;

const python3Available = (() => {
	try {
		return spawnSync("python3", ["--version"], { stdio: "ignore" }).status === 0;
	} catch {
		return false;
	}
})();

function registerFakeAdapter(run, onConfig) {
	const name = `${fakeProviderNamePrefix}${fakeProviderCounter++}`;
	registerAIProviderAdapter(name, (config) => {
		if (typeof onConfig === "function") onConfig(config);
		return { run };
	});
	return { provider: name, model: "fake-model" };
}

test("askAgent: provider.system y system de nivel superior llegan al proveedor", async () => {
	let captured = null;
	const provider = registerFakeAdapter(async ({ prompts }) => {
		captured = prompts;
		return { text: "ok" };
	});

	await askAgent({
		provider: { ...provider, system: "SYSTEM DESDE PROVIDER" },
		system: "SYSTEM SUPERIOR",
		messages: [{ role: "user", content: "hola" }],
	});

	const systems = captured.filter((m) => m.role === "system").map((m) => m.content);
	assert.equal(systems.length, 1);
	assert.match(systems[0], /SYSTEM SUPERIOR/);
	assert.match(systems[0], /SYSTEM DESDE PROVIDER/);
});

test("askAgent: mensajes system del historial se consolidan con provider.system", async () => {
	let captured = null;
	const provider = registerFakeAdapter(async ({ prompts }) => {
		captured = prompts;
		return { text: "ok" };
	});

	await askAgent({
		provider: { ...provider, system: "SYSTEM DEL PRESET" },
		history: [{ role: "system", content: "SYSTEM DEL HISTORIAL" }],
		messages: [{ role: "user", content: "hola" }],
	});

	const systems = captured.filter((m) => m.role === "system");
	assert.equal(systems.length, 1);
	assert.match(systems[0].content, /SYSTEM DEL PRESET/);
	assert.match(systems[0].content, /SYSTEM DEL HISTORIAL/);
	assert.equal(captured.filter((m) => m.role === "user").length, 1);
});

test("askAgent: provider.systemPrompt también se respeta", async () => {
	let captured = null;
	const provider = registerFakeAdapter(async ({ prompts }) => {
		captured = prompts;
		return { text: "ok" };
	});

	await askAgent({
		provider: { ...provider, systemPrompt: "SYSTEM ALIAS" },
		messages: "hola",
	});

	assert.ok(captured.some((m) => m.role === "system" && m.content === "SYSTEM ALIAS"));
});

test("presets: getModelConfig expone system en el provider", () => {
	const config = getModelConfig("qwen2.5-coder:3b", "code", { maxTokens: 128 });
	assert.equal(config.provider, "ollama");
	assert.equal(config.model, "qwen2.5-coder:3b");
	assert.equal(config.maxTokens, 128);
	assert.match(config.system, /expert programmer/i);
});

test("response-cleaner: extractCodeBlock no filtra estado entre llamadas", () => {
	const first = "Aqui:\n```python\nprint(1)\n```\nfin";
	const second = "Otro:\n```javascript\nconst x = 2;\n```\nfinal";

	assert.equal(extractCodeBlock(first), "print(1)");
	assert.equal(extractCodeBlock(second), "const x = 2;");
	assert.equal(extractCodeBlock(first), "print(1)");
});

test("response-cleaner: extractCodeBlocks devuelve todos los bloques", () => {
	const blocks = extractCodeBlocks("```html\n<h1>x</h1>\n```\n```css\nbody{}\n```");
	assert.equal(blocks.length, 2);
	assert.equal(blocks[0].language, "html");
	assert.equal(blocks[1].language, "css");
});

test("askAgent: no elimina markdown en chat por defecto", async () => {
	const answer = "React es una librería. Ejemplo:\n```js\nconst x = 1;\n```\nEs muy usada.";
	const provider = registerFakeAdapter(async () => ({ text: answer }));

	const result = await askAgent({
		provider,
		messages: "¿qué es React?",
	});

	assert.equal(result.text, answer);
});

test("askAgent: responseProcessing=true extrae código cuando se pide", async () => {
	const answer = "Aquí tienes:\n```js\nconst x = 1;\n```";
	const provider = registerFakeAdapter(async () => ({ text: answer }));

	const result = await askAgent({
		provider,
		messages: "dame código JS",
		responseProcessing: true,
	});

	assert.equal(result.text, "const x = 1;");
});

test("ia: no envía top_k, repeat_penalty ni options por el endpoint OpenAI-compatible", () => {
	const config = {
		provider: "ollama",
		model: "qwen2.5-coder:3b",
		baseUrl: "http://127.0.0.1:11434",
		top_k: 17,
		repeat_penalty: 1.4,
		num_ctx: 2048,
	};
	const adapter = createAIProviderAdapter(config);
	const request = adapter.buildCompletionRequest([{ role: "user", content: "hola" }], []);

	assert.equal("top_k" in request, false);
	assert.equal("repeat_penalty" in request, false);
	assert.equal("options" in request, false);
	assert.equal(request.top_p >= 0, true);
});

test("ia: parámetros nativos solo se envían con opt-in explícito", () => {
	const config = {
		provider: "ollama",
		model: "qwen2.5-coder:3b",
		baseUrl: "http://127.0.0.1:11434",
		top_k: 17,
		repeat_penalty: 1.4,
		num_ctx: 2048,
		sendNativeProviderParams: true,
	};
	const adapter = createAIProviderAdapter(config);
	const request = adapter.buildCompletionRequest([{ role: "user", content: "hola" }], []);

	assert.equal(request.top_k, 17);
	assert.equal(request.repeat_penalty, 1.4);
	assert.deepEqual(request.options, { num_ctx: 2048 });
});

test("askAgent: autoCompact reduce mensajes antes de llamar al proveedor", async () => {
	let captured = null;
	const provider = registerFakeAdapter(async ({ prompts }) => {
		captured = prompts;
		return { text: "resumen" };
	});

	const history = Array.from({ length: 20 }, (_, index) => ({
		role: index % 2 === 0 ? "user" : "assistant",
		content: `mensaje ${index}`.repeat(20),
	}));

	const result = await askAgent({
		provider: { ...provider, contextLength: 200 },
		messages: history,
		autoCompact: true,
		compactionThresholdPercent: 25,
		compactionKeepLastMessages: 2,
		compactionStrategy: "truncate",
		includeDiagnostics: true,
	});

	assert.equal(result.compaction.triggered, true);
	assert.ok(result.compaction.after < result.compaction.before);
	const sentNonSystem = captured.filter((m) => m.role !== "system");
	assert.ok(sentNonSystem.length <= 3);
});

test("enhancedAskAgent: idiomaSystemPrompt cambia el system prompt", async () => {
	const capturedByLanguage = {};
	for (const idioma of ["en", "es"]) {
		const provider = registerFakeAdapter(async ({ prompts }) => {
			capturedByLanguage[idioma] = prompts.find((m) => m.role === "system")?.content || "";
			return { text: "// x\nfunction f(){ return 1; }" };
		});
		await enhancedAskAgent({
			provider,
			messages: [{ role: "user", content: "genera código" }],
			taskType: "code",
			lenguaje: "javascript",
			idiomaSystemPrompt: idioma,
		});
	}

	assert.match(capturedByLanguage.en, /STRICT RULES/);
	assert.match(capturedByLanguage.es, /REGLAS ESTRICTAS/);
});

test("getDecompositionPrompt: el plan por defecto es interno y respeta maxSteps", () => {
	const internal = getDecompositionPrompt("en", { maxSteps: 5 });
	assert.match(internal, /TASK DECOMPOSITION PROTOCOL \(internal\)/);
	assert.match(internal, /at most 5 small steps/);
	assert.match(internal, /Keep this plan internal/);

	const visible = getDecompositionPrompt("es", { visible: true, maxSteps: 3 });
	assert.match(visible, /máximo de 3 pasos/);
	assert.match(visible, /Devuelve el plan numerado/);

	assert.equal(getDecompositionPrompt("en", { template: "CUSTOM PLAN" }), "CUSTOM PLAN");
});

test("addSystemInstruction: fusiona el system prompt sin duplicarlo", () => {
	const messages = [
		{ role: "system", content: "BASE" },
		{ role: "user", content: "hola" },
	];
	const enriquecidos = addSystemInstruction(messages, "STEP PROTOCOL");

	assert.equal(enriquecidos.length, 2);
	assert.match(enriquecidos[0].content, /BASE\n\nSTEP PROTOCOL/);
	assert.deepEqual(addSystemInstruction(enriquecidos, "STEP PROTOCOL"), enriquecidos);
});

test("enhancedAskAgent: decomposeIntoTasks inyecta el plan interno", async () => {
	let systemPrompt = "";
	const provider = registerFakeAdapter(async ({ prompts }) => {
		systemPrompt = prompts.find((m) => m.role === "system")?.content || "";
		return { text: "ok" };
	});

	const result = await enhancedAskAgent({
		provider,
		messages: [{ role: "user", content: "analyze this" }],
		taskType: "reasoning",
		idiomaSystemPrompt: "en",
		decomposeIntoTasks: true,
		maxSteps: 4,
	});

	assert.match(systemPrompt, /TASK DECOMPOSITION PROTOCOL \(internal\)/);
	assert.match(systemPrompt, /at most 4 small steps/);
	assert.ok(result.mejorasAplicadas.includes("step_decomposition_internal"));
	assert.equal(result.stepDecomposition.enabled, true);
	assert.equal(result.stepDecomposition.maxSteps, 4);
	assert.equal(result.stepDecomposition.templateId, "default");
});

test("enhancedAskAgent: stepTemplate es inyectable", async () => {
	let systemPrompt = "";
	const provider = registerFakeAdapter(async ({ prompts }) => {
		systemPrompt = prompts.find((m) => m.role === "system")?.content || "";
		return { text: "ok" };
	});

	const result = await enhancedAskAgent({
		provider,
		messages: [{ role: "user", content: "hola" }],
		taskType: "chat",
		idiomaSystemPrompt: "en",
		decomposeIntoTasks: true,
		showSteps: true,
		maxSteps: 6,
		stepTemplate: ({ language, taskType, showSteps, maxSteps }) => (
			`CUSTOM ${language} ${taskType} ${showSteps} ${maxSteps}`
		),
		stepTemplateId: "inline-v1",
	});

	assert.equal(systemPrompt, "CUSTOM en chat true 6");
	assert.ok(result.mejorasAplicadas.includes("step_decomposition_visible"));
	assert.equal(result.stepDecomposition.templateId, "inline-v1");
});

test("enhancedAskAgent: autoCorrect reintenta cuando la validación falla", async () => {
	let calls = 0;
	const provider = registerFakeAdapter(async () => {
		calls += 1;
		if (calls === 1) return { text: "const x = 1;" };
		return { text: "// comentario\nfunction sumar(a, b) { return a + b; }" };
	});

	const result = await enhancedAskAgent({
		provider,
		messages: [{ role: "user", content: "genera una función" }],
		taskType: "code",
		lenguaje: "javascript",
		autoCorrect: true,
		maxCorrectionAttempts: 1,
	});

	assert.equal(result.intentos, 2);
	assert.match(result.text, /function sumar/);
	assert.ok(result.mejorasAplicadas.some((item) => item.startsWith("correccion_")));
});

test("syntax-validator: valida JavaScript real", async () => {
	const valid = await validateSyntax("const x = 1; console.log(x);", "javascript");
	const invalid = await validateSyntax("const x = ;", "javascript");

	assert.equal(valid.valid, true);
	assert.equal(invalid.valid, false);
	assert.ok(invalid.error);
});

test(
	"syntax-validator: valida Python real cuando python3 está disponible",
	{ skip: !python3Available },
	async () => {
		const valid = await validateSyntax("def sumar(a, b):\n    return a + b\n", "python");
		const invalid = await validateSyntax("def sumar(a, b)\n    return a + b\n", "python");

		assert.equal(valid.supported, true);
		assert.equal(valid.valid, true);
		assert.equal(invalid.valid, false);
		assert.ok(invalid.error);
	},
);

test("response-cache: devuelve el mismo valor y expone estadísticas", () => {
	const cache = new ResponseCache({ maxEntries: 2, ttlMs: 1000 });
	const key = "test-key";
	cache.set(key, { text: "hola" });

	assert.deepEqual(cache.get(key), { text: "hola" });
	assert.equal(cache.stats().hits, 1);
	assert.equal(cache.stats().size, 1);
});

test("adaptive-timeout: crece con observaciones y respeta límites", () => {
	const base = suggestTimeoutMs({ maxTokens: 100, tokensPerSecond: 10, minMs: 5000, maxMs: 60000 });
	const slow = suggestTimeoutMs({ observedMs: 20000, maxTokens: 100, tokensPerSecond: 10, minMs: 5000, maxMs: 60000 });
	const capped = suggestTimeoutMs({ observedMs: 200000, maxTokens: 100, tokensPerSecond: 10, minMs: 5000, maxMs: 60000 });

	assert.ok(slow > base);
	assert.equal(capped, 60000);
});

test("model-registry: recomienda modelos según entorno y tarea", () => {
	const registry = createModelRegistry();
	const webLocal = registry.recommend({ taskType: "web", environment: "local" });
	const codeRemote = registry.recommend({ taskType: "code", environment: "remote" });

	assert.equal(webLocal[0].model, "lfm3-omni:2b");
	assert.equal(codeRemote[0].model, "qwen2.5-coder:3b");
});

test("adaptive-timeout: las muestras no se comparten entre tareas", () => {
	const policy = new TimeoutPolicy({ minMs: 1000, maxMs: 100000, factor: 1.6 });
	policy.record("modelo", 1000, 0, "chat");
	policy.record("modelo", 100000, 0, "tools");
	policy.record("modelo", 300000, 0, "web-complex");

	const chat = policy.get("modelo", { maxTokens: 512, taskType: "chat" });
	const tools = policy.get("modelo", { maxTokens: 512, taskType: "tools" });
	assert.equal(chat, 6600);
	assert.equal(tools, 100000);
	assert.equal(policy.get("modelo", { taskType: "web-complex", maxMs: 420000 }), 420000);
	assert.equal(policy.get("modelo", { taskType: "web-complex" }), 100000);
});

test("response-cleaner: extrae el bloque del idioma pedido aunque haya otros antes", () => {
	const respuesta = [
		"```html\n<h1>hola</h1>\n```",
		"```css\nbody { color: red; }\n```",
		"```js\nconst x = 1;\n```",
	].join("\n");

	assert.equal(extractCodeBlock(respuesta, "javascript"), "const x = 1;");
	assert.equal(extractCodeBlock(respuesta, "js"), "const x = 1;");
	assert.equal(extractCodeBlock(respuesta, "html"), "<h1>hola</h1>");
	assert.equal(extractCodeBlock("```js\nconst y = 2;\n```", "javascript"), "const y = 2;");
});

test("response-cleaner: un comentario que empieza con 'No puedo' no es rechazo", () => {
	const codigo = "// No puedo creer que esto funcione\nconst x = 1;";
	assert.equal(detectRefusal(codigo, "js").refused, false);
	assert.equal(detectRefusal("No puedo generar el código", "js").refused, true);
});

test("system-prompts: alias js/html/css usan el prompt de code/web", () => {
	assert.match(getSystemPrompt("js", "en"), /expert programmer/);
	assert.match(getSystemPrompt("html", "en"), /web developer/);
	assert.match(getSystemPrompt("css", "es"), /desarrollador web experto/);
});

test("task-enhancer: conserva un system existente y añade reglas y few-shot sin duplicar", () => {
	const mensajes = [
		{ role: "system", content: "REGLAS PROPIAS DEL LLAMADOR" },
		{ role: "user", content: "genera código" },
	];
	const enriquecidos = enriquecerMensajes(mensajes, "code", "javascript", "en");
	const systems = enriquecidos.filter((m) => m.role === "system");

	assert.equal(systems.length, 1);
	assert.match(systems[0].content, /REGLAS PROPIAS DEL LLAMADOR/);
	assert.match(systems[0].content, /STRICT RULES/);
	assert.match(systems[0].content, /EXAMPLE OF EXPECTED OUTPUT/);
	assert.deepEqual(mensajes[0], { role: "system", content: "REGLAS PROPIAS DEL LLAMADOR" });
});

test("enhancedAskAgent: descarta un reintento que empeora la puntuación", async () => {
	let calls = 0;
	const provider = registerFakeAdapter(async () => {
		calls += 1;
		if (calls === 1) return { text: "// TODO: implementar\nfunction sumar(a, b) { return a + b; }" };
		return { text: "const x = 1;" };
	});

	const result = await enhancedAskAgent({
		provider: { ...provider, temperature: 0.8, seed: 42 },
		messages: [{ role: "user", content: "genera una función" }],
		taskType: "code",
		lenguaje: "javascript",
		autoCorrect: true,
		umbralPuntuacion: 100,
		maxCorrectionAttempts: 1,
	});

	assert.equal(result.intentos, 2);
	assert.match(result.text, /function sumar/);
	assert.ok(result.mejorasAplicadas.some((item) => item.startsWith("reintento_descartado")));
});

test("enhancedAskAgent: el reintento baja temperatura y elimina la semilla fija", async () => {
	let llamadas = 0;
	let configuracionRetry = null;
	const provider = registerFakeAdapter(
		async () => {
			llamadas += 1;
			if (llamadas === 1) return { text: "const x = 1;" };
			return { text: "// ok\nfunction sumar(a, b) { return a + b; }" };
		},
		(config) => {
			if (llamadas >= 1) configuracionRetry = config;
		},
	);

	await enhancedAskAgent({
		provider: { ...provider, temperature: 0.8, seed: 123 },
		messages: [{ role: "user", content: "genera una función" }],
		taskType: "code",
		lenguaje: "javascript",
		autoCorrect: true,
		maxCorrectionAttempts: 1,
	});

	assert.equal(configuracionRetry.temperature, 0.4);
	assert.equal("seed" in configuracionRetry, false);
});

test("system-prompts: detecta el idioma del prompt sin forzar un cambio", () => {
	assert.equal(detectPromptLanguage("Escribe una función isValidEmail en JavaScript. Devuelve solo el código."), "es");
	assert.equal(detectPromptLanguage("Create a responsive landing page. Return only the code."), "en");
	assert.equal(detectPromptLanguage(""), null);
});

test("enhancedAskAgent: idioma 'auto' usa español con prompts en español", async () => {
	let systemEnviado = "";
	const provider = registerFakeAdapter(async ({ prompts }) => {
		systemEnviado = prompts.find((m) => m.role === "system")?.content || "";
		return { text: "// ok\nfunction sumar(a, b) { return a + b; }" };
	});

	const resultado = await enhancedAskAgent({
		provider,
		messages: [{ role: "user", content: "Escribe una función en JavaScript" }],
		taskType: "code",
		lenguaje: "javascript",
	});

	assert.match(systemEnviado, /REGLAS ESTRICTAS/);
	assert.equal(resultado.diagnosticos.idiomaEfectivo, "es");
});

test("enhancedAskAgent: la validación funcional dispara y reporta el reintento", async () => {
	let llamada = 0;
	const provider = registerFakeAdapter(async () => {
		llamada += 1;
		return llamada === 1
			? { text: "function isValidEmail(){ return true; }" }
			: { text: "function isValidEmail(email){ return /^[^@\\s]+@[^@\\s]+\\.[^@\\s]+$/.test(email); }" };
	});
	const puntuaciones = [];
	const validarComportamiento = ({ texto }) => {
		const puntuacion = texto.includes("return true;") ? 17 : 100;
		puntuaciones.push(puntuacion);
		return {
			soportado: true,
			ok: puntuacion === 100,
			puntuacion,
			casos: puntuacion === 100
				? []
				: [{ name: "email_invalido", passed: false, detail: "devolvió true" }],
		};
	};

	const resultado = await enhancedAskAgent({
		provider,
		messages: [{ role: "user", content: "Escribe isValidEmail en JavaScript" }],
		taskType: "code",
		lenguaje: "javascript",
		autoCorrect: true,
		maxCorrectionAttempts: 1,
		validarComportamiento,
	});

	assert.equal(resultado.intentos, 2);
	assert.deepEqual(puntuaciones, [17, 100]);
	assert.equal(resultado.comportamiento.puntuacion, 100);
	assert.ok(resultado.mejorasAplicadas.some((item) => item.startsWith("correccion_")));
});

test("enhancedAskAgent: el retry conserva un resumen de las herramientas ejecutadas", async () => {
	let llamada = 0;
	let promptsRetry = null;
	const provider = registerFakeAdapter(async ({ prompts }) => {
		llamada += 1;
		if (llamada === 1) {
			return {
				text: "const x = 1;",
				toolExecutions: [{ toolName: "web_search", isError: false, textResult: '{"ok":true,"results":[{"title":"Fuente"}]}' }],
				webResults: [{ title: "Fuente", url: "https://ejemplo.test", snippet: "texto de prueba" }],
			};
		}
		promptsRetry = prompts;
		return { text: "// ok\nfunction sumar(a, b) { return a + b; }" };
	});

	await enhancedAskAgent({
		provider,
		messages: [{ role: "user", content: "genera una función" }],
		taskType: "code",
		lenguaje: "javascript",
		autoCorrect: true,
		maxCorrectionAttempts: 1,
	});

	const contenido = (promptsRetry || [])
		.filter((mensaje) => mensaje.role === "user")
		.map((mensaje) => mensaje.content)
		.join("\n");
	assert.match(contenido, /ALREADY-EXECUTED TOOL CONTEXT/);
	assert.match(contenido, /TOOL web_search/);
	assert.match(contenido, /WEB: Fuente/);
});

test("tool-arguments: desenvuelve envoltorios anidados del schema", () => {
	const normalizado = normalizeToolArguments({
		query: { type: "string", description: "consulta", value: { type: "string", value: "clima Quito" } },
		opciones: [{ label: "Sí", value: "yes" }],
		numero: 7,
	});

	assert.equal(normalizado.query, "clima Quito");
	assert.deepEqual(normalizado.opciones, [{ label: "Sí", value: "yes" }]);
	assert.equal(normalizado.numero, 7);
});

test("response-cache: la clave ignora secretos y distingue parámetros de calidad", () => {
	const opciones = {
		provider: { provider: "ollama", model: "fake", apiKey: "super-secreto" },
		messages: [{ role: "user", content: "hola" }],
		umbralPuntuacion: 70,
	};
	const clave = createCacheKey(opciones);

	assert.equal(clave.includes("super-secreto"), false);
	assert.notEqual(clave, createCacheKey({ ...opciones, umbralPuntuacion: 90 }));
	assert.notEqual(clave, createCacheKey({ ...opciones, validarSintaxis: true }));
	assert.notEqual(clave, createCacheKey({ ...opciones, decomposeIntoTasks: true }));
	assert.notEqual(
		createCacheKey({ ...opciones, decomposeIntoTasks: true, maxSteps: 4 }),
		createCacheKey({ ...opciones, decomposeIntoTasks: true, maxSteps: 8 }),
	);
});

test("response-cache: la clave distingue el hook de validación funcional", () => {
	function validarEmail() {}
	const opciones = {
		messages: [{ role: "user", content: "hola" }],
		validarComportamiento: validarEmail,
		validarComportamientoId: "email-v1",
	};
	const clave = createCacheKey(opciones);

	assert.equal(clave.includes("validarEmail"), false);
	assert.notEqual(clave, createCacheKey({ ...opciones, validarComportamientoId: "email-v2" }));
});

test("e2e-helpers: detecta bloques faltantes y fusiona respuestas parciales", () => {
	const parcial = "```html\n<!DOCTYPE html><html><body></body></html>\n```\n```css\nbody{color:red}\n```";
	const faltantes = missingBlockLanguages(parcial, { embedded: {} });
	const fusionados = mergeBlocks(parcial, "```js\ndocument.addEventListener('DOMContentLoaded', () => {});\n```");

	assert.deepEqual(faltantes, ["js"]);
	assert.ok(fusionados.html);
	assert.ok(fusionados.css);
	assert.match(fusionados.js, /DOMContentLoaded/);
});

test("e2e-helpers: una continuación completa reemplaza el bloque truncado", () => {
  const truncado = "```html\n<!DOCTYPE html><html><body><style>body{color:red}\n```";
  const completo = "```html\n<!DOCTYPE html><html><body></body></html>\n```";
  const cssTruncado = "```css\nbody { color: red;\n```";
  const cssCompleto = "```css\nbody { color: red; }\n```";

  const fusionados = mergeBlocks(truncado, completo, cssTruncado, cssCompleto);
  assert.match(fusionados.html, /<\/html>/);
  assert.match(fusionados.css, /color: red; \}/);
});

test("e2e-helpers: alias de bloques se agrupan bajo claves canónicas", () => {
	const respuesta = [
		"```html\n<!DOCTYPE html><html></html>\n```",
		"```css\nbody { color: red; }\n```",
		"```js\nconst x = 1;\n```",
	].join("\n");

	assert.equal(normalizeBlockKey("javascript"), "js");
	assert.equal(normalizeBlockKey("htm"), "html");
	assert.deepEqual(Object.keys(blocksByLanguage(respuesta)), ["html", "css", "js"]);
	assert.equal(firstBlock(respuesta, "js"), "const x = 1;");
	assert.equal(firstBlock(respuesta, "javascript"), "const x = 1;");
	assert.equal(sanitizeToolName("Get-Local.IP"), "get_local_ip");
});

test("e2e-helpers: firstBlock no puntúa un bloque de otro idioma", () => {
  const html = "```html\n<html></html>\n```";
  assert.equal(firstBlock(html, "javascript"), "");
  assert.equal(firstBlock(html, "html"), "<html></html>");
  assert.equal(firstBlock("const x = 1;", "javascript"), "const x = 1;");
});

test("e2e-helpers: isCompleteBlock ignora llaves en literales y comentarios", () => {
  assert.equal(isCompleteBlock("js", "const s = '{'; // }\nfunction f() { return s; }"), true);
  assert.equal(isCompleteBlock("js", "function f() { return '{';"), false);
  assert.equal(isCompleteBlock("css", "body { content: '}'; }"), true);
  assert.equal(isCompleteBlock("html", "<html><body></body></html>"), true);
  assert.equal(isCompleteBlock("html", "<html><body>"), false);
});

test("e2e-helpers: rescata CSS y JS incrustados aunque estén truncados", () => {
  const completo = extractEmbeddedAssets(
    "<style>body { color: red; }</style><script>const x = 1;</script>",
  );
  assert.equal(completo.css, "body { color: red; }");
  assert.equal(completo.js, "const x = 1;");
  assert.equal(completo.cssTruncado, false);
  assert.equal(completo.jsTruncado, false);

  const truncado = extractEmbeddedAssets(
    "<style>body { color: red; }</style><script>function f() { return /[a-z]/",
  );
  assert.equal(truncado.cssTruncado, false);
  assert.equal(truncado.jsTruncado, true);
  assert.match(truncado.js, /return \/\[a-z\]/);
  const html = "```html\n<!DOCTYPE html><html><body></body></html>\n```";
  assert.deepEqual(missingBlockLanguages(html, { embedded: truncado }), []);
});

test("e2e-helpers: el reintento por truncamiento es acotado y solo en el primer intento", () => {
  assert.equal(debeReintentarPorTruncamiento({
    habilitado: true, senales: ["llaves_sin_cerrar"], maxTokens: 700,
  }), 1400);
  assert.equal(debeReintentarPorTruncamiento({
    habilitado: true, senales: ["llaves_sin_cerrar"], maxTokens: 7000, tope: 8192,
  }), 8192);
  assert.equal(debeReintentarPorTruncamiento({
    habilitado: true, senales: ["llaves_sin_cerrar"], maxTokens: 9000, tope: 8192,
  }), null);
  assert.equal(debeReintentarPorTruncamiento({
    habilitado: true, intento: 1, senales: ["llaves_sin_cerrar"], maxTokens: 700,
  }), null);
  assert.equal(debeReintentarPorTruncamiento({
    habilitado: true, senales: [], maxTokens: 700,
  }), null);
  assert.equal(debeReintentarPorTruncamiento({
    habilitado: false, senales: ["llaves_sin_cerrar"], maxTokens: 700,
  }), null);
});

test("e2e-diagnostico: distingue herramientas no llamadas de herramientas no ofrecidas", () => {
  const hallazgos = buildDiagnostico({
    p02: {
      ip: { exito: false, herramientaLlamada: false, toolsOfrecidos: ["get_local_ip"] },
      web: { exito: false, herramientaLlamada: false, toolsOfrecidos: [] },
    },
  });
  const ip = hallazgos.find((item) => item.sub === "ip");
  const web = hallazgos.find((item) => item.sub === "web");

  assert.equal(ip.clasificacion, "modelo");
  assert.equal(ip.senal, "sin_tool_calls");
  assert.equal(web.clasificacion, "harness");
  assert.equal(web.senal, "sin_herramientas");
});

test("e2e-diagnostico: separa truncamiento del modelo y reparación del harness", () => {
  const hallazgos = buildDiagnostico({
    p05: {
      salidas: {
        javascript: {
          reparaciones: ["ejemplos_eliminados:24"],
          senalesTruncamiento: ["ejemplos_recortados", "llaves_sin_cerrar"],
          calidad: { sintaxis: { valida: false }, funcional: { casos: [{ name: "ejecucion", passed: false }] } },
        },
      },
    },
  });
  const resumen = resumirDiagnostico(hallazgos);

  assert.deepEqual(hallazgos.map((item) => [item.tipo, item.clasificacion, item.senal]), [
    ["accion", "harness", "ejemplos_eliminados"],
    ["fallo", "modelo", "truncamiento"],
  ]);
  assert.deepEqual(resumen, { total: 2, fallos: 1, acciones: 1, modelo: 1, harness: 0 });
});

test("e2e-diagnostico: clasifica el JS rescatado y el enlace ausente en P06", () => {
  const hallazgos = buildDiagnostico({
    p06: {
      codigo: { html: "<html></html>", js: "function f() { return 1; }" },
      archivosEvaluados: { jsIncrustado: true, jsTruncado: true },
      funcional: { casos: [
        { name: "enlaza_js", passed: false, detail: "" },
        { name: "js_referencia_dom", passed: true, detail: "" },
      ] },
    },
  });
  const porSenal = Object.fromEntries(hallazgos.map((item) => [item.senal, item]));

  assert.equal(porSenal.js_truncado.clasificacion, "modelo");
  assert.equal(porSenal.js_incrustado_truncado.clasificacion, "harness");
  assert.equal(porSenal.sin_enlace_js.clasificacion, "modelo");
  assert.equal(hallazgos.some((item) => item.check === "js_referencia_dom"), false);
});

test("e2e-helpers: aggregateRuns da mediana, mayoría y rango", () => {
  const corridas = [
    { exito: true, duracionMs: 1000, anidado: { ok: true } },
    { exito: true, duracionMs: 3000, anidado: { ok: false } },
    { exito: false, duracionMs: 2000, anidado: { ok: true } },
  ];
  const agregado = aggregateRuns(corridas);
  assert.equal(agregado.repeticiones, 3);
  assert.equal(agregado.duracionMs, 2000);
  assert.equal(agregado.exito, true);
  assert.equal(agregado.anidado.ok, true);
  assert.deepEqual(agregado.rangos.duracionMs, { min: 1000, max: 3000 });
  assert.deepEqual(agregado.valoresCrudos.exito, [true, true, false]);
});

test("code-behavior: ejecuta isValidEmail contra casos reales", () => {
	const correcto = String.raw`function isValidEmail(email) {
  const regex = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
  return regex.test(email);
}`;
	const bueno = validateEmailBehavior(correcto);
	assert.equal(bueno.soportado, true);
	assert.equal(bueno.ok, true);
	assert.equal(bueno.puntuacion, 100);

	const malo = validateEmailBehavior("function isValidEmail(email) { return true; }");
	assert.equal(malo.ok, false);
	assert.equal(malo.puntuacion < 100, true);
	assert.equal(malo.casos.some((caso) => caso.name === "sin_arroba" && !caso.passed), true);
});

test("code-behavior: ejecuta leer_archivo con archivo existente y ausente", () => {
	const correcto = `def leer_archivo(ruta):
    try:
        with open(ruta, encoding="utf-8") as archivo:
            return archivo.read()
    except Exception as error:
        return "Error: " + str(error)
`;
	const bueno = validateReadFileBehavior(correcto);
	assert.equal(bueno.ok, true, JSON.stringify(bueno.casos));
	assert.equal(bueno.puntuacion, 100);

	const malo = validateReadFileBehavior("def leer_archivo(ruta):\n    return open(ruta).read()\n");
	assert.equal(malo.ok, false);
	assert.equal(malo.casos.some((caso) => caso.name === "archivo_ausente" && !caso.passed), true);
});

test("code-behavior: acepta leer_archivo que devuelve una lista de líneas", () => {
	const correcto = `def leer_archivo(ruta):
    try:
        with open(ruta, encoding="utf-8") as archivo:
            return archivo.readlines()
    except Exception as error:
        return ["Error: " + str(error)]
`;
	const bueno = validateReadFileBehavior(correcto);
	assert.equal(bueno.soportado, true);
	assert.equal(bueno.ok, true, JSON.stringify(bueno.casos));
});

test("code-behavior: detecta JS que no engancha con el HTML generado", () => {
	const html = '<form id="formulario"><input id="nombre"></form><link href="style.css"><script src="script.js"></script>';
	const js = "document.getElementById('otro_id'); addEventListener('submit', function (e) { e.preventDefault(); });";
	const resultado = validateLandingWiring({ html, css: "body { color: red; }", js });
	assert.equal(resultado.ok, false);
	const coincide = resultado.casos.find((caso) => caso.name === "selectores_coinciden");
	assert.equal(coincide.passed, false);
	assert.match(coincide.detail, /id:otro_id/);
});

test("code-behavior: acepta selectores por etiqueta, clase y atributo", () => {
	const html = '<form class="contacto" data-form><input name="email" type="email"></form>'
		+ '<link href="style.css"><script src="script.js"></script>';
	const js = [
		"const form = document.querySelector('form');",
		"document.querySelector('.contacto');",
		"document.querySelector('[data-form]');",
		"form.addEventListener('submit', function (e) { e.preventDefault(); });",
	].join("\n");
	const css = "body { color: red; }";
	const resultado = validateLandingWiring({ html, css, js });
	assert.equal(resultado.ok, true, JSON.stringify(resultado.casos));
	const referencia = resultado.casos.find((caso) => caso.name === "js_referencia_dom");
	assert.equal(referencia.passed, true);
	assert.match(referencia.detail, /selectores referenciados/);
});

test("multi-file: quita envoltorios <style>/<script> del CSS/JS generado", () => {
	assert.equal(stripWrapperTags("css", "<style>\nbody { color: red; }\n</style>"), "body { color: red; }");
	assert.equal(stripWrapperTags("javascript", "<script>\nconst x = 1;\n</script>"), "const x = 1;");
	assert.equal(stripWrapperTags("css", "body { color: red; }"), "body { color: red; }");
});

test("multi-file: divide la landing en tres llamadas y reúne los bloques", async () => {
	const prompts = [];
	const provider = registerFakeAdapter(async ({ prompts: mensajes } = {}) => {
		prompts.push(mensajes);
		const ultimo = mensajes[mensajes.length - 1]?.content || "";
		if (ultimo.includes("index.html")) return { text: "<!DOCTYPE html><html></html>" };
		if (ultimo.includes("style.css")) return { text: "body { color: red; }" };
		return { text: "addEventListener('click', () => {});" };
	});

	const resultado = await generateMultiFile({
		provider,
		brief: "Landing para una clínica veterinaria",
	});

	assert.equal(resultado.ok, true);
	assert.deepEqual(Object.keys(resultado.files), ["html", "css", "js"]);
	assert.equal(prompts.length, 3);
	assert.match(prompts[0][prompts[0].length - 1].content, /ONLY the contents of index\.html/);
	assert.match(resultado.text, /```html/);
	assert.match(resultado.text, /```css/);
	assert.match(resultado.text, /```javascript/);
});

test("multi-file: parallel=true solapa llamadas con tope de concurrencia", async () => {
	const files = ["a", "b", "c", "d"].map((key) => ({
		key,
		language: "javascript",
		instruction: `archivo ${key}`,
	}));
	let activas = 0;
	let maxActivas = 0;
	const ask = async ({ messages }) => {
		activas += 1;
		maxActivas = Math.max(maxActivas, activas);
		await new Promise((resolve) => setTimeout(resolve, 5));
		activas -= 1;
		return { text: `const x = ${messages[0].content.length};` };
	};

	await generateMultiFile({ provider: { provider: "fake" }, brief: "prueba", files, ask });
	assert.equal(maxActivas, 1);

	maxActivas = 0;
	const paralelo = await generateMultiFile({
		provider: { provider: "fake" },
		brief: "prueba",
		files,
		parallel: true,
		concurrency: 2,
		ask,
	});
	assert.equal(maxActivas, 2);
	assert.equal(paralelo.ok, true);
	assert.deepEqual(Object.keys(paralelo.files), ["a", "b", "c", "d"]);
});

test("policies: preSearch respeta la capacidad web del host", () => {
	const prompt = "Busca en internet la capital de Ecuador";

	assert.equal(shouldRunPreSearch({ preSearch: "auto", lastUserText: prompt }), true);
	assert.equal(shouldRunPreSearch({ preSearch: "auto", lastUserText: prompt, webAllowed: false }), false);
	assert.equal(shouldRunPreSearch({ preSearch: "always", lastUserText: prompt, webAllowed: false }), false);
	assert.equal(shouldRunPreSearch({ preSearch: false, lastUserText: prompt }), false);
});

test("askAgent: capabilities.mcp={enabled:false} evita conectar servidores", async () => {
	const provider = registerFakeAdapter(async () => ({ text: "ok" }));
	const resultado = await askAgent({
		provider,
		messages: [{ role: "user", content: "hola" }],
		capabilities: { mcp: { enabled: false } },
		mcpServers: [{ name: "bogus", transport: "stdio", command: "no-existe-este-binario" }],
	});

	assert.equal(resultado.text, "ok");
});

test("ia: normaliza argumentos de tool con envoltorio de schema", async () => {
	let ejecucion = null;
	const provider = registerFakeAdapter(async ({ runtime }) => {
		ejecucion = await runtime.executeToolCalls([{
			name: "eco",
			arguments: {
				texto: {
					type: "string",
					description: "Texto a repetir",
					value: "hola herramienta",
				},
			},
		}]);
		return { text: "listo" };
	});

	await askAgent({
		provider,
		messages: [{ role: "user", content: "prueba" }],
		tools: { eco: true },
		toolHandlers: {
			eco: {
				description: "Repite el texto recibido.",
				inputSchema: {
					type: "object",
					properties: { texto: { type: "string" } },
					required: ["texto"],
				},
				handler: async (args) => ({ ok: true, texto: args.texto }),
			},
		},
	});

	assert.equal(ejecucion?.[0]?.isError, false);
	assert.equal(ejecucion?.[0]?.rawResult?.texto, "hola herramienta");
});

test("ia: ollama-native usa /api/chat con num_ctx real y ejecuta tools", async () => {
	const solicitudes = [];
	const server = createServer((req, res) => {
		let raw = "";
		req.on("data", (chunk) => { raw += chunk; });
		req.on("end", () => {
			// La detección de capacidades (H14) pregunta /api/tags; el mock la
			// atiende para no romper el flujo /api/chat que este test verifica.
			if (req.url === "/api/tags") {
				res.writeHead(200, { "Content-Type": "application/json" });
				res.end(JSON.stringify({ models: [{ name: "fake", model: "fake", details: { context_length: 4096 }, capabilities: ["completion", "tools"] }] }));
				return;
			}
			const cuerpo = JSON.parse(raw);
			solicitudes.push({ url: req.url, cuerpo });
			const respuesta = solicitudes.length === 1
				? {
					model: "fake",
					message: {
						role: "assistant",
						content: "",
						tool_calls: [{ function: { name: "eco", arguments: { texto: "hola" } } }],
					},
					prompt_eval_count: 10,
					eval_count: 2,
				}
				: {
					model: "fake",
					message: { role: "assistant", content: "La capital es Quito" },
					prompt_eval_count: 12,
					eval_count: 3,
				};
			res.writeHead(200, { "Content-Type": "application/json" });
			res.end(JSON.stringify(respuesta));
		});
	});
	await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
	const { port } = server.address();

	try {
		const resultado = await askAgent({
			provider: {
				provider: "ollama-native",
				model: "fake",
				baseUrl: `http://127.0.0.1:${port}`,
				num_ctx: 4096,
				top_k: 17,
				repeat_penalty: 1.2,
				temperature: 0.2,
				num_predict: 100,
				think: false,
				responseTimeout: 10000,
			},
			messages: [{ role: "user", content: "di hola" }],
			tools: { eco: true },
			toolHandlers: {
				eco: {
					description: "Repite el texto recibido.",
					inputSchema: { type: "object", properties: { texto: { type: "string" } } },
					handler: async (args) => ({ ok: true, texto: args.texto }),
				},
			},
			preSearch: false,
			capabilities: { web: false, mcp: false },
		});

		assert.match(resultado.text, /Quito/);
		assert.equal(solicitudes.length, 2, "dos llamadas a /api/chat (los /api/tags no cuentan)");
		assert.equal(solicitudes[0].url, "/api/chat");
		assert.equal(solicitudes[0].cuerpo.options.num_ctx, 4096);
		assert.equal(solicitudes[0].cuerpo.options.top_k, 17);
		assert.equal(solicitudes[0].cuerpo.options.repeat_penalty, 1.2);
		assert.equal(solicitudes[0].cuerpo.options.num_predict, 100);
		assert.equal(solicitudes[0].cuerpo.think, false);
		assert.equal(solicitudes[1].cuerpo.messages.some((mensaje) => mensaje.role === "tool"), true);
		assert.equal(solicitudes[1].cuerpo.messages.some((mensaje) => mensaje.tool_name === "eco"), true);
	} finally {
		await new Promise((resolve) => server.close(resolve));
	}
});

const MULTIPAGE_RESPUESTA = [
  '```html-index',
  '<!-- index.html -->',
  '<!DOCTYPE html><html><body data-page="index">inicio</body></html>',
  '```',
  '```html-servicios',
  '<!-- servicios.html -->',
  '<!DOCTYPE html><html><body data-page="servicios">servicios</body></html>',
  '```',
  '```html-precios',
  '<!-- precios.html -->',
  '<!DOCTYPE html><html><body data-page="precios">precios</body></html>',
  '```',
  '```html-contacto',
  '<!-- contacto.html -->',
  '<!DOCTYPE html><html><body data-page="contacto">contacto</body></html>',
  '```',
  '```css',
  '/* style.css */',
  ':root { --tinta: #1B1A17; }',
  '```',
  '```js',
  '// script.js',
  " document.querySelector('[data-nav-toggle]');",
  '```',
].join("\n");

test("e2e-helpers: blocksByPath conserva las cuatro páginas y limpia el comentario", () => {
  const bloques = blocksByPath(MULTIPAGE_RESPUESTA);
  assert.deepEqual(Object.keys(bloques), Object.values(MULTIPAGE_BLOCKS));
  assert.match(bloques["index.html"], /^<!DOCTYPE html>/);
  assert.doesNotMatch(bloques["index.html"], /<!-- index.html -->/);
  assert.equal(blockTagForPath("precios.html"), "html-precios");
  assert.equal(blockTagForPath("script.js"), "js");
});

test("e2e-helpers: blockForPath rechaza fences sin cerrar y acepta etiquetas genéricas", () => {
  assert.equal(fenceBalance("```html-index\nabierto"), 1);
  assert.equal(fenceBalance("```html-index\ncerrado\n```"), 2);
  const truncado = "```html-index\n<!-- index.html -->\n<!DOCTYPE html><html></html>";
  assert.deepEqual(blockForPath(truncado, "index.html"), { code: null, completo: false, fuente: null });
  const generico = "```html\n<!DOCTYPE html><html><body>x</body></html>\n```";
  const extraido = blockForPath(generico, "index.html");
  assert.equal(extraido.completo, true);
  assert.equal(extraido.fuente, "tipo");
  assert.match(extraido.code, /^<!DOCTYPE html>/);
});

test("e2e-helpers: missingBlockPaths y mergePathBlocks reparan bloques sueltos", () => {
  assert.deepEqual(missingBlockPaths(MULTIPAGE_RESPUESTA), []);
  const incompleto = MULTIPAGE_RESPUESTA.split("```js")[0];
  assert.deepEqual(missingBlockPaths(incompleto), ["script.js"]);
  const reparado = mergePathBlocks(incompleto, '```js\n// script.js\nconst theme = 1;\n```');
  assert.match(reparado["script.js"], /const theme = 1/);
  assert.equal(Object.keys(reparado).length, 6);
});

const paginaMultipagina = (nombre) => [
  "<!DOCTYPE html>",
  '<html lang="es"><head><meta charset="utf-8"><title>Clínica ' + nombre + "</title>",
  '<link rel="stylesheet" href="style.css"></head>',
  '<body data-page="' + nombre + '">',
  '<header><nav><a href="index.html">Inicio</a></nav></header>',
  '<main><h1>' + nombre + '</h1><svg stroke="currentColor" aria-hidden="true"></svg></main>',
  '<footer><script src="script.js"></script></footer>',
  "</body></html>",
].join("\n");

const cssMultipagina = [
  ":root { --tinta: #1B1A17; --crema: #F4EFE6; --terracota: #C65D3B; --salvia: #6F8F6A; }",
  "*, *::before, *::after { box-sizing: border-box; }",
  "@keyframes marquesina { from { transform: translateX(0); } to { transform: translateX(-50%); } }",
  "@keyframes reveal { from { opacity: 0; } to { opacity: 1; } }",
  ".titular { font-size: clamp(2.5rem, 5vw, 6rem); }",
  "@media (max-width: 800px) { body { padding: 1rem; } }",
  "@media (min-width: 1200px) { body { padding: 2rem; } }",
  "@media (prefers-reduced-motion: reduce) { * { animation: none; } }",
  ":focus-visible { outline: 2px solid var(--terracota); }",
].join("\n");

const jsMultipagina = [
  "document.addEventListener('DOMContentLoaded', function () {",
  "  var nav = document.querySelector('[data-nav-toggle]');",
  "  nav.addEventListener('click', function () {",
  "    nav.setAttribute('aria-expanded', nav.getAttribute('aria-expanded') === 'true' ? 'false' : 'true');",
  "  });",
  "  var theme = document.querySelector('[data-theme-toggle]');",
  "  theme.addEventListener('click', function () {",
  "    var next = document.documentElement.dataset.theme === 'oscuro' ? 'claro' : 'oscuro';",
  "    document.documentElement.dataset.theme = next;",
  "    localStorage.setItem('theme', next);",
  "  });",
  "  var faq = document.querySelector('[data-faq-toggle]');",
  "  faq.addEventListener('click', function () {",
  "    faq.setAttribute('aria-expanded', faq.getAttribute('aria-expanded') === 'true' ? 'false' : 'true');",
  "  });",
  "  var precios = [].concat(",
  "    [].slice.call(document.querySelectorAll('[data-mensual]')),",
  "    [].slice.call(document.querySelectorAll('[data-anual]'))",
  "  );",
  "  document.querySelector('[data-price-toggle]').addEventListener('click', function () {",
  "    precios.forEach(function (item) { item.textContent = 'Oferta ' + item.textContent; });",
  "  });",
  "  var form = document.querySelector('form');",
  "  var exito = document.querySelector('[data-form-exito]');",
  "  form.addEventListener('submit', function (event) {",
  "    event.preventDefault();",
  "    var fields = [].slice.call(document.querySelectorAll('input[name], textarea[name]'));",
  "    var invalid = fields.filter(function (field) { return !String(field.value || '').trim(); });",
  "    if (invalid.length) {",
  "      invalid.forEach(function (field) { field.setAttribute('aria-invalid', 'true'); field.focus(); });",
  "      return;",
  "    }",
  "    exito.textContent = 'Gracias, te contactaremos pronto.';",
  "  });",
  "  var observer = new IntersectionObserver(function (entries) {",
  "    entries.forEach(function (entry) { entry.target.setAttribute('data-visible', 'true'); });",
  "  });",
  "  document.querySelectorAll('[data-reveal]').forEach(function (item) { observer.observe(item); });",
  "  var progress = document.querySelector('[data-scroll-progress]');",
  "  window.addEventListener('scroll', function () { progress.style.width = '25%'; });",
  "});",
].join("\n");

test("code-behavior: validateMultiPage aprueba diseño, hooks e interacciones simuladas", () => {
  const resultado = validateMultiPage({
    pages: {
      "index.html": paginaMultipagina("index"),
      "servicios.html": paginaMultipagina("servicios"),
      "precios.html": paginaMultipagina("precios"),
      "contacto.html": paginaMultipagina("contacto"),
    },
    css: cssMultipagina,
    js: jsMultipagina,
  });

  const porNombre = Object.fromEntries(resultado.casos.map((caso) => [caso.name, caso]));
  for (const nombre of [
    "paginas_entregadas", "links_resueltos", "data_page_por_pagina", "js_hooks_testeables",
    "nav_toggle", "theme_toggle", "faq_toggle", "price_toggle",
    "formulario_rechaza_invalido", "formulario_acepta_valido", "reveal_observer",
    "scroll_progress", "no_gradient_generico",
  ]) {
    assert.equal(porNombre[nombre]?.passed, true, `falló ${nombre}: ${porNombre[nombre]?.detail}`);
  }
  assert.ok(resultado.puntuacion >= 85, `puntuación ${resultado.puntuacion}`);
  assert.ok(resultado.originalidad.puntuacion >= 80);
  assert.equal(resultado.paginas, 4);
});

test("code-behavior: el stub acepta hooks con selector, classList y alert", () => {
  const js = [
    "document.addEventListener('DOMContentLoaded', function () {",
    "  document.querySelectorAll('[data-nav-toggle]').forEach(function (boton) {",
    "    boton.addEventListener('click', function () {",
    "      var destino = document.querySelector(boton.getAttribute('data-nav-toggle'));",
    "      if (destino) destino.classList.toggle('active');",
    "    });",
    "  });",
    "  document.querySelector('form').addEventListener('submit', function (event) {",
    "    event.preventDefault();",
    "    if (!document.getElementById('name').value) {",
    "      alert('Por favor complete todos los campos.');",
    "      return;",
    "    }",
    "    alert('Gracias, formulario enviado correctamente.');",
    "  });",
    "});",
  ].join("\n");

  const resultado = validateMultiPage({
    pages: { "index.html": paginaMultipagina("index") },
    css: cssMultipagina,
    js,
  });
  const porNombre = Object.fromEntries(resultado.casos.map((caso) => [caso.name, caso]));
  assert.equal(porNombre.nav_toggle.passed, true, porNombre.nav_toggle.detail);
  assert.equal(porNombre.formulario_rechaza_invalido.passed, true, porNombre.formulario_rechaza_invalido.detail);
  assert.equal(porNombre.formulario_acepta_valido.passed, true, porNombre.formulario_acepta_valido.detail);
});

test("code-behavior: el stub soporta nextElementSibling, classList propio y FormData", () => {
  const js = [
    "document.addEventListener('DOMContentLoaded', function () {",
    "  document.querySelectorAll('[data-nav-toggle]').forEach(function (boton) {",
    "    boton.addEventListener('click', function () { this.classList.toggle('active'); });",
    "  });",
    "  document.querySelectorAll('[data-faq-toggle]').forEach(function (boton) {",
    "    boton.addEventListener('click', function () { this.nextElementSibling.classList.toggle('active'); });",
    "  });",
    "  document.querySelectorAll('[data-price-toggle]').forEach(function (boton) {",
    "    boton.addEventListener('click', function () { this.nextElementSibling.classList.toggle('active'); });",
    "  });",
    "  var exito = document.querySelector('[data-form-exito]');",
    "  document.querySelector('form').addEventListener('submit', function (event) {",
    "    event.preventDefault();",
    "    var datos = new FormData(this);",
    "    if (!datos.get('name') || !datos.get('email') || !datos.get('message')) {",
    "      alert('Por favor, complete todos los campos.');",
    "      return;",
    "    }",
    "    exito.style.display = 'block';",
    "  });",
    "});",
  ].join("\n");

  const resultado = validateMultiPage({
    pages: { "index.html": paginaMultipagina("index") },
    css: cssMultipagina,
    js,
  });
  const porNombre = Object.fromEntries(resultado.casos.map((caso) => [caso.name, caso]));
  for (const nombre of [
    "nav_toggle", "faq_toggle", "price_toggle",
    "formulario_rechaza_invalido", "formulario_acepta_valido",
  ]) {
    assert.equal(porNombre[nombre]?.passed, true, `falló ${nombre}: ${porNombre[nombre]?.detail}`);
  }
});

test("code-behavior: validateMultiPage detecta anti-patrones y JS que no reacciona", () => {
  const pagina = paginaMultipagina("index").replace("<h1>", "<h1>").concat("\n<p>Lorem ipsum</p>");
  const css = cssMultipagina.replace("--tinta: #1B1A17;", "#667eea;");
  const js = jsMultipagina.replace(/nav\.setAttribute\('aria-expanded'[^\n]+\n/, "");
  const resultado = validateMultiPage({
    pages: {
      "index.html": pagina,
      "servicios.html": paginaMultipagina("servicios"),
      "precios.html": paginaMultipagina("precios"),
      "contacto.html": paginaMultipagina("contacto"),
    },
    css,
    js,
  });
  const porNombre = Object.fromEntries(resultado.casos.map((caso) => [caso.name, caso]));
  assert.equal(porNombre.no_lorem_ipsum.passed, false);
  assert.equal(porNombre.no_gradient_generico.passed, false);
  assert.equal(porNombre.nav_toggle.passed, false);
});

test("response-repair: cierra un cerco sin cerrar y conserva la señal de truncamiento", () => {
  const crudo = "```js\nconst x = 1;";
  const reparado = repararRespuesta(crudo, { language: "javascript" });

  assert.equal(fenceBalanceRespuesta(reparado.text), 0);
  assert.equal(reparado.truncado, true);
  assert.ok(reparado.senales.includes("cerco_sin_cerrar"));
  assert.ok(reparado.reparaciones.includes("cerco_cerrado"));
});

test("response-repair: quita prólogo y envolvente sin tocar comentarios de código", () => {
  const conPrologo = repararRespuesta("Aquí tienes el archivo:\n```css\nbody { color: red; }\n```", { language: "css" });
  const conComentario = repararRespuesta("// generado\n```css\nbody { color: red; }\n```", { language: "css" });
  const conEnvolvente = repararRespuesta("<style>\nbody { color: red; }\n</style>", { language: "css" });

  assert.equal(conPrologo.text, "```css\nbody { color: red; }\n```");
  assert.ok(conPrologo.reparaciones.includes("prologo_eliminado"));
  assert.match(conComentario.text, /^\/\/ generado/);
  assert.equal(conEnvolvente.text, "body { color: red; }");
  assert.ok(conEnvolvente.reparaciones.includes("envolvente_eliminado"));
});

test("response-repair: recorta un bucle de repetición al final", () => {
  const crudo = [
    "const x = 1;",
    "console.log(x);",
    "}",
    "}",
    "}",
    "}",
    "}",
  ].join("\n");
  const reparado = repararRespuesta(crudo, { language: "javascript" });

  assert.ok(reparado.reparaciones.includes("repeticion_recortada"));
  assert.ok(reparado.senales.includes("bucle_repeticion"));
  assert.ok(!reparado.text.endsWith("}\n}\n}\n}"));
});

test("response-repair: no altera prosa de chat sin cercos", () => {
  const texto = "Hola, aquí tienes la explicación. Espero que sirva.";
  const reparado = repararRespuesta(texto);

  assert.equal(reparado.text, texto);
  assert.deepEqual(reparado.reparaciones, []);
  assert.equal(reparado.truncado, false);
});

test("askAgent: postProcess.repair repara la salida antes de devolverla", async () => {
  const provider = registerFakeAdapter(async () => ({ text: "Respuesta:\n```js\nconst x = 1;" }));
  const resultado = await askAgent({
    provider,
    messages: [{ role: "user", content: "genera código" }],
    postProcess: { repair: true },
    includeDiagnostics: true,
  });

  assert.equal(fenceBalanceRespuesta(resultado.text), 0);
  assert.ok(resultado.diagnostics.reparacionesAplicadas.includes("cerco_cerrado"));
  assert.ok(resultado.diagnostics.reparacionesAplicadas.includes("prologo_eliminado"));
});

test("system-prompts: el idioma de respuesta no queda fijo en inglés", () => {
  const en = getSystemPrompt("chat", "en", "en");
  const es = getSystemPrompt("chat", "es", "es");

  assert.match(en, /Respond in English/);
  assert.doesNotMatch(en, /Respond in Spanish|Responde en español/);
  assert.match(es, /Responde en español/);
  assert.doesNotMatch(es, /Respond in English/);
});

test("enhancedAskAgent: un truncamiento amplía maxTokens en el reintento", async () => {
  let llamadas = 0;
  let configuracionRetry = null;
  const provider = registerFakeAdapter(
    async () => {
      llamadas += 1;
      if (llamadas === 1) return { text: "```js\nconst x = 1;" };
      return { text: "// ok\nfunction sumar(a, b) { return a + b; }" };
    },
    (config) => {
      if (llamadas >= 1) configuracionRetry = config;
    },
  );

  await enhancedAskAgent({
    provider: { ...provider, temperature: 0.8, seed: 123, maxTokens: 100 },
    messages: [{ role: "user", content: "genera una función" }],
    taskType: "code",
    lenguaje: "javascript",
    autoCorrect: true,
    maxCorrectionAttempts: 1,
  });

  assert.equal(configuracionRetry.temperature, 0.4);
  assert.equal("seed" in configuracionRetry, false);
  assert.equal(configuracionRetry.maxTokens, 160);
});

test("response-repair: detecta identificadores repetidos sin reescribirlos", () => {
  const crudo = "function guardarDataScrollProgressToggleToggleToggleToggleToggle(scroll) {}";
  const reparado = repararRespuesta(crudo, { language: "javascript" });

  // Reescribir el nombre podría colisionar con otro símbolo del archivo.
  assert.match(reparado.text, /ProgressToggleToggleToggleToggleToggle\(scroll\)/);
  assert.ok(!reparado.reparaciones.includes("identificador_colapsado"));
  assert.ok(reparado.senales.includes("identificador_repetido"));
});

test("response-repair: recorta una declaración de función incompleta al final", () => {
  const crudo = [
    "function completa() { return 1; }",
    "function guardarScroll(scroll)",
  ].join("\n");
  const reparado = repararRespuesta(crudo, { language: "javascript" });

  assert.equal(reparado.text.trim(), "function completa() { return 1; }");
  assert.ok(reparado.reparaciones.includes("cola_incompleta_recortada"));
  assert.ok(reparado.senales.includes("declaracion_incompleta"));
});

test("response-repair: un corte con cerco abierto sigue señalando truncamiento tras reparar", () => {
  const crudo = [
    "```js",
    "function completa() { return 1; }",
    "function guardarScrollToggleToggleToggleToggleToggle(scroll)",
  ].join("\n");
  const reparado = repararRespuesta(crudo, { language: "web" });

  assert.equal(fenceBalanceRespuesta(reparado.text), 0);
  assert.equal(reparado.truncado, true);
  assert.ok(reparado.senales.includes("declaracion_incompleta"));
  assert.ok(reparado.senales.includes("identificador_repetido"));
});

test("response-repair: cierra el cerco aunque la paridad de ``` diga lo contrario", () => {
  const crudo = [
    "```html",
    "<!DOCTYPE html><html><body></body></html>",
    "```js",
    "function f() { return 1; }",
  ].join("\n");
  const reparado = repararRespuesta(crudo, { language: "web" });

  assert.equal(reparado.text.trimEnd().endsWith("```"), true);
  assert.ok(reparado.reparaciones.includes("cerco_cerrado"));
  assert.ok(reparado.senales.includes("cerco_sin_cerrar"));
  assert.ok(reparado.truncado);
});

test("response-repair: elimina bloques de función idénticos repetidos", () => {
  const bloque = "function f() {\n  return 1;\n}";
  const crudo = [bloque, "function g() {\n  return 2;\n}", bloque].join("\n\n");
  const reparado = repararRespuesta(crudo, { language: "javascript" });

  assert.equal((reparado.text.match(/function f\(/g) || []).length, 1);
  assert.match(reparado.text, /function g\(/);
  assert.ok(reparado.reparaciones.some((item) => item.startsWith("bloques_duplicados_eliminados")));
});

test("response-repair: recorta ejemplos console.log truncados sin tocar la función", () => {
  const funcion = "function isValidEmail(email) {\n  return /@/.test(email);\n}";
  const crudo = [
    funcion,
    "",
    "// Ejemplos de uso:",
    'console.log(isValidEmail("a@b.com")); // true',
    'console.log(isValidEmail("user@domain.c',
  ].join("\n");
  const reparado = repararRespuesta(crudo, { language: "javascript" });

  assert.equal(reparado.text.trim(), funcion);
  assert.ok(reparado.reparaciones.some((item) => item.startsWith("ejemplos_eliminados")));
  assert.ok(reparado.senales.includes("ejemplos_recortados"));
});

test("response-repair: no elimina console.log dentro de una función", () => {
  const crudo = [
    "function registrar() {",
    '  console.log("ok");',
    "  return true;",
    "}",
  ].join("\n");
  const reparado = repararRespuesta(crudo, { language: "javascript" });

  assert.match(reparado.text, /console\.log\("ok"\)/);
  assert.equal(reparado.reparaciones.length, 0);
});

test("response-repair: stripTrailingTopLevelCalls respeta print de Python", () => {
  const crudo = [
    "def leer_archivo(ruta):",
    "    return open(ruta).read()",
    "",
    "print(leer_archivo('a.txt'))",
  ].join("\n");
  const resultado = stripTrailingTopLevelCalls(crudo);

  assert.match(resultado.text, /def leer_archivo/);
  assert.ok(!resultado.text.includes("print("));
  assert.equal(resultado.removidas, 1);
});

test("code-behavior: un JS que no ejecuta falla también todas las interacciones", () => {
  const resultado = validateMultiPage({
    pages: {
      "index.html": paginaMultipagina("index"),
      "servicios.html": paginaMultipagina("servicios"),
      "precios.html": paginaMultipagina("precios"),
      "contacto.html": paginaMultipagina("contacto"),
    },
    css: cssMultipagina,
    js: "function roto( {",
  });
  const porNombre = Object.fromEntries(resultado.casos.map((caso) => [caso.name, caso]));

  assert.equal(porNombre.ejecucion_js.passed, false);
  for (const nombre of ["dom_ready", "eventos_registrados", "nav_toggle", "formulario_acepta_valido"]) {
    assert.equal(porNombre[nombre]?.passed, false, `la interacción ${nombre} no se marcó como fallida`);
  }
});

test("response-repair: no toma prosa de chat aunque contenga un bloque de código", () => {
  const texto = "Claro, aquí va un ejemplo:\n```js\nconst x = 1;\n```\nEspero que ayude.";
  const reparado = repararRespuesta(texto, { language: "chat" });

  assert.equal(reparado.text, texto);
  assert.deepEqual(reparado.reparaciones, []);
});

test("R4: normalizeUsagePayload separa load, prompt y eval en milisegundos", () => {
  const { normalizeUsagePayload } = __internalIAForTests;
  const usage = normalizeUsagePayload(
    { prompt_tokens: 100, completion_tokens: 50 },
    {
      timingMs: 900,
      contextLimit: 4096,
      response: {
        load_duration: 2_000_000_000,
        prompt_eval_duration: 500_000_000,
        eval_duration: 250_000_000,
      },
    },
  );

  assert.equal(usage.timing.loadDurationMs, 2000);
  assert.equal(usage.timing.promptEvalDurationMs, 500);
  assert.equal(usage.timing.evalDurationMs, 250);
  assert.equal(usage.tokens_per_second, 200, "50 tokens / 0.25 s de eval");
  assert.equal(usage.context.used_percent, 3.66);
});

test("R4: mergeUsageSamples suma tiempos por fase y conserva la tasa de la última ronda", () => {
  const { mergeUsageSamples } = __internalIAForTests;
  const merged = mergeUsageSamples([
    {
      prompt_tokens: 10, completion_tokens: 5, total_tokens: 15, timing_ms: 100,
      timing: { loadDurationMs: 2000, promptEvalDurationMs: 20, evalDurationMs: 10 },
      tokens_per_second: 50,
    },
    {
      prompt_tokens: 20, completion_tokens: 7, total_tokens: 27, timing_ms: 150,
      timing: { loadDurationMs: null, promptEvalDurationMs: 30, evalDurationMs: 14 },
      tokens_per_second: 46.67,
    },
    null,
  ]);

  assert.equal(merged.prompt_tokens, 30);
  assert.equal(merged.completion_tokens, 12);
  assert.equal(merged.total_tokens, 42);
  assert.equal(merged.rounds, 2);
  assert.equal(merged.timing_ms, 250);
  assert.equal(merged.timing.loadDurationMs, 2000);
  assert.equal(merged.timing.promptEvalDurationMs, 50);
  assert.equal(merged.timing.evalDurationMs, 24);
  assert.equal(merged.tokens_per_second, 46.67);
});

test("R5: createStreamedTextCollector distingue tokens de transporte sin romper el observer", () => {
  const { createStreamedTextCollector } = __internalIAForTests;
  const emitidos = [];
  const collector = createStreamedTextCollector((delta) => emitidos.push(delta));
  const sinObserver = createStreamedTextCollector(undefined);

  assert.equal(sinObserver.snapshot(), undefined, "sin observer no hay diagnóstico");
  collector.emit("hola ", { round: 1 });
  collector.emit("mundo", { round: 1 });
  assert.deepEqual(emitidos, ["hola ", "mundo"]);

  const porTokens = collector.snapshot({ finishReason: "length" });
  assert.equal(porTokens.chars, 10);
  assert.equal(porTokens.preview, "hola mundo");
  assert.equal(porTokens.truncatedBy, "tokens");

  const error = new Error("abort");
  collector.attachToError(error);
  assert.equal(error.streamedOutput.truncatedBy, "transport");
  assert.equal(error.streamedOutput.preview, "hola mundo");
});

test("R2: validateSelfContainedWeb detecta dependencias y excluye el namespace SVG", () => {
  const dependiente = `<!doctype html><html><head>
    <link rel="stylesheet" href="style.css">
  </head><body><svg xmlns="http://www.w3.org/2000/svg"></svg>
  <script src="script.js"></script></body></html>`;
  const invalido = validateSelfContainedWeb(dependiente);
  assert.equal(invalido.ok, false);
  assert.equal(invalido.valido, false);
  assert.equal(invalido.problemas.length, 2);
  assert.match(invalido.problems.find((p) => p.includes("stylesheet")), /style.css/);
  assert.match(invalido.problems.find((p) => p.includes("script")), /script.js/);

  const autonomo = `<!doctype html><html><head><style>body{color:red}</style></head>
  <body><svg xmlns="http://www.w3.org/2000/svg"></svg>
  <script>document.title = "ok";</script></body></html>`;
  const valido = validateSelfContainedWeb(autonomo);
  assert.equal(valido.ok, true);
  assert.deepEqual(valido.problems, []);
  assert.equal(valido.puntuacion, 100);
});

test("R2: el preset webSelfContained registra un validador con nombre", () => {
  const validadores = resolveValidators({
    preset: "webSelfContained",
    taskType: "web",
  });
  assert.deepEqual(VALIDATOR_PRESETS.webSelfContained, { web: "webselfcontained" });
  assert.equal(typeof validadores.web, "function");
  assert.equal(validadores.web("<!doctype html><html></html>").ok, true);
});

test("R3: shouldContinueWeb sólo actúa una vez para web truncado", () => {
  assert.equal(shouldContinueWeb({
    enabled: true, taskType: "web", truncatedBy: "tokens", signals: [],
  }), true);
  assert.equal(shouldContinueWeb({
    enabled: true, taskType: "web", truncatedBy: null, signals: ["fence abierto"],
  }), true);
  assert.equal(shouldContinueWeb({
    enabled: false, taskType: "web", truncatedBy: "tokens", signals: [],
  }), false);
  assert.equal(shouldContinueWeb({
    enabled: true, taskType: "code", truncatedBy: "tokens", signals: [],
  }), false);
  assert.equal(shouldContinueWeb({
    enabled: true, taskType: "web", truncatedBy: "tokens", attempts: 1,
  }), false);
});

test("R3: createContinuationMessages quita tool messages y ordena assistant/user", () => {
  const mensajes = createContinuationMessages(
    "<html><body>partial",
    [
      { role: "system", content: "sys" },
      { role: "user", content: "crea web" },
      { role: "assistant", content: "viejo" },
      { role: "tool", content: "resultado" },
    ],
    "CONTINUA",
  );
  assert.deepEqual(mensajes.map((m) => m.role), ["system", "user", "assistant", "user"]);
  assert.equal(mensajes[2].content, "<html><body>partial");
  assert.equal(mensajes[3].content, "CONTINUA");
});

test("R3: repairContinuationJoin quita fences y duplicados verificados", () => {
  const unido = repairContinuationJoin(
    "<html><body>hola</body",
    "```html\n</body></html>\n```",
  );
  assert.equal(unido.text, "<html><body>hola</body></html>");
  assert.ok(unido.repairs.some((repair) => repair.includes("dangling tag fragment")));

  const duplicado = repairContinuationJoin(
    "<html><body>hola</body></html>",
    "</body></html> extra",
  );
  assert.equal(duplicado.text, "<html><body>hola</body></html> extra");
  assert.ok(duplicado.repairs.some((repair) => repair.includes("duplicated join")));

  // The continuation supplies the missing tag suffix: natural join, no repair.
  const spanSuffix = repairContinuationJoin(
    '<html><body><span style="font-size',
    ': 2rem">hola</span></body></html>',
  );
  assert.deepEqual(spanSuffix.repairs, []);
  assert.match(spanSuffix.text, /<span style="font-size: 2rem">hola<\/span>/);

  // A repeated opening tag is a verified duplication and is repaired.
  const spanRepeat = repairContinuationJoin(
    '<html><body><span style="font-size',
    '<span style="font-size: 2rem">hola</span></body></html>',
  );
  assert.ok(spanRepeat.repairs.some((repair) => repair.includes("malformed span")));
  assert.equal(spanRepeat.text, '<html><body><span style="font-size: 2rem">hola</span></body></html>');
});

test("R3: normalizeRoleForm convierte role=form sin tocar un form real", () => {
  const convertido = normalizeRoleForm('<div id="contacto" role="form"><input></div>');
  assert.match(convertido.text, /<form id="contacto"><input><\/form>/);
  assert.deepEqual(convertido.repairs, ["converted role=form div to a real form"]);

  const original = '<form id="contacto"><input></form>';
  assert.deepEqual(normalizeRoleForm(original), { text: original, repairs: [] });
});

test("R3: mergeContinuationUsage suma consumo sin perder la medición inicial", () => {
  const merged = mergeContinuationUsage(
    { prompt_tokens: 100, completion_tokens: 200, total_tokens: 300, timing_ms: 500 },
    { prompt_tokens: 150, completion_tokens: 88, total_tokens: 238, timing_ms: 400 },
  );
  assert.equal(merged.prompt_tokens, 250);
  assert.equal(merged.completion_tokens, 288);
  assert.equal(merged.total_tokens, 538);
  assert.equal(merged.timing_ms, 900);
  assert.equal(merged.continued, true);
});

test("R3: continueWebAnswer usa el presupuesto acotado y registra reparaciones", async () => {
  const capturado = [];
  const resultado = await continueWebAnswer({
    partialText: "<html><body>hola</body",
    messages: [{ role: "user", content: "crea web" }],
    provider: { provider: "fake", model: "fake", max_tokens: 99 },
    maxContinuationTokens: 3072,
    askAgentFn: async (options) => {
      capturado.push(options);
      return {
        text: "```html\n</body></html>\n```",
        usage: { completion_tokens: 10 },
      };
    },
  });

  assert.equal(capturado.length, 1);
  assert.equal(capturado[0].provider.num_predict, 3072);
  assert.equal(capturado[0].provider.max_tokens, 3072);
  assert.equal(capturado[0].includeDiagnostics, true);
  assert.equal(capturado[0].messages.at(-1).content, DEFAULT_CONTINUATION_INSTRUCTION);
  assert.equal(resultado.text, "<html><body>hola</body></html>");
  assert.equal(resultado.closesHtml, true);
  assert.equal(resultado.continuationTokens, 3072);
  assert.equal(resultado.usage.completion_tokens, 10);
});

test("R6: enhancedAskAgent expone alias ingleses y valida self-contained sin pedirlo por defecto", async () => {
  const htmlAutonomo = "<!doctype html><html><head><style>body{color:red}</style></head><body>ok</body></html>";
  const providerSinFlag = registerFakeAdapter(async () => ({ text: htmlAutonomo }));

  const sinFlag = await enhancedAskAgent({
    provider: providerSinFlag,
    messages: [{ role: "user", content: "una webautónoma" }],
    taskType: "web",
  });
  assert.equal(sinFlag.selfContained, undefined);
  assert.strictEqual(sinFlag.diagnostics, sinFlag.diagnosticos);
  assert.strictEqual(sinFlag.appliedImprovements, sinFlag.mejorasAplicadas);
  assert.strictEqual(sinFlag.attempts, sinFlag.intentos);

  const providerConFlag = registerFakeAdapter(async () => ({ text: htmlAutonomo }));
  const conFlag = await enhancedAskAgent({
    provider: providerConFlag,
    messages: [{ role: "user", content: "una webautónoma" }],
    taskType: "web",
    requireSelfContained: true,
  });
  assert.equal(conFlag.selfContained.ok, true);
  assert.ok(conFlag.appliedImprovements.includes("self_contained_ok"));
});

test("R6: la caché distingue los flags nuevos", () => {
  const base = {
    provider: { provider: "fake", model: "fake" },
    messages: [{ role: "user", content: "hola" }],
  };
  const original = createCacheKey(base);
  const selfContained = createCacheKey({ ...base, requireSelfContained: true });
  const continuation = createCacheKey({ ...base, continueWebTruncation: true });
  const budget = createCacheKey({ ...base, maxContinuationTokens: 4096 });

  assert.notEqual(original, selfContained);
  assert.notEqual(original, continuation);
  assert.notEqual(original, budget);
  assert.equal(createCacheKey(base), original);
});

test("R7: el perfil de runtime es genérico y no interpreta nombres de modelo", () => {
  clearRuntimeProfileDetectors();
  const providerA = { provider: "ollama-native", model: "fixture:alpha" };
  const providerB = { provider: "ollama-native", model: "fixture:beta" };
  assert.deepEqual(resolveRuntimeProfile(providerA), resolveRuntimeProfile(providerB));
  assert.equal(resolveRuntimeProfile(providerA).hiddenReasoning, false);
  assert.equal(resolveRuntimeDefaults(resolveRuntimeProfile(providerA), "code").reasoning, null, "perfil por defecto no cambia la request");

  const explicit = resolveRuntimeProfile({
    ...providerA,
    runtime: { hiddenReasoning: true, reason: "fixture signal" },
  });
  assert.equal(explicit.hiddenReasoning, true);
  assert.equal(explicit.source, "provider");
  assert.equal(resolveRuntimeDefaults(explicit, "code").reasoning, false);
  assert.equal(resolveRuntimeDefaults(explicit, "reasoning").reasoning, true);

  registerRuntimeProfile("fixture-hidden", (config) => config.profileHint === "hidden"
    ? { hiddenReasoning: true, reason: "detector fixture" }
    : null);
  try {
    const detected = resolveRuntimeProfile({ ...providerA, profileHint: "hidden" });
    assert.equal(detected.hiddenReasoning, true);
    assert.equal(detected.source, "detector:fixture-hidden");
  } finally {
    clearRuntimeProfileDetectors();
  }

  const observed = detectHiddenReasoning({ chars: 42, chunks: 2 });
  assert.equal(observed.hiddenReasoning, true);
  assert.equal(resolveRuntimeProfile(providerA, observed).source, "observed");
  assert.equal(detectHiddenReasoning({ chars: 0, chunks: 0 }), null);
});

test("R7: la sonda previa al prompt es explícita y opcional", async () => {
  let calls = 0;
  const profile = await probeRuntimeProfile({
    provider: { provider: "ollama-native", model: "fixture:alpha" },
    probe: async ({ provider }) => {
      calls += 1;
      return { hiddenReasoning: provider.model === "fixture:alpha", source: "probe", reason: "fixture" };
    },
  });
  assert.equal(calls, 1);
  assert.equal(profile.hiddenReasoning, true);
  assert.equal(profile.source, "probe");
  assert.equal(await probeRuntimeProfile({ provider: {} }), null);
});

test("R7: el perfil semántico se traduce a think en el adapter nativo", () => {
  const { buildNativeBody } = __internalIAForTests;
  const config = { provider: "ollama-native", model: "fixture:alpha", baseUrl: "http://127.0.0.1:11434", runtime: { hiddenReasoning: true } };
  const adapter = createAIProviderAdapter(config);
  const messages = [{ role: "user", content: "hola" }];
  const request = adapter.buildCompletionRequest(messages, [], "code");
  assert.equal(request.think, false, "el perfil semántico se traduce a think:false");
  assert.equal(adapter.buildCompletionRequest(messages, [], "reasoning").think, true);
  assert.equal("runtimeReasoning" in request, false, "no hay campos internos en la request");

  const base = { model: "fixture:alpha", messages };
  assert.equal(buildNativeBody({ ...base, think: false }, {}).think, false);
  assert.equal(buildNativeBody({ ...base, think: true }, {}).think, true);
  assert.equal(buildNativeBody(base, { think: "false" }).think, false);
});

test("R7: askAgent propaga el taskType inferido al proveedor", async () => {
  let taskTypeVisto;
  const provider = registerFakeAdapter(async ({ taskType }) => {
    taskTypeVisto = taskType;
    return { text: "ok" };
  });
  await askAgent({
    provider,
    messages: [{ role: "user", content: "Crea una landing page con HTML" }],
  });
  assert.equal(taskTypeVisto, "html");
});

test("R3: el helper E2E usa un presupuesto fijo en modo continue", () => {
  assert.equal(debeReintentarPorTruncamiento({
    habilitado: true,
    intento: 0,
    senales: ["fence abierto"],
    maxTokens: 6144,
    maxContinuationTokens: 3072,
    mode: "continue",
  }), 3072);
  assert.equal(debeReintentarPorTruncamiento({
    habilitado: true,
    intento: 0,
    senales: ["fence abierto"],
    maxTokens: 6144,
    mode: "retry",
  }), 8192);
  assert.equal(debeReintentarPorTruncamiento({
    habilitado: false,
    senales: ["fence abierto"],
    maxContinuationTokens: 3072,
    mode: "continue",
  }), null);
});
