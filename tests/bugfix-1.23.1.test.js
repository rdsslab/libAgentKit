/**
 * Regresiones de la revisión 1.23.1: los bugs confirmados (numerados como en
 * el informe de auditoría) y sus arreglos. Cada test falla sobre el código
 * previo al fix.
 */
import test from "node:test";
import assert from "node:assert/strict";

import { createAgent, AgentSession } from "../src/core/session.js";
import { createRuntime } from "../src/runtime/runtime.js";
import { createOllamaProvider } from "../src/providers/ollama.js";
import { AgentKitError } from "../src/contracts/errors.js";
import { defineTool, executeTool } from "../src/core/tools.js";
import { resolveLimits } from "../src/core/limits.js";
import { createFakeProvider } from "./helpers.js";
import { createFetchPageTool, createPageCache } from "../tools/web-fetch/index.js";
import { extractDuckDuckGoResults } from "../tools/web-search/index.js";
import { createRunCommandTool } from "../tools/run-command/index.js";
import { runProgram } from "../tools/calculator/engine.js";

const limits = resolveLimits({});

const jsonTool = (name, handler) => defineTool({
  name,
  description: `tool ${name}`,
  parameters: { type: "object", properties: { query: { type: "string" }, url: { type: "string" } } },
  output: "json",
  annotations: { readOnly: true },
  handler,
});

// ---------------------------------------------------------------------------
// Bug 1: buildTurnSources numeraba el fallback con el nº de ejecución y no con
// las fuentes emitidas → ids duplicados (p. ej. dos "s2").
// ---------------------------------------------------------------------------

test("bug 1: sources con ids únicos y secuenciales aunque haya ejecuciones sin fuente", async () => {
  const provider = createFakeProvider({
    script: [
      {
        toolCalls: [
          { name: "web_search", arguments: { query: "a" } },
          { name: "fetch_page", arguments: { url: "http://x" } },
        ],
      },
      { text: "listo" },
    ],
  });
  const agent = createAgent({
    provider,
    tools: [
      jsonTool("web_search", () => ({ results: [{ url: "http://a.com", title: "A" }, { url: "http://b.com", title: "B" }] })),
      jsonTool("fetch_page", () => ({ results: [] })),
    ],
  });
  const session = agent.createSession({ id: "s" });
  const envelope = await session.send({ text: "hola" });
  const ids = envelope.sources.map((s) => s.id);
  assert.equal(new Set(ids).size, ids.length, `ids duplicados en sources: ${JSON.stringify(ids)}`);
  assert.deepEqual(ids, ids.map((_, i) => `s${i + 1}`), "ids secuenciales s1..sN");
  assert.equal(envelope.sources.length, 3, "2 resultados + 1 fuente mínima de fetch_page");
});

// ---------------------------------------------------------------------------
// Bug 2: dos llamadas paralelas a la MISMA tool con el mismo id (el fallback
// de Ollama) colisionaban en el Map de resultados del lote paralelo: el
// modelo recibía el segundo resultado dos veces.
// ---------------------------------------------------------------------------

test("bug 2: lote paralelo con ids duplicados preserva ambos resultados", async () => {
  const provider = createFakeProvider({
    script: [
      {
        toolCalls: [
          { id: "ollama-web_search", name: "web_search", arguments: { query: "primera" } },
          { id: "ollama-web_search", name: "web_search", arguments: { query: "segunda" } },
        ],
      },
      { text: "listo" },
    ],
  });
  let callNo = 0;
  const ws = defineTool({
    name: "web_search",
    description: "t",
    parameters: { type: "object", properties: { query: { type: "string" } } },
    output: "json",
    annotations: { readOnly: true },
    handler: async (args) => {
      const n = (callNo += 1); // se captura YA: tras el await la variable es compartida
      await new Promise((resolve) => setTimeout(resolve, 5)); // solapamiento real
      return { query: args.query, answer: `respuesta-${n}` };
    },
  });
  const agent = createAgent({ provider, tools: [ws] });
  const session = agent.createSession({ id: "s" });
  const envelope = await session.send({ text: "hola" });
  const blocks = envelope.content.filter((b) => b.type === "json");
  assert.equal(blocks.length, 2);
  const answers = blocks.map((b) => b.value.answer).sort();
  assert.deepEqual(answers, ["respuesta-1", "respuesta-2"], "ambos resultados presentes y distintos");
  const queries = blocks.map((b) => b.value.query).sort();
  assert.deepEqual(queries, ["primera", "segunda"], "cada resultado con su query");
});

test("bug 2: el provider Ollama genera ids únicos por índice para tool_calls sin id", async () => {
  const fetchImpl = async () => ({
    ok: true,
    status: 200,
    headers: new Headers(),
    text: async () => "",
    json: async () => ({
      message: {
        content: "",
        tool_calls: [
          { function: { name: "web_search", arguments: "{}" } },
          { function: { name: "web_search", arguments: "{}" } },
        ],
      },
    }),
  });
  const provider = createOllamaProvider({ model: "m", baseUrl: "http://fake", fetchImpl });
  const out = await provider.chat({ messages: [], tools: [] });
  assert.deepEqual(out.toolCalls.map((c) => c.id), ["ollama-web_search-0", "ollama-web_search-1"]);
});

// ---------------------------------------------------------------------------
// Bug 3: el mensaje assistant guardaba `call.id` crudo (null con providers que
// no emiten ids) mientras los mensajes tool llevaban un id generado → el
// siguiente request no podía correlacionar el par.
// ---------------------------------------------------------------------------

test("bug 3: tool_calls sin id del provider → ids resueltos y consistentes assistant/tool", async () => {
  const provider = createFakeProvider({
    script: [
      { toolCalls: [{ name: "calculator", arguments: { expression: "1+1" } }] },
      { text: "listo" },
    ],
  });
  const calc = defineTool({
    name: "calculator",
    description: "t",
    parameters: { type: "object", properties: { expression: { type: "string" } } },
    output: "text",
    handler: async () => "2",
  });
  const agent = createAgent({ provider, tools: [calc] });
  const session = agent.createSession({ id: "s" });
  await session.send({ text: "calcula" });
  // La SEGUNDA llamada al provider lleva el historial del turno con tools.
  const secondCall = provider.calls[1];
  const assistant = secondCall.messages.find((m) => m.role === "assistant" && Array.isArray(m.toolCalls));
  const toolMsgs = secondCall.messages.filter((m) => m.role === "tool");
  assert.ok(assistant, "mensaje assistant con toolCalls presente");
  for (const call of assistant.toolCalls) {
    assert.equal(typeof call.id, "string");
    assert.ok(call.id.length > 0, "id resuelto (no null/vacío)");
  }
  for (const msg of toolMsgs) {
    assert.ok(
      assistant.toolCalls.some((c) => c.id === msg.toolCallId),
      `toolCallId ${msg.toolCallId} correlaciona con el mensaje assistant`,
    );
  }
});

// ---------------------------------------------------------------------------
// Bug 4: decodeEntities de web-search lanzaba RangeError con entidades
// fuera de rango (&#x110000;) — una página hostil tumbaba la búsqueda.
// ---------------------------------------------------------------------------

test("bug 4: entidades HTML fuera de rango no rompen la extracción de resultados", () => {
  const html = '<a class="result__a" href="https://x.com/1">título &#x110000; raro</a>'
    + '<a class="result__snippet">snip &#999999999; fin</a>';
  let results;
  assert.doesNotThrow(() => { results = extractDuckDuckGoResults(html); });
  assert.equal(results.length, 1);
  assert.match(results[0].title, /título/);
  assert.match(results[0].snippet, /snip/);
});

// ---------------------------------------------------------------------------
// Bug 5: la cache de fetch_page ignoraba el prompt — una segunda llamada a la
// misma URL con otro prompt recibía los pasajes del prompt anterior.
// ---------------------------------------------------------------------------

test("bug 5: la cache de fetch_page distingue el prompt", async () => {
  const body = "<html><body><p>alpha alpha alpha</p><p>beta beta beta</p></body></html>";
  let calls = 0;
  const fetchImpl = async () => {
    calls += 1;
    return {
      ok: true,
      status: 200,
      headers: new Headers({ "content-type": "text/html; charset=utf-8" }),
      body: {
        getReader: () => {
          let sent = false;
          return {
            read: async () => (sent ? { done: true } : (sent = true, { done: false, value: Buffer.from(body) })),
            cancel: async () => {},
          };
        },
      },
    };
  };
  const tool = createFetchPageTool({ fetchImpl, cache: createPageCache({ ttlMs: 60_000 }) });
  const run = (args) => executeTool(tool, args, {}, limits);
  const r1 = await run({ url: "https://example.com/p", prompt: "alpha", maxChars: 2000 });
  const r2 = await run({ url: "https://example.com/p", prompt: "beta", maxChars: 2000 });
  const r3 = await run({ url: "https://example.com/p", prompt: "beta", maxChars: 2000 });
  assert.equal(r1.value.cached, false);
  assert.equal(r2.value.cached, false, "otro prompt → otra entrada de cache (no el pasaje del prompt anterior)");
  assert.equal(r3.value.cached, true, "mismo prompt → cache hit");
  assert.equal(calls, 2, "solo dos descargas reales");
  assert.match(r1.value.text, /alpha/);
  assert.match(r2.value.text, /beta/);
});

// ---------------------------------------------------------------------------
// Bug 6: markMessage era ciego a los hilos — un mensaje de overlay no se podía
// marcar ni redactar de su resumen (devolvía false en silencio).
// ---------------------------------------------------------------------------

test("bug 6: markMessage marca entradas de hilos", async () => {
  const agent = createAgent({ provider: createFakeProvider({ script: [{ text: "r1" }, { text: "r2" }] }), tools: [] });
  const session = agent.createSession({ id: "s" });
  await session.send({ messageId: "t1", text: "hilo", threadId: "A" });
  const entries = session.exportState().session.threads.A.entries;
  const assistantId = entries.find((e) => e.role === "assistant").messageId;
  assert.equal(session.markMessage(assistantId, { q: 1 }), true, "marcar un mensaje de hilo funciona");
  const marked = session.exportState().session.threads.A.entries.find((e) => e.messageId === assistantId);
  assert.equal(marked.q, 1);
  assert.equal(session.markMessage("no-existe", { q: 1 }), false, "ids desconocidos siguen devolviendo false");
});

test("bug 6: markMessage redacta quirúrgicamente el resumen del hilo", async () => {
  const agent = createAgent({
    provider: createFakeProvider({ script: [{ text: "resp" }, { text: "resp" }, { text: "resp" }, { text: "resp" }] }),
    tools: [],
    limits: { maxHistoryMessages: 4 },
  });
  const session = agent.createSession({ id: "s" });
  // 3 turnos en el hilo A → 6 entries; el 4º disparo compacta el overlay
  // (6 > maxHistoryMessages=4) y deja t-u1 en el resumen del hilo.
  await session.send({ messageId: "t-u1", text: "tema uno", threadId: "A" });
  await session.send({ messageId: "t-u2", text: "tema dos", threadId: "A" });
  await session.send({ messageId: "t-u3", text: "tema tres", threadId: "A" });
  await session.send({ messageId: "t-u4", text: "tema cuatro", threadId: "A" });
  const state = session.exportState();
  const thread = state.session.threads.A;
  assert.ok(thread.summary, "el hilo compactó y tiene resumen");
  assert.ok(!thread.entries.some((e) => e.messageId === "t-u1"), "t-u1 quedó solo en el resumen");
  assert.match(thread.summary.text, /tema uno/, "la traza de t-u1 está en el resumen del hilo");

  assert.equal(session.markMessage("t-u1", { q: 1 }), true, "redacción del resumen del hilo");
  const after = session.exportState().session.threads.A;
  assert.ok(!/tema uno/.test(after.summary?.text ?? ""), "la traza de t-u1 desapareció del resumen del hilo");
  assert.match(after.summary?.text ?? "", /tema dos/, "el resto del resumen queda intacto");

  // El turno siguiente avisa de la redacción (misma visibilidad que la base).
  const envelope = await session.send({ messageId: "t-u5", text: "más", threadId: "A" });
  const warning = envelope.warnings.find((w) => w.code === "SUMMARY_REDACTED");
  assert.ok(warning, "SUMMARY_REDACTED en el envelope del turno siguiente");
  assert.equal(warning.details.mode, "surgical");
});

// ---------------------------------------------------------------------------
// R7: un send() inválido (ATTACHMENTS_OVERFLOW en modo reject) no debe
// consumir cuota de sesión ni cerrar la pregunta pendiente.
// ---------------------------------------------------------------------------

const twoAttachments = [
  { data: "aGk=", mimeType: "image/png", name: "a.png" },
  { data: "aGk=", mimeType: "image/png", name: "b.png" },
];

test("R7: ATTACHMENTS_OVERFLOW (reject) no consume la cuota de turnos", async () => {
  const agent = createAgent({
    provider: createFakeProvider({ script: [{ text: "ok" }] }),
    tools: [],
    limits: { maxAttachmentsPerMessage: 1, attachmentOverflow: "reject" },
  });
  const session = agent.createSession({ id: "s" });
  await assert.rejects(
    () => session.send({ text: "hola", attachments: twoAttachments }),
    (error) => error instanceof AgentKitError && error.code === "ATTACHMENTS_OVERFLOW",
  );
  assert.equal(session.exportState().session.sessionUsage.turns, 0, "el rechazo no gastó turno");
  const envelope = await session.send({ text: "hola" });
  assert.equal(envelope.status, "completed", "la sesión sigue utilizable");
  assert.equal(session.exportState().session.sessionUsage.turns, 1);
});

test("R7: ATTACHMENTS_OVERFLOW (reject) no cierra la pregunta pendiente", async () => {
  const agent = createAgent({
    provider: createFakeProvider({
      script: [
        { toolCalls: [{ name: "ask_user", arguments: { text: "¿Cuál?" } }] },
        { text: "listo" },
      ],
    }),
    tools: [],
    limits: { maxAttachmentsPerMessage: 1, attachmentOverflow: "reject" },
  });
  const session = agent.createSession({ id: "s" });
  const first = await session.send({ text: "hola" });
  assert.equal(first.status, "needs_input");
  assert.ok(session.pendingQuestion(), "hay pregunta pendiente");
  await assert.rejects(
    () => session.send({ text: "otra", attachments: twoAttachments }),
    (error) => error instanceof AgentKitError && error.code === "ATTACHMENTS_OVERFLOW",
  );
  assert.ok(session.pendingQuestion(), "la pregunta sigue pendiente tras el rechazo");
});

// ---------------------------------------------------------------------------
// R4: parseSessionState valida summary/pendingQuestion (antes se inyectaban
// tal cual: un summary.text no string llegaba al prompt como "undefined").
// ---------------------------------------------------------------------------

test("R4: import de estado rechaza summary malformado", () => {
  const base = { version: 2, kind: "agentkit.session-state", session: { id: "s1", history: [] } };
  assert.throws(
    () => new AgentSession({ agent: { provider: createFakeProvider({ script: [{ text: "x" }] }) }, state: { ...base, session: { ...base.session, summary: { text: 42 } } } }),
    (error) => error instanceof AgentKitError && error.code === "STATE_INVALID" && /summary\.text/.test(error.message),
  );
  assert.throws(
    () => new AgentSession({ agent: { provider: createFakeProvider({ script: [{ text: "x" }] }) }, state: { ...base, session: { ...base.session, pendingQuestion: "cuerda" } } }),
    (error) => error instanceof AgentKitError && error.code === "STATE_INVALID",
  );
  // Un resumen válido (solo text obligatorio) importa sin problema.
  const session = new AgentSession({
    agent: { provider: createFakeProvider({ script: [{ text: "x" }] }) },
    state: { ...base, session: { ...base.session, summary: { text: "resumen previo", derived: true } } },
  });
  assert.ok(session, "resumen válido importado");
});

// ---------------------------------------------------------------------------
// R3: con hooks.onTurnStart configurado, dos envíos concurrentes podían pasar
// ambos el check de profundidad (el incremento era después del await).
// ---------------------------------------------------------------------------

test("R3: maxDepthPerScope se respeta con onTurnStart asíncrono", async () => {
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  const runtime = createRuntime({
    provider: createFakeProvider({ script: [{ text: "ok" }] }),
    tools: [],
    queue: { maxDepthPerScope: 1 },
    hooks: { onTurnStart: async () => { await gate; return true; } },
  });
  try {
    const p1 = runtime.send({ scopeId: "s", messageId: "m1", text: "uno" });
    const p2 = runtime.send({ scopeId: "s", messageId: "m2", text: "dos" });
    // Los handlers se adjuntan YA: el segundo send puede rechazarse (ese es el
    // bug que se regressiona) antes de que el test llegue a esperar.
    const settled = Promise.allSettled([p1, p2]);
    await new Promise((resolve) => setImmediate(resolve)); // ambos llegan al hook/check
    release();
    const [r1, r2] = await settled;
    assert.equal(r1.status, "fulfilled", "el primer turno se ejecuta");
    assert.equal(r2.status, "rejected", "el segundo es rechazado");
    assert.equal(r2.reason.code, "SESSION_BUSY", `motivo SESSION_BUSY (obtenido: ${r2.reason?.code ?? r2.reason})`);
  } finally {
    await runtime.close();
  }
});

// ---------------------------------------------------------------------------
// R5: el timeout de run_command debe matar también a los nietos (si no, el
// `close` no llega mientras un heredero del pipe siga vivo y la promesa cuelga).
// ---------------------------------------------------------------------------

test("R5: run_command mata el grupo de procesos en el timeout", async () => {
  const tool = createRunCommandTool({ allowedBinaries: ["/bin/sh"], timeoutMs: 400 });
  const started = Date.now();
  // `sleep 30 &` queda en segundo plano heredando el stdout: sin group-kill el
  // close esperaría ~30 s; con el fix, el timeout (~400 ms) lo mata todo.
  const result = await executeTool(tool, { command: "/bin/sh", args: ["-c", "sleep 30 & echo listo"] }, {}, limits);
  const elapsed = Date.now() - started;
  assert.equal(result.ok, true, "la tool responde (no lanza)");
  assert.match(result.value, /COMMAND_TIMEOUT/);
  assert.ok(elapsed < 5_000, `debió devolver en <5 s (tarde: ${elapsed} ms)`);
});

// ---------------------------------------------------------------------------
// R6: runProgram con args vacío lanzaba el TypeError crudo de reduce.
// ---------------------------------------------------------------------------

test("R6: runProgram valida el nº de argumentos por operación", () => {
  assert.throws(() => runProgram([{ op: "add", args: [] }]), /at least 1 argument/);
  assert.throws(() => runProgram([{ op: "pow", args: ["2"] }]), /at least 2 argument/);
  assert.throws(() => runProgram([{ op: "result", args: [] }]), /at least 1 argument/);
  // Los casos válidos siguen funcionando (result siempre toma values[0]).
  const ok = runProgram([{ op: "add", args: ["1", "2"], name: "total" }, { op: "result", args: ["total"] }]);
  assert.equal(ok.f.n, 3n);
});

// ---------------------------------------------------------------------------
// R8: la cota de auditoría (maxAuditMessages) también aplica a los hilos.
// ---------------------------------------------------------------------------

test("R8: maxAuditMessages acota las entradas q>0 de un hilo", async () => {
  const agent = createAgent({
    provider: createFakeProvider({ script: [{ text: "r" }] }),
    tools: [],
    limits: { maxAuditMessages: 2 },
  });
  const session = agent.createSession({ id: "s" });
  for (let i = 0; i < 3; i += 1) {
    await session.send({ messageId: `t${i}`, text: `m${i}`, threadId: "A" });
  }
  const assistantIds = session.exportState().session.threads.A.entries
    .filter((e) => e.role === "assistant")
    .map((e) => e.messageId);
  session.markMessage(assistantIds[0], { q: 1 });
  session.markMessage(assistantIds[1], { q: 1 });
  session.markMessage(assistantIds[2], { q: 1 }); // la cota (2) se excede
  const state = session.exportState();
  const qPositive = state.session.threads.A.entries.filter((e) => (e.q ?? 0) > 0);
  assert.equal(qPositive.length, 2, "quedan solo las 2 marcas más recientes");
  assert.equal(state.session.auditDroppedCount, 1, "la caída queda contada");
});

// ---------------------------------------------------------------------------
// 1.23.1: strings que ve el modelo en inglés (política #16) — la nota de
// citación y el marcador noResponse.
// ---------------------------------------------------------------------------

test("1.23.1: la nota de citación viaja en inglés", async () => {
  const provider = createFakeProvider({ script: [{ text: "ok" }] });
  const agent = createAgent({ provider, tools: [] });
  const session = agent.createSession({ id: "s" });
  await session.send({ text: "hola", quoted: { text: "Los volcanes emiten magma.", from: "agente" } });
  const user = provider.calls[0].messages.find((m) => m.role === "user");
  assert.match(user.text, /\[Quoted message from agente\]/);
  assert.match(user.text, /\[\/Quoted message\]/);
});
