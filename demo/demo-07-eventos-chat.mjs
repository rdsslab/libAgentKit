#!/usr/bin/env node
/**
 * demo-07-eventos-chat.mjs — Eventos con identidad para un bot multi-chat.
 *
 * El caso real: un bot de Telegram con varios usuarios y grupos. Cuando una
 * herramienta tarda (una búsqueda en internet, un `fetch_page`), el usuario
 * necesita ver "consultando internet…" EN SU CHAT, y saber cuándo termina.
 *
 * Este demo muestra lo que hace falta para eso:
 *
 *   - `hooks.onEvent` en `createRuntime` recibe TODOS los eventos, también los
 *     de la sesión (`turn.*`, `tool.*`, `model.*`).
 *   - Cada evento lleva `scopeId` (el chat), `sessionId` y `messageId` (el
 *     mensaje del usuario que lo provocó), así que el adaptador sabe a dónde
 *     mandar la notificación sin mantener un mapa paralelo.
 *   - `tool.started` abre el indicador y `tool.finished` lo cierra; las tools
 *     rechazadas no emiten `started` (no hay nada que esperar).
 *
 * Ejecutar sin Ollama (guion fijo) o con Ollama real:
 *   node demo/demo-07-eventos-chat.mjs
 *   OLLAMA_URL=http://127.0.0.1:11434 AGENTKIT_MODEL=qwen3.5:0.8b node demo/demo-07-eventos-chat.mjs
 */
const OLLAMA_URL = process.env.OLLAMA_URL ?? null;
const MODEL = process.env.AGENTKIT_MODEL ?? "qwen3.5:0.8b";

import { createRuntime, createOllamaProvider, defineTool, EVENT_TYPES } from "../src/index.js";

// --- Una tool que "tarda", como una búsqueda real -------------------------
const buscarWeb = defineTool({
  name: "buscar_web",
  description: "Busca en internet y devuelve resultados.",
  parameters: {
    type: "object",
    properties: { consulta: { type: "string", description: "Texto a buscar" } },
    required: ["consulta"],
    additionalProperties: false,
  },
  output: "json",
  annotations: { readOnly: true, openWorld: true },
  handler: async ({ consulta }, ctx) => {
    // En un caso real: fetch con `ctx.signal` para poder cancelar.
    await new Promise((resolve) => setTimeout(resolve, 250));
    return { consulta, resultados: [`Resultado de ejemplo para "${consulta}"`] };
  },
});

// --- Proveedor ------------------------------------------------------------
// Sin OLLAMA_URL no hace falta servidor: un guion fijo pide la tool y luego
// contesta, suficiente para ver el ciclo completo de eventos.
function scriptedProvider() {
  let round = 0;
  return {
    id: "scripted",
    model: "scripted",
    capabilities: async () => ({ vision: { value: false, source: "declared" } }),
    refreshCapabilities: async () => ({}),
    chat: async ({ messages }) => {
      round += 1;
      const lastUser = [...messages].reverse().find((message) => message.role === "user");
      // Primera vuelta de cada conversación: pedir la tool. Después: contestar.
      const alreadyUsedTool = messages.some((message) => message.role === "tool");
      if (!alreadyUsedTool && lastUser) {
        return {
          text: "",
          toolCalls: [{ id: `call-${round}`, name: "buscar_web", arguments: { consulta: lastUser.text } }],
          usage: null,
        };
      }
      return { text: `He consultado: ${lastUser?.text ?? ""}`, toolCalls: [], usage: null };
    },
  };
}

const provider = OLLAMA_URL ? createOllamaProvider({ baseUrl: OLLAMA_URL, model: MODEL }) : scriptedProvider();

// --- "Adaptador de Telegram": un indicador por chat ----------------------
const indicadores = new Map(); // scopeId → Set(callId) con tool en curso

function pintar(scopeId) {
  const abiertas = indicadores.get(scopeId) ?? new Set();
  const etiqueta = {
    "tg:grupo:123": "Grupo · Soporte",
    "tg:chat:456": "Ana (privado)",
    "tg:chat:789": "Luis (privado)",
  }[scopeId] ?? scopeId;
  if (abiertas.size === 0) console.log(`  [${etiqueta}] ✅ listo`);
  else console.log(`  [${etiqueta}] … trabajando (${[...abiertas].join(", ")})`);
}

const runtime = createRuntime({
  provider,
  tools: [buscarWeb],
  limits: { maxToolRounds: 3 },
  hooks: {
    onEvent(event) {
      switch (event.type) {
        case EVENT_TYPES.TOOL_STARTED: {
          // El adaptador abre el indicador EN EL CHAT del evento.
          const set = indicadores.get(event.scopeId) ?? new Set();
          set.add(event.tool);
          indicadores.set(event.scopeId, set);
          console.log(`  [${event.scopeId}] → mostrando "consultando ${event.tool}…" para ${event.messageId}`);
          pintar(event.scopeId);
          break;
        }
        case EVENT_TYPES.TOOL_FINISHED: {
          const set = indicadores.get(event.scopeId) ?? new Set();
          set.delete(event.tool);
          indicadores.set(event.scopeId, set);
          console.log(`  [${event.scopeId}] ← ${event.tool} ${event.ok ? "ok" : `falló (${event.code})`} en ${event.durationMs} ms`);
          pintar(event.scopeId);
          break;
        }
        case EVENT_TYPES.TOOL_REJECTED:
          // Rechazada: no hubo `started`, así que no hay indicador que cerrar.
          console.log(`  [${event.scopeId}] ✖ tool rechazada: ${event.tool} (${event.code})`);
          break;
        case EVENT_TYPES.TURN_COMPLETED:
          console.log(`  [${event.scopeId}] turno ${event.status} en ${event.durationMs} ms (responde a ${event.inReplyTo})`);
          break;
        default:
          break;
      }
    },
  },
});

// --- Tres conversaciones a la vez ----------------------------------------
// Dos usuarios privados y un grupo: cada uno con su scope y su indicador.
console.log("Enviando 3 mensajes a la vez a 3 chats distintos…\n");
const respuestas = await Promise.all([
  runtime.send({ scopeId: "tg:chat:456", messageId: "tg-msg-1", text: "precio del dólar hoy" }),
  runtime.send({ scopeId: "tg:grupo:123", messageId: "tg-msg-2", text: "versión LTS de Node" }),
  runtime.send({ scopeId: "tg:chat:789", messageId: "tg-msg-3", text: "clima en Quito" }),
]);

console.log("\n--- Respuestas entregadas por chat ---");
for (const { envelope, scopeId } of respuestas) {
  const texto = envelope.content.filter((bloque) => bloque.type === "text").map((bloque) => bloque.text).join(" ");
  console.log(`  ${scopeId}: ${texto.slice(0, 70)}`);
}

console.log(`
Lo importante del demo:
  · cada evento trae scopeId + sessionId + messageId: no hace falta mantener
    un mapa paralelo chat → sesión (que es donde se cuelan los bugs);
  · tool.started/finished son el par para abrir y cerrar el indicador;
  · con 3 chats concurrentes los indicadores no se cruzan.
`);
