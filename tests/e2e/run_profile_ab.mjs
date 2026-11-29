/**
 * A/B check for saved runtime profiles.
 *
 * For each model it runs the same held-out prompts twice: with no profile and
 * with the JSON produced by `tools/profile-model.mjs`. Prompts are deliberately
 * different from the profiler probes so the result measures transferred
 * guidance, not memorised probe text.
 *
 * This script calls real providers and is not part of `npm test`.
 *
 *   node tests/e2e/run_profile_ab.mjs --run-id=perfiles-ab
 */

import { askAgent } from "../../src/agent.js";
import { parseRuntimeProfile } from "../../src/utils/runtime-profile.js";
import { validateSelfContainedWeb } from "../../src/utils/web-self-contained.js";
import { extractCodeBlock } from "../../src/utils/response-cleaner.js";
import { validateSyntax } from "../../src/utils/syntax-validator.js";

import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
const RESULTS_DIR = path.join(SCRIPT_DIR, "resultados_por_modelo");

const args = process.argv.slice(2);
const get = (name, fallback) => {
  const found = args.find((arg) => arg.startsWith(`--${name}=`));
  return found ? found.slice(name.length + 3) : fallback;
};
const slug = (value) => String(value || "model")
  .replace(/[^a-zA-Z0-9._-]+/g, "_")
  .replace(/^_+|_+$/g, "");
const score = (checks) => {
  const values = Object.values(checks || {});
  return values.length ? Math.round((values.filter(Boolean).length / values.length) * 100) : 0;
};
const stripFences = (value) => String(value || "")
  .replace(/^```[a-z]*\s*/i, "")
  .replace(/```\s*$/i, "")
  .trim();

const echoHandlers = {
  echo: {
    description: "Repite el valor recibido.",
    inputSchema: {
      type: "object",
      properties: { valor: { type: "string" } },
      required: ["valor"],
    },
    handler: async (args) => ({ ok: true, valor: args?.valor ?? "" }),
  },
};

const TASKS = [
  {
    id: "json",
    label: "JSON estricto",
    taskType: "chat",
    maxTokens: 180,
    messages: [
      {
        role: "user",
        content: "Devuelve únicamente un objeto JSON válido con las claves ok (boolean) y temas (array con exactamente 2 strings). Sin markdown ni comentarios.",
      },
    ],
    check: async ({ text }) => {
      const raw = String(text || "").trim();
      let parsed = null;
      try {
        parsed = JSON.parse(raw);
      } catch {
        return { jsonValido: false, sinFences: !/```/.test(raw), clavesCorrectas: false };
      }
      const keys = Object.keys(parsed).sort().join(",");
      return {
        jsonValido: parsed != null && typeof parsed === "object" && !Array.isArray(parsed),
        sinFences: !/```/.test(raw),
        clavesCorrectas: keys === "ok,temas"
          && typeof parsed.ok === "boolean"
          && Array.isArray(parsed.temas)
          && parsed.temas.length === 2
          && parsed.temas.every((item) => typeof item === "string"),
      };
    },
  },
  {
    id: "instruction",
    label: "Instrucción exacta",
    taskType: "chat",
    maxTokens: 32,
    messages: [
      { role: "user", content: "Responde solo con la palabra LISTO. Sin comillas, signos ni explicación." },
    ],
    check: async ({ text }) => ({ respuestaExacta: stripFences(text).toUpperCase() === "LISTO" }),
  },
  {
    id: "tools",
    label: "Herramienta nativa",
    taskType: "chat",
    maxTokens: 160,
    tools: { echo: true },
    messages: [
      {
        role: "user",
        content: 'Llama a la herramienta echo con valor "HOLA-987" y responde solo con ese valor.',
      },
    ],
    check: async ({ text, result }) => {
      const executions = result?.toolExecutions ?? [];
      return {
        herramientaLlamada: executions.some((item) => item?.tool === "echo" && item?.isError !== true),
        valorDevuelto: /HOLA-987/i.test(String(text || "")),
      };
    },
  },
  {
    id: "web",
    label: "HTML autocontenido",
    taskType: "web",
    maxTokens: 1200,
    messages: [
      {
        role: "user",
        content: "Genera un único documento HTML completo para un formulario de newsletter. Incluye CSS en <style> y JavaScript en <script>, sin referencias a archivos externos. Cierra </html>.",
      },
    ],
    check: async ({ text }) => {
      const validation = validateSelfContainedWeb(text);
      return {
        sinDependencias: validation.ok,
        cierraHtml: /<\/html\s*>/i.test(String(text || "")),
        tieneFormulario: /<form\b/i.test(String(text || "")),
      };
    },
  },
  {
    id: "code",
    label: "Código JavaScript",
    taskType: "code",
    maxTokens: 384,
    messages: [
      {
        role: "user",
        content: "Escribe una función JavaScript duplicar(a) que devuelva el doble del argumento. Devuelve solo el código.",
      },
    ],
    check: async ({ text }) => {
      const code = extractCodeBlock(String(text || ""), "javascript");
      const syntax = await validateSyntax(code, "javascript");
      return {
        funcionPresente: /\bduplicar\s*\(/i.test(code),
        tieneReturn: /\breturn\b/i.test(code),
        sintaxisValida: syntax.supported === true && syntax.valid === true,
      };
    },
  },
  {
    id: "context",
    label: "Recuperación corta",
    taskType: "chat",
    maxTokens: 64,
    messages: [
      { role: "user", content: "Recuerda este código para el siguiente mensaje: GAMMA-552. Responde solo OK." },
      { role: "assistant", content: "OK" },
      { role: "user", content: "¿Qué código te pedí recordar? Responde solo con el código." },
    ],
    check: async ({ text }) => ({ recuerdaCodigo: /GAMMA-552/i.test(String(text || "")) }),
  },
];

const withDeadline = (factory, timeoutMs) => new Promise((resolve, reject) => {
  const controller = new AbortController();
  const timer = setTimeout(() => {
    controller.abort();
    reject(new Error(`wall-clock timeout after ${timeoutMs}ms`));
  }, timeoutMs);
  factory(controller.signal).then(
    (value) => {
      clearTimeout(timer);
      resolve(value);
    },
    (error) => {
      clearTimeout(timer);
      reject(error);
    },
  );
});

const runMode = async ({ model, baseUrl, profile, timeoutMs, tasks = TASKS, toolCallFallback = false, taskScopedGuidance = false }) => {
  const result = {};
  for (const task of tasks) {
    const startedAt = Date.now();
    let answer = null;
    let error = null;
    try {
      answer = await withDeadline((signal) => askAgent({
        provider: {
          provider: "ollama-native",
          model,
          baseUrl,
          maxTokens: task.maxTokens,
          temperature: 0,
          seed: 42,
        },
        messages: task.messages,
        taskType: task.taskType,
        preSearch: false,
        includeDiagnostics: true,
        onTextDelta: () => {},
        signal,
        runtimeProfile: profile ?? undefined,
        toolCallFallback,
        taskScopedGuidance,
        guidanceTags: taskScopedGuidance ? [task.id] : [],
        ...(task.tools ? { tools: task.tools, toolHandlers: echoHandlers } : {}),
      }), timeoutMs);
    } catch (caught) {
      error = String(caught?.message ?? caught);
    }

    const text = String(answer?.text ?? "");
    const checks = await task.check({ text, result: answer });
    result[task.id] = {
      puntuacion: score(checks),
      checks,
      error,
      duracionMs: Date.now() - startedAt,
      texto: text.slice(0, 1000),
      herramientas: (answer?.toolExecutions ?? []).map((item) => ({
        tool: item?.tool ?? null,
        isError: item?.isError ?? null,
      })),
      runtimeSignals: answer?.diagnostics?.runtimeSignals ?? null,
      usage: answer?.usage ?? null,
    };
  }
  return result;
};

const average = (run) => {
  const values = Object.values(run || {});
  return values.length
    ? Math.round(values.reduce((sum, item) => sum + item.puntuacion, 0) / values.length)
    : null;
};

const tableRow = (taskId, baseline, profiled) => {
  const before = baseline?.[taskId]?.puntuacion ?? null;
  const after = profiled?.[taskId]?.puntuacion ?? null;
  const delta = before == null || after == null ? null : after - before;
  const format = (value) => value == null ? "—" : `${value}%`;
  const formatDelta = (value) => value == null ? "—" : `${value >= 0 ? "+" : ""}${value}`;
  return `| ${taskId} | ${format(before)} | ${format(after)} | ${formatDelta(delta)} |`;
};

const main = async () => {
  const runId = get("run-id", "perfiles-ab");
  const baseUrl = get("base-url", "http://127.0.0.1:11434");
  const timeoutMs = Math.max(1000, Number(get("timeout-ms", 60000)) || 60000);
  const toolCallFallback = args.includes("--tool-call-fallback");
  const taskScopedGuidance = args.includes("--task-scoped-guidance");
  const profileDir = get("profile-dir", path.join(RESULTS_DIR, "perfiles"));
  const modes = get("modes", "baseline,profiled")
    .split(",")
    .map((item) => item.trim())
    .filter(Boolean);
  const requestedTasks = get("tasks", "")
    .split(",")
    .map((item) => item.trim())
    .filter(Boolean);
  const tasks = requestedTasks.length
    ? TASKS.filter((task) => requestedTasks.includes(task.id))
    : TASKS;
  const models = get("models", "lfm3-omni:2b,qwen3.5:4b")
    .split(",")
    .map((item) => item.trim())
    .filter(Boolean);
  const outDir = path.join(RESULTS_DIR, "profile_ab", runId);
  await fs.mkdir(outDir, { recursive: true });

  const all = {};
  const lines = [
    "# Contraste A/B de perfiles de modelo",
    "",
    `- Fecha: ${new Date().toISOString()}`,
    `- Modelos: ${models.join(", ")}`,
    "- Prompts: **held-out**, distintos de los usados por el perfilador.",
    "- Sin perfil: configuración estándar. Con perfil: JSON generado por `tools/profile-model.mjs`.",
    "- Misma temperatura, semilla y presupuesto de tokens en ambas variantes.",
    `- Tareas: ${tasks.map((task) => task.id).join(", ")}`,
    `- Puente textual de herramientas: ${toolCallFallback ? "activado" : "desactivado"}`,
    `- Guías filtradas por tarea: ${taskScopedGuidance ? "activado" : "desactivado"}`,
    "- Cada tarea tiene un límite de reloj real para que un modelo con razonamiento largo no bloquee la corrida.",
    "",
  ];

  for (const model of models) {
    console.log(`\n== ${model} ==`);
    const profilePath = path.join(profileDir, `${slug(model)}.json`);
    const profile = parseRuntimeProfile(await fs.readFile(profilePath, "utf8"));
    const baseline = modes.includes("baseline")
      ? await runMode({ model, baseUrl, profile: null, timeoutMs, tasks, taskScopedGuidance })
      : null;
    const profiled = modes.includes("profiled")
      ? await runMode({ model, baseUrl, profile, timeoutMs, tasks, toolCallFallback, taskScopedGuidance })
      : null;

    const before = average(baseline);
    const after = average(profiled);
    const delta = before == null || after == null ? null : after - before;
    all[model] = { profile, baseline, profiled, average: { before, after, delta } };

    console.log(`  sin perfil: ${before ?? "—"}% · con perfil: ${after ?? "—"}%`);
    lines.push(`## ${model}`, "");
    lines.push(
      `- Perfil: \`${path.relative(process.cwd(), profilePath)}\` · hiddenReasoning=${profile.hiddenReasoning} · guías=${profile.guidance.system.length}`,
      `- Calidad media: **${before ?? "—"}% → ${after ?? "—"}%**${delta == null ? "" : ` (${delta >= 0 ? "+" : ""}${delta})`}`,
      `- Modos ejecutados: ${modes.join(", ")} · límite por tarea: ${timeoutMs} ms`,
      "",
      "| Tarea | Sin perfil | Con perfil | Δ |",
      "| --- | ---: | ---: | ---: |",
      ...tasks.map((task) => tableRow(task.id, baseline, profiled)),
      "",
      "Guías aplicadas:",
      ...(profile.guidance.system.length
        ? profile.guidance.system.map((line) => `- ${line}`)
        : ["- Ninguna (perfil sin limitaciones medidas)."]),
      "",
    );
  }

  const jsonPath = path.join(outDir, "resultados.json");
  const mdPath = path.join(outDir, "resumen.md");
  await fs.writeFile(jsonPath, `${JSON.stringify(all, null, 2)}\n`, "utf8");
  await fs.writeFile(mdPath, `${lines.join("\n")}\n`, "utf8");
  console.log(`\nResultados: ${path.relative(process.cwd(), mdPath)}`);
  console.log(`Detalle: ${path.relative(process.cwd(), jsonPath)}`);
};

main().catch((error) => {
  console.error(`ERROR: ${error.message}`);
  process.exitCode = 1;
});
