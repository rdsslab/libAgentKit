#!/usr/bin/env node
/**
 * demo-01-basic.mjs — Uso más simple: conversación con un modelo, sin tools.
 *
 * Ejecutar: node demo/demo-01-basic.mjs
 */
import { createAgent, createOllamaProvider } from "../src/index.js";

// Configurable por entorno, para no editar el fichero ni asumir el puerto:
//   OLLAMA_URL=http://127.0.0.1:11500 AGENTKIT_MODEL=demo:3b node demo/demo-01-basic.mjs
const OLLAMA_URL = process.env.OLLAMA_URL ?? "http://127.0.0.1:11434";
const MODEL = process.env.AGENTKIT_MODEL ?? "qwen3.5:0.8b";

const provider = createOllamaProvider({ baseUrl: OLLAMA_URL, model: MODEL });

const agent = createAgent({ provider });
const session = agent.createSession({
  id: "demo-basic-1",
  system: "Eres un asistente útil y breve. Responde en español.",
});

const result = await session.send({
  messageId: "msg-1",
  text: "Dime en una frase: Dime la historia de Jesús.",
});

console.log("Estado:", result.status);
console.log("Respuesta:", result.content.map((b) => b.text).join("\n"));
console.log("Warnings:", result.warnings.map((w) => w.code).join(", ") || "ninguno");
