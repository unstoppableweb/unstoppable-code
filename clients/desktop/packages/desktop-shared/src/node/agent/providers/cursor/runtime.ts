/*
 * In-process Cursor provider runtime assembler (CAN-9909, Lane 3 PR 6).
 */
import type { CursorRuntimePort } from '@canopy/core-runtime/node/agent/providers/cursor';
import { resolveMcpExecutable } from '@canopy/desktop-shared/node/cursor/mcp-servers';
import type { AgentProviderHostTypeAugmentationsLoaded } from '../host-type-augmentations';
import { createCursorDelegationRunner } from './cursor-runner';
import {
  cursorProcessForWorkerRun,
  getCursorWorkerRuntime,
} from './cursor-worker-runtime';
import { CursorForkContext } from './fork-context';
import {
  cursorMcpCapabilities,
  recordCursorMcpCapabilities,
} from './mcp-executable';

export type _CursorAugmentations = AgentProviderHostTypeAugmentationsLoaded;

export function createCursorProviderRuntime(): CursorRuntimePort {
  return {
    getCursorWorkerRuntime,
    cursorProcessForWorkerRun,
    createCursorDelegationRunner,
    createCursorForkContext: (scope) => new CursorForkContext(scope),
    resolveMcpExecutable,
    recordCursorMcpCapabilities,
    cursorMcpCapabilities,
  };
}
