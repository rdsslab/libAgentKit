/**
 * El paquete que se publica tiene que coincidir con lo que la documentación
 * promete. El README es la puerta de entrada: si su primer ejemplo importa un
 * símbolo que no existe (o una ruta que no viaja en el paquete), cualquiera que
 * lo copie se choca de frente.
 *
 * Tres comprobaciones estáticas, sin red ni npm:
 *   1. cada ruta de `files` existe;
 *   2. cada símbolo importado en el README desde "@rdsslab/agentkit" está en el API público;
 *   3. cada import por subruta y cada ruta del repo citada en el README existe y se publica.
 */

import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import * as PUBLIC_API from "../src/index.js";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const PKG = JSON.parse(fs.readFileSync(path.join(ROOT, "package.json"), "utf8"));
const README = fs.readFileSync(path.join(ROOT, "README.md"), "utf8");

const IMPORT_RE = /import\s+\{([^}]+)\}\s+from\s+"@rdsslab\/agentkit([^"]*)"/g;

function readmeImports() {
  const out = [];
  for (const match of README.matchAll(IMPORT_RE)) {
    const symbols = match[1].split(",").map((s) => s.trim()).filter(Boolean);
    out.push({ symbols, subpath: match[2] });
  }
  return out;
}

test("empaquetado: toda ruta de package.json#files existe", () => {
  const missing = PKG.files.filter((entry) => !fs.existsSync(path.join(ROOT, entry)));
  assert.deepEqual(missing, [], `rutas declaradas en files/ que no existen: ${missing.join(", ")}`);
});

test("empaquetado: files/ solo declara rutas, no patrones", () => {
  // `files` admitía negaciones (`!docs/paquete-*/`) para dejar fuera los paquetes
  // de entrega, pero eso rompe la invariante de arriba (una negación no es una
  // ruta) y su semántica depende de la versión de npm. La regla del proyecto es
  // más simple: en `files` solo van rutas que existen, y lo que no debe viajar
  // (paquetes de entrega, notas de trabajo) no vive bajo una ruta publicada.
  const patterns = PKG.files.filter((entry) => /[*!?]/.test(entry));
  assert.deepEqual(patterns, [], `files/ no admite patrones ni negaciones: ${patterns.join(", ")}`);
});

test("empaquetado: los paquetes de entrega no viven bajo docs/", () => {
  // B1 (1.0.9) fue publicar docs/pendientes-*; volvió a pasar con docs/paquete-*.
  // Esta comprobación cubre la CLASE de artefacto, no dos rutas concretas.
  const internal = /^(pendientes|paquete)[-_]/i;
  const offenders = fs.readdirSync(path.join(ROOT, "docs")).filter((name) => internal.test(name));
  assert.deepEqual(offenders, [], `artefactos de entrega dentro de docs/ (se publicarían en el tarball): ${offenders.join(", ")}`);
});

test("empaquetado: los símbolos que importa el README existen donde dice", () => {
  const problems = [];
  for (const { symbols, subpath } of readmeImports()) {
    if (subpath === "") {
      for (const symbol of symbols) {
        if (!(symbol in PUBLIC_API)) problems.push(`${symbol} no está en el API público (@rdsslab/agentkit)`);
      }
      continue;
    }
    // Subruta publicada: "@rdsslab/agentkit/tools/calculator/index.js" → tools/calculator/index.js
    const relative = subpath.replace(/^\//, "");
    const file = path.join(ROOT, relative);
    if (!fs.existsSync(file)) {
      problems.push(`la ruta "${relative}" no existe en el paquete`);
      continue;
    }
    // Comprobación estática a propósito: ejecutar una tool opcional puede requerir
    // binarios o servicios externos, y el test no debe depender de eso.
    const source = fs.readFileSync(file, "utf8");
    for (const symbol of symbols) {
      const exported = new RegExp(`export\\s+(?:async\\s+)?(?:function|const|class|let|var)\\s+${symbol}\\b|export\\s*\\{[^}]*\\b${symbol}\\b`).test(source);
      if (!exported) problems.push(`${symbol} no se exporta desde ${relative}`);
    }
  }
  assert.deepEqual(problems, [], problems.join(" · "));
});

test("empaquetado: las rutas del repo que cita el README se publican", () => {
  const covered = (relative) => PKG.files.some((entry) => relative === entry || relative.startsWith(entry));
  const referenced = [...README.matchAll(/`((?:docs|guide|tools|eval|scripts)\/[^`\s]+)`/g)].map((m) => m[1]);
  const problems = [];
  for (const relative of new Set(referenced)) {
    if (!fs.existsSync(path.join(ROOT, relative))) problems.push(`${relative} no existe`);
    else if (!covered(relative)) problems.push(`${relative} existe pero no se publica (falta en files/)`);
  }
  assert.deepEqual(problems, [], problems.join(" · "));
});
