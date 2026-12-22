/**
 * Stable error/warning codes and the library error type (paso 2, §7).
 *
 * Every code declares its default recoverability and source. `AgentKitError`
 * serializes to a safe envelope error: code, bounded message, recoverable,
 * source — never secrets, stack traces or absolute paths.
 */

export const ERROR_CODES = Object.freeze({
  // input / session
  INPUT_INVALID: { recoverable: false, source: "input" },
  INPUT_TOO_LARGE: { recoverable: false, source: "input" },
  // K3/K7: el mensaje excede los topes de adjuntos y el host eligió
  // `attachmentOverflow: "reject"` (en vez de truncar/recortar en silencio).
  ATTACHMENTS_OVERFLOW: { recoverable: false, source: "input" },
  SESSION_CONCURRENT: { recoverable: true, source: "session" },
  SESSION_BUSY: { recoverable: true, source: "session" },
  RATE_LIMITED: { recoverable: true, source: "session" },
  PROVIDER_BUSY: { recoverable: true, source: "session" },
  CONTEXT_OVERFLOW: { recoverable: true, source: "session" },
  HISTORY_INVALID: { recoverable: false, source: "input" },
  STATE_INVALID: { recoverable: false, source: "input" },
  STATE_INCOMPATIBLE: { recoverable: false, source: "input" },
  STATE_AND_HISTORY: { recoverable: false, source: "input" },
  // Otro escritor guardó este scope entre nuestra carga y nuestro guardado: el
  // estado que teníamos en memoria ya no es la verdad en disco (multiproceso).
  STATE_CONFLICT: { recoverable: true, source: "session" },
  // provider
  PROVIDER_UNAVAILABLE: { recoverable: true, source: "provider" },
  PROVIDER_TIMEOUT: { recoverable: true, source: "provider" },
  PROVIDER_PROTOCOL: { recoverable: true, source: "provider" },
  PROVIDER_CANCELLED: { recoverable: true, source: "provider" },
  // El provider rechazó la petición porque no cabe en el contexto REALMENTE
  // servido (Ollama reutiliza la instancia cargada aunque el request pida más
  // num_ctx: "request (N tokens) exceeds the available context size (M)").
  // Es un fallo del entorno, no del protocolo: con descargar y recargar el
  // modelo suele curarse (details lleva httpStatus y los tokens de cada lado).
  PROVIDER_CONTEXT_OVERFLOW: { recoverable: true, source: "provider" },
  // Issue #17: el provider abortó la generación por bucle de tokens
  // ("prediction aborted, token repeat limit reached" en Ollama). Señal
  // propia para que el host decida (reintentar con consigna, bajar la
  // resolución del adjunto, avisar) en vez de reintentar a ciegas.
  PROVIDER_REPEAT_ABORT: { recoverable: true, source: "provider" },
  // tools
  TOOL_UNKNOWN: { recoverable: false, source: "tool" },
  TOOL_NOT_AUTHORIZED: { recoverable: false, source: "tool" },
  TOOL_SCHEMA_INVALID: { recoverable: false, source: "tool" },
  TOOL_ARGS_TOO_LARGE: { recoverable: false, source: "tool" },
  TOOL_RESULT_TOO_LARGE: { recoverable: false, source: "tool" },
  TOOL_EXECUTION_ERROR: { recoverable: true, source: "tool" },
  // artifacts
  ARTIFACT_TOO_LARGE: { recoverable: false, source: "tool" },
  ARTIFACT_INVALID: { recoverable: false, source: "tool" },
  ARTIFACT_INCOMPLETE: { recoverable: true, source: "session" },
  // session-level operational quotas (Paso 3)
  SESSION_LIMIT_TURNS: { recoverable: true, source: "session" },
  SESSION_LIMIT_TOOL_CALLS: { recoverable: true, source: "session" },
  SESSION_LIMIT_WALLCLOCK: { recoverable: true, source: "session" },
  // envelope mal formado producido por el propio núcleo (invariante, no uso normal)
  ENVELOPE_INVALID: { recoverable: false, source: "session" },
});

/** Codes that are warnings on the envelope instead of hard failures. */
export const WARNING_CODES = Object.freeze([
  "TOOL_LIMIT_ROUNDS",
  "EMPTY_RESPONSE",
  "QUESTION_EXPIRED",
  "TURN_TIMEOUT",
  "SUMMARY_DERIVED",
  "SUMMARY_TRUNCATED",
  "SUMMARY_STALE_NOT_INJECTED",
  "SUMMARY_REDACTED",
  "AUDIT_TRUNCATED",
  "DUPLICATE_SUPPRESSED",
  "CAPABILITY_UNSUPPORTED",
  "TOOL_RESULT_TOO_LARGE",
  "ARTIFACT_INCOMPLETE",
  "RESPONSE_TOO_SHORT",
  "QUOTED_UNRESOLVED",
  "CONTEXT_TRUNCATED_SUSPECTED",
  "CONTEXT_UNKNOWN",
  "ATTACHMENTS_TRUNCATED",
  "CONTEXT_IMAGES_OVER_BUDGET",
  "STATE_CONFLICT",
  // send({ requireTool }): tras el aviso inyectado, el modelo siguió sin
  // llamar la tool requerida. El turno es válido (texto del modelo), pero el
  // host debe saber que la obligación no se cumplió.
  "REQUIRE_TOOL_UNMET",
  // send({ confirm }): el host validó la respuesta antes del commit y la
  // rechazó (D-16). El turno es válido y el envelope se entrega, pero la
  // entrada del asistente no se commitea al historial.
  "RESPONSE_REJECTED",
  // Texto final presente pero incoherente/ininteligible (opt-in via
  // limits.garbledText). El host-puente puede decidir no entregarlo.
  "RESPONSE_GARBLED",
  // Issue #35: la respuesta final es SOLO una URL (el modelo vuelca una fuente
  // sin responder) y el turno tiene fuentes. Estructural (opt-in via
  // limits.bareUrlAnswer). "reject" la descarta (mismo camino que
  // garbledText:"reject": rejected + rejectReason + marcador noResponse).
  "BARE_URL_ANSWER",
  // Issue #34: el contexto desbordó la ventana del modelo y el kit compactó +
  // reintentó el turno (opt-in via limits.contextOverflowRetries). `details`
  // { attempts, recovered }: recovered=false → vale el CONTEXT_OVERFLOW de hoy.
  "CONTEXT_OVERFLOW_RETRIED",
  // El modelo escribió la llamada a una tool como texto/código en vez de
  // emitir la tool call real (issue #6, modelos pequeños). No se commitea.
  "TOOL_SIMULATED_IN_TEXT",
  // Issue #15 K-A: el turno no dejó texto entregable y limits.emptyRetries
  // pidió un reintento con consigna neutra. `details.recovered` dice si el
  // segundo intento dejó texto legible.
  "RESPONSE_RETRIED",
  // Issue #15 K-B: el presupuesto del turno se recortó a
  // ATTACHMENT_TIMEOUT.timeoutMs porque el mensaje lleva adjuntos grandes.
  "TIMEOUT_REDUCED",
  // Issue #15 K-C: la respuesta terminaba en código truncado (``` sin cierre
  // o corchetes desequilibrados) y limits.continuations pidió continuación.
  // `details.resolved` dice si el código quedó cerrado al final.
  "RESPONSE_CONTINUED",
  // Issue #17: el adjunto superaba limits.attachmentImageMaxEdge pero no se
  // pudo reducir (formato sin reescalador integrado y sin hook del host, o el
  // hook falló). La imagen se envía tal cual: el host decide (subir el tope,
  // inyectar attachmentImageResizer, avisar al usuario).
  "ATTACHMENT_IMAGE_UNRESIZED",
  // Issue #17: el adjunto se redució en el cliente para respetar
  // limits.attachmentImageMaxEdge (PNG integrado o hook del host). Details:
  // dimensiones/bytes antes y después + `via`.
  "ATTACHMENT_IMAGE_DOWNSCALED",
  // Issue #18 (y observación de #17): el texto final es idéntico (normalizado)
  // a la respuesta assistant más reciente del historial — el modelo puede
  // estar atrapado en un bucle. Señal estructural para que el host reaccione
  // (reintentar con consigna distinta, resetear el scope).
  "RESPONSE_STUCK_REPEAT",
  // Issue #19: send({ language }) pidió un idioma y la respuesta final se
  // apartó de él con evidencia decidida (detector conservador: en duda, no
  // se emite). Details: { requested, detected }. El host decide si reintentar.
  "LANGUAGE_DEVIATION",
  // Issue #21: limits.languageRetries pidió reintentar el desvío de idioma
  // con consigna neutra del kit. Details: { attempts, recovered, failedWith? }.
  "LANGUAGE_RETRIED",
  // Issue #21: limits.stuckRetries pidió reintentar la respuesta atrapada con
  // consigna neutra del kit. Details: { attempts, recovered, sessionReset,
  // failedWith? } — sessionReset viaja siempre en false: el kit no resetea la
  // sesión automáticamente (el historial es dato del usuario).
  "STUCK_RETRIED",
  // Issue #23: el texto final AFIRMA una acción de tool (crear/guardar
  // archivo, buscar en internet) que ninguna ejecución de tool del turno
  // respaldó. Confabulación de éxito: sin esta señal el usuario recibe la
  // mentira con aspecto de éxito. Details: { claims: [{ category, sample }] }.
  // Opt-in via limits.actionClaims:"warn" (heurística de vocabulario acotada).
  "ACTION_CLAIM_UNBACKED",
  // Issue #23: limits.claimRetries pidió reintentar el claim sin respaldo con
  // consigna neutra del kit. Details: { attempts, recovered, failedWith? }.
  "CLAIM_RETRIED",
  // Issue #23 (router en dos etapas): la pasada de clasificación de intención
  // falló (provider caído/timeout/error) — el turno sigue SIN forzado (el
  // fallback seguro medido es NONE). Details: { code }.
  "INTENT_CLASSIFY_FAILED",
  // Issue #24: el clasificador devolvió contenido VACÍO — no decidió NONE,
  // no respondió. Típico de híbridos con razonamiento sin think:false (el
  // thinking se come el num_predict). El turno sigue sin forzado; el host
  // sabe que la pasada no decidió por vacío. Details: { backend }.
  "INTENT_CLASSIFY_EMPTY",
  // Issue #26: el budget acumulado de ejecuciones de tools del turno
  // (limits.maxToolExecutionsPerTurn) se agotó — los reintentos de
  // recuperación dejan de gastar rondas. Details: { executions, cap }.
  "TOOL_BUDGET_EXHAUSTED",
  // Issue #29: la respuesta final REPITE bloques casi idénticos entre sí
  // (bucla generativa intra-answer, p.ej. una lista numerada que se
  // autoprolifera). findStuckRepeat solo compara contra el historial; esto
  // mira dentro del texto. Señal ESTRUCTURAL (bloques normalizados con el
  // mismo prefijo), no juicio de contenido. Details: { blocks, example }.
  // Opt-in via limits.repeatInAnswer:"warn"|"reject".
  "REPEAT_IN_ANSWER",
  // Issue #31: las respuestas estructuradas (send({ answers })) no casan con
  // el formulario pendiente → el formulario se re-emite (sin commit). Con
  // `lenient: true` cuando se aceptan tras agotar limits.formRetries (el
  // usuario nunca queda atrapado). Details: { fields, attempts, lenient? }.
  "FORM_FIELD_INVALID",
  // Issue #31: texto crudo (sin `answers`) aceptado como respuesta de un
  // formulario pendiente (fallback inmediato — el usuario prefirió teclear en
  // vez de seleccionar). Details: { fieldCount }.
  "FORM_RAW_ANSWER",
]);

export class AgentKitError extends Error {
  /**
   * @param {string} code one of ERROR_CODES
   * @param {string} message safe, bounded, human-readable
   * @param {{ details?: object, recoverable?: boolean, source?: string }} [options]
   */
  constructor(code, message, options = {}) {
    const meta = ERROR_CODES[code] ?? { recoverable: false, source: "session" };
    super(message);
    this.name = "AgentKitError";
    this.code = code;
    this.recoverable = options.recoverable ?? meta.recoverable;
    this.source = options.source ?? meta.source;
    this.details = options.details ?? null;
  }

  /** Safe serialization for the envelope `error` field (paso 2, §7). */
  toJSON() {
    return {
      code: this.code,
      message: this.message,
      recoverable: this.recoverable,
      source: this.source,
      ...(this.details ? { details: this.details } : {}),
    };
  }
}

/** True when the code is one of the stable error codes. */
export const isKnownCode = (code) =>
  Object.hasOwn(ERROR_CODES, code) || WARNING_CODES.includes(code);

/**
 * Bounded text for model-facing or envelope-facing messages.
 * Never throws; always returns a string.
 */
export function boundText(value, maxChars = 500) {
  const text = typeof value === "string" ? value : String(value ?? "");
  if (text.length <= maxChars) return text;
  return `${text.slice(0, maxChars)}…[truncated]`;
}

/** Wrap an unknown thrown value into an AgentKitError without leaking internals. */
export function toAgentKitError(error, fallbackCode = "TOOL_EXECUTION_ERROR") {
  if (error instanceof AgentKitError) return error;
  const message = boundText(error instanceof Error ? error.message : error, 300);
  return new AgentKitError(fallbackCode, message);
}
