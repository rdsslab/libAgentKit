import test from "node:test";
import assert from "node:assert/strict";
import fsSync from "node:fs";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { createFileStore } from "../src/runtime/store-file.js";
import { createRuntime } from "../src/runtime/runtime.js";
import { AgentKitError } from "../src/contracts/errors.js";
import { createFakeProvider } from "./helpers.js";

/**
 * `createFileStore` asumía UN escritor por scope y no lo comprobaba: dos
 * procesos sobre el mismo directorio se pisaban con `last-write-wins` y el turno
 * del otro desaparecía sin un solo aviso (reproducido: A guarda, B guarda, A
 * vuelve a guardar → el turno de B ya no está en disco). Ahora `save()` compara
 * con la versión que el store leyó y lanza STATE_CONFLICT; el runtime lo
 * convierte en warning del envelope (el turno es válido, no se persiste encima).
 */

const tmp = () => fsSync.mkdtempSync(path.join(os.tmpdir(), "store-conflict-"));
const state = (history) => ({ exportedAt: new Date().toISOString(), session: { id: "s", scopeId: "sc", history } });

test("store-file: un segundo escritor sobre el mismo scope da STATE_CONFLICT", async () => {
  const dir = tmp();
  const a = createFileStore({ dir });
  const b = createFileStore({ dir });

  assert.equal(await a.load("sc"), null);
  assert.equal(await b.load("sc"), null);
  await a.save("sc", state([{ role: "user", text: "de A" }]));

  // B leyó antes de que A escribiera: su guardado pisaría el de A.
  await assert.rejects(
    () => b.save("sc", state([{ role: "user", text: "de B" }])),
    (error) => {
      assert.ok(error instanceof AgentKitError);
      assert.equal(error.code, "STATE_CONFLICT");
      return true;
    },
  );
  const onDisk = await a.load("sc");
  assert.match(JSON.stringify(onDisk), /de A/, "el estado de A sigue intacto");
});

test("store-file: guardar dos veces seguidas con el mismo store no es conflicto", async () => {
  const dir = tmp();
  const store = createFileStore({ dir });
  await store.save("sc", state([{ role: "user", text: "uno" }]));
  await store.save("sc", state([{ role: "user", text: "uno" }, { role: "assistant", text: "dos" }]));
  const loaded = await store.load("sc");
  assert.equal(loaded.session.history.length, 2);
});

test("store-file: tras recargar, el store adopta la versión nueva sin conflicto", async () => {
  const dir = tmp();
  const a = createFileStore({ dir });
  await a.save("sc", state([{ role: "user", text: "uno" }]));
  const b = createFileStore({ dir });
  await b.load("sc"); // B ve la versión de A
  await b.save("sc", state([{ role: "user", text: "uno" }, { role: "assistant", text: "dos" }]));
  await a.load("sc"); // A se pone al día
  await a.save("sc", state([{ role: "user", text: "uno" }, { role: "assistant", text: "dos" }, { role: "user", text: "tres" }]));
  assert.equal((await a.load("sc")).session.history.length, 3);
});

test("runtime: un escritor concurrente no silencia el turno, lo marca", async () => {
  const dir = tmp();
  const mk = () => createRuntime({
    provider: createFakeProvider({ script: Array.from({ length: 6 }, (_, i) => ({ text: `r${i}` })) }),
    tools: [],
    store: createFileStore({ dir }),
  });
  const a = mk();
  const b = mk();
  const first = await a.send({ scopeId: "S", messageId: "a1", text: "hola desde A" });
  assert.equal(first.envelope.status, "completed");
  const codes = (envelope) => envelope.warnings.map((warning) => warning.code).filter((code) => code !== "CONTEXT_UNKNOWN");
  assert.deepEqual(codes(first.envelope), [], "el primer turno no debe marcar conflicto");

  const second = await b.send({ scopeId: "S", messageId: "b1", text: "hola desde B" });
  assert.equal(second.envelope.status, "completed");

  // A sigue con su copia en memoria: su turno se completa, pero no se persiste.
  const third = await a.send({ scopeId: "S", messageId: "a2", text: "A otra vez" });
  assert.equal(third.envelope.status, "completed", "el turno no falla por un conflicto de persistencia");
  assert.ok(
    codes(third.envelope).includes("STATE_CONFLICT"),
    `warnings: ${JSON.stringify(third.envelope.warnings)}`,
  );
  // El warning del ENVELOPE lleva el scopeId en details: el host multi-chat
  // necesita saber a qué conversación afecta sin mapas paralelos.
  const conflict = third.envelope.warnings.find((warning) => warning.code === "STATE_CONFLICT");
  assert.equal(conflict?.details?.scopeId, "S");
  const files = (await fs.readdir(dir)).filter((name) => name !== "_index.json" && name.endsWith(".json"));
  const onDisk = JSON.parse(await fs.readFile(path.join(dir, files[0]), "utf8"));
  assert.match(JSON.stringify(onDisk), /hola desde B/, "no se pisó el estado del otro escritor");
});

test("store-file: dos procesos guardando a la vez no pierden entradas del índice", async () => {
  const dir = tmp();
  const a = createFileStore({ dir });
  const b = createFileStore({ dir });
  // Carrera real: cada uno actualiza el sidecar con read-modify-write.
  await Promise.all([
    a.save("X", state([{ role: "user", text: "x" }])),
    b.save("Y", state([{ role: "user", text: "y" }])),
  ]);
  const listed = await createFileStore({ dir }).list();
  assert.deepEqual(listed.map((entry) => entry.scopeId).sort(), ["X", "Y"]);
  const leftovers = (await fs.readdir(dir)).filter((name) => name.endsWith(".lock"));
  assert.deepEqual(leftovers, [], "el lock no debe quedarse colgado");
});

test("store-file: un estado corrupto se puede volver a guardar (no es conflicto)", async () => {
  const dir = tmp();
  const store = createFileStore({ dir });
  await store.save("sc", state([{ role: "user", text: "uno" }]));
  const files = (await fs.readdir(dir)).filter((name) => name !== "_index.json" && name.endsWith(".json"));
  await fs.writeFile(path.join(dir, files[0]), "{corrupto", "utf8");
  assert.equal(await store.load("sc"), null);
  await store.save("sc", state([{ role: "user", text: "dos" }]));
  assert.match(JSON.stringify(await store.load("sc")), /dos/);
});
