import type { AgentDelegationTranscript } from '@canopy/protocol/delegation';
import type {
  ChatIngestionLagEventData,
  PlanExitRequestEvent,
  PromptSuggestionEventData,
  WorktreeData,
  WorktreeGitFailedEvent,
  WorktreeGitReadyEvent,
  WorktreeNeedsRepairEvent,
} from '@canopy/desktop-shared/types';
import type { WorktreeActionRuntime } from '../canopy-tools/worktree-actions';
import type { AgentBrokerPort } from './agent-broker-port';
import type { DelegationLiveClass } from '@canopy/desktop-shared/node/agent/delegation/live-frame-class';

export type DelegationLiveEventData = {
  delivery: string;
  liveClass: DelegationLiveClass;
};

export type DelegationDetachedEventData = {
  type: string;
  delegation: AgentDelegationTranscript;
  canopy_turn_user_message_id: string;
};

export interface AgentChatTarget {
  projectId: string;
  worktreeId: string;
  chatId: string;
}

export interface AgentInterfacePort {
  publishPromptSuggestion(
    target: AgentChatTarget,
    data: PromptSuggestionEventData,
    isCurrent?: () => boolean,
  ): void | Promise<void>;
  publishIngestionLag(
    target: AgentChatTarget,
    data: ChatIngestionLagEventData,
  ): void;
  publishDelegationLive(
    target: AgentChatTarget,
    data: DelegationLiveEventData,
  ): void;
  publishDelegationDetached(
    target: AgentChatTarget,
    data: DelegationDetachedEventData,
  ): void;
  presentPlanExit(event: PlanExitRequestEvent): void;
  publishWorktreeGitReady(event: WorktreeGitReadyEvent): void;
  publishWorktreeGitFailed(event: WorktreeGitFailedEvent): void;
  publishWorktreeNeedsRepair(event: WorktreeNeedsRepairEvent): void;
  publishWorkspaceWorktrees(
    workspaceId: string,
    worktrees: WorktreeData[],
  ): void;
  publishHookPauseChanged(
    workspaceId: string,
    worktree: WorktreeData | undefined,
  ): void;
  publishCreatedWorktreeGitReady(event: WorktreeGitReadyEvent): void;
  publishCreatedWorktreeGitFailed(event: WorktreeGitFailedEvent): void;
  publishCreatedWorktreeNeedsRepair(event: WorktreeNeedsRepairEvent): void;
  publishCreatedWorktree(workspaceId: string): void;
  readonly broker: AgentBrokerPort;
  worktreeActionRuntime(
    fields: Omit<WorktreeActionRuntime, 'getWindow' | 'interfacePort'>,
  ): WorktreeActionRuntime;
}
