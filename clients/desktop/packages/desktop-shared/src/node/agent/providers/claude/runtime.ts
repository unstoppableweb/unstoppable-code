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
import {
  claudeModSurfaceBridgeFor,
  runClaudeModSurfaceCommand,
} from './claude-mod-surface-bridge';
import { requestBackgroundSnapshot } from './claude-turn-lifecycle';
import type { ClaudeRuntimePort } from './ports';

const claudeModSurfaceSession: ClaudeRuntimePort['claudeModSurfaceSession'] = (
  chat,
) => {
  const bridge = claudeModSurfaceBridgeFor(chat);
  return bridge && { lastUserMessageId: bridge.lastUserMessageId?.() };
};

export function createClaudeRuntime(): ClaudeRuntimePort {
  return Object.freeze({
    readClaudeDeliveryHistory,
    requestBackgroundSnapshot,
    claudeModSurfaceSession,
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
