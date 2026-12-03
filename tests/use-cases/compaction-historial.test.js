/**
 * Casos de uso: autocompactación y mantenimiento del hilo (historial).
 *
 * Offline con `askAgentFn` falso: el hilo se conserva entre turnos, la
 * compactación se dispara al cruzar el umbral y deja un resumen plano,
 * y el auto-compact de askAgent actúa cuando hay ventana conocida.
 */

import { test } from "node:test";
import { createAgentSession } from "../../src/session.js";
import { askAgent, withResolvedContextLimit } from "../../src/agent.js";
import { shouldAutoCompact, compactMessages, compactMessagesTruncate } from "../../src/compaction.js";
import { assert, registerScriptedAdapter, fakeAskAgentFn, offlineMemory } from "./helpers.js";

const bigText = (chars) => "palabra ".repeat(Math.ceil(chars / 8));

test("offline: el hilo se mantiene entre turnos (el 2º turno ve el 1º)", async () => {
	const askFn = fakeAskAgentFn("Entendido.");
	const session = createAgentSession({ provider: { provider: "mock-hilo", model: "x" }, askAgentFn: askFn, memory: offlineMemory() });
	await session.ask("Me llamo Ana y vivo en Quito.");
	await session.ask("¿De qué ciudad dije que era?");
	assert.ok(askFn.calls.length === 2);
	const secondPrompt = askFn.calls[1];
	// El historial interno viaja como `history` + `prompt`.
	const historyText = JSON.stringify(secondPrompt.history);
	assert.ok(historyText.includes("Me llamo Ana"), "el turno 1 debe estar en el historial del turno 2");
	const summary = session.summary;
	assert.equal(summary, null, "sin compactar no debe haber resumen");
});

test("offline: la compactación se dispara al cruzar el umbral y deja UN resumen plano", async () => {
	const askFn = fakeAskAgentFn("ok");
	const events = [];
	const session = createAgentSession({
		provider: { provider: "mock-compacta", model: "x" },
		askAgentFn: askFn,
		memory: offlineMemory(),
		system: "Sistema de prueba",
		context: {
			limit: 900, // ventana artificial: 2 turnos grandes la cruzan
			thresholdPercent: 50,
			compactionCooldownTurns: 0,
		},
		summarize: async (messages) => `- resumen de ${messages.length} turno(s)`,
		onEvent: (event) => events.push(event),
	});
	await session.ask(bigText(1400)); // ~350 tokens: 39% — no compacta
	assert.ok(!events.some((event) => event.type === "compaction_start"), "el primer turno no debía compactar");
	await session.ask(bigText(1400)); // ahora el historial + turno cruzan el 50%
	const start = events.find((event) => event.type === "compaction_start");
	const end = events.find((event) => event.type === "compaction_end");
	assert.ok(start && end, `events=${events.map((e) => e.type).join(",")}`);
	// Tras compactar el historial es [resumen] y luego se añade el turno actual.
	assert.equal(session.history.length, 3, "resumen + turno actual (user + assistant)");
	assert.equal(session.history[0].role, "system");
	assert.match(session.history[0].content, /Conversation summary|resumen/i);
	assert.equal(session.history[1].content, bigText(1400));
	assert.ok(session.summary.length > 0);
	assert.equal(end.messagesAfter, 1);
	assert.ok(end.removedMessages >= 1, `removedMessages=${end.removedMessages}`);
});

test("offline: el turno entrante ENORME no se destruye compactando en vano", async () => {
	const askFn = fakeAskAgentFn("ok");
	const events = [];
	const session = createAgentSession({
		provider: { provider: "mock-turno-enorme", model: "x" },
		askAgentFn: askFn,
		memory: offlineMemory(),
		context: { limit: 800, thresholdPercent: 40, compactionCooldownTurns: 0 },
		onEvent: (event) => events.push(event),
	});
	await session.ask(bigText(6000)); // ~1500 tokens > 40% de 800 por sí solo
	const warning = events.find((event) => event.type === "context_warning");
	assert.ok(warning, "debió avisar");
	// reason= incoming_turn_too_large NO compacta (compactar el historial no libera nada).
	assert.equal(warning.reason, "incoming_turn_too_large");
	assert.equal(warning.compactionSkipped, true);
	assert.ok(!events.some((event) => event.type === "compaction_start"));
});

test("offline: shouldAutoCompact y compactMessagesTruncate funcionan sueltos", () => {
	assert.equal(shouldAutoCompact({ context: { used_percent: 91 } }, 90), true);
	assert.equal(shouldAutoCompact({ context: { used_percent: 50 } }, 90), false);
	const messages = [
		{ role: "system", content: "sys" },
		{ role: "user", content: "1" },
		{ role: "assistant", content: "2" },
		{ role: "user", content: "3" },
		{ role: "assistant", content: "4" },
		{ role: "user", content: "5" },
	];
	const truncated = compactMessagesTruncate(messages, { keepLastMessages: 2 });
	assert.equal(truncated[0].role, "system");
	assert.ok(truncated.some((message) => /Context compacted/.test(message.content)));
	assert.deepEqual(truncated.slice(-2).map((message) => message.content), ["4", "5"]);
});

test("offline: compactMessages con estrategia summary mantiene los últimos turnos", async () => {
	const messages = [
		{ role: "user", content: "Turno antiguo 1" },
		{ role: "assistant", content: "Respuesta antigua 1" },
		{ role: "user", content: "Turno reciente" },
	];
	const result = await compactMessages({
		messages,
		strategy: "summary",
		keepLastMessages: 2,
		summarize: async () => "Resumen: el usuario habló de temas antiguos.",
	});
	const summaryMessage = result.find((message) => message.role === "system" && /Resumen:/.test(message.content));
	assert.ok(summaryMessage, `result=${JSON.stringify(result.map((m) => m.content))}`);
	assert.ok(result.some((message) => message.content === "Turno reciente"));
});

test("offline: autoCompact de askAgent trunc cuando la ventana conocida se llena", async () => {
	const log = [];
	const provider = registerScriptedAdapter("mock-autocompact", [{ text: "ok" }], log);
	const history = [
		{ role: "user", content: bigText(3000) },
		{ role: "assistant", content: bigText(3000) },
		{ role: "user", content: bigText(3000) },
		{ role: "assistant", content: bigText(3000) },
	];
	const result = await askAgent({
		provider: { provider, contextLength: 2048 },
		messages: [{ role: "user", content: "Última pregunta" }],
		history,
		autoCompact: true,
		compactionThresholdPercent: 10,
		compactionStrategy: "truncate",
		compactionKeepLastMessages: 2,
	});
	assert.ok(result.compaction?.triggered === true, `compaction=${JSON.stringify(result.compaction)}`);
	// El prompt recibido por el proveedor debe ser MENOR que el enviado.
	const serialized = JSON.stringify(log[0].prompts);
	assert.ok(serialized.length < 4 * 3000, `el prompt debió reducirse; len=${serialized.length}`);
});

test("offline: sin límite de contexto conocido, autoCompact no dispara (documentado)", async () => {
	const log = [];
	const provider = registerScriptedAdapter("mock-autocompact-sinlimite", [{ text: "ok" }], log);
	const result = await askAgent({
		provider: { provider }, // sin contextLength
		messages: [{ role: "user", content: bigText(4000) }],
		autoCompact: true,
		compactionThresholdPercent: 1,
	});
	assert.equal(result.compaction?.triggered, false, "sin ventana conocida no hay disparo (limitación documentada en el informe)");
});

test("offline: withResolvedContextLimit es estable ante errores de red", async () => {
	const provider = { provider: "ollama", model: "no-existe", baseUrl: "http://127.0.0.1:9" };
	const enriched = await withResolvedContextLimit(provider, { signal: undefined });
	// No debe lanzar aunque Ollama no responda; devuelve el provider intacto.
	assert.ok(enriched && typeof enriched === "object");
});
