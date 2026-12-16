import test from "node:test";
import assert from "node:assert/strict";

import { createAgent } from "../src/core/session.js";
import { createFakeProvider } from "./helpers.js";

const SAMPLE_LATIN_GIBBERISH = `thegal, but through the most likely one of the highest points in the the, no, or
"what's the best in transit from the same TURN (with context:: [multiple ones get
cancelled, the same one, what I‑leer is not the same test-nails, and I can should be
be as much for a different one one m/s, and and the culo field, because each other's
interference—this value is in, that in- use of the 1:0T (in a series of 50% of of the
future — in the the first part of of the year (one continuous session) and no. 1,
but‑and-octaves-per-the-determined-in in-calligat 2. 0-1, a a factor, with the option
to choose for canute, a high score score, and the system to maintain, say, 10060 in
BLEMSHE (to) one.`;

const SAMPLE_MIXED_CJK = `It makes becomes like this: you need to toast,, youlee, was I did so, that's's the
first thing—need to be broken by the service of the laws of the modulus, and, to be
precise,, and find out when I'm looking saying "can't" (no such thing in this
sentence [the) 来得很难, 1,,1/4)`;

test("issue9: garbledText detecta galimatías latina con repeticiones anormales", async () => {
  const provider = createFakeProvider({ script: [{ text: SAMPLE_LATIN_GIBBERISH, toolCalls: [] }] });
  const agent = createAgent({ provider, tools: [], limits: { garbledText: "warn" } });
  const r = await agent.createSession({ id: "s" }).send({ messageId: "u1", text: "foto placa" });
  assert.ok(r.warnings.some((w) => w.code === "RESPONSE_GARBLED"), "debe avisar galimatías");
});

test("issue9: garbledText detecta mezcla CJK salpicada en texto latino", async () => {
  const provider = createFakeProvider({ script: [{ text: SAMPLE_MIXED_CJK, toolCalls: [] }] });
  const agent = createAgent({ provider, tools: [], limits: { garbledText: "warn" } });
  const r = await agent.createSession({ id: "s" }).send({ messageId: "u1", text: "foto placa" });
  assert.ok(r.warnings.some((w) => w.code === "RESPONSE_GARBLED"), "debe avisar mezcla CJK");
});

test("issue9: texto normal no dispara RESPONSE_GARBLED", async () => {
  const normal = "La capital de Ecuador es Quito. Fue fundada en 1534 y es conocida por su centro histórico bien conservado.";
  const provider = createFakeProvider({ script: [{ text: normal, toolCalls: [] }] });
  const agent = createAgent({ provider, tools: [], limits: { garbledText: "warn" } });
  const r = await agent.createSession({ id: "s" }).send({ messageId: "u1", text: "hola" });
  assert.equal(r.warnings.some((w) => w.code === "RESPONSE_GARBLED"), false);
});
