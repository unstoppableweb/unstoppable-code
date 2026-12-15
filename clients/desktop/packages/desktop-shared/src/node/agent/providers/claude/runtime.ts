/*
 * In-process Claude runtime assembler (CAN-9909, Lane 3 PR 4a).
 *
 * Only the composing host (`desktop-runtime.ts` on Electron main, or the core
 * daemon's agent host) imports this module, and installs what it returns with
 * `configureClaudeRuntime` from `@canopy/core-runtime/node/agent/providers/claude`.
 */
import { readClaudeDeliveryHistory } from './claude-delivery-history';
import {
  captureClaudeStopFence,
  getContextUsageForClaudeSession,
  interruptClaudeSessionForStop,
  isClaudeStopFenceCurrent,
  stopNativeSubagentForClaudeSession,
  stopTaskForClaudeSession,
} from './claude-session';
import { getClaudeWorkerRuntime } from './claude-worker-runtime';
import { runClaudeModSurfaceCommand } from './claude-mod-surface-bridge';
import { requestBackgroundSnapshot } from './claude-turn-lifecycle';
import type { ClaudeRuntimePort } from './ports';

export function createClaudeRuntime(): ClaudeRuntimePort {
  return Object.freeze({
    readClaudeDeliveryHistory,
    requestBackgroundSnapshot,
    runClaudeModSurfaceCommand,
    getClaudeWorkerRuntime,
    captureClaudeStopFence,
    isClaudeStopFenceCurrent,
    interruptClaudeSessionForStop,
    getContextUsageForClaudeSession,
    stopTaskForClaudeSession,
    stopNativeSubagentForClaudeSession,
  });
}
