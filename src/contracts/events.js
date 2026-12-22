/**
 * Basic instrumentation (paso 2, §6/§9): metadata-only events by default.
 * Listener errors are swallowed — a broken host listener must never break a
 * turn. No message content, tool arguments or tool results travel in events
 * unless the host opts into `redaction: "none"` for its own deployment.
 */

export const EVENT_TYPES = Object.freeze({
  TURN_STARTED: "turn.started",
  TURN_COMPLETED: "turn.completed",
  MODEL_REQUEST: "model.request",
  MODEL_RESPONSE: "model.response",
  TOOL_REQUESTED: "tool.requested",
  TOOL_REJECTED: "tool.rejected",
  // Par de ejecución para UX: `started` abre el indicador ("consultando
  // internet…"), `finished` lo cierra. `tool.requested` llega antes (el modelo
  // lo pidió, aún puede rechazarse) y `tool.executed` se mantiene como alias de
  // `finished` por compatibilidad con hosts ya desplegados.
  TOOL_STARTED: "tool.started",
  TOOL_FINISHED: "tool.finished",
  TOOL_EXECUTED: "tool.executed",
  TOOL_BATCH_PARALLEL: "tool.batch_parallel",
  QUESTION_ASKED: "question.asked",
  ARTIFACT_START: "artifact.start",
  ARTIFACT_CHUNK: "artifact.chunk",
  ARTIFACT_END: "artifact.end",
  COMPACTION_STARTED: "compaction.started",
  COMPACTION_FINISHED: "compaction.finished",
  // Issue #30: un hilo se cerró — su resumen se plegó en el de la base y sus
  // mensajes crudos se descartaron (reclaim de RAM/state). Payload: { threadId,
  // folded, droppedEntries, summaryChars }.
  THREAD_CLOSED: "thread.closed",
  // Multi-agente (D-17): par de delegación del orquestador. `started` abre el
  // trabajo delegado, `finished` lo cierra. Payload SOLO metadatos: { worker,
  // childSessionId, childMessageId, taskChars? } en started; { worker, ok,
  // status, durationMs, childSessionId, childMessageId, warnings } en finished.
  // El texto de la tarea y el resultado NO viajan en eventos.
  DELEGATE_STARTED: "delegate.started",
  DELEGATE_FINISHED: "delegate.finished",
  PROVIDER_CHANGED: "provider.changed",
  SESSION_QUEUED: "session.queued",
  SESSION_RESET: "session.reset",
  SESSION_EVICTED: "session.evicted",
  WARNING: "warning",
});

const EMPTY_CONTEXT = Object.freeze({});

/**
 * @param {((event: object) => void)|null|undefined} onEvent host listener
 * @param {object} [options]
 * @param {"metadata"|"none"} [options.redaction]
 * @param {object|(() => object)|null} [options.context] identidad que viaja en
 *   TODOS los eventos (`scopeId`, `sessionId`, `messageId`). Un bot con varios
 *   chats necesita saber a cuál pertenece cada evento: antes solo `turn.*` lo
 *   llevaba y `tool.*`/`model.*` salían anónimos, así que el adaptador no podía
 *   enrutar la notificación al chat correcto. Puede ser un objeto o una función
 *   (para leer el messageId del turno en curso en el momento de emitir).
 * @returns {(type: string, data?: object) => void}
 */
export function createEmitter(onEvent, { redaction = "metadata", context = null } = {}) {
  return function emit(type, data = {}) {
    if (typeof onEvent !== "function") return;
    let identity = EMPTY_CONTEXT;
    if (typeof context === "function") {
      try { identity = context() ?? EMPTY_CONTEXT; } catch { identity = EMPTY_CONTEXT; }
    } else if (context && typeof context === "object") {
      identity = context;
    }
    // La identidad va primero para que un `data` explícito siempre pueda mandar.
    const event = { type, at: new Date().toISOString(), ...identity, ...data };
    try {
      onEvent(event);
    } catch {
      // Host listener errors are ignored by contract (paso 2, §6).
    }
  };
}
