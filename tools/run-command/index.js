/**
 * `run_command` tool (production-optional, outside the core). Ported policy
 * from libAgentKit v0.8.3 `src/terminal.js` (MIT), with its own spawn instead
 * of the media.js dependency:
 *
 *   - **No shell, ever.** Binary + argument array; `;`, `|`, `&&`, backticks
 *     are literal arguments, not syntax.
 *   - **Allowlist of binaries, EMPTY BY DEFAULT.** The tool is inert until the
 *     host names the binaries. An allowlist is NOT a sandbox (v2 §9) — it only
 *     reduces accidental reach; isolation is the host's responsibility.
 *   - **The environment does not leak.** The child gets a restricted PATH and
 *     only explicitly inherited names; host API keys never reach the command.
 *   - **Approval hook, audit hook, secret scrubbing.**
 *
 * The `run_command` name must be registered explicitly by the host; the core
 * never registers it. A hallucinated tool name never reroutes to a binary
 * (H9 lesson: fail closed).
 */

import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

import { defineTool } from "../../src/core/tools.js";

export const RUN_COMMAND_TOOL_NAME = "run_command";
export const DEFAULT_SEARCH_PATH = "/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin";
export const DEFAULT_TIMEOUT_MS = 30_000;
export const DEFAULT_MAX_OUTPUT_BYTES = 256 * 1024;

const SECRET_PATTERNS = [
  /\bsk-ant-[A-Za-z0-9_-]{12,}/g,
  /\bsk-[A-Za-z0-9_-]{12,}/g,
  /\bgithub_pat_[A-Za-z0-9_]{16,}/g,
  /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{16,}/g,
  /\bAKIA[0-9A-Z]{16}\b/g,
  /\bBearer\s+[A-Za-z0-9._~+/=-]{12,}/gi,
  /\beyJ[A-Za-z0-9_-]{6,}\.[A-Za-z0-9_-]{6,}\.[A-Za-z0-9_-]{6,}\b/g,
  /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g,
  /\b([A-Z][A-Z0-9_]{2,}(?:KEY|TOKEN|SECRET|PASSWORD|PASSWD|CREDENTIALS))\s*[=:]\s*\S+/g,
];

/** Redact known secret shapes (and host-supplied literals) from output. */
export function scrubSecrets(text, { extraSecrets = [] } = {}) {
  let output = String(text ?? "");
  for (const pattern of SECRET_PATTERNS) output = output.replace(pattern, "[REDACTED]");
  for (const secret of extraSecrets) {
    const literal = String(secret ?? "");
    if (literal.length >= 4) output = output.split(literal).join("[REDACTED]");
  }
  return output;
}

/** Best-effort tokenization of a simple command line (quotes, no shell). */
export function splitCommandLine(input) {
  const text = String(input ?? "").trim();
  if (!text) return [];
  const tokens = [];
  let current = "";
  let quote = null;
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    if (quote) {
      if (ch === quote) { quote = null; continue; }
      if (ch === "\\" && quote === '"' && i + 1 < text.length) { current += text[i + 1]; i += 1; continue; }
      current += ch;
      continue;
    }
    if (ch === '"' || ch === "'") { quote = ch; continue; }
    if (/\s/.test(ch)) {
      if (current) { tokens.push(current); current = ""; }
      continue;
    }
    if (ch === "\\" && i + 1 < text.length) { current += text[i + 1]; i += 1; continue; }
    current += ch;
  }
  if (quote) return text.split(/\s+/).filter(Boolean);
  if (current) tokens.push(current);
  return tokens;
}

/** Accepts {command, args} or a full command line in `command` (no shell). */
export function normalizeArgs({ command, args } = {}) {
  const rawCommand = String(command ?? "").trim();
  const rawArgs = Array.isArray(args) ? args.map(String) : null;
  if (rawCommand && /\s/.test(rawCommand) && !(rawArgs && rawArgs.length > 0)) {
    const parts = splitCommandLine(rawCommand);
    if (parts.length > 0) return { command: parts[0], args: parts.slice(1) };
  }
  return { command: rawCommand, args: rawArgs ?? [] };
}

const isExecutable = (candidate) => {
  try {
    const stats = fs.statSync(candidate);
    if (!stats.isFile()) return false;
    fs.accessSync(candidate, fs.constants.X_OK);
    return true;
  } catch {
    return false;
  }
};

/**
 * Resolve the binary against the allowlist. A path is accepted only when the
 * allowlist names that exact file: "git" may run, "/tmp/evil" may not.
 */
export function resolveBinary(command, { allowedBinaries = [], searchPath = DEFAULT_SEARCH_PATH } = {}) {
  const name = String(command ?? "").trim();
  const allow = new Set(allowedBinaries.map(String));
  if (!name) return { error: "No binary was provided.", code: "COMMAND_NOT_ALLOWED" };
  if (allow.size === 0) {
    return { error: "Command execution is not enabled: the allowed-binaries list is empty.", code: "COMMAND_NOT_ALLOWED" };
  }
  if (/\s/.test(name)) {
    return { error: "Pass the binary in `command` and arguments in `args`.", code: "COMMAND_NOT_ALLOWED" };
  }
  if (name.includes("/")) {
    const resolved = path.resolve(name);
    if (!allow.has(name) && !allow.has(resolved)) {
      return { error: `The binary ${name} is not allowed.`, code: "COMMAND_NOT_ALLOWED" };
    }
    if (!isExecutable(resolved)) {
      return { error: `The binary ${name} does not exist or is not executable.`, code: "COMMAND_NOT_EXECUTABLE" };
    }
    return { path: resolved };
  }
  for (const directory of String(searchPath).split(":").filter(Boolean)) {
    const candidate = path.join(directory, name);
    if (!isExecutable(candidate)) continue;
    if (allow.has(name) || allow.has(candidate)) return { path: candidate };
    return { error: `The binary ${name} is not allowed (resolved to ${candidate}).`, code: "COMMAND_NOT_ALLOWED" };
  }
  return { error: `The binary ${name} was not found.`, code: "COMMAND_NOT_EXECUTABLE" };
}

/** Minimal environment: restricted PATH + explicitly inherited names only. */
export function buildChildEnv({ env = {}, inheritEnv = ["HOME", "LANG", "LC_ALL", "TZ"], searchPath = DEFAULT_SEARCH_PATH, baseEnv = process.env } = {}) {
  const childEnv = { PATH: searchPath };
  for (const name of inheritEnv) {
    const value = baseEnv?.[name];
    if (typeof value === "string" && value !== "") childEnv[name] = value;
  }
  for (const [key, value] of Object.entries(env ?? {})) {
    if (value == null) continue;
    childEnv[String(key)] = String(value);
  }
  return childEnv;
}

function runProcess({ path: binary, args, timeoutMs, maxOutputBytes, env, cwd, signal }) {
  return new Promise((resolve) => {
    const child = spawn(binary, args, {
      shell: false,
      env,
      cwd,
      stdio: ["ignore", "pipe", "pipe"],
      // 1.23.1 (R5): grupo de procesos propio (POSIX) para poder matar también
      // a los nietos: SIGKILL solo al hijo directo dejaba vivos a los procesos
      // que heredaran el pipe de stdout — el evento `close` nunca llegaba y la
      // promesa colgaba más allá del timeout.
      detached: process.platform !== "win32",
    });
    // Mata al proceso (y a su grupo en POSIX): el grupo incluye a los nietos.
    // Si el group-kill falla (Windows, pid ya muerto), cae al kill directo.
    const killChild = () => {
      try {
        if (process.platform !== "win32" && child.pid != null) process.kill(-child.pid, "SIGKILL");
        else child.kill("SIGKILL");
      } catch { /* ya no existe */ }
    };
    let stdout = Buffer.alloc(0);
    let stderr = Buffer.alloc(0);
    let truncated = false;
    let timedOut = false;
    const cap = (buffer, chunk) => {
      if (buffer.byteLength >= maxOutputBytes) {
        truncated = true;
        return buffer;
      }
      const merged = Buffer.concat([buffer, chunk]);
      if (merged.byteLength > maxOutputBytes) {
        truncated = true;
        return merged.subarray(0, maxOutputBytes);
      }
      return merged;
    };
    child.stdout.on("data", (chunk) => { stdout = cap(stdout, chunk); });
    child.stderr.on("data", (chunk) => { stderr = cap(stderr, chunk); });
    const timer = setTimeout(() => {
      timedOut = true;
      killChild();
    }, timeoutMs);
    const onAbort = () => killChild();
    signal?.addEventListener("abort", onAbort, { once: true });
    child.on("error", (error) => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
      resolve({ ok: false, code: "COMMAND_NOT_EXECUTABLE", message: String(error?.message ?? "spawn failed").slice(0, 200) });
    });
    child.on("close", (code, killSignal) => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
      resolve({
        ok: !timedOut && code === 0,
        exitCode: code,
        killedByTimeout: timedOut,
        killedBySignal: code === null ? String(killSignal ?? "") : null,
        stdout: stdout.toString("utf8"),
        stderr: stderr.toString("utf8"),
        truncated,
      });
    });
  });
}

/**
 * Create the tool. INERT without `allowedBinaries` (fail closed).
 *
 * @param {object} options
 * @param {string[]} options.allowedBinaries REQUIRED to enable execution.
 * @param {string[]} [options.extraSecrets] literals redacted from output.
 * @param {(request: {command: string, args: string[]}) => boolean|Promise<boolean>} [options.approve]
 *   per-command host approval hook.
 * @param {(record: object) => void} [options.audit] host audit hook.
 * @param {object} [options.env] extra environment for the child.
 * @param {string} [options.cwd] working directory for the child.
 */
export function createRunCommandTool({
  allowedBinaries = [],
  extraSecrets = [],
  approve = null,
  audit = null,
  env = null,
  cwd = null,
  timeoutMs = DEFAULT_TIMEOUT_MS,
  maxOutputBytes = DEFAULT_MAX_OUTPUT_BYTES,
  name = RUN_COMMAND_TOOL_NAME,
} = {}) {
  return defineTool({
    name,
    description:
      "Run one allowed system binary with arguments. No shell. The allowlist is set by the host; " +
      "commands outside it are refused. Use for read-only system inspection the host has enabled.",
    parameters: {
      type: "object",
      properties: {
        command: { type: "string", maxLength: 200, description: "Binary to run (name or allowlisted absolute path), without arguments." },
        args: { type: "array", items: { type: "string", maxLength: 500 }, maxItems: 64, description: "Arguments, one per element." },
      },
      required: ["command"],
      additionalProperties: false,
    },
    output: "text",
    idempotent: false, // arbitrary binaries may have effects: never auto-retried
    annotations: { readOnly: false, destructive: true, openWorld: true },
    // The resource a host permission rule matches against: "uname -a".
    resource: (args) => {
      const { command, args: list } = normalizeArgs(args);
      return [command, ...list].join(" ");
    },
    handler: async (rawArgs, ctx) => {
      const { command, args } = normalizeArgs(rawArgs);
      const resolved = resolveBinary(command, { allowedBinaries });
      if (resolved.error) return `Error ${resolved.code}: ${resolved.error}`;
      if (approve) {
        const decision = await approve({ command, args });
        if (decision !== true) return "Error COMMAND_NOT_APPROVED: the host did not approve this command.";
      }
      audit?.({ command, args, sessionId: ctx?.sessionId, callId: ctx?.callId, at: new Date().toISOString() });
      const result = await runProcess({
        path: resolved.path,
        args,
        timeoutMs,
        maxOutputBytes,
        env: buildChildEnv({ env: env ?? undefined }),
        cwd,
        signal: ctx?.signal,
      });
      const stdout = scrubSecrets(result.stdout, { extraSecrets });
      const stderr = scrubSecrets(result.stderr, { extraSecrets });
      if (result.killedByTimeout) return `Error COMMAND_TIMEOUT: the command exceeded ${timeoutMs} ms and was terminated.`;
      const parts = [];
      parts.push(`exit=${result.exitCode ?? "signal"}`);
      if (result.truncated) parts.push("[output truncated]");
      if (stdout.trim()) parts.push(`stdout:\n${stdout.trimEnd()}`);
      if (stderr.trim()) parts.push(`stderr:\n${stderr.trimEnd()}`);
      if (!stdout.trim() && !stderr.trim()) parts.push("(no output)");
      return parts.join("\n");
    },
  });
}
