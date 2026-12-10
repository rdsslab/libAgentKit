/**
 * Registro de códigos: `ERROR_CODES` y `WARNING_CODES` son parte del contrato
 * (el adaptador decide con ellos qué decirle al usuario). Un código emitido que
 * no está en el registro es un contrato invisible: nadie lo documenta, nadie lo
 * traduce y `isKnownCode()` lo rechazaría.
 *
 * Pasó con CONTEXT_UNKNOWN en 1.0.6: se emitió el warning y no se registró.
 * Este test cierra la clase entera, igual que el de opciones muertas.
 */

import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { ERROR_CODES, WARNING_CODES, isKnownCode } from "../src/contracts/errors.js";

const SRC = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "src");

function readSources(dir = SRC, acc = []) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) readSources(full, acc);
    else if (entry.name.endsWith(".js")) {
      acc.push({ file: path.relative(SRC, full).replaceAll(path.sep, "/"), text: fs.readFileSync(full, "utf8") });
    }
  }
  return acc;
}

const sources = readSources();

test("códigos: todo warning emitido está en WARNING_CODES", () => {
  const emitted = new Map();
  for (const { file, text } of sources) {
    for (const match of text.matchAll(/addWarning\(\s*envelope\s*,\s*"([A-Z_]+)"/g)) emitted.set(match[1], file);
    for (const match of text.matchAll(/(?:earlyWarnings|warnings)\.push\(\{\s*code:\s*"([A-Z_]+)"/g)) emitted.set(match[1], file);
  }
  const unregistered = [...emitted].filter(([code]) => !WARNING_CODES.includes(code));
  assert.deepEqual(
    unregistered.map(([code, file]) => `${code} (${file})`),
    [],
    "warnings emitidos que no están en WARNING_CODES",
  );
  assert.ok(emitted.size >= 10, `el barrido debe encontrar los warnings reales (encontró ${emitted.size})`);
});

test("códigos: todo AgentKitError lanzado está en ERROR_CODES", () => {
  const emitted = new Map();
  for (const { file, text } of sources) {
    for (const match of text.matchAll(/new AgentKitError\(\s*"([A-Z_]+)"/g)) emitted.set(match[1], file);
  }
  const unregistered = [...emitted].filter(([code]) => !Object.hasOwn(ERROR_CODES, code));
  assert.deepEqual(
    unregistered.map(([code, file]) => `${code} (${file})`),
    [],
    "errores lanzados que no están en ERROR_CODES",
  );
  assert.ok(emitted.size >= 15, `el barrido debe encontrar los errores reales (encontró ${emitted.size})`);
});

test("códigos: el registro se hace cumplir y isKnownCode() no vuelve a quedar muerto", () => {
  // `isKnownCode()` se exportó en 1.0 y no se usó en ninguna parte: la lista de
  // códigos solo acertaba por disciplina. Ahora validateEnvelope lo aplica.
  assert.equal(isKnownCode("CONTEXT_UNKNOWN"), true);
  assert.equal(isKnownCode("NO_EXISTE_ESTE_CODIGO"), false);
  const envelopeSource = fs.readFileSync(path.join(SRC, "contracts", "envelope.js"), "utf8");
  assert.match(envelopeSource, /isKnownCode\(/, "validateEnvelope debe usar isKnownCode()");
});
