/*
 * In-process OpenCode provider runtime assembler (CAN-9909, Lane 3 PR 6).
 *
 * `opencode-session.ts` stays lazily imported inside `providerFor()`.
 */
import type { OpenCodeRuntimePort } from '@canopy/core-runtime/node/agent/providers/opencode';
import type { AgentProviderHostTypeAugmentationsLoaded } from '../host-type-augmentations';
import { snapshotOpenCodeMcpTools } from './capability-snapshot';
import { openOpenCodeMcpRoutes } from './mcp-servers';
import { createOpenCodeDelegationRunner } from './opencode-runner';
import {
  getOpenCodeWorkerRuntime,
  openCodeProcessOwner,
  openOpenCodeExecutionForWorkerRun,
  spawnOpenCodeProcessForWorkerRun,
} from './opencode-worker-runtime';
import { getOpenCodeSessionProfile } from './session-profile';

export type _OpenCodeAugmentations = AgentProviderHostTypeAugmentationsLoaded;

export function createOpenCodeProviderRuntime(): OpenCodeRuntimePort {
  return {
    getOpenCodeWorkerRuntime,
    openOpenCodeExecutionForWorkerRun,
    openCodeProcessOwner,
    spawnOpenCodeProcessForWorkerRun,
    createOpenCodeDelegationRunner,
    getOpenCodeSessionProfile,
    openOpenCodeMcpRoutes,
    snapshotOpenCodeMcpTools,
  };
}
