import type {
  WorkerProviderHarness,
  WorkerProviderRuntime,
} from '@canopy/core-runtime/node/agent/providers/shared';

const LOADERS: Partial<
  Record<WorkerProviderHarness, () => Promise<WorkerProviderRuntime>>
> = {
  antigravity: async () =>
    (
      await import('@canopy/core-runtime/node/agent/providers/antigravity')
    ).getAntigravityWorkerRuntime(),
  claude: async () =>
    (await import('@canopy/core-runtime/node/agent/providers/claude'))
      .claudeRuntime()
      .getClaudeWorkerRuntime(),
  codex: async () =>
    (
      await import('@canopy/core-runtime/node/agent/providers/codex')
    ).getCodexWorkerRuntime(),
  copilot: async () =>
    (
      await import('@canopy/core-runtime/node/agent/providers/copilot')
    ).getCopilotWorkerRuntime(),
  cursor: async () =>
    (
      await import('@canopy/core-runtime/node/agent/providers/cursor')
    ).getCursorWorkerRuntime(),
  opencode: async () =>
    (
      await import('@canopy/core-runtime/node/agent/providers/opencode')
    ).getOpenCodeWorkerRuntime(),
};

const loaded = new Map<WorkerProviderHarness, Promise<WorkerProviderRuntime>>();

export async function workerProviderRuntimeFor(
  harness: WorkerProviderHarness,
): Promise<WorkerProviderRuntime | undefined> {
  const load = LOADERS[harness];
  if (!load) return undefined;
  let runtime = loaded.get(harness);
  if (!runtime) {
    runtime = load();
    loaded.set(harness, runtime);
  }
  return runtime;
}
