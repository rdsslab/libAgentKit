/**
 * Issue #31: formularios estructurados para preguntas al usuario.
 *
 * El bloque question v2 es AUTO-DESCRITIVO (cualquier GUI sabe cómo mostrar la
 * pregunta y armar sus controles con solo el JSON) y las respuestas vuelven
 * estructuradas: send({ answers }) validado contra el snapshot del formulario
 * pendiente, con re-emisión acotada y fallback para que el usuario nunca quede
 * atrapado. Cada test de este fichero regressiona una pieza del contrato.
 */
import test from "node:test";
import assert from "node:assert/strict";

import { createAgent, AgentSession } from "../src/core/session.js";
import { createAskUserTool } from "../src/core/ask-user.js";
import { createRuntime } from "../src/runtime/runtime.js";
import { defineTool, executeTool, runToolExecution } from "../src/core/tools.js";
import { resolveLimits } from "../src/core/limits.js";
import { createEnvelope, addQuestionBlock, validateEnvelope, STATUS } from "../src/contracts/envelope.js";
import { kitCapabilities } from "../src/core/capabilities.js";
import {
  normalizeFormQuestions,
  validateFormAnswers,
  renderForm,
  renderFormAnswers,
  renderFormCommit,
  FORM_BOUNDS,
} from "../src/core/forms.js";
import { createFakeProvider } from "./helpers.js";

const limits = resolveLimits({});

const FORM_QUESTIONS = [
  { type: "single_select", label: "¿De qué ciudad?", required: true, options: [{ label: "Quito" }, { label: "Guayaquil" }] },
  { type: "text", label: "¿Algo que añadir?" },
];

const askFormStep = (questions = FORM_QUESTIONS) => ({
  text: "",
  toolCalls: [{ id: "c1", name: "ask_user", arguments: { questions } }],
});

const formAgent = (script, options = {}) => {
  const provider = createFakeProvider({ script: script ?? [askFormStep(), { text: "listo" }] });
  const agent = createAgent({ provider, tools: [], askUserForm: true, ...options });
  return { provider, agent, session: agent.createSession({ id: "s" }) };
};

const questionBlock = (envelope) => envelope.content.find((b) => b.type === "question");

// ---------------------------------------------------------------------------
// Contrato del bloque v2 (auto-descriptivo para el GUI)
// ---------------------------------------------------------------------------

test("forms: el bloque question v2 es auto-descriptivo (formVersion + fields con ids)", async () => {
  const { session } = formAgent();
  const envelope = await session.send({ text: "Quiero el pronóstico." });
  assert.equal(envelope.status, "needs_input");
  const block = questionBlock(envelope);
  assert.equal(block.formVersion, 2);
  assert.equal(block.fields.length, 2);
  // Ids asignados por el kit en orden (el modelo no los inventa).
  assert.deepEqual(block.fields.map((f) => f.id), ["f1", "f2"]);
  assert.deepEqual(block.fields[0].options.map((o) => o.id), ["o1", "o2"]);
  // El GUI sabeCómo armar cada control: tipo, required, labels.
  assert.equal(block.fields[0].type, "single_select");
  assert.equal(block.fields[0].required, true);
  assert.equal(block.fields[1].type, "text");
  assert.equal(block.fields[1].required, false);
  // El texto del bloque degrada a opciones numeradas (GUI que solo sabe texto).
  assert.match(block.text, /\[Form — 2 questions\]/);
  assert.match(block.text, /f1 \[single_select, required\]: ¿De qué ciudad\?/);
  assert.match(block.text, /o1: Quito/);
  // resumeState apunta al questionId para la reanudación.
  assert.equal(block.resumeState.questionId, block.questionId);
});

test("forms: el formulario se commitea al historial como texto NATURAL (issue #37, no el blob máquina)", async () => {
  const { session } = formAgent();
  await session.send({ text: "Quiero el pronóstico." });
  const state = session.exportState();
  const assistant = state.session.history.at(-1);
  assert.equal(assistant.role, "assistant");
  // Texto natural con los labels (QUÉ se preguntó), no la serialización máquina.
  assert.match(assistant.text, /Asked the user a form with 2 questions/);
  assert.match(assistant.text, /¿De qué ciudad\?/);
  assert.match(assistant.text, /¿Algo que añadir\?/);
  // El blob máquina NO va al historial del modelo (lo parodiaba como respuesta).
  assert.ok(!assistant.text.includes("[Form — 2 questions]"));
  assert.ok(!assistant.text.includes("o2: Guayaquil"));
});

test("#37: renderFormCommit genera texto natural acotado (no la serialización máquina)", () => {
  const { fields } = normalizeFormQuestions(FORM_QUESTIONS);
  const commit = renderFormCommit(fields);
  assert.match(commit, /^Asked the user a form with 2 questions: /);
  assert.match(commit, /¿De qué ciudad\?/);
  assert.match(commit, /¿Algo que añadir\?/);
  // Sin formato máquina (el modelo lo parodiaba como respuesta).
  assert.ok(!commit.includes("[Form —"));
  assert.ok(!commit.includes("f1 ["));
  assert.ok(!commit.includes("Quito"), "no incluye opciones de selección (eso va por el bloque)");
  // Casos vacíos / singular.
  assert.equal(renderFormCommit([]), "Asked the user a form.");
  assert.equal(renderFormCommit(null), "Asked the user a form.");
  const one = renderFormCommit([{ id: "f1", type: "text", label: "Nombre", required: true }]);
  assert.equal(one, "Asked the user a form with 1 question: Nombre");
});

test("#37: el commit de un turno v1 (pregunta única) no cambia (histórico)", async () => {
  const provider = createFakeProvider({
    script: [
      { text: "", toolCalls: [{ id: "c1", name: "ask_user", arguments: { text: "¿De qué ciudad?", options: ["Quito", "Guayaquil"] } }] },
      { text: "listo" },
    ],
  });
  const agent = createAgent({ provider, tools: [] });
  const session = agent.createSession({ id: "s" });
  await session.send({ text: "pronóstico" });
  const assistant = session.exportState().session.history.at(-1);
  // v1: la pregunta del modelo se commitea tal cual (no "Asked the user a form").
  assert.equal(assistant.text, "¿De qué ciudad?");
});

test("forms: reanudar con answers válidas → completed y el modelo ve [Form answers]", async () => {
  const { provider, session } = formAgent();
  const first = await session.send({ text: "Quiero el pronóstico." });
  const block = questionBlock(first);
  const second = await session.send({
    text: "",
    replyToMessageId: block.questionId,
    answers: { f1: "o1", f2: "viento fuerte" },
  });
  assert.equal(second.status, "completed");
  // El prompt del modelo lleva las respuestas renderizadas (label, no id).
  const lastCall = provider.calls.at(-1);
  const userText = lastCall.messages.filter((m) => m.role === "user").at(-1).text;
  assert.match(userText, /\[Form answers\]/);
  assert.match(userText, /f1 \(¿De qué ciudad\?\): Quito/);
  assert.match(userText, /f2 \(¿Algo que añadir\?\): viento fuerte/);
  // Y quedan commiteadas en el historial.
  const state = session.exportState();
  const userEntry = state.session.history.find((e) => e.messageId.startsWith("eval") || e.role === "user");
  assert.ok(state.session.history.some((e) => e.role === "user" && /\[Form answers\]/.test(e.text)));
  assert.ok(userEntry);
});

// ---------------------------------------------------------------------------
// Validación de las respuestas + re-emisión acotada + tolerante
// ---------------------------------------------------------------------------

test("forms: answers inválidas → FORM_FIELD_INVALID + re-emisión SIN commit", async () => {
  const { session } = formAgent();
  const first = await session.send({ text: "hola" });
  const historyBefore = session.exportState().session.history.length;
  const reprompt = await session.send({
    text: "",
    replyToMessageId: questionBlock(first).questionId,
    answers: { f1: "no-existe" }, // id de opción inexistente + f2 requerida… (f2 es opcional)
  });
  assert.equal(reprompt.status, "needs_input", "se re-emite el formulario");
  const warning = reprompt.warnings.find((w) => w.code === "FORM_FIELD_INVALID");
  assert.ok(warning, "warning FORM_FIELD_INVALID");
  assert.ok(warning.details.fields.some((f) => /f1/.test(f)));
  assert.equal(session.exportState().session.history.length, historyBefore, "el intento inválido NO commitea");
  // El pendiente conserva el snapshot con attempts incrementado y un questionId nuevo.
  const pending = session.pendingQuestion();
  assert.ok(pending?.form, "sigue hay formulario pendiente");
  assert.equal(pending.form.attempts, 1);
  assert.notEqual(pending.questionId, questionBlock(first).questionId, "questionId nuevo por emisión");
});

test("forms: reintentos acotados por limits.formRetries → aceptación tolerante", async () => {
  const { provider, session } = formAgent(null, { limits: { formRetries: 1 } });
  const first = await session.send({ text: "hola" });
  const qid = questionBlock(first).questionId;
  // Intento 1 inválido → re-emisión (formRetries=1 permite una).
  const reprompt = await session.send({ text: "", replyToMessageId: qid, answers: { f1: "mala" } });
  assert.equal(reprompt.status, "needs_input");
  // Intento 2 inválido → tope agotado → tolerante: completed + warning lenient.
  const lenient = await session.send({ text: "", replyToMessageId: session.pendingQuestion().questionId, answers: { f1: "tampoco" } });
  assert.equal(lenient.status, "completed");
  const warning = lenient.warnings.find((w) => w.code === "FORM_FIELD_INVALID");
  assert.ok(warning);
  assert.equal(warning.details.lenient, true);
  // El modelo ve el render tolerante con el campo inválido marcado.
  const userText = provider.calls.at(-1).messages.filter((m) => m.role === "user").at(-1).text;
  assert.match(userText, /f1 \(¿De qué ciudad\?\): \(no válida\)/);
});

test("forms: formRetries=0 → la primera inválida ya se acepta en modo tolerante", async () => {
  const { session } = formAgent(null, { limits: { formRetries: 0 } });
  const first = await session.send({ text: "hola" });
  const result = await session.send({
    text: "",
    replyToMessageId: questionBlock(first).questionId,
    answers: { f1: "mala" },
  });
  assert.equal(result.status, "completed");
  assert.equal(result.warnings.find((w) => w.code === "FORM_FIELD_INVALID")?.details.lenient, true);
});

test("forms: texto crudo a un formulario pendiente → fallback inmediato (FORM_RAW_ANSWER)", async () => {
  const { provider, session } = formAgent();
  const first = await session.send({ text: "hola" });
  const qid = questionBlock(first).questionId;
  const result = await session.send({ text: "prefiero none of the above", replyToMessageId: qid });
  assert.equal(result.status, "completed");
  const warning = result.warnings.find((w) => w.code === "FORM_RAW_ANSWER");
  assert.ok(warning, "el host sabe que la respuesta no fue estructurada");
  assert.equal(warning.details.fieldCount, 2);
  const userText = provider.calls.at(-1).messages.filter((m) => m.role === "user").at(-1).text;
  assert.match(userText, /prefiero none of the above/);
});

test("forms: answers sin formulario pendiente o sin replyToMessageId → INPUT_INVALID", async () => {
  // 1. answers sin formulario pendiente (una sesión que no preguntó nada).
  const plain = formAgent([{ text: "ok" }]);
  await assert.rejects(
    () => plain.session.send({ text: "hola", answers: { f1: "o1" } }),
    (error) => error.code === "INPUT_INVALID" && /pending form/.test(error.message),
  );
  // 2. Con formulario pendiente pero sin replyToMessageId apuntando.
  const { session: s2 } = formAgent();
  const withForm = await s2.send({ text: "hola" });
  assert.ok(questionBlock(withForm));
  await assert.rejects(
    () => s2.send({ text: "", answers: { f1: "o1" } }),
    (error) => error.code === "INPUT_INVALID" && /replyToMessageId/.test(error.message),
  );
  // El formulario sigue pendiente tras el rechazo (la validación no lo consume).
  assert.ok(s2.pendingQuestion()?.form);
});

test("forms: caducidad intacta — mensaje sin replyToMessageId cierra el formulario", async () => {
  const { session } = formAgent();
  await session.send({ text: "hola" });
  const expired = await session.send({ text: "cambio de tema" });
  assert.ok(expired.warnings.some((w) => w.code === "QUESTION_EXPIRED"));
  assert.equal(session.pendingQuestion(), null);
});

// ---------------------------------------------------------------------------
// Compatibilidad hacia atrás (v1 byte-idéntico)
// ---------------------------------------------------------------------------

test("forms: sin askUserForm el menú ask_user es v1 (bloque sin fields, flujo histórico)", async () => {
  const provider = createFakeProvider({
    script: [
      { text: "", toolCalls: [{ id: "c1", name: "ask_user", arguments: { text: "¿De qué ciudad?", options: ["Quito", "Guayaquil"] } }] },
      { text: "listo" },
    ],
  });
  const agent = createAgent({ provider, tools: [] });
  const session = agent.createSession({ id: "s" });
  const first = await session.send({ text: "pronóstico" });
  const block = questionBlock(first);
  assert.equal(block.formVersion, undefined, "bloque v1: sin formVersion");
  assert.equal(block.fields, undefined, "bloque v1: sin fields");
  assert.deepEqual(block.options, ["Quito", "Guayaquil"]);
  // Reanudación histórica: texto crudo, sin validación.
  const second = await session.send({ text: "Quito", replyToMessageId: block.questionId });
  assert.equal(second.status, "completed");
  assert.ok(!second.warnings.some((w) => w.code === "FORM_RAW_ANSWER"), "v1 no emiteFORM_RAW_ANSWER");
  // El menú v1 no incluye `questions` (byte-idéntico al histórico); el v2 sí.
  const v1Spec = createAskUserTool();
  const v2Spec = createAskUserTool({ form: true });
  assert.ok(!("questions" in v1Spec.parameters.properties), "v1 sin questions");
  assert.ok("questions" in v2Spec.parameters.properties, "v2 con questions");
  assert.deepEqual(v1Spec.parameters.required, ["text"]);
});

test("forms: tools propias emiten v2 con ctx.askUser({ questions }) sin la flag", async () => {
  const questionTool = defineTool({
    name: "ask_form",
    description: "pregunta con formulario",
    parameters: { type: "object", properties: {} },
    output: "text",
    handler: async (args, ctx) => {
      ctx.askUser({ questions: FORM_QUESTIONS });
      return "nunca";
    },
  });
  const provider = createFakeProvider({
    script: [
      { text: "", toolCalls: [{ id: "c1", name: "ask_form", arguments: {} }] },
      { text: "listo" },
    ],
  });
  const agent = createAgent({ provider, tools: [questionTool] }); // SIN askUserForm
  const session = agent.createSession({ id: "s" });
  const first = await session.send({ text: "pronóstico" });
  const block = questionBlock(first);
  assert.equal(block.formVersion, 2, "la tool propia también puede emitir v2");
  assert.equal(block.fields.length, 2);
  const second = await session.send({ text: "", replyToMessageId: block.questionId, answers: { f1: "o2" } });
  assert.equal(second.status, "completed");
});

test("forms: questions malformadas → error legible por el modelo (reintatable)", async () => {
  const tool = defineTool({
    name: "ask_form",
    description: "t",
    parameters: { type: "object", properties: {} },
    output: "text",
    handler: async (args, ctx) => {
      ctx.askUser({ questions: [{ type: "wrong_type", label: "x" }] });
      return "nunca";
    },
  });
  // runToolExecution es quien inyecta ctx.askUser (con la validación).
  const result = await runToolExecution(tool, {}, {}, limits);
  assert.equal(result.ok, false);
  assert.match(result.error.message, /invalid questions/);
});

// ---------------------------------------------------------------------------
// Estado (export/import) + hilos + runtime
// ---------------------------------------------------------------------------

test("forms: el formulario pendiente sobrevive a export/import", async () => {
  const { agent, session } = formAgent();
  const first = await session.send({ text: "hola" });
  const state = session.exportState();
  assert.ok(state.session.pendingQuestion?.form, "el snapshot viaja en el estado");
  const restored = agent.createSession({ state });
  const pending = restored.pendingQuestion();
  assert.ok(pending?.form);
  assert.deepEqual(pending.form.fields.map((f) => f.id), ["f1", "f2"]);
  // Las respuestas se validan contra el snapshot restaurado.
  const result = await restored.send({ text: "", replyToMessageId: pending.questionId, answers: { f1: "o1" } });
  assert.equal(result.status, "completed");
});

test("forms: estado con pendingQuestion.form corrupto → STATE_INVALID", () => {
  const base = { version: 2, kind: "agentkit.session-state", session: { id: "s1", history: [] } };
  assert.throws(
    () => new AgentSession({
      agent: { provider: createFakeProvider({ script: [{ text: "x" }] }) },
      state: { ...base, session: { ...base.session, pendingQuestion: { questionId: "q", form: { fields: "basura" } } } },
    }),
    (error) => error.code === "STATE_INVALID",
  );
});

test("forms: funciona dentro de un hilo (threadId)", async () => {
  const { session } = formAgent();
  const first = await session.send({ text: "hola", threadId: "A" });
  const block = questionBlock(first);
  const second = await session.send({ text: "", threadId: "A", replyToMessageId: block.questionId, answers: { f1: "o1", f2: "más" } });
  assert.equal(second.status, "completed");
  const state = session.exportState();
  assert.ok(state.session.threads.A.entries.some((e) => e.role === "user" && /\[Form answers\]/.test(e.text)));
});

test("forms: runtime passthrough — send({ answers }) llega a la sesión", async () => {
  const provider = createFakeProvider({ script: [askFormStep(), { text: "listo" }] });
  // Las opciones de agent se propagan en el nivel superior de createRuntime (…agentOptions).
  const runtime = createRuntime({ provider, tools: [], askUserForm: true });
  try {
    const first = await runtime.send({ scopeId: "s", messageId: "m1", text: "pronóstico" });
    assert.equal(first.envelope.status, "needs_input");
    const questionId = questionBlock(first.envelope).questionId;
    const second = await runtime.send({
      scopeId: "s",
      messageId: "m2",
      text: "",
      replyToMessageId: questionId,
      answers: { f1: "o1" },
    });
    assert.equal(second.envelope.status, "completed");
  } finally {
    await runtime.close();
  }
});

// ---------------------------------------------------------------------------
// Contrato del envelope (validateBlock v2)
// ---------------------------------------------------------------------------

test("forms: validateBlock rechaza bloques v2 malformados", () => {
  const build = (block) => {
    const envelope = createEnvelope({ status: STATUS.NEEDS_INPUT, scopeId: "s", messageId: "m" });
    envelope.content.push(block);
    return envelope;
  };
  const goodFields = [{ id: "f1", type: "text", label: "x", required: false }];
  assert.doesNotThrow(() => validateEnvelope(build({ type: "question", questionId: "q", text: "t", formVersion: 2, fields: goodFields })));
  assert.throws(() => validateEnvelope(build({ type: "question", questionId: "q", text: "t", fields: goodFields })), /formVersion: 2/);
  assert.throws(() => validateEnvelope(build({ type: "question", questionId: "q", text: "t", formVersion: 2, fields: [{ id: "f1", type: "wrong", label: "x" }] })), /type/);
  assert.throws(() => validateEnvelope(build({ type: "question", questionId: "q", text: "t", formVersion: 2, fields: [{ id: "f1", type: "text", label: "x", options: [{ id: "o1", label: "a" }, { id: "o2", label: "b" }] }] })), /only allowed/);
  assert.throws(() => validateEnvelope(build({ type: "question", questionId: "q", text: "t", formVersion: 2, fields: [{ id: "f1", type: "single_select", label: "x" }] })), /options/);
  assert.throws(() => validateEnvelope(build({ type: "question", questionId: "q", text: "t", formVersion: 2, fields: [{ id: "f1", type: "text", label: "x", clave: 1 }] })), /unknown key/);
});

// ---------------------------------------------------------------------------
// Núcleo puro (forms.js): normalización, validación y renders
// ---------------------------------------------------------------------------

test("forms.js: normalizeFormQuestions asigna ids y rechaza lo malformado con errores legibles", () => {
  const ok = normalizeFormQuestions(FORM_QUESTIONS);
  assert.equal(ok.ok, true);
  assert.deepEqual(ok.fields.map((f) => f.id), ["f1", "f2"]);
  assert.equal(ok.fields[0].options[1].id, "o2");

  assert.equal(normalizeFormQuestions([]).ok, false);
  assert.equal(normalizeFormQuestions("texto").ok, false);
  const many = Array.from({ length: FORM_BOUNDS.maxFields + 1 }, () => ({ type: "text", label: "x" }));
  assert.match(normalizeFormQuestions(many).errors[0], /exceeds 8 fields/);
  assert.match(normalizeFormQuestions([{ type: "text", label: "x", options: [{ label: "a" }, { label: "b" }] }]).errors[0], /only allowed on single_select/);
  assert.match(normalizeFormQuestions([{ type: "single_select", label: "x", options: [{ label: "a" }] }]).errors[0], /at least 2 options/);
  assert.match(normalizeFormQuestions([{ type: "text", label: "x", constraints: { color: "rojo" } }]).errors[0], /unknown constraints/);
  assert.match(normalizeFormQuestions([{ type: "text", label: "x", constraints: { min: 3 } }]).errors[0], /do not apply to text/);
  assert.match(normalizeFormQuestions([{ type: "text", label: "x", constraints: { pattern: "([" } }]).errors[0], /invalid constraint values/);
});

test("forms.js: validateFormAnswers valida los cinco tipos", () => {
  const { fields } = normalizeFormQuestions([
    { type: "single_select", label: "a", options: [{ label: "x" }, { label: "y" }], required: true },
    { type: "multi_select", label: "b", options: [{ label: "x" }, { label: "y" }], constraints: { maxSelect: 1 } },
    { type: "text", label: "c", constraints: { minLength: 3, maxLength: 10, pattern: "^[a-z]+$" } },
    { type: "number", label: "d", constraints: { min: 1, max: 5 } },
    { type: "boolean", label: "e" },
  ]);
  const good = { f1: "o1", f2: ["o2"], f3: "abc", f4: 3, f5: true };
  assert.equal(validateFormAnswers(fields, good).ok, true);
  const bad = validateFormAnswers(fields, { f1: "o9", f2: ["o1", "o2"], f3: "ABCD", f4: 9, f5: "si" });
  assert.equal(bad.ok, false);
  assert.equal(bad.errors.length, 5);
  assert.match(bad.errors.find((e) => e.startsWith("f2")), /maxSelect/);
  assert.match(bad.errors.find((e) => e.startsWith("f3")), /pattern/);
  const missing = validateFormAnswers(fields, {});
  assert.equal(missing.ok, false);
  assert.match(missing.errors.find((e) => e.startsWith("f1")), /required/);
  assert.equal(missing.errors.length, 1, "los opcionales ausentes no son error");
  const unknown = validateFormAnswers(fields, { f1: "o1", f9: "x" });
  assert.match(unknown.errors.find((e) => /unknown field/.test(e)), /f9/);
});

test("forms.js: renders deterministas y acotados", () => {
  const { fields } = normalizeFormQuestions(FORM_QUESTIONS);
  const rendered = renderForm(fields);
  assert.equal(rendered, renderForm(fields), "determinista");
  assert.match(rendered, /\[Form — 2 questions\]/);
  const answers = renderFormAnswers(fields, { f1: "o1" });
  assert.match(answers, /\[Form answers\]/);
  assert.match(answers, /f1 \(¿De qué ciudad\?\): Quito/);
  assert.ok(!answers.includes("f2"), "opcional ausente → omitido");
  // Render tolerante: requerido ausente e inválido se marcan.
  const lenient = renderFormAnswers(fields, { f1: "no-existe" });
  assert.match(lenient, /\(no válida\)/);
  const lenient2 = renderFormAnswers([{ ...fields[0] }], {});
  assert.match(lenient2, /\(sin responder\)/);
  // multi_select renderiza labels; boolean yes/no; valor de texto acotado.
  const { fields: multi } = normalizeFormQuestions([
    { type: "multi_select", label: "m", options: [{ label: "x" }, { label: "y" }] },
    { type: "boolean", label: "b" },
    { type: "text", label: "t" },
  ]);
  const out = renderFormAnswers(multi, { f1: ["o1", "o2"], f2: false, f3: "z".repeat(500) });
  assert.match(out, /f1 \(m\): x, y/);
  assert.match(out, /f2 \(b\): no/);
  assert.match(out, new RegExp(`z{${FORM_BOUNDS.maxAnswerValueChars}}…`));
});

test("forms: la capacidad userForms se declara en KIT_CAPABILITIES", () => {
  const caps = kitCapabilities();
  assert.equal(caps.userForms, true);
  assert.equal(caps.askUserFormMenu, true);
});
