/**
 * Smoke test del ejemplo de formularios v2: el demo debe seguir corriendo sin
 * Ollama (guion propio) y debe mostrar el ciclo completo del contrato.
 */
import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { dirname, resolve } from "node:path";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");

test("demo-12-formularios: corre sin dependencias y muestra el flujo v2", () => {
  const env = { ...process.env };
  delete env.OLLAMA_URL; // fuerzas el proveedor de guion, aunque el host tenga Ollama
  const result = spawnSync(process.execPath, ["demo/demo-12-formularios.mjs"], {
    cwd: root,
    env,
    encoding: "utf8",
    timeout: 10_000,
  });
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /1\) Estado: needs_input/);
  assert.match(result.stdout, /formVersion: 2/);
  assert.match(result.stdout, /2\) Reanudado: completed \| warnings: ninguno/);
  assert.match(result.stdout, /Lo que ve el modelo: \[Form answers\]/);
  assert.match(result.stdout, /3\) Inválida: needs_input \| warnings: FORM_FIELD_INVALID/);
  assert.match(result.stdout, /questionId nuevo: true \| historial sin cambios: true/);
  assert.match(result.stdout, /4\) Corregida: completed/);
});
