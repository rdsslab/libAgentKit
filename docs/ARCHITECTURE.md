# Architecture

`@rdsslab/agentkit` is a provider-agnostic agent toolkit. It is split into
small ES modules with two hard boundaries: **domain policy comes from the host**
and **the core never needs a filesystem**.

## Layers

```
host app
  │  provider/model/credentials, policyConfig, tools, harness data
  ▼
src/index.js ── public facade (static re-exports)
src/ia.js    ── provider facade (dynamic SDK loading)
  │
  ├── providers/core.js     constants, presets, message/content normalisation,
  │                         streaming collectors, usage, tool-intent parsing
  ├── providers/adapters.js OpenAI-compatible, Ollama native, Anthropic, Gemini
  └── providers/mcp.js      MCP transports + MCPToolRuntime
  │
  ▼
src/agent.js     one model turn: prompt assembly, tools, web injection, retries
src/session.js   multi-turn state: history, memory recall, compaction, harness,
                 calibration, web decision, grounding/rescue
src/policies.js  deterministic routing/web decisions
```

`src/index.js` re-exports the public surface. `src/ia.js` stays import-compatible
with earlier releases; it imports the provider modules and re-exports the public
names. New provider code goes in `src/providers/`.

## Provider layer

| File | Responsibility |
| --- | --- |
| `providers/core.js` | Provider presets, `resolveProviderConfig`, message/media normalisation, SSE/stream collectors, usage normalisation, tool-call intent parsing. No provider SDK import. |
| `providers/adapters.js` | `BaseProviderAdapter` and the four families. Each adapter translates the common request into its SDK/HTTP shape and returns the common completion/usage shape. SDK imports are static here but this file is only reached through `ia.js`. |
| `providers/mcp.js` | Streamable HTTP (legacy SSE fallback) and stdio MCP connections, tool registry, approval/cache and execution log. |

`askIAWithProviderMCP()` resolves a provider name through the adapter registry,
connects MCP servers, runs tool rounds and merges usage. The provider is always
explicit: the layer never reads credentials from config or environment.

## Agent loop and session

`askAgent()` (agent.js) is a single turn. `AgentSession` (session.js) owns
conversation state and orchestrates:

1. language/runtime guidance and system-prompt assembly;
2. memory recall and optional compaction;
3. web decision (explicit → model router → deterministic pre-search);
4. the provider call with tools;
5. grounding/source checks and the official-docs rescue;
6. persistence of the turn, calibration samples and harness notifications.

Policy hints (`policyConfig`) flow from the session into `shouldRunPreSearch`,
`cleanWebQuery`, `prefilterWebDecision` and `askAgent`, so one host vocabulary
drives every routing decision.

## Memory and context

- `memory.js`: `MemoryStore` with lexical, embedding and hybrid modes, timeout
  and failure backoff, plus `toJSON()`/`restore()` for hosts with no database.
- `compaction.js`, `token-counter.js`, `answer-budget.js`,
  `utils/injection-budget.js`: context-window management and injection caps.
- `utils/runtime-profile.js`, `utils/model-profiler.js`: optional probing and
  model guidance, with tags travelling index-aligned with guidance lines.

## Documents, media and web

- `documents.js`, `media.js`, `media-context.js`, `video.js`: text extraction,
  native media fallback, STT/TTS adapters.
- `websearch.js`: provider-independent search/fetch.
- `web-source-quality.js`: source validation, citation verification, enrichment.
- `utils/network.js`: synchronous SSRF guard. Model- and search-driven fetches
  reject loopback, private, link-local, metadata and reserved targets unless the
  host passes `allowPrivateNetwork: true`. DNS rebinding needs a host-supplied
  `fetchImpl`.

## Harness context

`harness.js` defines the process artefacts as data:

| Host artefact | Harness field |
| --- | --- |
| `AGENTS.md` | `harness.instructions` |
| `PROGRESS.md` | `harness.state.progress` |
| `feature_list.json` | `harness.state.features` |
| `DECISIONS.md` | `harness.state.decisions` |
| `make check` | `harness.verify()` + `harness.verification` |

`createHarnessContext`, `mergeHarnessContext`, `harnessSnapshot`,
`restoreHarnessContext` and `renderHarnessPrompt` are pure. `AgentSession`
accepts `harness` and `onHarnessStateChange`, renders the block into the system
prompt, and exposes `harnessState`, `updateHarness`, `setVerification`,
`runVerification`, `toJSON` and static `restore`.

`harness-file.js` is the optional filesystem adapter. It is deliberately not
imported by `index.js` or any core module, so a sandboxed runtime can use the
harness without `node:fs`.

## Tools and security boundaries

- `terminal.js`: no shell, binary allowlist (empty by default), minimal
  environment, secret scrubbing, approval and audit hooks. `allowedRoots`
  empty means unrestricted; otherwise the cwd must be inside at least one root.
- `mcp.js` + `providers/mcp.js`: remote tool discovery is trusted only after the
  host enables MCP; execution still goes through approvals.
- `utils/policy-config.js`: mechanism vocabulary and empty domain defaults.
- Tests act as the host through `tests/helpers/host-policy.js`.

## Extension points

| Need | Hook |
| --- | --- |
| New provider | `registerAIProviderAdapter(name, factory)` |
| Custom fetch / DNS policy | `fetchImpl` on web helpers |
| Domain vocabulary | `policyConfig` (session or per call) |
| Persist harness | `onHarnessStateChange` (or `createFileHarnessStore`) |
| Persist conversation/memory | `AgentSession#toJSON` + `AgentSession.restore` |
| Verification command | `harness.verify` / `runVerification()` |
| Tool policy | `toolHandlers`, `approve`, `validateArgs`, `onAudit` |
