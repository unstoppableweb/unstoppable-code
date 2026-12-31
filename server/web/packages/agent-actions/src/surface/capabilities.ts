import type { PipelineRunLocation } from '../families/pipelines/actions';
import type { AgentMemoryReach } from '../tools/memory';
import type { AgentWatcherTriggerType } from '../watchers/catalog';

export type AgentActionExecutionScope = 'worktree' | 'directory';

export type AgentChatCreatePlacement = 'current' | 'new_worktree';

export interface AgentActionHostCapabilities {
  executionScope: AgentActionExecutionScope;
  actionTypes: readonly string[];
  botsRegistry?: boolean;
  botDecisions?: boolean;
  searchHiddenActionTypes?: readonly string[];
  chatCreatePlacements: readonly AgentChatCreatePlacement[];
  watcherTriggers: readonly AgentWatcherTriggerType[];
  watcherTargetScope: 'any' | 'current_workspace';
  split: { forked: boolean; branched: boolean };
  hiddenInstructions: boolean;
  limits: boolean;
  pullRequestStatus?: boolean;
  scheduleWakeup?: boolean;
  memory?: AgentMemoryReach;
  memoryPagination?: boolean;
  chatHistory?: boolean;
  memoryReadOnly?: boolean;
  memoryWriteOnly?: boolean;
  feed?: boolean;
  managedDelegation?: boolean;
  pipelineRunLocations?: readonly PipelineRunLocation[];
}
