import { createContext } from 'react';
import type {
  AgentDelegationSnapshot,
  AgentDelegationStatus,
  DelegationWorkspaceChanges,
} from '@canopy/protocol/delegation';
import {
  AGENT_ACTIVITY_STOP_ALL_FAILED_LABEL,
  DELEGATED_AGENT_STOP_FAILED_LABEL,
} from '@canopy/ui-shared/components';
import {
  stopAllCloudDelegations,
  stopCloudDelegation,
} from '@/cloud-chats/cloud-delegation-stop';
import {
  holdMessagesForStop,
  holdMessagesForStopAll,
} from '@/components/subagents/hold-queued-messages';
import { isWebCoreScope } from '@/lib/chat-authority';
import { extractIpcErrorMessage } from '@/lib/errors';
import {
  chatFailurePlace,
  raiseActionFailure,
} from '@/stores/actionFailureStore';
import type { DisplayBlock, TurnGroupOrMessage } from './types';

export interface ManagedDelegationChatTarget {
  readonly projectId: string;
  readonly worktreeId: string;
  readonly chatId: string;
}

export interface ManagedDelegationStopState {
  readonly liveDelegationIds: readonly string[];
  readonly withLiveDescendants: readonly string[];
}

export interface ManagedDelegationStopControls {
  readonly target: ManagedDelegationChatTarget;
  readonly withLiveDescendants: ReadonlySet<string>;
  readonly worktreeDetails: boolean;
  readonly liveSnapshots?: ReadonlyMap<string, AgentDelegationSnapshot>;
  readonly liveEpochs?: ReadonlyMap<string, number>;
  readonly ownDelegationIds?: ReadonlySet<string>;
}

export const ManagedDelegationStopContext =
  createContext<ManagedDelegationStopControls | null>(null);

interface DelegationEntry {
  readonly status: AgentDelegationStatus;
  readonly parentDelegationId?: string;
  readonly runGeneration: number;
}

function isLiveStatus(status: AgentDelegationStatus): boolean {
  return status === 'pending' || status === 'running';
}

export function selectManagedDelegationStopState(
  groups: readonly TurnGroupOrMessage[],
  liveSnapshots?: ReadonlyMap<string, AgentDelegationSnapshot>,
): ManagedDelegationStopState {
  const latest = new Map<string, DelegationEntry>();
  const visit = (block: DisplayBlock): void => {
    if (block.type === 'delegated_agent_call') {
      const runGeneration = block.runGeneration ?? 1;
      const previous = latest.get(block.delegationId);
      const live = liveSnapshots?.get(block.delegationId);
      if (!previous || runGeneration >= previous.runGeneration) {
        latest.set(block.delegationId, {
          status:
            live !== undefined && (live.runGeneration ?? 1) >= runGeneration
              ? live.status
              : block.status,
          ...(block.parentDelegationId !== undefined
            ? { parentDelegationId: block.parentDelegationId }
            : {}),
          runGeneration,
        });
      }
    }
    if ('subBlocks' in block) block.subBlocks.forEach(visit);
  };
  for (const group of groups) {
    const messages =
      group.kind === 'turn-group' ? group.assistantMessages : [group.message];
    for (const message of messages) message.blocks.forEach(visit);
  }
  const liveDelegationIds: string[] = [];
  const withLiveDescendants = new Set<string>();
  latest.forEach((entry: DelegationEntry, delegationId: string): void => {
    if (!isLiveStatus(entry.status)) return;
    liveDelegationIds.push(delegationId);
    const seen = new Set<string>([delegationId]);
    let parent: string | undefined = entry.parentDelegationId;
    while (parent !== undefined && !seen.has(parent)) {
      withLiveDescendants.add(parent);
      seen.add(parent);
      const parentEntry: DelegationEntry | undefined = latest.get(parent);
      parent = parentEntry?.parentDelegationId;
    }
  });
  return {
    liveDelegationIds,
    withLiveDescendants: Array.from(withLiveDescendants).sort(),
  };
}

export function selectManagedDelegationIds(
  groups: readonly TurnGroupOrMessage[],
): string[] {
  const ids = new Set<string>();
  const visit = (block: DisplayBlock): void => {
    if (block.type === 'delegated_agent_call') ids.add(block.delegationId);
    if ('subBlocks' in block) block.subBlocks.forEach(visit);
  };
  for (const group of groups) {
    const messages =
      group.kind === 'turn-group' ? group.assistantMessages : [group.message];
    for (const message of messages) message.blocks.forEach(visit);
  }
  return Array.from(ids).sort();
}

function reportStopFailure(
  target: ManagedDelegationChatTarget,
  lead: string,
  detail: string,
): void {
  const details = detail.trim();
  raiseActionFailure(chatFailurePlace(target), {
    source: 'chat-helper-agent-stop',
    message: lead,
    ...(details === '' ? {} : { details }),
  });
}

export async function requestManagedDelegationStop(
  target: ManagedDelegationChatTarget,
  delegationId: string,
): Promise<boolean> {
  holdMessagesForStop(target, target.chatId, delegationId);
  if (isWebCoreScope(target.projectId)) {
    const result = await stopCloudDelegation(target, delegationId);
    if (result.ok) return true;
    reportStopFailure(target, DELEGATED_AGENT_STOP_FAILED_LABEL, result.error);
    return false;
  }
  try {
    const result = await window.api.managedDelegation.stop({
      projectId: target.projectId,
      worktreeId: target.worktreeId,
      chatId: target.chatId,
      delegationId,
    });
    if (result.ok) return true;
    reportStopFailure(target, DELEGATED_AGENT_STOP_FAILED_LABEL, result.error);
    return false;
  } catch (error: unknown) {
    reportStopFailure(
      target,
      DELEGATED_AGENT_STOP_FAILED_LABEL,
      extractIpcErrorMessage(error),
    );
    return false;
  }
}

export async function requestManagedDelegationStopAll(
  target: ManagedDelegationChatTarget,
): Promise<boolean> {
  holdMessagesForStopAll(target.chatId);
  if (isWebCoreScope(target.projectId)) {
    const result = await stopAllCloudDelegations(target);
    if (result.ok) return true;
    reportStopFailure(
      target,
      AGENT_ACTIVITY_STOP_ALL_FAILED_LABEL,
      result.error,
    );
    return false;
  }
  try {
    const result = await window.api.managedDelegation.stopAll({
      projectId: target.projectId,
      worktreeId: target.worktreeId,
      chatId: target.chatId,
    });
    if (result.ok) return true;
    reportStopFailure(
      target,
      AGENT_ACTIVITY_STOP_ALL_FAILED_LABEL,
      result.error,
    );
    return false;
  } catch (error: unknown) {
    reportStopFailure(
      target,
      AGENT_ACTIVITY_STOP_ALL_FAILED_LABEL,
      extractIpcErrorMessage(error),
    );
    return false;
  }
}

export async function requestManagedDelegationChanges(
  target: ManagedDelegationChatTarget,
  delegationId: string,
  revision: string,
): Promise<DelegationWorkspaceChanges> {
  const result = await window.api.managedDelegation.changes({
    projectId: target.projectId,
    worktreeId: target.worktreeId,
    delegationId,
    revision,
  });
  if (!result.ok) throw new Error(result.error);
  return result.changes;
}
