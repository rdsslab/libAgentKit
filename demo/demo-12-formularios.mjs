#!/usr/bin/env node
/**
 * demo-12-formularios.mjs — Formularios estructurados al usuario (issue #31, v2).
 *
 * `demo-08` muestra el menú de texto (v1). Aquí el modelo pide un formulario
 * tipado: el bloque `question` llega con `formVersion: 2` y `fields[]`, y el
 * host responde con `send({ answers })` usando los ids que asignó el kit.
 *
 * Lo que se aprende aquí:
 *   - El GUI solo necesita el JSON del bloque: `fields[].type`, `label`,
 *     `required` y `options[]` (con ids estables `f1…`, `o1…`).
 *   - Se reanuda con `replyToMessageId: questionId` + `answers: { f1: "o1", … }`.
 *   - Una respuesta inválida re-emite el formulario (nuevo `questionId`,
 *     warning `FORM_FIELD_INVALID`, sin ensuciar el historial); la respuesta
 *     válida a ese NUEVO id cierra el turno.
 *
 * Sin Ollama (guion fijo) o con Ollama real:
 *   node demo/demo-12-formularios.mjs
 *   OLLAMA_URL=http://127.0.0.1:11434 AGENTKIT_MODEL=qwen3.5:0.8b node demo/demo-12-formularios.mjs
 *
 * Con un modelo real, `ask_user` con `questions` necesita un modelo que siga
 * bien el esquema; el riesgo en ≤2B está medido en docs/ADAPTADORES.md y por
 * eso `askUserForm` es opt-in.
 */
const OLLAMA_URL = process.env.OLLAMA_URL ?? null;
const MODEL = process.env.AGENTKIT_MODEL ?? "qwen3.5:0.8b";

import { createAgent, createOllamaProvider } from "../src/index.js";

const OLLAMA = OLLAMA_URL ? createOllamaProvider({ baseUrl: OLLAMA_URL, model: MODEL }) : null;

const PREGUNTAS = [
  { type: "single_select", label: "¿De qué ciudad?", required: true, options: [{ label: "Quito" }, { label: "Guayaquil" }] },
  { type: "multi_select", label: "¿Qué quieres incluir?", required: false, options: [{ label: "Pronóstico" }, { label: "Lluvia" }], constraints: { maxSelect: 2 } },
  { type: "text", label: "¿Algo que añadir?", required: false, constraints: { maxLength: 120 } },
];

/**
 * Proveedor de guion: primera llamada pide el formulario; la segunda, ya con
 * `[Form answers]` en el prompt, contesta. Guarda las llamadas para mostrar lo
 * que ve el modelo (labels, nunca ids).
 */
function scriptedProvider() {
  let turn = 0;
  const calls = [];
  return {
    id: "scripted",
    model: "scripted",
    calls,
    capabilities: async () => ({ vision: { value: false, source: "declared" } }),
    refreshCapabilities: async () => ({}),
    chat: async ({ messages }) => {
      const lastUser = [...messages].reverse().find((m) => m.role === "user");
      const userText = lastUser?.text ?? "";
      calls.push({ messages: structuredClone(messages) });
      turn += 1;
      if (userText.includes("[Form answers]")) {
        const respuestas = userText.split("\n").filter((linea) => linea.includes("(¿")).join(" | ");
        return { text: `Listo: ${respuestas || "formulario respondido"}`, toolCalls: [], usage: null };
      }
      return {
        text: "",
        toolCalls: [{ id: `c${turn}`, name: "ask_user", arguments: { questions: PREGUNTAS } }],
        usage: null,
      };
    },
  };
}

const provider = OLLAMA ?? scriptedProvider();

// `askUserForm: true` activa el parámetro `questions` del ask_user integrado.
// Sin la flag el menú sigue siendo v1, byte-idéntico al histórico.
const agent = createAgent({ provider, tools: [], askUserForm: true, limits: { maxToolRounds: 4 } });
const nuevaSesion = (id) => agent.createSession({ id, system: "Eres un asistente del clima. Pregunta los datos que falten." });

const bloqueFormulario = (envelope) => envelope.content.find((b) => b.type === "question");

function mostrarBloque(block) {
  console.log("   formVersion:", block.formVersion, "| questionId:", block.questionId);
  for (const field of block.fields) {
    const opciones = field.options?.map((o) => `${o.id}=${o.label}`).join(", ") ?? "—";
    console.log(`   ${field.id} [${field.type}${field.required ? ", required" : ""}]: ${field.label} · opciones: ${opciones}`);
  }
  console.log("   text (ruta de degradación):", JSON.stringify(block.text));
}

// 1) El turno se pausa con un formulario auto-descriptivo.
const session = nuevaSesion("demo-form-1");
const primera = await session.send({ text: "Quiero el pronóstico del fin de semana" });
console.log("1) Estado:", primera.status, "| responde a:", primera.inReplyTo);
mostrarBloque(bloqueFormulario(primera));

// 2) El host construye la respuesta con los ids del bloque (no con texto parseado).
// Ojo: los ids de opción son POR CAMPO (f1 y f2 tienen su propia o1/o2).
const id = bloqueFormulario(primera).questionId;
const respondido = await session.send({
  text: "",
  replyToMessageId: id,
  answers: { f1: "o1", f2: ["o1"], f3: "viento fuerte" },
});
console.log("2) Reanudado:", respondido.status, "| warnings:", respondido.warnings.map((w) => w.code).join(", ") || "ninguno");
console.log("   Respuesta:", respondido.content.filter((b) => b.type === "text").map((b) => b.text).join(" ").slice(0, 180));
if (provider.calls?.length) {
  const ultimoUsuario = [...provider.calls.at(-1).messages].reverse().find((m) => m.role === "user");
  console.log("   Lo que ve el modelo:", ultimoUsuario?.text.split("\n").filter((l) => l.includes("[Form answers]") || l.includes("(¿")).join(" "));
}

// 3) Respuesta inválida: se re-emite con NUEVO questionId y sin commit.
const sesion2 = nuevaSesion("demo-form-2");
const pausa = await sesion2.send({ text: "Otro pronóstico" });
const idViejo = bloqueFormulario(pausa).questionId;
const historiaAntes = sesion2.exportState().session.history.length;
const invalida = await sesion2.send({
  text: "",
  replyToMessageId: idViejo,
  answers: { f1: "no-existe" },
});
console.log("3) Inválida:", invalida.status, "| warnings:", invalida.warnings.map((w) => w.code).join(", ") || "ninguno");
console.log("   questionId nuevo:", bloqueFormulario(invalida)?.questionId !== idViejo, "| historial sin cambios:", sesion2.exportState().session.history.length === historiaAntes);

// 4) La respuesta válida va al questionId de la re-emisión.
const idNuevo = bloqueFormulario(invalida).questionId;
const arreglada = await sesion2.send({
  text: "",
  replyToMessageId: idNuevo,
  answers: { f1: "o2" },
});
console.log("4) Corregida:", arreglada.status);

console.log(`
Lo importante del demo:
  · el bloque v2 es auto-descriptivo: el GUI arma los controles con fields[], sin parsear text;
  · se responde con answers { f1: "o1", f2: ["o1"], … } (ids por campo) y replyToMessageId = questionId;
  · inválido → re-emisión con nuevo questionId, warning FORM_FIELD_INVALID y sin commit;
  · texto crudo sin answers → fallback inmediato (FORM_RAW_ANSWER), y sin responder → QUESTION_EXPIRED.
`);
