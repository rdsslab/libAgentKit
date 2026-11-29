/**
 * Helpers compartidos entre el runner E2E y sus tests unitarios.
 *
 * Vivir en `tests/` (y no en `src/`) es intencionado: son reglas de puntuación
 * del harness, no del proveedor.
 */
import { extractCodeBlocks } from "../../src/utils/response-cleaner.js";
import { countFenceLines } from "../../src/utils/response-repair.js";

export const sanitizeToolName = (value) => String(value || "")
  .trim()
  .toLowerCase()
  .replace(/[^a-z0-9_]+/g, "_")
  .replace(/^_+|_+$/g, "");

const JS_KEYS = ["js", "javascript", "node", "mjs", "cjs"];
const HTML_KEYS = ["html", "htm"];

export const normalizeBlockKey = (language) => {
  const key = String(language || "").toLowerCase().trim();
  if (JS_KEYS.includes(key)) return "js";
  if (HTML_KEYS.includes(key)) return "html";
  return key || null;
};

/**
 * Extrae el bloque del idioma pedido aceptando alias (`js`, `javascript`, ...).
 * Nunca devuelve un bloque etiquetado con otro idioma: eso hacía que P05
 * puntuara HTML como JavaScript. Sin cercos, el texto plano se acepta porque
 * muchos prompts piden «solo el código».
 */
export const firstBlock = (text, language) => {
  const blocks = extractCodeBlocks(text);
  const target = normalizeBlockKey(language);
  const match = blocks.find((block) => normalizeBlockKey(block.language) === target);
  if (match?.code) return match.code;
  if (blocks.length) return "";
  return String(text || "").trim();
};

/**
 * Agrupa bloques por clave canónica (`html`, `css`, `js`) para que un bloque
 * etiquetado como `javascript` no se cuente como ausente.
 */
export const blocksByLanguage = (text) => {
  const byLanguage = {};
  for (const block of extractCodeBlocks(text)) {
    const key = normalizeBlockKey(block.language);
    if (key && !byLanguage[key]) byLanguage[key] = block.code;
  }
  if (!byLanguage.html) {
    const html = String(text || "").match(/<!DOCTYPE[\s\S]*?<\/html>/i);
    if (html) byLanguage.html = html[0];
  }
  return byLanguage;
};

const LANDING_FILES = ["html", "css", "js"];

/** Archivos que faltan tras contar también los assets incrustados en el HTML. */
export const missingBlockLanguages = (text, { embedded = {} } = {}) => {
  const bloques = blocksByLanguage(text);
  return LANDING_FILES.filter((key) => !bloques[key] && !embedded[key]);
};

const captureEmbedded = (html, openTag, closeTag) => {
  const source = String(html || "");
  const apertura = openTag.exec(source);
  if (!apertura) return { code: "", truncado: false };
  const inicio = apertura.index + apertura[0].length;
  const cierre = new RegExp(closeTag, "i").exec(source.slice(inicio));
  const truncado = !cierre;
  const fin = truncado ? source.length : inicio + cierre.index;
  return { code: source.slice(inicio, fin).trim(), truncado };
};

/**
 * Extrae CSS/JS incrustados para puntuar el contenido aunque no estén separados.
 * Un `<script>` sin cierre también se rescata: el modelo se cortó, pero el
 * material generado existe y debe evaluarse con la señal de truncamiento.
 */
export const extractEmbeddedAssets = (html = "") => {
  const css = captureEmbedded(html, /<style\b[^>]*>/i, "</style\\s*>");
  const js = captureEmbedded(html, /<script(?![^>]*\bsrc=)[^>]*>/i, "</script\\s*>");
  return {
    css: css.code,
    js: js.code,
    cssTruncado: css.truncado,
    jsTruncado: js.truncado,
  };
};

/**
 * Decide si un corte merece un segundo intento con más techo. Solo el primero,
 * solo con señales y solo si el techo puede crecer: evita bucles y mantiene el
 * coste acotado. Se devuelve el presupuesto siguiente o `null`.
 */
export const debeReintentarPorTruncamiento = ({
  habilitado = false,
  intento = 0,
  senales = [],
  maxTokens = 0,
  tope = 8192,
  mode = "retry",
  maxContinuationTokens = null,
} = {}) => {
  if (!habilitado || intento !== 0 || !senales.length) return null;
  if (mode === "continue" || mode === "continue-web") {
    const presupuesto = Number(maxContinuationTokens ?? maxTokens);
    if (!Number.isFinite(presupuesto) || presupuesto <= 0) return null;
    return Math.min(presupuesto, tope);
  }
  const siguiente = Math.min(Number(maxTokens) * 2, tope);
  return Number.isFinite(siguiente) && siguiente > maxTokens ? siguiente : null;
};

const countChar = (text, char) => (String(text || "").match(new RegExp(`\\${char}`, "g")) || []).length;

/** Los literales y comentarios no cuentan para el balance de envolventes. */
const stripLiteralsAndComments = (code) => String(code || "")
  .replace(/`(?:\\.|[^`\\])*`/g, "''")
  .replace(/(["'])(?:\\.|(?!\1)[^\\])*\1/g, "''")
  .replace(/\/\*[\s\S]*?\*\//g, "")
  .replace(/\/\/[^\r\n]*/g, "")
  .replace(/<!--[\s\S]*?-->/g, "");

const balanced = (text, open, close) => {
  const clean = stripLiteralsAndComments(text);
  return countChar(clean, open) === countChar(clean, close);
};

/**
 * Heurística estructural de completitud: un bloque cerrado es mejor que uno
 * cortado a mitad. No conoce dominios; solo mira marcadores del propio formato.
 */
export const isCompleteBlock = (key, code) => {
  if (!code || !code.trim()) return false;
  if (key === "html") return /<html\b/i.test(code) && /<\/html\s*>/i.test(code);
  if (key === "css") return balanced(code, "{", "}");
  if (key === "js") {
    return balanced(code, "{", "}") && balanced(code, "(", ")") && balanced(code, "[", "]");
  }
  return true;
};

/**
 * Combina respuestas parciales: gana el primer bloque válido de cada idioma,
 * pero un reintento completo sustituye a un bloque truncado anterior.
 */
export const mergeBlocks = (...texts) => {
  const merged = {};
  for (const text of texts) {
    for (const [key, code] of Object.entries(blocksByLanguage(text))) {
      if (!code) continue;
      if (!merged[key] || (!isCompleteBlock(key, merged[key]) && isCompleteBlock(key, code))) {
        merged[key] = code;
      }
    }
  }
  return merged;
};

/**
 * Contrato de la suite `web-complex`: etiqueta de bloque -> nombre de archivo.
 * Las etiquetas solo usan `[A-Za-z0-9-]` para que `extractCodeBlocks()` las
 * acepte; el nombre real se declara además en la primera línea del bloque.
 */
export const MULTIPAGE_BLOCKS = Object.freeze({
  "html-index": "index.html",
  "html-servicios": "servicios.html",
  "html-precios": "precios.html",
  "html-contacto": "contacto.html",
  css: "style.css",
  js: "script.js",
});

const PATH_COMMENTS = [
  [/^\s*<!--\s*([\w.-]+\.(?:html|css|js))\s*-->/i, 1],
  [/^\s*\/\*\s*([\w.-]+\.(?:html|css|js))\s*\*\//i, 1],
  [/^\s*\/\/\s*([\w.-]+\.(?:html|css|js))\s*$/i, 1],
];

const pathFromBlock = (block) => {
  const tag = String(block.language || "").toLowerCase().trim();
  if (MULTIPAGE_BLOCKS[tag]) return MULTIPAGE_BLOCKS[tag];
  if (/^[\w.-]+\.(?:html|css|js)$/i.test(tag)) return tag;
  const firstLine = String(block.code || "").split(/\r?\n/, 1)[0];
  for (const [pattern, group] of PATH_COMMENTS) {
    const match = firstLine.match(pattern);
    if (match) return match[group];
  }
  return null;
};

const stripPathComment = (code) => String(code || "")
  .replace(/^\s*<!--\s*[\w.-]+\.(?:html|css|js)\s*-->\s*\r?\n?/i, "")
  .replace(/^\s*\/\*\s*[\w.-]+\.(?:html|css|js)\s*\*\/\s*\r?\n?/i, "")
  .replace(/^\s*\/\/\s*[\w.-]+\.(?:html|css|js)\s*\r?\n?/i, "")
  .trim();

/**
 * Agrupa bloques por nombre de archivo (no por idioma). Varios bloques `html-*`
 * dejan de colapsar en una sola clave `html`. El primer bloque válido gana.
 */
export const blocksByPath = (text) => {
  const byPath = {};
  for (const block of extractCodeBlocks(text)) {
    const filePath = pathFromBlock(block);
    if (filePath && !byPath[filePath]) byPath[filePath] = stripPathComment(block.code);
  }
  return byPath;
};

/** Archivos del contrato multipágina que no aparecieron en la respuesta. */
export const missingBlockPaths = (text) => Object.values(MULTIPAGE_BLOCKS)
  .filter((filePath) => !blocksByPath(text)[filePath]);

/** Etiqueta de bloque que el modelo debe usar para un archivo dado. */
export const blockTagForPath = (filePath) => Object.keys(MULTIPAGE_BLOCKS)
  .find((tag) => MULTIPAGE_BLOCKS[tag] === filePath) || null;

/** Combina respuestas parciales por nombre de archivo; un reintento completo gana. */
export const mergePathBlocks = (...texts) => {
  const merged = {};
  for (const text of texts) {
    for (const [filePath, code] of Object.entries(blocksByPath(text))) {
      if (!code) continue;
      const key = filePath.endsWith(".css") ? "css" : filePath.endsWith(".js") ? "js" : "html";
      if (!merged[filePath] || (!isCompleteBlock(key, merged[filePath]) && isCompleteBlock(key, code))) {
        merged[filePath] = code;
      }
    }
  }
  return merged;
};

/** Número de líneas de cerco: par = bloques cerrados, impar = truncado. */
export const fenceBalance = (text) => countFenceLines(text);

const coincideExtension = (filePath, language) => {
  const tag = String(language || "").toLowerCase().trim();
  if (filePath.endsWith(".css")) return /(^|-)css/.test(tag) || tag === filePath.replace(/\.css$/, "");
  if (filePath.endsWith(".js")) return /^(js|javascript|mjs|node|cjs)$/.test(tag) || /js$/.test(tag);
  return /^(html|htm|html-[\w-]+)$/.test(tag) || /^[\w-]*html[\w-]*$/.test(tag);
};

/**
 * Extrae el bloque completo de una respuesta de **un solo archivo**. Primero
 * exige el nombre exacto; si el modelo usó una etiqueta genérica (`html`,
 * `javascript`), acepta el primer bloque cerrado del tipo correcto. Nunca
 * devuelve código de un fence sin cerrar.
 */
export const blockForPath = (text, filePath) => {
  const exacto = blocksByPath(text)[filePath];
  if (exacto) return { code: exacto, completo: true, fuente: "path" };
  for (const block of extractCodeBlocks(text)) {
    if (block.code && coincideExtension(filePath, block.language)) {
      return { code: stripPathComment(block.code), completo: true, fuente: "tipo" };
    }
  }
  return { code: null, completo: false, fuente: null };
};

/** Mediana de una muestra numérica (promedio de los dos centrales si es par). */
export const median = (values) => {
  const ordenados = [...values].sort((left, right) => left - right);
  const mitad = Math.floor(ordenados.length / 2);
  return ordenados.length % 2
    ? ordenados[mitad]
    : (ordenados[mitad - 1] + ordenados[mitad]) / 2;
};

const isPlainObject = (value) => value !== null
  && typeof value === "object"
  && !Array.isArray(value);

/**
 * Agrega N repeticiones de una misma celda: mediana para números, mayoría para
 * booleanos y moda para cadenas (en empate gana la repetición más reciente).
 * Los objetos se reducen campo a campo; los artefactos (arrays) se toman de la
 * última corrida. `rangos` y `valoresCrudos` conservan la varianza observada.
 */
export const aggregateRuns = (runs) => {
  const items = (Array.isArray(runs) ? runs : [runs]).filter(isPlainObject);
  if (!items.length) return null;
  const rangos = {};
  const valoresCrudos = {};

  const reducir = (values, ruta) => {
    const presentes = values.filter((value) => value !== undefined && value !== null);
    if (!presentes.length) return null;
    if (presentes.every(isPlainObject)) {
      const keys = new Set(presentes.flatMap((value) => Object.keys(value)));
      return Object.fromEntries([...keys].map((key) => [
        key,
        reducir(presentes.map((value) => value[key]), ruta ? `${ruta}.${key}` : key),
      ]));
    }
    if (presentes.every((value) => typeof value === "number" && Number.isFinite(value))) {
      if (ruta) {
        valoresCrudos[ruta] = presentes;
        rangos[ruta] = { min: Math.min(...presentes), max: Math.max(...presentes) };
      }
      return median(presentes);
    }
    if (presentes.every((value) => typeof value === "boolean")) {
      if (ruta) valoresCrudos[ruta] = presentes;
      return presentes.filter(Boolean).length * 2 >= presentes.length;
    }
    if (presentes.every((value) => typeof value === "string")) {
      const recuento = new Map();
      for (const [indice, value] of presentes.entries()) {
        const anterior = recuento.get(value) || { n: 0, indice };
        recuento.set(value, { n: anterior.n + 1, indice });
      }
      return [...recuento.entries()]
        .sort((left, right) => right[1].n - left[1].n || right[1].indice - left[1].indice)[0][0];
    }
    return presentes[presentes.length - 1];
  };

  const resultado = { repeticiones: items.length };
  const keys = new Set(items.flatMap((item) => Object.keys(item)));
  for (const key of keys) resultado[key] = reducir(items.map((item) => item[key]), key);
  resultado.rangos = rangos;
  resultado.valoresCrudos = valoresCrudos;
  return resultado;
};
