# AGENTS.md

Instructions for any agent (human or model) working in `libAgentKit`.

## What this repository is

A provider-agnostic agent toolkit. The library is **data- and policy-driven**:
the host supplies providers, credentials, domain vocabulary, tools and the
harness state. The kit supplies mechanisms (agent loop, memory, web pipeline,
tool runtime, provider adapters, harness rendering).

Two boundaries are non-negotiable:

1. **No domain knowledge in `src/`.** Site names, product names, intent nouns
   and file descriptors are `policyConfig` supplied by the host. `src/` may keep
   mechanism vocabulary (technical enums, linguistic dictionaries).
2. **No filesystem in the core.** `src/harness.js` operates on plain data.
   `src/harness-file.js` is an optional adapter and is the only module that may
   import `node:fs` for harness state. `AGENTS.md`, `PROGRESS.md`,
   `feature_list.json`, `DECISIONS.md` and the `make check` command are inputs
   the host passes in, not files the library reads.

## Commands

```bash
npm install          # once
make check           # canonical verification (runs the full suite)
npm test             # same suite, direct
node --test tests/session.test.js   # one file while iterating
```

`make check` must stay green: 0 failures. Some tests are environment-gated
(e.g. `python3`); they report as skipped, not failed.

## Agent loop

1. Read `PROGRESS.md` before starting.
2. Pick one item from its **Next Steps**.
3. Make the smallest change that satisfies it. Preserve the public API of
   `src/ia.js` and `src/index.js` unless the task explicitly changes it.
4. Add or update a test whenever behavior changes.
5. Run `make check`.
6. Update `PROGRESS.md` (state, tests, next) and `feature_list.json` (status +
   evidence) through the same values an `AgentSession` would receive.
7. Record non-obvious trade-offs in `DECISIONS.md` as `D<n>: ...`.

Do not commit or push unless the user asks.

## Map

| Area | Files |
| --- | --- |
| Facades | `src/index.js`, `src/ia.js` |
| Provider layer | `src/providers/core.js`, `src/providers/adapters.js`, `src/providers/mcp.js` |
| Agent loop | `src/agent.js`, `src/session.js`, `src/policies.js` |
| Memory / context | `src/memory.js`, `src/compaction.js`, `src/token-counter.js`, `src/answer-budget.js` |
| Documents / media | `src/documents.js`, `src/media.js`, `src/media-context.js`, `src/video.js` |
| Web | `src/websearch.js`, `src/web-source-quality.js`, `src/utils/network.js` |
| Harness | `src/harness.js`, `src/harness-file.js`, `src/utils/harness-improvements.js` |
| Tools / MCP | `src/terminal.js`, `src/mcp.js` |
| Config / policy | `src/config.js`, `src/config/presets.js`, `src/utils/policy-config.js` |

`src/ia.js` is a thin facade: it re-exports the provider modules and keeps
`askIAWithProviderMCP`, the adapter registry and `AIProviderMCPClient`. Put new
provider code in `src/providers/`, not back into the facade.

## Style

- ES modules, Node >= 22, no build step.
- Follow the indentation and naming of the file you edit.
- Prefer small, dependency-free helpers; the provider SDKs are loaded by the
  provider layer only.
- Public JSDoc on exported functions. Keep comments about *why*, not *what*.
- Security defaults fail closed: SSRF guard on URL fetches, terminal allowlist
  empty, shell disabled, tool approvals opt-in.
