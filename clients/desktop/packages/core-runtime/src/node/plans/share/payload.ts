import { createHash } from 'node:crypto';
import {
  buildSharedPlanSnapshotInput,
  stableStringify,
  type PlanShareScope,
  type SharedPlanCreateRequest,
  type SharedPlanDetail,
  type SharedPlanRepositoryRef,
  type SharedPlanUpdateRequest,
  type WirePlanComment,
  type WirePlanCommentThread,
} from '@canopy/protocol/plans';
import type {
  PlanComment,
  PlanCommentThread,
  TrackedPlanData,
  TrackedPlanShareState,
} from '../../../plans';
import type { CanopyErrorKind } from '@canopy/protocol/canopy-core';
import { CanopyOperationError } from '../../../runtime/errors';
import { isRecord } from '../../type-guards';
import { worktreePublishedId } from '../../w5/worktree-publication';

// Hashes and payloads for a tracked plan's cloud share (CAN-9910 B2 S1). The
// host computes repository refs and passes them in: no git or sidebar reads.

export interface SharedPlanPayloadParts {
  repositories: SharedPlanRepositoryRef[];
  snapshotHash: string;
}

export function sha256Hex(input: string): string {
  return createHash('sha256').update(input).digest('hex');
}

export function commentThreadsHash(threads: WirePlanCommentThread[]): string {
  return sha256Hex(stableStringify(threads));
}

export function computeSnapshotHash(
  plan: TrackedPlanData,
  repositories: SharedPlanRepositoryRef[],
): string {
  const contentHash = sha256Hex(plan.content);
  const diagramsHash = sha256Hex(stableStringify(plan.diagrams ?? null));
  const repositoriesHash = sha256Hex(stableStringify(repositories));
  return sha256Hex(
    buildSharedPlanSnapshotInput({
      contentHash,
      diagramsHash,
      repositoriesHash,
      title: plan.title,
      source: plan.source,
      reviewStatus: plan.reviewStatus,
      localRevisionNumber: plan.latestRevisionNumber,
    }),
  );
}

export function buildPayloadParts(
  plan: TrackedPlanData,
  repositories: SharedPlanRepositoryRef[],
): SharedPlanPayloadParts {
  return {
    repositories,
    snapshotHash: computeSnapshotHash(plan, repositories),
  };
}

/**
 * Map a local comment to its wire shape, dropping the renderer-only `staged` /
 * `submittedToChat` flags. Posted comments sync regardless of whether they have
 * been submitted to the chat agent yet, so the two humans can converse on the
 * shared plan before any LLM hand-off (CAN-393).
 */
function toWireComment(comment: PlanComment): WirePlanComment {
  const wire: WirePlanComment = {
    id: comment.id,
    author: comment.author,
    body: comment.body,
    createdAt: comment.createdAt,
  };
  if (comment.author === 'remote' && comment.remoteAuthor) {
    wire.remoteAuthor = comment.remoteAuthor;
  }
  return wire;
}

/** Map local comment threads to the wire shape for an outbound sync payload. */
export function toWireCommentThreads(
  threads: PlanCommentThread[] | undefined,
): WirePlanCommentThread[] {
  if (!threads || threads.length === 0) {
    return [];
  }
  return threads
    .filter((thread) => thread.comments.length > 0)
    .map((thread) => ({
      id: thread.id,
      status: thread.status,
      createdAt: thread.createdAt,
      anchor: thread.anchor,
      anchorState: thread.anchorState,
      comments: thread.comments.map(toWireComment),
    }));
}

function basePayload(
  plan: TrackedPlanData,
  parts: SharedPlanPayloadParts,
): Omit<SharedPlanUpdateRequest, 'expectedSnapshotHash'> {
  const commentThreads = toWireCommentThreads(plan.commentThreads);
  return {
    clientLocalPlanId: plan.id,
    workspaceLocalId: plan.projectId,
    worktreeLocalId: worktreePublishedId(plan.projectId, plan.worktreeId),
    title: plan.title,
    content: plan.content,
    source: plan.source,
    reviewStatus: plan.reviewStatus,
    localRevisionNumber: plan.latestRevisionNumber,
    localCreatedAt: plan.createdAt,
    localUpdatedAt: plan.updatedAt,
    ...(plan.diagrams ? { diagrams: plan.diagrams } : {}),
    repositories: parts.repositories,
    snapshotHash: parts.snapshotHash,
    ...(commentThreads.length > 0 ? { commentThreads } : {}),
  };
}

export function buildCreatePayload(
  plan: TrackedPlanData,
  parts: SharedPlanPayloadParts,
  options: {
    shareScope?: PlanShareScope;
    teamId?: string;
    organizationId?: string;
  },
): SharedPlanCreateRequest {
  return {
    ...basePayload(plan, parts),
    shareScope: options.shareScope ?? 'private',
    ...(options.shareScope === 'team' && options.teamId
      ? { teamId: options.teamId }
      : {}),
    ...(options.shareScope === 'organization' && options.organizationId
      ? { organizationId: options.organizationId }
      : {}),
  };
}

export function buildUpdatePayload(
  plan: TrackedPlanData,
  parts: SharedPlanPayloadParts,
  share: TrackedPlanShareState,
): SharedPlanUpdateRequest {
  if (!share.lastSyncedSnapshotHash) {
    throw new Error(
      'Cannot update a shared plan without a last synced snapshot hash.',
    );
  }
  return {
    ...basePayload(plan, parts),
    expectedSnapshotHash: share.lastSyncedSnapshotHash,
  };
}

export function shareFromRemote(
  serverId: string,
  remote: SharedPlanDetail,
  overrides: Partial<TrackedPlanShareState> = {},
): TrackedPlanShareState {
  const targetIds =
    remote.shareScope === 'team' && remote.owner.type === 'team'
      ? { teamId: overrides.teamId ?? remote.owner.id }
      : remote.shareScope === 'organization' &&
          remote.owner.type === 'organization'
        ? { organizationId: overrides.organizationId ?? remote.owner.id }
        : {};

  return {
    serverId,
    remoteId: remote.id,
    shareScope: remote.shareScope,
    ...targetIds,
    syncStatus: 'synced',
    lastSyncedAt: new Date().toISOString(),
    lastSyncedLocalRevisionNumber: remote.localRevisionNumber,
    lastSyncedRemoteRevisionNumber: remote.remoteRevisionNumber,
    lastSyncedSnapshotHash: remote.snapshotHash,
    ...overrides,
  };
}

// Main stops on these account/configuration/auth refusals without an HTTP status
// (cloud-not-configured, missing-api-key, unsupported-capability, unauthenticated).
const STOP_KINDS: ReadonlySet<CanopyErrorKind> = new Set<CanopyErrorKind>([
  'failed_precondition',
  'capability_unavailable',
  'unauthenticated',
  'permission_denied',
  'conflict',
]);

/**
 * Whether a daemon cloud-plans failure stops sync retries, as main's
 * `shouldStopRetryingSyncError` decides: an HTTP 4xx stops except 404, which
 * stops only with `includeNotFound`; without a numeric HTTP status, account
 * and capability refusals stop. Network failures, 5xx and the rest retry.
 */
export function shouldStopRetryingShareError(
  error: unknown,
  options: { includeNotFound?: boolean } = {},
): boolean {
  if (!(error instanceof CanopyOperationError)) return false;
  const { kind, details } = error.payload;
  const cloudCode = isRecord(details) ? details['cloudCode'] : undefined;
  if (
    cloudCode === 'missing-api-key' ||
    cloudCode === 'cloud-not-configured' ||
    cloudCode === 'unsupported-capability'
  ) {
    return true;
  }
  const raw = isRecord(details) ? details['httpStatus'] : undefined;
  const status = typeof raw === 'number' ? raw : undefined;
  if (status === 404 || (status === undefined && kind === 'not_found'))
    return options.includeNotFound === true;
  return status === undefined
    ? STOP_KINDS.has(kind)
    : status >= 400 && status < 500;
}
