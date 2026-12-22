import type { RuntimeModule } from '@canopy/core-runtime';
import { createWorkerAgentCopilotConnectionModule } from '@canopy/core-runtime/node/agent/providers';

/**
 * The Copilot connection's attempts (CAN-9909, Option A): admission,
 * serialization, expiry and cancellation. It composes no credential store,
 * device flow or runtime; Electron main's proven peer runs each attempt
 * under the ticket this issues.
 */
export function createDaemonAgentCopilotConnection(): RuntimeModule {
  return createWorkerAgentCopilotConnectionModule();
}
