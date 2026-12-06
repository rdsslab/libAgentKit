import test from "node:test";
import assert from "node:assert/strict";

import {
  createRunCommandTool,
  resolveBinary,
  splitCommandLine,
  normalizeArgs,
  scrubSecrets,
  buildChildEnv,
} from "../tools/run-command/index.js";
import { executeTool } from "../src/core/tools.js";
import { resolveLimits } from "../src/core/limits.js";

const limits = resolveLimits({});

test("run_command: INERT without an allowlist (fail closed)", async () => {
  const tool = createRunCommandTool({});
  const result = await executeTool(tool, { command: "echo", args: ["hi"] }, {}, limits);
  assert.match(result.modelText, /COMMAND_NOT_ALLOWED/);
  assert.match(result.modelText, /empty/);
});

test("run_command: allowlisted binary runs; others are refused", async () => {
  const tool = createRunCommandTool({ allowedBinaries: ["echo"] });
  const ok = await executeTool(tool, { command: "echo", args: ["hola"] }, {}, limits);
  assert.match(ok.modelText, /exit=0/);
  assert.match(ok.modelText, /hola/);

  const refused = await executeTool(tool, { command: "uname", args: ["-a"] }, {}, limits);
  assert.match(refused.modelText, /COMMAND_NOT_ALLOWED/);
});

test("run_command: no shell — metacharacters are literal arguments", async () => {
  const tool = createRunCommandTool({ allowedBinaries: ["echo"] });
  const result = await executeTool(tool, { command: "echo", args: ["a; b | c && d `e`"] }, {}, limits);
  assert.match(result.modelText, /a; b \| c && d `e`/); // echoed literally, not executed
});

test("run_command: full command line is tokenized, never shelled", async () => {
  assert.deepEqual(splitCommandLine('echo "hola mundo"'), ["echo", "hola mundo"]);
  const { command, args } = normalizeArgs({ command: 'echo "hola mundo"' });
  assert.equal(command, "echo");
  assert.deepEqual(args, ["hola mundo"]);
});

test("run_command: secrets in output are redacted", async () => {
  assert.match(scrubSecrets("key sk-abcdefghijklmnop1234 done"), /\[REDACTED\]/);
  assert.match(scrubSecrets("AKIAIOSFODNN7EXAMPLE"), /\[REDACTED\]/);
  assert.equal(scrubSecrets("inofensivo", { extraSecrets: ["inofensivo"] }), "[REDACTED]");
  const tool = createRunCommandTool({ allowedBinaries: ["echo"], extraSecrets: ["super-secreto-host"] });
  const result = await executeTool(tool, { command: "echo", args: ["super-secreto-host"] }, {}, limits);
  assert.ok(!result.modelText.includes("super-secreto-host"));
});

test("run_command: approval and audit hooks fire; env does not leak", async () => {
  const audits = [];
  const tool = createRunCommandTool({
    allowedBinaries: ["echo"],
    approve: ({ command }) => command === "echo",
    audit: (record) => audits.push(record),
  });
  const result = await executeTool(tool, { command: "echo", args: ["ok"] }, { sessionId: "s1", callId: "c1" }, limits);
  assert.match(result.modelText, /exit=0/);
  assert.equal(audits.length, 1);
  assert.equal(audits[0].sessionId, "s1");

  const denying = createRunCommandTool({ allowedBinaries: ["echo"], approve: () => false });
  const denied = await executeTool(denying, { command: "echo", args: ["x"] }, {}, limits);
  assert.match(denied.modelText, /COMMAND_NOT_APPROVED/);

  const env = buildChildEnv({ baseEnv: { HOME: "/home/x", HOST_SECRET: "abc", LANG: "es" } });
  assert.equal(env.HOST_SECRET, undefined);
  assert.equal(env.HOME, "/home/x");
  assert.ok(env.PATH.includes("/usr/bin"));
});

test("resolveBinary: paths only run when the allowlist names the exact file", () => {
  assert.match(resolveBinary("/tmp/evil", { allowedBinaries: ["/tmp/evil"] }).error ?? "", /executable|not exist|allowed/);
  assert.equal(resolveBinary("/tmp/evil", { allowedBinaries: ["echo"] }).code, "COMMAND_NOT_ALLOWED");
  assert.equal(resolveBinary("", { allowedBinaries: ["echo"] }).code, "COMMAND_NOT_ALLOWED");
});
