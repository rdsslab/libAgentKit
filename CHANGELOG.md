# Changelog

All notable versions of this project are documented in this file.

The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/) and the
project uses [semantic versioning](https://semver.org/).

---

## [0.8.3] - 2026-12-05

### Added

- **`looksDegenerate(text)`**: detects degenerate model output — fragment loops
  (",,", "'s's"), consecutive word duplications, case chaos inside tokens,
  shouting ALL-CAPS runs and glyphs from unrelated scripts. Fenced code blocks
  are stripped first so artifact answers are not penalized. Born from the
  Telegram incident where a tiny model's incoherent answers reached users
  verbatim.
- **`looksLikeAnswerFeedback(text, { policyConfig })`**: true when the message
  is pure negative feedback ("No es una buena respuesta") instead of a question.
  `prefilterWebDecision()` now refuses to search those (source
  `policy-feedback`). Hosts can add phrasings via
  `policyConfig.feedbackPhrases` (ships empty; the universal es/en set is the
  kit's).
- **`answerLanguageMismatch({ request, answer })`**: the requested language
  code when the answer violates an explicit "responde en español" style
  instruction, or null. Only fires on explicit instructions.
- **`sanitizeForTts(text)`**: strips non-pronounceable scripts and control
  characters; `TextToSpeech.synthesize()` retries once with it when a provider
  rejects the text with an unsupported-character synthesis error.
- **`AgentSession` option `qualityGate`**: `{ degenerate: true, language: "es" }`.
  Opt-in; non-streaming only. One retry with a corrective instruction; a still
  unusable retry becomes an empty answer so the existing no-answer machinery
  (web suggestion / sources fallback) takes over. Emits `quality_gate` events.

### Tests

- 328 tests / 319 pass / 0 fail (quality gates incl. real incident samples,
  feedback prefilter, TTS sanitize, gate retry semantics).

---

## [0.8.2] - 2026-12-04

### Fixed

- **`questionEntityTokens()` threw `ReferenceError: WEB_STOPWORDS is not
  defined`**: v0.7.0 moved the function into `policies.js` referencing the
  `WEB_STOPWORDS` dictionary without shipping its definition. Every call
  failed at runtime (hosts with a local copy never noticed). The linguistic
  dictionary is restored — it is mechanism vocabulary, like `NAME_STOPWORDS`,
  so it stays in the kit.

### Tests

- 319 tests / 310 pass / 0 fail (new regression test for the dictionary).

---

## [0.8.1] - 2026-12-04

### Changed

- **Domain knowledge is config, not code** (aligned with the OpenCode/Claude
  Code permission models): `namedSites`, `webIntentTerms`, `fileDescriptors`
  and `genericCapitalized` now ship EMPTY. Hosts supply their own lists via
  `policyConfig`; missing config means the structural rules only.
  Mechanism vocabulary stays as kit defaults (`codeCorrectionMarkers`,
  `taskMarkers`, `languageMarkers`) — the same category as Claude Code's
  built-in read-only command set.
- **Session propagates `policyConfig`** to `checkGrounding()`, `checkSources()`,
  the web-decision path (`looksLikeWebQuery`, `pickWebQuery`,
  `prefilterWebDecision`) and `askAgent()`/`cleanWebQuery()`. `askAgent()` also
  accepts `policyConfig` directly, so a caller that skips the session sees the
  same vocabulary.
- **`src/ia.js` is now a facade.** The 4.3k-line monolith was split into
  `src/providers/core.js` (shared helpers/presets), `src/providers/adapters.js`
  (OpenAI-compatible, Ollama native, Anthropic, Gemini) and
  `src/providers/mcp.js` (transports + `MCPToolRuntime`). `ia.js` re-exports the
  public names, so existing imports keep working.
- **`detectPromptLanguage()`** now falls back to the shared
  `detectTextLanguage()`, leaving a single linguistic dictionary in the kit.

### Fixed

- **SSRF on model/search-driven fetches.** `verifyUnverifiedCitations()` and
  `enrichWebResults()` reject loopback, private, link-local, metadata and
  reserved targets by default; `allowPrivateNetwork: true` (also accepted by
  `rescueConfig` on the session) is the explicit host opt-in for internal docs.
  New dependency-free helper: `isPrivateHost()` / `isPublicHttpUrl()`.
- **`allowedRoots` with several roots.** A cwd only had to be inside *all* of
  them; it now has to be inside *at least one*. An empty list remains
  unrestricted.

### Added

- **Filesystem-free harness context.** `createHarnessContext`,
  `mergeHarnessContext`, `harnessSnapshot`, `restoreHarnessContext` and
  `renderHarnessPrompt` turn the process artefacts into data:
  `AGENTS.md` → `instructions`, `PROGRESS.md` → `state.progress`,
  `feature_list.json` → `state.features`, `DECISIONS.md` → `state.decisions`
  and `make check` → `verify()` + `verification`. `AgentSession` accepts
  `harness`/`onHarnessStateChange` and exposes `harnessState()`,
  `updateHarness()`, `setVerification()`, `runVerification()`, `toJSON()` and
  static `restore()`. `askAgent()` accepts the same `harness` object.
- **`MemoryStore#toJSON()` / `restore()`**, so conversation state round-trips
  through JSON without a database or filesystem.
- **Optional `src/harness-file.js`** (`createFileHarnessStore`): the AGENTS/
  PROGRESS/feature/decisions layout for hosts that do have a filesystem. It is
  not imported by the core.
- **Repository harness artifacts**: `AGENTS.md`, `PROGRESS.md`, `Makefile`
  (`make check`), `feature_list.json`, `DECISIONS.md` and
  `docs/ARCHITECTURE.md`.
- **`onVerifiedHosts(hosts)` session callback**: after the official-docs rescue
  verifies citations by FETCH, the kit emits the hostnames that passed so the
  host can persist them (the "Allow always" pattern). The kit stores nothing.
- **`techHowToQuery(text, { products })`**: the product/technology list is
  caller-supplied (regex fragments allowed). Without it no question qualifies
  as a tech how-to. `docsHosts` unchanged (caller-supplied since 0.8.0).
- **`enrichWebResults(results, { skipHosts })`**: hosts without useful text are
  caller-supplied; the burned YouTube skip is gone.
- **`guidance.lineTags`** in the model profile: tags travel index-aligned with
  `guidance.system`, so task-scoped guidance needs no phrase re-parsing.
  `GUIDANCE_LINE_SIGNATURES` (model-family phrases) was removed.

### Tests

- 318 tests / 309 pass / 0 fail / 9 skipped. `tests/harness-context.test.js`
  covers the SSRF guard, multi-root terminal policy, `policyConfig`
  propagation, harness rendering/merge/snapshot/restore, session round-trips
  and the file store. `tests/helpers/host-policy.js` acts as the test host,
  injecting the vocabulary the library used to burn in.

---

## [0.6.0] - 2026-12-03

### Fixed

- **Memory embeddings no longer stall turns (H1)**: the embedding request now
  has a timeout (`MemoryStore({ timeoutMs })`, default 4 s) and a failure
  cooldown (`backoffMs`, default 60 s) that degrades to lexical search instead
  of blocking every turn up to ~10 s when the embedding endpoint is down.
  `stats()` reports `embeddingsBackoff`.
- **Unified request timeout (H17)**: `provider.responseTimeout` now feeds the
  SDK client timeout too (it previously only wrapped the promise, while the SDK
  cut the request at 60 s). Turns carrying images/audio/video get a 240 s
  default ceiling unless the host sets an explicit (lower) value.
- **Model-driven web search (H15/P1)**: with `tools.web_search` enabled and
  native tool calling detected, the model decides when to search (no
  deterministic pre-search, no keyword fallback) and receives generic guidance
  to ask the user instead of inventing data when it cannot search.
  `webDecisionWithModel` is deprecated in favour of the real tool; the
  deterministic pre-search remains the safety net for weak models
  (`webDecision: "deterministic"` restores the previous behaviour).
- **Unknown text tool calls hardened (H8)**: without the `TOOL_CALL:` prefix
  only JSON-parsable lines execute; `web_search: prose` no longer triggers a tool.
- **Hallucinated tools no longer become shell commands by default (H9)**: the
  unknown-tool → `run_command` reroute now requires
  `policy.allowBinaryReroute === true` (set by `createTerminalTool()`); custom
  handlers fail closed with `UNKNOWN_TOOL`.
- **Urgent compaction (H10)**: a provider `used_percent` above 100 caused by
  completion reservation no longer forces compaction without real prompt
  overflow (`lastProviderPromptTokens > limit`).
- **Tool-call name accumulation in streaming (H5)**: servers that resend the
  full function name in every chunk no longer produce `web_searchweb_search`.
- **Abort reaches the provider (H7)**: Anthropic/Gemini non-streaming and
  streaming-fallback calls now receive the abort signal; timeouts no longer
  leave zombie generations.
- **Raw tool history preserved (H16)**: `tool_call_id` and assistant
  `tool_calls` survive `normalizeMessageList`/`normalizePromptMessages`, so a
  host re-sending its own history produces valid provider payloads.
- **Envelope parity (H6)**: Anthropic and Gemini adapters now return the same
  diagnostics as the OpenAI-compatible one (`usage` with prompt/completion/
  context, `streamedOutput`, reasoning signals, runtime profile).
- **`truncateToolText` respects its limit (H12)**; `safeFileName` strips
  leading dots (H13); `loadDefaultRenderer().close()` no longer re-awaits a
  rejected promise; duplicated `send`/`removeServer` i18n keys removed;
  model-facing texts (`create_file` description, terminal and media errors)
  are language-neutral; `entityHints` capped at 16 entries (H11).
- **Dead code removed (D1–D5)**: unused `DEFAULT_FILE_DESCRIPTORS`,
  `lastInjectionBudget`, `appendImagesToMessages` and duplicated i18n keys.

### Added

- **Model capability detection (H14)**: `withDetectedCapabilities(provider)`
  enriches Ollama providers from `/api/tags` with the real `contextLength`,
  `capabilities.media.supportedMedia` (a model without `vision` no longer
  receives images; one with `audio` can go native) and
  `runtime.tools.nativeToolCall`. The host declaration always wins. Exported
  together with `resolveEffectiveContextLimit()`, `listOllamaModelsCached()` and
  `clearOllamaModelCache()`; `parseTextToolCall` and the new usage normalizers
  are exposed for tests via `__internalIAForTests`.
- **Context-window fallback by family (H2)**: `resolveEffectiveContextLimit()`
  gives conservative defaults (`openai-compatible` 8k, `anthropic` 200k,
  `google-gemini` 1M…) so auto-compaction and injection budgets work for
  non-Ollama providers without an explicit `contextLength`.
- **`/api/tags` cache (H4)**: `listOllamaModelsCached({ baseUrl })` caches per
  URL for 60 s; `AgentSession.setProvider()` invalidates it, emits
  `provider_changed` and re-detects capabilities for the new model on the next
  turn.
- **Persistent MCP runtime (O1)**: `MCPToolRuntime.setToolHandlers()`,
  `AIProviderMCPClient.updateToolHandlers()` and
  `askIAWithProviderMCP({ mcpClient })` let a long-lived host reuse connected
  MCP servers across turns instead of reconnecting per call.
- **Feature flags for consumers**: `AGENTKIT_FEATURES` now advertises
  `modelCapabilityDetection`, `providerChangeRedetection`,
  `modelDrivenWebDecision`, `effectiveContextFallback`, `ollamaTagsCache`,
  `adapterUsageParity`, `unifiedRequestTimeout`, `embeddingTimeout` and
  `mcpPersistentRuntime`.
- **Use-case and effectiveness test suites**: `tests/use-cases/` (vision with
  images and video, web intent, file generation, capability detection,
  compaction/history, conversation-ID contract; offline by default, live with
  `AGENTKIT_LIVE=1`) and `tests/effectiveness/` (measured before/after for each
  fix). Full report: `docs/AUDIT_2026-12.md`.

---

## [0.5.0] - 2026-11-29

### Added

- **Opt-in step decomposition**: `enhancedAskAgent({ decomposeIntoTasks: true })`
  injects a system instruction that splits large tasks into at most `maxSteps`
  small steps with goal, input, action, expected result and verification. The
  plan stays internal by default (`showSteps: false`) so code/web answers stay
  clean; `stepTemplate` accepts a string or an injectable builder. Exposed as
  `getDecompositionPrompt()` / `addSystemInstruction()` and as the
  `--decompose-steps`, `--max-steps` and `--show-steps` runner flags. All are off
  by default and recorded in diagnostics/metadata.
- **Canonical E2E replay and truncation retry**: `--replay=dir[,dir...]` re-scores
  saved artefacts with the current harness rules without calling a model and writes
  a Markdown plus JSON replay summary; `--retry-truncation` (opt-in) gives code
  tasks one retry at `2× maxTokens` (capped at 8192) when the provider or
  `detectarTruncamiento()` signals a cut. The decision lives in the injectable
  `debeReintentarPorTruncamiento()` helper and each attempt gets its own timeout.
- **Opt-in single-file web validation and bounded continuation**:
  `validateSelfContainedWeb()` flags relative stylesheets/scripts, remote
  `url(...)` and absolute URLs without treating the SVG namespace as a dependency;
  `webSelfContained` is available as a validator preset. `continueWebAnswer()`
  and `shouldContinueWeb()` resume a truncated HTML answer once with a fixed
  token budget and record every deterministic join repair separately. Exposed as
  `--require-self-contained`, `--continue-web` and `--max-continuation-tokens`
  (all off by default), and as `enhancedAskAgent()` options.
- **Richer usage and streaming diagnostics**: `usage.timing` reports native Ollama
  load/prompt-eval/eval durations in milliseconds; `streamedOutput` keeps a
  preview and `truncatedBy: "tokens" | "transport"` when an observer is present.
  `enhancedAskAgent()` also exposes English aliases (`diagnostics`,
  `appliedImprovements`, `attempts`) for the legacy Spanish fields.
- **Generic runtime profiles**: `resolveRuntimeProfile()`,
  `resolveRuntimeDefaults()`, `detectHiddenReasoning()`, `probeRuntimeProfile()`
  and the detector registry replace model-name defaults. `AgentSession` resolves
  a profile at construction and on `setProvider()`; an opt-in pre-prompt `probe`
  can refine it. `taskType` selects a semantic reasoning default that each
  adapter maps to its own wire field. `isQwen35()` / `resolveThinkOption()` and
  `model-runtime-defaults.js` were removed without a compatibility alias.
- **Explicit model profiler**: `profileModel()`, `MODEL_PROBES`,
  `DEFAULT_MODEL_PROBES` and `node tools/profile-model.mjs` run bounded reasoning,
  JSON, instruction, tool, self-contained web, code and short-context probes and
  write a loadable JSON profile. `parseRuntimeProfile()` accepts a file/object,
  preserves measurements and guidance, and `resolveRuntimeGuidance()` injects
  `guidance.system` once. The reasoning result is reused as a partial profile for
  later probes so adapters can keep them bounded. Probing is opt-in and never
  runs in `npm test`.
- **Profile A/B evaluation**: `tests/e2e/run_profile_ab.mjs` compares saved
  profiles against the same model with no profile using held-out prompts and a
  wall-clock per-task limit. Results for `lfm3-omni:2b` and `qwen3.5:4b` are in
  `tests/e2e/RESUMEN_PERFILADO_AB.md`.
- **Opt-in textual tool bridge**: `askAgent({ toolCallFallback: true })` uses a
  compact `TOOL_CALL:<tool>:<json>` protocol only when the loaded profile reports
  `tools.nativeToolCall: false`. It parses tolerant variants (including raw
  values), executes the already-secured handler, records
  `toolExecutions[].viaTextFallback` and leaves the default path untouched.
- **Opt-in task-scoped profile guidance**: `askAgent({ taskScopedGuidance: true,
  guidanceTags })` filters `guidance.system` using `guidance.byTaskType`; older
  profiles fall back to deterministic line signatures. `web-js` is separate from
  `js` so web guidance cannot leak into standalone JavaScript code tasks.
  Without the flag, all guidance lines are still injected once.
- **Opt-in web strategy from profiles**: `resolveWebStrategy()` derives per-file
  generation (slow `measurements.web.durationMs`, 768 tokens and 300 s per file),
  bounded continuation (`closedDocument: false`) and single-file validation
  (`selfContained: false`) from measured evidence. `enhancedAskAgent({
  profileWebStrategy: true })` applies it, and the canonical runner exposes
  `--profile`, `--task-scoped-guidance`, `--profile-web-strategy`,
  `--profile-web-strategy-max-duration-ms` and `--only=P06`. All are off by
  default; explicit caller flags are preserved.
- **Structured E2E diagnostics**: `buildDiagnostico()` / `resumirDiagnostico()`
  write `diagnostico.json` and a summary section per run, separating model
  failures from harness repairs (`tipo: "accion"` is a repair, not a failure).
- **Injectable harness policies**: `createPolicyConfig()`, `createIntentRouter()`,
  `detectIntent()`, `registerValidator()`, `resolveValidators()`, `VALIDATOR_PRESETS`,
  `resolveInjectionBudget()`, `createModelRegistry()` and the internal-error telemetry
  helpers (`onInternalError`, `reportInternalError`, `getInternalErrors`,
  `clearInternalErrors`). `MULTI_FILE_TEMPLATES.webTriad` names the web file set.
- **Adapter capability registry**: `ADAPTER_MEDIA_CAPABILITIES`,
  `resolveAdapterCapabilities()` and `adapterSupportsMedia()` key native media by
  adapter, never by model name; hosts can override it with `media.supportedMedia`.
- **Deterministic response repair**: `stripTrailingTopLevelCalls()` removes trailing
  `console.log` / `print` examples and `trailingOpenFence()` closes a second opening
  fence that plain parity misses. Both feed `repararRespuesta()` and keep truncation
  signals (`ejemplos_recortados`, `cerco_sin_cerrar`).
- **Agent-facing API guide**: [`docs/AGENT_API_GUIDE.md`](docs/AGENT_API_GUIDE.md) maps
  `askAgent()`, `AgentSession`, events, memory, capabilities, media, config and
  deterministic web search for AI consumers. Public functions and methods across the
  core modules, config, documents, buffers, provider layer, MCP and utilities now
  carry parameter and return JSDoc.
- **Hybrid memory and recall in `AgentSession`**: lexical search always works; cosine
  similarity is added when embeddings are available. With an Ollama provider and no
  explicit config, `nomic-embed-text` is configured automatically
  (`memory.autoEmbeddings: false` disables this). The `recall` event exposes
  `matchesPreview` per retrieved episode and both Spanish and English recall phrasings
  are recognised.
- **Context calibration and verification**: `calibration.byType` tracks chars/token
  independently for `media`, `documents`, `web` and `tools`. `countTokens` runs only
  in the uncertainty band and its exact message count is added to predicted
  injections; `createOllamaTokenCounter()` provides the `/api/tokenize` →
  `prompt_eval_count` fallback. A provider-reported overflow emits `context_overflow`.
- **Bounded injections**: web/tool recaps are capped by the free context of the turn
  (`context.injectionBudgetRatio`, default `0.6` for pre-search; tool results use
  `0.5`). `injectedContext` breaks the total down by source type.
- **Grounding**: `checkGrounding()` (exported) returns `coverage` and `confidence`
  in addition to `ok`/`unsupported`; the deterministic check needs no second LLM call.
- **Compaction hysteresis**: `compactionCooldownTurns` (default `2`) and
  `urgentCompactionPercent` (default `150`) prevent cascading compactions. An
  oversized incoming turn emits `incoming_turn_too_large` and skips compaction.
- **Compact event mode**: `eventLevel: "compact"` buffers deltas into one
  `answer_text` event, which is emitted even when the provider sends no deltas.
- **Reproducible demo**: `tests/demo/ask7.js` runs a six-turn conversation (image →
  recall → web search → direct internet question → long turn → recall after
  compaction) through the real `askAgent()` pipeline, with 26 behavioural checks
  in offline dry-run mode and optional exact token counting with local Ollama.
  A startup banner makes it explicit whether the run calls a real model or is
  simulated, with `mode=fake|real` printed on every web turn.
- **Interactive TUI (`npm run tui`)** on top of the existing engine (`askAgent`), with
  no second runtime: header with the real `cwd`/branch, scrollable history, multiline
  editor, `Ctrl+P` palette and `/` commands, turn state, `Esc`/`Ctrl+C` cancellation,
  terminal restoration and a TTY guard (no TTY exits with code 2 and a plain message).
- **Settings editable in the terminal**: providers (`ollama`, `openrouter`, `openai`,
  `openai-compatible`), model, base URL, token, mode, language, theme, capabilities,
  compaction and remote MCP servers (add, edit, trust toggle, remove). Global save
  (`0600`, masked tokens or `env:VAR`) and project save (`stripSecrets()`).
- **Two themes**, dark and light, and an optional side panel with usage, tools and
  recent files.
- **`@` to attach files** under `cwd`, plus engine approvals/questions handled in
  the TUI.
- **Optional streaming**: `onTextDelta` on `askAgent`, `askIAWithProviderMCP` and the
  OpenAI-compatible/Anthropic/Google adapters, with a fallback to the non-streaming
  path. Without a callback, the embedded path is unchanged. `onToolStart`/
  `onToolFinish` are additional observers.
- **New suites**: `tui_test.js`, `tui_engine_test.js`, `streaming_test.js` and
  `tui_pty_test.js`; `test:tui` script.

### Changed

- `detectPromptLanguage()` now uses punctuation and injectable markers instead of a
  hard-coded Spanish/English word list. `prefilterWebDecision()` no longer sends code
  reviews ("this code is wrong, fix it") to web search. `short()` counts the ellipsis
  inside its budget.
- `enhancedAskAgent()` accepts `languageHint`, `intentRouter`, `policyConfig`,
  `validatorPreset` and `validators`; its diagnostics expose the resolved task type.
- `AgentSession` shares `resolveInjectionBudget()` across web/recall/tool recaps,
  reserves output tokens and supports `groundingPolicy.minConfidence`.
- `resolveEmbeddings()` accepts `defaultEmbeddingModel`; web search tries configured
  `http-json` providers before HTML scraping in `auto` mode.
- `writeJsonFile` accepts `mode`; `saveGlobalConfig` writes the global config with `0600`.
- `src/index.js` exports `GLOBAL_CONFIG_MODE`, `resolveSecretReference`,
  `resolveConfigSecrets`, `checkGrounding` and `createOllamaTokenCounter`.
- `validateLandingWiring()` accepts ID, class, tag and attribute selectors; its checks
  are now `js_referencia_dom` and `selectores_coinciden`. P06 reports
  `cssTruncado` / `jsTruncado` when scoring embedded assets cut by the token limit.

### Removed

- Compatibility-only aliases and wrappers: `askAgentText()`, `askAIWithTools()`,
  `askIAWithMCP()`, `getSystemPromptEN()`, `getSystemPromptES()`,
  `recommendModels()` / `recommendModel()`, `PROJECT_CONFIG_LEGACY`,
  `VALIDADORES_POR_TIPO`, `MULTI_FILE_TEMPLATES.landing`, the Spanish aliases in
  `generateMultiFile()` results, the `descripcion` alias in `listTaskTypes()` and
  the legacy task-type spellings (`landing`, `webpage`, `resumen`, `reason`).
  Internal callers, tests and docs now use the canonical names.

### Notes

- Agent management and a diff viewer are not implemented: they remain future requests
  in [issue #1](https://github.com/rdsslab/libAgentKit/issues/1) and
  [issue #2](https://github.com/rdsslab/libAgentKit/issues/2).
- `Esc` aborts the model request; a child already started by `run_command` still follows
  its own timeout.
- Native Ollama (`ollama-native`) long generations need a streaming callback:
  without `onTextDelta`/`onThinking`, `/api/chat` sends headers only at the end and
  undici aborts after 300 s with `fetch failed`, regardless of `timeout` or
  `responseTimeout`. Pass `onTextDelta: () => {}` for slow models or large outputs;
  a declared runtime profile can disable hidden reasoning through the adapter.
  Documented in README and `docs/AGENT_API_GUIDE.md`.

### Fixed

- Images are no longer attached to adapters that cannot serialise them; they degrade
  with `NATIVE_MEDIA_UNSUPPORTED` instead. MCP transport/runtime shutdown failures are
  reported through the internal-error hook instead of being swallowed by empty
  `catch` blocks.
- Four harness false negatives found with three local models: narrow DOM selectors
  (lfm3 P06 57→86 %), truncated `console.log` examples (qwen P05 func 25→100 %),
  Python `readlines()` lists rejected by the behaviour driver (qwen P05 50→100 %) and
  embedded `<script>` without a closing tag discarded (deepseek P06 29→57 %). See
  `MEJORAS_HARNESS_FINAL.md` §12.7 for the model-vs-harness attribution.

### Verified

- `npm test`: 176/176 tests, including roadmap regression tests and aggregation
  checks for the E2E harness.
- Canonical E2E, `lfm3-omni:2b` local, two runs with `--temperature=0 --run-id=final`:
  P01 ✓ median 5.194 s [5.130–5.258], P02 ip ✓ / web ✓, P03 ✓ 4/4, P04 93→6,
  P05 75 / func 100, P06 83 / func 57 with three blocks. Results and raw runs in
  `tests/e2e/RESUMEN_LFM3_FINAL__final.md`.
- Canonical E2E, three local models (`lfm3-omni:2b`, `deepseek-r1:1.5b`,
  `qwen2.5-coder:3b`), `--suite=local --repeat=1 --temperature=0`, runs
  `eval-local` → `eval-local2`: qwen P05 88/25 → 100/100, deepseek P06 43/29 % →
  56/57 % with the truncated JS rescued, lfm3 P06 83/57 % → 83/86 %. Deepseek's
  missing `tool_calls` and unstable memory remain model failures. Details in
  `MEJORAS_HARNESS_FINAL.md` §12.7.
- Offline demo: 26/26 checks.

---

## [0.4.0] - 2026-11-18

### Added

- **Reproducible demo suite (`demo/01`–`demo/07`)** with per-model runs, captured
  environment/metrics and result documentation.
  - Per test/run, total and per-step duration, token usage
    (`prompt/completion/total`), `tokens_per_second`, `timing_ms`, context
    (`used/limit/percent/estimated`), rounds, tool/web diagnostics and
    validation/coherence are recorded.
  - Documentation artifacts: `demo/RESULTS.md` (pre/post-improvement comparison, by
    model/test), `demo/_results/index.json`, `demo/_results/environment.json` and
    timestamped runs plus `latest.json`.

### Changed

- **More generic and robust tool harness (no task-specific hardcoded logic):**
  - `src/terminal.js` (`run_command`): safe normalisation/tokenisation of malformed
    calls when a full line is passed in `command` (e.g. `"ip route get 1.1.1.1"`)
    into `{command,args}` **without a shell** (`spawn` with argv). Allowlist, binary
    resolution, `cwd/roots` restrictions, approval/validation hooks, secret
    redaction, time/output limits and auditing are preserved; normalisation info is
    exposed for diagnostics.
  - `src/ia.js`: recoverable handling of unknown tools (a structured error with
    guidance and the available tools instead of aborting), generic mapping of
    binary-like names to `run_command` when available, truncation of large tool
    results to reduce context pressure, and a partial result with diagnostics/metrics
    (including `usage` when available) on `max_tool_rounds_exceeded` in supported paths.
  - `src/agent.js`: budget/truncation of injected context (document recaps and
    deterministic web pre-search, configurable) and propagation of diagnostic/execution
    signals (e.g. `incomplete`, `reason`) for better observability.
- **Web search (`src/websearch.js`)**: query normalisation, detection of
  anomaly/anti-bot/challenge pages to improve fallback, better provider/config
  handling and `providersTried` reporting.
- **API/exports and configuration**: additional exports in `src/index.js` and support
  modules (`capabilities`, `config`, `clipboard`, `compaction`, `i18n`, `ollama`, `tui`)
  included in the work tree, along with adjustments to buffers/documents/artifacts and
  tests.

### Fixed

- Better tolerance for malformed tool calls and better evidence preservation (partial
  executions, usage and diagnostics) in long loops or when rounds are exhausted.

### Verified

- `npm test` (4/4 suites) after the harness changes.
- Post-improvement rerun of `demo/01`–`demo/07` (sequential, three local models):
  `qwen3:0.6b-16k` (2/7 failures), `lfm3-omni:2b` (1/7),
  `qwen3:4b-instruct-8k` (1/7), with targeted improvements in tool use/recall and
  documented variability/regressions in `demo/RESULTS.md`.

---

## [0.3.0] - 2026-11-18

### Added

- **MCP transport over stdio**: a local MCP server starts as a child process and is
  spoken to over stdin/stdout. The transport is imported on demand, so an HTTP-only
  deployment does not pay for it.
  - Input: `{ command, args, env, cwd }`. The child environment is the transport's
    (`getDefaultEnvironment`) plus what the config declares, not the host's.
  - Child stderr is ignored: a noisy MCP server does not pollute the host log.
- **Per-server trust levels**: `trusted` (default), `untrusted` and `disabled`.
  - `trusted`: tools are offered to the model and run automatically.
  - `untrusted`: tools are offered, but **every call** needs the host's decision via
    `approveToolCall`. Without an approval hook the call is refused: it fails closed,
    because "nobody is watching" is not a decision.
  - `disabled`: the server is not connected and its tools are never exposed.
- **`approveToolCall` hook**: receives `{ serverName, toolName, toolAlias, arguments }`
  and returns `true`/`false` (or `{ approved: true }`). Wired into `askAgent`,
  `askIAWithMCP`, `askIAWithProviderMCP` and `AIProviderMCPClient`.
  - A refused call never reaches the server: it is recorded as a failed execution
    (`TOOL_CALL_NOT_APPROVED`) and the model receives the reason.
- **`src/mcp.js` module**: MCP server configuration.
  - `normalizeMcpServer` / `normalizeMcpServers`: normalise name, transport, URL,
    command, arguments, environment, headers and trust level. An entry without a name
    gets the URL hostname or the command basename.
  - `findMcpConfig` / `loadMcpConfig` / `loadMcpServers`: config file reading.
  - `describeTrust`: human-readable description of each level.
- **Config file** (`~/.config/agentkit/config.json` by default):
  ```json
  {
    "mcpServers": {
      "files": { "url": "http://127.0.0.1:8931/mcp", "trust": "trusted" },
      "git": { "command": "mcp-server-git", "args": ["--repo", "/srv/repo"], "trust": "untrusted" },
      "old": { "url": "http://127.0.0.1:8932/mcp", "trust": "disabled" }
    },
    "terminal": { "allowedBinaries": ["git", "ls"] }
  }
  ```
  - Project config (`agentkit.config.json` or `.agentkit/config.json`) is **not**
    loaded unless the host opts in with `allowProjectConfig: true`: a repository can
    carry one, and a repository is not a trust boundary.
  - Invalid JSON reports the exact file path.

### Changed

- `ia.js` delegates server normalisation to `mcp.js`: one rule for name, transport and
  trust instead of two that could diverge.
- The server catalog and diagnostics now include `command` and `trust`, so a stdio
  server no longer appears with `url: null` and no trust level.

### Verified

- `dev/test/mcp_test.js`: 15 checks (trust levels, entry/map normalisation, config
  reading, invalid JSON, project config ignored by default and with explicit opt-in,
  user config, a real stdio server connected with its tools listed, a `disabled`
  server not connected, an HTTP entry without a URL with a clear error, and four
  model-driven tool-call checks: `trusted` runs, `untrusted` without a hook fails
  closed, `untrusted` approved runs, `untrusted` refused does not run).

---

## [0.2.0] - 2026-11-17

### Added

- **`run_command` tool**: runs a binary in the terminal. Inert by default: without an
  allowlist every call is refused.
  - **No shell, ever**: `spawn(bin, args, { shell: false })`. `;`, `|`, `&&` and
    backticks arrive as literal arguments, not syntax.
  - **Binary allowlist**: a name allows that binary; an absolute path allows exactly
    that file. Names resolve through a restricted PATH
    (`/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin`).
  - **No environment leakage**: the child does not inherit `process.env`; it gets a
    restricted PATH, `HOME` and the locale, plus whatever the host passes explicitly.
    Host credentials never reach the command.
  - **Approval**: `approve()` can veto each command.
  - **Limits**: timeout (30 s by default, then SIGKILL), output cap (256 KB) and a
    maximum of 10 commands per turn.
  - **Secret redaction** in output: `sk-…`, `ghp_…`, `github_pat_…`, `AKIA…`, bearer
    tokens, JWTs, private-key blocks and `*_TOKEN=…` assignments, plus any literal the
    host registers.
  - **Audit**: `onAudit()` receives every decision, including refusals.
  - Argument validation (`validateArgs`) and working-directory restriction
    (`allowedRoots`).
- **`runProcess` accepts `env` and `cwd`**: the low-level wrapper no longer depends on
  inheriting the process environment.

### Verified

- `dev/test/terminal_test.js`: 21 checks (inert tool without an allowlist, disallowed
  binary, nominal absolute path, no shell, full command line refused, host secrets
  absent in the child, timeout, output cap, redaction, approval hook, validation hook,
  audit hook, per-turn limit, restricted working directory).

---

## [0.1.0] - 2026-11-17

### Added

- **New repository**: the agent harness leaves `libOpenFusionAPI` (where it lived as
  `src/lib/server/agentKit/` in 14.3.x) and becomes a standalone package,
  `@rdsslab/agentkit`, distributed by git URL.
  - This repository is the **single source of truth** for the harness.
    `libOpenFusionAPI` consumes it as a dependency and re-exports it, so its public
    API does not change.
  - Reason for the extraction: the harness was tied to the platform's release cycle
    (DB migration → Docker rebuild → deployment), which is not the cadence a library
    consumed by bots, CLIs and agents needs.
- **`artifacts` module with the `create_file` contract**: generates PDF, image, HTML,
  text, JSON, Markdown and CSV.
  - The renderer is injected by the host (`renderPdf`, `renderImage`): the package does
    not depend on Chromium and installation stays light.
  - `loadDefaultRenderer()` starts its own renderer with `puppeteer-core` and
    `@sparticuz/chromium` via dynamic import, only if the host installed them.
  - Without a renderer, the tool responds with `ARTIFACT_RENDERER_UNAVAILABLE` instead
    of failing silently.
- **Artifact test suite** (`dev/test/artifacts_test.js`): text formats, valid and
  invalid JSON, HTML, truncation, empty content, injected renderer, renderer failure
  and tool contract.

### Changed

- **Provider layer (`ia.js`) loaded on demand**: importing the package no longer pulls
  in the OpenAI, Anthropic, Google GenAI and MCP SDKs. They load the first time
  `askAgent()` runs or when imported explicitly via `@rdsslab/agentkit/ia`. The core
  (policies, buffers, web search) stays free of provider dependencies.
- **`pdfjs-dist` is imported when a PDF is extracted, not when the package loads**: the
  legacy pdfjs bundle costs ~670 ms at load time. Importing the package went from
  693 ms to 24 ms; the cost is paid once, on the first PDF extraction.
- **`safeFileName` hardened**: `..` and `.` are rejected and replaced with the default
  name. Previously they could pass as filenames and, if the host concatenated them
  with a directory, the write escaped it.
- **MCP protocol client names** aligned with the package (`agentkit-runtime` instead
  of `openfusion-ia-runtime`).
- **Node.js requirement clarified: 22 or newer**. `pdfjs-dist` v6 uses
  `Promise.withResolvers`, absent in Node 20; on that runtime PDF reading failed with a
  message blaming the PDF ("looks damaged or protected") instead of the runtime. The
  error now states exactly that Node 22 is missing (`PDF_RUNTIME_UNSUPPORTED`).

### Verified

- `dev/test/agentkit_test.js` (hermetic: no network, no DB, no credentials) and
  `dev/test/artifacts_test.js` passing.
- Inherited behaviour unchanged: the multilingual recall and web-search policies,
  search parsers, document extraction, STT/TTS registries and video frame extraction
  are the same as in `libOpenFusionAPI` 14.3.2.

---

[0.5.0]: https://github.com/rdsslab/libAgentKit/releases/tag/v0.5.0
[0.1.0]: https://github.com/rdsslab/libAgentKit/releases/tag/v0.1.0
