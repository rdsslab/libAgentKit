/**
 * One-off comparison: same professional landing-page brief, two local models.
 *
 * Uses the harness (`enhancedAskAgent`) with identical options for every model,
 * records tokens/time via the native Ollama adapter, and writes one HTML file
 * per model plus a metrics file used to build the comparative report.
 *
 * Usage:
 *   node tests/e2e/run_landing_comparison.mjs
 */
import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { enhancedAskAgent } from "../../src/utils/harness-improvements.js";
import { extractCodeBlock } from "../../src/utils/response-cleaner.js";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const OUTPUT_DIR = path.join(REPO_ROOT, "tests/e2e/resultados_por_modelo/landing_comparison");
const METRICS_PATH = path.join(OUTPUT_DIR, "metrics.json");

const BASE_URL = "http://127.0.0.1:11434";
const TIMEOUT_MS = 1_800_000;
const MAX_TOKENS = 6_144;
const CONTEXT_TOKENS = 16_384;

const LANDING_BRIEF = `Crea una landing page de una sola página para "Nodo Sur", estudio de ingeniería de software con sede en Quito que diseña y construye sistemas críticos para empresas de LATAM.

Entrega un único archivo index.html completo (desde <!doctype html> hasta </html>) con HTML, CSS y JavaScript embebidos. Sin frameworks, sin Bootstrap/Tailwind, sin librerías externas, sin fuentes remotas, sin imágenes externas y sin placeholders "lorem ipsum". Usa SVG inline o CSS para cualquier elemento gráfico.

Dirección visual (evita el aspecto SaaS genérico):
- Estilo editorial-técnico: cuadrícula sutil, reglas finas, numeración de secciones en monoespaciado, jerarquía tipográfica agresiva y asimetría controlada.
- Paleta: tinta casi negra #101418, papel cálido #F3F0E8, acento verde ácido #C7F464 y acento terracota #D96C4A. Sin degradados brillantes ni tarjetas redondeadas por defecto.
- El hero debe sentirse como una portada de revista técnica, no como un banner de plantilla: titular grande, subcopia concreta, dos CTA y un panel lateral tipo "estado del sistema" con métricas reales y un diagrama de nodos en SVG.

Contenido obligatorio (redactado en español, con copy específico, no genérico):
1. Header fijo con marca, navegación y CTA "Agendar diagnóstico".
2. Hero con titular, subcopia, CTA primario y secundario, y panel de métricas/diagrama.
3. Franja de confianza con 4 nombres de clientes ficticios en tipografía, no logos de stock.
4. Servicios: 3 bloques numerados 01/02/03 (Arquitectura y backend, Producto digital, Integraciones y datos) con entregables concretos.
5. Proceso: 4 pasos en línea de tiempo con duraciones.
6. Caso de estudio destacado con antes/después y 3 métricas.
7. Testimonio con nombre, cargo y empresa ficticia.
8. Modelos de trabajo (no precios genéricos): "Squad dedicado", "Proyecto cerrado", "Auditoría exprés".
9. CTA final con formulario accesible (nombre, empresa, correo, mensaje) y consentimiento.
10. Footer con contacto, enlaces y nota legal.

Requisitos técnicos y de accesibilidad:
- HTML semántico, meta viewport, lang="es", skip link, etiquetas en todos los campos, aria-label donde haga falta, estados :focus-visible.
- Responsive real de 320px a 1440px con al menos dos media queries.
- Respeta prefers-reduced-motion.
- El JavaScript debe ser mínimo y útil: menú móvil, validación del formulario y año dinámico en el footer; sin animaciones dependientes de librerías.

Devuelve SOLO un bloque de código Markdown con el HTML completo. No escribas explicaciones, títulos ni texto fuera del bloque.`;

const MODELS = [
  { name: "lfm3-omni:2b-q8_0", slug: "lfm3-omni-2b-q8_0", label: "LFM3 Omni 2B (Q8_0)" },
  { name: "qwen3.5:4b", slug: "qwen3-5-4b", label: "Qwen3.5 4B (Q4_K_M)" },
];

const CAPABILITIES = Object.freeze({
  terminal: false,
  web: false,
  mcp: false,
  documents: false,
  artifacts: false,
  filesystem: false,
});

const countMatches = (text, regex) => (String(text).match(regex) || []).length;

function stripFences(text) {
  const value = String(text || "").trim();
  const fence = value.match(/^```[a-z]*\s*\n([\s\S]*?)\n```$/i);
  return fence ? fence[1].trim() : value;
}

function extractHtml(text) {
  return extractCodeBlock(text, "html") || stripFences(text);
}

function analyzeHtml(html) {
  const palette = ["#101418", "#F3F0E8", "#C7F464", "#D96C4A"];
  const externalUrls = (String(html).match(/https?:\/\/[^\s"')<>]+/g) || [])
    .filter((url) => !url.includes("example.com"));
  const checks = {
    doctype: /^\s*<!doctype html>/i.test(html),
    langEs: /<html[^>]*\blang=["']es/i.test(html),
    viewport: /\bname=["']viewport/i.test(html),
    singleH1: countMatches(html, /<h1\b/gi) === 1,
    sections: countMatches(html, /<section\b/gi) >= 6,
    cssVariables: countMatches(html, /--[a-z0-9-]+\s*:/gi) >= 5,
    mediaQueries: countMatches(html, /@media\b/g) >= 2,
    inlineSvg: countMatches(html, /<svg\b/gi) >= 1,
    palette: palette.every((color) => html.toLowerCase().includes(color.toLowerCase())),
    reducedMotion: /prefers-reduced-motion/.test(html),
    numberedServices: /0[123]/.test(html),
    formLabels: countMatches(html, /<label\b/gi) >= 4,
    skipLink: /skip[- ]?link|saltar al contenido/i.test(html),
    focusVisible: /:focus-visible/.test(html),
    ariaLabels: countMatches(html, /\baria-label=/gi) >= 3,
    noExternalUrls: externalUrls.length === 0,
    noLoremIpsum: !/lorem ipsum/i.test(html),
    noFrameworks: !/bootstrap|tailwind|jquery/i.test(html),
    embeddedCss: /<style\b/i.test(html),
    embeddedJs: /<script\b/i.test(html),
  };
  const earned = Object.values(checks).filter(Boolean).length;
  const total = Object.keys(checks).length;

  return {
    bytes: Buffer.byteLength(html, "utf8"),
    lines: html.split("\n").length,
    headings: {
      h1: countMatches(html, /<h1\b/gi),
      h2: countMatches(html, /<h2\b/gi),
      h3: countMatches(html, /<h3\b/gi),
    },
    sections: countMatches(html, /<section\b/gi),
    styleBlocks: countMatches(html, /<style\b/gi),
    scriptBlocks: countMatches(html, /<script\b/gi),
    mediaQueries: countMatches(html, /@media\b/g),
    cssVariables: countMatches(html, /--[a-z0-9-]+\s*:/gi),
    inlineSvg: countMatches(html, /<svg\b/gi),
    formLabels: countMatches(html, /<label\b/gi),
    ariaLabels: countMatches(html, /\baria-label=/gi),
    externalUrls,
    checks,
    objectiveScore: Math.round((earned / total) * 100),
  };
}

function normalizeUsage(usage) {
  const value = usage && typeof usage === "object" ? usage : {};
  const toNumber = (input) => {
    const parsed = Number(input);
    return Number.isFinite(parsed) ? parsed : null;
  };
  return {
    promptTokens: toNumber(value.prompt_tokens),
    completionTokens: toNumber(value.completion_tokens),
    totalTokens: toNumber(value.total_tokens),
    reportedTokensPerSecond: toNumber(value.tokens_per_second),
    providerTimingMs: toNumber(value.timing_ms),
    context: value.context || null,
  };
}

const parseModelFilter = () => {
  const arg = process.argv.find((value) => value.startsWith("--model="));
  return arg ? arg.slice("--model=".length).trim() : null;
};

async function runModel(model) {
  const provider = {
    provider: "ollama-native",
    model: model.name,
    baseUrl: BASE_URL,
    temperature: 0.2,
    top_p: 0.9,
    seed: 42,
    num_predict: MAX_TOKENS,
    num_ctx: CONTEXT_TOKENS,
    think: false,
    keep_alive: "10m",
    timeout: TIMEOUT_MS,
    responseTimeout: TIMEOUT_MS,
  };

  const controller = new AbortController();
  const timer = setTimeout(
    () => controller.abort(new Error(`Landing comparison timeout after ${TIMEOUT_MS}ms`)),
    TIMEOUT_MS + 5_000,
  );
  const startedAt = Date.now();
  const textDeltas = [];
  let result;
  let error = null;
  try {
    result = await enhancedAskAgent({
      provider,
      messages: [{ role: "user", content: LANDING_BRIEF }],
      taskType: "web",
      lenguaje: "html",
      idiomaSystemPrompt: "es",
      autoCorrect: false,
      validarSintaxis: false,
      capabilities: CAPABILITIES,
      preSearch: false,
      decomposeIntoTasks: false,
      // Native Ollama sends response headers immediately only when streaming.
      // Without this, undici's 5-minute headers timeout aborts long generations.
      onTextDelta: (delta) => { textDeltas.push(delta); },
      signal: controller.signal,
    });
  } catch (caught) {
    error = caught instanceof Error ? caught.message : String(caught);
  } finally {
    clearTimeout(timer);
  }
  const wallMs = Date.now() - startedAt;

  const modelDir = path.join(OUTPUT_DIR, model.slug);
  await fs.mkdir(modelDir, { recursive: true });
  await fs.writeFile(path.join(modelDir, "brief.txt"), `${LANDING_BRIEF}\n`);
  await fs.writeFile(path.join(modelDir, "provider.json"), `${JSON.stringify(provider, null, 2)}\n`);
  await fs.writeFile(path.join(modelDir, "response.txt"), `${result?.text || ""}\n`);

  const streamedText = textDeltas.join("");
  if (streamedText) {
    await fs.writeFile(path.join(modelDir, "partial.txt"), `${streamedText}\n`);
  }

  if (error) {
    return {
      model: model.name,
      label: model.label,
      ok: false,
      error,
      wallMs,
      streamedChars: streamedText.length,
      attempts: result?.intentos ?? null,
    };
  }

  const html = extractHtml(result.text);
  await fs.writeFile(path.join(modelDir, "index.html"), `${html.trim()}\n`);

  const usage = normalizeUsage(result.usage);
  const effectiveTokensPerSecond = usage.completionTokens != null && wallMs > 0
    ? Number((usage.completionTokens / (wallMs / 1000)).toFixed(2))
    : null;

  return {
    model: model.name,
    label: model.label,
    ok: true,
    wallMs,
    streamedChars: streamedText.length,
    attempts: result.intentos,
    usage,
    effectiveTokensPerSecond,
    html: analyzeHtml(html),
    diagnostics: {
      taskType: result.diagnosticos?.taskType ?? null,
      intent: result.diagnosticos?.intent ?? null,
      idiomaEfectivo: result.diagnosticos?.idiomaEfectivo ?? null,
      stepDecomposition: result.diagnosticos?.stepDecomposition ?? null,
      mejorasAplicadas: result.mejorasAplicadas ?? [],
      finishReason: result.diagnosticos?.finishReason ?? null,
      answerWasTruncated: Boolean(result.diagnosticos?.respuestaTruncada?.length),
      reparacionesAplicadas: result.diagnosticos?.reparacionesAplicadas ?? [],
    },
    artifacts: {
      html: path.relative(REPO_ROOT, path.join(modelDir, "index.html")),
      response: path.relative(REPO_ROOT, path.join(modelDir, "response.txt")),
      provider: path.relative(REPO_ROOT, path.join(modelDir, "provider.json")),
    },
  };
}

async function main() {
  await fs.mkdir(OUTPUT_DIR, { recursive: true });
  const modelFilter = parseModelFilter();
  const selectedModels = modelFilter
    ? MODELS.filter((model) => model.name === modelFilter || model.slug === modelFilter)
    : MODELS;
  if (!selectedModels.length) {
    throw new Error(`Unknown --model=${modelFilter}. Available: ${MODELS.map((item) => item.name).join(", ")}`);
  }
  let results = [];
  try {
    const previous = JSON.parse(await fs.readFile(METRICS_PATH, "utf8"));
    results = Array.isArray(previous.results)
      ? previous.results.filter((item) => !selectedModels.some((model) => model.name === item.model))
      : [];
  } catch {
    results = [];
  }
  for (const model of selectedModels) {
    process.stdout.write(`Generando landing page con ${model.name}...\n`);
    const result = await runModel(model);
    results.push(result);
    process.stdout.write(
      result.ok
        ? `  listo: ${result.wallMs} ms, ${result.usage.totalTokens ?? "?"} tokens, score ${result.html.objectiveScore}/100\n`
        : `  error: ${result.error}\n`,
    );
  }
  results.sort((a, b) => (
    MODELS.findIndex((model) => model.name === a.model)
    - MODELS.findIndex((model) => model.name === b.model)
  ));
  await fs.writeFile(
    METRICS_PATH,
    `${JSON.stringify({
      date: new Date().toISOString(),
      conditions: {
        brief: "identical for both models",
        providerAdapter: "ollama-native",
        baseUrl: BASE_URL,
        temperature: 0.2,
        topP: 0.9,
        seed: 42,
        maxTokens: MAX_TOKENS,
        contextTokens: CONTEXT_TOKENS,
        think: false,
        streaming: true,
        decomposition: "disabled",
        webSearch: "disabled",
        autoCorrect: "disabled",
      },
      results,
    }, null, 2)}\n`,
  );
  process.stdout.write(`Métricas: ${path.relative(REPO_ROOT, METRICS_PATH)}\n`);
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
