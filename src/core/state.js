/**
 * Session state export/import (v2 §11.2; paso 2, §13). Versioned, validated,
 * without secrets and without attachment bytes — attachments become external
 * references the host owns. `state` and `history` are mutually exclusive on
 * session creation (D-10): no silent precedence.
 */

import { AgentKitError } from "../contracts/errors.js";
import { isValidId } from "./ids.js";
import { isValidFormSnapshot } from "./forms.js";

export const STATE_KIND = "agentkit.session-state";
export const STATE_VERSION = 2;

const VALID_ROLES = new Set(["user", "assistant"]);

/** Build the exportable state of a session. */
export function buildSessionState({ id, system, history, summary, pendingQuestion, toolNames, limits, sessionUsage, scopeId = null, policyFingerprint = null, recentMessageIds = null, auditDroppedCount = 0, threads = null }) {
  // Issue #30: overlays por hilo (send({ threadId })). Se serializan como un
  // objeto { threadId: { entries, summary } } — mismo formato de entry que la
  // base (serializeHistoryEntry), así que un estado viejo (sin `threads`) se
  // importa sin cambios y los hosts que no usan hilos nunca lo ven.
  const serializedThreads = {};
  if (threads && typeof threads[Symbol.iterator] === "function") {
    for (const [threadId, thread] of threads) {
      serializedThreads[threadId] = {
        entries: (thread.entries ?? []).map((entry) => serializeHistoryEntry(entry, {
          retainBytes: limits?.retainAttachmentBytes === true,
        })),
        ...(thread.summary ? { summary: thread.summary } : {}),
      };
    }
  }
  return {
    version: STATE_VERSION,
    kind: STATE_KIND,
    exportedAt: new Date().toISOString(),
    session: {
      id,
      ...(typeof scopeId === "string" && scopeId ? { scopeId } : {}),
      ...(system != null ? { system } : {}),
      history: history.map((entry) => serializeHistoryEntry(entry, {
        retainBytes: limits?.retainAttachmentBytes === true,
      })),
      ...(summary ? { summary } : {}),
      ...(pendingQuestion ? { pendingQuestion } : {}),
      toolNames: [...toolNames],
      limits: { ...limits },
      ...(sessionUsage ? { sessionUsage } : {}),
      ...(Array.isArray(recentMessageIds) ? { recentMessageIds: recentMessageIds.slice(-256) } : {}),
      ...(Number.isInteger(auditDroppedCount) && auditDroppedCount > 0 ? { auditDroppedCount } : {}),
      ...(policyFingerprint ? { policyFingerprint } : {}),
      ...(Object.keys(serializedThreads).length > 0 ? { threads: serializedThreads } : {}),
    },
  };
}

function serializeHistoryEntry(entry, { retainBytes = false } = {}) {
  // Attachment bytes never leave the process uninvited: solo metadatos, SALVO
  // que el host los invite explícitamente con limits.retainAttachmentBytes.
  // Antes el flag era un knob muerto: llenaba la memoria del proceso con los
  // bytes (session.#userEntry) y serializeHistoryEntry los eliminaba SIEMPRE,
  // así que ni el estado persistido ni el modelo los veían jamás. Viajan como
  // base64 (`bytesBase64`) para no hinchar el JSON con el formato de Buffer.
  const attachments = (entry.attachments ?? []).map((a) => ({
    name: a.name,
    mimeType: a.mimeType,
    sizeBytes: a.sizeBytes,
    ...(typeof a.sha256 === "string" && a.sha256 ? { sha256: a.sha256 } : {}),
    ...(typeof a.ref === "string" && a.ref ? { ref: a.ref } : {}),
    ...(retainBytes && Buffer.isBuffer(a.bytes) && a.bytes.length > 0
      ? { bytesBase64: a.bytes.toString("base64") }
      : {}),
  }));
  const q = Number.isInteger(entry.q) && entry.q >= 0 ? entry.q : 0;
  const noResponse = entry.noResponse && typeof entry.noResponse === "object" && typeof entry.noResponse.reason === "string"
    ? { reason: entry.noResponse.reason }
    : null;
  return {
    messageId: entry.messageId,
    role: entry.role,
    text: entry.text ?? "",
    // 2d (D-15): el andamiaje del host viaja como metadato de auditoría; no
    // forma parte del texto de conversación ni entra en los resúmenes.
    ...(typeof entry.hostPrefix === "string" && entry.hostPrefix ? { hostPrefix: entry.hostPrefix } : {}),
    ...(entry.status ? { status: entry.status } : {}),
    ...(noResponse ? { noResponse } : {}),
    ...(q > 0 ? { q } : {}),
    ...(entry.at ? { at: entry.at } : {}),
    ...(attachments.length > 0 ? { attachments } : {}),
  };
}

/**
 * Validate and normalize an exported state for re-initialization.
 * Throws AgentKitError(STATE_INVALID) on any violation.
 */
export function parseSessionState(state) {
  if (!state || typeof state !== "object") throw new AgentKitError("STATE_INVALID", "state must be an object");
  if (state.kind !== STATE_KIND) throw new AgentKitError("STATE_INVALID", `state.kind must be "${STATE_KIND}"`);
  if (state.version !== STATE_VERSION) {
    // v4: an incompatible state VERSION is not corruption — the host may
    // discard it and start clean (SESSION_RESET), so it gets its own code.
    throw new AgentKitError("STATE_INCOMPATIBLE", `unsupported state version: ${state.version} (expected ${STATE_VERSION})`);
  }
  const session = state.session;
  if (!session || typeof session !== "object") throw new AgentKitError("STATE_INVALID", "state.session is missing");
  if (typeof session.id !== "string" || !isValidId(session.id)) {
    throw new AgentKitError("STATE_INVALID", "state.session.id is missing or invalid");
  }
  const history = validateHistoryEntries(session.history ?? []);
  return {
    id: session.id,
    scopeId: typeof session.scopeId === "string" ? session.scopeId : session.id,
    system: typeof session.system === "string" ? session.system : null,
    history,
    // 1.23.1 (R4): el historial se validaba entrada por entrada, pero el
    // resumen pasaba tal cual: un `summary.text` no string se inyectaba en el
    // system prompt como "undefined". Mismo rigor que el historial.
    summary: validateSummary(session.summary),
    pendingQuestion: validatePendingQuestion(session.pendingQuestion),
    toolNames: Array.isArray(session.toolNames) ? session.toolNames : [],
    policyFingerprint: typeof session.policyFingerprint === "string" ? session.policyFingerprint : null,
    recentMessageIds: Array.isArray(session.recentMessageIds) ? session.recentMessageIds.filter((x) => typeof x === "string") : [],
    auditDroppedCount: Number.isInteger(session.auditDroppedCount) ? session.auditDroppedCount : 0,
    sessionUsage: parseSessionUsage(session.sessionUsage),
    // Issue #30: overlays por hilo. Ausente/vacío = sesión plana (histórico).
    threads: parseThreads(session.threads),
  };
}

/**
 * 1.23.1 (R4): el resumen importado debe ser un objeto con `text: string` —
 * es lo único que el kit exige (se inyecta en el system prompt). Campos
 * extra se toleran (summarizers propios del host). Un `text` que no sea
 * string haría que el prompt llevara "undefined": se rechaza con el mismo
 * rigor que el historial.
 */
function validateSummary(summary) {
  if (summary == null) return null;
  if (!summary || typeof summary !== "object" || Array.isArray(summary)) {
    throw new AgentKitError("STATE_INVALID", "state.session.summary must be an object");
  }
  if (typeof summary.text !== "string") {
    throw new AgentKitError("STATE_INVALID", "state.session.summary.text must be a string");
  }
  return summary;
}

/**
 * 1.23.1 (R4): una pregunta pendiente importada debe ser un objeto.
 * Issue #31: si trae `form` (snapshot del formulario para validar
 * send({ answers })), el snapshot debe tener `fields` usable — un snapshot
 * corrupto no debe reventar el turno siguiente.
 */
function validatePendingQuestion(pendingQuestion) {
  if (pendingQuestion == null) return null;
  if (!pendingQuestion || typeof pendingQuestion !== "object" || Array.isArray(pendingQuestion)) {
    throw new AgentKitError("STATE_INVALID", "state.session.pendingQuestion must be an object");
  }
  if (pendingQuestion.form != null && !isValidFormSnapshot(pendingQuestion.form)) {
    throw new AgentKitError("STATE_INVALID", "state.session.pendingQuestion.form must carry a usable fields array");
  }
  return pendingQuestion;
}

/**
 * Issue #30: normaliza el mapa de hilos importado. Cada hilo es
 * { entries, summary }; los entries se validan con la misma reglas que la base
 * (validateHistoryEntries). Un hilo malformado se descarta (no rompe el
 * import): los overlays son optimización de contexto, no dato primario.
 */
function parseThreads(raw) {
  const threads = new Map();
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return threads;
  for (const [threadId, thread] of Object.entries(raw)) {
    if (!thread || typeof thread !== "object") continue;
    try {
      threads.set(threadId, {
        entries: validateHistoryEntries(Array.isArray(thread.entries) ? thread.entries : []),
        // 1.23.1 (R4): misma validación que el resumen de la base; un hilo con
        // resumen malformado se descarta completo (regla ya documentada).
        summary: validateSummary(thread.summary),
      });
    } catch { /* hilo malformado: se descarta */ }
  }
  return threads;
}

/**
 * Cuotas operativas de la sesión (Paso 3). `wallClockMs` se ignora a propósito:
 * mide la vida del proceso, no el trabajo acumulado, y restaurarlo podría
 * caducar una sesión recién abierta.
 */
function parseSessionUsage(raw) {
  const usage = raw && typeof raw === "object" ? raw : {};
  return {
    turns: Number.isInteger(usage.turns) && usage.turns >= 0 ? usage.turns : 0,
    toolCalls: Number.isInteger(usage.toolCalls) && usage.toolCalls >= 0 ? usage.toolCalls : 0,
  };
}

/**
 * Validate imported raw history entries (D-06): ids, order, roles,
 * references. Tool rounds are internal to a turn and are not part of stored
 * history — `role: "tool"` entries are rejected with a clear message.
 */
export function validateHistoryEntries(entries) {
  if (!Array.isArray(entries)) throw new AgentKitError("HISTORY_INVALID", "history must be an array");
  const seen = new Set();
  return entries.map((entry, position) => {
    if (!entry || typeof entry !== "object") {
      throw new AgentKitError("HISTORY_INVALID", `history[${position}] must be an object`);
    }
    if (entry.role === "tool") {
      throw new AgentKitError(
        "HISTORY_INVALID",
        `history[${position}]: tool messages are turn-internal; import only user/assistant entries`,
      );
    }
    if (!VALID_ROLES.has(entry.role)) {
      throw new AgentKitError("HISTORY_INVALID", `history[${position}]: invalid role "${entry.role}"`);
    }
    const messageId = typeof entry.messageId === "string" && entry.messageId.length > 0
      ? entry.messageId
      : `imported-${position}`;
    if (seen.has(messageId)) {
      throw new AgentKitError("HISTORY_INVALID", `history[${position}]: duplicate messageId "${messageId}"`);
    }
    seen.add(messageId);
    if (typeof entry.text !== "string") {
      throw new AgentKitError("HISTORY_INVALID", `history[${position}]: text must be a string`);
    }
    const q = entry.q == null ? 0 : entry.q;
    if (!Number.isInteger(q) || q < 0 || q > 255) {
      throw new AgentKitError("HISTORY_INVALID", `history[${position}]: q must be an integer in 0..255`);
    }
    const noResponse = entry.noResponse && typeof entry.noResponse === "object" && typeof entry.noResponse.reason === "string"
      ? { reason: entry.noResponse.reason }
      : null;
    return {
      messageId,
      role: entry.role,
      text: entry.text,
      q,
      ...(typeof entry.status === "string" && entry.status ? { status: entry.status } : {}),
      ...(typeof entry.hostPrefix === "string" && entry.hostPrefix ? { hostPrefix: entry.hostPrefix } : {}),
      ...(noResponse ? { noResponse } : {}),
      at: typeof entry.at === "string" ? entry.at : null,
      attachments: Array.isArray(entry.attachments) ? entry.attachments : [],
    };
  });
}
