import type { RuntimeModule } from '@canopy/core-runtime';
import { createWorkerAgentProviderUsageModule } from '@canopy/core-runtime/node/agent/providers';

export function createDaemonAgentProviderUsage(): RuntimeModule {
  return createWorkerAgentProviderUsageModule();
}
