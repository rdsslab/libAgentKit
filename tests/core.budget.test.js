import test from "node:test";
import assert from "node:assert/strict";

import { resolveInputBudget, resolveEffectiveContext, capTail, capHeadTail } from "../src/core/budget.js";

test("budget: derives usable budget from context window", () => {
  const b = resolveInputBudget({ numCtx: 4096, numPredict: 2048, systemChars: 566, toolSchemaBytes: 3638, safetyRatio: 0.15 });
  assert.ok(b);
  assert.equal(b.numCtx, 4096);
  assert.equal(b.reserveOut, 2048);
  assert.equal(b.safety, 615);
  assert.equal(b.fixed, 1051);
  assert.equal(b.usable, 382);
  assert.equal(b.compactAtTokens, 229);
  assert.equal(b.summaryMaxChars, 456); // floor(382*0.3)*4 = 114*4
});

test("budget: larger window scales up", () => {
  const b = resolveInputBudget({ numCtx: 8192, numPredict: 2048, systemChars: 566, toolSchemaBytes: 2344, safetyRatio: 0.15 });
  assert.ok(b);
  assert.equal(b.reserveOut, 2048);
  assert.equal(b.safety, 1229);
  assert.equal(b.fixed, 728);
  assert.equal(b.usable, 4187);
  assert.equal(b.compactAtTokens, 2512);
  assert.ok(b.summaryMaxChars > 1000);
});

test("budget: unknown/invalid numCtx returns null", () => {
  assert.equal(resolveInputBudget({}), null);
  assert.equal(resolveInputBudget({ numCtx: null }), null);
  assert.equal(resolveInputBudget({ numCtx: 0 }), null);
});

test("capTail: keeps the tail and marks truncation", () => {
  const r = capTail("abcdefghijklmnopqrstuvwxyz", 15, "…\n");
  assert.equal(r.truncated, true);
  assert.ok(r.text.startsWith("…\n"));
  assert.ok(r.text.endsWith("z"));
  assert.equal(r.text.length, 15);
});

test("capHeadTail: keeps head and tail", () => {
  const r = capHeadTail("0123456789abcdefghij", 12, "..");
  assert.equal(r.truncated, true);
  assert.ok(r.text.includes(".."));
  assert.ok(r.text.startsWith("012345"));
  assert.ok(r.text.endsWith("ij"));
  assert.equal(r.text.length, 12);
});

test("budget: la ventana efectiva prefiere context.numCtx, después el num_ctx del provider y al final el detectado", () => {
  // El máximo del modelo (context_length de /api/show) NO es lo que el servidor
  // usa: Ollama sirve con el num_ctx del request. Si se usa el máximo, se mandan
  // prompts de 12 000 tokens a un servidor que corta en 4096.
  const conContexto = resolveEffectiveContext({ contextNumCtx: 8192, providerOptions: { num_ctx: 4096 }, detectedContextWindow: 32768 });
  assert.equal(conContexto.numCtx, 8192);
  assert.equal(conContexto.source, "context");

  const soloProvider = resolveEffectiveContext({ providerOptions: { num_ctx: 4096 }, detectedContextWindow: 32768 });
  assert.equal(soloProvider.numCtx, 4096);
  assert.equal(soloProvider.source, "provider");

  const soloDetectado = resolveEffectiveContext({ detectedContextWindow: 32768 });
  assert.equal(soloDetectado.numCtx, 32768);
  assert.equal(soloDetectado.source, "detected");

  const nada = resolveEffectiveContext({});
  assert.equal(nada.numCtx, null);
  assert.equal(nada.source, null);

  // Los valores no positivos no cuentan como fuente.
  assert.equal(resolveEffectiveContext({ contextNumCtx: 0, providerOptions: { num_ctx: -1 }, detectedContextWindow: 4096 }).source, "detected");
  // num_predict también sale del provider cuando el host no lo fija.
  assert.equal(resolveEffectiveContext({ providerOptions: { num_ctx: 4096, num_predict: 1024 } }).numPredict, 1024);
});
