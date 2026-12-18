/**
 * Result envelope v2 (1.0): status separated from an ordered list of
 * discriminated content blocks. The envelope built once per turn is both the
 * value returned to the consumer and the value committed to history (D-02).
 *
 * v2: isolation is scopeId only; inReplyTo replaces the old reply field.
 */

import { isKnownCode } from "./errors.js";
import { validateFormFieldsShape } from "../core/forms.js";

export const ENVELOPE_VERSION = 2;

export const STATUS = Object.freeze({
  COMPLETED: "completed",
  NEEDS_INPUT: "needs_input",
  FAILED: "failed",
  CANCELLED: "cancelled",
});

const STATUSES = new Set(Object.values(STATUS));

/**
 * Motivo estructurado del estado del turno (K5). El host-puente puede decidir
 * qué informar sin parsear warnings de texto.
 */
export const STATUS_REASON = Object.freeze({
  TIMEOUT: "timeout",
  TOOL_LIMIT: "tool_limit",
  EMPTY: "empty",
  CANCELLED: "cancelled",
  PROVIDER_ERROR: "provider_error",
  CONTEXT_OVERFLOW: "context_overflow",
  REJECTED: "rejected",
  TOOL_SIMULATED: "tool_simulated",
  REQUIRE_TOOL_UNMET: "require_tool_unmet",
  // Issue #17: el provider abortó la generación por bucle de tokens
  // (PROVIDER_REPEAT_ABORT). El host decide el siguiente paso.
  REPEAT_ABORT: "repeat_abort",
  // Issue #26: el budget acumulado de ejecuciones de tools del turno se
  // agotó (limits.maxToolExecutionsPerTurn) y el turno terminó sin texto.
  TOOL_BUDGET: "tool_budget",
});

export const ENVELOPE_LANGUAGES = Object.freeze(["es", "en", "other"]);

/** Fresh envelope skeleton (v2: scopeId + inReplyTo; v1 fields are gone). */
export function createEnvelope({ status, scopeId, messageId, inReplyTo = null }) {
  if (!STATUSES.has(status)) throw new TypeError(`invalid status: ${status}`);
  if (typeof scopeId !== "string" || scopeId.length === 0) {
    throw new TypeError("createEnvelope requires a non-empty scopeId");
  }
  return {
    version: ENVELOPE_VERSION,
    status,
    scopeId,
    messageId,
    inReplyTo,
    content: [],
    toolExecutions: [],
    warnings: [],
    usage: null,
    error: null,
    // K5: motivo estructurado (null cuando no aplica / turno normal).
    statusReason: null,
    // Detalle estructurado del motivo (opcional).
    statusDetail: null,
    // K1: el host rechazó la respuesta vía confirm(); no se commitea al historial.
    rejected: false,
    rejectReason: null,
    // K2: índice estable de fuentes del turno (derivado de tools/json).
    sources: [],
    // Issue #12: idioma best-effort del turno (fallback cuando no hay señal).
    language: null,
  };
}

/**
 * Structured warning with a stable code (paso 2, §7).
 *
 * Un mismo código aparece UNA vez: repetirlo 50 veces (un warning por adjunto
 * omitido, por ejemplo) convierte el envelope en ruido para el adaptador. Las
 * repeticiones se acumulan en `count` y se conserva el primer mensaje.
 */
export function addWarning(envelope, code, message, details = null) {
  const existing = envelope.warnings.find((warning) => warning.code === code);
  if (existing) {
    existing.count = (existing.count ?? 1) + 1;
    if (details && !existing.details) existing.details = details;
    return;
  }
  envelope.warnings.push({
    code,
    message: String(message).slice(0, 500),
    ...(details ? { details } : {}),
  });
}

export function addTextBlock(envelope, text) {
  const value = String(text ?? "");
  if (value.length > 0) envelope.content.push({ type: "text", text: value });
}

/** Only for tool-declared structured output (D-12) — never for model prose. */
export function addJsonBlock(envelope, value, tool = null) {
  envelope.content.push({ type: "json", value, ...(tool ? { tool } : {}) });
}

export function addArtifactBlock(envelope, descriptor) {
  envelope.content.push(artifactBlock(descriptor));
}

export function addQuestionBlock(envelope, { questionId, text, options = null, freeText = true, resumeState = null, fields = null }) {
  const block = {
    type: "question",
    questionId,
    text: String(text),
    options,
    freeText: Boolean(freeText),
    ...(resumeState ? { resumeState } : {}),
  };
  // Issue #31: formulario v2 — el bloque es AUTO-DESCRITIVO: cualquier GUI
  // sabe con solo este JSON cómo mostrar la pregunta y armar sus controles
  // (campos tipados + opciones con ids estables asignados por el kit).
  // Un bloque sin `fields` es v1 byte-idéntico al histórico.
  if (fields != null) {
    block.formVersion = 2;
    block.fields = fields;
  }
  envelope.content.push(block);
}

/** Build the content block for an artifact descriptor (inline or chunked). */
export function artifactBlock(descriptor) {
  const transfer = { mode: descriptor.transfer.mode };
  if (descriptor.transfer.mode === "inline") {
    transfer.encoding = "base64";
    transfer.checksum = { ...descriptor.checksum };
  } else {
    transfer.protocolVersion = 1;
    transfer.chunkSize = descriptor.transfer.chunkSize;
  }
  return {
    type: "artifact",
    artifactId: descriptor.id,
    filename: descriptor.filename,
    mimeType: descriptor.mimeType,
    sizeBytes: descriptor.sizeBytes,
    transfer,
    ...(descriptor.transfer.mode === "inline" ? { content: descriptor.content } : {}),
  };
}

/** Mark an error on the envelope (failed status). */
export function setError(envelope, error) {
  envelope.error =
    error && typeof error.toJSON === "function"
      ? error.toJSON()
      : { code: "INPUT_INVALID", message: String(error).slice(0, 500), recoverable: false, source: "session" };
}

/**
 * Validate an envelope (used by import/export and tests). Throws TypeError on
 * structural violations; unknown codes and extra fields are tolerated to keep
 * forward compatibility, but the discriminated shapes are strict.
 */
export function validateEnvelope(envelope) {
  if (!envelope || typeof envelope !== "object") throw new TypeError("envelope must be an object");
  if (envelope.version !== ENVELOPE_VERSION) throw new TypeError(`unsupported envelope version: ${envelope.version}`);
  if (!STATUSES.has(envelope.status)) throw new TypeError(`invalid status: ${envelope.status}`);
  if (typeof envelope.messageId !== "string" || envelope.messageId.length === 0) {
    throw new TypeError("envelope.messageId must be a non-empty string");
  }
  if (typeof envelope.scopeId !== "string" || envelope.scopeId.length === 0) {
    throw new TypeError("envelope.scopeId must be a non-empty string");
  }
  if (!Array.isArray(envelope.content)) throw new TypeError("envelope.content must be an array");
  for (const block of envelope.content) validateBlock(block);
  if (envelope.status === STATUS.FAILED && !envelope.error) {
    throw new TypeError("failed envelopes require an error object");
  }
  if (envelope.status === STATUS.NEEDS_INPUT) {
    const questions = envelope.content.filter((b) => b.type === "question");
    if (questions.length !== 1) throw new TypeError("needs_input envelopes require exactly one question block");
  }
  if (!Array.isArray(envelope.warnings)) throw new TypeError("envelope.warnings must be an array");
  for (const warning of envelope.warnings) {
    if (!warning || typeof warning.code !== "string") throw new TypeError("warnings require a string code");
    // Los códigos son parte del contrato: un warning con un código que no está en
    // el registro es un bug del núcleo, no una variación del adaptador.
    if (!isKnownCode(warning.code)) throw new TypeError(`unknown warning code ${JSON.stringify(warning.code)}`);
  }
  return true;
}

function validateBlock(block) {
  if (!block || typeof block !== "object" || typeof block.type !== "string") {
    throw new TypeError("content blocks must be objects with a type");
  }
  switch (block.type) {
    case "text":
      if (typeof block.text !== "string") throw new TypeError("text blocks require text: string");
      break;
    case "json":
      if (!("value" in block)) throw new TypeError("json blocks require value");
      break;
    case "artifact": {
      for (const key of ["artifactId", "filename", "mimeType"]) {
        if (typeof block[key] !== "string" || block[key].length === 0) {
          throw new TypeError(`artifact blocks require ${key}: string`);
        }
      }
      if (!block.transfer || !["inline", "chunked"].includes(block.transfer.mode)) {
        throw new TypeError("artifact blocks require transfer.mode inline|chunked");
      }
      if (block.transfer.mode === "inline") {
        if (typeof block.content !== "string") throw new TypeError("inline artifacts require content");
        if (!block.transfer.checksum?.value) throw new TypeError("inline artifacts require a checksum");
      }
      break;
    }
    case "question":
      if (typeof block.questionId !== "string" || typeof block.text !== "string") {
        throw new TypeError("question blocks require questionId and text");
      }
      // Issue #31: formulario v2. `fields` y `formVersion` son atómicos:
      // fields presente ⇔ formVersion === 2 (y la forma se valida entera).
      if (block.fields !== undefined || block.formVersion !== undefined) {
        if (block.formVersion !== 2) {
          throw new TypeError("question blocks with fields require formVersion: 2");
        }
        validateFormFieldsShape(block.fields);
      }
      break;
    default:
      throw new TypeError(`unknown content block type: ${block.type}`);
  }
}
