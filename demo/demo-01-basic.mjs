#!/usr/bin/env node
/**
 * demo-01-basic.mjs — Uso más simple: conversación con un modelo, sin tools.
 *
 * Ejecutar: node demo/demo-01-basic.mjs
 */
import { createAgent, createOllamaProvider } from "../src/index.js";

const provider = createOllamaProvider({
  baseUrl: "http://127.0.0.1:11434",
  model: "qwen3.5:0.8b",
});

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
