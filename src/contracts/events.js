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
  TOOL_EXECUTED: "tool.executed",
  QUESTION_ASKED: "question.asked",
  ARTIFACT_START: "artifact.start",
  ARTIFACT_CHUNK: "artifact.chunk",
  ARTIFACT_END: "artifact.end",
  COMPACTION_STARTED: "compaction.started",
  COMPACTION_FINISHED: "compaction.finished",
  PROVIDER_CHANGED: "provider.changed",
  SESSION_QUEUED: "session.queued",
  SESSION_RESET: "session.reset",
  SESSION_EVICTED: "session.evicted",
  WARNING: "warning",
});

/**
 * @param {((event: object) => void)|null|undefined} onEvent host listener
 * @param {{ redaction?: "metadata"|"none" }} [options]
 * @returns {(type: string, data?: object) => void}
 */
export function createEmitter(onEvent, { redaction = "metadata" } = {}) {
  return function emit(type, data = {}) {
    if (typeof onEvent !== "function") return;
    const event = { type, at: new Date().toISOString(), ...data };
    try {
      onEvent(event);
    } catch {
      // Host listener errors are ignored by contract (paso 2, §6).
    }
  };
}
