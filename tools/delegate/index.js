/**
 * `delegate` tool factory: lets an ORCHESTRATOR agent delegate a subtask to
 * another Agent/Session (a different model/provider). This is composition over
 * existing primitives (no core loop change): the tool handler runs a child
 * session.send() and returns its result.
 *
 * Two modes:
 *  - { session }  → reuse an existing AgentSession (keeps memory; serialized by
 *                   the child's own SESSION_CONCURRENT guard).
 *  - { agent }    → create a fresh AgentSession per call (stateless worker,
 *                   no cross-task memory; safe for parallel calls).
 *
 * Cancellation: if the parent turn is aborted (ctx.signal), the child turn is
 * cancelled via session.cancelTurn() when possible.
 */
import { defineTool } from "../../src/core/tools.js";

export const DELEGATE_TOOL_NAME = "delegate_task";

function textOf(envelope) {
  if (!envelope || !Array.isArray(envelope.content)) return "";
  return envelope.content.filter((b) => b && b.type === "text" && typeof b.text === "string").map((b) => b.text).join("\n");
}

/**
 * @param {object} options
 * @param {string} [options.name]
 * @param {string} [options.description]
 * @param {import('../../src/core/session.js').AgentSession} [options.session] existing session to reuse
 * @param {{ createSession: Function }} [options.agent] agent that creates sessions (fresh per call)
 * @param {object} [options.sessionOptions] options passed to agent.createSession() when using `agent`
 * @param {number} [options.timeoutMs] tool timeout ceiling (ms)
 * @param {boolean} [options.readOnly] tool annotation (default false: delegation may have side effects)
 * @returns {object} frozen tool definition
 */
export function createDelegateTool({
  name = DELEGATE_TOOL_NAME,
  description = "Delegate a subtask to a specialist agent and return its answer.",
  session = null,
  agent = null,
  sessionOptions = {},
  timeoutMs = 120_000,
  readOnly = false,
} = {}) {
  if (!session && !agent) throw new TypeError("createDelegateTool requires { session } or { agent }");
  if (session && typeof session.send !== "function") throw new TypeError("session must expose send()");
  if (agent && typeof agent.createSession !== "function") throw new TypeError("agent must expose createSession()");

  return defineTool({
    name,
    description,
    parameters: {
      type: "object",
      properties: {
        task: { type: "string", minLength: 1, maxLength: 8000, description: "The subtask to delegate, with enough context to solve it." },
        context: { type: "string", maxLength: 8000, description: "Optional extra context (data, constraints, prior findings)." },
      },
      required: ["task"],
      additionalProperties: false,
    },
    output: "json",
    timeoutMs,
    annotations: { readOnly, destructive: false, openWorld: false },
    handler: async ({ task, context = "" }, ctx) => {
      const text = context ? `${task}\n\nContext:\n${context}` : task;
      const target = session ?? agent.createSession({ ...sessionOptions, id: sessionOptions.id ?? `delegate-${Date.now()}-${Math.random().toString(36).slice(2, 7)}` });
      const messageId = `delegated-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;

      let aborted = false;
      const onAbort = () => {
        aborted = true;
        try { target.cancelTurn?.(); } catch { /* best effort */ }
      };
      if (ctx?.signal?.aborted) onAbort();
      else ctx?.signal?.addEventListener?.("abort", onAbort, { once: true });

      try {
        const envelope = await target.send({ messageId, text });
        return {
          ok: envelope.status === "completed",
          status: envelope.status,
          text: textOf(envelope).slice(0, 8000),
          messageId: envelope.messageId,
          warnings: (envelope.warnings ?? []).map((w) => w.code),
          ...(envelope.error ? { error: envelope.error.code } : {}),
        };
      } catch (error) {
        return {
          ok: false,
          status: aborted ? "cancelled" : "error",
          text: "",
          messageId,
          warnings: [],
          error: error?.code ?? error?.name ?? "ERROR",
          message: String(error?.message ?? error).slice(0, 300),
        };
      } finally {
        try { ctx?.signal?.removeEventListener?.("abort", onAbort); } catch { /* noop */ }
      }
    },
  });
}
