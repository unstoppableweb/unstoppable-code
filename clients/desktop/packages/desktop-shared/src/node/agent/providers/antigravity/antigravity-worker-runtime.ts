import type { AgentProvider } from '@canopy/core-runtime/node/agent/session';
import {
  antigravityHostPort,
  type WorkerProviderRuntime,
} from '@canopy/core-runtime/node/agent/providers/antigravity';

const runtime: WorkerProviderRuntime = {
  harness: 'antigravity',
  async providerFor(): Promise<AgentProvider> {
    antigravityHostPort().workerContext.assertAgentWorkerContext(
      'AntigravityWorkerRuntime.providerFor',
    );
    const { AntigravityProvider } = await import('./antigravity-session');
    return new AntigravityProvider();
  },
};

export function getAntigravityWorkerRuntime(): WorkerProviderRuntime {
  return runtime;
}
