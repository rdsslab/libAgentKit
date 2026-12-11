#!/usr/bin/env node
/**
 * demo-03-session.mjs — Sesiones con historial, exportación e importación de estado.
 *
 * Ejecutar: node demo/demo-03-session.mjs
 */
import { createAgent, createOllamaProvider } from "../src/index.js";

// Configurable por entorno, para no editar el fichero ni asumir el puerto:
//   OLLAMA_URL=http://127.0.0.1:11500 AGENTKIT_MODEL=demo:3b node demo/demo-01-basic.mjs
const OLLAMA_URL = process.env.OLLAMA_URL ?? "http://127.0.0.1:11434";
const MODEL = process.env.AGENTKIT_MODEL ?? "qwen3.5:0.8b";

const provider = createOllamaProvider({ baseUrl: OLLAMA_URL, model: MODEL });

const agent = createAgent({ provider });

// Primera sesión: conversación de dos turnos. En 1.0 el aislamiento es scopeId.
const session = agent.createSession({
  id: "demo-session-1",
  scopeId: "demo:chat:conv-1",
  system: "Recuerda el nombre del usuario: se llama Ana.",
});

await session.send({ messageId: "u-1", text: "Hola, mi nombre es Ana. ¿Recuerdas mi nombre?" });
const r2 = await session.send({ messageId: "u-2", text: "¿Cómo me llamo?" });

console.log("Turno 2 — Estado:", r2.status);
console.log("Envelope v2 — version:", r2.version, "| scopeId:", r2.scopeId, "| inReplyTo:", r2.inReplyTo);
console.log("Respuesta:", r2.content.map((b) => b.text).join("\n"));

// Exportar estado.
const state = session.exportState();
console.log("\n--- Estado exportado (sessionUsage) ---");
console.log(JSON.stringify(state.session.sessionUsage, null, 2));

// Nueva sesión importando el estado exportado.
const session2 = agent.createSession({ state });
const r3 = await session2.send({ messageId: "u-3", text: "Saluda usando mi nombre." });
console.log("\nSesión importada — Respuesta:", r3.content.map((b) => b.text).join("\n"));
