import type { CopilotRuntimePort } from '@canopy/core-runtime/node/agent/providers/copilot';
import type { AgentProviderHostTypeAugmentationsLoaded } from '../host-type-augmentations';
import { createCopilotDelegationRunner } from './copilot-runner';
import { getCopilotWorkerRuntime } from './copilot-worker-runtime';
import { buildCopilotMcpServers } from './mcp-servers';

export type _CopilotAugmentations = AgentProviderHostTypeAugmentationsLoaded;

export function createCopilotProviderRuntime(): CopilotRuntimePort {
  return {
    getCopilotWorkerRuntime,
    createCopilotDelegationRunner,
    buildCopilotMcpServers,
  };
}
