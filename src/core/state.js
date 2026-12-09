/**
 * Session state export/import (v2 §11.2; paso 2, §13). Versioned, validated,
 * without secrets and without attachment bytes — attachments become external
 * references the host owns. `state` and `history` are mutually exclusive on
 * session creation (D-10): no silent precedence.
 */

import { AgentKitError } from "../contracts/errors.js";
import { isValidId } from "./ids.js";

export const STATE_KIND = "agentkit.session-state";
export const STATE_VERSION = 1;

const VALID_ROLES = new Set(["user", "assistant"]);

/** Build the exportable state of a session. */
export function buildSessionState({ id, conversationId, system, history, summary, pendingQuestion, toolNames, limits, sessionUsage }) {
  return {
    version: STATE_VERSION,
    kind: STATE_KIND,
    exportedAt: new Date().toISOString(),
    session: {
      id,
      conversationId,
      ...(system != null ? { system } : {}),
      history: history.map(serializeHistoryEntry),
      ...(summary ? { summary } : {}),
      ...(pendingQuestion ? { pendingQuestion } : {}),
      toolNames: [...toolNames],
      limits: { ...limits },
      ...(sessionUsage ? { sessionUsage } : {}),
    },
  };
}

function serializeHistoryEntry(entry) {
  // Attachment bytes never leave the process uninvited (§11.2: attachments
  // become external references under host control).
  const attachments = (entry.attachments ?? []).map((a) => ({
    name: a.name,
    mimeType: a.mimeType,
    sizeBytes: a.sizeBytes,
    omitted: true,
  }));
  const q = Number.isInteger(entry.q) && entry.q >= 0 ? entry.q : 0;
  return {
    messageId: entry.messageId,
    role: entry.role,
    text: entry.text ?? "",
    ...(entry.status ? { status: entry.status } : {}),
    ...(entry.replyToMessageId ? { replyToMessageId: entry.replyToMessageId } : {}),
    ...(typeof entry.threadId === "string" && entry.threadId.length > 0 ? { threadId: entry.threadId } : {}),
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
  if (state.version !== STATE_VERSION) throw new AgentKitError("STATE_INVALID", `unsupported state version: ${state.version}`);
  const session = state.session;
  if (!session || typeof session !== "object") throw new AgentKitError("STATE_INVALID", "state.session is missing");
  if (typeof session.id !== "string" || !isValidId(session.id)) {
    throw new AgentKitError("STATE_INVALID", "state.session.id is missing or invalid");
  }
  const history = validateHistoryEntries(session.history ?? []);
  return {
    id: session.id,
    conversationId: typeof session.conversationId === "string" ? session.conversationId : session.id,
    system: typeof session.system === "string" ? session.system : null,
    history,
    summary: session.summary ?? null,
    pendingQuestion: session.pendingQuestion ?? null,
    toolNames: Array.isArray(session.toolNames) ? session.toolNames : [],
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
    return {
      messageId,
      role: entry.role,
      text: entry.text,
      replyToMessageId: typeof entry.replyToMessageId === "string" ? entry.replyToMessageId : null,
      threadId: typeof entry.threadId === "string" && entry.threadId.length > 0 ? entry.threadId : null,
      q,
      at: typeof entry.at === "string" ? entry.at : null,
      attachments: Array.isArray(entry.attachments) ? entry.attachments : [],
    };
  });
}
