#!/usr/bin/env node
/**
 * demo-09-compaction.mjs — La compactación también avisa al host.
 *
 * Cuando la conversación se hace larga, la sesión resume el historial. Eso
 * tarda y cambia lo que ve el usuario (el modelo "olvida" los mensajes viejos),
 * así que el host necesita enterarse igual que con las tools:
 *
 *   - `compaction.started`  → "estoy resumiendo la conversación…" (con
 *     `before` y `beforeTokens`, para poder mostrarlo).
 *   - `compaction.finished` → trae campos planos `before`/`after`/`dropped`/
 *     `summaryChars`/`truncated`, y `stats` completo por si hace falta.
 *
 * Y lo importante en un bot multi-chat: el par lleva `scopeId`, `sessionId` y
 * `messageId` (el mensaje del usuario que disparó el turno), así que el
 * adaptador sabe en qué chat pintar el "resumiendo…" sin mapas paralelos.
 *
 * Disparadores que existen: `auto:compactAtMessages`, `auto:compactAtTokens`,
 * `auto:maxHistoryMessages`, `manual` (`session.compact()`), `provider-switch`.
 * La manual no lleva `messageId` porque no hay turno en curso: es intencional.
 *
 * Ejecutar sin Ollama (guion fijo) o con Ollama real:
 *   node demo/demo-09-compaction.mjs
 *   OLLAMA_URL=http://127.0.0.1:11434 AGENTKIT_MODEL=qwen3.5:0.8b node demo/demo-09-compaction.mjs
 */
const OLLAMA_URL = process.env.OLLAMA_URL ?? null;
const MODEL = process.env.AGENTKIT_MODEL ?? "qwen3.5:0.8b";
const CHAT = process.env.SCOPE_ID ?? "chat-42";

import { createRuntime, createOllamaProvider, EVENT_TYPES } from "../src/index.js";

// --- Proveedor ------------------------------------------------------------
// Sin OLLAMA_URL, un guion fijo devuelve respuestas cada vez más largas: basta
// para llenar el historial y disparar la compactación (que además usa el
// proveedor para resumir, así que responde a cualquier petición).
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
      const text = `Respuesta ${round}: sobre "${lastUser?.content?.slice(0, 40) ?? "?"}" diría que ${"conviene mirarlo con calma y comprobar los detalles ".repeat(4)}`;
      return { message: { role: "assistant", content: text }, usage: { inputTokens: 40, outputTokens: 30 } };
    },
  };
}

const provider = OLLAMA_URL
  ? createOllamaProvider({ baseUrl: OLLAMA_URL, model: MODEL })
  : scriptedProvider();
console.log(`proveedor: ${OLLAMA_URL ? `ollama (${MODEL})` : "guion fijo (sin red)"}\nchat: ${CHAT}\n`);

// --- Host: pintar los avisos en el chat correcto --------------------------
const rt = createRuntime({
  provider,
  tools: [],
  // Con 6 mensajes en el historial se dispara `auto:compactAtMessages`.
  limits: { compactAtMessages: 6, maxHistoryMessages: 20 },
  hooks: {
    onEvent: (event) => {
      const who = `[${event.scopeId ?? "—"} msg=${event.messageId ?? "—"}]`;
      if (event.type === EVENT_TYPES.COMPACTION_STARTED) {
        console.log(`${who} ⏳ resumiendo la conversación (${event.before} mensajes, ${event.beforeTokens} tok) — ${event.reason}`);
      } else if (event.type === EVENT_TYPES.COMPACTION_FINISHED) {
        const bytes = event.summaryChars ? `, resumen ${event.summaryChars} chars` : "";
        const cut = event.truncated ? " (resumen recortado)" : "";
        console.log(`${who} ✅ compactado ${event.before} → ${event.after} mensajes (${event.dropped} fuera${bytes})${cut}`);
      } else if (event.type === EVENT_TYPES.TURN_COMPLETED) {
        console.log(`${who} ✔ turno completado`);
      }
    },
  },
});

// --- Conversación larga ---------------------------------------------------
const preguntas = [
  "¿Qué miro primero al revisar un bot de Telegram?",
  "¿Y los permisos del bot?",
  "¿Cómo evito que dos usuarios se pisen?",
  "¿Las tools necesitan timeout?",
  "¿Qué hago con los mensajes largos?",
  "¿Y si el modelo no alcanza el contexto?",
  "¿Cuándo conviene resumir en vez de recortar?",
  "¿Cómo pruebo todo esto sin gastar tokens?",
];

for (const [index, texto] of preguntas.entries()) {
  const result = await rt.send({ scopeId: CHAT, messageId: `m${index + 1}`, text: texto });
  const status = result.envelope?.status;
  if (status !== "completed") console.log(`  (turno ${index + 1}: ${status})`);
}

// --- Compactación manual --------------------------------------------------
// Desde un panel de administración: no hay turno, así que no hay `messageId`.
console.log("\ncompactación manual (sin turno en curso):");
const session = await rt.getSession(CHAT);
await session.compact({ reason: "manual" });

console.log("\nListo: el par started/finished permite abrir y cerrar el aviso en cada chat,");
console.log("y los números planos evitan que el host tenga que leer `stats`.");
