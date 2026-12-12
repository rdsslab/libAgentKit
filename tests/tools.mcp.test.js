/**
 * MCP bridge tests (offline): discovery → defineTool mapping, name sanitation,
 * tool-level errors, annotations, timeouts, registry/permission integration
 * and the full agent loop against local stdio + Streamable HTTP fixtures.
 * The only live network access in this suite is NONE: fixtures run on
 * 127.0.0.1 ephemeral ports or over stdio.
 */
import test from "node:test";
import assert from "node:assert/strict";
import path from "node:path";

import { createMcpTools, connectMcp } from "../tools/mcp/index.js";
import { createToolRegistry, runToolExecution } from "../src/core/tools.js";
import { resolveLimits } from "../src/core/limits.js";
import { createAgent } from "../src/core/session.js";
import { createOllamaProvider } from "../src/providers/ollama.js";
import { startMcpHttpFixture } from "./fixtures/mcp-http-server.mjs";

const limits = resolveLimits({});

async function execute(tool, args, ctx = {}) {
  return runToolExecution(tool, args, ctx, limits);
}

test("connectMcp rejects invalid options without connecting", async () => {
  await assert.rejects(() => connectMcp({}), /exactly one transport/);
  await assert.rejects(() => connectMcp({ url: "ftp://x" }), /http\(s\) URL/);
  await assert.rejects(() => connectMcp({ url: "https://x", command: "node" }), /exactly one transport/);
  await assert.rejects(() => connectMcp({ url: "https://x", timeoutMs: -1 }), /timeoutMs/);
  await assert.rejects(() => connectMcp({ url: "https://x", headers: "token" }), /headers/);
});

test("connectMcp: handshake timeout against a silent TCP endpoint fails bounded", async () => {
  // Occupy an ephemeral port with a socket that never answers HTTP.
  const net = await import("node:net");
  const silent = net.createServer(() => {}); // accepts and hangs
  await new Promise((resolve) => silent.listen(0, "127.0.0.1", resolve));
  const { port } = silent.address();
  const started = Date.now();
  await assert.rejects(
    () => connectMcp({ url: `http://127.0.0.1:${port}/mcp`, timeoutMs: 300 }),
    /handshake timed out|connect failed/,
  );
  assert.ok(Date.now() - started < 5_000, "the ceiling must not be the SDK's 60 s default");
  silent.close();
});

test("stdio fixture: discovery, mapping, sanitation and tool-level errors", async () => {
  const fixturePath = path.join(import.meta.dirname, "fixtures/mcp-stdio-server.mjs");
  const { tools, warnings, serverInfo, close } = await createMcpTools({
    server: "fx",
    command: process.execPath,
    args: [fixturePath],
    timeoutMs: 10_000,
  });
  try {
    assert.equal(serverInfo?.name, "fixture-stdio");
    assert.deepEqual(warnings, []);
    assert.deepEqual(tools.map((t) => t.name), ["fx__echo", "fx__failing_tool", "fx__annotated_read"]);

    const echo = tools[0];
    assert.match(echo.description, /Return the given message/);
    assert.equal(echo.output, "text");
    assert.equal(echo.resource({}), "mcp:fx:echo");

    const normal = await execute(echo, { message: "hola" });
    assert.equal(normal.ok, true);
    assert.equal(normal.value, "echo: hola");

    const failing = await execute(tools[1], {});
    assert.equal(failing.ok, true, "isError is a tool result, not a turn failure");
    assert.deepEqual(JSON.parse(failing.value), { error: "boom: intentional fixture failure" });

    const annotated = tools[2];
    assert.deepEqual(annotated.annotations, { readOnly: true, destructive: false, openWorld: false });
    assert.equal(annotated.idempotent, true);
  } finally {
    await close();
  }
});

test("http fixture: Streamable HTTP transport, hostile names, auth headers", async () => {
  const fixture = await startMcpHttpFixture();
  try {
    const { tools, warnings, close } = await createMcpTools({ server: "http_fx", url: fixture.url, timeoutMs: 10_000 });
    try {
      assert.deepEqual(warnings, []);
      // 坏 name!/x → sanitized into the charset (runs of invalid chars collapse
      // into one underscore, leading ones drop), still server-prefixed.
      assert.deepEqual(tools.map((t) => t.name), ["http_fx__add", "http_fx__failing_tool", "http_fx__slow_tool", "http_fx__name_x"]);

      const added = await execute(tools[0], { a: 2, b: 40 });
      assert.equal(added.ok, true);
      assert.equal(added.value, "42");
    } finally {
      await close();
    }
  } finally {
    await fixture.close();
  }

  // With a required token, the bridge must fail (and close cleanly) without it.
  const secured = await startMcpHttpFixture({ token: "sekret" });
  try {
    await assert.rejects(
      () => createMcpTools({ server: "sec", url: secured.url, timeoutMs: 10_000 }),
      /MCP (connect|tools\/list) failed/,
    );
    // And succeed with it — headers travel, but never into error text.
    const { tools, close } = await createMcpTools({
      server: "sec",
      url: secured.url,
      headers: { "x-fixture-token": "sekret" },
      timeoutMs: 10_000,
    });
    try {
      assert.equal(tools.length, 4);
      const added = await execute(tools[0], { a: 1, b: 1 });
      assert.equal(added.value, "2");
    } finally {
      await close();
    }
  } finally {
    await secured.close();
  }
});

test("maxTools ceiling and over-ceiling warning", async () => {
  const fixture = await startMcpHttpFixture();
  try {
    const { tools, warnings, close } = await createMcpTools({ server: "cap", url: fixture.url, maxTools: 2, timeoutMs: 10_000 });
    try {
      assert.equal(tools.length, 2);
      assert.match(warnings.join(" "), /skipped by maxTools=2/);
    } finally {
      await close();
    }
  } finally {
    await fixture.close();
  }
});

test("per-tool timeout: slow_tool hits the ceiling as a bounded error", async () => {
  const fixture = await startMcpHttpFixture();
  try {
    const { tools, close } = await createMcpTools({ server: "slow", url: fixture.url, timeoutMs: 300 });
    try {
      const slow = tools.find((t) => t.name === "slow__slow_tool");
      assert.equal(slow.timeoutMs, 300);
      const result = await execute(slow, {}, {});
      assert.equal(result.ok, false);
      assert.match(result.error?.code, /TOOL_EXECUTION_ERROR|TOOL_RESULT/);
      assert.match(String(result.error?.message ?? result.error), /timed out|MCP tools\/call failed/i);
    } finally {
      await close();
    }
  } finally {
    await fixture.close();
  }
});

test("registry integration: MCP tools obey permissions and resource rules", async () => {
  const fixture = await startMcpHttpFixture();
  try {
    const { tools, close } = await createMcpTools({ server: "perm", url: fixture.url, timeoutMs: 10_000 });
    try {
      // Deny-by-default for everything except perm__add on any resource.
      const registry = createToolRegistry(tools, {
        rules: [{ tool: "*", resource: "mcp:perm:add", effect: "allow" }],
        defaultEffect: "deny",
      });
      const add = registry.get("perm__add");
      const denied = await registry.decide(registry.get("perm__failing_tool"), {});
      assert.equal(denied.effect, "deny");
      const allowed = await registry.decide(add, { a: 1, b: 2 });
      assert.equal(allowed.effect, "allow");
      const result = await runToolExecution(add, { a: 20, b: 3 }, { scopeId: "t" }, limits);
      assert.equal(result.value, "23");
    } finally {
      await close();
    }
  } finally {
    await fixture.close();
  }
});

test("end-to-end loop: a session with only MCP tools completes a turn", async () => {
  const fixture = await startMcpHttpFixture();
  try {
    const { tools, close } = await createMcpTools({ server: "loop", url: fixture.url, timeoutMs: 10_000 });
    try {
      const scripted = createOllamaProvider({
        baseUrl: "http://127.0.0.1:9", // never contacted
        model: "scripted",
        fetchImpl: async (_url, init) => {
          const body = JSON.parse(init.body);
          const lastRole = body.messages.at(-1)?.role;
          if (lastRole === "tool") {
            return jsonResponse({
              message: { role: "assistant", content: "The sum is 42." },
              done: true,
              prompt_eval_count: 5,
              eval_count: 7,
            });
          }
          return jsonResponse({
            message: {
              role: "assistant",
              content: "",
              tool_calls: [{ function: { name: "loop__add", arguments: { a: 40, b: 2 } } }],
            },
            done: true,
            prompt_eval_count: 11,
            eval_count: 3,
          });
        },
        capabilities: { toolCalling: true },
      });
      const agent = createAgent({
        provider: scripted,
        tools,
        limits: { maxToolRounds: 3 },
        clarification: false,
      });
      const session = agent.createSession({ id: "s1", scopeId: "scope-mcp" });
      const result = await session.send({ messageId: "m1", text: "sum 40 and 2 with the tool" });
      assert.equal(result.status, "completed");
      assert.equal(result.content.at(-1).text, "The sum is 42.");
      const execution = result.toolExecutions.find((e) => e.tool === "loop__add");
      assert.ok(execution, "the MCP tool call must be audited like any other");
      assert.equal(execution.ok, true);
    } finally {
      await close();
    }
  } finally {
    await fixture.close();
  }
});

function jsonResponse(payload) {
  return new Response(JSON.stringify(payload), { status: 200, headers: { "content-type": "application/json" } });
}
