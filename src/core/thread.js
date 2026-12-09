/**
 * Message threading (v2 §11.1; paso 2, §12). A bounded per-conversation index
 * keeps metadata plus bounded content copies, so a reply to an old or
 * compacted message can be recovered without unbounded memory. References
 * never authorize access: foreign-conversation content is never exposed, and
 * external resolution requires the host's authContext.
 */

import { boundText } from "../contracts/errors.js";

const MAX_INDEX_ENTRIES = 500;
const CONTENT_SNIPPET_CHARS = 2000;

export function createThreadIndex({ maxEntries = MAX_INDEX_ENTRIES, snippetChars = CONTENT_SNIPPET_CHARS } = {}) {
  const limit = Number.isInteger(maxEntries) && maxEntries > 0 ? maxEntries : MAX_INDEX_ENTRIES;
  const snippetLimit = Number.isInteger(snippetChars) && snippetChars > 0 ? snippetChars : CONTENT_SNIPPET_CHARS;
  const entries = new Map(); // messageId → entry (insertion-ordered)
  const droppedIds = new Set(); // ids evicted from the index

  function prune() {
    while (entries.size > limit) {
      const oldestKey = entries.keys().next().value;
      entries.delete(oldestKey);
      droppedIds.add(oldestKey);
      if (droppedIds.size > limit) droppedIds.delete(droppedIds.values().next().value);
    }
  }

  return {
    record(message) {
      entries.set(message.messageId, {
        messageId: message.messageId,
        conversationId: message.conversationId,
        role: message.role,
        replyToMessageId: message.replyToMessageId ?? null,
        threadId: typeof message.threadId === "string" && message.threadId.length > 0 ? message.threadId : null,
        q: Number.isInteger(message.q) && message.q >= 0 ? message.q : 0,
        at: message.at ?? null,
        snippet: boundText(message.text ?? "", snippetLimit),
      });
      prune();
    },
    get(messageId) {
      return entries.get(messageId) ?? null;
    },
    size() {
      return entries.size;
    },
  };
}

/**
 * Resolve the reply chain for `replyToMessageId`.
 *
 * Returns `{ status, entries, referencedIds }` where `status` is one of:
 *   - "none"            no replyToMessageId supplied
 *   - "ok"              target found in the index, same conversation
 *   - "missing"         target unknown to this session's index
 *   - "foreign"         target exists but belongs to another conversation
 * `entries` is the ancestor chain in chronological order (bounded snippet
 * copies). The caller (session) maps status → warnings per its policy.
 */
export function resolveThreadChain({ replyToMessageId, index, conversationId, maxDepth = 16 }) {
  if (!replyToMessageId) return { status: "none", entries: [], referencedIds: [] };

  const visited = new Set();
  const collected = [];
  let cursor = replyToMessageId;
  let depth = 0;
  let status = "ok";

  while (cursor && depth < maxDepth) {
    if (visited.has(cursor)) break; // cycle guard (paso 2, §12)
    visited.add(cursor);
    const entry = index.get(cursor);
    if (!entry) {
      status = "missing";
      break;
    }
    if (entry.conversationId !== conversationId) {
      status = "foreign";
      break;
    }
    collected.push(entry);
    cursor = entry.replyToMessageId;
    depth += 1;
  }
  if (depth >= maxDepth) status = "missing"; // depth exceeded: unrecoverable

  if (status === "foreign") {
    return { status, entries: [], referencedIds: [replyToMessageId] };
  }
  const entries = collected
    .slice()
    .reverse()
    .map((entry) => ({ role: entry.role, text: entry.snippet, messageId: entry.messageId }));
  return { status, entries, referencedIds: [...visited] };
}
