/**
 * `delegate` tool factory — historical import path, now a re-export.
 *
 * The real implementation lives in the core (`src/core/orchestrator.js`) so
 * `createOrchestrator` can reuse it without violating the dependency rule
 * (the core never imports `tools/`; `tools/` only imports the core). This
 * module keeps `@rdsslab/agentkit/tools/delegate` working exactly as before.
 *
 * See docs/ORQUESTACION.md for the full contract (result shape, events,
 * cancellation, depth limits).
 */
export { createDelegateTool, DELEGATE_TOOL_NAME } from "../../src/core/orchestrator.js";
