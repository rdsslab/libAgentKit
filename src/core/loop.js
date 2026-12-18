/**
 * The bounded turn loop (paso 2, §14; mejorado con los patrones de los
 * harness de referencia): model → tool → model → result with round/call/size
 * limits, cancellation, retry policy (D-09), permission rules (allow/deny/
 * ask, last-match-wins) and — when EVERY call in a batch is readOnly —
 * parallel execution with Promise.allSettled (the Claude Code pattern),
 * preserving call order in the tool messages.
 *
 * Phase A resolves each call cheaply and deterministically (identity →
 * allowedTools → permission rules → schema). Phase B executes: sequentially,
 * or in parallel when safe.
 */

import { AgentKitError, boundText } from "../contracts/errors.js";
import { EVENT_TYPES } from "../contracts/events.js";
import { generateId } from "./ids.js";
import { executeTool, runToolExecution, validateToolArguments } from "./tools.js";
import { AskUserSignal } from "./tools.js";
import { createArtifact } from "./artifacts.js";

const RETRYABLE = new Set(["PROVIDER_UNAVAILABLE", "PROVIDER_TIMEOUT"]);

/**
 * Run one bounded turn.
 *
 * @returns {Promise<{
 *   outcome: "response"|"rounds_exhausted"|"ask_user"|"cancelled"|"provider_error",
 *   text: string, rounds: number, toolExecutions: Array, usage: object|null,
 *   error: AgentKitError|null, askUser: object|null, messages: Array
 * }>}
 */
export async function runToolLoop({ provider, messages, registry, limits, signal, emit = () => {}, artifactsOut = null, jsonOut = null, session = null, numCtx = null, toolContext = null, requireTool = null, requireTools = null, requireToolRounds = 1, turnToolCalls = null }) {
  const toolExecutions = [];
  const warnings = [];
  let rounds = 0;
  let calls = 0;
  let lastUsage = null;
  let askUser = null;
  let error = null;
  // send({ requireTool / requireTools }): obligar tools (H1 del bot + issue
  // #25). Ollama no soporta tool_choice, así que la fuerza es kit-level:
  // durante las rondas exigidas el menú se FILTRA a la tool que se está
  // exigiendo — un modelo pequeño con un solo nombre en el menú la llama — y
  // si aun así no la llama, un aviso inyectado POR TOOL. requireTools (array)
  // exige en SECUENCIA: se fuerza la primera tool sin ejecución ok, y al
  // cumplirse pasa a la siguiente (menú y nudge propios); la fase termina
  // cuando todas tienen ejecución ok o se agotan las rondas.
  const requiredNames = Array.isArray(requireTools) && requireTools.length > 0
    ? [...requireTools]
    : (requireTool ? [requireTool] : []);
  const requiredSpecs = requiredNames.map((name) => {
    const spec = registry.specs().find((candidate) => candidate.name === name) ?? null;
    if (!spec) {
      throw new AgentKitError("INPUT_INVALID", `requireTool "${name}" is not a registered tool`);
    }
    return spec;
  });
  const requiredRounds = Number.isInteger(requireToolRounds) && requireToolRounds > 0 ? requireToolRounds : 1;
  const nudgedSpecs = new Set(); // tools ya avisadas en este intento
  const calledSpecs = new Set(); // tools con ejecución ok
  const requireToolUnmetWarning = () => {
    const unmet = requiredSpecs.filter((spec) => !calledSpecs.has(spec.name)).map((spec) => spec.name);
    if (unmet.length === 0) return;
    warnings.push({
      code: "REQUIRE_TOOL_UNMET",
      message: `the model did not call the required tool${unmet.length > 1 ? "s" : ""}: ${unmet.map((name) => `"${name}"`).join(", ")}`,
      details: { tools: requiredSpecs.map((spec) => spec.name), unmet },
    });
  };
  // Issue #26: budget ACUMULADO de ejecuciones de tools por turno — el ref lo
  // comparte AgentSession entre TODOS los reruns del send() (los reintentos
  // de recuperación ya no multiplican maxToolCallsPerTurn). null interno =
  // conteo por intento (histórico, llamadas directas al loop).
  const turnToolExecutions = turnToolCalls ?? { value: 0 };
  const turnBudgetCap = Number.isInteger(limits.maxToolExecutionsPerTurn) && limits.maxToolExecutionsPerTurn > 0
    ? limits.maxToolExecutionsPerTurn
    : null;
  // Mutable session-level tool-call counter shared with AgentSession (ref { value }).
  const sessionToolCalls = session && session.toolCalls ? session.toolCalls : { value: 0 };
  const turnToolMessageIndexes = [];
  const maxTurnToolChars = Number.isInteger(limits.maxTurnToolChars) ? limits.maxTurnToolChars : null;
  const pruneTurnToolMessages = () => {
    if (!maxTurnToolChars) return;
    let total = 0;
    for (const idx of turnToolMessageIndexes) total += (messages[idx]?.text ?? "").length;
    if (total <= maxTurnToolChars) return;
    for (const idx of turnToolMessageIndexes) {
      if (total <= maxTurnToolChars) break;
      const msg = messages[idx];
      if (!msg || msg._prunedToolResult) continue;
      const originalLen = (msg.text ?? "").length;
      const marker = `[old tool result released — call the tool again if you need it]`;
      if (originalLen <= marker.length) continue;
      msg.text = marker;
      msg._prunedToolResult = true;
      total -= (originalLen - marker.length);
    }
  };

  while (true) {
    if (signal?.aborted) {
      return { outcome: "cancelled", text: "", rounds, toolExecutions, usage: lastUsage, error: null, askUser: null, messages, warnings, toolCallsThisAttempt: calls };
    }
    let response;
    // Issue #25: la tool exigida es la primera SIN ejecución ok — al cumplirse
    // una, el forzado pasa a la siguiente (forzado secuencial).
    const enforceSpec = requiredSpecs.find((spec) => !calledSpecs.has(spec.name)) ?? null;
    const enforceRequired = Boolean(enforceSpec) && rounds < requiredRounds;
    try {
      response = await chatWithRetry({
        provider, messages, registry, limits, signal, emit, round: rounds,
        tools: enforceRequired ? [enforceSpec] : null,
      });
    } catch (caught) {
      if (caught instanceof AgentKitError && caught.code === "PROVIDER_CANCELLED") {
        return { outcome: "cancelled", text: "", rounds, toolExecutions, usage: lastUsage, error: null, askUser: null, messages, warnings, toolCallsThisAttempt: calls };
      }
      return {
        outcome: "provider_error",
        text: "",
        rounds,
        toolExecutions,
        usage: lastUsage,
        error: caught instanceof AgentKitError
          ? caught
          : new AgentKitError("PROVIDER_UNAVAILABLE", boundText(caught?.message ?? "provider failure", 300)),
        askUser: null,
        messages,
        warnings,
        toolCallsThisAttempt: calls,
      };
    }
    lastUsage = response.usage ?? lastUsage;
    if (Number.isInteger(numCtx) && numCtx > 0 && Number.isFinite(lastUsage?.inputTokens)) {
      const ratio = lastUsage.inputTokens / numCtx;
      if (ratio >= 0.95 && !warnings.some((w) => w.code === "CONTEXT_TRUNCATED_SUSPECTED")) {
        warnings.push({ code: "CONTEXT_TRUNCATED_SUSPECTED", message: `prompt used ~${lastUsage.inputTokens} tokens of ${numCtx} context window`, details: { inputTokens: lastUsage.inputTokens, numCtx, ratio: Number(ratio.toFixed(3)) } });
      }
    }
    const text = response.text ?? "";
    // 1.23.1 (bug 3): los callId se RESUELVEN aquí — una vez — y son los que
    // viajan tanto en el mensaje assistant (tool_calls[].id) como en los
    // mensajes tool (toolCallId). Antes el assistant guardaba `call.id` crudo
    // (podía ser null/ausente con providers que no emiten ids) mientras la
    // fase A generaba un id distinto para los mensajes tool: el siguiente
    // request llevaba tool_calls[].id null + tool_call_id generado y el
    // servidor no podía correlacionar el par.
    const toolCalls = (response.toolCalls ?? []).map((call) => ({
      ...call,
      id: typeof call.id === "string" && call.id.length > 0 ? call.id : generateId("call"),
    }));

    if (toolCalls.length === 0) {
      if (enforceRequired && !nudgedSpecs.has(enforceSpec.name)) {
        nudgedSpecs.add(enforceSpec.name);
        messages.push({
          role: "system",
          text: `You MUST call the tool "${enforceSpec.name}" to answer this request. Call it now; do not answer from memory.`,
        });
        continue;
      }
      // La exigencia se cumple si cada tool se ejecutó en cualquier ronda del
      // turno (aunque las rondas filtradas ya hayan pasado); si no, se declara
      // — con los nombres (issue #25 P2: el host formatea avisos exactos).
      requireToolUnmetWarning();
      messages.push({ role: "assistant", text });
      const outcome = rounds >= limits.maxToolRounds ? "rounds_exhausted" : "response";
      return { outcome, text, rounds, toolExecutions, usage: lastUsage, error, askUser, messages, warnings, toolCallsThisAttempt: calls };
    }

    rounds += 1;
    emit(EVENT_TYPES.MODEL_RESPONSE, { round: rounds, toolCallCount: toolCalls.length });

    messages.push({
      role: "assistant",
      text,
      toolCalls: toolCalls.map((call) => ({ id: call.id, name: call.name, arguments: call.arguments })),
    });

    // ---- Phase A: resolve every call (cheap, sequential, deterministic) ----
    // Los callId ya están resueltos (arriba): el mensaje assistant y estos
    // mensajes tool comparten exactamente el mismo id.
    const entries = [];
    for (const call of toolCalls) {
      const callId = call.id;
      emit(EVENT_TYPES.TOOL_REQUESTED, { callId, tool: call.name, round: rounds });
      // Session-level tool-call quota: refuse the extra call without executing it.
      if (limits.maxToolCallsPerSession != null && sessionToolCalls.value + 1 > limits.maxToolCallsPerSession) {
        entries.push({ kind: "rejection", callId, toolName: call.name, code: "SESSION_LIMIT_TOOL_CALLS", message: `session tool-call quota (${limits.maxToolCallsPerSession}) exhausted` });
        continue;
      }
      // El cupo se comprueba aquí pero se descuenta al final de la fase A, solo
      // si la llamada se va a ejecutar: un modelo que alucina nombres de tools no
      // debe gastar el presupuesto con llamadas que nunca corrieron.
      if (calls + 1 > limits.maxToolCallsPerTurn) {
        entries.push({ kind: "rejection", callId, toolName: call.name, code: "TOOL_LIMIT_ROUNDS", message: `tool call limit (${limits.maxToolCallsPerTurn}) exceeded` });
        continue;
      }
      // Issue #26: budget ACUMULADO por turno (compartido entre los reruns de
      // los reintentos de recuperación). Al agotarse se rechaza la llamada
      // con código propio: el modelo recibe el feedback y no se queman más
      // ejecuciones en rondas improductivas.
      if (turnBudgetCap != null && turnToolExecutions.value + 1 > turnBudgetCap) {
        entries.push({ kind: "rejection", callId, toolName: call.name, code: "TOOL_BUDGET_EXHAUSTED", message: `turn tool-execution budget (${turnBudgetCap}) exhausted` });
        continue;
      }
      const tool = registry.get(call.name);
      if (!tool) {
        entries.push({ kind: "rejection", callId, toolName: call.name, code: "TOOL_UNKNOWN", message: `unknown tool "${boundText(call.name, 64)}"` });
        continue;
      }
      if (!registry.isAuthorized(call.name)) {
        entries.push({ kind: "rejection", callId, toolName: call.name, code: "TOOL_NOT_AUTHORIZED", message: `tool "${call.name}" is registered but not authorized for this session` });
        continue;
      }
      const permission = await registry.decide(tool, call.arguments ?? {}, { callId, signal });
      if (permission.effect !== "allow") {
        entries.push({ kind: "rejection", callId, toolName: call.name, code: "TOOL_NOT_AUTHORIZED", message: permission.reason ?? "denied by permission rules" });
        continue;
      }
      const validation = validateToolArguments(tool, call.arguments ?? {}, limits);
      if (!validation.ok) {
        entries.push({ kind: "rejection", callId, toolName: call.name, code: validation.error.code, message: validation.error.message });
        continue;
      }
      calls += 1;
      sessionToolCalls.value += 1;
      turnToolExecutions.value += 1;
      entries.push({ kind: "execute", callId, tool, args: validation.args });
    }

    // ---- Phase B: execute — parallel when the whole batch is readOnly ----
    const executable = entries.filter((entry) => entry.kind === "execute");
    const parallel = executable.length > 1 && executable.every((entry) => entry.tool.annotations?.readOnly === true);
    // 1.23.1 (bug 2): los resultados del lote se guardan POR POSICIÓN, no
    // claveados por callId: un provider puede devolver ids duplicados (p. ej.
    // el fallback `ollama-<nombre>` ante dos llamadas a la misma tool) y un
    // Map por callId hacía que el segundo resultado pisara al primero — el
    // modelo recibía el mismo resultado dos veces y el de la primera llamada
    // se perdía en silencio.
    const outcomes = parallel ? new Array(executable.length) : null;
    const entryPosition = new Map();
    if (parallel) executable.forEach((entry, index) => entryPosition.set(entry, index));

    if (parallel) {
      emit(EVENT_TYPES.TOOL_BATCH_PARALLEL, { count: executable.length });
      // `started` para cada tool ANTES de lanzar el lote: el adaptador abre un
      // indicador por tool y los cierra con `finished`.
      for (const entry of executable) {
        emit(EVENT_TYPES.TOOL_STARTED, { callId: entry.callId, tool: entry.tool.name, round: rounds, parallel: true });
      }
      const settled = await Promise.allSettled(executable.map((entry) => runToolExecution(entry.tool, entry.args, { callId: entry.callId, signal, ...(toolContext ?? {}) }, limits, { turnTimeoutMs: limits.timeoutMs })));
      settled.forEach((result, index) => {
        const entry = executable[index];
        if (result.status === "fulfilled") {
          outcomes[index] = result.value;
        } else {
          const caught = result.reason;
          outcomes[index] = {
            ok: false,
            error: caught instanceof AgentKitError
              ? caught
              : new AgentKitError("TOOL_EXECUTION_ERROR", `${entry.tool.name}: ${boundText(caught?.message ?? "handler failure", 300)}`),
            durationMs: 0,
            resultBytes: 0,
          };
        }
      });
    }

    let askedNow = false;
    for (const entry of entries) {
      if (entry.kind === "rejection") {
        pushRejection(toolExecutions, messages, { callId: entry.callId, tool: entry.toolName, rounds, code: entry.code, message: entry.message, emit, turnToolMessageIndexes });
        pruneTurnToolMessages();
        continue;
      }
      let execution;
      if (parallel) {
        execution = outcomes[entryPosition.get(entry)];
      } else {
        emit(EVENT_TYPES.TOOL_STARTED, { callId: entry.callId, tool: entry.tool.name, round: rounds });
        try {
          execution = await runToolExecution(entry.tool, entry.args, { callId: entry.callId, signal, ...(toolContext ?? {}) }, limits, { turnTimeoutMs: limits.timeoutMs });
        } catch (caught) {
          if (caught instanceof AskUserSignal) {
            // La tool se pausa para preguntar: se cierra el indicador abierto,
            // marcado como tal para que el adaptador no lo pinte como error.
            emit(EVENT_TYPES.TOOL_FINISHED, { callId: entry.callId, tool: entry.tool.name, ok: false, code: "ASK_USER", awaitingUser: true, durationMs: 0 });
            askUser = caught.args;
            askedNow = true;
            break;
          }
          const kitError = caught instanceof AgentKitError
            ? caught
            : new AgentKitError("TOOL_EXECUTION_ERROR", `${entry.tool.name}: ${boundText(caught?.message ?? "handler failure", 300)}`);
          execution = { ok: false, error: kitError, durationMs: 0, resultBytes: 0 };
        }
      }

      if (execution.ok) {
        // Issue #25: cada ejecución ok cumple su requisito — el forzado pasa
        // a la siguiente tool de la lista (secuencial).
        const required = requiredSpecs.find((spec) => spec.name === entry.tool.name);
        if (required) calledSpecs.add(entry.tool.name);
      }
      if (!execution.ok) {
        toolExecutions.push({ callId: entry.callId, tool: entry.tool.name, round: rounds, ok: false, error: execution.error.toJSON(), durationMs: execution.durationMs ?? 0, resultBytes: 0, truncated: false });
        emit(EVENT_TYPES.TOOL_FINISHED, { callId: entry.callId, tool: entry.tool.name, ok: false, code: execution.error.code, durationMs: execution.durationMs ?? 0 });
        // Alias histórico (`tool.executed`): se mantiene para hosts ya
        // desplegados que filtran por ese nombre; `finished` es el canónico.
        emit(EVENT_TYPES.TOOL_EXECUTED, { callId: entry.callId, tool: entry.tool.name, ok: false, code: execution.error.code });
        messages.push({ role: "tool", name: entry.tool.name, toolCallId: entry.callId, text: `Error ${execution.error.code}: ${execution.error.message}` });
        turnToolMessageIndexes.push(messages.length - 1);
        pruneTurnToolMessages();
        continue;
      }
      if (execution.format === "artifact") {
        // Tool produced bytes: register the artifact, confirm creation to the
        // model in bounded text (the library informs creation, never delivery).
        const descriptor = createArtifact({
          filename: execution.value?.filename,
          mimeType: execution.value?.mimeType,
          data: execution.value?.bytes ?? execution.value?.data,
        }, { limits });
        artifactsOut?.push({ descriptor, bytes: execution.value?.bytes ?? execution.value?.data });
        const confirmation = `artifact created (not delivered): id=${descriptor.id} filename=${descriptor.filename} mimeType=${descriptor.mimeType} sizeBytes=${descriptor.sizeBytes} sha256=${descriptor.checksum.value}`;
        toolExecutions.push({ callId: entry.callId, tool: entry.tool.name, round: rounds, ok: true, error: null, durationMs: execution.durationMs, resultBytes: descriptor.sizeBytes, truncated: false });
        emit(EVENT_TYPES.TOOL_FINISHED, { callId: entry.callId, tool: entry.tool.name, ok: true, durationMs: execution.durationMs, resultBytes: descriptor.sizeBytes });
        emit(EVENT_TYPES.TOOL_EXECUTED, { callId: entry.callId, tool: entry.tool.name, ok: true, durationMs: execution.durationMs });
        messages.push({ role: "tool", name: entry.tool.name, toolCallId: entry.callId, text: confirmation });
        turnToolMessageIndexes.push(messages.length - 1);
        pruneTurnToolMessages();
        continue;
      }
      toolExecutions.push({
        callId: entry.callId,
        tool: entry.tool.name,
        round: rounds,
        ok: true,
        error: null,
        durationMs: execution.durationMs,
        resultBytes: execution.resultBytes,
        truncated: Boolean(execution.truncated),
      });
      if (execution.format === "json") {
        // D-12: tool-declared structured output reaches the consumer as a real
        // json block (and reaches the model as its serialized tool message).
        jsonOut?.push({ tool: entry.tool.name, value: execution.value });
      }
      emit(EVENT_TYPES.TOOL_FINISHED, { callId: entry.callId, tool: entry.tool.name, ok: true, durationMs: execution.durationMs, resultBytes: execution.resultBytes });
      emit(EVENT_TYPES.TOOL_EXECUTED, { callId: entry.callId, tool: entry.tool.name, ok: true, durationMs: execution.durationMs, resultBytes: execution.resultBytes });
      messages.push({ role: "tool", name: entry.tool.name, toolCallId: entry.callId, text: execution.modelText });
      turnToolMessageIndexes.push(messages.length - 1);
      pruneTurnToolMessages();
    }

    if (askedNow) {
      return { outcome: "ask_user", text: "", rounds, toolExecutions, usage: lastUsage, error: null, askUser, messages, warnings, toolCallsThisAttempt: calls };
    }
    if (rounds >= limits.maxToolRounds) {
      requireToolUnmetWarning();
      // D-08: the model gets NO extra TOOL round after the limit. Pero con
      // finalAnswerWithoutTools (H5 del bot) SÍ hay una llamada final SIN
      // menú de tools: el modelo pequeño que gastó los rounds en tools suele
      // devolver text:"" y el host se inventa un fallback. Sin tools delante
      // no puede recursar (acotado por construcción); si la llamada falla o
      // vuelve vacía, vale el comportamiento previo.
      if (limits.finalAnswerWithoutTools && !signal?.aborted) {
        try {
          messages.push({
            role: "system",
            text: "The tool round limit is reached. Write the final answer NOW using the information already obtained; do not call any more tools.",
          });
          const finalResponse = await chatWithRetry({ provider, messages, registry, limits, signal, emit, round: rounds, tools: [] });
          lastUsage = finalResponse.usage ?? lastUsage;
          const finalText = finalResponse.text ?? "";
          messages.push({ role: "assistant", text: finalText });
          return { outcome: "rounds_exhausted", text: finalText, rounds, toolExecutions, usage: lastUsage, error, askUser, messages, warnings, toolCallsThisAttempt: calls };
        } catch (caught) {
          if (caught instanceof AgentKitError && caught.code === "PROVIDER_CANCELLED") {
            return { outcome: "cancelled", text: "", rounds, toolExecutions, usage: lastUsage, error: null, askUser: null, messages, warnings, toolCallsThisAttempt: calls };
          }
          // D-08 fallback: el último texto del modelo manda.
        }
      }
      // D-08: the model gets NO extra round after the limit — its last text
      // stands and the session marks the partial result with a warning.
      return { outcome: "rounds_exhausted", text, rounds, toolExecutions, usage: lastUsage, error, askUser, messages, warnings, toolCallsThisAttempt: calls };
    }
  }
}

/** Structured rejection: recorded, evented and fed back to the model. */
function pushRejection(toolExecutions, messages, { callId, tool, rounds, code, message, emit = () => {}, turnToolMessageIndexes = null }) {
  toolExecutions.push({ callId, tool, round: rounds, ok: false, error: { code, message: boundText(message, 300) }, durationMs: 0, resultBytes: 0, truncated: false });
  emit?.(EVENT_TYPES.TOOL_REJECTED, { callId, tool, code });
  messages.push({ role: "tool", name: tool, toolCallId: callId, text: `Error ${code}: ${boundText(message, 300)}` });
  if (turnToolMessageIndexes) turnToolMessageIndexes.push(messages.length - 1);
}

/** Provider call with the D-09 retry policy: network-class failures only. */
async function chatWithRetry({ provider, messages, registry, limits, signal, emit, round, tools = null }) {
  let lastError = null;
  for (let attempt = 0; attempt <= Math.max(0, limits.providerRetries); attempt += 1) {
    if (signal?.aborted) throw new AgentKitError("PROVIDER_CANCELLED", "turn cancelled before provider call");
    emit(EVENT_TYPES.MODEL_REQUEST, { round, attempt });
    try {
      const response = await provider.chat({
        messages,
        // requireTool / ronda final: menú override ([] = sin tools);
        // null = el registro completo.
        tools: tools ?? registry.specs(),
        signal,
        timeoutMs: limits.providerTimeoutMs,
      });
      return {
        text: typeof response?.text === "string" ? response.text : "",
        toolCalls: Array.isArray(response?.toolCalls) ? response.toolCalls : [],
        usage: response?.usage ?? null,
      };
    } catch (caught) {
      const kitError = caught instanceof AgentKitError
        ? caught
        : new AgentKitError("PROVIDER_UNAVAILABLE", boundText(caught?.message ?? "provider failure", 300));
      lastError = kitError;
      if (!RETRYABLE.has(kitError.code) || attempt >= limits.providerRetries || signal?.aborted) throw kitError;
      await sleep(Math.min(500, 250 * (attempt + 1)), signal);
    }
  }
  throw lastError;
}

function sleep(ms, signal) {
  return new Promise((resolve) => {
    let onAbort = null;
    const timer = setTimeout(() => {
      // 1.23.1: el listener de abort se retira también cuando gana el timer
      // (antes solo se limpiaba el timer: la señal del turno acumulaba
      // listeners hasta su AbortController).
      if (onAbort) signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    onAbort = () => {
      clearTimeout(timer);
      resolve();
    };
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}
