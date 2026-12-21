#!/usr/bin/env node
/**
 * demo-13-formularios-ollama.mjs — Formularios v2 END-TO-END contra Ollama.
 *
 * `demo-12` usa un proveedor de guion (sin modelo). Este demo SÍ llama a un
 * modelo real: comprueba que Ollama responde, pide una cotización, el modelo
 * llama a una tool del host, la tool pausa el turno con un formulario v2, y el
 * host reanuda con `send({ answers })`. No hay nada simulado en el flujo.
 *
 * Requisito (lo instala el humano, no el demo):
 *   ollama serve
 *   ollama pull qwen2.5:3b-instruct     # recomendado: tool calling fiable y rápido en CPU
 *
 * Ejecutar:
 *   node demo/demo-13-formularios-ollama.mjs
 *   AGENTKIT_MODEL=qwen3.5:0.8b node demo/demo-13-formularios-ollama.mjs
 *   OLLAMA_URL=http://127.0.0.1:11500 node demo/demo-13-formularios-ollama.mjs
 *   DEMO_FORM_INVALID=1 node demo/demo-13-formularios-ollama.mjs   # + ruta de re-emisión
 *
 * Nota de diseño: el formulario NO lo redacta el modelo. Lo define el host en
 * `FORM` y lo emite `ctx.askUser({ questions })` desde su propia tool. Así el
 * contrato v2 es determinista incluso con modelos pequeños; el modelo solo
 * decide cuándo hace falta preguntar. Para que el menú v2 lo redacte el modelo,
 * ver `demo-12` y `askUserForm: true` (riesgo medido en ≤2B).
 */
const BASE_URL = process.env.OLLAMA_URL ?? "http://127.0.0.1:11434";
const MODEL = process.env.AGENTKIT_MODEL ?? "qwen2.5:3b-instruct";
const CON_RUTA_INVALIDA = process.env.DEMO_FORM_INVALID === "1";

import { createAgent, createOllamaProvider, defineTool } from "../src/index.js";

async function preflight() {
  let tags;
  try {
    const response = await fetch(`${BASE_URL}/api/tags`, { signal: AbortSignal.timeout(4000) });
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    tags = await response.json();
  } catch (error) {
    console.error(`✖ Ollama no responde en ${BASE_URL} (${error.message}). Arranca 'ollama serve'.`);
    return false;
  }
  const modelos = (tags.models ?? []).map((m) => m.name);
  if (!modelos.some((name) => name === MODEL || name.startsWith(`${MODEL}:`))) {
    console.error(`✖ No está el modelo '${MODEL}' en Ollama. Modelos disponibles: ${modelos.join(", ") || "ninguno"}.`);
    console.error("  Pídele al humano: ollama pull " + MODEL);
    return false;
  }
  console.log(`Ollama OK en ${BASE_URL} · modelo: ${MODEL}`);
  return true;
}

if (!(await preflight())) process.exit(1);

// El formulario es del host: ids, tipos, opciones y cotas los asigna el kit.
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
      nota: { type: "string", description: "Nota opcional del usuario" },
    },
    required: ["pesoKg"],
    additionalProperties: false,
  },
  output: "json",
  annotations: { readOnly: true },
  handler: async ({ pesoKg, ciudad, nota }, ctx) => {
    if (!ciudad) {
      // Cualquier tool puede pausar el turno; el kit emite el bloque v2.
      await ctx.askUser({ questions: FORM });
    }
    return { pesoKg, ciudad, nota, costoUsd: 12.5, notaTarifa: "tarifa de ejemplo" };
  },
});

const provider = createOllamaProvider({
  baseUrl: BASE_URL,
  model: MODEL,
  options: { temperature: 0, num_ctx: 2048, num_predict: 256 },
  keep_alive: "5m",
});
const agent = createAgent({ provider, tools: [cotizarEnvio], limits: { maxToolRounds: 4, timeoutMs: 90_000 } });

function nuevaSesion() {
  return agent.createSession({
    id: `demo-form-ollama-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
    system:
      "Eres un asistente de envíos, breve y en español. Usa SIEMPRE la herramienta cotizar_envio_form " +
      "para cotizar; si te falta la ciudad, llámala con solo pesoKg (la herramienta preguntará). " +
      "Cuando recibas las respuestas, da el resultado final sin volver a preguntar.",
  });
}

const bloqueDe = (envelope) => envelope.content.find((b) => b.type === "question");
const textoDe = (envelope) => envelope.content.filter((b) => b.type === "text").map((b) => b.text).join(" ");

function mostrarFormulario(block) {
  console.log("   formVersion:", block.formVersion, "| questionId:", block.questionId);
  for (const field of block.fields) {
    const opciones = field.options?.map((o) => `${o.id}=${o.label}`).join(", ") ?? "—";
    console.log(`   ${field.id} [${field.type}${field.required ? ", required" : ""}]: ${field.label} · ${opciones}`);
  }
}

// El host construye `answers` con los ids del bloque (no parsea el texto).
function responder(block) {
  const answers = {};
  for (const field of block.fields) {
    if (field.type === "single_select") answers[field.id] = field.options[0].id;
    else if (field.type === "multi_select") answers[field.id] = [field.options[0].id];
    else if (field.type === "number") answers[field.id] = 2;
    else if (field.type === "boolean") answers[field.id] = true;
    else answers[field.id] = "entrega en oficina";
  }
  return answers;
}

// 1) Turno real: el modelo decide preguntar; la tool emite el formulario v2.
const session = nuevaSesion();
const t0 = Date.now();
const primera = await session.send({ messageId: "u-1", text: "Cotiza el envío de un paquete de 2 kg." });
console.log(`1) ${Date.now() - t0} ms · Estado: ${primera.status} · warnings: ${primera.warnings.map((w) => w.code).join(", ") || "ninguno"}`);
const block = bloqueDe(primera);
if (!block || block.formVersion !== 2) {
  console.error("✖ El modelo no pidió el formulario v2. Contenido:", JSON.stringify(primera.content));
  console.error("  Prueba con AGENTKIT_MODEL=qwen2.5:3b-instruct (modelo verificado para este demo).");
  process.exit(1);
}
mostrarFormulario(block);

// 2) Reanudación real con respuestas estructuradas.
const answers = responder(block);
console.log("2) answers:", JSON.stringify(answers));
const t1 = Date.now();
const segunda = await session.send({
  messageId: "u-2",
  text: "",
  replyToMessageId: block.questionId,
  answers,
});
console.log(`   ${Date.now() - t1} ms · Estado: ${segunda.status} · warnings: ${segunda.warnings.map((w) => w.code).join(", ") || "ninguno"}`);
console.log("   Respuesta del modelo:", textoDe(segunda).slice(0, 300) || "(sin texto)");
console.log("   Tools ejecutadas:", segunda.toolExecutions.map((t) => `${t.tool}:${t.ok ? "ok" : "fail"}`).join(", ") || "ninguna");

// 3) Opcional: re-emisión acotada con una respuesta inválida (otra sesión).
if (CON_RUTA_INVALIDA) {
  const sesion2 = nuevaSesion();
  const pausa = await sesion2.send({ messageId: "v-1", text: "Cotiza el envío de un paquete de 2 kg." });
  const idViejo = bloqueDe(pausa).questionId;
  const historiaAntes = sesion2.exportState().session.history.length;
  const invalida = await sesion2.send({
    messageId: "v-2", text: "", replyToMessageId: idViejo, answers: { f1: "id-que-no-existe" },
  });
  const idNuevo = bloqueDe(invalida)?.questionId;
  console.log("3) Inválida:", invalida.status, "| warning:", invalida.warnings.map((w) => w.code).join(", ") || "ninguno");
  console.log("   questionId nuevo:", Boolean(idNuevo && idNuevo !== idViejo), "| historial sin cambios:", sesion2.exportState().session.history.length === historiaAntes);
  const arreglada = await sesion2.send({
    messageId: "v-3", text: "", replyToMessageId: idNuevo, answers: responder(bloqueDe(invalida)),
  });
  console.log("4) Corregida:", arreglada.status, "|", textoDe(arreglada).slice(0, 200));
}

console.log(`
E2E real contra Ollama: el bloque v2 fue generado por una tool del host, la
respuesta viajó en send({ answers }) y el modelo produjo la respuesta final.
Sin Ollama usa demo-12-formularios.mjs (guion determinista).
`);
