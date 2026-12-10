import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { DEFAULT_LIMITS } from "../src/core/limits.js";
import { DEFAULT_QUEUE } from "../src/runtime/runtime.js";

/**
 * Opciones muertas: claves que el código declara, valida y nunca lee.
 *
 * El proyecto acumuló cuatro casos (`life.persistence`, `durableWrites` dentro de
 * `lifecycle`, `life` como nombre público y `queue.onBusy` + `recentMessageIdsMax`).
 * Una opción declarada y no leída es peor que no tenerla: se documenta, se pasa y no
 * hace nada, sin error ni warning. Este test cierra la clase entera.
 */

const SRC = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "src");

async function readSources(dir = SRC, acc = []) {
  for (const entry of await fs.readdir(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) await readSources(full, acc);
    else if (entry.name.endsWith(".js")) {
      acc.push({ file: path.relative(SRC, full).replaceAll(path.sep, "/"), text: await fs.readFile(full, "utf8") });
    }
  }
  return acc;
}

/**
 * Quita las líneas que son comentario: una mención en prosa no es un uso. Se hace
 * línea a línea a propósito — un stripper de `/* … *\/` se traga el código que sigue
 * a un `image/*` dentro de una cadena (pasó con attachments.js).
 */
function stripCommentLines(text) {
  return text
    .split("\n")
    .filter((line) => {
      const trimmed = line.trim();
      return !(trimmed.startsWith("//") || trimmed.startsWith("*") || trimmed.startsWith("/*"));
    })
    .join("\n");
}

/** Claves de un objeto de defaults que no son objetos anidados (otra granularidad). */
function scalarKeys(defaults) {
  return Object.keys(defaults).filter((key) => {
    const value = defaults[key];
    return value === null || typeof value !== "object";
  });
}

test("toda opción de DEFAULT_LIMITS se lee fuera de limits.js", async () => {
  const sources = (await readSources())
    .filter((s) => s.file !== "core/limits.js")
    .map((s) => ({ ...s, text: stripCommentLines(s.text) }));
  const unused = scalarKeys(DEFAULT_LIMITS).filter((key) => {
    const re = new RegExp(`\\b${key}\\b`);
    return !sources.some((s) => re.test(s.text));
  });
  assert.deepEqual(unused, [], `opciones declaradas y nunca leídas: ${unused.join(", ")}`);
});

test("toda opción de DEFAULT_QUEUE se lee fuera de su declaración", async () => {
  // Las claves de la cola se leen en el mismo archivo que las declara, así que aquí
  // se descuenta solo el literal de la declaración (no el archivo entero).
  const sources = (await readSources()).map((s) => ({
    ...s,
    text: stripCommentLines(s.text).replace(/export const DEFAULT_QUEUE[\s\S]*?;/m, ""),
  }));
  const unused = scalarKeys(DEFAULT_QUEUE).filter((key) => {
    const re = new RegExp(`\\b${key}\\b`);
    return !sources.some((s) => re.test(s.text));
  });
  assert.deepEqual(unused, [], `opciones de cola declaradas y nunca leídas: ${unused.join(", ")}`);
});
