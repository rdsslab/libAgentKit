/**
 * Default limits and their resolution (paso 2, §15). Numbers are consequences
 * of the contracts, not tuning knobs to chase quality: the host can tighten
 * them, the core never exceeds them.
 */

export const DEFAULT_LIMITS = Object.freeze({
  maxToolRounds: 3,
  maxToolCallsPerTurn: 6,
  // Issue #26: budget ACUMULADO de ejecuciones de tools por turno, a través de
  // TODOS sus reintentos de recuperación (emptyRetries, claimRetries,
  // languageRetries, continuations…). `maxToolCallsPerTurn` se cuenta por
  // intento y los reintentos lo multiplicaban (medido: 20 ejecuciones con cap
  // 8). null = ilimitado (comportamiento histórico); al agotarse, las llamadas
  // se rechazan (TOOL_BUDGET_EXHAUSTED) y, si el turno queda sin texto, el
  // statusReason es tool_budget.
  maxToolExecutionsPerTurn: null,
  timeoutMs: 120_000,
  // Alineado con timeoutMs (invariante de abajo): un deadline por llamada MAYOR
  // que el del turno nunca llegaría a dispararse — el turno entero muere antes
  // por su propia señal (config fantasma, detectado en la revisión de 1.5).
  providerTimeoutMs: 120_000,
  providerRetries: 2,
  maxArgBytes: 32 * 1024,
  maxToolResultBytes: 64 * 1024,
  maxToolResultChars: null,
  maxTurnToolChars: null,
  maxHistoryMessages: 60,
  maxAttachmentBytes: 20 * 1024 * 1024,
  // Topes POR MENSAJE (no por adjunto): sin ellos un solo mensaje con N imágenes
  // grandes materializa N × maxAttachmentBytes en memoria antes de decidir nada.
  // Coste estimado de una imagen en tokens de contexto. Depende del modelo y del
  // proyector (576 es un valor conservador habitual); el host puede ajustarlo.
  visionTokensPerImage: 576,
  maxAttachmentsPerMessage: 8,
  maxAttachmentBytesPerMessage: 40 * 1024 * 1024,
  // K3/K7: "truncate" recorta y avisa (comportamiento histórico); "reject"
  // lanza ATTACHMENTS_OVERFLOW ANTES del turno para que el host decida el
  // recorte y reintente sin gastar una ronda de modelo.
  attachmentOverflow: "truncate",
  artifacts: Object.freeze({
    inlineMaxBytes: 256 * 1024,
    chunkBytes: 512 * 1024,
    maxBytes: 512 * 1024 * 1024,
  }),
  // Auto-compaction triggers (null = disabled; compaction can always be manual)
  compactAtMessages: null,
  compactAtTokens: null,
  // Session-level operational quotas (null = disabled). Count turns, tool calls
  // and wall-clock time across the whole session, not per turn.
  maxTurnsPerSession: null,
  maxToolCallsPerSession: null,
  maxWallClockMsPerSession: null,
  // Minimum characters for the model's final text to be considered a complete
  // response. If the text is shorter than this and there are no artifact/json
  // blocks, a RESPONSE_TOO_SHORT warning is added to the envelope. Default 1
  // (almost any text passes). Set to 0 to disable the check.
  minResponseTextChars: 1,
  // Audit / runtime (1.0). maxAuditMessages caps q>0 retained entries.
  maxAuditMessages: 50,
  recentMessageIdsMax: 256,
  retainAttachmentBytes: false,
  // Al agotar maxToolRounds, el modelo pequeño suele devolver text:"" porque
  // la última llamada aún ofrecía el menú de tools. Por defecto (K9) el kit
  // hace UNA llamada final SIN tools (no puede recursar) pidiendo redactar la
  // respuesta con lo ya obtenido; si falla, vale el comportamiento previo
  // (D-08). Poner false restaura estrictamente el comportamiento legacy.
  finalAnswerWithoutTools: true,
  // K6: detección opt-in de texto final incoherente. "off" no añade
  // heurísticas de contenido (postura por defecto del kit); "warn" añade
  // RESPONSE_GARBLED cuando la señal es inequívoca; "reject" (issue #21) además
  // rechaza el galimatías automáticamente (rejected + rejectReason:"garbled_text"
  // + marcador noResponse en el commit) — sin necesidad del hook confirm().
  garbledText: "off",
  // Issue #14: reintentos cuando el modelo escribe una tool como texto en vez
  // de llamarla (TOOL_SIMULATED_IN_TEXT). 1 = comportamiento histórico.
  toolSimulationRetries: 1,
  // Issue #15 K-A: si el turno no deja texto entregable (vacío, o incoherente
  // con garbledText:"warn"), reintenta con una consigna neutra. 0 =
  // comportamiento actual (se entrega el turno vacío con EMPTY_RESPONSE).
  emptyRetries: 0,
  // Issue #15 K-C: código truncado (``` sin cierre o corchetes desequilibrados)
  // → pedir continuación al modelo hasta cerrar. 0 = comportamiento actual.
  continuations: 0,
  // Issue #15 K-B: con adjuntos que superan ATTACHMENT_TIMEOUT.aboveBytes,
  // recortar el presupuesto del turno a ATTACHMENT_TIMEOUT.timeoutMs (no
  // gastar minutos en un modelo pequeño que no va a responder). Default off.
  autoTimeoutByAttachments: false,
  // Issue #21: si send({ language }) pidió un idioma y la evidencia detecta
  // desvío, reintentar con consigna neutra del kit (mismo patrón que
  // emptyRetries). Warning LANGUAGE_RETRIED { attempts, recovered }. 0 = solo
  // señal (LANGUAGE_DEVIATION), el host decide. Tope: 5.
  languageRetries: 0,
  // Issue #21: si RESPONSE_STUCK_REPEAT (respuesta idéntica a la anterior),
  // reintentar con consigna neutra del kit. Warning STUCK_RETRIED
  // { attempts, recovered, sessionReset }. El kit NO resetea la sesión solo
  // (el historial es dato del usuario): sessionReset viaja siempre en false y
  // el host conserva deleteScope como último recurso. 0 = solo señal. Tope: 5.
  stuckRetries: 0,
  // Issue #23: detección opt-in de claims de acción SIN respaldo ("he creado
  // el archivo" sin ejecución de tool que lo respalde) → warning
  // ACTION_CLAIM_UNBACKED. "off" no añade heurísticas de vocabulario (misma
  // postura que garbledText); "warn" activa la detección (y el gate de
  // claimRetries — ver la invariante de abajo).
  actionClaims: "off",
  // Issue #23: con ACTION_CLAIM_UNBACKED detectado, reintento con consigna
  // neutra ("llama a la tool o di que no la llamaste"). Warning CLAIM_RETRIED
  // { attempts, recovered }. Requiere actionClaims:"warn" (invariante de
  // resolveLimits: claimRetries sin detección es config fantasma, lección H17).
  // 0 = solo señal. Tope: 5.
  claimRetries: 0,
  // Issue #31: re-emisiones de un formulario pendiente cuando las respuestas
  // estructuradas (send({ answers })) no casan con él. 0 = sin re-emisión (la
  // primera respuesta inválida se acepta en modo tolerante). Misma familia que
  // emptyRetries/stuckRetries; tope duro 5 en el código de la sesión.
  formRetries: 2,
  // Issue #29: bucle generativo DENTRO de la respuesta final — findStuckRepeat
  // solo compara contra el historial y no ve cuando la propia respuesta
  // autoprolifera bloques casi idénticos (medido 2026-12-18, qwen3.5:0.8b:
  // 5 ítems "N. Otro estudiante - Vestimenta idéntica…" en un solo turno).
  // Detección estructural (bloques normalizados con el mismo prefijo).
  // "off" = comportamiento histórico; "warn" añade REPEAT_IN_ANSWER;
  // "reject" además descarta la respuesta (rejected + rejectReason
  // "repeat_in_answer" + marcador noResponse, mismo camino que
  // garbledText:"reject").
  repeatInAnswer: "off",
  // Issue #35: la respuesta final es SOLO una URL (el modelo vuelca una fuente
  // sin responder) y el turno tiene fuentes. Estructural (como garbledText):
  // "off" = comportamiento histórico; "warn" añade BARE_URL_ANSWER; "reject"
  // además descarta la respuesta (rejected + rejectReason:"bare_url_answer" +
  // marcador noResponse, mismo camino que garbledText:"reject"). Sin fuentes,
  // una respuesta de solo URL puede ser legítima (el usuario pidió un enlace):
  // el detector no dispara.
  bareUrlAnswer: "off",
  // Issue #34: auto-recuperación de CONTEXT_OVERFLOW — ante PROVIDER_CONTEXT_OVERFLOW
  // el kit compacta la sesión y rehace el turno (acotado e idempotente). 0 =
  // comportamiento histórico (compacta pero lanza CONTEXT_OVERFLOW). Misma
  // familia que emptyRetries/stuckRetries; tope duro 5 en el código de la
  // sesión. Warning CONTEXT_OVERFLOW_RETRIED { attempts, recovered }.
  contextOverflowRetries: 0,
  // Issue #17: tope de resolución (lado mayor, px) para adjuntos de imagen.
  // Medido con lfm3-omni:2b en CPU: ≥2 MP degenera el texto o aborta el
  // provider; ≤0.9 MP (720×1280) funciona. 0 = desactivado (comportamiento
  // histórico: la imagen se envía tal cual). PNG se reduce en el cliente;
  // el resto de formatos usan el hook `attachmentImageResizer` del host.
  attachmentImageMaxEdge: 0,
});

/**
 * Issue #15 K-B: defaults del recorte automático de presupuesto por adjuntos.
 * Validados en la matriz del integrador: foto de 450 kB + lfm3-omni:2b →
 * TURN_TIMEOUT a los 240 s sin respuesta; con 150 s el host reacciona antes.
 */
export const ATTACHMENT_TIMEOUT = Object.freeze({
  aboveBytes: 200 * 1024,
  timeoutMs: 150_000,
});

const POSITIVE_INT_KEYS = [
  "maxToolRounds",
  "maxToolCallsPerTurn",
  "maxToolExecutionsPerTurn",
  "timeoutMs",
  "providerTimeoutMs",
  "providerRetries",
  "maxArgBytes",
  "maxToolResultBytes",
  "maxToolResultChars",
  "maxTurnToolChars",
  "maxHistoryMessages",
  "maxAttachmentBytes",
  "visionTokensPerImage",
  "maxAttachmentsPerMessage",
  "maxAttachmentBytesPerMessage",
  "compactAtMessages",
  "compactAtTokens",
  "maxTurnsPerSession",
  "maxToolCallsPerSession",
  "maxWallClockMsPerSession",
  "minResponseTextChars",
  "maxAuditMessages",
  "recentMessageIdsMax",
  "toolSimulationRetries",
  "emptyRetries",
  "continuations",
  "attachmentImageMaxEdge",
  "languageRetries",
  "stuckRetries",
  "claimRetries",
  "formRetries",
  "contextOverflowRetries",
];

function assertPositiveIntOrNull(key, value) {
  if (value === null || value === undefined) return null;
  // providerRetries legitimately accepts 0 (disable retries, D-09).
  // minResponseTextChars accepts 0 to disable the RESPONSE_TOO_SHORT check.
  // toolSimulationRetries accepts 0 to disable the simulation retry.
  // emptyRetries/continuations accept 0: it is their default (feature off).
  // attachmentImageMaxEdge accepts 0: disabled (send the image as-is).
  // languageRetries/stuckRetries/claimRetries accept 0: signal-only
  // (historical behavior). formRetries accepts 0: no re-issued form.
  // contextOverflowRetries accepts 0: no auto-recovery (historical behavior).
  const zeroAcceptable = new Set([
    "providerRetries",
    "minResponseTextChars",
    "toolSimulationRetries",
    "emptyRetries",
    "continuations",
    "attachmentImageMaxEdge",
    "languageRetries",
    "stuckRetries",
    "claimRetries",
    "formRetries",
    "contextOverflowRetries",
  ]);
  const minimum = zeroAcceptable.has(key) ? 0 : 1;
  if (!Number.isInteger(value) || value < minimum) {
    // El mensaje decía «non-negative» para TODAS las claves mientras el mínimo
    // real era 1 en casi todas: a quien pasaba `maxHistoryMessages: 0` se le
    // respondía que 0 sí valía. El texto anuncia ahora el mínimo que se aplica.
    throw new TypeError(`limits.${key} must be an integer >= ${minimum} or null (got ${String(value)})`);
  }
  return value;
}

/**
 * Issue #22: fusionar overrides sobre una base de límites con la regla de
 * arrastre de `suggestLimits` — un override de solo `timeoutMs` arrastra
 * `providerTimeoutMs` (si no se fija explícito), si no el deadline por llamada
 * se queda con el del modelo anterior. Compartido por `AgentSession.setLimits`
 * y `runtime.switchModel({ limits })`.
 */
export function mergeLimits(base, overrides) {
  const merged = { ...(base ?? {}), ...(overrides ?? {}) };
  if (overrides?.timeoutMs != null && overrides?.providerTimeoutMs == null) {
    merged.providerTimeoutMs = overrides.timeoutMs;
  }
  return resolveLimits(merged);
}

/** Deep-merge host overrides over the defaults, validating every field. */
export function resolveLimits(overrides = {}) {
  if (!overrides || typeof overrides !== "object") {
    throw new TypeError("limits must be an object");
  }
  const resolved = { ...DEFAULT_LIMITS };
  for (const key of POSITIVE_INT_KEYS) {
    if (key in overrides) resolved[key] = assertPositiveIntOrNull(key, overrides[key]);
  }
  // Invariante de alineación de deadlines (lección H17, revisión 1.5): el
  // deadline por llamada al proveedor nunca gobierna más que el del turno.
  //   - providerTimeoutMs NO explícito → SIGUE a timeoutMs: subir el turno sube
  //     la llamada (un solo número domina; en CPU una generación larga es
  //     trabajo real, no un cuelgue).
  //   - providerTimeoutMs explícito → se respeta como techo INTERNO, pero se
  //     clampa a timeoutMs si lo excede (si no, jamás dispararía: el turno
  //     entero muere antes por su propia señal).
  // Solo aplica cuando ambos son enteros positivos: null/valores no utilizables
  // conservan su semántica previa (fallback del transporte en provider.js).
  const providerExplicit = overrides.providerTimeoutMs != null;
  if (Number.isInteger(resolved.timeoutMs) && resolved.timeoutMs > 0) {
    if (!providerExplicit) {
      resolved.providerTimeoutMs = resolved.timeoutMs;
    } else if (Number.isInteger(resolved.providerTimeoutMs) && resolved.providerTimeoutMs > resolved.timeoutMs) {
      resolved.providerTimeoutMs = resolved.timeoutMs;
    }
  }
  if ("retainAttachmentBytes" in overrides) {
    if (typeof overrides.retainAttachmentBytes !== "boolean") {
      throw new TypeError("limits.retainAttachmentBytes must be a boolean");
    }
    resolved.retainAttachmentBytes = overrides.retainAttachmentBytes;
  }
  if ("finalAnswerWithoutTools" in overrides) {
    if (typeof overrides.finalAnswerWithoutTools !== "boolean") {
      throw new TypeError("limits.finalAnswerWithoutTools must be a boolean");
    }
    resolved.finalAnswerWithoutTools = overrides.finalAnswerWithoutTools;
  }
  if ("attachmentOverflow" in overrides) {
    if (!["truncate", "reject"].includes(overrides.attachmentOverflow)) {
      throw new TypeError('limits.attachmentOverflow must be "truncate" or "reject"');
    }
    resolved.attachmentOverflow = overrides.attachmentOverflow;
  }
  if ("garbledText" in overrides) {
    if (!["off", "warn", "reject"].includes(overrides.garbledText)) {
      throw new TypeError('limits.garbledText must be "off", "warn" or "reject"');
    }
    resolved.garbledText = overrides.garbledText;
  }
  if ("autoTimeoutByAttachments" in overrides) {
    if (typeof overrides.autoTimeoutByAttachments !== "boolean") {
      throw new TypeError("limits.autoTimeoutByAttachments must be a boolean");
    }
    resolved.autoTimeoutByAttachments = overrides.autoTimeoutByAttachments;
  }
  if ("actionClaims" in overrides) {
    if (!["off", "warn"].includes(overrides.actionClaims)) {
      throw new TypeError('limits.actionClaims must be "off" or "warn"');
    }
    resolved.actionClaims = overrides.actionClaims;
  }
  if ("repeatInAnswer" in overrides) {
    if (!["off", "warn", "reject"].includes(overrides.repeatInAnswer)) {
      throw new TypeError('limits.repeatInAnswer must be "off", "warn" or "reject"');
    }
    resolved.repeatInAnswer = overrides.repeatInAnswer;
  }
  if ("bareUrlAnswer" in overrides) {
    if (!["off", "warn", "reject"].includes(overrides.bareUrlAnswer)) {
      throw new TypeError('limits.bareUrlAnswer must be "off", "warn" or "reject"');
    }
    resolved.bareUrlAnswer = overrides.bareUrlAnswer;
  }
  // Issue #23: invariante anti config fantasma (lección H17) — claimRetries
  // sin detección no haría nada visible: los reintentos actúan sobre la
  // detección de ACTION_CLAIM_UNBACKED, que vive en actionClaims.
  if (Number.isInteger(resolved.claimRetries) && resolved.claimRetries > 0 && resolved.actionClaims === "off") {
    throw new TypeError('limits.claimRetries requires limits.actionClaims to be "warn"');
  }
  const artifactOverrides = overrides.artifacts ?? {};
  // `artifacts: 5` reventaba con «Cannot use 'in' operator» desde dentro del
  // bucle: un TypeError crudo del motor en vez de decir qué opción está mal.
  if (typeof artifactOverrides !== "object" || Array.isArray(artifactOverrides)) {
    throw new TypeError("limits.artifacts must be an object");
  }
  const artifacts = { ...DEFAULT_LIMITS.artifacts };
  for (const key of Object.keys(artifacts)) {
    if (key in artifactOverrides) {
      artifacts[key] = assertPositiveIntOrNull(`artifacts.${key}`, artifactOverrides[key]);
    }
  }
  resolved.artifacts = artifacts;
  return Object.freeze(resolved);
}
