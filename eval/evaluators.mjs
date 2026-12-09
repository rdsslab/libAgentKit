/**
 * Deterministic evaluators for the corpus (v2 §10): they check the envelope
 * against declarative expectations. They never call a model to judge, and
 * they never count a lexical match as factual verification — a `match` here
 * is a contract check on the harness mechanics, not a truth evaluation.
 */

export const CHECKS = {
  status(envelope, expected) {
    const ok = Array.isArray(expected) ? expected.includes(envelope.status) : envelope.status === expected;
    return ok ? null : `status ${envelope.status} != ${Array.isArray(expected) ? expected.join("|") : expected}`;
  },
  contentTextMatches(envelope, patterns) {
    const text = envelope.content.filter((b) => b.type === "text").map((b) => b.text).join("\n");
    for (const pattern of patterns) {
      if (!new RegExp(pattern, "s").test(text)) return `text does not match /${pattern}/`;
    }
    return null;
  },
  contentTextNotMatches(envelope, patterns) {
    const text = envelope.content.filter((b) => b.type === "text").map((b) => b.text).join("\n");
    for (const pattern of patterns) {
      if (new RegExp(pattern, "s").test(text)) return `text must NOT match /${pattern}/`;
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
  transcriptMatches(_envelope, patterns, context) {
    const transcript = context?.transcriptText ?? "";
    for (const pattern of patterns) {
      if (!new RegExp(pattern, "i").test(transcript)) return `transcript does not match /${pattern}/`;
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
