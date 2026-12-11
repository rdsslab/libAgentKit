import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, "package.json"), "utf8"));
const changelog = fs.readFileSync(path.join(ROOT, "CHANGELOG.md"), "utf8");

/**
 * El paquete publicado.
 *
 * `files` es una lista blanca: lo que no está ahí no viaja en el tarball, y npm
 * NO añade el CHANGELOG por su cuenta (solo README, LICENSE y package.json).
 * Resultado real: el CI tenía el trabajo `package` en rojo porque el tarball
 * publicaba el README pero no el CHANGELOG, así que quien instalaba la librería
 * no podía leer qué cambió — justo lo que el propio CI exigía.
 *
 * Estas comprobaciones no lanzan `npm pack` (lento y con red): verifican la
 * lista blanca y los ficheros, que es donde estaba el fallo.
 */

test("paquete: el CHANGELOG viaja en el tarball (npm no lo añade solo)", () => {
  assert.ok(Array.isArray(pkg.files), "package.json necesita files[]");
  assert.ok(pkg.files.includes("CHANGELOG.md"), `files[] debe incluir CHANGELOG.md; tiene ${JSON.stringify(pkg.files)}`);
});

test("paquete: todo lo declarado en files[] existe en el repo", () => {
  const missing = pkg.files.filter((entry) => !fs.existsSync(path.join(ROOT, entry)));
  assert.deepEqual(missing, [], `rutas de files[] que no existen: ${missing.join(", ")}`);
});

test("paquete: el código y las tools publicadas siguen declarados", () => {
  for (const entry of ["src/", "tools/", "eval/", "scripts/"]) {
    assert.ok(pkg.files.includes(entry), `files[] debe conservar ${entry}`);
  }
  assert.equal(pkg.type, "module");
  assert.ok(fs.existsSync(path.join(ROOT, "src", "index.js")), "falta el entrypoint src/index.js");
});

test("paquete: la versión coincide con la primera sección del CHANGELOG", () => {
  const first = changelog.match(/^## \[(\d+\.\d+\.\d+)\]/m)?.[1];
  assert.ok(first, "el CHANGELOG no tiene una sección '## [x.y.z]'");
  assert.equal(pkg.version, first, `package.json=${pkg.version} changelog=${first} (lo comprueba el CI)`);
});

test("cli: --version y --help responden con 0 y sin traza", () => {
  const cli = path.join(ROOT, "scripts", "cli.mjs");
  const version = execFileSync(process.execPath, [cli, "--version"], { encoding: "utf8" });
  assert.match(version, new RegExp(pkg.version.replace(/\./g, "\\.")));
  const help = execFileSync(process.execPath, [cli, "--help"], { encoding: "utf8" });
  assert.match(help, /Uso:/);
  assert.ok(!/at file:|at Module\./.test(help), "el --help no debe imprimir una traza");
});

test("cli: una opción desconocida no imprime una traza y sale con 1", () => {
  const cli = path.join(ROOT, "scripts", "cli.mjs");
  let code = 0;
  let stderr = "";
  try {
    execFileSync(process.execPath, [cli, "--no-existe"], { encoding: "utf8", stdio: "pipe" });
  } catch (error) {
    code = error.status;
    stderr = String(error.stderr ?? "");
  }
  assert.equal(code, 1);
  assert.match(stderr, /Unknown option/);
  assert.ok(!/at file:|at Module\./.test(stderr), "un error de uso no debe volcar la traza");
  assert.match(stderr, /--help/);
});
