import test from "node:test";
import assert from "node:assert/strict";

import { createRuntime, DEFAULT_QUEUE } from "../src/runtime/runtime.js";
import { AgentKitError } from "../src/contracts/errors.js";
import { createFakeProvider } from "./helpers.js";

/**
 * `queue.maxConcurrent` era el único ajuste capaz de colgar el servicio sin dar
 * un error: con 0 (o negativo) `active < maxConcurrent` nunca se cumple, todo
 * `send()` espera un slot que nadie suelta y no hay timeout, log ni excepción.
 * Reproducido: el turno nunca resuelve. Ahora se rechaza al construir.
 */

const provider = () => createFakeProvider({ script: [{ text: "ok" }] });

test("runtime: maxConcurrent inválido se rechaza al construir, no cuelga", () => {
  for (const maxConcurrent of [0, -1, 2.5, Number.NaN, "1", null]) {
    assert.throws(
      () => createRuntime({ provider: provider(), queue: { maxConcurrent } }),
      (error) => {
        assert.ok(error instanceof AgentKitError, `entrada ${String(maxConcurrent)}`);
        assert.equal(error.code, "INPUT_INVALID");
        assert.match(error.message, /maxConcurrent/);
        return true;
      },
      `maxConcurrent=${String(maxConcurrent)} debe lanzar`,
    );
  }
});

test("runtime: maxDepthPerScope inválido se rechaza al construir", () => {
  for (const maxDepthPerScope of [0, -2, 1.5, Number.NaN]) {
    assert.throws(
      () => createRuntime({ provider: provider(), queue: { maxDepthPerScope } }),
      (error) => error?.code === "INPUT_INVALID",
      `maxDepthPerScope=${String(maxDepthPerScope)} debe lanzar`,
    );
  }
});

test("runtime: los valores por defecto y los válidos siguen funcionando", async () => {
  for (const queue of [undefined, {}, { maxConcurrent: 1 }, { maxConcurrent: 4, maxDepthPerScope: 2 }]) {
    const runtime = createRuntime({ provider: provider(), queue });
    const out = await runtime.send({ scopeId: "s1", messageId: "m1", text: "hola" });
    assert.equal(out.envelope.status, "completed", JSON.stringify(queue));
    await runtime.close();
  }
  assert.deepEqual({ ...DEFAULT_QUEUE }, { maxConcurrent: 1, maxDepthPerScope: 8 });
});

test("runtime: un maxConcurrent alto no pierde turnos en cola", async () => {
  const runtime = createRuntime({ provider: provider(), queue: { maxConcurrent: 4, maxDepthPerScope: 8 } });
  const sends = Array.from({ length: 6 }, (_, index) => runtime.send({ scopeId: `s${index}`, messageId: "m1", text: "hola" }));
  const results = await Promise.all(sends);
  assert.equal(results.filter((result) => result.envelope.status === "completed").length, 6);
  await runtime.close();
});
