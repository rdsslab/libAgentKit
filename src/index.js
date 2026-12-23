/**
 * @rdsslab/agentkit — public API (paso 2, §2). Small surface by contract:
 * agent/session factory, two providers, tool definition, artifact helpers and
 * the error type. Everything else is internal; optional modules live outside
 * the core and are never imported here (§11.7).
 */

export { createAgent, AgentSession } from "./core/session.js";
export { createOrchestrator, createDelegateTool, DELEGATE_TOOL_NAME } from "./core/orchestrator.js";
export { createRuntime } from "./runtime/runtime.js";
export { createMemoryStore } from "./runtime/store-memory.js";
export { createFileStore } from "./runtime/store-file.js";
export { createOllamaProvider } from "./providers/ollama.js";
export { createOpenAICompatibleProvider } from "./providers/openai-compat.js";
export { suggestLimits, suggestBehaviorPolicy, detectHostHints } from "./providers/model-profile.js";
export { suggestLimitsForOllamaModel } from "./providers/capabilities.js";
export { defineTool, createToolRegistry, AskUserSignal } from "./core/tools.js";
export { ASK_USER_TOOL_NAME, createAskUserTool } from "./core/ask-user.js";
export { createArtifact, assembleArtifact, sanitizeFilename, chunkArtifact } from "./core/artifacts.js";
export { AgentKitError, ERROR_CODES, WARNING_CODES } from "./contracts/errors.js";
export { ENVELOPE_VERSION, STATUS, STATUS_REASON, ENVELOPE_LANGUAGES, validateEnvelope, artifactBlock } from "./contracts/envelope.js";
export { EVENT_TYPES } from "./contracts/events.js";
export { DEFAULT_LIMITS, resolveLimits } from "./core/limits.js";
export { kitCapabilities, KIT_CAPABILITIES } from "./core/capabilities.js";
export { STATE_KIND, STATE_VERSION } from "./core/state.js";
export { estimateTokens } from "./core/compaction.js";
export { resolveInputBudget, capTail, capHeadTail } from "./core/budget.js";
