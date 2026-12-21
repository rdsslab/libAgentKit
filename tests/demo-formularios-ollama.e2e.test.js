/**
 * E2E opcional del demo de formularios contra Ollama REAL (no hay proveedor
 * de guion). Se activa solo con AGENTKIT_E2E_OLLAMA=1 porque necesita el
 * modelo instalado y CPU; por defecto `npm test` lo omite.
 *
 *   AGENTKIT_E2E_OLLAMA=1 npm test
 *   AGENTKIT_E2E_OLLAMA=1 AGENTKIT_MODEL=qwen2.5:3b-instruct node --test tests/demo-formularios-ollama.e2e.test.js
 */
import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { dirname, resolve } from "node:path";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");

test("demo-13: formulario v2 de extremo a extremo con Ollama", { skip: process.env.AGENTKIT_E2E_OLLAMA !== "1", timeout: 180_000 }, () => {
  const result = spawnSync(process.execPath, ["demo/demo-13-formularios-ollama.mjs"], {
    cwd: root,
    env: { ...process.env, DEMO_FORM_INVALID: "1" },
    encoding: "utf8",
    timeout: 170_000,
  });
  assert.equal(result.status, 0, result.stderr || result.stdout);
  assert.match(result.stdout, /Ollama OK en/);
  assert.match(result.stdout, /1\) .*Estado: needs_input/);
  assert.match(result.stdout, /formVersion: 2/);
  assert.match(result.stdout, /2\) answers:/);
  assert.match(result.stdout, /Estado: completed/);
  assert.match(result.stdout, /cotizar_envio_form:ok/);
  assert.match(result.stdout, /3\) Inválida: needs_input \| warning: FORM_FIELD_INVALID/);
  assert.match(result.stdout, /questionId nuevo: true \| historial sin cambios: true/);
  assert.match(result.stdout, /4\) Corregida: completed/);
});
