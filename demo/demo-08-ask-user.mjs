#!/usr/bin/env node
/**
 * demo-08-ask-user.mjs — Preguntar al usuario a mitad de turno (aclaración).
 *
 * El modelo puede necesitar un dato que no tiene. En vez de inventarlo, la tool
 * `ask_user` pausa el turno: el envelope sale con `status: "needs_input"` y un
 * bloque `question`. El adaptador pregunta de verdad y reanuda con el
 * `replyToMessageId` correcto.
 *
 * Lo que se aprende aquí:
 *   - `status: needs_input` no es un fallo: es un turno en pausa.
 *   - Al reanudar hay que responder al `messageId` del envelope que traía la
 *     pregunta o al `questionId` del bloque (se aceptan los dos).
 *   - Si llega otro mensaje sin responder, la pregunta caduca con
 *     `QUESTION_EXPIRED` (y el turno sigue, no se cuelga).
 *
 * Ejecutar sin Ollama (guion fijo) o con Ollama real:
 *   node demo/demo-08-ask-user.mjs
 *   OLLAMA_URL=http://127.0.0.1:11434 AGENTKIT_MODEL=qwen3.5:0.8b node demo/demo-08-ask-user.mjs
 */
const OLLAMA_URL = process.env.OLLAMA_URL ?? null;
const MODEL = process.env.AGENTKIT_MODEL ?? "qwen3.5:0.8b";

import { createAgent, createOllamaProvider, defineTool } from "../src/index.js";

const OLLAMA = OLLAMA_URL ? createOllamaProvider({ baseUrl: OLLAMA_URL, model: MODEL }) : null;

// Tool de ejemplo: para calcular el envío necesita el país, y si no lo tiene,
// pregunta. Es el patrón correcto: preguntar es más barato que adivinar.
const cotizarEnvio = defineTool({
  name: "cotizar_envio",
  description: "Cotiza un envío. Necesita el país de destino.",
  parameters: {
    type: "object",
    properties: {
      pesoKg: { type: "number", description: "Peso en kilogramos" },
      pais: { type: "string", description: "País de destino" },
    },
    required: ["pesoKg"],
    additionalProperties: false,
  },
  output: "json",
  annotations: { readOnly: true },
  handler: async ({ pesoKg, pais }, ctx) => {
    if (!pais) {
      // Pausa el turno y espera la respuesta del usuario.
      const respuesta = await ctx.askUser({
        text: "¿A qué país es el envío? (tarifa distinta en cada zona)",
        options: ["Ecuador", "Perú", "Colombia"],
      });
      return { pesoKg, pais: respuesta.text, costoUsd: 12.5, nota: "tarifa de ejemplo" };
    }
    return { pesoKg, pais, costoUsd: 12.5, nota: "tarifa de ejemplo" };
  },
});

function scriptedProvider() {
  let turn = 0;
  return {
    id: "scripted",
    model: "scripted",
    capabilities: async () => ({ vision: { value: false, source: "declared" } }),
    refreshCapabilities: async () => ({}),
    chat: async ({ messages }) => {
      turn += 1;
      // El país puede venir en el último mensaje del usuario ("A Ecuador").
      const lastUser = [...messages].reverse().find((message) => message.role === "user");
      const pais = ["Ecuador", "Perú", "Colombia"].find((nombre) => (lastUser?.text ?? "").includes(nombre));
      const toolMessage = [...messages].reverse().find((message) => message.role === "tool");
      if (!toolMessage) {
        // Primera vuelta: pide la cotización con lo que tenga (sin país → la
        // tool preguntará; con país → contesta directo).
        return {
          text: "",
          toolCalls: [{ id: `c${turn}`, name: "cotizar_envio", arguments: pais ? { pesoKg: 2.5, pais } : { pesoKg: 2.5 } }],
          usage: null,
        };
      }
      return { text: `Cotización: ${toolMessage.text.slice(0, 160)}`, toolCalls: [], usage: null };
    },
  };
}

// Ojo: `ask_user` ya la registra la sesión (clarification: true por defecto).
// Volver a registrarla a mano lanza "duplicate tool name: ask_user"; si quieres
// poner tu propia tool de aclaración, crea la sesión con clarification: false.
const agent = createAgent({
  provider: OLLAMA ?? scriptedProvider(),
  tools: [cotizarEnvio],
  limits: { maxToolRounds: 4 },
});

const session = agent.createSession({
  id: "demo-ask-1",
  scopeId: "tg:chat:456",
  system: "Eres un asistente de envíos. Usa cotizar_envio cuando te pidan un precio.",
});

// 1) El modelo pide la cotización sin decir el país → el turno se pausa.
const primera = await session.send({ messageId: "u-1", text: "¿Cuánto cuesta enviar 2,5 kg?" });
console.log("1) Estado:", primera.status, "| responde a:", primera.inReplyTo);
const pregunta = primera.content.find((bloque) => bloque.type === "question");
console.log("   Pregunta:", pregunta?.text ?? "(sin bloque de pregunta)");
console.log("   questionId:", pregunta?.questionId ?? "—");

// 2) Reanudar respondiendo al questionId publicado (o al messageId del envelope).
const reanudado = await session.send({
  messageId: "u-2",
  text: "A Ecuador",
  replyToMessageId: pregunta?.questionId ?? primera.messageId,
});
console.log("2) Reanudado:", reanudado.status);
console.log("   Respuesta:", reanudado.content.filter((b) => b.type === "text").map((b) => b.text).join(" ").slice(0, 140));

// 3) Qué pasa si llega otro mensaje sin contestar la pregunta: caduca, no se cuelga.
const pausa2 = await session.send({ messageId: "u-3", text: "¿Y si el paquete pesa 5 kg?" });
const sinResponder = await session.send({ messageId: "u-4", text: "mejor luego" });
console.log("3) Estado del segundo turno:", pausa2.status);
console.log("   Warnings al no responder:", sinResponder.warnings.map((w) => w.code).join(", ") || "ninguno");

console.log(`
Lo importante del demo:
  · needs_input NO es un error: el turno queda en pausa esperando al usuario;
  · al reanudar se acepta tanto el questionId del bloque como el messageId;
  · una pregunta sin responder caduca con QUESTION_EXPIRED en vez de bloquear.
`);
