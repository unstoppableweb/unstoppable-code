import {
  isPlanDiagramArtifacts,
  type PlanCommentAnchor,
  type PlanCommentAnchorState,
  type PlanCommentAuthorKind,
  type PlanCommentRemoteAuthor,
  type PlanCommentThreadStatus,
  type PlanDiagramArtifacts,
} from '@canopy/protocol/plans';
import {
  PlanRecordSchema,
  type PlanRecord,
} from '@canopy/protocol/canopy-core';
import type { StoredPlan } from './stored-plan';

/*
 * The tracked plan record as desktop and the daemon read it: the stored plan
 * shapes, the reader guard, the diagram normalization and the portable record.
 * Dependency free, so the renderer, Electron main and the daemon all use the
 * same filter.
 */

export type TrackedPlanSource =
  | 'copilot'
  | 'antigravity'
  | 'opencode'
  | 'cursor'
  | 'claude'
  | 'codex'
  | 'ollama'
  | 'pipeline'
  | 'imported'
  | 'detected';

export type TrackedPlanReviewStatus = 'pending' | 'approved' | 'dismissed';

export type PlanEditSource = 'agent' | 'pipeline';

export interface TrackedPlanRevisionData {
  /** Canonical proposal event identity, retained to reconcile projection retries. */
  proposalRequestId?: string;
  revisionNumber: number;
  content: string;
  source: TrackedPlanSource;
  reviewStatus: TrackedPlanReviewStatus;
  createdAt: string;
  approvedAt?: string;
  dismissedAt?: string;
}

/**
 * Sync lifecycle of a tracked plan's cloud copy. Local-only metadata; not part
 * of any shared-plan DTO.
 */
export type TrackedPlanShareSyncStatus =
  | 'pending'
  | 'syncing'
  | 'synced'
  | 'error';

/**
 * Link/sync metadata persisted on a local tracked plan so the local copy can
 * link to and keep its Canopy Cloud server copy revised. Stored locally only
 * (never sent as part of a shared-plan DTO).
 */
export interface TrackedPlanShareState {
  /** Canopy Cloud server id the plan was shared to. */
  serverId: string;
  /** Server-generated external id of the shared-plan copy. */
  remoteId: string;
  shareScope: 'private' | 'team' | 'organization';
  /** Team target id for team-owned shares, retained for 404 recreate recovery. */
  teamId?: string;
  /** Organization target id for organization-owned shares, retained for 404 recreate recovery. */
  organizationId?: string;
  syncStatus: TrackedPlanShareSyncStatus;
  lastSyncedAt?: string;
  lastSyncedLocalRevisionNumber?: number;
  lastSyncedRemoteRevisionNumber?: number;
  lastSyncedSnapshotHash?: string;
  lastSyncError?: string;
}

export interface TrackedPlanData {
  id: string;
  projectId: string;
  worktreeId: string;
  source: TrackedPlanSource;
  /** Canonical chat identity for recovering implicit Cursor proposal projection. */
  proposalChatId?: string;
  title: string;
  content: string;
  reviewStatus: TrackedPlanReviewStatus;
  createdAt: string;
  updatedAt: string;
  latestRevisionNumber: number;
  approvedAt?: string;
  dismissedAt?: string;
  revisions: TrackedPlanRevisionData[];
  linkedExecutionIds: string[];
  hidden?: boolean;
  /** Generated, derived diagram artifacts keyed by source revision. */
  diagrams?: PlanDiagramArtifacts;
  /** Persistent comment threads on the plan document. */
  commentThreads?: PlanCommentThread[];
  /** Which actor produced the latest content. */
  lastEditSource?: PlanEditSource;
  /**
   * Repo-relative path of the originating file for `imported`/`detected`
   * plans. Absent for agent/pipeline plans. For `detected` plans this is half
   * of the dedup key (`sourceRepoId` + `sourceFilePath`).
   */
  sourceFilePath?: string;
  /**
   * Repo id the source file lives in (`WORKSPACE_ROOT_REPO_ID` for the
   * workspace-root repo). Absent for agent/pipeline plans.
   */
  sourceRepoId?: string;
  /**
   * Cloud share link/sync metadata. Absent until the plan is shared.
   * Backward-compatible optional data: plan JSON files written before this
   * field existed (and `TrackedPlansFile.version` 1) must still load.
   */
  share?: TrackedPlanShareState;
}

export interface PlanComment {
  id: string;
  author: PlanCommentAuthorKind;
  /** Present when `author === 'remote'`: the teammate's server identity. */
  remoteAuthor?: PlanCommentRemoteAuthor;
  body: string;
  createdAt: string;
  /** User draft not yet submitted to the chat agent. Renderer-only. */
  staged?: boolean;
  /**
   * Renderer-only (CAN-393): set once a `'remote'` (teammate) comment has been
   * handed to the chat agent, so it is counted/submitted exactly once — the
   * remote-author analogue of clearing `staged` on the owner's own drafts.
   * Never sent on the wire.
   */
  submittedToChat?: boolean;
}

export interface PlanCommentThread {
  id: string;
  status: PlanCommentThreadStatus;
  createdAt: string;
  anchor: PlanCommentAnchor;
  anchorState: PlanCommentAnchorState;
  comments: PlanComment[];
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function isPlanCommentThreadArray(
  value: unknown,
): value is PlanCommentThread[] {
  if (!Array.isArray(value)) return false;
  return value.every((thread) => {
    if (!isRecord(thread)) return false;
    if (!isRecord(thread.anchor)) return false;
    return (
      typeof thread.id === 'string' &&
      (thread.status === 'open' || thread.status === 'resolved') &&
      typeof thread.createdAt === 'string' &&
      typeof thread.anchor.quote === 'string' &&
      (thread.anchorState === 'matched' || thread.anchorState === 'outdated') &&
      Array.isArray(thread.comments)
    );
  });
}

// --- Tracked plan reader guard (moved from main's plan-persistence) ---------

function isTrackedPlanReviewStatus(
  value: unknown,
): value is TrackedPlanReviewStatus {
  return value === 'pending' || value === 'approved' || value === 'dismissed';
}

function isTrackedPlanSource(value: unknown): value is TrackedPlanSource {
  return (
    value === 'copilot' ||
    value === 'claude' ||
    value === 'codex' ||
    value === 'opencode' ||
    value === 'cursor' ||
    value === 'ollama' ||
    value === 'antigravity' ||
    value === 'pipeline' ||
    value === 'imported' ||
    value === 'detected'
  );
}

function isTrackedPlanShareSyncStatus(
  value: unknown,
): value is TrackedPlanShareSyncStatus {
  return (
    value === 'pending' ||
    value === 'syncing' ||
    value === 'synced' ||
    value === 'error'
  );
}

function isTrackedPlanShareState(
  value: unknown,
): value is TrackedPlanShareState {
  if (!isRecord(value)) {
    return false;
  }

  return (
    typeof value.serverId === 'string' &&
    typeof value.remoteId === 'string' &&
    (value.shareScope === 'private' ||
      value.shareScope === 'team' ||
      value.shareScope === 'organization') &&
    (value.teamId === undefined || typeof value.teamId === 'string') &&
    (value.organizationId === undefined ||
      typeof value.organizationId === 'string') &&
    isTrackedPlanShareSyncStatus(value.syncStatus) &&
    (value.lastSyncedAt === undefined ||
      typeof value.lastSyncedAt === 'string') &&
    (value.lastSyncedLocalRevisionNumber === undefined ||
      typeof value.lastSyncedLocalRevisionNumber === 'number') &&
    (value.lastSyncedRemoteRevisionNumber === undefined ||
      typeof value.lastSyncedRemoteRevisionNumber === 'number') &&
    (value.lastSyncedSnapshotHash === undefined ||
      typeof value.lastSyncedSnapshotHash === 'string') &&
    (value.lastSyncError === undefined ||
      typeof value.lastSyncError === 'string')
  );
}

function isTrackedPlanRevisionData(
  value: unknown,
): value is TrackedPlanRevisionData {
  if (!isRecord(value)) {
    return false;
  }

  return (
    (value.proposalRequestId === undefined ||
      (typeof value.proposalRequestId === 'string' &&
        value.proposalRequestId.length > 0 &&
        value.proposalRequestId.length <= 256)) &&
    typeof value.revisionNumber === 'number' &&
    typeof value.content === 'string' &&
    isTrackedPlanSource(value.source) &&
    isTrackedPlanReviewStatus(value.reviewStatus) &&
    typeof value.createdAt === 'string' &&
    (value.approvedAt === undefined || typeof value.approvedAt === 'string') &&
    (value.dismissedAt === undefined || typeof value.dismissedAt === 'string')
  );
}

export function isTrackedPlanData(value: unknown): value is TrackedPlanData {
  if (!isRecord(value)) {
    return false;
  }

  return (
    typeof value.id === 'string' &&
    typeof value.projectId === 'string' &&
    typeof value.worktreeId === 'string' &&
    isTrackedPlanSource(value.source) &&
    (value.proposalChatId === undefined ||
      (typeof value.proposalChatId === 'string' &&
        value.proposalChatId.length > 0 &&
        value.proposalChatId.length <= 256)) &&
    typeof value.title === 'string' &&
    typeof value.content === 'string' &&
    isTrackedPlanReviewStatus(value.reviewStatus) &&
    typeof value.createdAt === 'string' &&
    typeof value.updatedAt === 'string' &&
    typeof value.latestRevisionNumber === 'number' &&
    (value.approvedAt === undefined || typeof value.approvedAt === 'string') &&
    (value.dismissedAt === undefined ||
      typeof value.dismissedAt === 'string') &&
    Array.isArray(value.revisions) &&
    value.revisions.every((revision) => isTrackedPlanRevisionData(revision)) &&
    Array.isArray(value.linkedExecutionIds) &&
    value.linkedExecutionIds.every((entry) => typeof entry === 'string') &&
    (value.hidden === undefined || typeof value.hidden === 'boolean') &&
    (value.diagrams === undefined || isPlanDiagramArtifacts(value.diagrams)) &&
    (value.commentThreads === undefined ||
      isPlanCommentThreadArray(value.commentThreads)) &&
    (value.lastEditSource === undefined ||
      value.lastEditSource === 'agent' ||
      value.lastEditSource === 'pipeline') &&
    (value.share === undefined || isTrackedPlanShareState(value.share)) &&
    (value.sourceFilePath === undefined ||
      typeof value.sourceFilePath === 'string') &&
    (value.sourceRepoId === undefined || typeof value.sourceRepoId === 'string')
  );
}

/** A stored plan desktop can type; any other plan is left out of reads. */
export function toTrackedPlan(plan: StoredPlan | null): TrackedPlanData | null {
  return plan && isTrackedPlanData(plan) ? withReadableDiagrams(plan) : null;
}

/**
 * A diagram's `generatedAt` and `error` as their readers show them: the store
 * never checks either, so a value that isn't a string is left out rather than
 * handed to a view as something else (CAN-4167).
 */
function withReadableDiagrams(plan: TrackedPlanData): TrackedPlanData {
  const diagrams = plan.diagrams;
  if (!diagrams) return plan;
  let changed = false;
  const next: PlanDiagramArtifacts = { ...diagrams };
  for (const key of ['sequence', 'logicDiff', 'dataModelDiff'] as const) {
    const artifact = next[key];
    if (!artifact) continue;
    const { generatedAt, error, ...rest } = artifact;
    if (
      (generatedAt === undefined || typeof generatedAt === 'string') &&
      (error === undefined || typeof error === 'string')
    )
      continue;
    changed = true;
    Object.assign(next, {
      [key]: {
        ...rest,
        ...(typeof generatedAt === 'string' ? { generatedAt } : {}),
        ...(typeof error === 'string' ? { error } : {}),
      },
    });
  }
  return changed ? { ...plan, diagrams: next } : plan;
}

export function readablePlans(plans: readonly StoredPlan[]): TrackedPlanData[] {
  return plans.flatMap((plan) => {
    const tracked = toTrackedPlan(plan);
    return tracked ? [tracked] : [];
  });
}

/**
 * A stored plan as the portable record. A plan that an early import build
 * saved with a host path as its source file keeps everything but that path,
 * which no portable record carries. Null when the plan still doesn't fit.
 */
export function toPlanRecord(plan: TrackedPlanData): PlanRecord | null {
  const parsed = PlanRecordSchema.safeParse(plan);
  if (parsed.success) return parsed.data;
  const { sourceFilePath, ...withoutHostPath } = plan;
  if (sourceFilePath === undefined) return null;
  const repaired = PlanRecordSchema.safeParse(withoutHostPath);
  return repaired.success ? repaired.data : null;
}

function markDiagramsStale(
  diagrams: PlanDiagramArtifacts | undefined,
): PlanDiagramArtifacts | undefined {
  if (!diagrams) return diagrams;
  const next: PlanDiagramArtifacts = {};
  if (diagrams.sequence) {
    next.sequence = { ...diagrams.sequence, status: 'stale' };
  }
  if (diagrams.logicDiff) {
    next.logicDiff = { ...diagrams.logicDiff, status: 'stale' };
  }
  if (diagrams.dataModelDiff) {
    next.dataModelDiff = { ...diagrams.dataModelDiff, status: 'stale' };
  }
  return next;
}

export function reevaluateCommentAnchors(
  threads: PlanCommentThread[] | undefined,
  content: string,
): PlanCommentThread[] | undefined {
  if (!threads || threads.length === 0) {
    return threads;
  }
  return threads.map((thread) => {
    // Unanchored (general) comments have no plan passage to match against, so
    // they can never go outdated.
    if (thread.anchor.unanchored) {
      return thread.anchorState === 'matched'
        ? thread
        : { ...thread, anchorState: 'matched' };
    }
    return content.includes(thread.anchor.quote)
      ? thread.anchorState === 'matched'
        ? thread
        : { ...thread, anchorState: 'matched' }
      : thread.anchorState === 'outdated'
        ? thread
        : { ...thread, anchorState: 'outdated' };
  });
}

/**
 * A plan whose content just changed, with the derived fields the plan engine
 * does not own brought up to date: its diagrams go stale and its comment
 * anchors are matched against the new content. The plans file's writer runs
 * it as the engine's content hook.
 */
export function withContentDerivedFields(plan: StoredPlan): StoredPlan {
  return {
    ...plan,
    ...(isPlanDiagramArtifacts(plan.diagrams)
      ? { diagrams: markDiagramsStale(plan.diagrams) }
      : {}),
    ...(isPlanCommentThreadArray(plan.commentThreads)
      ? {
          commentThreads: reevaluateCommentAnchors(
            plan.commentThreads,
            plan.content,
          ),
        }
      : {}),
  };
}
