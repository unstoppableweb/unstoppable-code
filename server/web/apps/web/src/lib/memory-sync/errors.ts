import {
  MEMORY_SYNC_ERROR_HTTP_STATUS,
  MEMORY_SYNC_PROTOCOL_VERSION,
  type MemorySyncErrorCode,
  type MemorySyncErrorResponse,
  type MemorySyncRetry,
} from '@canopy/protocol/memory-sync';
import type { MemorySyncFailure } from './results';

/*
 * Memory sync refusals on the wire (CAN-5184, contract section 7.1). Routes
 * throw a MemorySyncHttpError, or map a data-layer MemorySyncFailure to one,
 * and serialize it as a MemorySyncErrorResponse with the code's status and a
 * retry directive. Anything else is rethrown so the platform answers 500.
 * Messages never carry memory content, paths or origin IDs.
 */

/** How long a desktop waits while the content key or a scope is unavailable. */
export const MEMORY_SYNC_UNAVAILABLE_RETRY_AFTER_MS = 5 * 60_000;

export const MEMORY_SYNC_MINIMUM_PROTOCOL_VERSION =
  MEMORY_SYNC_PROTOCOL_VERSION;

interface ErrorDefaults {
  readonly message: string;
  readonly retry: MemorySyncRetry;
}

const DEFAULTS: Readonly<Record<MemorySyncErrorCode, ErrorDefaults>> = {
  memory_invalid_request: {
    message: 'The request does not match the memory sync contract.',
    retry: 'never',
  },
  memory_request_too_large: {
    message: 'The request is too large.',
    retry: 'never',
  },
  memory_unsupported_protocol: {
    message: 'Update the app to keep syncing memory.',
    retry: 'never',
  },
  memory_ingest_disabled: {
    message: 'Memory sync is paused. Keep the outbox and try again later.',
    retry: 'later',
  },
  memory_scope_suspended: {
    message:
      'Syncing this memory is paused. Keep the outbox and try again later.',
    retry: 'later',
  },
  memory_account_ineligible: {
    message: 'This account cannot sync memory.',
    retry: 'never',
  },
  memory_account_mismatch: {
    message: 'This memory belongs to another account.',
    retry: 'never',
  },
  memory_sync_disabled: {
    message: 'Memory sync is off for this account.',
    retry: 'never',
  },
  memory_scope_device_only: {
    message: 'This memory is kept on your devices.',
    retry: 'never',
  },
  memory_device_unregistered: {
    message: 'Register this device before syncing memory.',
    retry: 'after_register',
  },
  memory_stale_session: {
    message: 'A newer session of this device is syncing memory.',
    retry: 'after_register',
  },
  memory_scope_not_found: {
    message: 'Memory scope not found.',
    retry: 'never',
  },
  memory_scope_deleted: {
    message: 'This memory was deleted from the cloud.',
    retry: 'never',
  },
  memory_cursor_expired: {
    message: 'Take a snapshot and continue from it.',
    retry: 'after_snapshot',
  },
  memory_settings_conflict: {
    message: 'Memory sync settings changed. Refetch them and try again.',
    retry: 'after_pull',
  },
  memory_revision_conflict: {
    message: 'Memory changed. Pull the latest revision and try again.',
    retry: 'after_pull',
  },
  memory_notes_changed: {
    message: 'Some notes are no longer pending. Pull and try again.',
    retry: 'after_pull',
  },
  memory_lease_held: {
    message: 'Another holder is consolidating this memory.',
    retry: 'later',
  },
  memory_lease_lost: {
    message: 'The consolidation lease was lost. Drop this run.',
    retry: 'never',
  },
  memory_lease_required: {
    message: 'Acquire the consolidation lease before committing.',
    retry: 'later',
  },
  memory_lease_not_eligible: {
    message: 'This holder may not consolidate this memory now.',
    retry: 'never',
  },
  memory_idempotency_conflict: {
    message: 'The commit ID was already used for other changes.',
    retry: 'never',
  },
  memory_history_unavailable: {
    message: 'That revision is no longer kept.',
    retry: 'never',
  },
  memory_note_divergent: {
    message: 'A note with this ID was stored with other content.',
    retry: 'never',
  },
  memory_origin_blocked: {
    message: 'An organization does not allow this note to sync.',
    retry: 'never',
  },
  memory_secret_detected: {
    message: 'The content looks like it contains a secret.',
    retry: 'never',
  },
  memory_quota_exceeded: {
    message: 'This memory is over its storage limit.',
    retry: 'never',
  },
  memory_rate_limited: {
    message: 'Too many memory sync requests. Try again later.',
    retry: 'later',
  },
};

export interface MemorySyncErrorDetail {
  readonly retryAfterMs?: number;
  readonly headRevision?: number;
  readonly noteIds?: readonly string[];
  readonly leaseHolder?: {
    readonly kind: 'desktop' | 'cloud';
    readonly expiresAt: string;
  };
  readonly minimumProtocolVersion?: number;
  readonly retry?: MemorySyncRetry;
  readonly message?: string;
}

/** A typed memory sync refusal; routes answer it as its wire error body. */
export class MemorySyncHttpError extends Error {
  readonly retry: MemorySyncRetry;

  constructor(
    readonly code: MemorySyncErrorCode,
    readonly detail: MemorySyncErrorDetail = {},
  ) {
    super(detail.message ?? DEFAULTS[code].message);
    this.name = 'MemorySyncHttpError';
    this.retry = detail.retry ?? DEFAULTS[code].retry;
  }

  get status(): number {
    return MEMORY_SYNC_ERROR_HTTP_STATUS[this.code];
  }
}

export function memorySyncError(
  code: MemorySyncErrorCode,
  detail?: MemorySyncErrorDetail,
): MemorySyncHttpError {
  return new MemorySyncHttpError(code, detail);
}

/** The wire error for a data-layer refusal, with the detail its code needs. */
export function memorySyncFailureError(
  failure: MemorySyncFailure,
  now: Date = new Date(),
): MemorySyncHttpError {
  switch (failure.code) {
    case 'memory_revision_conflict':
      return memorySyncError(failure.code, {
        headRevision: failure.headRevision,
      });
    case 'memory_notes_changed':
      return memorySyncError(failure.code, { noteIds: failure.noteIds });
    case 'memory_lease_held':
      return memorySyncError(failure.code, {
        retryAfterMs: Math.max(0, failure.expiresAt.getTime() - now.getTime()),
        leaseHolder: {
          kind: failure.holderKind,
          expiresAt: failure.expiresAt.toISOString(),
        },
      });
    case 'memory_scope_suspended':
    case 'memory_ingest_disabled':
      return memorySyncError(failure.code, {
        retryAfterMs: MEMORY_SYNC_UNAVAILABLE_RETRY_AFTER_MS,
      });
    default:
      return memorySyncError(failure.code);
  }
}

export function memorySyncErrorBody(
  error: MemorySyncHttpError,
): MemorySyncErrorResponse {
  const { detail } = error;
  return {
    error: {
      code: error.code,
      message: error.message,
      retry: error.retry,
      ...(detail.retryAfterMs === undefined
        ? {}
        : { retryAfterMs: Math.round(detail.retryAfterMs) }),
      ...(detail.headRevision === undefined
        ? {}
        : { headRevision: detail.headRevision }),
      ...(detail.noteIds === undefined ? {} : { noteIds: [...detail.noteIds] }),
      ...(detail.leaseHolder === undefined
        ? {}
        : { leaseHolder: { ...detail.leaseHolder } }),
      ...(detail.minimumProtocolVersion === undefined
        ? {}
        : { minimumProtocolVersion: detail.minimumProtocolVersion }),
    },
  };
}

/** Serializes a memory sync refusal, or rethrows anything else. */
export function memorySyncErrorResponse(error: unknown): Response {
  if (!(error instanceof MemorySyncHttpError)) throw error;
  const retryAfterMs = error.detail.retryAfterMs;
  return Response.json(memorySyncErrorBody(error), {
    status: error.status,
    headers: {
      'Cache-Control': 'private, no-store',
      ...(retryAfterMs === undefined
        ? {}
        : {
            'Retry-After': String(Math.max(1, Math.ceil(retryAfterMs / 1000))),
          }),
    },
  });
}

/** Unwraps a data-layer result or throws its wire error. */
export function memorySyncResult<T extends { readonly ok: true }>(
  result: T | MemorySyncFailure,
  now?: Date,
): T {
  if (result.ok) return result;
  throw memorySyncFailureError(result, now);
}
