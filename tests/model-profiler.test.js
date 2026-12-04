import { test } from "node:test";
import assert from "node:assert/strict";

import { askAgent } from "../src/agent.js";
import { registerAIProviderAdapter } from "../src/ia.js";
import {
  DEFAULT_MODEL_PROBES,
  MODEL_PROBES,
  enhancedAskAgent,
  parseRuntimeProfile,
  profileModel,
  resolveRuntimeDefaults,
  resolveRuntimeGuidance,
  resolveWebStrategy,
} from "../src/index.js";

const provider = { provider: "profiler-fixture", model: "fixture:alpha" };

const scriptedAsk = async ({ messages, onThinking, onTextDelta }) => {
  const last = String(messages.at(-1)?.content ?? "");
  onTextDelta?.("visible ");
  if (/sky blue/i.test(last)) {
    onThinking?.("hidden reasoning");
    return { text: "Light scatters.", toolExecutions: [] };
  }
  if (/exactly two keys/i.test(last)) {
    return { text: '```json\n{"summary":"ok","confidence":0.9}\n```', toolExecutions: [] };
  }
  if (/exactly the word READY/i.test(last)) return { text: "READY", toolExecutions: [] };
  if (/echo tool/i.test(last)) {
    return { text: "PROBE-EXACTLY", toolExecutions: [{ tool: "echo", ok: true }] };
  }
  if (/self-contained HTML/i.test(last)) {
    return {
      text: "<!doctype html><html><body><form></form><style></style><script></script></body></html>",
      toolExecutions: [],
    };
  }
  if (/isValidEmail/i.test(last)) {
    return { text: "```js\nfunction isValidEmail(email) { return true; }\n```", toolExecutions: [] };
  }
  if (/What code did I ask you to remember/i.test(last)) {
    return { text: "ALFA-731", toolExecutions: [] };
  }
  throw new Error(`Unexpected probe prompt: ${last}`);
};

test("model-profiler: ejecuta las sondas y genera un perfil cargable", async () => {
  const events = [];
  const profilesSeen = [];
  const result = await profileModel({
    provider,
    askFn: (options) => {
      profilesSeen.push(options.runtimeProfile ?? null);
      return scriptedAsk(options);
    },
    onProgress: (event) => events.push(event.id),
  });

  assert.deepEqual(events, [...DEFAULT_MODEL_PROBES]);
  assert.equal(profilesSeen[0], null);
  assert.equal(profilesSeen.at(-1)?.hiddenReasoning, true);
  assert.equal(result.schemaVersion, 1);
  assert.equal(result.source, "probe");
  assert.equal(result.hiddenReasoning, true);
  assert.equal(result.reasoning.mode, "hidden");
  assert.equal(result.tools.nativeToolCall, true);
  assert.equal(result.output.strictJson, true);
  assert.equal(result.output.exactFormat, true);
  assert.equal(result.output.selfContainedWeb, true);
  assert.equal(result.output.completeCode, true);
  assert.equal(result.context.shortRangeRecall, true);
  assert.equal(result.streaming.observedDeltas, true);
  assert.ok(result.guidance.system.some((line) => /non-reasoning tasks/i.test(line)));
  assert.ok(result.guidance.byTaskType.chat.some((line) => /non-reasoning tasks/i.test(line)));

  const loaded = parseRuntimeProfile(JSON.stringify(result));
  assert.deepEqual(loaded.guidance.system, result.guidance.system);
  assert.equal(resolveRuntimeDefaults(loaded, "code").reasoning, false);
  assert.equal(resolveRuntimeDefaults(loaded, "reasoning").reasoning, true);
});

test("model-profiler: una sonda fallida se registra sin abortar el perfil", async () => {
  const result = await profileModel({
    provider,
    probes: ["json", "context"],
    askFn: async ({ messages }) => {
      if (/exactly two keys/i.test(String(messages.at(-1)?.content ?? ""))) {
        throw new Error("probe failed");
      }
      return { text: "ALFA-731", toolExecutions: [] };
    },
  });

  assert.equal(result.measurements.json.ok, false);
  assert.match(result.measurements.json.error, /probe failed/);
  assert.equal(result.output.strictJson, null);
  assert.equal(result.context.shortRangeRecall, true);
  assert.equal(result.confidence.overall, "partial");
});

test("model-profiler: las sondas conocidas son explícitas y acotadas", () => {
  assert.equal(MODEL_PROBES.reasoning.maxTokens, 96);
  assert.equal(MODEL_PROBES.tools.options.tools.echo, true);
  assert.ok(MODEL_PROBES.web.maxTokens <= 1024);
});

test("askAgent: las guías del perfil se añaden al system sin duplicarlo", async () => {
  let captured = null;
  let counter = 0;
  const name = `guidance-fixture-${counter++}`;
  registerAIProviderAdapter(name, () => ({
    run: async ({ prompts }) => {
      captured = prompts;
      return { text: "ok" };
    },
  }));
  const profile = parseRuntimeProfile({
    source: "probe",
    hiddenReasoning: false,
    guidance: { system: ["REGLA DEL PERFIL"] },
  });

  await askAgent({
    provider: { provider: name, model: "fake" },
    system: "BASE",
    messages: [{ role: "user", content: "hola" }],
    runtimeProfile: profile,
  });

  const system = captured.find((message) => message.role === "system")?.content ?? "";
  assert.match(system, /BASE\n\nREGLA DEL PERFIL/);
});

test("runtime-profile: guías filtradas por tarea sin borrar el perfil por defecto", () => {
  const profile = parseRuntimeProfile({
    source: "probe",
    hiddenReasoning: false,
    guidance: {
      system: ["REGLA TOOLS", "REGLA WEB", "REGLA SIN ETIQUETA"],
      byTaskType: { tools: ["REGLA TOOLS"], web: ["REGLA WEB"] },
      suffix: "SUFIJO",
    },
  });

  assert.deepEqual(resolveRuntimeGuidance(profile).system, [
    "REGLA TOOLS", "REGLA WEB", "REGLA SIN ETIQUETA",
  ]);
  assert.deepEqual(resolveRuntimeGuidance(profile, { taskScoped: true, taskType: "tools" }).system, ["REGLA TOOLS"]);
  assert.deepEqual(resolveRuntimeGuidance(profile, { taskScoped: true, tags: ["web"] }).system, ["REGLA WEB"]);
  assert.deepEqual(
    resolveRuntimeGuidance(profile, { taskScoped: true, taskType: "desconocida" }).system,
    [],
  );
  assert.equal(resolveRuntimeGuidance(profile, { taskScoped: true, taskType: "tools" }).suffix, "SUFIJO");

  // v0.8.1: las etiquetas viajan indexadas con las líneas (`lineTags`); el
  // re-parsing de frases por familia de modelo ya no existe.
  const tagged = parseRuntimeProfile({
    source: "probe",
    hiddenReasoning: false,
    guidance: {
      system: ["Call a provided tool directly when needed.", "For web pages, return one complete self-contained HTML document."],
      lineTags: [["tools"], ["web", "html", "css", "web-js"]],
    },
  });
  assert.deepEqual(resolveRuntimeGuidance(tagged, { taskScoped: true, taskType: "tools" }).system, [
    "Call a provided tool directly when needed.",
  ]);
  assert.deepEqual(resolveRuntimeGuidance(tagged, { taskScoped: true, tags: ["web"] }).system, [
    "For web pages, return one complete self-contained HTML document.",
  ]);
});

test("askAgent: taskScopedGuidance inyecta solo la guía de la tarea", async () => {
  let captured = null;
  registerAIProviderAdapter("scoped-guidance-fixture", () => ({
    run: async ({ prompts }) => {
      captured = prompts;
      return { text: "ok" };
    },
  }));
  const profile = parseRuntimeProfile({
    source: "probe",
    hiddenReasoning: false,
    guidance: {
      system: ["REGLA JSON", "REGLA WEB", "REGLA CODIGO"],
      byTaskType: {
        json: ["REGLA JSON"],
        web: ["REGLA WEB"],
        "web-js": ["REGLA WEB"],
        code: ["REGLA CODIGO"],
      },
    },
  });
  assert.deepEqual(
    resolveRuntimeGuidance(profile, { taskScoped: true, taskType: "code" }).system,
    ["REGLA CODIGO"],
  );
  const options = {
    provider: { provider: "scoped-guidance-fixture", model: "fake" },
    messages: [{ role: "user", content: "hola" }],
    runtimeProfile: profile,
    guidanceTags: ["json"],
    taskScopedGuidance: true,
  };

  await askAgent(options);
  const scoped = captured.find((message) => message.role === "system")?.content ?? "";
  assert.match(scoped, /REGLA JSON/);
  assert.doesNotMatch(scoped, /REGLA WEB/);

  await askAgent({ ...options, taskScopedGuidance: false });
  const all = captured.find((message) => message.role === "system")?.content ?? "";
  assert.match(all, /REGLA JSON[\s\S]*REGLA WEB/);
});

test("runtime-profile: resolveWebStrategy usa mediciones y respeta perfiles por defecto", () => {
  const noop = resolveWebStrategy({
    source: "adapter",
    hiddenReasoning: null,
    measurements: { web: { durationMs: 999999, closedDocument: false, selfContained: false } },
  });
  assert.equal(noop.generation, "single");
  assert.equal(noop.continueWebTruncation, false);
  assert.equal(noop.source, "default");

  const fast = resolveWebStrategy(parseRuntimeProfile({
    source: "probe",
    hiddenReasoning: false,
    measurements: { web: { durationMs: 74311, closedDocument: false, selfContained: true } },
  }));
  assert.equal(fast.generation, "single");
  assert.equal(fast.continueWebTruncation, true);
  assert.equal(fast.requireSelfContained, false);

  const slow = resolveWebStrategy(parseRuntimeProfile({
    source: "probe",
    hiddenReasoning: true,
    measurements: { web: { durationMs: 197203, closedDocument: false, selfContained: true } },
  }));
  assert.equal(slow.generation, "per-file");
  assert.equal(slow.measuredDurationMs, 197203);
  assert.equal(slow.maxTokensPerFile, 768);
  assert.equal(slow.timeoutMsPerFile, 300000);
  assert.equal(slow.continueWebTruncation, true);

  const threshold = resolveWebStrategy(parseRuntimeProfile({
    source: "probe",
    hiddenReasoning: false,
    measurements: { web: { durationMs: 74311, closedDocument: false, selfContained: true } },
  }), { maxDurationMs: 50000 });
  assert.equal(threshold.generation, "per-file");
});

test("enhancedAskAgent: profileWebStrategy es opt-in y se registra en diagnósticos", async () => {
  const html = "<!doctype html><html><head><style>body{color:red}</style></head><body>ok</body></html>";
  registerAIProviderAdapter("web-strategy-fixture", () => ({ run: async () => ({ text: html }) }));
  const profile = parseRuntimeProfile({
    source: "probe",
    hiddenReasoning: false,
    measurements: { web: { durationMs: 197203, closedDocument: false, selfContained: false } },
  });
  const base = {
    provider: { provider: "web-strategy-fixture", model: "fake" },
    messages: [{ role: "user", content: "una web" }],
    taskType: "web",
    runtimeProfile: profile,
  };

  const withoutFlag = await enhancedAskAgent(base);
  assert.equal(withoutFlag.diagnostics.webStrategy, undefined);
  assert.equal(withoutFlag.selfContained, undefined);

  const withFlag = await enhancedAskAgent({ ...base, profileWebStrategy: true });
  assert.equal(withFlag.webStrategy.generation, "per-file");
  assert.equal(withFlag.diagnostics.webStrategy.generation, "per-file");
  assert.ok(withFlag.appliedImprovements.includes("web_strategy:per-file"));
  assert.equal(withFlag.selfContained.ok, true);
});

test("askAgent: toolCallFallback ejecuta una llamada textual sin cambiar el baseline", async () => {
  let captured = null;
  registerAIProviderAdapter("text-tool-fallback-fixture", () => ({
    run: async ({ prompts }) => {
      captured = prompts;
      return { text: 'TOOL_CALL:eco:{"texto":"hola"}' };
    },
  }));
  const runtimeProfile = parseRuntimeProfile({
    source: "probe",
    hiddenReasoning: false,
    tools: { nativeToolCall: false, confidence: "high" },
  });
  const toolHandlers = {
    eco: {
      description: "Repite el texto recibido.",
      inputSchema: {
        type: "object",
        properties: { texto: { type: "string" } },
        required: ["texto"],
      },
      handler: async (args) => ({ ok: true, text: args.texto }),
    },
  };
  const options = {
    provider: { provider: "text-tool-fallback-fixture", model: "fake" },
    messages: [{ role: "user", content: "usa la herramienta eco" }],
    tools: { eco: true },
    toolHandlers,
    runtimeProfile,
  };

  const baseline = await askAgent(options);
  assert.equal(baseline.text, 'TOOL_CALL:eco:{"texto":"hola"}');
  assert.equal(baseline.toolExecutions.length, 0);

  const result = await askAgent({ ...options, toolCallFallback: true });
  assert.equal(result.text, "hola");
  assert.deepEqual(result.toolExecutions.map((execution) => execution.tool), ["eco"]);
  assert.equal(result.toolExecutions[0].viaTextFallback, true);
  assert.equal(result.textToolFallback.used, true);

  const system = captured.find((message) => message.role === "system")?.content ?? "";
  assert.match(system, /TOOL_CALL:<tool>:<json arguments>/);

  registerAIProviderAdapter("text-tool-fallback-tolerant-fixture", () => ({
    run: async () => ({ text: "TOOL_CALL:<eco>:HOLA-TOLERANTE" }),
  }));
  const tolerant = await askAgent({
    ...options,
    provider: { provider: "text-tool-fallback-tolerant-fixture", model: "fake" },
    toolCallFallback: true,
  });
  assert.equal(tolerant.text, "HOLA-TOLERANTE");
  assert.equal(tolerant.toolExecutions[0].tool, "eco");
  assert.equal(tolerant.toolExecutions[0].viaTextFallback, true);
});
