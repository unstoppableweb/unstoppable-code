// ---------------------------------------------------------------------------
// Add repository: the combine's browser contract (Task 5). Browser-safe.
//
// `POST /api/v1/cloud/worktrees/[worktreeId]/combine` starts or resumes one
// combine, keyed by the client's `operationId`;
// `GET …/combine/[operationId]` reads (and advances) it;
// `POST …/combine/[operationId]/cancel` asks to cancel it. Each answers
// `{ operation, worktree }`: 202 with `Retry-After` while the operation is
// pending, committed (navigate now, Core's finalize still pending) or
// cancelling; 200 once it completed, was cancelled or waits for the user.
//
// A failure is a fixed token from `CLOUD_WORKTREE_COMBINE_FAILURE_CODES`:
// never a path, a provider message or a credential. Requests are strict.
// ---------------------------------------------------------------------------

import { isCanonicalUuid } from '@/lib/uuid';

/** The most projects one combine adds (Task 3's selection bound). */
export const CLOUD_WORKTREE_COMBINE_MAX_SELECTED = 8;

export const CLOUD_WORKTREE_COMBINE_STATUSES = [
  /** Working; nothing decided yet. */
  'pending',
  /** COMMIT recorded with the move: the destination is authoritative. */
  'committed',
  /** Core acknowledged the finalize. Terminal. */
  'completed',
  /** CANCEL recorded; Core's cleanup is still running. */
  'cancelling',
  /** Cancelled, or refused before anything changed. Terminal. */
  'cancelled',
  /** Undecided and waiting for the user: retry, fix access, or cancel. */
  'blocked',
] as const;
export type CloudWorktreeCombineStatus =
  (typeof CLOUD_WORKTREE_COMBINE_STATUSES)[number];

/**
 * Sanitized combine failures. `retryable` is the fixed table below: a retry
 * (the same start request) or time can clear it; otherwise the user changes
 * the request or cancels.
 */
export const CLOUD_WORKTREE_COMBINE_FAILURE_CODES = [
  'cloud-worktree-combine-no-new-repository',
  'cloud-worktree-combine-source-invalid',
  'cloud-worktree-combine-selection-invalid',
  'cloud-worktree-combine-owner-unavailable',
  'cloud-worktree-combine-setup-unsupported',
  'cloud-worktree-combine-teardown-unsupported',
  'cloud-worktree-combine-too-many-repositories',
  'cloud-worktree-combine-repository-access',
  'cloud-worktree-combine-active-work',
  'cloud-worktree-combine-path-conflict',
  'cloud-worktree-combine-layout-unsupported',
  'cloud-worktree-combine-source-setup-incomplete',
  'cloud-worktree-combine-materialization-failed',
  'cloud-worktree-combine-provider-unavailable',
  'cloud-worktree-combine-committed',
  'cloud-worktree-changed',
] as const;
export type CloudWorktreeCombineFailureCode =
  (typeof CLOUD_WORKTREE_COMBINE_FAILURE_CODES)[number];

export const CLOUD_WORKTREE_COMBINE_FAILURE_RETRYABLE: Readonly<
  Record<CloudWorktreeCombineFailureCode, boolean>
> = {
  'cloud-worktree-combine-no-new-repository': false,
  'cloud-worktree-combine-source-invalid': false,
  'cloud-worktree-combine-selection-invalid': false,
  'cloud-worktree-combine-owner-unavailable': false,
  'cloud-worktree-combine-setup-unsupported': false,
  'cloud-worktree-combine-teardown-unsupported': false,
  'cloud-worktree-combine-too-many-repositories': false,
  'cloud-worktree-combine-repository-access': true,
  'cloud-worktree-combine-active-work': true,
  'cloud-worktree-combine-path-conflict': false,
  'cloud-worktree-combine-layout-unsupported': false,
  'cloud-worktree-combine-source-setup-incomplete': false,
  'cloud-worktree-combine-materialization-failed': true,
  'cloud-worktree-combine-provider-unavailable': true,
  'cloud-worktree-combine-committed': false,
  'cloud-worktree-changed': false,
};

/** Product copy for each failure token (docs/ux-writing.md, Add repository). */
export const CLOUD_WORKTREE_COMBINE_FAILURE_COPY: Readonly<
  Record<CloudWorktreeCombineFailureCode, string>
> = {
  'cloud-worktree-combine-no-new-repository':
    'These projects add no repository this worktree doesn’t already have. Choose another project.',
  'cloud-worktree-combine-source-invalid':
    'This worktree can’t take more repositories right now. Check that it’s ready and not archived, then try again.',
  'cloud-worktree-combine-selection-invalid':
    'One of the chosen projects can’t be combined with this worktree. Choose another project.',
  'cloud-worktree-combine-owner-unavailable':
    'Only projects with the same owner as this worktree can be combined. Choose a project from the same account or organization.',
  'cloud-worktree-combine-setup-unsupported':
    'One of the added repositories has a setup script. Adding it to an existing worktree isn’t supported yet.',
  'cloud-worktree-combine-teardown-unsupported':
    'One of the added repositories has a teardown script. Adding it to an existing worktree isn’t supported yet.',
  'cloud-worktree-combine-too-many-repositories':
    'That’s more repositories than one worktree can hold. Choose fewer projects.',
  'cloud-worktree-combine-repository-access':
    'GitHub access to one of the repositories is missing. Check access on GitHub, then try again.',
  'cloud-worktree-combine-active-work':
    'Waiting for work in this worktree to finish.',
  'cloud-worktree-combine-path-conflict':
    'A repository’s folder would collide with one already in this worktree. Choose another project.',
  'cloud-worktree-combine-layout-unsupported':
    'This worktree’s folder layout can’t take more repositories. Start a new task, then add repositories to its worktree.',
  'cloud-worktree-combine-source-setup-incomplete':
    'This worktree’s setup hasn’t finished. Once setup succeeds, add repositories again.',
  'cloud-worktree-combine-materialization-failed':
    'Couldn’t add the repositories to this worktree. Resume to try again.',
  'cloud-worktree-combine-provider-unavailable':
    'The cloud environment isn’t responding. Combining continues when it’s back.',
  'cloud-worktree-combine-committed':
    'The repositories were already added to this worktree.',
  'cloud-worktree-changed':
    'This worktree changed while combining. Cancel, then try again.',
};

/** Undecided failures that resolve without the user: still `pending`. */
export const CLOUD_WORKTREE_COMBINE_TRANSIENT_FAILURES: readonly CloudWorktreeCombineFailureCode[] =
  [
    'cloud-worktree-combine-active-work',
    'cloud-worktree-combine-provider-unavailable',
  ];

/** The status a journal's decision, phase and last failure stand for. */
export function cloudWorktreeCombineStatusOf(journal: {
  readonly decision: 'COMMIT' | 'CANCEL' | null;
  readonly phase: string;
  readonly errorCode: string | null;
}): CloudWorktreeCombineStatus {
  if (journal.decision === 'COMMIT') {
    return journal.phase === 'FINALIZED' ? 'completed' : 'committed';
  }
  if (journal.decision === 'CANCEL') {
    return journal.phase === 'CANCELLED' ? 'cancelled' : 'cancelling';
  }
  return journal.errorCode !== null &&
    isCloudWorktreeCombineFailureCode(journal.errorCode) &&
    !CLOUD_WORKTREE_COMBINE_TRANSIENT_FAILURES.includes(journal.errorCode)
    ? 'blocked'
    : 'pending';
}

export function isCloudWorktreeCombineFailureCode(
  value: unknown,
): value is CloudWorktreeCombineFailureCode {
  return CLOUD_WORKTREE_COMBINE_FAILURE_CODES.some((code) => code === value);
}

export interface CloudWorktreeCombineOperationDto {
  /** The client's operationId. */
  readonly id: string;
  readonly status: CloudWorktreeCombineStatus;
  /** The journal phase, lower-case (`claimed` … `finalized`, `cancelling`, `cancelled`). */
  readonly phase: string;
  /** Moves with every visible change. */
  readonly revision: number;
  /** Set once COMMIT is recorded: where the worktree now lives. */
  readonly destination: {
    readonly projectId: string;
    readonly worktreeId: string;
    /** A temporary project this combine created. */
    readonly created: boolean;
  } | null;
  readonly failure: {
    readonly code: CloudWorktreeCombineFailureCode;
    readonly retryable: boolean;
  } | null;
}

export interface CloudWorktreeCombineStartRequest {
  readonly operationId: string;
  /** The worktree's `lifecycleRevision` the client read. */
  readonly expectedRevision: number;
  /**
   * The worktree's aggregate `revision` the client read, checked under the
   * claim lock when given. The web core sends it; the REST route does not.
   * A precondition only, so it is not part of the request fingerprint.
   */
  readonly expectedWorktreeRevision?: number;
  /** The projects to add, in order: 1 to 8, distinct. */
  readonly selectedWorkspaceIds: readonly string[];
}

export interface CloudWorktreeCombineCancelRequest {
  /** The operation's `revision` the client read. */
  readonly expectedRevision: number;
}

export type CloudWorktreeCombineParse<T> =
  | { readonly ok: true; readonly value: T }
  | { readonly ok: false };

function isRevision(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

function onlyKeys(
  body: Readonly<Record<string, unknown>>,
  keys: readonly string[],
): boolean {
  return Object.keys(body).every((key) => keys.includes(key));
}

/** Strict: canonical lower-case UUIDs, a revision, 1 to 8 distinct projects. */
export function parseCloudWorktreeCombineStartRequest(
  body: Readonly<Record<string, unknown>>,
): CloudWorktreeCombineParse<CloudWorktreeCombineStartRequest> {
  const { operationId, expectedRevision, selectedWorkspaceIds } = body;
  if (
    !onlyKeys(body, ['operationId', 'expectedRevision', 'selectedWorkspaceIds'])
  ) {
    return { ok: false };
  }
  if (
    typeof operationId !== 'string' ||
    !isCanonicalUuid(operationId) ||
    !isRevision(expectedRevision) ||
    !Array.isArray(selectedWorkspaceIds)
  ) {
    return { ok: false };
  }
  const selected: readonly unknown[] = selectedWorkspaceIds;
  const ids = selected.filter(
    (id): id is string => typeof id === 'string' && isCanonicalUuid(id),
  );
  if (
    ids.length !== selected.length ||
    ids.length === 0 ||
    ids.length > CLOUD_WORKTREE_COMBINE_MAX_SELECTED ||
    new Set(ids).size !== ids.length
  ) {
    return { ok: false };
  }
  return {
    ok: true,
    value: { operationId, expectedRevision, selectedWorkspaceIds: ids },
  };
}

export function parseCloudWorktreeCombineCancelRequest(
  body: Readonly<Record<string, unknown>>,
): CloudWorktreeCombineParse<CloudWorktreeCombineCancelRequest> {
  const { expectedRevision } = body;
  if (!onlyKeys(body, ['expectedRevision']) || !isRevision(expectedRevision)) {
    return { ok: false };
  }
  return { ok: true, value: { expectedRevision } };
}

/** Whether the client keeps polling: 202 with `Retry-After`. */
export function isCloudWorktreeCombinePending(
  status: CloudWorktreeCombineStatus,
): boolean {
  return (
    status === 'pending' || status === 'committed' || status === 'cancelling'
  );
}
