import { randomUUID } from 'node:crypto';
import {
  PlanRelativePathSchema,
  type CanopyErrorKind,
  type CanopyStreamCursor,
  type PlanShareErrorDetails,
  type PlanShareEvent,
  type PlanShareParams,
  type PlanUnshareParams,
} from '@canopy/protocol/canopy-core';
import type {
  SharedPlanDetail,
  SharedPlanRepositoryRef,
  WirePlanCommentThread,
} from '@canopy/protocol/plans';
import { CanopyOperationError } from '../../../runtime/errors';
import type { CanopyHandlerContext } from '../../../runtime/types';
import {
  salvageCommentThreads,
  toTrackedPlan,
  type TrackedPlanData,
  type TrackedPlanShareState,
} from '../../../plans';
import type { CloudAccountAuthority } from '../../cloud-account/authority';
import {
  hasCloudAccountCredential,
  isGuestCloudAccount,
} from '../../cloud-account/record';
import {
  CLOUD_ACCOUNT_REQUEST_MAX_RESPONSE_BYTES,
  type CloudAccountRequestPort,
  type CloudAccountRequestRefusal,
} from '../../cloud-account/request-port';
import { isRecord } from '../../type-guards';
import { worktreeIdForSavedReference } from '../../w5/worktree-storage-keys';
import {
  storedPlanHash,
  type PlanEngine,
  type PlanScopeIds,
  type StoredPlan,
} from '../engine';
import {
  buildCreatePayload,
  buildPayloadParts,
  buildUpdatePayload,
  commentThreadsHash,
  computeSnapshotHash,
  shareFromRemote,
  shouldStopRetryingShareError,
  toWireCommentThreads,
  type SharedPlanPayloadParts,
} from './payload';

const PLANS_CAPABILITY = 'plans-crud-v1';
const DEFAULT_SYNC_DEBOUNCE_MS = 1_000;
const DEFAULT_BASE_RETRY_MS = 5_000;
const DEFAULT_MAX_RETRY_MS = 5 * 60 * 1_000;
/**
 * Retries of a sync whose snapshot is saved but whose comments are not read
 * back: bounded, so an endpoint that keeps failing leaves the share `error`.
 */
const MAX_FINISH_RETRIES = 5;
const DEFAULT_REQUEST_TIMEOUT_MS = 15_000;
const MAX_ERROR_MESSAGE_LENGTH = 500;
const MAX_REPLAY_EVENTS = 128;
const SAFE_TOKEN_PATTERN = /^[a-zA-Z0-9._:-]{1,128}$/;

interface SyncRef {
  readonly projectId: string;
  readonly worktreeId: string;
  readonly planId: string;
}

interface VerifiedAccount {
  readonly accountId: string;
  readonly credentialGeneration: number;
  readonly hasCachedCapability: boolean;
}

interface BoundAccount {
  readonly accountId: string;
  readonly credentialGeneration: number;
}
interface ConfirmedShareOwner extends BoundAccount {
  readonly remoteId: string;
}
class CommentMergeSkipped extends Error {}

interface ShareEventLogEntry {
  readonly cursor: CanopyStreamCursor;
  readonly event: PlanShareEvent;
}

export interface CorePlanShareSources {
  readonly cloudAccount: {
    readonly authority: Pick<CloudAccountAuthority, 'read'>;
    readonly requests: CloudAccountRequestPort;
  };
  readonly apiPrefix: string;
  readonly serverId: string;
  readonly buildRepositoryRefs: (
    scope: PlanScopeIds,
  ) => Promise<SharedPlanRepositoryRef[]>;
  readonly debounceMs?: number;
  readonly baseRetryMs?: number;
  readonly maxRetryMs?: number;
  readonly requestTimeoutMs?: number;
  readonly logError?: (message: string, error: unknown) => void;
}

export interface SharedPlanSyncCoordinatorOptions {
  readonly sources: CorePlanShareSources;
  readonly readPlan: (
    scope: PlanScopeIds,
    planId: string,
  ) => Promise<StoredPlan | null>;
  readonly engineFor: (
    check?: () => Promise<void>,
    options?: { readonly fenceHeld?: boolean },
  ) => PlanEngine;
  readonly writeScope: (scope: PlanScopeIds) => PlanScopeIds;
  readonly supportedScope: (scope: PlanScopeIds) => Promise<void>;
  /** Acquires the worktree mutation fence before a Cloud write and returns its release. */
  readonly admitFence?: (scope: PlanScopeIds) => () => void;
  /** Reserves a monotonic comment refresh order before sending a Cloud write. */
  readonly nextCommentRefreshOrder?: () => number;
  /** Drains any in-flight comment refresh for `(scope, planId)` before unshare writes. */
  readonly drainCommentRefreshes?: (
    scope: PlanScopeIds,
    planId: string,
  ) => Promise<void>;
  /**
   * Ordered, unshare-fenced remote comment merge shared with
   * `core.plan.comments.refresh` so all comment sources serialize per plan.
   */
  readonly mergeRemoteComments?: (input: {
    readonly scope: PlanScopeIds;
    readonly planId: string;
    readonly remoteId: string;
    readonly commentThreads: unknown;
    readonly order?: number;
    readonly fenceHeld?: boolean;
    readonly assertCustody: () => Promise<void>;
  }) => Promise<{ plan: StoredPlan | null; changed: boolean }>;
  readonly pullLatestComments?: (
    scope: PlanScopeIds,
    planId: string,
    expectedAccountId: string,
    expectedCredentialGeneration: number,
    signal?: AbortSignal,
  ) => Promise<{
    plan: StoredPlan | null;
    changed: boolean;
    /** The threads Cloud answered, as read (before salvage). */
    remoteThreads?: unknown;
  }>;
}

export interface SharedPlanSyncCoordinator {
  share(
    params: PlanShareParams,
    context: CanopyHandlerContext,
  ): Promise<{ plan: Record<string, unknown> | null }>;
  unshare(
    params: PlanUnshareParams,
    context: CanopyHandlerContext,
  ): Promise<{ plan: Record<string, unknown> | null }>;
  queueSync(scope: PlanScopeIds, planId: string): Promise<{ queued: boolean }>;
  onPlanMutated(plan: StoredPlan): void;
  isUnsharing(scope: PlanScopeIds, planId: string): boolean;
  subscribeEvents(
    listener: (event: PlanShareEvent, cursor: CanopyStreamCursor) => void,
    cursor?: CanopyStreamCursor | null,
  ): () => void;
  dispose(): Promise<void>;
}

function planKey(ref: SyncRef): string {
  return `${ref.projectId}/${worktreeIdForSavedReference(ref.projectId, ref.worktreeId)}/${ref.planId}`;
}

function canonicalRef(scope: PlanScopeIds, planId: string): SyncRef {
  return {
    projectId: scope.projectId,
    worktreeId: worktreeIdForSavedReference(scope.projectId, scope.worktreeId),
    planId,
  };
}

function withCurrentOwner(plan: StoredPlan): StoredPlan {
  const worktreeId = worktreeIdForSavedReference(
    plan.projectId,
    plan.worktreeId,
  );
  return worktreeId === plan.worktreeId ? plan : { ...plan, worktreeId };
}

/**
 * Strip legacy absolute `sourceFilePath` values (written by early import builds)
 * before a stored plan crosses the wire in a share result or event.
 */
function toPortableStoredPlan(plan: StoredPlan): Record<string, unknown> {
  const current = withCurrentOwner(plan);
  const rawSourceFilePath = current['sourceFilePath'];
  if (
    rawSourceFilePath !== undefined &&
    !PlanRelativePathSchema.safeParse(rawSourceFilePath).success
  ) {
    const { sourceFilePath, ...withoutHostPath } = current;
    void sourceFilePath;
    return { ...withoutHostPath };
  }
  return { ...current };
}

function boundMessage(message: string): string {
  const trimmed = message.trim();
  return trimmed.length <= MAX_ERROR_MESSAGE_LENGTH
    ? trimmed
    : `${trimmed.slice(0, MAX_ERROR_MESSAGE_LENGTH - 3)}...`;
}

function sanitizeToken(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  return SAFE_TOKEN_PATTERN.test(trimmed) ? trimmed : undefined;
}

function extractSafeErrnoSummary(error: unknown): {
  readonly code?: string;
  readonly syscall?: string;
} | null {
  if (typeof error !== 'object' || error === null) return null;
  const code =
    'code' in error ? sanitizeToken(Reflect.get(error, 'code')) : undefined;
  const syscall =
    'syscall' in error
      ? sanitizeToken(Reflect.get(error, 'syscall'))
      : undefined;
  if (!code && !syscall) return null;
  return {
    ...(code ? { code } : {}),
    ...(syscall ? { syscall } : {}),
  };
}

function describeLocalFinishError(error: unknown): {
  readonly category: string;
  readonly summary: string;
} {
  if (error instanceof CanopyOperationError) {
    const kind = sanitizeToken(error.payload.kind) ?? 'error';
    const code = sanitizeToken(error.payload.code);
    const innerErrno = extractSafeErrnoSummary(error.runtimeCause);
    const innerName =
      !innerErrno && error.runtimeCause instanceof Error
        ? sanitizeToken(error.runtimeCause.name)
        : undefined;
    const parts = [`kind=${kind}`];
    if (code) parts.push(`code=${code}`);
    if (innerErrno?.code) parts.push(`errno=${innerErrno.code}`);
    if (innerErrno?.syscall) parts.push(`syscall=${innerErrno.syscall}`);
    if (innerName) parts.push(`cause=${innerName}`);
    const category =
      code && innerErrno?.code
        ? `${code}:${innerErrno.code}`
        : (code ?? innerErrno?.code ?? kind);
    return { category, summary: parts.join(' ') };
  }
  const errno = extractSafeErrnoSummary(error);
  if (errno) {
    const parts: string[] = [];
    if (errno.code) parts.push(`code=${errno.code}`);
    if (errno.syscall) parts.push(`syscall=${errno.syscall}`);
    return {
      category: errno.code ?? errno.syscall ?? 'errno',
      summary: parts.join(' '),
    };
  }
  if (error instanceof Error) {
    const name = sanitizeToken(error.name) ?? 'Error';
    return { category: name, summary: `name=${name}` };
  }
  return { category: 'unknown', summary: 'unknown' };
}

function shareError(
  kind: CanopyErrorKind,
  message: string,
  details: PlanShareErrorDetails,
  cause?: unknown,
): CanopyOperationError {
  return new CanopyOperationError(
    {
      kind,
      message: boundMessage(message),
      details,
      retry: { kind: 'never' },
    },
    cause,
  );
}

function extractValidatedServerError(body: unknown): {
  readonly serverCode?: string;
  readonly serverReason?: string;
} | null {
  if (!isRecord(body)) return null;
  const rawError = body['error'];
  if (typeof rawError === 'string' && rawError.trim().length > 0) {
    const serverCode = sanitizeToken(body['code']);
    const serverReason = sanitizeToken(body['reason']);
    return {
      ...(serverCode ? { serverCode } : {}),
      ...(serverReason ? { serverReason } : {}),
    };
  }
  if (isRecord(rawError)) {
    const hasMessage =
      typeof rawError['message'] === 'string' &&
      rawError['message'].trim().length > 0;
    if (!hasMessage) return null;
    const serverCode = sanitizeToken(rawError['code']);
    const serverReason = sanitizeToken(rawError['reason']);
    return {
      ...(serverCode ? { serverCode } : {}),
      ...(serverReason ? { serverReason } : {}),
    };
  }
  return null;
}

function fixedHttpErrorMessage(status: number, validated: boolean): string {
  if (!validated) {
    return `HTTP ${status}`;
  }
  if (status === 401) {
    return 'Your Cloud session expired. Sign in again.';
  }
  if (status === 403) {
    return 'You do not have permission to share this plan.';
  }
  if (status === 404) {
    return 'The shared plan was not found in Canopy Cloud.';
  }
  if (status === 409) {
    return 'The shared plan changed on the server. Review the cloud copy before syncing again.';
  }
  if (status === 426) {
    return 'Update Canopy to continue sharing plans.';
  }
  if (status === 429) {
    return 'Canopy Cloud is temporarily rate-limiting requests. Try again shortly.';
  }
  if (status >= 400 && status < 500) {
    return 'Canopy Cloud rejected the shared plan request.';
  }
  return 'Could not reach Canopy Cloud. Check your connection and try again.';
}

/** Fixed, path-free error message safe to store in `lastSyncError` and stream events. */
function safeSyncErrorMessage(error: unknown): string {
  if (error instanceof CanopyOperationError) {
    const details = isRecord(error.payload.details)
      ? error.payload.details
      : undefined;
    const httpStatus =
      typeof details?.['httpStatus'] === 'number'
        ? details['httpStatus']
        : undefined;
    const cloudCode = details?.['cloudCode'];
    if (httpStatus === 409 || error.payload.kind === 'conflict') {
      return 'The shared plan changed on the server. Review the cloud copy before syncing again.';
    }
    if (cloudCode === 'cloud-not-configured') {
      return 'Canopy Cloud is not configured.';
    }
    if (cloudCode === 'missing-api-key') {
      return 'Sign in to sync this shared plan.';
    }
    if (cloudCode === 'unsupported-capability') {
      return 'This Cloud server does not support shared plans.';
    }
    if (httpStatus === 401 || error.payload.kind === 'unauthenticated') {
      return 'Your Cloud session expired. Sign in again.';
    }
    if (httpStatus === 403 || error.payload.kind === 'permission_denied') {
      return 'You do not have permission to update this shared plan.';
    }
    if (httpStatus === 404 || error.payload.kind === 'not_found') {
      return 'The shared plan was not found in Canopy Cloud.';
    }
    if (httpStatus === 429 || error.payload.kind === 'resource_exhausted') {
      return 'Canopy Cloud is temporarily rate-limiting requests. Try again shortly.';
    }
    if (
      cloudCode === 'network-error' ||
      cloudCode === 'invalid-response' ||
      error.payload.kind === 'unavailable'
    ) {
      return 'Could not reach Canopy Cloud. Check your connection and try again.';
    }
  }
  return 'Could not sync this shared plan. Try again.';
}

function parseSharedPlanRepositories(
  raw: unknown,
): SharedPlanDetail['repositories'] {
  if (!Array.isArray(raw)) return [];
  const repositories: SharedPlanRepositoryRef[] = [];
  for (const item of raw) {
    if (!isRecord(item)) continue;
    const repoId = item['repoId'];
    const repoName = item['repoName'];
    if (typeof repoId !== 'string' || typeof repoName !== 'string') continue;
    repositories.push({
      repoId,
      repoName,
      remoteUrl:
        typeof item['remoteUrl'] === 'string' ? item['remoteUrl'] : null,
      branch: typeof item['branch'] === 'string' ? item['branch'] : null,
      commitSha:
        typeof item['commitSha'] === 'string' ? item['commitSha'] : null,
      defaultBranch:
        typeof item['defaultBranch'] === 'string'
          ? item['defaultBranch']
          : null,
    });
  }
  return repositories;
}

function parseSharedPlanDetail(body: unknown): SharedPlanDetail | null {
  if (!isRecord(body)) return null;
  const id = body['id'];
  const shareScope = body['shareScope'];
  const snapshotHash = body['snapshotHash'];
  const localRevisionNumber = body['localRevisionNumber'];
  const remoteRevisionNumber = body['remoteRevisionNumber'];
  const owner = body['owner'];
  if (
    typeof id !== 'string' ||
    id.length === 0 ||
    (shareScope !== 'private' &&
      shareScope !== 'team' &&
      shareScope !== 'organization') ||
    typeof snapshotHash !== 'string' ||
    snapshotHash.length === 0 ||
    typeof localRevisionNumber !== 'number' ||
    typeof remoteRevisionNumber !== 'number' ||
    !isRecord(owner) ||
    (owner['type'] !== 'user' &&
      owner['type'] !== 'team' &&
      owner['type'] !== 'organization') ||
    typeof owner['id'] !== 'string'
  ) {
    return null;
  }
  const rawThreads = body['commentThreads'];
  const commentThreads = toWireCommentThreads(
    Array.isArray(rawThreads) ? (salvageCommentThreads(rawThreads) ?? []) : [],
  );
  const ownerType = owner['type'];
  const ownerId = owner['id'];
  const ownerName = typeof owner['name'] === 'string' ? owner['name'] : null;
  const ownerSlug =
    typeof owner['slug'] === 'string' ? owner['slug'] : undefined;
  let parsedOwner: SharedPlanDetail['owner'];
  if (ownerType === 'team') {
    const rawOrg = isRecord(owner['organization'])
      ? owner['organization']
      : null;
    parsedOwner = {
      type: 'team',
      id: ownerId,
      name: ownerName,
      ...(ownerSlug !== undefined ? { slug: ownerSlug } : {}),
      organization: {
        id: typeof rawOrg?.['id'] === 'string' ? rawOrg['id'] : '',
        name: typeof rawOrg?.['name'] === 'string' ? rawOrg['name'] : null,
      },
    };
  } else if (ownerType === 'organization') {
    parsedOwner = {
      type: 'organization',
      id: ownerId,
      name: ownerName,
      ...(ownerSlug !== undefined ? { slug: ownerSlug } : {}),
    };
  } else {
    parsedOwner = {
      type: 'user',
      id: ownerId,
      name: ownerName,
      ...(ownerSlug !== undefined ? { slug: ownerSlug } : {}),
    };
  }
  const rawCreatedBy = isRecord(body['createdBy']) ? body['createdBy'] : null;
  return {
    id,
    title: typeof body['title'] === 'string' ? body['title'] : '',
    content: typeof body['content'] === 'string' ? body['content'] : '',
    contentHash:
      typeof body['contentHash'] === 'string' ? body['contentHash'] : '',
    diagramsHash:
      typeof body['diagramsHash'] === 'string' ? body['diagramsHash'] : '',
    snapshotHash,
    localRevisionNumber,
    remoteRevisionNumber,
    repositories: parseSharedPlanRepositories(body['repositories']),
    shareScope,
    owner: parsedOwner,
    createdBy: {
      id: typeof rawCreatedBy?.['id'] === 'string' ? rawCreatedBy['id'] : '',
      name:
        typeof rawCreatedBy?.['name'] === 'string'
          ? rawCreatedBy['name']
          : null,
      email:
        typeof rawCreatedBy?.['email'] === 'string'
          ? rawCreatedBy['email']
          : null,
    },
    createdAt:
      typeof body['createdAt'] === 'string'
        ? body['createdAt']
        : new Date().toISOString(),
    updatedAt:
      typeof body['updatedAt'] === 'string'
        ? body['updatedAt']
        : new Date().toISOString(),
    canUpdate: body['canUpdate'] !== false,
    canDelete: body['canDelete'] !== false,
    commentThreads,
  };
}

function mapCloudRefusal(
  refusal: CloudAccountRequestRefusal,
  writeAttempted: boolean,
  stage: NonNullable<PlanShareErrorDetails['stage']>,
): CanopyOperationError {
  // Only refusals that occur after the HTTP request leaves the host may have
  // reached Cloud; pre-send custody/policy refusals never sent a write.
  const mayHaveSent =
    writeAttempted &&
    (refusal.reason === 'unreachable' ||
      refusal.reason === 'invalid_response' ||
      refusal.reason === 'revoked' ||
      refusal.reason === 'rejected');
  const requestId = sanitizeToken(refusal.requestId);
  const baseDetails: PlanShareErrorDetails = {
    writeSent: mayHaveSent,
    stage,
    ...(requestId ? { requestId } : {}),
    ...(refusal.retryAfterMs !== undefined
      ? { retryAfterMs: Math.max(0, Math.round(refusal.retryAfterMs)) }
      : {}),
  };
  switch (refusal.reason) {
    case 'inactive':
    case 'no_cloud':
      return shareError(
        'failed_precondition',
        'Canopy Cloud is not configured.',
        { ...baseDetails, cloudCode: 'cloud-not-configured' },
      );
    case 'signed_out':
      return shareError('unauthenticated', 'Sign in to share plans.', {
        ...baseDetails,
        cloudCode: 'missing-api-key',
      });
    case 'session_expired':
    case 'rejected': {
      const parsed = extractValidatedServerError(refusal.body);
      return shareError(
        'unauthenticated',
        'Your Cloud session expired. Sign in again.',
        {
          ...baseDetails,
          httpStatus: 401,
          cloudCode: 'http-error',
          isValidatedServerError: true,
          ...(parsed?.serverCode ? { serverCode: parsed.serverCode } : {}),
          ...(parsed?.serverReason
            ? { serverReason: parsed.serverReason }
            : {}),
        },
      );
    }
    case 'account_mismatch':
    case 'stale':
      return shareError(
        'failed_precondition',
        'The signed-in Cloud account changed. Try sharing again.',
        baseDetails,
      );
    case 'invalid_response':
      return shareError(
        'unavailable',
        'Cloud returned an unexpected response.',
        { ...baseDetails, cloudCode: 'invalid-response' },
      );
    case 'unreachable':
    case 'unavailable':
    case 'revoked':
    case 'source_failed':
    default:
      return shareError(
        'unavailable',
        'Could not reach Canopy Cloud. Check your connection and try again.',
        { ...baseDetails, cloudCode: 'network-error' },
      );
  }
}

function mapHttpError(
  status: number,
  body: unknown,
  meta: {
    readonly requestId?: string;
    readonly retryAfterMs?: number;
  },
  writeSent: boolean,
  stage: NonNullable<PlanShareErrorDetails['stage']>,
): CanopyOperationError {
  const parsed = extractValidatedServerError(body);
  const requestId = sanitizeToken(meta.requestId);
  const details: PlanShareErrorDetails = {
    httpStatus: status,
    cloudCode: 'http-error',
    writeSent,
    stage,
    isValidatedServerError: parsed !== null,
    ...(parsed?.serverCode ? { serverCode: parsed.serverCode } : {}),
    ...(parsed?.serverReason ? { serverReason: parsed.serverReason } : {}),
    ...(requestId ? { requestId } : {}),
    ...(meta.retryAfterMs !== undefined
      ? { retryAfterMs: Math.max(0, Math.round(meta.retryAfterMs)) }
      : {}),
  };
  const message = fixedHttpErrorMessage(status, parsed !== null);
  if (status === 401) {
    return shareError('unauthenticated', message, details);
  }
  if (status === 403) {
    return shareError('permission_denied', message, details);
  }
  if (status === 404) {
    return shareError('not_found', message, details);
  }
  if (status === 409) {
    return shareError('conflict', message, details);
  }
  if (status === 429) {
    return shareError('resource_exhausted', message, details);
  }
  if (status >= 400 && status < 500) {
    return shareError('failed_precondition', message, details);
  }
  return shareError('unavailable', message, details);
}

function assertShareScopeTarget(params: PlanShareParams): void {
  if (params.shareScope === 'team' && !params.teamId) {
    throw shareError(
      'invalid_argument',
      'Cannot share a plan to team scope without a teamId.',
      { writeSent: false, stage: 'prepare' },
    );
  }
  if (params.shareScope === 'organization' && !params.organizationId) {
    throw shareError(
      'invalid_argument',
      'Cannot share a plan to organization scope without an organizationId.',
      { writeSent: false, stage: 'prepare' },
    );
  }
}

function isFinishStageError(error: unknown): boolean {
  return (
    error instanceof CanopyOperationError &&
    isRecord(error.payload.details) &&
    error.payload.details['stage'] === 'finish'
  );
}

/**
 * Where a plan's background sync is. `waiting` sits on its debounce or retry
 * timer (or, `held`, behind an unshare), `queued` is in the plan's queue,
 * `running` is the one op the queue runs, and `stopped` ended on a terminal
 * failure whose `error` status may still be unrecorded.
 */
type SyncPhase = 'waiting' | 'queued' | 'running' | 'stopped';

interface SyncStop {
  readonly remoteId: string;
  readonly lastSyncError: string;
  recorded: boolean;
  attempts: number;
}

/**
 * A plan's background sync, queued by an edit and retried as itself. It owns
 * its context (signal, account epoch, bound account), its retry budgets and
 * its read-first flag: no other op resets them. Only a new edit after it
 * stopped, a successful share or unshare, or an account change replaces it.
 */
interface SyncOp {
  readonly signal: AbortSignal;
  readonly accountEpoch: number;
  account?: BoundAccount;
  phase: SyncPhase;
  timer?: ReturnType<typeof setTimeout>;
  /** Paused by a queued or running unshare; resumed if the unshare fails. */
  held: boolean;
  /** Pre-Cloud and publish retries since its last success (backoff). */
  attempts: number;
  /** Finish retries spent: its write is saved, its comments unread. */
  finishAttempts: number;
  /**
   * Read Cloud's comments back before publishing any: a merge from Cloud
   * meanwhile is then never mistaken for a local edit.
   */
  readFirst: boolean;
  /** An edit arrived while it ran: it runs again. */
  dirty: boolean;
  stop?: SyncStop;
}

/**
 * A plan update whose outcome is unknown (no reply, a timeout, a 5xx, an
 * unexpected 2xx, or a 2xx whose body could not be read). The next share or
 * sync of that plan reads Cloud's snapshot hash before anything else, so a
 * write is never acknowledged unread nor replayed blind.
 */
interface UncertainWrite {
  readonly remoteId: string;
  readonly expectedSnapshotHash: string;
  readonly sentSnapshotHash: string;
}

interface LaneUnshare {
  readonly accountId: string;
  readonly credentialGeneration: number;
  readonly promise: Promise<StoredPlan | null>;
}

type LaneEntry =
  | {
      readonly kind: 'foreground';
      readonly run: () => Promise<void>;
      readonly abandon: (error: CanopyOperationError) => void;
    }
  | { readonly kind: 'sync'; readonly op: SyncOp }
  | { readonly kind: 'status'; readonly op: SyncOp };

/**
 * One plan's serialized work: shares, unshares, sync attempts and status
 * retries run one at a time, in order. Supersession is a queue decision, made
 * where an op ends, never a counter another op can bump mid-flight.
 */
interface PlanLane {
  readonly key: string;
  readonly ref: SyncRef;
  readonly queue: LaneEntry[];
  running?: Promise<void>;
  sync?: SyncOp;
  unshare?: LaneUnshare;
  uncertain?: UncertainWrite;
  boundAccount?: ConfirmedShareOwner;
  /** The local comments Cloud is known to hold (pushed or read back). */
  lastPushedCommentHash?: string;
  /** Edits seen, so a share supersedes only syncs queued before it read. */
  edits: number;
  /** Writes outside the queue (an edit's `pending` status). */
  readonly side: Set<Promise<unknown>>;
}

function scopeOf(ref: SyncRef): PlanScopeIds {
  return { projectId: ref.projectId, worktreeId: ref.worktreeId };
}

export function createSharedPlanSyncCoordinator(
  options: SharedPlanSyncCoordinatorOptions,
): SharedPlanSyncCoordinator {
  const { sources, readPlan, engineFor, writeScope, supportedScope } = options;
  const debounceMs = sources.debounceMs ?? DEFAULT_SYNC_DEBOUNCE_MS;
  const baseRetryMs = sources.baseRetryMs ?? DEFAULT_BASE_RETRY_MS;
  const maxRetryMs = sources.maxRetryMs ?? DEFAULT_MAX_RETRY_MS;
  const requestTimeoutMs =
    sources.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS;

  let disposed = false;
  const disposeController = new AbortController();
  let accountController = new AbortController();
  let accountEpoch = 0;

  const daemonEpoch = randomUUID();
  let eventSequence = 0;
  const eventLog: ShareEventLogEntry[] = [];

  const lanes = new Map<string, PlanLane>();
  /**
   * Finish errors raised after the PUT's share state (its snapshot hash) was
   * saved: a retry starts from that hash, so it is safe to arm one.
   */
  const afterSavedShare = new WeakSet<object>();
  /** Plan writes whose outcome on Cloud is unknown: reconciled, never assumed. */
  const uncertainOutcomes = new WeakSet<object>();
  /** Refusals before any Cloud write (a held worktree fence): retried, never a stop. */
  const fenceRefusals = new WeakSet<object>();
  const listeners = new Set<
    (event: PlanShareEvent, cursor: CanopyStreamCursor) => void
  >();

  function laneFor(ref: SyncRef): PlanLane {
    const key = planKey(ref);
    let lane = lanes.get(key);
    if (!lane) {
      lane = { key, ref, queue: [], edits: 0, side: new Set() };
      lanes.set(key, lane);
    }
    return lane;
  }

  function dropSync(lane: PlanLane, op?: SyncOp): void {
    const current = lane.sync;
    if (!current || (op !== undefined && current !== op)) return;
    clearTimeout(current.timer);
    current.timer = undefined;
    lane.sync = undefined;
  }

  const offAccountChanged = sources.cloudAccount.requests.onAccountChanged(
    () => {
      accountEpoch += 1;
      for (const lane of lanes.values()) {
        const op = lane.sync;
        // Its work ends with the account, so its status may still read
        // `pending` or `syncing`, or a stop may be unrecorded.
        const unsettled =
          op !== undefined &&
          !(op.phase === 'stopped' && op.stop?.recorded === true);
        dropSync(lane);
        lane.boundAccount = undefined;
        if (unsettled && !disposed)
          enqueue(lane, {
            kind: 'foreground',
            run: () => recordAccountMoved(lane),
            abandon: () => undefined,
          });
      }
      accountController.abort();
      accountController = new AbortController();
    },
  );

  /**
   * A share whose background sync an account change ended is left `error`,
   * never `pending` or `syncing` with nothing queued: queued after that sync,
   * it records the end once the sync has stopped. New work since records its
   * own outcome.
   */
  async function recordAccountMoved(lane: PlanLane): Promise<void> {
    // An edit's `pending` write issued before the change lands first.
    await Promise.allSettled([...lane.side]);
    if (lane.sync || disposed) return;
    await writeShareState(lane.ref, (share) =>
      share?.syncStatus === 'pending' || share?.syncStatus === 'syncing'
        ? {
            ...share,
            syncStatus: 'error',
            lastSyncError:
              'The signed-in Cloud account changed. Try sharing again.',
          }
        : share,
    ).catch(() => undefined);
  }

  function backgroundSignal(): AbortSignal {
    return AbortSignal.any([
      disposeController.signal,
      accountController.signal,
    ]);
  }

  function foregroundSignal(signal?: AbortSignal): AbortSignal {
    return signal
      ? AbortSignal.any([signal, disposeController.signal])
      : disposeController.signal;
  }

  function isStale(op: SyncOp): boolean {
    return disposed || op.signal.aborted || op.accountEpoch !== accountEpoch;
  }

  function confirmedOwnerFor(
    lane: PlanLane,
    share: TrackedPlanShareState | undefined,
  ): string | undefined {
    if (share?.ownerAccountId !== undefined) return share.ownerAccountId;
    const bound = lane.boundAccount;
    return bound && share?.remoteId && bound.remoteId === share.remoteId
      ? bound.accountId
      : undefined;
  }

  function logFinishStageError(
    operation: string,
    planId: string,
    error: unknown,
  ): void {
    const { category, summary } = describeLocalFinishError(error);
    const safePlanId = sanitizeToken(planId) ?? 'invalid-id';
    const message = `Plan share finish-stage local persistence failed (${operation}, plan ${safePlanId}): ${summary}`;
    try {
      if (sources.logError) {
        sources.logError(message, category);
        return;
      }
      // eslint-disable-next-line no-console -- surface finish-stage local persistence cause when no logger is injected
      console.warn(message);
    } catch {
      // Logging must never replace the user-facing operation error.
    }
  }

  function disposedError(): CanopyOperationError {
    return shareError('unavailable', 'Plan sharing stopped. Try again.', {
      writeSent: false,
      stage: 'prepare',
    });
  }

  function emitPlanUpdated(plan: StoredPlan): void {
    if (disposed) return;
    const current = withCurrentOwner(plan);
    const event: PlanShareEvent = {
      type: 'plan.updated',
      scope: { projectId: current.projectId, worktreeId: current.worktreeId },
      plan: toPortableStoredPlan(current),
    };
    eventSequence += 1;
    const cursor: CanopyStreamCursor = {
      daemonEpoch,
      sequence: eventSequence,
    };
    eventLog.push({ cursor, event });
    if (eventLog.length > MAX_REPLAY_EVENTS) {
      eventLog.splice(0, eventLog.length - MAX_REPLAY_EVENTS);
    }
    for (const listener of listeners) {
      try {
        listener(event, cursor);
      } catch {
        // One listener failing must not block other subscribers or writes.
      }
    }
  }

  // ---------------------------------------------------------------------
  // The per-plan queue
  // ---------------------------------------------------------------------

  function enqueue(lane: PlanLane, entry: LaneEntry): void {
    lane.queue.push(entry);
    lane.running ??= pump(lane);
  }

  async function pump(lane: PlanLane): Promise<void> {
    // Later tick: the caller's synchronous bookkeeping lands first.
    await Promise.resolve();
    try {
      for (
        let entry = lane.queue.shift();
        entry !== undefined;
        entry = lane.queue.shift()
      ) {
        if (disposed) {
          if (entry.kind === 'foreground') entry.abandon(disposedError());
          continue;
        }
        try {
          if (entry.kind === 'foreground') await entry.run();
          else if (entry.kind === 'sync') await runSyncEntry(lane, entry.op);
          else await runStatusEntry(lane, entry.op);
        } catch (error) {
          sources.logError?.(
            `Shared-plan work failed for plan ${lane.ref.planId}`,
            error instanceof CanopyOperationError
              ? error.payload.kind
              : 'error',
          );
        }
      }
    } finally {
      lane.running = undefined;
    }
  }

  function runForeground<T>(
    lane: PlanLane,
    work: () => Promise<T>,
  ): Promise<T> {
    if (disposed) return Promise.reject(disposedError());
    let begin = (): void => undefined;
    let abandon: (error: CanopyOperationError) => void = () => undefined;
    // Settles when the queue reaches this op, or rejects if it never will.
    const turn = new Promise<void>((resolve, reject) => {
      begin = resolve;
      abandon = reject;
    });
    const result = turn.then(work);
    enqueue(lane, {
      kind: 'foreground',
      run: () => {
        begin();
        return result.then(
          () => undefined,
          () => undefined,
        );
      },
      abandon: (error) => abandon(error),
    });
    return result;
  }

  function backoffMs(attempt: number): number {
    return Math.min(baseRetryMs * 2 ** Math.max(0, attempt - 1), maxRetryMs);
  }

  /** Arms a sync op's next run, or holds it behind a pending unshare. */
  function armSync(lane: PlanLane, op: SyncOp, delayMs: number): void {
    clearTimeout(op.timer);
    op.timer = undefined;
    op.phase = 'waiting';
    if (lane.unshare) {
      op.held = true;
      return;
    }
    op.held = false;
    const timer = setTimeout(() => {
      if (op.timer !== timer) return;
      op.timer = undefined;
      if (lane.sync !== op || op.phase !== 'waiting') return;
      if (isStale(op)) {
        dropSync(lane, op);
        return;
      }
      if (lane.unshare) {
        op.held = true;
        return;
      }
      op.phase = 'queued';
      enqueue(lane, { kind: 'sync', op });
    }, delayMs);
    op.timer = timer;
  }

  /** Arms a stopped op's unrecorded `error` status write (not sync work). */
  function armStatus(lane: PlanLane, op: SyncOp): void {
    const stop = op.stop;
    if (!stop || stop.recorded) return;
    clearTimeout(op.timer);
    op.timer = undefined;
    if (lane.unshare) {
      op.held = true;
      return;
    }
    op.held = false;
    stop.attempts += 1;
    const timer = setTimeout(() => {
      if (op.timer !== timer) return;
      op.timer = undefined;
      if (lane.sync !== op || op.phase !== 'stopped') return;
      if (isStale(op)) {
        dropSync(lane, op);
        return;
      }
      if (lane.unshare) {
        op.held = true;
        return;
      }
      enqueue(lane, { kind: 'status', op });
    }, backoffMs(stop.attempts));
    op.timer = timer;
  }

  function newSyncOp(
    account: BoundAccount | undefined,
    replaced: SyncOp | undefined,
  ): SyncOp {
    return {
      signal: backgroundSignal(),
      accountEpoch,
      ...(account ? { account } : {}),
      phase: 'waiting',
      held: false,
      attempts: 0,
      finishAttempts: 0,
      // A replaced op that still had to read Cloud back passes that on: its
      // comments may have been merged from Cloud since its last publish.
      readFirst: replaced?.readFirst ?? false,
      dirty: false,
    };
  }

  /** New local work for a plan's background sync: queue it or coalesce it. */
  function scheduleEdit(lane: PlanLane, account?: BoundAccount): void {
    const op = lane.sync;
    if (!op || op.phase === 'stopped' || isStale(op)) {
      if (op) clearTimeout(op.timer);
      const next = newSyncOp(account, op && !isStale(op) ? op : undefined);
      lane.sync = next;
      armSync(lane, next, debounceMs);
      return;
    }
    if (account && !op.account) op.account = account;
    if (op.phase === 'waiting') armSync(lane, op, debounceMs);
    else if (op.phase === 'running') op.dirty = true;
    // `queued`: it reads the latest plan when it runs.
  }

  /** Pauses background work while an unshare is queued or running. */
  function holdBackground(lane: PlanLane): void {
    const op = lane.sync;
    if (!op || !op.timer) return;
    clearTimeout(op.timer);
    op.timer = undefined;
    op.held = true;
  }

  async function runSyncEntry(lane: PlanLane, op: SyncOp): Promise<void> {
    if (lane.sync !== op || op.phase !== 'queued') return;
    if (isStale(op)) {
      dropSync(lane, op);
      return;
    }
    if (lane.unshare) {
      op.phase = 'waiting';
      op.held = true;
      return;
    }
    op.phase = 'running';
    op.dirty = false;
    try {
      await syncAttempt(lane, op);
    } catch (error) {
      if (lane.sync !== op || isStale(op)) {
        dropSync(lane, op);
        return;
      }
      await handleSyncError(lane, op, error);
      return;
    }
    if (lane.sync !== op) return;
    if (isStale(op)) {
      dropSync(lane, op);
      return;
    }
    op.attempts = 0;
    if (op.dirty) {
      op.dirty = false;
      armSync(lane, op, debounceMs);
    } else {
      dropSync(lane, op);
    }
  }

  async function runStatusEntry(lane: PlanLane, op: SyncOp): Promise<void> {
    const stop = op.stop;
    if (lane.sync !== op || op.phase !== 'stopped' || !stop || stop.recorded)
      return;
    if (isStale(op)) {
      dropSync(lane, op);
      return;
    }
    if (lane.unshare) {
      op.held = true;
      return;
    }
    try {
      await writeShareState(lane.ref, (share) => {
        if (share?.remoteId !== stop.remoteId) return share;
        return {
          ...share,
          syncStatus: 'error',
          lastSyncError: stop.lastSyncError,
        };
      });
    } catch {
      if (lane.sync === op && op.phase === 'stopped' && !isStale(op))
        armStatus(lane, op);
      return;
    }
    // Written, or the share it was for is gone: either way nothing is left.
    stop.recorded = true;
  }

  // ---------------------------------------------------------------------
  // Plan store and Cloud helpers
  // ---------------------------------------------------------------------

  async function withWorktreeFence<T>(
    scope: PlanScopeIds,
    fn: () => Promise<T>,
  ): Promise<T> {
    let release = (): void => undefined;
    if (options.admitFence) {
      try {
        release = options.admitFence(scope);
      } catch (cause) {
        const refusal = shareError(
          'failed_precondition',
          'This worktree is temporarily locked. Try again in a moment.',
          { writeSent: false, stage: 'prepare' },
          cause,
        );
        fenceRefusals.add(refusal);
        throw refusal;
      }
    }
    try {
      return await fn();
    } finally {
      release();
    }
  }

  async function resolveVerifiedAccount(
    expectedAccountId: string | undefined,
    stage: NonNullable<PlanShareErrorDetails['stage']>,
    requireExpected: boolean,
  ): Promise<VerifiedAccount> {
    if (requireExpected && !expectedAccountId) {
      throw shareError('unauthenticated', 'Sign in to share plans.', {
        cloudCode: 'missing-api-key',
        writeSent: false,
        stage,
      });
    }
    const auth = await sources.cloudAccount.authority.read();
    if (auth.kind === 'inactive') {
      throw shareError(
        'failed_precondition',
        'Canopy Cloud is not configured.',
        { cloudCode: 'cloud-not-configured', writeSent: false, stage },
      );
    }
    if (auth.kind === 'unavailable') {
      throw shareError('unavailable', 'Could not read the Cloud account.', {
        cloudCode: 'network-error',
        writeSent: false,
        stage,
      });
    }
    if (auth.sessionExpired || auth.credentialRefused) {
      throw shareError(
        'unauthenticated',
        'Your Cloud session expired. Sign in again.',
        {
          httpStatus: 401,
          cloudCode: 'http-error',
          isValidatedServerError: true,
          writeSent: false,
          stage,
        },
      );
    }
    if (
      auth.record === null ||
      !hasCloudAccountCredential(auth.record) ||
      isGuestCloudAccount(auth.record) ||
      !auth.record.accountId
    ) {
      throw shareError('unauthenticated', 'Sign in to share plans.', {
        cloudCode: 'missing-api-key',
        writeSent: false,
        stage,
      });
    }
    if (
      expectedAccountId !== undefined &&
      auth.record.accountId !== expectedAccountId
    ) {
      throw shareError(
        'failed_precondition',
        'The signed-in Cloud account changed. Try sharing again.',
        { writeSent: false, stage },
      );
    }
    const rawCapabilities = auth.record.entry['capabilities'];
    const hasCachedCapability =
      Array.isArray(rawCapabilities) &&
      rawCapabilities.includes(PLANS_CAPABILITY);
    return {
      accountId: auth.record.accountId,
      credentialGeneration: auth.credentialGeneration,
      hasCachedCapability,
    };
  }

  async function ensurePlansCapability(
    account: VerifiedAccount,
    operation: string,
    signal?: AbortSignal,
  ): Promise<void> {
    if (account.hasCachedCapability) return;
    const reply = await sources.cloudAccount.requests.request({
      audience: { operation, key: randomUUID() },
      method: 'GET',
      path: `${sources.apiPrefix}/capabilities`,
      expectedAccountId: account.accountId,
      expectedCredentialGeneration: account.credentialGeneration,
      timeoutMs: requestTimeoutMs,
      signal,
      requireValidated401: true,
    });
    if (reply.kind === 'refused') {
      throw mapCloudRefusal(reply, false, 'access');
    }
    if (reply.status < 200 || reply.status >= 300) {
      throw mapHttpError(
        reply.status,
        reply.body,
        { requestId: reply.requestId, retryAfterMs: reply.retryAfterMs },
        false,
        'access',
      );
    }
    const caps = isRecord(reply.body) ? reply.body['capabilities'] : null;
    if (!Array.isArray(caps) || !caps.includes(PLANS_CAPABILITY)) {
      throw shareError(
        'capability_unavailable',
        'This Cloud server does not support shared plans.',
        {
          cloudCode: 'unsupported-capability',
          writeSent: false,
          stage: 'access',
        },
      );
    }
  }

  async function writeShareState(
    ref: SyncRef,
    update:
      | TrackedPlanShareState
      | undefined
      | ((
          current: TrackedPlanShareState | undefined,
          tracked: TrackedPlanData,
        ) => TrackedPlanShareState | undefined),
    writeOptions?: { readonly fenceHeld?: boolean },
  ): Promise<StoredPlan | null> {
    if (disposed) return null;
    const scope = scopeOf(ref);
    const engine = engineFor(undefined, writeOptions);
    for (let attempt = 1; ; attempt += 1) {
      if (disposed) return null;
      const stored = await engine.get(scope, ref.planId);
      const tracked = toTrackedPlan(stored);
      if (!stored || !tracked) return null;
      const nextShare =
        typeof update === 'function' ? update(tracked.share, tracked) : update;
      const { share, ...withoutShare } = stored;
      void share;
      const nextRecord: StoredPlan =
        nextShare === undefined
          ? { ...withoutShare }
          : { ...stored, share: nextShare };
      try {
        const written = await engine.replace(
          scope,
          ref.planId,
          storedPlanHash(stored),
          nextRecord,
        );
        if (written) emitPlanUpdated(written);
        return written;
      } catch (error) {
        if (
          attempt >= 3 ||
          !(error instanceof CanopyOperationError) ||
          error.payload.code !== 'core.plan.revisionConflict'
        ) {
          throw error;
        }
      }
    }
  }

  async function writeShareStatus(
    ref: SyncRef,
    syncStatus: TrackedPlanShareState['syncStatus'],
    lastSyncError?: string,
  ): Promise<StoredPlan | null> {
    return writeShareState(ref, (current) => {
      if (!current) return current;
      const next: TrackedPlanShareState = {
        ...current,
        syncStatus,
        ...(lastSyncError === undefined ? {} : { lastSyncError }),
      };
      if (syncStatus === 'synced' && lastSyncError === undefined)
        delete next.lastSyncError;
      return next;
    });
  }

  async function mergePushedComments(
    lane: PlanLane,
    remote: SharedPlanDetail,
    account: VerifiedAccount,
    order?: number,
    fenceHeld?: boolean,
  ): Promise<StoredPlan | null> {
    if (disposed || lane.unshare) return null;
    if (!options.mergeRemoteComments) return null;
    const assertCustody = async (): Promise<void> => {
      if (disposed || lane.unshare) {
        throw new CommentMergeSkipped('Plan is being unshared');
      }
      const now = await sources.cloudAccount.requests.current();
      if (disposed || lane.unshare) {
        throw new CommentMergeSkipped('Plan is being unshared');
      }
      // Fail closed either way. A changed account is moved custody (its
      // change also ends this sync's context); a read that is not `ready`
      // may be transient, so it fails the merge as a retried finish error.
      if (now.kind !== 'ready') {
        throw new Error('The Cloud account could not be read');
      }
      if (
        now.accountId !== account.accountId ||
        now.credentialGeneration !== account.credentialGeneration
      ) {
        throw new CommentMergeSkipped('Account custody moved');
      }
    };
    try {
      const result = await options.mergeRemoteComments({
        scope: scopeOf(lane.ref),
        planId: lane.ref.planId,
        remoteId: remote.id,
        commentThreads: remote.commentThreads,
        ...(order !== undefined ? { order } : {}),
        ...(fenceHeld ? { fenceHeld: true } : {}),
        assertCustody,
      });
      if (result.changed && result.plan) {
        emitPlanUpdated(result.plan);
      }
      return result.plan;
    } catch (error) {
      if (error instanceof CommentMergeSkipped) return null;
      logFinishStageError('mergePushedComments', lane.ref.planId, error);
      throw shareError(
        'unavailable',
        'The plan was synced to Canopy Cloud, but returned comments could not be saved. Try again.',
        { writeSent: true, stage: 'finish' },
        error,
      );
    }
  }

  async function pullPaginatedComments(
    lane: PlanLane,
    account: VerifiedAccount,
    signal?: AbortSignal,
  ): Promise<StoredPlan | null> {
    if (!options.pullLatestComments || disposed || lane.unshare) return null;
    try {
      const pulled = await options.pullLatestComments(
        scopeOf(lane.ref),
        lane.ref.planId,
        account.accountId,
        account.credentialGeneration,
        signal,
      );
      if (pulled.changed && pulled.plan) emitPlanUpdated(pulled.plan);
      return pulled.plan;
    } catch {
      return null;
    }
  }

  /**
   * Reads Cloud's comments back into the plan and acknowledges them when the
   * merge left what Cloud holds. A failure is a retried finish error, never a
   * silent `synced`.
   */
  async function readCommentsBack(
    lane: PlanLane,
    account: VerifiedAccount,
    signal: AbortSignal,
    writeSent: boolean,
  ): Promise<void> {
    if (!options.pullLatestComments) return;
    try {
      const pulled = await options.pullLatestComments(
        scopeOf(lane.ref),
        lane.ref.planId,
        account.accountId,
        account.credentialGeneration,
        signal,
      );
      if (pulled.changed && pulled.plan) emitPlanUpdated(pulled.plan);
      const remoteThreads = wireThreadsOf(pulled.remoteThreads);
      if (pulled.plan && remoteThreads)
        adoptMergedComments(lane, pulled.plan, remoteThreads);
    } catch (cause) {
      logFinishStageError('readCommentsBack', lane.ref.planId, cause);
      const error = shareError(
        'unavailable',
        'The plan was synced to Canopy Cloud, but its comments could not be read back. Try again.',
        { writeSent, stage: 'finish' },
        cause,
      );
      afterSavedShare.add(error);
      throw error;
    }
  }

  /**
   * The comments a background PUT answered, merged under its held fence. A
   * failure is recorded under that same fence, so a worktree hold waiting
   * behind it can never leave the share `synced` over unsaved comments.
   */
  async function mergeBackgroundComments(
    lane: PlanLane,
    op: SyncOp,
    remote: SharedPlanDetail,
    account: VerifiedAccount,
    order: number | undefined,
  ): Promise<boolean> {
    try {
      const merged = await mergePushedComments(
        lane,
        remote,
        account,
        order,
        true,
      );
      if (!merged) return false;
      adoptMergedComments(lane, merged, remote.commentThreads);
      return true;
    } catch (error) {
      if (error instanceof CanopyOperationError) afterSavedShare.add(error);
      const lastSyncError = safeSyncErrorMessage(error);
      await writeShareState(
        lane.ref,
        (current) =>
          lane.sync === op && current?.remoteId === remote.id
            ? { ...current, syncStatus: 'error', lastSyncError }
            : current,
        { fenceHeld: true },
      ).catch(() => undefined);
      throw error;
    }
  }

  /**
   * The comments a merge from Cloud left locally are Cloud's: nothing in them
   * is a local edit to publish. Recording their hash keeps a later sync (a
   * finish retry included) from sending them back in a PUT, which would
   * reapply thread status over a teammate's newer resolve or reopen. A local
   * edit the merge kept, or one made after it, still differs and is published.
   */
  function adoptMergedComments(
    lane: PlanLane,
    plan: StoredPlan,
    remoteThreads: WirePlanCommentThread[],
  ): void {
    const tracked = toTrackedPlan(plan);
    if (!tracked) return;
    const local = toWireCommentThreads(tracked.commentThreads);
    // Only when the merge left what Cloud holds, in everything a PUT could
    // change (threads, their status, which comments exist; Cloud keeps a
    // comment's first body once its id exists): a reply or
    // status change the merge kept (saved while the PUT was in flight) is not
    // on Cloud, so it must still be published. Timestamps and anchor state
    // the desktop keeps or recomputes are not compared.
    if (publishableComments(local) === publishableComments(remoteThreads))
      lane.lastPushedCommentHash = commentThreadsHash(local);
  }

  function publishableComments(threads: WirePlanCommentThread[]): string {
    return JSON.stringify(
      threads
        .map((thread) => ({
          id: thread.id,
          status: thread.status,
          comments: thread.comments
            .map((comment) => comment.id)
            .sort((a, b) => a.localeCompare(b)),
        }))
        .sort((a, b) => a.id.localeCompare(b.id)),
    );
  }

  function wireThreadsOf(raw: unknown): WirePlanCommentThread[] | null {
    if (!Array.isArray(raw)) return null;
    const salvaged = salvageCommentThreads(raw);
    return salvaged ? toWireCommentThreads(salvaged) : null;
  }

  /**
   * Marks a share `synced` once its PUT's snapshot and comments are saved,
   * only while it still names that remote and snapshot. A refusal (a worktree
   * hold) is a retried finish error, so the share never strands `pending` or
   * `syncing` without a timer.
   */
  async function markSynced(
    ref: SyncRef,
    remoteId: string,
    snapshotHash: string,
    repositories: SharedPlanPayloadParts['repositories'],
    fenceHeld = false,
  ): Promise<void> {
    try {
      await writeShareState(
        ref,
        (current, latestTracked) => {
          if (
            current?.remoteId !== remoteId ||
            current.lastSyncedSnapshotHash !== snapshotHash ||
            computeSnapshotHash(latestTracked, repositories) !== snapshotHash
          )
            return current;
          const next: TrackedPlanShareState = {
            ...current,
            syncStatus: 'synced',
          };
          delete next.lastSyncError;
          return next;
        },
        fenceHeld ? { fenceHeld: true } : undefined,
      );
    } catch (cause) {
      logFinishStageError('markSyncedIfCurrent', ref.planId, cause);
      const error = shareError(
        'unavailable',
        'The plan was synced to Canopy Cloud, but its sync status could not be saved. Try again.',
        { writeSent: true, stage: 'finish' },
        cause,
      );
      afterSavedShare.add(error);
      throw error;
    }
  }

  async function buildParts(
    plan: TrackedPlanData,
  ): Promise<SharedPlanPayloadParts> {
    const repositories = await sources.buildRepositoryRefs({
      projectId: plan.projectId,
      worktreeId: worktreeIdForSavedReference(plan.projectId, plan.worktreeId),
    });
    return buildPayloadParts(plan, repositories);
  }

  function uncertain(error: CanopyOperationError): CanopyOperationError {
    uncertainOutcomes.add(error);
    return error;
  }

  async function sendCloudPlanWrite(input: {
    readonly operation: string;
    readonly method: 'POST' | 'PUT';
    readonly path: string;
    readonly body: unknown;
    readonly account: VerifiedAccount;
    readonly signal?: AbortSignal;
  }): Promise<{
    readonly detail: SharedPlanDetail;
    readonly commentsOmitted: boolean;
  }> {
    const reply = await sources.cloudAccount.requests.request({
      audience: { operation: input.operation, key: randomUUID() },
      method: input.method,
      path: input.path,
      body: input.body,
      expectedAccountId: input.account.accountId,
      expectedCredentialGeneration: input.account.credentialGeneration,
      timeoutMs: requestTimeoutMs,
      maxResponseBytes: CLOUD_ACCOUNT_REQUEST_MAX_RESPONSE_BYTES,
      omitOversizedJsonFields: ['content', 'diagrams', 'commentThreads'],
      signal: input.signal,
      requireValidated401: true,
    });
    if (reply.kind === 'refused') {
      const refusal = mapCloudRefusal(reply, true, 'publish');
      // Sent, with no readable answer (or cut off while in flight): Cloud
      // may hold the write or not.
      throw reply.reason === 'unreachable' ||
        reply.reason === 'invalid_response' ||
        reply.reason === 'revoked'
        ? uncertain(refusal)
        : refusal;
    }
    if (reply.status < 200 || reply.status >= 300) {
      const error = mapHttpError(
        reply.status,
        reply.body,
        { requestId: reply.requestId, retryAfterMs: reply.retryAfterMs },
        true,
        'publish',
      );
      // A server failure may follow its commit.
      throw reply.status >= 500 ? uncertain(error) : error;
    }
    // Cloud answers a plan write 200 or 201 with the plan it saved; any other
    // 2xx, or a body that is not that plan, proves nothing either way.
    const detail =
      reply.status === 200 || reply.status === 201
        ? parseSharedPlanDetail(reply.body)
        : null;
    if (!detail) {
      throw uncertain(
        shareError(
          'unavailable',
          'Cloud returned an unexpected shared plan response.',
          { cloudCode: 'invalid-response', writeSent: true, stage: 'publish' },
        ),
      );
    }
    return { detail, commentsOmitted: reply.omittedJsonFields === true };
  }

  /** A plan update (PUT); an unknown outcome is kept on the lane to reconcile. */
  async function sendPlanUpdate(
    lane: PlanLane,
    input: {
      readonly operation: string;
      readonly plan: TrackedPlanData;
      readonly share: TrackedPlanShareState;
      readonly parts: SharedPlanPayloadParts;
      readonly account: VerifiedAccount;
      readonly signal: AbortSignal;
    },
  ): Promise<{
    readonly detail: SharedPlanDetail;
    readonly commentsOmitted: boolean;
  }> {
    const expectedSnapshotHash = input.share.lastSyncedSnapshotHash;
    const record = (sentSnapshotHash: string): void => {
      if (expectedSnapshotHash === undefined) return;
      lane.uncertain = {
        remoteId: input.share.remoteId,
        expectedSnapshotHash,
        sentSnapshotHash,
      };
    };
    let sent: {
      readonly detail: SharedPlanDetail;
      readonly commentsOmitted: boolean;
    };
    try {
      sent = await sendCloudPlanWrite({
        operation: input.operation,
        method: 'PUT',
        path: `${sources.apiPrefix}/plans/${encodeURIComponent(input.share.remoteId)}`,
        body: buildUpdatePayload(input.plan, input.parts, input.share),
        account: input.account,
        signal: input.signal,
      });
    } catch (error) {
      // Anything but a definite answer (a cancel or abort included) leaves
      // the outcome unknown.
      if (
        !(error instanceof CanopyOperationError) ||
        uncertainOutcomes.has(error)
      )
        record(input.parts.snapshotHash);
      throw error;
    }
    // Applied, but kept unsettled until the caller saves Cloud's answer: a
    // failed save is then reconciled, never resent with the old hash.
    record(sent.detail.snapshotHash);
    return sent;
  }

  /**
   * Settles an update whose outcome is unknown, before any other write of the
   * plan: Cloud's snapshot hash says whether it committed. Committed, the
   * share saves Cloud's state and reads comments back before publishing any;
   * not committed, the update is simply sent again; a third snapshot is a
   * conflict. A comment-only update leaves the snapshot unchanged, so it is
   * settled by reading the comments back.
   */
  async function reconcileUncertain(
    lane: PlanLane,
    account: VerifiedAccount,
    signal: AbortSignal,
  ): Promise<'none' | 'committed' | 'not_committed'> {
    const pending = lane.uncertain;
    if (!pending) return 'none';
    const plan = toTrackedPlan(
      await readPlan(scopeOf(lane.ref), lane.ref.planId),
    );
    if (plan?.share?.remoteId !== pending.remoteId) {
      if (lane.uncertain === pending) lane.uncertain = undefined;
      return 'none';
    }
    if (pending.sentSnapshotHash === pending.expectedSnapshotHash) {
      if (lane.uncertain === pending) lane.uncertain = undefined;
      return 'committed';
    }
    const reply = await sources.cloudAccount.requests.request({
      audience: { operation: 'core.plan.share.sync', key: randomUUID() },
      method: 'GET',
      path: `${sources.apiPrefix}/plans/${encodeURIComponent(pending.remoteId)}`,
      expectedAccountId: account.accountId,
      expectedCredentialGeneration: account.credentialGeneration,
      timeoutMs: requestTimeoutMs,
      maxResponseBytes: CLOUD_ACCOUNT_REQUEST_MAX_RESPONSE_BYTES,
      omitOversizedJsonFields: ['content', 'diagrams', 'commentThreads'],
      signal,
      requireValidated401: true,
    });
    if (reply.kind === 'refused') {
      throw mapCloudRefusal(reply, false, 'prepare');
    }
    if (reply.status < 200 || reply.status >= 300) {
      throw mapHttpError(
        reply.status,
        reply.body,
        { requestId: reply.requestId, retryAfterMs: reply.retryAfterMs },
        false,
        'prepare',
      );
    }
    const detail =
      reply.status === 200 ? parseSharedPlanDetail(reply.body) : null;
    if (!detail || detail.id !== pending.remoteId) {
      throw shareError(
        'unavailable',
        'Cloud returned an unexpected shared plan response.',
        { cloudCode: 'invalid-response', writeSent: false, stage: 'prepare' },
      );
    }
    if (detail.snapshotHash === pending.sentSnapshotHash) {
      const saved = await writeShareState(lane.ref, (current) =>
        current?.remoteId === pending.remoteId &&
        current.lastSyncedSnapshotHash === pending.expectedSnapshotHash
          ? shareFromRemote(sources.serverId, detail, {
              ...(current.teamId ? { teamId: current.teamId } : {}),
              ...(current.organizationId
                ? { organizationId: current.organizationId }
                : {}),
              ownerAccountId:
                current.ownerAccountId ?? (detail.createdBy.id || undefined),
              syncStatus: 'pending',
            })
          : current,
      );
      if (!saved) {
        throw shareError(
          'unavailable',
          'The plan was synced to Canopy Cloud, but local share state could not be saved. Try again.',
          { writeSent: false, stage: 'prepare' },
        );
      }
      if (lane.uncertain === pending) lane.uncertain = undefined;
      return 'committed';
    }
    if (lane.uncertain === pending) lane.uncertain = undefined;
    if (detail.snapshotHash === pending.expectedSnapshotHash)
      return 'not_committed';
    throw shareError('conflict', fixedHttpErrorMessage(409, true), {
      httpStatus: 409,
      cloudCode: 'http-error',
      isValidatedServerError: true,
      writeSent: false,
      stage: 'prepare',
    });
  }

  async function sendCloudPlanDelete(input: {
    readonly operation: string;
    readonly remoteId: string;
    readonly account: VerifiedAccount;
    readonly allowValidated404: boolean;
    readonly signal?: AbortSignal;
  }): Promise<void> {
    const reply = await sources.cloudAccount.requests.request({
      audience: { operation: input.operation, key: randomUUID() },
      method: 'DELETE',
      path: `${sources.apiPrefix}/plans/${encodeURIComponent(input.remoteId)}`,
      expectedAccountId: input.account.accountId,
      expectedCredentialGeneration: input.account.credentialGeneration,
      timeoutMs: requestTimeoutMs,
      signal: input.signal,
      requireValidated401: true,
    });
    if (reply.kind === 'refused') {
      throw mapCloudRefusal(reply, true, 'publish');
    }
    // Only a validated Cloud JSON 404 envelope under proven creator custody
    // confirms the hosted copy is gone: Cloud returns the same 404 for another
    // creator's live plan, and unvalidated proxy/HTML 404s are never proof.
    if (
      input.allowValidated404 &&
      reply.status === 404 &&
      extractValidatedServerError(reply.body) !== null
    ) {
      return;
    }
    if (reply.status < 200 || reply.status >= 300) {
      throw mapHttpError(
        reply.status,
        reply.body,
        { requestId: reply.requestId, retryAfterMs: reply.retryAfterMs },
        true,
        'publish',
      );
    }
  }

  // ---------------------------------------------------------------------
  // Background sync
  // ---------------------------------------------------------------------

  /** One attempt of a background sync; it throws to retry or stop. */
  async function syncAttempt(lane: PlanLane, op: SyncOp): Promise<void> {
    const { ref } = lane;
    const scope = scopeOf(ref);
    const stored = await readPlan(scope, ref.planId);
    if (isStale(op)) return;
    const plan = toTrackedPlan(stored);
    if (!plan?.share || plan.share.shareScope === 'private') return;

    const confirmed = lane.boundAccount;
    const bound =
      op.account ??
      (confirmed?.remoteId === plan.share.remoteId ? confirmed : undefined);
    const account = await resolveVerifiedAccount(
      bound?.accountId ?? plan.share.ownerAccountId,
      'access',
      false,
    );
    if (isStale(op)) return;
    if (
      bound !== undefined &&
      account.credentialGeneration !== bound.credentialGeneration
    ) {
      throw shareError(
        'failed_precondition',
        'The signed-in Cloud account changed. Try sharing again.',
        { writeSent: false, stage: 'access' },
      );
    }
    if (
      plan.share.ownerAccountId !== undefined &&
      plan.share.ownerAccountId !== account.accountId
    ) {
      return;
    }
    op.account = {
      accountId: account.accountId,
      credentialGeneration: account.credentialGeneration,
    };

    if ((await reconcileUncertain(lane, account, op.signal)) === 'committed')
      op.readFirst = true;
    if (isStale(op)) return;

    try {
      await writeShareStatus(ref, 'syncing');
    } catch (cause) {
      // Nothing was sent: a refusal here (a held worktree fence, which the
      // daemon answers failed_precondition) is retried, never a stop.
      const refusal = shareError(
        'unavailable',
        'This worktree is temporarily locked. Try again in a moment.',
        { writeSent: false, stage: 'prepare' },
        cause,
      );
      fenceRefusals.add(refusal);
      throw refusal;
    }

    // At most twice: a read-back first, then what it left to publish.
    for (let pass = 0; pass < 2; pass += 1) {
      if (isStale(op)) return;
      const latest = toTrackedPlan(await readPlan(scope, ref.planId));
      if (isStale(op)) return;
      const latestShare = latest?.share;
      if (!latest || !latestShare || latestShare.shareScope === 'private')
        return;
      if (
        latestShare.ownerAccountId !== undefined &&
        latestShare.ownerAccountId !== account.accountId
      ) {
        return;
      }
      const parts = await buildParts(latest);
      if (isStale(op)) return;
      const localThreads = toWireCommentThreads(latest.commentThreads);
      const commentHash = commentThreadsHash(localThreads);
      if (parts.snapshotHash !== latestShare.lastSyncedSnapshotHash) {
        await publish(
          lane,
          op,
          account,
          latest,
          latestShare,
          parts,
          commentHash,
        );
        return;
      }
      const unpublished =
        localThreads.length > 0 && commentHash !== lane.lastPushedCommentHash;
      if (unpublished && !op.readFirst) {
        await publish(
          lane,
          op,
          account,
          latest,
          latestShare,
          parts,
          commentHash,
        );
        return;
      }
      if (pass === 0) {
        await readCommentsBack(lane, account, op.signal, false);
        op.readFirst = false;
        // A read-back left something unpublished: publish it in this attempt.
        if (unpublished || op.dirty) continue;
      }
      // A queued unshare decides first; should it fail, this op runs again.
      if (lane.unshare) {
        op.dirty = true;
        return;
      }
      if (!isStale(op) && !op.dirty)
        await markSynced(
          ref,
          latestShare.remoteId,
          parts.snapshotHash,
          parts.repositories,
        );
      return;
    }
  }

  /** Sends a background update and settles its reply. */
  async function publish(
    lane: PlanLane,
    op: SyncOp,
    account: VerifiedAccount,
    latest: TrackedPlanData,
    latestShare: TrackedPlanShareState,
    parts: SharedPlanPayloadParts,
    commentHash: string,
  ): Promise<void> {
    const { ref } = lane;
    await ensurePlansCapability(account, 'core.plan.share.sync', op.signal);
    if (isStale(op)) return;
    const commentOrder = options.nextCommentRefreshOrder?.();
    const written = await withWorktreeFence(scopeOf(ref), async () => {
      const { detail: result, commentsOmitted } = await sendPlanUpdate(lane, {
        operation: 'core.plan.share.sync',
        plan: latest,
        share: latestShare,
        parts,
        account,
        signal: op.signal,
      });
      const creatorId = result.createdBy.id || undefined;
      if (creatorId === account.accountId) {
        lane.boundAccount = {
          accountId: creatorId,
          credentialGeneration: account.credentialGeneration,
          remoteId: result.id,
        };
      }
      if (disposed) return { result, commentsOmitted };
      // Always persist the confirmed snapshot hash and remote revision, even
      // with an unshare queued: if its DELETE fails, the next sync must start
      // from the new hash instead of hitting 409. The status stays `pending`
      // here; `synced` is written only once the reply's comments are saved.
      let othersPending = false;
      let updated: StoredPlan | null;
      try {
        updated = await writeShareState(
          ref,
          (current, latestTracked) => {
            if (current?.remoteId !== result.id) return current;
            othersPending =
              computeSnapshotHash(latestTracked, parts.repositories) !==
                result.snapshotHash ||
              commentThreadsHash(
                toWireCommentThreads(latestTracked.commentThreads),
              ) !== commentHash;
            return shareFromRemote(sources.serverId, result, {
              ownerAccountId: current.ownerAccountId ?? creatorId,
              syncStatus: 'pending',
            });
          },
          { fenceHeld: true },
        );
      } catch (localError) {
        logFinishStageError('core.plan.share.sync', ref.planId, localError);
        throw shareError(
          'unavailable',
          'The plan was synced to Canopy Cloud, but local share state could not be saved. Try again.',
          { writeSent: true, stage: 'finish' },
          localError,
        );
      }
      if (!updated) {
        throw shareError(
          'unavailable',
          'The plan was synced to Canopy Cloud, but local share state could not be saved. Try again.',
          { writeSent: true, stage: 'finish' },
        );
      }
      // Cloud acknowledged these comments: a retry after a failed merge or
      // read-back reads them instead of replaying this PUT.
      lane.lastPushedCommentHash = commentHash;
      lane.uncertain = undefined;
      if (!commentsOmitted && !isStale(op)) {
        const merged = await mergeBackgroundComments(
          lane,
          op,
          result,
          account,
          commentOrder,
        );
        // A queued unshare leaves the share `pending`: this op runs again
        // should that unshare fail.
        if (lane.unshare) op.dirty = true;
        if (
          merged &&
          !othersPending &&
          !op.dirty &&
          !lane.unshare &&
          !isStale(op)
        )
          await markSynced(
            ref,
            result.id,
            result.snapshotHash,
            parts.repositories,
            true,
          );
      }
      return { result, commentsOmitted };
    });
    if (isStale(op) || !written.commentsOmitted) return;
    // The reply omitted comments: read them back, then mark `synced`.
    if (lane.unshare) {
      op.dirty = true;
      return;
    }
    await readCommentsBack(lane, account, op.signal, true);
    if (!isStale(op) && !op.dirty && !lane.unshare)
      await markSynced(
        ref,
        written.result.id,
        written.result.snapshotHash,
        parts.repositories,
      );
  }

  /** Records a failed attempt and decides, once, whether its op retries or stops. */
  async function handleSyncError(
    lane: PlanLane,
    op: SyncOp,
    error: unknown,
  ): Promise<void> {
    const { ref } = lane;
    let latest: TrackedPlanData | null;
    try {
      latest = toTrackedPlan(await readPlan(scopeOf(ref), ref.planId));
    } catch {
      // The plan could not be read: retry the attempt, decide then.
      if (lane.sync !== op || isStale(op)) return;
      op.attempts += 1;
      armSync(lane, op, backoffMs(op.attempts));
      return;
    }
    if (lane.sync !== op || isStale(op)) return;
    if (!latest?.share) {
      dropSync(lane, op);
      return;
    }
    const isOperationError = error instanceof CanopyOperationError;
    const finish = isFinishStageError(error);
    const stop = finish
      ? !(isOperationError && afterSavedShare.has(error)) ||
        op.finishAttempts >= MAX_FINISH_RETRIES
      : !(isOperationError && fenceRefusals.has(error)) &&
        !(isOperationError && uncertainOutcomes.has(error)) &&
        shouldStopRetryingShareError(error, { includeNotFound: true });
    const remoteId = latest.share.remoteId;
    const lastSyncError = safeSyncErrorMessage(error);
    let recorded = false;
    try {
      await writeShareState(ref, (share) => {
        recorded = false;
        if (share?.remoteId !== remoteId) return share;
        recorded = true;
        return {
          ...share,
          syncStatus: finish || stop ? 'error' : 'pending',
          lastSyncError,
        };
      });
    } catch {
      // The status write met the same held fence: a retry is armed even for
      // a stop, so the share never strands `syncing`.
      recorded = false;
    }
    if (lane.sync !== op || isStale(op)) return;
    if (stop) {
      if (op.dirty) {
        // An edit arrived during the failed attempt: that is new work.
        const next = newSyncOp(op.account, op);
        lane.sync = next;
        armSync(lane, next, debounceMs);
        return;
      }
      // A stop stays a stop: only its unrecorded `error` status is retried,
      // never the sync, which could resend a committed write.
      op.phase = 'stopped';
      op.stop = { remoteId, lastSyncError, recorded, attempts: 0 };
      armStatus(lane, op);
      return;
    }
    if (finish) {
      op.finishAttempts += 1;
      op.readFirst = true;
    }
    op.attempts += 1;
    armSync(lane, op, op.dirty ? debounceMs : backoffMs(op.attempts));
  }

  // ---------------------------------------------------------------------
  // Foreground share and unshare
  // ---------------------------------------------------------------------

  function ownerRefusal(
    plan: TrackedPlanData,
    createsShare: boolean,
    account: VerifiedAccount,
  ): CanopyOperationError | null {
    return !createsShare &&
      plan.share?.ownerAccountId !== undefined &&
      plan.share.ownerAccountId !== account.accountId
      ? shareError(
          'permission_denied',
          'You do not have permission to update a plan shared by another account.',
          { writeSent: false, stage: 'access' },
        )
      : null;
  }

  function createsShareFor(
    plan: TrackedPlanData,
    shareScope: TrackedPlanShareState['shareScope'],
  ): boolean {
    const replacesPrivateShare =
      plan.share?.shareScope === 'private' && shareScope !== 'private';
    return !plan.share || replacesPrivateShare;
  }

  function unsharingConflict(): CanopyOperationError {
    return shareError(
      'conflict',
      'This plan is being unshared. Try again in a moment.',
      { writeSent: false, stage: 'prepare' },
    );
  }

  async function shareNow(
    params: PlanShareParams,
    context: CanopyHandlerContext,
  ): Promise<StoredPlan | null> {
    const scope = writeScope(params.scope);
    await supportedScope(scope);
    assertShareScopeTarget(params);
    const lane = laneFor(canonicalRef(scope, params.planId));
    if (lane.unshare) throw unsharingConflict();
    // Every check that can refuse runs before the share is queued, so a
    // refused share never touches the plan's queued work.
    const plan = toTrackedPlan(await readPlan(scope, params.planId));
    if (!plan) return null;
    const expectedAccountId =
      context.metadata.expectedCloudAccountId?.trim() || undefined;
    const account = await resolveVerifiedAccount(
      expectedAccountId,
      'access',
      true,
    );
    const shareScope = params.shareScope ?? 'private';
    const refusal = ownerRefusal(
      plan,
      createsShareFor(plan, shareScope),
      account,
    );
    if (refusal) throw refusal;
    const signal = foregroundSignal(context.signal);
    await ensurePlansCapability(account, 'core.plan.share', signal);
    if (lane.unshare) throw unsharingConflict();
    return runForeground(lane, () =>
      shareOp(lane, params, account, shareScope, signal),
    );
  }

  async function shareOp(
    lane: PlanLane,
    params: PlanShareParams,
    account: VerifiedAccount,
    shareScope: TrackedPlanShareState['shareScope'],
    signal: AbortSignal,
  ): Promise<StoredPlan | null> {
    const { ref } = lane;
    const scope = scopeOf(ref);
    const before = toTrackedPlan(await readPlan(scope, params.planId));
    if (!before) return null;
    if (before.share && !createsShareFor(before, shareScope)) {
      const refusal = ownerRefusal(before, false, account);
      if (refusal) throw refusal;
      // An earlier update whose outcome is unknown is settled first.
      try {
        await reconcileUncertain(lane, account, signal);
      } catch (error) {
        await writeShareStatus(ref, 'error', safeSyncErrorMessage(error)).catch(
          () => undefined,
        );
        throw error;
      }
    }
    const editsSeen = lane.edits;
    const plan = toTrackedPlan(await readPlan(scope, params.planId));
    if (!plan) return null;
    const createsShare = createsShareFor(plan, shareScope);
    const refusal = ownerRefusal(plan, createsShare, account);
    if (refusal) throw refusal;

    if (plan.share) {
      await writeShareStatus(ref, 'syncing');
    }

    try {
      const outcome = await withWorktreeFence(scope, async () => {
        const parts = await buildParts(plan);
        const commentOrder = options.nextCommentRefreshOrder?.();
        const { detail: remote, commentsOmitted } =
          !createsShare && plan.share
            ? await sendPlanUpdate(lane, {
                operation: 'core.plan.share',
                plan,
                share: plan.share,
                parts,
                account,
                signal,
              })
            : await sendCloudPlanWrite({
                operation: 'core.plan.share',
                method: 'POST',
                path: `${sources.apiPrefix}/plans`,
                body: buildCreatePayload(plan, parts, {
                  shareScope,
                  teamId: params.teamId,
                  organizationId: params.organizationId,
                }),
                account,
                signal,
              });
        const initialShareTargetIds = createsShare
          ? {
              ...(shareScope === 'team' && params.teamId
                ? { teamId: params.teamId }
                : {}),
              ...(shareScope === 'organization' && params.organizationId
                ? { organizationId: params.organizationId }
                : {}),
            }
          : {};
        const shareCreatorId =
          remote.createdBy.id || (createsShare ? account.accountId : undefined);
        // A stored creator holds only for the remote it was proven on: a POST
        // that replaced the share (another scope or account) answers a new
        // remote ID whose creator is this reply's.
        const keptOwnerAccountId =
          plan.share?.remoteId === remote.id
            ? plan.share.ownerAccountId
            : undefined;
        const nextShare = shareFromRemote(sources.serverId, remote, {
          ...initialShareTargetIds,
          ownerAccountId: keptOwnerAccountId ?? shareCreatorId,
        });
        if (shareCreatorId === account.accountId) {
          lane.boundAccount = {
            accountId: shareCreatorId,
            credentialGeneration: account.credentialGeneration,
            remoteId: remote.id,
          };
        }

        let drifted = false;
        let updated: StoredPlan | null;
        try {
          updated = await writeShareState(
            ref,
            (_current, latestTracked) => {
              if (createsShare) {
                const latestHash = computeSnapshotHash(
                  latestTracked,
                  parts.repositories,
                );
                if (latestHash !== parts.snapshotHash) {
                  drifted = true;
                  return {
                    ...nextShare,
                    syncStatus: 'pending',
                    lastSyncError: undefined,
                  };
                }
              }
              drifted = false;
              return nextShare;
            },
            { fenceHeld: true },
          );
        } catch (localError) {
          logFinishStageError('core.plan.share', ref.planId, localError);
          throw shareError(
            'unavailable',
            'The plan was published to Canopy Cloud, but local share state could not be saved. Try again.',
            { writeSent: true, stage: 'finish' },
            localError,
          );
        }
        if (!updated) {
          throw shareError(
            'unavailable',
            'The plan was published to Canopy Cloud, but local share state could not be saved. Try again.',
            { writeSent: true, stage: 'finish' },
          );
        }
        // Cloud's answer is saved: nothing about this update is unknown.
        lane.uncertain = undefined;

        // This share published the plan as it read it: background sync work
        // queued before that read is superseded; an edit since is not.
        const op = lane.sync;
        if (op && op.phase !== 'running' && lane.edits === editsSeen)
          dropSync(lane, op);
        if (drifted || lane.edits !== editsSeen) {
          scheduleEdit(lane, {
            accountId: account.accountId,
            credentialGeneration: account.credentialGeneration,
          });
        }
        if (drifted) return { plan: updated, pullComments: false };
        if (commentsOmitted) return { plan: updated, pullComments: true };
        const merged = await mergePushedComments(
          lane,
          remote,
          account,
          commentOrder,
          true,
        );
        return { plan: merged ?? updated, pullComments: false };
      });
      if (outcome.pullComments)
        return (
          (await pullPaginatedComments(lane, account, signal)) ?? outcome.plan
        );
      return outcome.plan;
    } catch (error) {
      if (plan.share || isFinishStageError(error)) {
        await writeShareStatus(ref, 'error', safeSyncErrorMessage(error)).catch(
          () => undefined,
        );
      }
      throw error;
    }
  }

  async function unshareNow(
    params: PlanUnshareParams,
    context: CanopyHandlerContext,
  ): Promise<StoredPlan | null> {
    const scope = writeScope(params.scope);
    await supportedScope(scope);
    const expectedAccountId =
      context.metadata.expectedCloudAccountId?.trim() || undefined;
    // Verify caller account custody BEFORE joining an existing unshare so a
    // mismatched or signed-out caller cannot piggyback on another unshare.
    const verifiedAccount = await resolveVerifiedAccount(
      expectedAccountId,
      'access',
      true,
    );
    const lane = laneFor(canonicalRef(scope, params.planId));
    const existing = lane.unshare;
    if (existing) {
      if (
        existing.accountId === verifiedAccount.accountId &&
        existing.credentialGeneration === verifiedAccount.credentialGeneration
      ) {
        return existing.promise;
      }
      throw shareError(
        'conflict',
        'This plan is being unshared under another account. Try again.',
        { writeSent: false, stage: 'prepare' },
      );
    }
    // Refused before it is queued: another account's share is never paused.
    const initialOwnerAccountId = confirmedOwnerFor(
      lane,
      toTrackedPlan(await readPlan(scope, params.planId))?.share,
    );
    if (
      initialOwnerAccountId !== undefined &&
      initialOwnerAccountId !== verifiedAccount.accountId
    ) {
      throw shareError(
        'permission_denied',
        'You do not have permission to unshare a plan shared by another account.',
        { writeSent: false, stage: 'access' },
      );
    }
    const again = lane.unshare;
    if (again) {
      if (
        again.accountId === verifiedAccount.accountId &&
        again.credentialGeneration === verifiedAccount.credentialGeneration
      ) {
        return again.promise;
      }
      throw shareError(
        'conflict',
        'This plan is being unshared under another account. Try again.',
        { writeSent: false, stage: 'prepare' },
      );
    }

    const startAccountEpoch = accountEpoch;
    const signal = foregroundSignal(context.signal);
    const token: { entry?: LaneUnshare } = {};
    const promise = runForeground(lane, () =>
      unshareOp(lane, token, verifiedAccount, signal, startAccountEpoch),
    );
    const entry: LaneUnshare = {
      accountId: verifiedAccount.accountId,
      credentialGeneration: verifiedAccount.credentialGeneration,
      promise,
    };
    token.entry = entry;
    lane.unshare = entry;
    holdBackground(lane);
    // Abandoned (dispose) or settled, the lane is no longer unsharing.
    promise.then(
      () => {
        if (lane.unshare === entry) lane.unshare = undefined;
      },
      () => {
        if (lane.unshare === entry) lane.unshare = undefined;
      },
    );
    return promise;
  }

  async function unshareOp(
    lane: PlanLane,
    token: { entry?: LaneUnshare },
    verifiedAccount: VerifiedAccount,
    signal: AbortSignal,
    startAccountEpoch: number,
  ): Promise<StoredPlan | null> {
    const { ref } = lane;
    const scope = scopeOf(ref);
    let restoreSyncStatus: TrackedPlanShareState['syncStatus'] | undefined;
    try {
      await Promise.allSettled([...lane.side]);
      await options.drainCommentRefreshes?.(scope, ref.planId);
      const stored = await readPlan(scope, ref.planId);
      const plan = toTrackedPlan(stored);
      if (!stored || !plan) {
        dropSync(lane);
        return null;
      }
      const planShare = plan.share;
      if (!planShare) {
        dropSync(lane);
        return stored;
      }
      restoreSyncStatus = planShare.syncStatus;

      const ownerAccountId = confirmedOwnerFor(lane, planShare);
      if (
        ownerAccountId !== undefined &&
        ownerAccountId !== verifiedAccount.accountId
      ) {
        throw shareError(
          'permission_denied',
          'You do not have permission to unshare a plan shared by another account.',
          { writeSent: false, stage: 'access' },
        );
      }

      return await withWorktreeFence(scope, async () => {
        if (planShare.remoteId) {
          const account = await resolveVerifiedAccount(
            verifiedAccount.accountId,
            'access',
            true,
          );
          if (
            account.credentialGeneration !==
            verifiedAccount.credentialGeneration
          ) {
            throw shareError(
              'failed_precondition',
              'The signed-in Cloud account changed. Try again.',
              { writeSent: false, stage: 'access' },
            );
          }
          await ensurePlansCapability(account, 'core.plan.unshare', signal);
          await sendCloudPlanDelete({
            operation: 'core.plan.unshare',
            remoteId: planShare.remoteId,
            account,
            allowValidated404: ownerAccountId === account.accountId,
            signal,
          });
        }
        // Cloud's copy is gone: everything queued for it ends here.
        if (lane.boundAccount?.remoteId === planShare.remoteId)
          lane.boundAccount = undefined;
        lane.lastPushedCommentHash = undefined;
        lane.uncertain = undefined;
        dropSync(lane);
        try {
          return await writeShareState(
            ref,
            (current) =>
              current?.remoteId === planShare.remoteId ? undefined : current,
            { fenceHeld: true },
          );
        } catch (localError) {
          logFinishStageError('core.plan.unshare', ref.planId, localError);
          throw shareError(
            'unavailable',
            'The plan was unshared in Canopy Cloud, but local share state could not be cleared. Try again.',
            { writeSent: true, stage: 'finish' },
            localError,
          );
        }
      });
    } catch (error) {
      if (lane.unshare === token.entry) lane.unshare = undefined;
      if (
        !isFinishStageError(error) &&
        accountEpoch === startAccountEpoch &&
        !disposed
      )
        resumeAfterFailedUnshare(lane, restoreSyncStatus, verifiedAccount);
      throw error;
    } finally {
      if (lane.unshare === token.entry) lane.unshare = undefined;
    }
  }

  /**
   * A failed unshare leaves the plan's background work exactly as it found
   * it: the paused sync resumes as itself (its budgets and read-first flag),
   * a stopped sync stays stopped (only its unrecorded status is retried), and
   * only a share left unsynced with nothing queued gets a new sync.
   */
  function resumeAfterFailedUnshare(
    lane: PlanLane,
    restoreSyncStatus: TrackedPlanShareState['syncStatus'] | undefined,
    account: VerifiedAccount,
  ): void {
    const op = lane.sync;
    if (op && !isStale(op)) {
      if (op.phase === 'stopped') {
        op.held = false;
        if (op.stop && !op.stop.recorded) armStatus(lane, op);
      } else if (op.phase === 'waiting' && (op.held || !op.timer)) {
        armSync(lane, op, debounceMs);
      }
      return;
    }
    if (op) dropSync(lane, op);
    if (restoreSyncStatus !== undefined && restoreSyncStatus !== 'synced') {
      const next = newSyncOp(
        {
          accountId: account.accountId,
          credentialGeneration: account.credentialGeneration,
        },
        undefined,
      );
      lane.sync = next;
      armSync(lane, next, debounceMs);
    }
  }

  function enqueueForPlan(plan: TrackedPlanData): boolean {
    if (disposed) return false;
    if (!plan.share || plan.share.shareScope === 'private') return false;
    const lane = laneFor(
      canonicalRef(
        { projectId: plan.projectId, worktreeId: plan.worktreeId },
        plan.id,
      ),
    );
    lane.edits += 1;
    if (lane.unshare) {
      // Kept, paused: it runs only if the unshare fails.
      scheduleEdit(lane);
      return false;
    }
    const write = writeShareStatus(lane.ref, 'pending').catch(
      (error: unknown) => {
        sources.logError?.(
          `Failed to mark shared plan ${lane.ref.planId} pending sync`,
          error instanceof CanopyOperationError ? error.payload.kind : 'error',
        );
      },
    );
    lane.side.add(write);
    void write.then(() => lane.side.delete(write));
    scheduleEdit(lane);
    return true;
  }

  return {
    async share(params, context) {
      const written = await shareNow(params, context);
      return { plan: written ? toPortableStoredPlan(written) : null };
    },
    async unshare(params, context) {
      const written = await unshareNow(params, context);
      return { plan: written ? toPortableStoredPlan(written) : null };
    },
    async queueSync(scope, planId) {
      const validScope = writeScope(scope);
      await supportedScope(validScope);
      const stored = await readPlan(validScope, planId);
      const plan = toTrackedPlan(stored);
      if (!plan) return { queued: false };
      return { queued: enqueueForPlan(plan) };
    },
    onPlanMutated(stored) {
      const plan = toTrackedPlan(stored);
      if (plan) enqueueForPlan(plan);
    },
    isUnsharing(scope, planId) {
      return (
        lanes.get(planKey(canonicalRef(scope, planId)))?.unshare !== undefined
      );
    },
    subscribeEvents(listener, cursor) {
      if (cursor !== undefined && cursor !== null) {
        const oldestAvailable =
          eventLog.length > 0 ? eventLog[0].cursor.sequence : eventSequence + 1;
        if (
          cursor.daemonEpoch !== daemonEpoch ||
          cursor.sequence < oldestAvailable - 1 ||
          cursor.sequence > eventSequence
        ) {
          throw new CanopyOperationError({
            kind: 'failed_precondition',
            message:
              'Share event cursor is expired or does not match this daemon instance.',
            retry: { kind: 'never' },
          });
        }
        for (const entry of eventLog) {
          if (entry.cursor.sequence > cursor.sequence) {
            listener(entry.event, entry.cursor);
          }
        }
      }
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    async dispose() {
      disposed = true;
      disposeController.abort();
      accountController.abort();
      offAccountChanged();
      for (const lane of lanes.values()) dropSync(lane);
      listeners.clear();
      eventLog.length = 0;
      for (;;) {
        const inFlight: Promise<unknown>[] = [];
        for (const lane of lanes.values()) {
          if (lane.running) inFlight.push(lane.running);
          inFlight.push(...lane.side);
        }
        if (inFlight.length === 0) break;
        await Promise.allSettled(inFlight);
      }
    },
  };
}
