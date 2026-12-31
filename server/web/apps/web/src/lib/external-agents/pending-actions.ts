import type {
  ExternalAgentPendingAction,
  ExternalAgentPendingActionDecision,
  ExternalAgentWaitingAction,
  ExternalAgentWaitingCount,
} from '@canopy/protocol/external-agents';
import {
  countWaitingActions,
  decidePendingActionForBrowser,
  listWaitingActions,
  readPendingActionForBrowser,
} from '@/lib/mcp-server/confirmation';
import type { ToolDefinition } from '@/lib/mcp-server/types';
import type { ExternalAgentsUser } from './service';

export type ExternalAgentPendingActionResult<T> =
  | { ok: true; value: T }
  | { ok: false; error: 'not_found' | 'conflict' | 'expired' };

export async function readExternalAgentPendingActionForBrowser(input: {
  user: ExternalAgentsUser;
  pendingActionId: string;
  registry?: readonly ToolDefinition[];
  now?: Date;
}): Promise<ExternalAgentPendingActionResult<ExternalAgentPendingAction>> {
  return readPendingActionForBrowser({
    userId: input.user.id,
    pendingActionId: input.pendingActionId,
    registry: input.registry,
    now: input.now,
  });
}

export async function decideExternalAgentPendingActionForBrowser(input: {
  user: ExternalAgentsUser;
  sessionId: number;
  pendingActionId: string;
  decision: ExternalAgentPendingActionDecision['decision'];
  registry?: readonly ToolDefinition[];
  now?: Date;
  waitMs?: number;
}): Promise<ExternalAgentPendingActionResult<ExternalAgentPendingAction>> {
  return decidePendingActionForBrowser({
    userId: input.user.id,
    sessionId: input.sessionId,
    pendingActionId: input.pendingActionId,
    decision: input.decision,
    registry: input.registry,
    now: input.now,
    waitMs: input.waitMs,
  });
}

export async function listExternalAgentWaitingActions(input: {
  user: ExternalAgentsUser;
  connectionId?: number;
  registry?: readonly ToolDefinition[];
  now?: Date;
}): Promise<ExternalAgentPendingActionResult<ExternalAgentWaitingAction[]>> {
  return {
    ok: true,
    value: await listWaitingActions({
      userId: input.user.id,
      connectionId: input.connectionId,
      registry: input.registry,
      now: input.now,
    }),
  };
}

export async function countExternalAgentWaitingActions(input: {
  user: ExternalAgentsUser;
  now?: Date;
}): Promise<ExternalAgentPendingActionResult<ExternalAgentWaitingCount>> {
  return {
    ok: true,
    value: {
      count: await countWaitingActions({
        userId: input.user.id,
        now: input.now,
      }),
    },
  };
}
