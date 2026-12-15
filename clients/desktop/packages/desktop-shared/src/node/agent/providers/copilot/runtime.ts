/*
 * In-process Copilot provider runtime assembler (CAN-9909, Lane 3 PR 6).
 *
 * `copilot-session.ts` stays lazily imported inside `providerFor()`.
 */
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
