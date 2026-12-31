import type {
  PipelineHistoryAction,
  PipelineRunAction,
} from '../families/pipelines/actions';
import type { AgentJson } from '../response';
import type { AgentActionCall } from '../surface/family';

export const PIPELINE_RUN_REJECTION_REASONS = [
  'not_found',
  'invalid_target',
  'unsupported_scope',
  'owner_unavailable',
  'unsupported_watchers',
  'execution_failed',
] as const;

export type AgentPipelineRunRejectionReason =
  (typeof PIPELINE_RUN_REJECTION_REASONS)[number];

export interface AgentPipelineRunExecution {
  executionId: string;
  pipelineId: string;
  pipelineName: string;
  executionStatus: string;
  executionScope: 'global' | 'directory' | 'worktree';
  owner?: string;
  projectId?: string;
  worktreeId?: string;
  eventName: string;
  startedAt: string;
  location?: 'cloud';
}

export type AgentPipelineRunResult =
  | {
      status: 'started';
      execution: AgentPipelineRunExecution;
      agentArtifacts?: AgentJson;
      inlineWatcherSetup?: AgentJson;
    }
  | {
      status: 'rejected';
      reason: AgentPipelineRunRejectionReason;
      message: string;
    };

export interface AgentPipelinesPort<H> {
  run(
    request: PipelineRunAction,
    call: AgentActionCall<H>,
  ): Promise<AgentPipelineRunResult>;
  history(
    request: PipelineHistoryAction,
    call: AgentActionCall<H>,
  ): Promise<AgentPipelineHistoryResult>;
}

export type AgentPipelineHistoryChat = {
  projectId: string;
  worktreeId: string;
  chatId: string;
  title: string;
};

export type AgentPipelineHistoryActor =
  | { kind: 'person' }
  | {
      kind: 'bot';
      botId: string;
      name?: string;
      chat?: AgentPipelineHistoryChat;
    }
  | { kind: 'agent'; chat?: AgentPipelineHistoryChat; agentId?: string }
  | { kind: 'workflow_assistant'; chat?: AgentPipelineHistoryChat }
  | { kind: 'web_mcp'; clientName: string }
  | { kind: 'system'; reason: 'migration' | 'conversion' | 'install' };

export type AgentPipelineHistoryEvent = {
  change: string;
  actor: AgentPipelineHistoryActor;
  via: string;
  at: string;
  pipelineId?: string;
  previousPipelineId?: string;
};

export type AgentPipelineHistoryLog = {
  events: AgentPipelineHistoryEvent[];
  dropped: number;
};

export type AgentPipelineHistory = {
  pipelineId: string;
  madeBy: AgentPipelineHistoryActor | null;
  workflow: AgentPipelineHistoryLog;
  schedules: {
    scheduleId: string;
    removed: boolean;
    log: AgentPipelineHistoryLog;
  }[];
};

export type AgentPipelineHistoryResult =
  | { status: 'found'; history: AgentPipelineHistory }
  | { status: 'not_found' };
