import type {
  CuratedPipelineOrigin,
  PipelineIndexEntry,
  PipelineInfo,
} from '@canopy/protocol/pipelines';
import type { AppError } from '@canopy/protocol/app-errors';
import type { ShareFailure } from '@canopy/protocol/sharing';
import type { Pipeline } from './document';

export interface PipelineIndex {
  pipelines: PipelineIndexEntry[];
}

export interface PipelineData {
  info: PipelineInfo;
  content: Pipeline;
  rawContent?: string;
  draftReconciliation?: PipelineDraftReconciliation;
  localRunOwner?: string;
  localRunOwnerUnreadable?: true;
}

export interface IPCResult<T = void> {
  success: boolean;
  data?: T;
  error?: string;
  failure?: ShareFailure;
}

export type IPCResultWithAppError<T = void> = IPCResult<T> & {
  appError?: AppError;
};

export type PipelinePromotedReconciliationReason =
  | 'import_unreconciled'
  | 'revision_conflict'
  | 'receipt_mismatch';

export interface PipelinePromotedReconciliation {
  readonly id: string;
  readonly draftKey?: string;
  readonly kind: 'upsert' | 'import';
  readonly baseRevision: number;
  readonly latestRevision: number;
  readonly reconciliationRequired: true;
  readonly reason: PipelinePromotedReconciliationReason;
}

export type PipelineDraftReconciliation =
  | PipelinePromotedReconciliation
  | { readonly id: string; readonly reason: 'registry_unavailable' };

export type IPCResultWithOutcome<T = void> = IPCResult<T> & {
  outcome?: 'unknown';
  scheduleRefusal?: 'blocked' | 'needs_confirmation';
  stoppingScheduleIds?: string[];
  promotedPipeline?: PipelinePromotedReconciliation;
};

export interface ApprovePipelineForSchedulesRequest {
  pipelineId: string;
  revision: number;
  contentDigest: string;
  packageDigest: string | null;
  takeOverSchedules?: true;
  releaseAgentGrant?: true;
  archiveImpact?: {
    target: { projectId: string; worktreeId: string; chatIds?: string[] };
    scheduleIds: string[];
  };
}

export type ApprovePipelineForSchedulesRefusal =
  | 'not_found'
  | 'stale_revision'
  | 'content_mismatch'
  | 'package_mismatch'
  | 'agent_granted'
  | 'schedule_changed'
  | 'not_recorded';

export interface PipelineScheduleApproval {
  contentHash: string;
  revision: number;
  packageDigest?: string;
}

export type ApprovePipelineForSchedulesResult =
  IPCResult<PipelineScheduleApproval> & {
    refusal?: ApprovePipelineForSchedulesRefusal;
    schedulesKept?: string;
  };

export interface ApprovePipelineBrowserStepsRequest {
  pipelineId: string;
  revision: number;
  contentDigest: string;
  packageDigest: string | null;
}

export interface PipelineSaveInput {
  sourceRemoteId?: string;
  expectedRemoteVersion?: string | null;
  draftKey?: string;
  expectedDraftSelection?: { owner: string; revision: number };
  curatedOrigin?: CuratedPipelineOrigin;
  id?: string;
  name: string;
  description: string;
  icon: string;
  content: Pipeline;
  rawContent?: string;
  expectedRevision?: number;
  confirmAgentSchedulesStop?: string[];
  pendingScheduleInputs?: Record<string, Record<string, string>>;
  agentRequestedSave?: true;
  agentSaveRequestId?: string;
}
