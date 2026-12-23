/**
 * Issue #32: política de comportamiento recomendada por tamaño de modelo
 * (suggestBehaviorPolicy). Solo recomendación (default = histórico); el host la
 * aplica. Regressiona la política tiny medida, el small/unknown/large sin
 * política inventada, los overrides y que lo recomendado valide en resolveLimits.
 */
import test from "node:test";
import assert from "node:assert/strict";

import { suggestBehaviorPolicy } from "../src/providers/model-profile.js";
import { resolveLimits } from "../src/core/limits.js";
import { kitCapabilities } from "../src/core/capabilities.js";

test("#32: tiny (≤1.5B) → política defensiva medida (retries 0, repeatInAnswer reject, aislamiento strict)", () => {
  const policy = suggestBehaviorPolicy({ parameterSizeB: 0.8 });
  assert.equal(policy.name, "tiny");
  assert.deepEqual(policy.limits, { emptyRetries: 0, claimRetries: 0, stuckRetries: 0, repeatInAnswer: "reject" });
  assert.deepEqual(policy.sendOptions, { attachmentIsolation: "strict" });
  // Procedencia medida en las notas.
  assert.ok(policy.notes.some((n) => /queman el budget|burn/i.test(n)));
  assert.ok(policy.notes.some((n) => /repeatInAnswer/.test(n)));
  assert.ok(policy.notes.some((n) => /attachmentIsolation/.test(n)));
});

test("#32: tiny en el borde (1.5B) sigue siendo tiny; 1.6B pasa a small", () => {
  assert.equal(suggestBehaviorPolicy({ parameterSizeB: 1.5 }).name, "tiny");
  assert.equal(suggestBehaviorPolicy({ parameterSizeB: 1.6 }).name, "small");
});

test("#32: small (≤3B) → sin política inventada (los reintentos ayudan a este tamaño, #15)", () => {
  const policy = suggestBehaviorPolicy({ parameterSizeB: 2 });
  assert.equal(policy.name, "small");
  assert.deepEqual(policy.limits, {}, "small no pone retries a 0 (medición #15: ayudan)");
  assert.deepEqual(policy.sendOptions, {});
  assert.ok(policy.notes.some((n) => /lfm3-omni:2b|#15/.test(n)), "nota con la procedencia");
});

test("#32: large (>3B) y unknown → sin política (comportamiento histórico)", () => {
  const large = suggestBehaviorPolicy({ parameterSizeB: 8 });
  assert.equal(large.name, "large");
  assert.deepEqual(large.limits, {});
  assert.deepEqual(large.sendOptions, {});

  const unknown = suggestBehaviorPolicy({});
  assert.equal(unknown.name, "unknown");
  assert.deepEqual(unknown.limits, {});
  assert.deepEqual(unknown.sendOptions, {});
  assert.ok(unknown.notes.some((n) => /desconocido/i.test(n)));
});

test("#32: overrides explícitos del host ganan, por bucket", () => {
  const policy = suggestBehaviorPolicy({
    parameterSizeB: 0.8,
    overrides: {
      limits: { emptyRetries: 2, repeatInAnswer: "warn" },
      sendOptions: { attachmentIsolation: "note" },
    },
  });
  assert.equal(policy.limits.emptyRetries, 2, "override del host gana");
  assert.equal(policy.limits.repeatInAnswer, "warn");
  assert.equal(policy.limits.claimRetries, 0, "el resto de la política tiny se conserva");
  assert.equal(policy.sendOptions.attachmentIsolation, "note");
  assert.ok(policy.notes.some((n) => /overrides explícitos/i.test(n)));
});

test("#32: lo recomendado por tiny valida en resolveLimits (no es config fantasma)", () => {
  const policy = suggestBehaviorPolicy({ parameterSizeB: 0.8 });
  const resolved = resolveLimits(policy.limits); // no debe lanzar
  assert.equal(resolved.emptyRetries, 0);
  assert.equal(resolved.repeatInAnswer, "reject");
});

test("#32: la capacidad behaviorPolicy se declara en KIT_CAPABILITIES", () => {
  assert.equal(kitCapabilities().behaviorPolicy, true);
});
