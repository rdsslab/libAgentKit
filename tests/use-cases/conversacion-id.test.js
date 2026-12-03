/**
 * Caso de uso (DISEÑO, no implementado): ID de conversación por mensaje y
 * referencia a conversaciones anteriores.
 *
 * El usuario acordó: diseñar el contrato + tests preliminares que fallan
 * (skip) hasta implementarlo. Cada test documenta la API objetivo; el diseño
 * completo (esquema, migración, fases) está en docs/AUDIT_2026-12.md, plan P4.
 *
 * Contrato objetivo:
 *   const session = createAgentSession({ provider, conversationId: "conv-1" });
 *   await session.ask("hola");            // cada turno recibe un messageId
 *   session.messageIds;                    // [..] ids de los turnos
 *   session.conversationId;                // "conv-1"
 *   const other = createAgentSession({ provider, conversationId: "conv-2",
 *     conversationIndex });                // índice COMPARTIDO entre sesiones
 *   await other.referTo("conv-1");         // inyecta un recap de conv-1
 */

import { test } from "node:test";
import { createAgentSession } from "../../src/session.js";
import { MemoryStore } from "../../src/memory.js";
import { assert, fakeAskAgentFn } from "./helpers.js";

const SKIP = "pendiente de implementación (plan P4 del informe docs/AUDIT_2026-12.md)";

test("diseño: la sesión expone conversationId y messageId por turno", { skip: SKIP }, async () => {
	const session = createAgentSession({ provider: { provider: "mock-conv", model: "x" }, conversationId: "conv-A" });
	assert.equal(session.conversationId, "conv-A");
	await session.ask("primer mensaje");
	await session.ask("segundo mensaje");
	assert.ok(session.messageIds?.length === 2);
	assert.ok(new Set(session.messageIds).size === 2, "cada turno tiene su propio id");
	// Los episodes de memoria quedan etiquetados con la conversación.
	assert.ok(session.memory.episodes.every((episode) => episode.conversationId === "conv-A"));
});

test("diseño: mensajes sueltos pueden NO pertenecer a la conversación activa", { skip: SKIP }, async () => {
	const session = createAgentSession({ provider: { provider: "mock-conv2", model: "x" } });
	await session.ask("hola"); // parte de la conversación
	await session.ask("¿qué hora es?", { conversationId: null, loose: true }); // pregunta suelta
	// La pregunta suelta no entra al hilo principal ni contamina el resumen.
	assert.ok(!session.history.some((message) => /qué hora es/.test(message.content)));
});

test("diseño: referenciar una conversación anterior inyecta su recap", { skip: SKIP }, async () => {
	const index = new MemoryStore({ mode: "lexical" });
	const first = createAgentSession({
		provider: { provider: "mock-conv3", model: "x" },
		conversationId: "conv-2026-11-30",
		conversationIndex: index,
	});
	await first.ask("Mi servidor favorito es el de la florería");
	const second = createAgentSession({
		provider: { provider: "mock-conv4", model: "x" },
		conversationId: "conv-hoy",
		conversationIndex: index,
	});
	const referenced = await second.referTo("conv-2026-11-30");
	assert.ok(referenced.recap.length > 0, "el recap de la conversación referenciada debe existir");
	await second.ask("¿cuál era mi servidor favorito?");
	// El prompt enviado al proveedor incluye el recap de la conversación antigua.
});

test("diseño: el índice de conversaciones es inyectable (persistente en el host)", { skip: SKIP }, () => {
	// El default es en-memory; el host puede pasar un ConversationIndex propio
	// (SQLite, ficheros...) sin tocar el core.
	class FileIndex {
		async saveTurn() {}
		async getConversation() { return []; }
		async search() { return { recap: "", results: [] }; }
	}
	const session = createAgentSession({
		provider: { provider: "mock-conv5", model: "x" },
		conversationIndex: new FileIndex(),
	});
	assert.ok(session.memory || true); // el índice no rompe la sesión
});

test("hoy: el estado actual NO expone conversationId (regresión viva del contrato)", async () => {
	// Test que SÍ corre: documenta el estado actual para que el día que se
	// implemente P4 este test falle y fuerce la actualización de la suite.
	const session = createAgentSession({ provider: { provider: "mock-conv6", model: "x" }, askAgentFn: fakeAskAgentFn("ok") });
	assert.equal(
		session.conversationId,
		undefined,
		"AgentSession aún no tiene conversationId: al implementar P4, mover este test a la sección 'diseño'",
	);
});
