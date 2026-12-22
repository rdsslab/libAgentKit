/**
 * Multi-agent orchestration: a MASTER agent delegates subtasks to specialist
 * WORKER agents (each one can be a different model/provider). This is sugar
 * over existing primitives — `createOrchestrator` builds `createAgent` tools
 * that run a child `AgentSession.send()` — so the core loop, the envelope and
 * every existing guarantee keep applying unchanged.
 *
 * Design (D-17, docs/ORQUESTACION.md):
 *   - one tool per worker: `delegate_<name>` (the orchestrator model picks it
 *     by name; no hidden routing);
 *   - depth 1 by default: workers built here get NO delegate tools, so a
 *     worker cannot spawn its own workers (no runaway nesting/cost);
 *   - workers are stateless by default (fresh session per call); the
 *     orchestrator owns the conversation with the user (workers run with
 *     `clarification: false`);
 *   - cancellation: the child turn receives the parent's AbortSignal;
 *   - traceability: `delegate.started` / `delegate.finished` events carry only
 *     metadata (worker, child session/message ids, status, duration) — never
 *     task text or results (events stay metadata-only, like the rest).
 */
import { createAgent } from "./session.js";
import { defineTool, TOOL_NAME_RE } from "./tools.js";
import { EVENT_TYPES } from "../contracts/events.js";

export const DELEGATE_TOOL_NAME = "delegate_task";
const DELEGATE_TOOL_PREFIX = "delegate_";
const DEFAULT_TIMEOUT_MS = 120_000;
const MAX_RESULT_TEXT_CHARS = 8000;

// Model-facing strings are English (kit policy #16): they are prompts, not UI.
const DEFAULT_ORCHESTRATOR_SYSTEM =
  "You are a master orchestrator. Split the work into subtasks and delegate them to your specialist agents with the delegate_* tools. " +
  "Integrate their answers into one final conclusion. Only ask the user when it is strictly necessary.";
const DEFAULT_WORKER_SYSTEM =
  "You are a specialist worker agent. Solve the subtask you receive concretely and briefly. " +
  "Do not ask the user questions: if information is missing, say what is missing in your answer.";

function textOf(envelope) {
  if (!envelope || !Array.isArray(envelope.content)) return "";
  return envelope.content
    .filter((block) => block && block.type === "text" && typeof block.text === "string")
    .map((block) => block.text)
    .join("\n");
}

/**
 * Tool factory: delegate one subtask to another agent/session and get its
 * answer back as structured JSON. Used by `createOrchestrator` (one tool per
 * worker) and reusable on its own for manual multi-agent composition.
 *
 * Two modes:
 *  - `{ session }` → reuse an existing AgentSession (the worker keeps memory;
 *    concurrent calls are serialized by the child's own SESSION_CONCURRENT).
 *  - `{ agent }`   → create a fresh AgentSession per call (stateless worker,
 *    no cross-task memory; safe for parallel calls).
 *
 * @param {object} [options]
 * @param {string} [options.name] tool name (default `delegate_task`)
 * @param {string} [options.description]
 * @param {import("./session.js").AgentSession} [options.session] existing session to reuse
 * @param {{ createSession: Function }} [options.agent] agent that creates sessions (fresh per call)
 * @param {object} [options.sessionOptions] options for `agent.createSession()` (system, limits, …)
 * @param {number} [options.timeoutMs] per-delegation ceiling (ms); min'd with the turn timeout by the loop
 * @param {boolean} [options.readOnly] annotation (default false: delegation may have side effects)
 * @returns {object} frozen tool definition
 */
export function createDelegateTool({
  name = DELEGATE_TOOL_NAME,
  description = "Delegate a subtask to a specialist agent and return its answer.",
  session = null,
  agent = null,
  sessionOptions = {},
  timeoutMs = DEFAULT_TIMEOUT_MS,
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
        task: { type: "string", minLength: 1, maxLength: MAX_RESULT_TEXT_CHARS, description: "The subtask to delegate, with enough context to solve it." },
        context: { type: "string", maxLength: MAX_RESULT_TEXT_CHARS, description: "Optional extra context (data, constraints, prior findings)." },
      },
      required: ["task"],
      additionalProperties: false,
    },
    output: "json",
    timeoutMs,
    annotations: { readOnly, destructive: false, openWorld: false },
    handler: async ({ task, context = "" }, ctx) => {
      const text = context ? `${task}\n\nContext:\n${context}` : task;
      const childSessionId = `delegate-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
      const target = session ?? agent.createSession({ ...sessionOptions, id: sessionOptions.id ?? childSessionId });
      const messageId = `delegated-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
      const emit = typeof ctx?.emit === "function" ? ctx.emit : null;
      const worker = name;

      emit?.(EVENT_TYPES.DELEGATE_STARTED, {
        worker,
        childSessionId: target.id ?? childSessionId,
        childMessageId: messageId,
        taskChars: text.length,
      });
      const startedAt = Date.now();
      try {
        // The child turn receives the parent's signal: cancelling the
        // orchestrator's turn cancels the delegation too (D-13).
        const envelope = await target.send({ messageId, text, signal: ctx?.signal ?? null });
        const result = {
          ok: envelope.status === "completed",
          status: envelope.status,
          text: textOf(envelope).slice(0, MAX_RESULT_TEXT_CHARS),
          messageId: envelope.messageId,
          childSessionId: target.id ?? childSessionId,
          warnings: (envelope.warnings ?? []).map((warning) => warning.code),
          ...(envelope.error ? { error: envelope.error.code } : {}),
        };
        emit?.(EVENT_TYPES.DELEGATE_FINISHED, {
          worker,
          ok: result.ok,
          status: result.status,
          durationMs: Date.now() - startedAt,
          childSessionId: result.childSessionId,
          childMessageId: envelope.messageId,
          warnings: result.warnings,
        });
        return result;
      } catch (error) {
        const code = error?.code ?? error?.name ?? "ERROR";
        const result = {
          ok: false,
          status: ctx?.signal?.aborted ? "cancelled" : "error",
          text: "",
          messageId,
          childSessionId: target.id ?? childSessionId,
          warnings: [],
          error: code,
          message: String(error?.message ?? error).slice(0, 300),
        };
        emit?.(EVENT_TYPES.DELEGATE_FINISHED, {
          worker,
          ok: false,
          status: result.status,
          durationMs: Date.now() - startedAt,
          childSessionId: result.childSessionId,
          childMessageId: messageId,
          warnings: [],
        });
        return result;
      }
    },
  });
}

function assertWorkerName(name) {
  if (typeof name !== "string" || name.length === 0) {
    throw new TypeError("createOrchestrator: every worker needs a string `name`");
  }
  const toolName = DELEGATE_TOOL_PREFIX + name;
  if (!TOOL_NAME_RE.test(toolName)) {
    throw new TypeError(`createOrchestrator: worker name "${name}" produces invalid tool name "${toolName}" (must match ${TOOL_NAME_RE})`);
  }
  return toolName;
}

/**
 * Master orchestrator + specialist workers. Returns a plain agent (the result
 * of `createAgent`), so `createSession`/`send` and every session guarantee
 * apply unchanged.
 *
 * @param {object} options
 * @param {{ chat: Function, capabilities: Function, model?: string }} options.provider maestro model
 * @param {Array<{ name: string, provider?: object, agent?: object, system?: string, description?: string,
 *   sessionOptions?: object, limits?: object, timeoutMs?: number, readOnly?: boolean, clarification?: boolean }>} options.workers
 *   Each worker becomes a `delegate_<name>` tool. Use `provider` (the kit builds a
 *   stateless worker agent) or `agent` (bring your own; depth is then your job).
 * @param {string} [options.system] maestro system prompt (default: orchestration prompt)
 * @param {object} [options.limits] maestro limits
 * @param {Array} [options.tools] extra tools for the maestro (beyond the delegate tools)
 * @param {Function} [options.onEvent] host listener (receives delegate.* events too)
 * @param {boolean} [options.clarification] maestro ask_user (default true)
 * @param {boolean} [options.askUserForm] maestro v2 form menu (default false)
 * @returns {{ createSession: Function }} agent factory
 */
export function createOrchestrator({
  provider,
  workers = [],
  system = null,
  limits = {},
  tools = [],
  onEvent = null,
  clarification = true,
  askUserForm = false,
} = {}) {
  if (!provider || typeof provider.chat !== "function" || typeof provider.capabilities !== "function") {
    throw new TypeError("createOrchestrator requires a provider with chat() and capabilities()");
  }
  if (!Array.isArray(workers) || workers.length === 0) {
    throw new TypeError("createOrchestrator requires at least one worker");
  }

  const delegateTools = [];
  const seen = new Set();
  for (const worker of workers) {
    const toolName = assertWorkerName(worker?.name);
    if (seen.has(toolName)) throw new TypeError(`createOrchestrator: duplicate worker "${worker.name}"`);
    seen.add(toolName);

    let workerAgent = worker.agent ?? null;
    if (!workerAgent) {
      if (!worker.provider || typeof worker.provider.chat !== "function" || typeof worker.provider.capabilities !== "function") {
        throw new TypeError(`createOrchestrator: worker "${worker.name}" needs { provider } or { agent }`);
      }
      // Depth 1 (D-17): workers built here get NO tools — a worker cannot
      // spawn its own workers. Deeper nesting is manual composition.
      workerAgent = createAgent({
        provider: worker.provider,
        tools: [],
        limits: worker.limits ?? {},
        system: worker.system ?? DEFAULT_WORKER_SYSTEM,
        clarification: worker.clarification ?? false,
      });
    }

    delegateTools.push(createDelegateTool({
      name: toolName,
      description: worker.description ?? `Delegate a subtask to the '${worker.name}' specialist agent and return its answer.`,
      agent: workerAgent,
      sessionOptions: worker.sessionOptions ?? {},
      timeoutMs: worker.timeoutMs ?? DEFAULT_TIMEOUT_MS,
      readOnly: worker.readOnly ?? false,
    }));
  }

  return createAgent({
    provider,
    tools: [...delegateTools, ...(Array.isArray(tools) ? tools : [])],
    limits,
    system: system ?? DEFAULT_ORCHESTRATOR_SYSTEM,
    onEvent,
    clarification,
    askUserForm,
  });
}
