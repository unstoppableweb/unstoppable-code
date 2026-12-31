import type { AgentSession } from '@canopy/core-runtime/node/agent/session';
import { claudeRuntime } from '@canopy/core-runtime/node/agent/providers/claude';
import type {
  ClaudeStopFence,
  ClaudeStopOutcome,
} from '@canopy/desktop-shared/node/agent/providers/claude/claude-session';

export type { ClaudeStopFence };

const heldFences = new WeakMap<ClaudeStopFence, ClaudeStopFence>();

function handleFor(fence: ClaudeStopFence): ClaudeStopFence {
  const handle: ClaudeStopFence = {
    processOwner: Symbol('stop fence handle'),
    turnId: fence.turnId,
    userMessageId: fence.userMessageId,
    turnEpoch: fence.turnEpoch,
  };
  heldFences.set(handle, fence);
  return handle;
}

export function captureClaudeStopFence(
  session: AgentSession | undefined,
): ClaudeStopFence | undefined {
  const fence = claudeRuntime().captureClaudeStopFence(session);
  return fence ? handleFor(fence) : undefined;
}

export function isClaudeStopFenceCurrent(
  session: AgentSession | undefined,
  fence: ClaudeStopFence,
): boolean {
  return claudeRuntime().isClaudeStopFenceCurrent(
    session,
    heldFences.get(fence) ?? fence,
  );
}

export async function interruptClaudeSessionForStop(
  session: AgentSession | undefined,
  fence?: ClaudeStopFence,
): Promise<ClaudeStopOutcome> {
  const outcome = await claudeRuntime().interruptClaudeSessionForStop(
    session,
    fence === undefined ? undefined : (heldFences.get(fence) ?? fence),
  );
  if (outcome.outcome === 'not-native-claude') return outcome;
  return { outcome: outcome.outcome, fence: fence ?? handleFor(outcome.fence) };
}

export function cancelTurnOnWorker(session: AgentSession): Promise<void> {
  return session.cancel();
}
