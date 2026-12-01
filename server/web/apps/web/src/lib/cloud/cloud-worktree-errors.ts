// ---------------------------------------------------------------------------
// Cloud worktrees: typed errors (REG-3022).
//
// Browser-safe: no server imports. Services throw `CloudWorktreeError` for
// expected worktree outcomes. Routes serialize it as the cloud envelope
// `{ error: { code, message, details?, retryable? } }` through
// `toCloudWorktreeErrorBody`; the client reads it back with
// `readCloudWorktreeErrorBody`, which trusts only an allowlisted code and
// allowlisted details. Messages are fixed copy: never a provider message, a
// token, a path or file contents.
//
// `retryable` is attached only for known transient states: work that is still
// running or a failed provisioning or recovery that a retry can resume. A
// capacity refusal carries a `Retry-After` instead, and everything else needs
// a different request or an action by the user.
// ---------------------------------------------------------------------------

import {
  CLOUD_WORKTREE_REQUEST_REJECTION_COPY,
  isCloudWorktreeErrorCode,
  readCloudWorktreeErrorDetails,
  type CloudWorktreeErrorCode,
  type CloudWorktreeErrorDetails,
} from './cloud-worktree-contracts';

export type CloudWorktreeErrorStatus = 400 | 403 | 409 | 429 | 502 | 503;

export const CLOUD_WORKTREE_ERROR_STATUS: Readonly<
  Record<CloudWorktreeErrorCode, CloudWorktreeErrorStatus>
> = {
  'cloud-worktree-disabled': 403,
  'cloud-worktree-request-invalid': 400,
  'cloud-worktree-branch-invalid': 400,
  'cloud-worktree-branch-checked-out': 409,
  'cloud-worktree-branch-moved': 409,
  'cloud-worktree-template-not-ready': 409,
  'cloud-worktree-provisioning-in-progress': 503,
  'cloud-worktree-provisioning-failed': 502,
  'cloud-worktree-idempotency-conflict': 409,
  'cloud-worktree-capacity': 429,
  'cloud-worktree-binding-missing': 409,
  'cloud-worktree-binding-invalid': 409,
  'cloud-worktree-task-exists': 409,
  'cloud-worktree-archiving': 409,
  'cloud-worktree-archived': 409,
  'cloud-worktree-archive-pending': 409,
  'cloud-worktree-archive-first': 409,
  'cloud-worktree-recovery-needed': 409,
  'cloud-worktree-recovery-in-progress': 503,
  'cloud-worktree-recovery-sends-in-flight': 503,
  'cloud-worktree-recovery-failed': 502,
  'cloud-worktree-checkpoint-blocked': 409,
  'cloud-worktree-checkpoint-disabled': 503,
  'cloud-worktree-checkpoint-missing': 409,
  'cloud-worktree-archive-isolation-unavailable': 409,
  'cloud-worktree-checkpoint-lfs-unsupported': 409,
  'cloud-worktree-wake-required': 409,
  'cloud-worktree-checkout-unsupported': 400,
  'cloud-worktree-changed': 409,
  'cloud-worktree-combining': 409,
  'cloud-worktree-combine-disabled': 403,
  'cloud-worktree-combine-busy': 409,
  'cloud-worktree-parent-moved': 409,
  'cloud-worktree-moved': 409,
};

export const CLOUD_WORKTREE_ERROR_COPY: Readonly<
  Record<CloudWorktreeErrorCode, string>
> = {
  'cloud-worktree-disabled':
    "Creating worktrees isn't available for your account yet.",
  'cloud-worktree-request-invalid':
    CLOUD_WORKTREE_REQUEST_REJECTION_COPY['cloud-worktree-request-invalid'],
  'cloud-worktree-branch-invalid':
    CLOUD_WORKTREE_REQUEST_REJECTION_COPY['cloud-worktree-branch-invalid'],
  'cloud-worktree-branch-checked-out':
    'This branch is already checked out in another worktree.',
  'cloud-worktree-branch-moved':
    'The pull request branch moved before setup started. Refresh it, then start again.',
  'cloud-worktree-template-not-ready':
    "This project's setup isn't finished yet. Finish it in project settings, then create a worktree.",
  'cloud-worktree-provisioning-in-progress':
    'This worktree is still being set up. Check again in a moment.',
  'cloud-worktree-provisioning-failed':
    "Couldn't finish setting up this worktree. Try again to continue.",
  'cloud-worktree-idempotency-conflict':
    'This worktree request was already used with different details. Start again to create a new worktree.',
  'cloud-worktree-capacity':
    "You've reached the worktree limit for now. Try again in a few minutes.",
  'cloud-worktree-binding-missing':
    "This chat isn't connected to a worktree. Reload the page, then choose a worktree and try again.",
  'cloud-worktree-binding-invalid':
    "This chat doesn't belong to that worktree. Reload the page and try again.",
  'cloud-worktree-task-exists':
    'This worktree already has a task. Open a new tab in it, or create another worktree.',
  'cloud-worktree-archiving':
    'This worktree is being archived. Wait for the archive to finish, then try again.',
  'cloud-worktree-archived':
    'This worktree is archived. Restore it to keep working.',
  'cloud-worktree-archive-pending':
    'Archive the worktrees in this project first, then try again.',
  'cloud-worktree-archive-first': 'Archive this worktree before deleting it.',
  'cloud-worktree-recovery-needed':
    "This worktree's environment is no longer running. Rebuild it to keep working.",
  'cloud-worktree-recovery-in-progress':
    'This worktree is being rebuilt. Check again in a moment.',
  'cloud-worktree-recovery-sends-in-flight':
    'Something is still running in this worktree. Try Rebuild again in a moment.',
  'cloud-worktree-recovery-failed':
    "Couldn't finish rebuilding this worktree. Choose how to continue.",
  'cloud-worktree-checkpoint-blocked':
    "Archiving is paused because this worktree's changes couldn't be saved. Choose how to continue.",
  'cloud-worktree-checkpoint-disabled':
    "Saving worktree changes isn't available right now. Try again later.",
  'cloud-worktree-checkpoint-missing':
    'No saved changes were found for this worktree. Choose another way to recover it.',
  // Not transient: the archive block offers the choices (discard or cancel).
  'cloud-worktree-archive-isolation-unavailable':
    "Couldn't safely pause this worktree to save its changes. Choose how to continue.",
  'cloud-worktree-checkpoint-lfs-unsupported':
    "This worktree has Git LFS files that can't be saved yet. Push them first, then try again.",
  'cloud-worktree-wake-required':
    'This worktree is asleep. Wake it to save its changes before archiving.',
  'cloud-worktree-checkout-unsupported':
    CLOUD_WORKTREE_REQUEST_REJECTION_COPY[
      'cloud-worktree-checkout-unsupported'
    ],
  'cloud-worktree-changed':
    'This worktree changed. Reload the page and try again.',
  'cloud-worktree-combining':
    'Repositories are being added to this worktree. Try again in a moment.',
  'cloud-worktree-combine-disabled':
    "Adding repositories to a worktree isn't available yet.",
  'cloud-worktree-combine-busy':
    'This worktree is busy with another change. Wait for it to finish, then try again.',
  'cloud-worktree-parent-moved':
    'This worktree just moved to another project. Try again.',
  'cloud-worktree-moved':
    'This worktree moved to another project when repositories were added. Open it there.',
};

export const CLOUD_WORKTREE_ERROR_RETRYABLE: Readonly<
  Record<CloudWorktreeErrorCode, boolean>
> = {
  'cloud-worktree-disabled': false,
  'cloud-worktree-request-invalid': false,
  'cloud-worktree-branch-invalid': false,
  'cloud-worktree-branch-checked-out': false,
  'cloud-worktree-branch-moved': false,
  'cloud-worktree-template-not-ready': false,
  'cloud-worktree-provisioning-in-progress': true,
  'cloud-worktree-provisioning-failed': true,
  'cloud-worktree-idempotency-conflict': false,
  'cloud-worktree-capacity': false,
  'cloud-worktree-binding-missing': false,
  'cloud-worktree-binding-invalid': false,
  'cloud-worktree-task-exists': false,
  'cloud-worktree-archiving': false,
  'cloud-worktree-archived': false,
  'cloud-worktree-archive-pending': false,
  'cloud-worktree-archive-first': false,
  'cloud-worktree-recovery-needed': false,
  'cloud-worktree-recovery-in-progress': true,
  'cloud-worktree-recovery-sends-in-flight': true,
  'cloud-worktree-recovery-failed': true,
  'cloud-worktree-checkpoint-blocked': false,
  'cloud-worktree-checkpoint-disabled': false,
  'cloud-worktree-checkpoint-missing': false,
  'cloud-worktree-archive-isolation-unavailable': false,
  'cloud-worktree-checkpoint-lfs-unsupported': false,
  'cloud-worktree-wake-required': false,
  'cloud-worktree-checkout-unsupported': false,
  'cloud-worktree-changed': false,
  'cloud-worktree-combining': true,
  'cloud-worktree-combine-disabled': false,
  'cloud-worktree-combine-busy': false,
  'cloud-worktree-parent-moved': true,
  'cloud-worktree-moved': false,
};

/** `Retry-After` for work that is still running, matching the 202 polling cadence. */
export const CLOUD_WORKTREE_PENDING_RETRY_AFTER_SECONDS = 2;

const DEFAULT_RETRY_AFTER_SECONDS: Readonly<
  Partial<Record<CloudWorktreeErrorCode, number>>
> = {
  'cloud-worktree-provisioning-in-progress':
    CLOUD_WORKTREE_PENDING_RETRY_AFTER_SECONDS,
  'cloud-worktree-recovery-in-progress':
    CLOUD_WORKTREE_PENDING_RETRY_AFTER_SECONDS,
  'cloud-worktree-recovery-sends-in-flight':
    CLOUD_WORKTREE_PENDING_RETRY_AFTER_SECONDS,
  'cloud-worktree-combining': CLOUD_WORKTREE_PENDING_RETRY_AFTER_SECONDS,
};

export interface CloudWorktreeErrorOptions {
  /** Sanitized through the allowlist; anything else is dropped. */
  readonly details?: CloudWorktreeErrorDetails;
  /**
   * Seconds for a `Retry-After` header; kept only as a positive integer. The
   * in-progress codes default to two seconds, a capacity refusal has no
   * default and takes the admission window's value.
   */
  readonly retryAfterSeconds?: number;
}

/** An expected, typed outcome of a worktree operation. */
export class CloudWorktreeError extends Error {
  readonly code: CloudWorktreeErrorCode;
  readonly status: CloudWorktreeErrorStatus;
  readonly retryable: boolean;
  readonly details: CloudWorktreeErrorDetails | null;
  readonly retryAfterSeconds: number | null;

  constructor(
    code: CloudWorktreeErrorCode,
    options: CloudWorktreeErrorOptions = {},
  ) {
    super(CLOUD_WORKTREE_ERROR_COPY[code]);
    this.name = 'CloudWorktreeError';
    this.code = code;
    this.status = CLOUD_WORKTREE_ERROR_STATUS[code];
    this.retryable = CLOUD_WORKTREE_ERROR_RETRYABLE[code];
    this.details = readCloudWorktreeErrorDetails(options.details);
    const { retryAfterSeconds } = options;
    this.retryAfterSeconds =
      retryAfterSeconds !== undefined &&
      Number.isSafeInteger(retryAfterSeconds) &&
      retryAfterSeconds > 0
        ? retryAfterSeconds
        : (DEFAULT_RETRY_AFTER_SECONDS[code] ?? null);
  }
}

/**
 * The one refusal of a worktree request that no longer fits the worktree: a
 * stale `lifecycleRevision` or archive attempt, a choice its block no longer
 * offers, or a job another actor cancelled or finished meanwhile. The client
 * reloads the worktree and asks again.
 */
export function cloudWorktreeChanged(): CloudWorktreeError {
  return new CloudWorktreeError('cloud-worktree-changed');
}

/**
 * The Add repository barrier: an unfinished combine owns the worktree (or
 * names the project as its source or destination) until Core acknowledged
 * its finalize or confirmed its cancel. Retryable; names the combine so the
 * client can poll or cancel it.
 */
export function cloudWorktreeCombining(
  operationId?: string | null,
): CloudWorktreeError {
  return new CloudWorktreeError(
    'cloud-worktree-combining',
    operationId == null ? {} : { details: { operationId } },
  );
}

/**
 * The worktree moved to another project between the unlocked read that
 * picked a caller's project lock and the worktree's row lock
 * (`lockCloudWorktree`). Retryable from a fresh read: its own retryable
 * `cloud-worktree-parent-moved` code.
 */
export class CloudWorktreeParentMovedError extends CloudWorktreeError {
  constructor() {
    super('cloud-worktree-parent-moved');
    this.name = 'CloudWorktreeParentMovedError';
  }
}

export function isCloudWorktreeError(
  error: unknown,
): error is CloudWorktreeError {
  return error instanceof CloudWorktreeError;
}

export interface CloudWorktreeErrorBody {
  readonly error: {
    readonly code: CloudWorktreeErrorCode;
    readonly message: string;
    readonly details?: CloudWorktreeErrorDetails;
    readonly retryable?: true;
  };
}

/**
 * The route response body for a worktree error. Route `details` are merged
 * over the error's own; the result is re-allowlisted.
 */
export function toCloudWorktreeErrorBody(
  error: CloudWorktreeError,
  details?: CloudWorktreeErrorDetails,
): CloudWorktreeErrorBody {
  const merged = readCloudWorktreeErrorDetails({
    ...error.details,
    ...details,
  });
  return {
    error: {
      code: error.code,
      message: CLOUD_WORKTREE_ERROR_COPY[error.code],
      ...(merged === null ? {} : { details: merged }),
      ...(CLOUD_WORKTREE_ERROR_RETRYABLE[error.code]
        ? { retryable: true }
        : {}),
    },
  };
}

export interface CloudWorktreeErrorReading {
  readonly code: CloudWorktreeErrorCode;
  readonly details: CloudWorktreeErrorDetails | null;
  /** From the fixed table, not from the body. */
  readonly retryable: boolean;
}

/**
 * The allowlisted code and details of an untrusted error body, or null. With
 * `status`, the code must also carry its contract status. Display the local
 * copy for the code (`CLOUD_WORKTREE_ERROR_COPY`), never the body's message.
 */
export function readCloudWorktreeErrorBody(
  body: unknown,
  status?: number,
): CloudWorktreeErrorReading | null {
  if (typeof body !== 'object' || body === null || Array.isArray(body)) {
    return null;
  }
  const envelope: unknown = Reflect.get(body, 'error');
  if (
    typeof envelope !== 'object' ||
    envelope === null ||
    Array.isArray(envelope)
  ) {
    return null;
  }
  const code: unknown = Reflect.get(envelope, 'code');
  if (!isCloudWorktreeErrorCode(code)) return null;
  if (status !== undefined && CLOUD_WORKTREE_ERROR_STATUS[code] !== status) {
    return null;
  }
  return {
    code,
    details: readCloudWorktreeErrorDetails(Reflect.get(envelope, 'details')),
    retryable: CLOUD_WORKTREE_ERROR_RETRYABLE[code],
  };
}
