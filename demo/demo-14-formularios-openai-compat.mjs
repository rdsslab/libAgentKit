#!/usr/bin/env node
/**
 * demo-14-formularios-openai-compat.mjs — Formularios v2 E2E con un proveedor
 * OpenAI-compatible (OpenRouter, NVIDIA NIM, OpenAI, u Ollama /v1).
 *
 * Usa `createOpenAICompatibleProvider` (POST /v1/chat/completions), NO el
 * adapter nativo de Ollama. Sirve para probar la misma característica con
 * cualquier endpoint compatible con la API de OpenAI.
 *
 * Ejemplos:
 *   # OpenRouter (recomendado: el más compatible con este adapter)
 *   OPENAI_BASE_URL=https://openrouter.ai/api/v1 OPENAI_API_KEY=... \
 *     AGENTKIT_MODEL=openai/gpt-4o-mini node demo/demo-14-formularios-openai-compat.mjs
 *
 *   # NVIDIA NIM (compatible; elige un modelo con tool calling)
 *   OPENAI_BASE_URL=https://integrate.api.nvidia.com/v1 OPENAI_API_KEY=nvapi-... \
 *     AGENTKIT_MODEL=meta/llama-3.1-8b-instruct node demo/demo-14-formularios-openai-compat.mjs
 *
 *   # Ollama por su endpoint /v1 (prueba local, sin clave)
 *   OPENAI_BASE_URL=http://127.0.0.1:11434/v1 \
 *     AGENTKIT_MODEL=qwen2.5:3b-instruct node demo/demo-14-formularios-openai-compat.mjs
 */
const BASE_URL = process.env.OPENAI_BASE_URL ?? "http://127.0.0.1:11434/v1";
const MODEL = process.env.AGENTKIT_MODEL ?? "qwen2.5:3b-instruct";
const API_KEY = process.env.OPENAI_API_KEY || null;

import { createAgent, createOpenAICompatibleProvider, defineTool } from "../src/index.js";

console.log(`Proveedor OpenAI-compatible · baseUrl: ${BASE_URL} · model: ${MODEL} · apiKey: ${API_KEY ? "(definida)" : "(no)"}`);

const FORM = [
  { type: "single_select", label: "¿A qué ciudad es el envío?", required: true, options: [{ label: "Quito" }, { label: "Guayaquil" }] },
  { type: "text", label: "¿Algo que añadir?", required: false, constraints: { maxLength: 120 } },
];

const cotizarEnvio = defineTool({
  name: "cotizar_envio_form",
  description: "Cotiza un envío con pesoKg. Si no conoces la ciudad, llama SOLO con pesoKg: la herramienta preguntará al usuario.",
  parameters: {
    type: "object",
    properties: {
      pesoKg: { type: "number", description: "Peso del paquete en kilogramos" },
      ciudad: { type: "string", description: "Ciudad de destino (omítela si no la sabes)" },
      nota: { type: "string", description: "Nota opcional" },
    },
    required: ["pesoKg"],
    additionalProperties: false,
  },
  output: "json",
  annotations: { readOnly: true },
  handler: async ({ pesoKg, ciudad, nota }, ctx) => {
    if (!ciudad) await ctx.askUser({ questions: FORM });
    return { pesoKg, ciudad, nota, costoUsd: 12.5, notaTarifa: "tarifa de ejemplo" };
  },
});

const provider = createOpenAICompatibleProvider({ baseUrl: BASE_URL, model: MODEL, apiKey: API_KEY, timeoutMs: 120_000 });
const agent = createAgent({ provider, tools: [cotizarEnvio], limits: { maxToolRounds: 4, timeoutMs: 120_000 } });
const session = agent.createSession({
  id: `demo-form-openai-${Date.now()}`,
  system: "Eres un asistente de envíos, breve y en español. Usa SIEMPRE la herramienta cotizar_envio_form para cotizar; si te falta la ciudad, llámala con solo pesoKg (la herramienta preguntará). Cuando recibas las respuestas, da el resultado final sin volver a preguntar.",
});

const bloqueDe = (envelope) => envelope.content.find((b) => b.type === "question");
const textoDe = (envelope) => envelope.content.filter((b) => b.type === "text").map((b) => b.text).join(" ");

const t0 = Date.now();
const primera = await session.send({ messageId: "u-1", text: "Cotiza el envío de un paquete de 2 kg." });
console.log(`1) ${Date.now() - t0} ms · status: ${primera.status} · warnings: ${primera.warnings.map((w) => w.code).join(", ") || "ninguno"}`);
const block = bloqueDe(primera);
if (!block || block.formVersion !== 2) {
  console.error("✖ No llegó formulario v2. Contenido:", JSON.stringify(primera.content));
  process.exit(1);
}
for (const field of block.fields) console.log(`   ${field.id} [${field.type}${field.required ? ",required" : ""}]: ${field.label} · ${(field.options ?? []).map((o) => `${o.id}=${o.label}`).join(", ") || "—"}`);

const answers = {};
for (const field of block.fields) {
  if (field.type === "single_select") answers[field.id] = field.options[0].id;
  else answers[field.id] = "entrega en oficina";
}
console.log("2) answers:", JSON.stringify(answers));
const t1 = Date.now();
const segunda = await session.send({ messageId: "u-2", text: "", replyToMessageId: block.questionId, answers });
console.log(`   ${Date.now() - t1} ms · status: ${segunda.status} · warnings: ${segunda.warnings.map((w) => w.code).join(", ") || "ninguno"}`);
console.log("   Respuesta:", textoDe(segunda).slice(0, 300) || "(sin texto)");
console.log("   Tools:", segunda.toolExecutions.map((t) => `${t.tool}:${t.ok ? "ok" : "fail"}`).join(", ") || "ninguna");
