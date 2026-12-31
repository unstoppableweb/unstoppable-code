import type { RuntimeModule } from '@canopy/core-runtime';
import { createWorkerAgentCopilotConnectionModule } from '@canopy/core-runtime/node/agent/providers';

export function createDaemonAgentCopilotConnection(): RuntimeModule {
  return createWorkerAgentCopilotConnectionModule();
}
