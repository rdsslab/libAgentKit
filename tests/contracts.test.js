import test from "node:test";
import assert from "node:assert/strict";

import { AgentKitError, ERROR_CODES, boundText } from "../src/contracts/errors.js";
import {
  ENVELOPE_VERSION,
  STATUS,
  createEnvelope,
  addWarning,
  addTextBlock,
  addQuestionBlock,
  validateEnvelope,
} from "../src/contracts/envelope.js";

test("envelope: needs_input requires exactly one question block", () => {
  const envelope = createEnvelope({ status: STATUS.NEEDS_INPUT, scopeId: "c", messageId: "m" });
  assert.throws(() => validateEnvelope(envelope), /question/);
  addQuestionBlock(envelope, { questionId: "q-1", text: "¿Qué ciudad?" });
  assert.equal(validateEnvelope(envelope), true);
});

test("envelope: failed requires an error object", () => {
  const envelope = createEnvelope({ status: STATUS.FAILED, scopeId: "c", messageId: "m" });
  assert.throws(() => validateEnvelope(envelope), /error/);
  envelope.error = { code: "PROVIDER_UNAVAILABLE", message: "down", recoverable: true, source: "provider" };
  assert.equal(validateEnvelope(envelope), true);
});

test("envelope: content blocks are strictly shaped", () => {
  const envelope = createEnvelope({ status: STATUS.COMPLETED, scopeId: "c", messageId: "m" });
  addTextBlock(envelope, "hola");
  addWarning(envelope, "EMPTY_RESPONSE", "test");
  envelope.content.push({ type: "artifact", artifactId: "a", filename: "f.bin", mimeType: "application/octet-stream", sizeBytes: 2, transfer: { mode: "inline", encoding: "base64", checksum: { algorithm: "sha256", value: "x" } }, content: "aGk=" });
  assert.equal(validateEnvelope(envelope), true);
  envelope.content[1].transfer.mode = "teleport";
  assert.throws(() => validateEnvelope(envelope), /transfer\.mode/);
});

test("errors: stable codes carry recoverability and source", () => {
  const error = new AgentKitError("SESSION_CONCURRENT", "busy");
  assert.equal(error.code, "SESSION_CONCURRENT");
  assert.equal(error.recoverable, true);
  assert.equal(error.source, "session");
  assert.deepEqual(Object.keys(error.toJSON()), ["code", "message", "recoverable", "source"]);
  assert.ok(ERROR_CODES.PROVIDER_TIMEOUT.recoverable);
});

test("errors: boundText truncates with a visible marker", () => {
  const text = boundText("x".repeat(1000), 100);
  assert.equal(text.length, 100 + "…[truncated]".length);
  assert.ok(text.endsWith("[truncated]"));
});

test("envelope: version is exported and stable", () => {
  assert.equal(ENVELOPE_VERSION, 2);
});

test("envelope: addWarning deduplica por código y acumula count", () => {
  const envelope = createEnvelope({ status: STATUS.COMPLETED, scopeId: "s", messageId: "m" });
  addWarning(envelope, "CAPABILITY_UNSUPPORTED", "primero");
  addWarning(envelope, "CAPABILITY_UNSUPPORTED", "segundo");
  addWarning(envelope, "CAPABILITY_UNSUPPORTED", "tercero");
  addWarning(envelope, "EMPTY_RESPONSE", "otro código");
  assert.equal(envelope.warnings.length, 2, "un warning por código");
  assert.equal(envelope.warnings[0].count, 3);
  assert.equal(envelope.warnings[0].message, "primero", "se conserva el primer mensaje");
  assert.equal(validateEnvelope(envelope), true);
});

test("envelope: validateEnvelope rechaza un código de warning que no está en el registro", () => {
  const envelope = createEnvelope({ status: STATUS.COMPLETED, scopeId: "s", messageId: "m" });
  envelope.warnings.push({ code: "CODIGO_INVENTADO", message: "no existe" });
  assert.throws(() => validateEnvelope(envelope), /unknown warning code/);
});
