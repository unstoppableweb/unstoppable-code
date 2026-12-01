import type {
  LedgerSyncErrorCode,
  LedgerSyncErrorResponse,
  LedgerSyncRetry,
} from '@canopy/protocol/ledger-sync';

/** Seconds a desktop waits before retrying while ingest is switched off. */
export const LEDGER_INGEST_RETRY_AFTER_SECONDS = 300;

/**
 * A typed mirror refusal. Routes serialize it as a `LedgerSyncErrorResponse`
 * with its status; anything else is rethrown so Next answers 500 instead of a
 * misleading client error. Messages never carry entry content.
 */
export class LedgerSyncError extends Error {
  constructor(
    public readonly status: number,
    public readonly code: LedgerSyncErrorCode,
    message: string,
    public readonly retry: LedgerSyncRetry,
    public readonly expectedSequence?: bigint,
  ) {
    super(message);
    this.name = 'LedgerSyncError';
  }
}

export function invalidLedgerRequest(message: string): LedgerSyncError {
  return new LedgerSyncError(400, 'ledger_invalid_request', message, 'never');
}

export function ledgerIngestDisabled(): LedgerSyncError {
  return new LedgerSyncError(
    503,
    'ledger_ingest_disabled',
    'Ledger sync is paused. Keep the outbox and try again later.',
    'later',
  );
}

export function ledgerScopeProhibited(): LedgerSyncError {
  return new LedgerSyncError(
    403,
    'ledger_scope_prohibited',
    'An organization you belong to does not allow summaries to be shared.',
    'never',
  );
}

export function ledgerAudienceForbidden(): LedgerSyncError {
  return new LedgerSyncError(
    403,
    'ledger_audience_forbidden',
    'That project cannot share this scope with an organization.',
    'never',
  );
}

export function ledgerStaleBinding(): LedgerSyncError {
  return new LedgerSyncError(
    409,
    'ledger_stale_binding',
    'The scope is bound to another account.',
    'after_register',
  );
}

export function ledgerStaleWriter(): LedgerSyncError {
  return new LedgerSyncError(
    409,
    'ledger_stale_writer',
    'Another writer registered this scope.',
    'never',
  );
}

export function ledgerScopeNotRegistered(): LedgerSyncError {
  return new LedgerSyncError(
    404,
    'ledger_scope_not_registered',
    'Register the scope before pushing to it.',
    'after_register',
  );
}

export function ledgerSequenceGap(expected: bigint): LedgerSyncError {
  return new LedgerSyncError(
    409,
    'ledger_sequence_gap',
    'The batch does not continue from the acknowledged sequence.',
    'never',
    expected,
  );
}

export function ledgerDivergentEvent(message: string): LedgerSyncError {
  return new LedgerSyncError(409, 'ledger_divergent_event', message, 'never');
}

export function ledgerIllegalEvent(message: string): LedgerSyncError {
  return new LedgerSyncError(422, 'ledger_illegal_event', message, 'never');
}

export function ledgerCursorExpired(): LedgerSyncError {
  return new LedgerSyncError(
    400,
    'ledger_cursor_expired',
    'The search changed or expired. Search again.',
    'never',
  );
}

export function ledgerEntryNotFound(): LedgerSyncError {
  return new LedgerSyncError(
    404,
    'ledger_not_found',
    'Entry not found.',
    'never',
  );
}

export function ledgerErrorBody(
  error: LedgerSyncError,
): LedgerSyncErrorResponse {
  return {
    error: {
      code: error.code,
      message: error.message,
      retry: error.retry,
      ...(error.expectedSequence === undefined
        ? {}
        : { expectedSequence: error.expectedSequence.toString() }),
    },
  };
}

/** Serializes a mirror refusal, or rethrows anything else. */
export function ledgerErrorResponse(error: unknown): Response {
  if (!(error instanceof LedgerSyncError)) throw error;
  return Response.json(ledgerErrorBody(error), {
    status: error.status,
    ...(error.code === 'ledger_ingest_disabled'
      ? {
          headers: {
            'Retry-After': String(LEDGER_INGEST_RETRY_AFTER_SECONDS),
          },
        }
      : {}),
  });
}
