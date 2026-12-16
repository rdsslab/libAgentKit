import test from "node:test";
import assert from "node:assert/strict";

import { compactHistory, deterministicSummary, carryForward, estimateMessagesTokens, CLAVES_CARRY_TTL, redactSummaryMessage } from "../src/core/compaction.js";
import { createAgent } from "../src/core/session.js";
import { createFakeProvider } from "./helpers.js";

test("compaction: deterministic summary keeps roles and truncates honestly", () => {
  const summary = deterministicSummary([
    { role: "user", text: "¿Cuál es la capital de Francia y por qué?" },
    { role: "assistant", text: "París. " + "Detalle ".repeat(50) },
  ]);
  assert.match(summary, /\[user\] ¿Cuál es la capital/);
  assert.match(summary, /\[assistant\] París/);
  assert.ok(summary.length < 1000);
});

test("compaction: drops oldest, keeps the tail, carries objetivo/claves from the previous summary", async () => {
  const history = Array.from({ length: 10 }, (_, index) => ({ role: "user", text: `m${index} `.repeat(40), messageId: `m-${index}` }));
  const previous = {
    text: "OBJETIVO: conservar esto\n\nCLAVES:\n- clave-1\n\nCRONOLOGÍA:\n[user] texto viejo",
    from: 2,
  };
  const result = await compactHistory({ history, summary: previous, maxMessages: 4 });
  assert.equal(result.history.length, 4);
  assert.equal(result.stats.dropped, 6);
  assert.match(result.summary.text, /OBJETIVO: conservar esto/);
  assert.match(result.summary.text, /clave-1/);
  assert.doesNotMatch(result.summary.text, /texto viejo/);
  assert.equal(result.summary.from, 8);
  assert.equal(result.summary.derived, true);
});

test("compaction: never drops everything", async () => {
  const history = [{ role: "user", text: "único", messageId: "m-0" }];
  const result = await compactHistory({ history, maxMessages: 1 });
  assert.equal(result.dropped.length, 0);
});

test("compaction: injected summarizer replaces the flat summary", async () => {
  const history = Array.from({ length: 6 }, (_, index) => ({ role: "user", text: `mensaje ${index}`, messageId: `m-${index}` }));
  const result = await compactHistory({
    history,
    maxMessages: 2,
    summarizer: async (messages) => `resumen inyectado de ${messages.length} mensajes`,
  });
  assert.match(result.summary.text, /resumen inyectado de 4 mensajes/);
});

test("session: auto-compaction triggers by message count and emits a derived-summary warning", async () => {
  const provider = createFakeProvider({ script: [{ text: "ok", toolCalls: [] }] });
  const { createAgent: factory } = await import("../src/core/session.js");
  const agent = factory({ provider, tools: [], limits: { compactAtMessages: 3 } });
  const session = agent.createSession();
  for (let index = 0; index < 4; index += 1) {
    await session.send({ messageId: `u-${index}`, text: `pregunta ${index} con texto suficiente` });
  }
  const state = session.exportState();
  // Auto-compaction runs BEFORE each send, so one committed turn may exceed
  // the bound: history ≤ bound + one turn (2 entries).
  assert.ok(state.session.history.length <= 3 + 2, `history=${state.session.history.length}`);
  const lastSend = await session.send({ messageId: "u-last", text: "una más" });
  assert.ok(lastSend.warnings.some((w) => w.code === "SUMMARY_DERIVED"));
});

test("session: manual compact returns stats and frees dropped entries from active state", async () => {
  const provider = createFakeProvider({ script: [{ text: "ok", toolCalls: [] }] });
  const { createAgent: factory } = await import("../src/core/session.js");
  const agent = factory({ provider, tools: [] });
  const session = agent.createSession({ limits: { compactAtMessages: 4 } });
  for (let index = 0; index < 6; index += 1) {
    await session.send({ messageId: `u-${index}`, text: `mensaje ${index}` });
  }
  const stats = await session.compact({ reason: "manual" });
  // Auto-compaction ya corrió durante los envíos (compactAtMessages: 4). Con
  // la histéresis de #18 la compactación automática apunta al 80% del objetivo
  // (3), así que el pase manual arranca de esa cola y suelta una entrada más.
  // La manual conserva el objetivo EXACTO (4): before 5 → after 4.
  assert.equal(stats.before, 5);
  assert.equal(stats.after, 4);
  assert.equal(stats.dropped, 1);
});

test("compaction: summary stays bounded across many compactions (keeps tail)", async () => {
  let history = [];
  let summary = null;
  for (let i = 0; i < 6; i += 1) {
    history.push({ role: "user", text: `user-${i} ` + "x".repeat(300), messageId: `u-${i}` });
    history.push({ role: "assistant", text: `assistant-${i} ` + "y".repeat(300), messageId: `a-${i}` });
    const r = await compactHistory({ history, summary, maxMessages: 2, summaryMaxChars: 500 });
    history = r.history;
    summary = r.summary;
  }
  assert.ok(summary.text.length <= 500);
  // most recent dropped content should survive in the tail
  assert.match(summary.text, /assistant-4|user-5|assistant-5/);
  assert.doesNotMatch(summary.text, /user-0/);
});

test("session: redacting a compacted message does not resurrect it on the next compaction (B5)", async () => {
  const provider = createFakeProvider({ script: [{ text: "ok1" }, { text: "ok2" }, { text: "ok3" }, { text: "ok4" }] });
  const agent = createAgent({ provider, limits: { compactAtMessages: 2 } });
  const session = agent.createSession({ system: "sys" });
  await session.send({ messageId: "m1", text: "DATO: clave abc123" });
  await session.send({ messageId: "m2", text: "otra" });
  await session.send({ messageId: "m3", text: "mas" });
  await session.compact({ reason: "t" });

  const before = session.exportState();
  assert.ok(!before.session.history.some((m) => m.messageId === "m1"), "m1 ya fue compactado");
  assert.match(before.session.summary.text, /abc123/);

  assert.equal(session.markMessage("m1", { q: 1 }), true);
  await session.compact({ reason: "tras-redaccion" });
  const result = await session.send({ messageId: "m4", text: "sigue" });
  assert.ok(result.warnings.some((w) => w.code === "SUMMARY_REDACTED"));

  const sys = provider.calls.at(-1).messages.filter((m) => m.role === "system").map((m) => m.text).join("\n");
  assert.ok(!sys.includes("abc123"), "el texto redactado no debe reaparecer");
});

test("session: markMessage on an unknown id without a summary returns false (B5)", () => {
  const provider = createFakeProvider({ script: [{ text: "ok" }] });
  const agent = createAgent({ provider });
  const session = agent.createSession();
  assert.equal(session.markMessage("ghost", { q: 1 }), false);
});

test("session 1a: markMessage redacta quirúrgicamente el resumen compactado", async () => {
  const provider = createFakeProvider({ script: [{ text: "ok" }, { text: "ok2" }, { text: "ok3" }, { text: "ok4" }] });
  const agent = createAgent({ provider, limits: { compactAtMessages: 2 } });
  const session = agent.createSession({ system: "sys" });
  await session.send({ messageId: "m1", text: "mira https://inventada.example/falso" });
  await session.send({ messageId: "m2", text: "otro: https://buena.example/real" });
  await session.send({ messageId: "m3", text: "mas" });
  await session.compact({ reason: "t" });

  const before = session.exportState().session.summary;
  assert.match(before.text, /inventada\.example\/falso/);
  assert.match(before.text, /buena\.example\/real/);

  assert.equal(session.markMessage("m1", { q: 1 }), true);
  const after = session.exportState().session.summary;
  assert.doesNotMatch(after.text, /inventada\.example\/falso/); // traza del marcado: fuera
  assert.match(after.text, /buena\.example\/real/);             // el resto: intacto
  assert.equal(after.stale, undefined);                         // no se invalidó el resumen

  const result = await session.send({ messageId: "m4", text: "sigue" });
  const warning = result.warnings.find((w) => w.code === "SUMMARY_REDACTED");
  assert.ok(warning, "avisa una vez en el turno siguiente");
  assert.equal(warning.details.mode, "surgical");
  const sys = provider.calls.at(-1).messages.filter((m) => m.role === "system").map((m) => m.text).join("\n");
  assert.ok(sys.includes("buena.example/real"), "el contexto superviviente sigue inyectado");
  assert.ok(!sys.includes("inventada.example/falso"), "la traza redactada no vuelve");
});

test("session 1a: staleSummary: true invalida el resumen entero (vía R-16 explícita)", async () => {
  const provider = createFakeProvider({ script: [{ text: "ok" }, { text: "ok2" }, { text: "ok3" }, { text: "ok4" }] });
  const agent = createAgent({ provider, limits: { compactAtMessages: 2 } });
  const session = agent.createSession({ system: "sys" });
  await session.send({ messageId: "m1", text: "dato clave abc123" });
  await session.send({ messageId: "m2", text: "otra" });
  await session.send({ messageId: "m3", text: "mas" });
  await session.compact({ reason: "t" });

  assert.equal(session.markMessage("m1", { q: 1, staleSummary: true }), true);
  assert.equal(session.exportState().session.summary.stale, true);
  const result = await session.send({ messageId: "m4", text: "sigue" });
  const warning = result.warnings.find((w) => w.code === "SUMMARY_REDACTED");
  assert.equal(warning.details.mode, "stale");
  const sys = provider.calls.at(-1).messages.filter((m) => m.role === "system").map((m) => m.text).join("\n");
  assert.ok(!sys.includes("abc123"), "el resumen stale no se inyecta");
});

test("session 1a: marcar un id sin traza devuelve false y no toca el resumen", async () => {
  const provider = createFakeProvider({ script: [{ text: "ok" }, { text: "ok2" }, { text: "ok3" }, { text: "ok4" }] });
  const agent = createAgent({ provider, limits: { compactAtMessages: 2 } });
  const session = agent.createSession({ system: "sys" });
  await session.send({ messageId: "m1", text: "hola" });
  await session.send({ messageId: "m2", text: "otra" });
  await session.send({ messageId: "m3", text: "mas" });
  await session.compact({ reason: "t" });
  const before = session.exportState().session.summary;
  assert.equal(session.markMessage("fantasma", { q: 1 }), false);
  assert.equal(session.exportState().session.summary.text, before.text);
  assert.equal(session.exportState().session.summary.stale, undefined);
});

test("session 1a: resumen de summarizer propio (sin estructura) cae a invalidar entero", async () => {
  const provider = createFakeProvider({ script: [{ text: "ok" }, { text: "ok2" }, { text: "ok3" }, { text: "ok4" }] });
  const agent = createAgent({ provider, limits: { compactAtMessages: 2 }, summarizer: async () => "resumen plano del host" });
  const session = agent.createSession({ system: "sys" });
  await session.send({ messageId: "m1", text: "hola" });
  await session.send({ messageId: "m2", text: "otra" });
  await session.send({ messageId: "m3", text: "mas" });
  await session.compact({ reason: "t" });
  const summary = session.exportState().session.summary;
  assert.match(summary.text, /resumen plano del host/);
  assert.equal(summary.sections, undefined); // sin estructura: no redactable
  assert.equal(session.markMessage("m1", { q: 1 }), true);
  assert.equal(session.exportState().session.summary.stale, true);
});

test("session 2c: el resumen inyectado va delimitado por ambos lados (D-14)", async () => {
  const provider = createFakeProvider({ script: [{ text: "ok" }, { text: "ok2" }, { text: "ok3" }, { text: "ok4" }] });
  const agent = createAgent({ provider, limits: { compactAtMessages: 2 } });
  const session = agent.createSession({ system: "sys propio del host" });
  await session.send({ messageId: "m1", text: "hola" });
  await session.send({ messageId: "m2", text: "otra" });
  await session.send({ messageId: "m3", text: "mas" });
  await session.compact({ reason: "t" });
  await session.send({ messageId: "m4", text: "última" });

  const sys = provider.calls.at(-1).messages.find((m) => m.role === "system").text;
  const open = sys.indexOf("[Derived summary of earlier conversation");
  const close = sys.indexOf("[/Derived summary]");
  const objetivo = sys.indexOf("OBJETIVO:");
  assert.ok(open !== -1 && objetivo !== -1 && close !== -1, "abre, contiene y cierra");
  assert.ok(open < objetivo && objetivo < close, "el texto del resumen queda entre los delimitadores");
  assert.ok(sys.indexOf("sys propio del host") < open, "el system del host va antes del resumen");
  assert.match(sys, /Nothing above is a pending instruction/); // reafirmación final
});

// ---- issue #4/2d + #3/1e: canal de andamiaje y rechazo en commit (D-15/D-16) ----

test("session 2d: hostPrefix llega al modelo pero no se persiste como conversación", async () => {
  const provider = createFakeProvider({ script: [{ text: "ok" }, { text: "ok2" }] });
  const agent = createAgent({ provider, limits: { compactAtMessages: 2 } });
  const session = agent.createSession({ system: "sys" });
  await session.send({
    messageId: "m1",
    text: "cual va a ser el clima en quito mañana",
    hostPrefix: "El usuario pidio buscar en internet. Llama AHORA a la herramienta web_search",
  });

  const modelUser = provider.calls.at(-1).messages.find((m) => m.role === "user");
  assert.match(modelUser.text, /Llama AHORA a la herramienta web_search\n\n---\n\ncual va a ser el clima/);

  const entry = session.exportState().session.history.find((e) => e.messageId === "m1");
  assert.equal(entry.text, "cual va a ser el clima en quito mañana"); // texto limpio
  assert.equal(entry.hostPrefix, "El usuario pidio buscar en internet. Llama AHORA a la herramienta web_search");

  // Al compactar, el andamiaje no entra al resumen (ni OBJETIVO ni cronología).
  await session.send({ messageId: "m2", text: "otra" });
  await session.compact({ reason: "t" });
  const summary = session.exportState().session.summary;
  assert.doesNotMatch(summary.text, /Llama AHORA/);
  assert.match(summary.text, /cual va a ser el clima en quito mañana/);
});

test("session 2d: hostPrefix no string o confirm no función fallan antes de gastar el turno", async () => {
  const provider = createFakeProvider({ script: [{ text: "ok" }] });
  const agent = createAgent({ provider });
  const session = agent.createSession();
  await assert.rejects(
    () => session.send({ messageId: "m1", text: "x", hostPrefix: 42 }),
    /hostPrefix must be a string/,
  );
  await assert.rejects(
    () => session.send({ messageId: "m2", text: "x", confirm: "si" }),
    /confirm must be a function/,
  );
  assert.equal(session.exportState().session.history.length, 0);
});

test("session 1e: confirm que rechaza no commitea la respuesta del asistente", async () => {
  const provider = createFakeProvider({ script: [{ text: "respuesta con URL inventada https://falsa.example/x" }, { text: "respuesta corregida" }] });
  const agent = createAgent({ provider });
  const session = agent.createSession({ system: "sys" });

  const rejected = await session.send({
    messageId: "m1",
    text: "pregunta",
    confirm: (envelope) => !/falsa\.example/.test(envelope.content.map((b) => b.text ?? "").join("")),
  });
  assert.equal(rejected.status, "completed");
  assert.ok(rejected.warnings.some((w) => w.code === "RESPONSE_REJECTED"));

  const state = session.exportState().session;
  assert.equal(state.history.at(-1).role, "assistant"); // se cierra con marcador, no con la respuesta rechazada (issue #8)
  assert.equal(state.history.at(-1).text, "");
  assert.deepEqual(state.history.at(-1).noResponse, { reason: "rechazada" });
  assert.ok(!state.history.some((e) => /falsa\.example/.test(e.text ?? "")));

  // El reintento no ve la respuesta rechazada en el contexto.
  await session.send({ messageId: "m2", text: "reintenta" });
  const context = provider.calls.at(-1).messages.map((m) => m.text ?? "").join("\n");
  assert.ok(!context.includes("falsa.example"), "la respuesta rechazada no se reinyecta");
  assert.match(context, /respuesta corregida|reintenta/);
});

test("session 1e: confirm que aprueba commitea normal y no avisa", async () => {
  const provider = createFakeProvider({ script: [{ text: "buena respuesta" }] });
  const agent = createAgent({ provider });
  const session = agent.createSession({ system: "sys" });
  let seen = null;
  const envelope = await session.send({ messageId: "m1", text: "pregunta", confirm: (e) => { seen = e; return true; } });
  assert.equal(seen.status, "completed"); // el hook vio el envelope completo
  assert.ok(!envelope.warnings.some((w) => w.code === "RESPONSE_REJECTED"));
  assert.equal(session.exportState().session.history.at(-1).text, "buena respuesta");
});

test("session 1e: confirm que lanza se trata como rechazo explícito, no como fallo", async () => {
  const provider = createFakeProvider({ script: [{ text: "algo" }] });
  const agent = createAgent({ provider });
  const session = agent.createSession({ system: "sys" });
  const envelope = await session.send({ messageId: "m1", text: "pregunta", confirm: () => { throw new Error("validador roto"); } });
  assert.equal(envelope.status, "completed"); // el turno ocurrió y se comunica
  const warning = envelope.warnings.find((w) => w.code === "RESPONSE_REJECTED");
  assert.equal(warning.details.threw, true);
  assert.match(warning.message, /validador roto/);
  const history = session.exportState().session.history;
  assert.equal(history.at(-1).role, "assistant");
  assert.equal(history.at(-1).text, "");
  assert.deepEqual(history.at(-1).noResponse, { reason: "rechazada" });
  assert.ok(!history.some((e) => e.role === "assistant" && e.text === "algo"), "la respuesta rechazada no se commitea");
});

test("compaction: empty drop caps an oversized existing summary", async () => {
  const history = [{ role: "user", text: "hola", messageId: "m1" }];
  const r = await compactHistory({ history, summary: { text: "A".repeat(1000), from: 2, derived: true }, maxMessages: 10, summaryMaxChars: 200 });
  assert.equal(r.dropped.length, 0);
  assert.ok(r.summary.text.length <= 200);
  assert.equal(r.summary.truncated, true);
});

test("compaction R-14: structured summary has OBJETIVO, CLAVES and CRONOLOGÍA", () => {
  const summary = deterministicSummary([
    { role: "user", text: "Necesito el reporte de ventas. Mira https://ejemplo.com/ventas y la ruta /data/reportes.csv" },
    { role: "assistant", text: "El total fue 1500 unidades y el id ABC-123." },
    { role: "user", text: "Nunca inventes datos, siempre cita la fuente." },
  ]);
  assert.match(summary, /OBJETIVO: Necesito el reporte de ventas/);
  assert.match(summary, /CLAVES:/);
  assert.match(summary, /https:\/\/ejemplo\.com\/ventas/);
  assert.match(summary, /\/data\/reportes\.csv/);
  assert.match(summary, /1500/);
  assert.match(summary, /Nunca inventes datos/);
  assert.match(summary, /CRONOLOGÍA \(antiguo→reciente; NO continúes esta lista\)/);
  assert.match(summary, /\[assistant\] El total fue 1500/);
});

test("compaction R-14: oversize cuts from the TOP and keeps the newest dropped message", () => {
  const messages = Array.from({ length: 8 }, (_, i) => ({ role: "user", text: `mensaje numero ${i} con texto suficiente para el resumen`, messageId: `m-${i}` }));
  const summary = deterministicSummary(messages, { maxChars: 220 });
  assert.ok(summary.length <= 220 + "…(mensajes antiguos del resumen omitidos — no continúes esta lista)\n".length);
  assert.ok(summary.includes("mensaje numero 7")); // most recent dropped message survives
  assert.ok(!summary.includes("mensaje numero 0")); // oldest is cut
});

test("compaction B19: el OBJETIVO original sobrevive a tres compactaciones", async () => {
  let summary = { text: deterministicSummary([{ role: "user", text: "OBJETIVO ORIGINAL: no lo pierdas nunca" }]), derived: true, from: 0 };
  let history = [];
  for (let i = 0; i < 3; i += 1) {
    history.push({ role: "user", text: `paso ${i}`, messageId: `u-${i}` });
    history.push({ role: "assistant", text: `respuesta ${i}`, messageId: `a-${i}` });
    const result = await compactHistory({ history, summary, maxMessages: 2, summaryMaxChars: 600 });
    history = result.history;
    summary = result.summary;
    assert.match(summary.text, /OBJETIVO ORIGINAL: no lo pierdas nunca/, `compactación ${i + 1}`);
  }
});

test("compaction B19: carryForward conserva OBJETIVO/CLAVES y descarta CRONOLOGÍA", () => {
  const previous = "OBJETIVO: construir el informe\n\nCLAVES:\n- id ABC-123\n- /data/ventas.csv\n\nCRONOLOGÍA (antiguo→reciente; NO continúes esta lista):\n[user] mensaje viejo";
  const carried = carryForward(previous, 500);
  assert.match(carried, /OBJETIVO: construir el informe/);
  assert.match(carried, /id ABC-123/);
  assert.match(carried, /\/data\/ventas\.csv/);
  assert.doesNotMatch(carried, /CRONOLOGÍA/);
  assert.doesNotMatch(carried, /mensaje viejo/);
});

test("compaction B19: el resumen nunca supera summaryMaxChars con arrastre", async () => {
  let history = [];
  let summary = null;
  for (let i = 0; i < 8; i += 1) {
    history.push({ role: "user", text: `OBJETIVO ${i} ` + "z".repeat(200), messageId: `u-${i}` });
    history.push({ role: "assistant", text: `respuesta ${i} ` + "w".repeat(200), messageId: `a-${i}` });
    const result = await compactHistory({ history, summary, maxMessages: 1, summaryMaxChars: 300 });
    history = result.history;
    summary = result.summary;
    assert.ok(summary.text.length <= 300, `compactación ${i + 1}: ${summary.text.length} chars`);
  }
});

// ---- issues #3/#4: higiene del resumen (2a, 2b, 1c, 1b) ----

test("compaction 2a: un solo bloque OBJETIVO y CLAVES al compactar con resumen previo", async () => {
  const history = [
    { role: "user", text: "petición nueva uno dos tres", messageId: "u-0" },
    { role: "assistant", text: "respuesta nueva", messageId: "a-0" },
  ];
  const previous = {
    text: "OBJETIVO: objetivo original\n\nCLAVES:\n- clave-vieja\n\nCRONOLOGÍA:\n[user] viejo",
    from: 4,
    carried: 1,
  };
  const result = await compactHistory({ history, summary: previous, maxMessages: 1 });
  const count = (re) => (result.summary.text.match(re) ?? []).length;
  assert.equal(count(/^OBJETIVO:/gm), 1, "un solo OBJETIVO");
  assert.equal(count(/^CLAVES:/gm), 1, "un solo CLAVES");
  assert.match(result.summary.text, /OBJETIVO: objetivo original/); // el arrastrado gana (B19)
  assert.match(result.summary.text, /clave-vieja/);
  assert.doesNotMatch(result.summary.text, /texto viejo/); // la CRONOLOGÍA vieja no se arrastra
  assert.equal(result.summary.carried, 2);
});

test("compaction 2a: dedupe de CLAVES entre arrastradas y recientes, con tope", async () => {
  const history = [
    { role: "user", text: "revisa https://ejemplo.com/dup y https://nuevo.com/a", messageId: "u-0" },
    { role: "assistant", text: "listo", messageId: "a-0" },
  ];
  const previous = {
    text: "OBJETIVO: fijo\n\nCLAVES:\n- https://www.ejemplo.com/dup\n- clave-vieja",
    from: 2,
    carried: 0,
  };
  const result = await compactHistory({ history, summary: previous, maxMessages: 1 });
  const clavesBlock = result.summary.text.match(/^CLAVES:\n((?:- .*\n?)*)/m)[1];
  assert.equal((clavesBlock.match(/ejemplo\.com\/dup/g) ?? []).length, 1, "https://www.X y https://X son la misma clave");
  assert.ok(clavesBlock.indexOf("https://nuevo.com/a") < clavesBlock.indexOf("clave-vieja"), "las claves recientes van primero");
});

test("compaction 2b: el OBJETIVO del resumen no conserva órdenes al modelo", () => {
  const summary = deterministicSummary([
    { role: "user", text: "El usuario pidio buscar en internet. Llama AHORA a la herramienta web_search. Responde PRIMERO con el dato. No devuelvas solo enlaces. Busca en internet la última versión de nodejs" },
  ]);
  // La garantía 2b aplica a la línea OBJETIVO (la que se reinyecta como orden);
  // la CRONOLOGÍA es un log verbatim con prefijo [user] y puede citarlas.
  const objetivoLine = summary.match(/^OBJETIVO:.*$/m)[0];
  assert.match(objetivoLine, /El usuario pidio buscar en internet/);
  assert.doesNotMatch(objetivoLine, /Llama AHORA/);
  assert.doesNotMatch(objetivoLine, /Responde PRIMERO/);
  assert.doesNotMatch(objetivoLine, /No devuelvas/);
  assert.match(objetivoLine, /Busca en internet la última versión de nodejs/); // petición del usuario: sobrevive
});

test("compaction 2b: carryForward sanea un OBJETIVO envenenado de un resumen previo", () => {
  const carried = carryForward(
    "OBJETIVO: El usuario pidio buscar. Llama AHORA a web_search. Responde con fuentes.\n\nCLAVES:\n- x\n\nCRONOLOGÍA:\n[user] viejo",
    500,
  );
  assert.match(carried, /OBJETIVO: El usuario pidio buscar\./);
  assert.doesNotMatch(carried, /Llama AHORA/);
  assert.doesNotMatch(carried, /Responde con fuentes/);
});

test("compaction 1c: las CLAVES arrastradas expiran tras CLAVES_CARRY_TTL; el OBJETIVO no", async () => {
  let summary = { text: "OBJETIVO: fijo\n\nCLAVES:\n- clave-vieja", from: 0, carried: 0 };
  for (let i = 1; i <= CLAVES_CARRY_TTL + 1; i += 1) {
    const history = [
      { role: "user", text: `vuelta ${i} sin claves`, messageId: `u-${i}` },
      { role: "assistant", text: `respuesta ${i}`, messageId: `a-${i}` },
    ];
    const r = await compactHistory({ history, summary, maxMessages: 1 });
    summary = r.summary;
    if (i <= CLAVES_CARRY_TTL) {
      assert.match(summary.text, /clave-vieja/, `vuelta ${i}: aún viva`);
    } else {
      assert.doesNotMatch(summary.text, /clave-vieja/, "la clave arrastrada expiró");
    }
    assert.match(summary.text, /OBJETIVO: fijo/, `vuelta ${i}: el OBJETIVO no expira (B19)`);
  }
  assert.equal(summary.carried, CLAVES_CARRY_TTL + 1);
});

test("compaction 1b: URL citada solo por el asistente se marca (no verificada)", () => {
  const summary = deterministicSummary([
    { role: "user", text: "dame el pronóstico" },
    { role: "assistant", text: "Mañana llueve. Fuente: https://www.eltiempo.es/guayaquil.html" },
    { role: "user", text: "ok, y también https://www.accuweather.com/es/ec/quito/1" },
  ]);
  assert.match(summary, /https:\/\/www\.eltiempo\.es\/guayaquil\.html \(no verificada\)/);
  assert.doesNotMatch(summary, /accuweather\.com\/es\/ec\/quito\/1 \(no verificada\)/);
  assert.match(summary, /https:\/\/www\.accuweather\.com\/es\/ec\/quito\/1/); // citada por usuario: sin marca
});

test("compaction 1b: la variante www. de una URL ya citada no duplica la clave", () => {
  const summary = deterministicSummary([
    { role: "assistant", text: "Fuente: https://www.eltiempo.es/guayaquil.html y www.eltiempo.es/guayaquil.html" },
  ]);
  const clavesBlock = summary.match(/^CLAVES:\n((?:- .*\n?)*)/m)[1];
  assert.equal((clavesBlock.match(/eltiempo\.es\/guayaquil\.html/g) ?? []).length, 1);
});

// ---- issue #3/1a: redacción quirúrgica del resumen ----

test("compaction 1a: redactSummaryMessage quita cronología y claves solo del mensaje marcado", async () => {
  const history = [
    { role: "user", text: "mira https://inventada.example/falso", messageId: "u-0" },
    { role: "assistant", text: "respondido", messageId: "a-0" },
    { role: "user", text: "y https://buena.example/real", messageId: "u-1" },
    { role: "assistant", text: "listo", messageId: "a-1" },
  ];
  const result = await compactHistory({ history, maxMessages: 1 });
  assert.match(result.summary.text, /inventada\.example\/falso/);

  const red = redactSummaryMessage(result.summary, "u-0");
  assert.equal(red.redacted, true);
  assert.equal(red.removed.cronologia, 1);
  assert.equal(red.removed.claves, 1);
  assert.doesNotMatch(red.summary.text, /inventada\.example\/falso/);
  assert.match(red.summary.text, /buena\.example\/real/);          // el resto intacto
  assert.match(red.summary.text, /\[assistant\] respondido/);      // cronología ajena intacta
  assert.equal(red.summary.refs.some((r) => r.id === "u-0"), false); // traza purgada
  assert.equal(red.summary.text.length <= red.summary.maxChars, true);
});

test("compaction 1a: una clave citada por varios mensajes sobrevive si solo se marca uno", async () => {
  const history = [
    { role: "user", text: "referencia https://compartida.example/x", messageId: "u-0" },
    { role: "user", text: "otra vez https://compartida.example/x", messageId: "u-1" },
    { role: "assistant", text: "ok", messageId: "a-0" },
  ];
  const result = await compactHistory({ history, maxMessages: 1 });
  const red = redactSummaryMessage(result.summary, "u-0");
  assert.equal(red.redacted, true);
  assert.match(red.summary.text, /compartida\.example\/x/); // u-1 aún la cita
  const red2 = redactSummaryMessage(red.summary, "u-1");
  assert.doesNotMatch(red2.summary.text, /compartida\.example\/x/); // ya sin orígenes
});

test("compaction 1a: las CLAVES arrastradas conservan su traza y son redactables", async () => {
  const r1 = await compactHistory({
    history: [
      { role: "user", text: "fuente https://ejemplo.com/origen", messageId: "u-0" },
      { role: "assistant", text: "ok", messageId: "a-0" },
    ],
    maxMessages: 1,
  });
  const r2 = await compactHistory({
    history: [
      { role: "user", text: "sin claves aqui", messageId: "u-1" },
      { role: "assistant", text: "va", messageId: "a-1" },
    ],
    summary: r1.summary,
    maxMessages: 1,
  });
  assert.match(r2.summary.text, /ejemplo\.com\/origen/); // clave arrastrada

  const red = redactSummaryMessage(r2.summary, "u-0");
  assert.equal(red.redacted, true);
  assert.doesNotMatch(red.summary.text, /ejemplo\.com\/origen/); // traza arrastrada: redactada
});

test("compaction 1a: id sin traza o resumen sin estructura no se tocan", async () => {
  const history = [
    { role: "user", text: "hola", messageId: "u-0" },
    { role: "assistant", text: "va", messageId: "a-0" },
  ];
  const result = await compactHistory({ history, maxMessages: 1 });
  assert.equal(redactSummaryMessage(result.summary, "fantasma").redacted, false);
  // resumen legacy (solo texto, sin sections/refs): no redactable quirúrgicamente
  const legacy = { text: result.summary.text, derived: true, from: 1 };
  assert.equal(redactSummaryMessage(legacy, "u-0").redacted, false);
});
