import type {
  PipelineHistoryAction,
  PipelineRunAction,
} from '../families/pipelines/actions';
import type { AgentJson } from '../response';
import type { AgentActionCall } from '../surface/family';

/**
 * Why a host refused to start a pipeline run:
 *
 * - `not_found`: no pipeline the caller may run has this id. Owned
 *   definitions outside the caller's reach are reported the same way.
 * - `invalid_target`: the run can't start where it was asked to, such as a
 *   plan or task path outside the caller's task, or a missing run mode.
 * - `unsupported_scope`: the pipeline does not declare the requested scope.
 * - `owner_unavailable`: the run's owner can't be confirmed or the account
 *   is no longer a member of it.
 * - `unsupported_watchers`: inline watchers can't be armed for this run.
 * - `execution_failed`: the executor refused or failed to start the run.
 */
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

/** A started run as a caller may see it; never a host path. */
export interface AgentPipelineRunExecution {
  executionId: string;
  pipelineId: string;
  pipelineName: string;
  /** Execution status right after the start. */
  executionStatus: string;
  executionScope: 'global' | 'directory' | 'worktree';
  /** Serialized owner the run is filed under (`personal` / `org:<uuid>`). */
  owner?: string;
  projectId?: string;
  worktreeId?: string;
  eventName: string;
  startedAt: string;
  /**
   * `cloud` for a run started in the cloud (CAN-6187): `executionId` is then
   * the cloud run's operation id and `executionStatus` its admission.
   */
  location?: 'cloud';
}

export type AgentPipelineRunResult =
  | {
      status: 'started';
      execution: AgentPipelineRunExecution;
      /** Host artifact receipts for the run, when it has a task to show. */
      agentArtifacts?: AgentJson;
      /** Outcome of arming the requested inline watchers. */
      inlineWatcherSetup?: AgentJson;
    }
  | {
      status: 'rejected';
      reason: AgentPipelineRunRejectionReason;
      message: string;
    };

/**
 * The backend `pipeline.run` starts runs on. The family validates the
 * payload, including the global-run restrictions, before calling it; the
 * host resolves the caller's task and owner from trusted context, never
 * from the payload, and starts exactly one run per call.
 */
export interface AgentPipelinesPort<H> {
  run(
    request: PipelineRunAction,
    call: AgentActionCall<H>,
  ): Promise<AgentPipelineRunResult>;
  /**
   * Reads one workflow's history under the caller's `pipeline.get`
   * visibility. Never writes. A workflow the caller can't see, or that
   * does not exist, is `not_found`, with nothing that tells them apart.
   */
  history(
    request: PipelineHistoryAction,
    call: AgentActionCall<H>,
  ): Promise<AgentPipelineHistoryResult>;
}

/** A chat an actor wrote from, with its title read now. */
export type AgentPipelineHistoryChat = {
  projectId: string;
  worktreeId: string;
  chatId: string;
  /** The chat's title, or "a deleted chat" when it is gone. */
  title: string;
};

/**
 * Who made a change, as projected for a reader: never a path or content.
 * `chat` is left out (the key absent) when the reader may not read that
 * chat's project, and `agentId` comes only beside a `chat`.
 */
export type AgentPipelineHistoryActor =
  | { kind: 'person' }
  | {
      kind: 'bot';
      botId: string;
      /** The Bot's name from the registry, when it is there. */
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
  /**
   * The workflow a schedule targeted at this change, and before it; each
   * only when the reader may read that workflow.
   */
  pipelineId?: string;
  previousPipelineId?: string;
};

export type AgentPipelineHistoryLog = {
  /** Oldest first. */
  events: AgentPipelineHistoryEvent[];
  /** Events the retention bound dropped. */
  dropped: number;
};

export type AgentPipelineHistory = {
  pipelineId: string;
  /** The maker; null when no maker is known. */
  madeBy: AgentPipelineHistoryActor | null;
  workflow: AgentPipelineHistoryLog;
  /**
   * This workflow's schedules that have history and that the reader may
   * list: current ones, then removed ones (`removed: true`) the reader
   * could list live with the target and owner kept beside their history.
   */
  schedules: {
    scheduleId: string;
    removed: boolean;
    log: AgentPipelineHistoryLog;
  }[];
};

export type AgentPipelineHistoryResult =
  | { status: 'found'; history: AgentPipelineHistory }
  | { status: 'not_found' };
