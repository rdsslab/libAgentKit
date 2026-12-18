/**
 * Tool registration and validation (paso 2, §9): name → JSON Schema (ajv) →
 * size → authorization, strictly before any handler runs. Handlers receive a
 * minimal context (scopeId, sessionId, messageId, callId, signal,
 * policy) — never secrets or history. Unregistered, unauthorized or
 * schema-invalid calls return a bounded structured error to the model and are
 * never executed.
 */

import Ajv from "ajv";
import { AgentKitError, boundText } from "../contracts/errors.js";
import { capHeadTail } from "./budget.js";
import { normalizeFormQuestions } from "./forms.js";

const ajv = new Ajv({ strict: false });

export const TOOL_NAME_RE = /^[a-z_][a-z0-9_]{0,63}$/;
export const TOOL_OUTPUT_MODES = Object.freeze(["text", "json", "artifact"]);
export const PERMISSION_EFFECTS = Object.freeze(["allow", "deny", "ask"]);

/**
 * Define and pre-compile one tool. Throws TypeError on invalid definitions so
 * host mistakes fail at registration time, not mid-turn.
 *
 * Beyond the MCP basics (name/description/parameters/handler), tools may
 * declare:
 *   - annotations: { readOnly, destructive, openWorld } — MCP-style hints the
 *     loop uses for parallel execution, retry policy and audit verbosity.
 *   - timeoutMs: per-call execution ceiling (the loop takes the minimum of
 *     tool timeout and turn timeout).
 *   - resource: (args) => string — the string permission rules match against
 *     (the OpenCode/Claude Code "resource" of a permission rule).
 */
export function defineTool(spec) {
  if (!spec || typeof spec !== "object") throw new TypeError("tool spec must be an object");
  const { name, description, parameters, handler } = spec;
  if (typeof name !== "string" || !TOOL_NAME_RE.test(name)) {
    throw new TypeError(`tool name must match ${TOOL_NAME_RE}: got ${JSON.stringify(name)}`);
  }
  if (typeof description !== "string" || description.length === 0 || description.length > 2000) {
    throw new TypeError(`tool ${name}: description must be a non-empty string of at most 2000 chars`);
  }
  if (!parameters || typeof parameters !== "object" || parameters.type !== "object") {
    throw new TypeError(`tool ${name}: parameters must be a JSON Schema object of type "object"`);
  }
  if (typeof handler !== "function") {
    throw new TypeError(`tool ${name}: handler must be a function`);
  }
  const output = spec.output ?? "text";
  if (!TOOL_OUTPUT_MODES.includes(output)) {
    throw new TypeError(`tool ${name}: output must be one of ${TOOL_OUTPUT_MODES.join(", ")}`);
  }
  if (spec.timeoutMs !== undefined && (!Number.isInteger(spec.timeoutMs) || spec.timeoutMs <= 0)) {
    throw new TypeError(`tool ${name}: timeoutMs must be a positive integer`);
  }
  if (spec.resource !== undefined && typeof spec.resource !== "function") {
    throw new TypeError(`tool ${name}: resource must be (args) => string`);
  }
  const rawAnnotations = spec.annotations ?? {};
  if (typeof rawAnnotations !== "object" || Array.isArray(rawAnnotations)) {
    throw new TypeError(`tool ${name}: annotations must be an object`);
  }
  const annotations = Object.freeze({
    readOnly: Boolean(rawAnnotations.readOnly),
    destructive: Boolean(rawAnnotations.destructive),
    openWorld: Boolean(rawAnnotations.openWorld),
  });
  const validateArgs = ajv.compile(parameters);
  return Object.freeze({
    name,
    description,
    parameters,
    output,
    idempotent: Boolean(spec.idempotent),
    annotations,
    ...(spec.timeoutMs !== undefined ? { timeoutMs: spec.timeoutMs } : {}),
    ...(spec.resource ? { resource: spec.resource } : {}),
    handler,
    validateArgs,
  });
}

/**
 * Wildcard matching for permission resources: `*` = zero or more characters,
 * `?` = exactly one, everything else literal (the OpenCode pattern). A rule
 * whose pattern ends in " *" also matches the value without the trailing part
 * ("git status *" matches "git status" and "git status --short").
 */
export function matchesResourcePattern(pattern, value) {
  const compiled = compileResourcePattern(pattern);
  return compiled(String(value ?? ""));
}

/**
 * Compila un patrón de recurso a su RegExp anclada (^...$ con flag s).
 * 1.23.1 (opt): el registro precompila una vez por regla — decide() se llama
 * por cada tool call y antes reconstruía la regex en cada llamada.
 */
function compileResourcePattern(pattern) {
  const p = String(pattern ?? "");
  const escape = (c) => c.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const body = [...p].map((c) => (c === "*" ? ".*" : c === "?" ? "." : escape(c))).join("");
  const base = p.endsWith(" *") ? p.slice(0, -2) : null;
  const re = new RegExp(`^${body}$`, "s");
  // El match completo ORa el match exacto contra la base sin trailing " *".
  return (value) => re.test(value) || (base !== null && value === base);
}

/**
 * The registry IS the authorization boundary: only registered tools exist and
 * only authorized calls run (paso 2, §15: the model cannot self-authorize).
 *
 * Two authorization layers, both host-configured:
 *   - `allowed`: simple subset of callable tool names (existing semantics:
 *     deny-by-default when given).
 *   - `rules`: ordered permission rules evaluated LAST-MATCH-WINS:
 *       { tool: "run_command" | "*", resource: "uname *", effect: "allow"|"deny"|"ask" }
 *     With rules configured, a non-matching call resolves to `defaultEffect`
 *     ("allow" by default for backward compatibility; "deny"/"ask" for
 *     fail-closed deployments). `ask` requires an `onPermissionAsk` hook;
 *     without one, `ask` FAILS CLOSED to deny.
 */
export function createToolRegistry(tools = [], { allowed = null, rules = null, defaultEffect = "allow", onPermissionAsk = null } = {}) {
  const byName = new Map();
  for (const tool of tools) {
    if (byName.has(tool.name)) {
      if (tool.name === "ask_user") {
        throw new TypeError(
          "duplicate tool name: ask_user (the session registers it automatically; " +
          "pass clarification: false to createSession/createAgent to use your own)",
        );
      }
      throw new TypeError(`duplicate tool name: ${tool.name}`);
    }
    byName.set(tool.name, tool);
  }
  let allowedSet = null;
  if (allowed) {
    allowedSet = new Set(allowed);
    for (const name of allowedSet) {
      if (!byName.has(name)) {
        throw new TypeError(`allowedTools references unregistered tool: ${name}`);
      }
    }
  }
  const permissionRules = (rules ?? []).map((rule, index) => {
    if (!rule || typeof rule !== "object") throw new TypeError(`rules[${index}] must be an object`);
    const { tool, resource = "*", effect } = rule;
    if (tool !== "*" && (typeof tool !== "string" || !byName.has(tool))) {
      throw new TypeError(`rules[${index}].tool must be "*" or a registered tool name`);
    }
    if (typeof resource !== "string") throw new TypeError(`rules[${index}].resource must be a string`);
    if (!PERMISSION_EFFECTS.includes(effect)) {
      throw new TypeError(`rules[${index}].effect must be one of ${PERMISSION_EFFECTS.join(", ")}`);
    }
    // 1.23.1 (opt): la regex del recurso se compila UNA vez por regla.
    return { tool, resource, effect, matches: compileResourcePattern(resource) };
  });
  if (!PERMISSION_EFFECTS.includes(defaultEffect)) {
    throw new TypeError(`defaultEffect must be one of ${PERMISSION_EFFECTS.join(", ")}`);
  }
  if (typeof onPermissionAsk !== "undefined" && onPermissionAsk !== null && typeof onPermissionAsk !== "function") {
    throw new TypeError("onPermissionAsk must be a function");
  }

  function resourceOf(tool, args) {
    if (typeof tool.resource !== "function") return "*";
    try {
      return String(tool.resource(args ?? {})).slice(0, 500);
    } catch {
      return "*";
    }
  }

  /**
   * Decide a call. Returns { effect: "allow" } or { effect: "deny", reason }.
   * Async because `ask` may await the host hook. The model's identity plays
   * no part: only host-configured rules decide.
   */
  async function decide(tool, args, ctx = {}) {
    if (allowedSet !== null && !allowedSet.has(tool.name)) {
      return { effect: "deny", reason: `tool "${tool.name}" is not in the host's allowed list` };
    }
    if (permissionRules.length === 0) {
      return { effect: "allow" };
    }
    const resource = resourceOf(tool, args);
    let matched = null;
    for (const rule of permissionRules) {
      if (rule.tool !== "*" && rule.tool !== tool.name) continue;
      if (!rule.matches(resource)) continue;
      matched = rule; // last match wins
    }
    const effect = matched?.effect ?? defaultEffect;
    if (effect === "allow") return { effect: "allow" };
    if (effect === "deny") {
      return { effect: "deny", reason: `permission rules deny ${tool.name} on "${resource}"` };
    }
    // ask
    if (typeof onPermissionAsk !== "function") {
      return { effect: "deny", reason: `permission for ${tool.name} on "${resource}" requires approval and no approval hook is configured` };
    }
    let answer = null;
    try {
      answer = await onPermissionAsk({ tool: tool.name, resource, args, ctx });
    } catch {
      return { effect: "deny", reason: "approval hook failed; failing closed" };
    }
    if (answer === true) return { effect: "allow" };
    return { effect: "deny", reason: `the host did not approve ${tool.name} on "${resource}"` };
  }

  const registry = {
    get(name) {
      return byName.get(name) ?? null;
    },
    has(name) {
      return byName.has(name);
    },
    isAuthorized(name) {
      return allowedSet === null || allowedSet.has(name);
    },
    decide,
    resourceOf,
    names() {
      return [...byName.keys()];
    },
    specs() {
      return [...byName.values()].map((tool) => ({
        name: tool.name,
        description: tool.description,
        parameters: tool.parameters,
      }));
    },
    // Issue #13: vista filtrada por turno (no bypass de permisos).
    subset(names) {
      const requested = Array.isArray(names) ? names : [];
      const set = new Set();
      for (const name of requested) {
        if (typeof name !== "string" || name.length === 0) {
          throw new TypeError("tools subset entries must be non-empty strings");
        }
        if (!byName.has(name)) throw new TypeError(`tools subset references unregistered tool: ${name}`);
        set.add(name);
      }
      const filtered = [...byName.values()].filter((t) => set.has(t.name));
      return {
        get(name) { return set.has(name) ? byName.get(name) ?? null : null; },
        has(name) { return set.has(name) && byName.has(name); },
        isAuthorized(name) { return set.has(name) && (allowedSet === null || allowedSet.has(name)); },
        decide(tool, args, ctx) {
          if (!set.has(tool.name)) return Promise.resolve({ effect: "deny", reason: `tool "${tool.name}" is not in the selected tool subset` });
          return decide(tool, args, ctx);
        },
        resourceOf,
        names() { return filtered.map((t) => t.name); },
        specs() { return filtered.map((tool) => ({ name: tool.name, description: tool.description, parameters: tool.parameters })); },
        subset(n2) { return registry.subset(n2); },
      };
    },
  };
  return registry;
}
/** Validate model-supplied arguments before execution. */
export function validateToolArguments(tool, args, limits) {
  if (args === null || typeof args !== "object" || Array.isArray(args)) {
    return {
      ok: false,
      error: new AgentKitError("TOOL_SCHEMA_INVALID", `arguments for ${tool.name} must be a JSON object`),
    };
  }
  const size = Buffer.byteLength(JSON.stringify(args) ?? "", "utf8");
  if (size > limits.maxArgBytes) {
    return {
      ok: false,
      error: new AgentKitError(
        "TOOL_ARGS_TOO_LARGE",
        `arguments for ${tool.name} exceed ${limits.maxArgBytes} bytes (${size})`,
      ),
    };
  }
  if (!tool.validateArgs(args)) {
    const detail = boundText(tool.validateArgs.errors?.map((e) => e.message).join("; ") ?? "invalid", 200);
    return {
      ok: false,
      error: new AgentKitError("TOOL_SCHEMA_INVALID", `arguments for ${tool.name} failed schema: ${detail}`),
    };
  }
  return { ok: true, args, error: null };
}

/**
 * Señal de control para pedir una aclaración desde una tool.
 *
 * Antes solo existía dentro del módulo de `ask_user`, así que una tool propia
 * (cotizar un envío sin país, por ejemplo) NO podía pausar el turno: no había
 * forma pública de pedirlo. Ahora vive aquí, se exporta, y además cada tool la
 * recibe ya lista como `ctx.askUser({ text, options })`.
 */
export class AskUserSignal extends Error {
  constructor(args) {
    super("ask_user");
    this.name = "AskUserSignal";
    this.args = args;
  }
}

/**
 * Issue #31: levanta la señal de ask_user validando la forma. Se usa desde
 * ctx.askUser (cualquier tool) y desde el handler de la tool integrada — el
 * punto de levantamiento es donde el error debe ser LEGIBLE POR EL MODELO
 * (Error normal → ok:false → el modelo corrige y reintenta), no un TypeError
 * crudo a mitad del turno.
 *
 *   raiseAskUser({ text, options })          → señal v1 (histórica)
 *   raiseAskUser({ questions: […] })         → señal v2 ({ fields } normalizados,
 *                                              ids asignados por el kit)
 *
 * text/options y questions son excluyentes (mezclarlos es error del modelo).
 */
export function raiseAskUser(args) {
  const empty = !args || typeof args !== "object" || (args.text == null && args.questions == null);
  if (empty) {
    throw new Error("ask_user: provide text/options (single question) or questions (form)");
  }
  if (args && typeof args === "object" && args.questions != null) {
    if (args.text != null || args.options != null) {
      throw new Error("ask_user: use either text/options (single question) or questions (form), not both");
    }
    const normalized = normalizeFormQuestions(args.questions);
    if (!normalized.ok) {
      throw new Error(`ask_user: invalid questions — ${normalized.errors.slice(0, 3).join("; ")}`);
    }
    throw new AskUserSignal({ fields: normalized.fields });
  }
  throw new AskUserSignal(args);
}

const BYTE_TRUNCATION_MARKER = "\n...[truncated]...\n";

/** Recorta por bytes UTF-8 sin partir un carácter multibyte. */
function truncateToBytes(text, maxBytes, marker = BYTE_TRUNCATION_MARKER) {
  const buffer = Buffer.from(text, "utf8");
  if (buffer.byteLength <= maxBytes) return { text, truncated: false };
  const markerBytes = Buffer.byteLength(marker, "utf8");
  const budget = Math.max(0, maxBytes - markerBytes);
  let end = budget;
  // Si el corte cae en un byte de continuación (10xxxxxx), retrocede hasta
  // el inicio del carácter para no emitir U+FFFD.
  while (end > 0 && (buffer[end] & 0xc0) === 0x80) end -= 1;
  return { text: buffer.subarray(0, end).toString("utf8") + marker, truncated: true };
}

/**
 * Execute one tool call with the loop's execution policy layered on top of
 * `executeTool`:
 *   - per-tool ceiling: min(tool.timeoutMs, turnTimeoutMs). The handler also
 *     receives a composed AbortSignal; a handler that ignores it keeps
 *     running in the background (AbortSignal never guarantees stopping it —
 *     v2 §5), but the TURN no longer waits for it.
 *   - one retry, only when the tool declares `idempotent` AND `readOnly`
 *     (D-09 refinement: host opted in twice). AskUserSignal never retried.
 */
export async function runToolExecution(tool, args, ctx, limits, { turnTimeoutMs = null } = {}) {
  // `ctx.askUser` disponible para CUALQUIER tool: pausa el turno y devuelve
  // `needs_input`. Es azúcar sobre AskUserSignal para no obligar a importar la
  // clase en cada tool que necesite un dato. Issue #31: pasa por raiseAskUser
  // — las tools propias pueden emitir formularios v2
  // (ctx.askUser({ questions: […] })) con la misma validación que la tool
  // integrada: malformado → error legible por el modelo, reintatable.
  const withAskUser = ctx?.askUser
    ? ctx
    : { ...(ctx ?? {}), askUser: (args2) => { raiseAskUser(args2); } };
  const effective = Math.min(tool.timeoutMs ?? Number.POSITIVE_INFINITY, turnTimeoutMs ?? Number.POSITIVE_INFINITY);
  const hasCeiling = Number.isFinite(effective);
  const attempt = () => {
    let executionSignal = ctx?.signal ?? null;
    if (hasCeiling) {
      const ceiling = AbortSignal.timeout(effective);
      executionSignal = executionSignal ? AbortSignal.any([executionSignal, ceiling]) : ceiling;
    }
    return executeTool(tool, args, { ...withAskUser, signal: executionSignal }, limits);
  };
  const race = async (work) => {
    if (!hasCeiling) return work;
    let timer;
    const ceilingPromise = new Promise((_, reject) => {
      timer = setTimeout(() => reject(new AgentKitError("TOOL_EXECUTION_ERROR", `${tool.name} timed out after ${effective} ms`)), effective);
    });
    try {
      return await Promise.race([work, ceilingPromise]);
    } finally {
      clearTimeout(timer);
    }
  };
  let outcome = await race(attempt());
  if (outcome && outcome.ok === false && tool.idempotent && tool.annotations?.readOnly) {
    outcome = await race(attempt());
  }
  return outcome;
}

/** Execute a validated call. Throws AskUserSignal through, wraps the rest. */
export async function executeTool(tool, args, ctx, limits) {
  const startedAt = Date.now();
  let raw;
  try {
    raw = await tool.handler(args, ctx);
  } catch (error) {
    if (error && error.name === "AskUserSignal") throw error; // control flow (D-03)
    const message = boundText(error instanceof Error ? error.message : error, 300);
    return {
      ok: false,
      error: new AgentKitError("TOOL_EXECUTION_ERROR", `${tool.name}: ${message}`),
      resultBytes: 0,
      durationMs: Date.now() - startedAt,
    };
  }
  const durationMs = Date.now() - startedAt;
  const textLimit = Number.isInteger(limits.maxToolResultChars) ? limits.maxToolResultChars : limits.maxToolResultBytes;
  if (tool.output === "json") {
    let serialized;
    try {
      serialized = JSON.stringify(raw ?? null);
    } catch {
      return {
        ok: false,
        error: new AgentKitError("TOOL_EXECUTION_ERROR", `${tool.name}: json result is not serializable`),
        resultBytes: 0,
        durationMs,
      };
    }
    const jsonBytes = Buffer.byteLength(serialized, "utf8");
    if (jsonBytes > limits.maxToolResultBytes) {
      return {
        ok: false,
        error: new AgentKitError(
          "TOOL_RESULT_TOO_LARGE",
          `${tool.name}: json result exceeds ${limits.maxToolResultBytes} bytes`,
        ),
        resultBytes: jsonBytes,
        durationMs,
      };
    }
    return { ok: true, format: "json", value: raw ?? null, modelText: serialized, resultBytes: jsonBytes, durationMs, truncated: false };
  }
  if (tool.output === "artifact") {
    return { ok: true, format: "artifact", value: raw, modelText: null, resultBytes: 0, durationMs, truncated: false };
  }
  const rawText = typeof raw === "string" ? raw : JSON.stringify(raw ?? "");
  const limitChars = Number.isInteger(limits.maxToolResultChars) ? limits.maxToolResultChars : null;
  const limitBytes = Number.isInteger(limits.maxToolResultBytes) ? limits.maxToolResultBytes : null;
  let text = rawText;
  let truncated = false;
  if (limitChars != null) {
    const capped = capHeadTail(text, limitChars);
    text = capped.text;
    truncated = capped.truncated;
  }
  if (limitBytes != null) {
    const capped = truncateToBytes(text, limitBytes);
    text = capped.text;
    truncated = truncated || capped.truncated;
  }
  return { ok: true, format: "text", value: text, modelText: text, resultBytes: Buffer.byteLength(text, "utf8"), durationMs, truncated };
}
