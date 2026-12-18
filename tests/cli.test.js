/**
 * CLI tests (offline, scripted provider): one-shot turn with tool usage,
 * JSONL session log with analyzable events, and the analyzer output.
 */

import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";

const ROOT = path.resolve(import.meta.dirname, "..");
const CLI = path.join(ROOT, "scripts", "cli.mjs");

function tempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), "agentkit-cli-"));
}

test("cli one-shot: scripted provider with a tool call; tool usage visible; JSONL log analyzable", () => {
  const work = tempDir();
  const scriptPath = path.join(work, "steps.json");
  fs.writeFileSync(scriptPath, JSON.stringify([
    { text: "", toolCalls: [{ id: "c1", name: "calculator", arguments: { expression: "7*6" } }] },
    { text: "El resultado exacto es 42." },
  ]));
  const logPath = path.join(work, "session.jsonl");

  const output = execFileSync("node", [
    CLI, "--provider", "scripted", "--script", scriptPath, "--tools", "calculator",
    "--ask", "¿Cuánto es 7*6?", "--log", logPath, "--model", "scripted-v1",
  ], { encoding: "utf8", timeout: 60_000, cwd: ROOT });

  assert.match(output, /status: completed/);
  assert.match(output, /El resultado exacto es 42\./);
  assert.match(output, /🔧 ok.*calculator/); // tool usage verified in the output
  assert.match(output, /\[json\].*"result":\s*"42"/);

  const lines = fs.readFileSync(logPath, "utf8").trim().split("\n").map((l) => JSON.parse(l));
  assert.equal(lines[0].type, "session.config");
  assert.equal(lines[0].model, "scripted-v1");
  assert.ok(lines.some((l) => l.type === "ev.tool.executed" && l.tool === "calculator" && l.ok === true));
  const turnEnd = lines.filter((l) => l.type === "turn.end").at(-1);
  assert.equal(turnEnd.envelope.status, "completed");
  assert.equal(turnEnd.envelope.toolExecutions[0].ok, true);
  assert.ok(typeof turnEnd.durationMs === "number");
});

test("cli analyzer: tool usage, warnings histogram and improvement opportunities", () => {
  const work = tempDir();
  // A session whose scripted model hallucinates a tool, then answers.
  const scriptPath = path.join(work, "steps.json");
  fs.writeFileSync(scriptPath, JSON.stringify([
    { text: "", toolCalls: [{ id: "c1", name: "ghost_tool", arguments: {} }] },
    { text: "no tengo esa herramienta" },
  ]));
  const logPath = path.join(work, "session.jsonl");
  execFileSync("node", [
    CLI, "--provider", "scripted", "--script", scriptPath, "--tools", "calculator",
    "--ask", "usa ghost_tool", "--log", logPath, "--model", "scripted-v1",
  ], { encoding: "utf8", timeout: 60_000, cwd: ROOT });

  const analysis = execFileSync("node", [CLI, "--analyze", logPath], { encoding: "utf8", timeout: 60_000, cwd: ROOT });
  assert.match(analysis, /Turnos: 1/);
  assert.match(analysis, /rechazos: \[\{"tool":"ghost_tool","code":"TOOL_UNKNOWN"\}\]/);
  assert.match(analysis, /Oportunidades de mejora/);
  assert.match(analysis, /tool "ghost_tool" rechazada \(TOOL_UNKNOWN\)/); // hallucinated tool = improvement signal
});

test("cli one-shot: needs_input is surfaced with the pending question", () => {
  const work = tempDir();
  const scriptPath = path.join(work, "steps.json");
  fs.writeFileSync(scriptPath, JSON.stringify([
    { text: "", toolCalls: [{ id: "c1", name: "ask_user", arguments: { text: "¿De qué ciudad?" } }] },
  ]));
  const output = execFileSync("node", [
    CLI, "--provider", "scripted", "--script", scriptPath, "--tools", "calculator",
    "--ask", "pronóstico", "--log", path.join(work, "s.jsonl"), "--model", "scripted-v1",
  ], { encoding: "utf8", timeout: 60_000, cwd: ROOT });
  assert.match(output, /status: needs_input/);
  assert.match(output, /\[pregunta .*¿De qué ciudad\?/);
  assert.match(output, /pregunta pendiente/);
});

test("cli one-shot: --ask-user-form surfacea el formulario v2 numerado (issue #31)", () => {
  const work = tempDir();
  const scriptPath = path.join(work, "steps.json");
  fs.writeFileSync(scriptPath, JSON.stringify([
    {
      text: "",
      toolCalls: [{
        id: "c1",
        name: "ask_user",
        arguments: {
          questions: [
            { type: "single_select", label: "¿De qué ciudad?", required: true, options: [{ label: "Quito" }, { label: "Guayaquil" }] },
            { type: "text", label: "¿Algo que añadir?" },
          ],
        },
      }],
    },
  ]));
  const output = execFileSync("node", [
    CLI, "--provider", "scripted", "--script", scriptPath, "--tools", "calculator",
    "--ask-user-form", "--ask", "pronóstico", "--log", path.join(work, "s.jsonl"), "--model", "scripted-v1",
  ], { encoding: "utf8", timeout: 60_000, cwd: ROOT });
  assert.match(output, /status: needs_input/);
  // El bloque v2 se renderiza numerado (ruta de degradación del contrato).
  assert.match(output, /\[Form — 2 questions\]/);
  assert.match(output, /f1 \[single_select, required\]: ¿De qué ciudad\?/);
  assert.match(output, /o1: Quito/);
  // El hint señala la reanudación con answers estructuradas.
  assert.match(output, /pregunta pendiente/);
  assert.match(output, /answers estructuradas/);
});

test("cli artifacts: inline artifact bytes are saved to disk (the CLI is the consumer)", () => {
  const work = tempDir();
  const scriptPath = path.join(work, "steps.json");
  fs.writeFileSync(scriptPath, JSON.stringify([
    { text: "", toolCalls: [{ id: "c1", name: "create_file", arguments: { filename: "notas.md", kind: "markdown", content_text: "# Hola" } }] },
    { text: "Archivo creado." },
  ]));
  const logPath = path.join(work, "session.jsonl");
  const output = execFileSync("node", [
    CLI, "--provider", "scripted", "--script", scriptPath, "--tools", "create_file",
    "--ask", "crea notas.md", "--log", logPath, "--model", "scripted-v1",
  ], { encoding: "utf8", timeout: 60_000, cwd: ROOT });
  assert.match(output, /\[artefacto\] notas\.md/);
  const artifactsDir = path.join(path.dirname(logPath), "artifacts");
  const saved = fs.readdirSync(artifactsDir).find((f) => f.endsWith("notas.md"));
  assert.ok(saved, "artifact saved next to the log");
  assert.equal(fs.readFileSync(path.join(artifactsDir, saved), "utf8"), "# Hola");
});
