/*
 * Compatibility names for the worker-owned Codex runtime (CAN-4117). The
 * runtime lives in `@canopy/desktop-shared/node/agent/providers/codex` and is
 * reached through `@canopy/core-runtime/node/agent/providers/codex`; callers
 * and test mocks keep importing this module.
 */
export {
  codexRuntimeForWorkerRun,
  CodexRuntimeOutsideWorkerError,
  type CodexWorkerRunEntry,
  acquireCodexWorkerRuntime as getCodexRuntimeService,
  onCodexWorkerRuntimeReplaced as onCodexRuntimeServiceReplaced,
  resetCodexWorkerRuntimeForTests as resetCodexRuntimeServiceForTests,
  shutdownCodexWorkerRuntime as shutdownCodexRuntimeService,
} from '@canopy/core-runtime/node/agent/providers/codex';
