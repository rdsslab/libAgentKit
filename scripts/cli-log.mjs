/**
 * JSONL session logger for the CLI (v2 §11.6 spirit): one line per event so
 * the file is trivially analyzable with jq/python to find improvement
 * opportunities (tool usage rate, warnings, latencies, failed turns).
 *
 * Line kinds:
 *   { type: "session.config", provider, model, tools, limits, at }
 *   { type: "turn.input", turn, messageId, text, at }
 *   { type: "ev.<harness event>", …, at }        (metadata-only harness events)
 *   { type: "turn.end", turn, durationMs, envelope, at }
 */

import fs from "node:fs";
import path from "node:path";

export function createCliLogger({ filePath, config = {} }) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const write = (line) => fs.appendFileSync(filePath, `${JSON.stringify(line)}\n`, "utf8");
  write({ type: "session.config", at: new Date().toISOString(), ...config });
  return {
    path: filePath,
    event: (data) => write({ at: new Date().toISOString(), ...data }),
  };
}

/**
 * Compact analysis of a CLI JSONL log: what to look at when hunting for
 * improvements. Deliberately deterministic and boring — no model-judging.
 */
export function analyzeCliLog(filePath) {
  const lines = fs.readFileSync(filePath, "utf8").trim().split("\n").map((line) => JSON.parse(line));
  const config = lines.find((l) => l.type === "session.config") ?? {};
  const turnEnds = lines.filter((l) => l.type === "turn.end");
  const toolEvents = lines.filter((l) => l.type === "ev.tool.executed");
  const toolRejected = lines.filter((l) => l.type === "ev.tool.rejected");

  const statusCount = {};
  for (const turn of turnEnds) statusCount[turn.envelope?.status ?? "unknown"] = (statusCount[turn.envelope?.status ?? "unknown"] ?? 0) + 1;

  const tools = {};
  for (const event of toolEvents) {
    tools[event.tool] ??= { calls: 0, ok: 0, failed: 0, totalMs: 0 };
    tools[event.tool].calls += 1;
    tools[event.tool][event.ok ? "ok" : "failed"] += 1;
    tools[event.tool].totalMs += event.durationMs ?? 0;
  }
  for (const tool of Object.values(tools)) tool.avgMs = tool.calls > 0 ? Math.round(tool.totalMs / tool.calls) : 0;

  const warnings = {};
  for (const turn of turnEnds) {
    for (const warning of turn.envelope?.warnings ?? []) {
      warnings[warning.code] = (warnings[warning.code] ?? 0) + 1;
    }
  }

  const durations = turnEnds.map((t) => t.durationMs).sort((a, b) => a - b);
  const percentile = (p) => (durations.length ? durations[Math.min(durations.length - 1, Math.ceil((p / 100) * durations.length) - 1)] : null);

  const opportunities = [];
  for (const turn of turnEnds) {
    const failedTools = (turn.envelope?.toolExecutions ?? []).filter((t) => !t.ok);
    if (failedTools.length > 0) {
      opportunities.push(`turn ${turn.turn}: tools fallidas → ${failedTools.map((t) => `${t.tool}(${t.error?.code})`).join(", ")}`);
    }
    if ((turn.envelope?.warnings ?? []).some((w) => ["EMPTY_RESPONSE", "TOOL_LIMIT_ROUNDS", "TURN_TIMEOUT"].includes(w.code))) {
      opportunities.push(`turn ${turn.turn}: warnings → ${turn.envelope.warnings.map((w) => w.code).join(", ")}`);
    }
    if (turn.envelope?.status === "failed" || turn.envelope?.status === "cancelled") {
      opportunities.push(`turn ${turn.turn}: status ${turn.envelope.status}${turn.envelope?.error ? ` (${turn.envelope.error.code})` : ""}`);
    }
  }
  for (const rejection of toolRejected) {
    // A model inventing tool names is itself an improvement opportunity
    // (descriptions, available tools, model choice).
    opportunities.push(`tool "${rejection.tool}" rechazada (${rejection.code}): el modelo intentó una tool inexistente o no autorizada`);
  }

  return {
    logPath: filePath,
    config: { provider: config.provider, model: config.model, tools: config.tools },
    turns: turnEnds.length,
    statusCount,
    toolUsage: tools,
    toolRejections: toolRejected.map((r) => ({ tool: r.tool, code: r.code })),
    warnings,
    durationMs: { p50: percentile(50), p95: percentile(95), total: durations.reduce((a, b) => a + b, 0) },
    opportunities,
  };
}
