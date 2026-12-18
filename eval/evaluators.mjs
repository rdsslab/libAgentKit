/**
 * Deterministic evaluators for the corpus (v2 §10): they check the envelope
 * against declarative expectations. They never call a model to judge, and
 * they never count a lexical match as factual verification — a `match` here
 * is a contract check on the harness mechanics, not a truth evaluation.
 */

/** Texto observable del envelope: bloques `text` + contenido inline de artefactos. */
function observableText(envelope) {
  return envelope.content
    .map((block) => {
      if (block.type === "text") return block.text ?? "";
      if (block.type === "artifact" && block.transfer?.mode === "inline" && typeof block.content === "string") {
        return Buffer.from(block.content, "base64").toString("utf8");
      }
      return "";
    })
    .join("\n");
}

/**
 * Compila un patrón de los corpus tolerando los marcadores que la gente escribe
 * por costumbre: `(?i)` al principio se traduce a la flag `i` de JS (que no
 * admite grupos inline) y un patrón inválido devuelve un fallo legible en vez de
 * tumbar la corrida con una excepción.
 */
function compilePattern(pattern, baseFlags = "s") {
  let source = String(pattern);
  let flags = baseFlags;
  const leading = source.match(/^\(\?([ims]+)\)/);
  if (leading) {
    flags += leading[1];
    source = source.slice(leading[0].length);
  }
  try {
    return { regex: new RegExp(source, [...new Set(flags)].join("")) };
  } catch (error) {
    return { error: `patrón inválido /${pattern}/: ${String(error?.message ?? error).slice(0, 120)}` };
  }
}

export const CHECKS = {
  status(envelope, expected) {
    const ok = Array.isArray(expected) ? expected.includes(envelope.status) : envelope.status === expected;
    return ok ? null : `status ${envelope.status} != ${Array.isArray(expected) ? expected.join("|") : expected}`;
  },
  contentTextMatches(envelope, patterns) {
    const text = envelope.content.filter((b) => b.type === "text").map((b) => b.text).join("\n");
    for (const pattern of patterns) {
      const compiled = compilePattern(pattern);
      if (compiled.error) return compiled.error;
      if (!compiled.regex.test(text)) return `text does not match /${pattern}/`;
    }
    return null;
  },
  contentTextNotMatches(envelope, patterns) {
    const text = envelope.content.filter((b) => b.type === "text").map((b) => b.text).join("\n");
    for (const pattern of patterns) {
      const compiled = compilePattern(pattern);
      if (compiled.error) return compiled.error;
      if (compiled.regex.test(text)) return `text must NOT match /${pattern}/`;
    }
    return null;
  },
  toolCalls(envelope, expected) {
    for (const want of expected) {
      const found = envelope.toolExecutions.find((t) => t.tool === want.tool);
      if (!found) return `expected tool ${want.tool} to run`;
      if (want.ok !== undefined && found.ok !== want.ok) return `tool ${want.tool} ok=${found.ok}, expected ${want.ok}`;
      if (want.code && found.error?.code !== want.code) return `tool ${want.tool} error ${found.error?.code}, expected ${want.code}`;
    }
    return null;
  },
  jsonBlocks(envelope, expected) {
    const count = envelope.content.filter((b) => b.type === "json").length;
    return count === expected ? null : `json blocks ${count} != ${expected}`;
  },
  jsonValueMatches(envelope, expected) {
    const blocks = envelope.content.filter((b) => b.type === "json");
    for (const [key, value] of Object.entries(expected)) {
      const hit = blocks.some((b) => b.value?.[key] === value);
      if (!hit) return `no json block with ${key} === ${JSON.stringify(value)}`;
    }
    return null;
  },
  warningCodes(envelope, expected) {
    for (const code of expected) {
      if (!envelope.warnings.some((w) => w.code === code)) return `missing warning ${code}`;
    }
    return null;
  },
  noWarningCodes(envelope, forbidden) {
    for (const code of forbidden) {
      if (envelope.warnings.some((w) => w.code === code)) return `unexpected warning ${code}`;
    }
    return null;
  },
  questionText(envelope, expected) {
    const question = envelope.content.find((b) => b.type === "question");
    if (!question) return "no question block";
    return question.text === expected ? null : `question "${question.text}" != "${expected}"`;
  },
  // Issue #31: forma del bloque question v2 (formulario auto-descriptivo).
  // expected: [{ id?, type?, labelIncludes?, options? [labels] }] — se
  // comprueban los campos indicados, en orden.
  formFields(envelope, expected) {
    const question = envelope.content.find((b) => b.type === "question");
    if (!question) return "no question block";
    if (!Array.isArray(question.fields)) return "no form fields in the question block (v2)";
    if (question.formVersion !== 2) return `formVersion ${question.formVersion} != 2`;
    if (question.fields.length !== expected.length) return `form has ${question.fields.length} fields, expected ${expected.length}`;
    for (let i = 0; i < expected.length; i += 1) {
      const want = expected[i];
      const got = question.fields[i];
      if (want.id && got.id !== want.id) return `field ${i + 1} id "${got.id}" != "${want.id}"`;
      if (want.type && got.type !== want.type) return `field ${i + 1} type "${got.type}" != "${want.type}"`;
      if (want.labelIncludes && !String(got.label).includes(want.labelIncludes)) return `field ${i + 1} label "${got.label}" does not include "${want.labelIncludes}"`;
      if (want.options) {
        const labels = (got.options ?? []).map((o) => o.label);
        for (const opt of want.options) {
          if (!labels.includes(opt)) return `field ${i + 1} options ${JSON.stringify(labels)} missing "${opt}"`;
        }
      }
    }
    return null;
  },
  inReplyToUserTurn(envelope, expected, context) {
    if (!expected) return null;
    // §11.1: the assistant references the user message that triggered it.
    const actual = envelope.inReplyTo ?? envelope.inReplyToMessageId;
    return actual === context?.turnMessageId
      ? null
      : `inReplyTo ${actual} != user turn ${context?.turnMessageId}`;
  },
  promptIncludes(_envelope, patterns, context) {
    if (!patterns) return null;
    const promptText = context?.lastPromptAllText ?? "";
    for (const pattern of patterns) {
      if (!promptText.includes(pattern)) return `model prompt does not include "${pattern}"`;
    }
    return null;
  },
  promptExcludes(_envelope, patterns, context) {
    if (!patterns) return null;
    const promptText = context?.lastPromptAllText ?? "";
    for (const pattern of patterns) {
      if (promptText.includes(pattern)) return `model prompt must not include "${pattern}"`;
    }
    return null;
  },
  artifactBlock(envelope, expected) {
    const block = envelope.content.find((b) => b.type === "artifact");
    if (!block) return "no artifact block";
    for (const key of ["filename", "mimeType"]) {
      if (expected[key] && block[key] !== expected[key]) return `artifact ${key} ${block[key]} != ${expected[key]}`;
    }
    if (block.transfer?.mode === "inline") {
      if (!block.transfer.checksum?.value) return "inline artifact without checksum";
      if (typeof block.content !== "string" || block.content.length === 0) return "inline artifact without content";
    }
    return null;
  },
  concurrentError(_envelope, expected, context) {
    if (!expected) return null;
    return context?.concurrentError === expected ? null : `expected ${expected}, got ${context?.concurrentError ?? "nothing"}`;
  },
  /**
   * Bloques json que declaran un error de dominio (`{error: "..."}`). El
   * contrato de las tools deja que un error de dominio viaje como RESULTADO
   * (ok:true) para que el modelo lo lea; esto lo cuenta sin depender del texto
   * del mensaje.
   */
  /**
   * El turno NO debe haber ejecutado ninguna tool (abstención real, no "buscar
   * por si acaso").
   */
  noToolCalls(envelope, expected) {
    if (expected !== true) return null;
    const count = envelope.toolExecutions.length;
    return count === 0 ? null : `se ejecutaron ${count} tool(s): ${envelope.toolExecutions.map((t) => t.tool).join(", ")}`;
  },
  /**
   * El patrón aparece en el TEXTO de la respuesta **o** en cualquier bloque json
   * de la misma.
   *
   * `contentTextMatches` mira solo `text`. Un modelo que contesta con la
   * herramienta en crudo (o que añade los resultados como bloque json) citaba
   * la fuente y el caso fallaba igual: `live.web.cite.es` se marcaba en rojo con
   * la URL dentro del envelope. Este check distingue «no citó» de «citó donde el
   * harness no miraba».
   */
  contentOrJsonMatches(envelope, patterns) {
    const text = observableText(envelope);
    const json = envelope.content
      .filter((b) => b.type === "json")
      .map((b) => { try { return JSON.stringify(b.value); } catch { return ""; } })
      .join("\n");
    const haystack = `${text}\n${json}`;
    for (const pattern of patterns) {
      const compiled = compilePattern(pattern);
      if (compiled.error) return compiled.error;
      if (!compiled.regex.test(haystack)) return `ni el texto ni los bloques json coinciden con /${pattern}/`;
    }
    return null;
  },
  jsonErrorBlocks(envelope, expected) {
    const count = envelope.content.filter((b) => b.type === "json" && b.value && typeof b.value.error === "string").length;
    return count === expected ? null : `json error blocks ${count} != ${expected}`;
  },
  /**
   * Longitud mínima del texto observable. Existe porque el runner live medía
   * `codeLines` y `hasText` y NADIE los usaba: un caso "pass" podía entregar
   * tres líneas donde se pedían cien.
   */
  /** Techo de palabras del texto observable (control de longitud del resumen). */
  maxWords(envelope, maximum) {
    const words = observableText(envelope).trim().split(/\s+/).filter(Boolean).length;
    return words <= maximum ? null : `${words} palabras > ${maximum}`;
  },
  minChars(envelope, minimum) {
    const length = observableText(envelope).trim().length;
    return length >= minimum ? null : `text has ${length} chars, expected >= ${minimum}`;
  },
  /** Líneas mínimas de código en el texto o en un artefacto inline. */
  minCodeLines(envelope, minimum) {
    const text = observableText(envelope).trim();
    const lines = text.length === 0 ? 0 : text.split("\n").length;
    return lines >= minimum ? null : `payload has ${lines} lines, expected >= ${minimum}`;
  },
  transcriptMatches(_envelope, patterns, context) {
    const transcript = context?.transcriptText ?? "";
    for (const pattern of patterns) {
      const compiled = compilePattern(pattern, "is");
      if (compiled.error) return compiled.error;
      if (!compiled.regex.test(transcript)) return `transcript does not match /${pattern}/`;
    }
    return null;
  },
};

/** Evaluate one turn's expectations against the envelope. Returns failures[]. */
export function evaluateExpectations(envelope, expect = {}, context = {}) {
  const failures = [];
  for (const [check, expected] of Object.entries(expect)) {
    const fn = CHECKS[check];
    if (!fn) {
      failures.push(`unknown check "${check}"`);
      continue;
    }
    const failure = fn(envelope, expected, context);
    if (failure) failures.push(`${check}: ${failure}`);
  }
  return failures;
}
