import { randomUUID } from 'node:crypto';
import {
  LedgerScopeRegisterRequestSchema,
  LedgerScopeRegisterResponseSchema,
  LedgerSyncPushRequestSchema,
  LedgerSyncPushResponseSchema,
  type LedgerScopeRegisterRequest,
  type LedgerScopeRegisterResponse,
  type LedgerSyncPushRequest,
  type LedgerSyncPushResponse,
} from '@canopy/protocol/ledger-sync';
import type { z } from 'zod';
import type {
  CloudAccountRequestPort,
  CloudAccountRequestResult,
} from '../cloud-account/request-port';
import type {
  LedgerMirrorClient,
  LedgerSyncFailure,
  LedgerSyncResult,
} from './mirror-contracts';
import type { LedgerSyncRepairReason } from './store';

/*
 * The mirror's write API as Ledger sync calls it on core-daemon (CAN-9905
 * LG-3b), through the daemon's own cloud-account custody (Ruling 12:00 R4):
 * the port presents the account's credential, never this module. Every
 * outcome is a value: a failure says what sync should do next, never what
 * an entry said.
 */

const RETRY: LedgerSyncFailure = { kind: 'retry' };
const PAUSED: LedgerSyncFailure = { kind: 'paused' };

function repair(reason: LedgerSyncRepairReason): LedgerSyncFailure {
  return { kind: 'repair', reason };
}

/** What each of the mirror's refusals asks of sync. */
const FAILURE_BY_SERVER_CODE: {
  readonly [code: string]: LedgerSyncFailure | undefined;
} = {
  ledger_scope_prohibited: { kind: 'prohibited' },
  ledger_audience_forbidden: { kind: 'audience_forbidden' },
  ledger_stale_binding: { kind: 'stale_binding' },
  ledger_scope_not_registered: { kind: 'not_registered' },
  ledger_stale_writer: repair('stale_writer'),
  ledger_sequence_gap: repair('sequence_gap'),
  ledger_divergent_event: repair('divergent_event'),
  ledger_illegal_event: repair('illegal_event'),
  ledger_invalid_request: repair('invalid_request'),
};

/** The server's machine-readable code: `error.code`, else `code`. */
function serverCodeOf(body: unknown): string | undefined {
  if (typeof body !== 'object' || body === null) return undefined;
  const error: unknown = Reflect.get(body, 'error');
  const nested: unknown =
    typeof error === 'object' && error !== null
      ? Reflect.get(error, 'code')
      : undefined;
  const root: unknown = Reflect.get(body, 'code');
  if (typeof nested === 'string') return nested;
  return typeof root === 'string' ? root : undefined;
}

function retryAfter(retryAfterMs: number | undefined): LedgerSyncFailure {
  return retryAfterMs === undefined ? RETRY : { kind: 'retry', retryAfterMs };
}

function httpFailure(
  status: number,
  serverCode: string | undefined,
  retryAfterMs: number | undefined,
): LedgerSyncFailure {
  if (serverCode === 'ledger_ingest_disabled') return retryAfter(retryAfterMs);
  const known =
    serverCode === undefined ? undefined : FAILURE_BY_SERVER_CODE[serverCode];
  if (known !== undefined) return known;
  if (status === 401 || status === 403) return PAUSED;
  // A server that predates the mirror answers 404: the outbox waits for it.
  if (status === 404 || status === 408 || status === 425 || status === 429) {
    return retryAfter(retryAfterMs);
  }
  if (status >= 500) return retryAfter(retryAfterMs);
  // Any other refusal would be refused again: the scope needs repair.
  return repair('invalid_request');
}

/** What a request that got no answer from the mirror asks of sync. */
export function ledgerSyncFailureForResult(
  result: CloudAccountRequestResult,
): LedgerSyncFailure {
  if (result.kind === 'response') {
    return httpFailure(
      result.status,
      serverCodeOf(result.body),
      result.retryAfterMs,
    );
  }
  switch (result.reason) {
    case 'unreachable':
    case 'unavailable':
    case 'stale':
    case 'source_failed':
    case 'invalid_response':
      return retryAfter(result.retryAfterMs);
    default:
      // No account, another account, an expired session or a closed port:
      // nothing was sent, and nothing is until the account changes.
      return PAUSED;
  }
}

/** Every request and answer names the scope it is about. */
interface LedgerScoped {
  readonly ledgerId: string;
}

interface LedgerPost<
  Request extends LedgerScoped,
  Response extends LedgerScoped,
> {
  readonly path: string;
  readonly timeoutMs: number;
  readonly requestSchema: z.ZodType<Request>;
  readonly responseSchema: z.ZodType<Response>;
}

async function post<
  Request extends LedgerScoped,
  Response extends LedgerScoped,
>(
  requests: CloudAccountRequestPort,
  route: LedgerPost<Request, Response>,
  body: Request,
  signal: AbortSignal | undefined,
): Promise<LedgerSyncResult<Response>> {
  const { path, timeoutMs, requestSchema, responseSchema } = route;
  // A request the contract would refuse is never sent, and never retried.
  const outgoing = requestSchema.safeParse(body);
  if (!outgoing.success) {
    return { ok: false, failure: { kind: 'local_invalid_request' } };
  }
  let result: CloudAccountRequestResult;
  try {
    result = await requests.request({
      audience: { operation: 'core.ledger.sync.control', key: randomUUID() },
      method: 'POST',
      path,
      body: outgoing.data,
      timeoutMs,
      ...(signal === undefined ? {} : { signal }),
    });
  } catch {
    return { ok: false, failure: RETRY };
  }
  if (result.kind !== 'response' || result.status < 200 || result.status > 299)
    return { ok: false, failure: ledgerSyncFailureForResult(result) };
  const parsed = responseSchema.safeParse(result.body);
  // An answer that is not the contract's, or is about another scope, says
  // nothing about what was applied to this one.
  return parsed.success && parsed.data.ledgerId === outgoing.data.ledgerId
    ? { ok: true, value: parsed.data }
    : { ok: false, failure: RETRY };
}

const REGISTER_ROUTE: LedgerPost<
  LedgerScopeRegisterRequest,
  LedgerScopeRegisterResponse
> = {
  path: '/api/v1/ledger/scopes/register',
  timeoutMs: 15_000,
  requestSchema: LedgerScopeRegisterRequestSchema,
  responseSchema: LedgerScopeRegisterResponseSchema,
};

const PUSH_ROUTE: LedgerPost<LedgerSyncPushRequest, LedgerSyncPushResponse> = {
  path: '/api/v1/ledger/sync/push',
  // Longer than the mirror's own budget for applying one batch.
  timeoutMs: 30_000,
  requestSchema: LedgerSyncPushRequestSchema,
  responseSchema: LedgerSyncPushResponseSchema,
};

/** The mirror client over the daemon's cloud-account request port. */
export function createLedgerMirrorClient(
  requests: CloudAccountRequestPort,
): LedgerMirrorClient {
  return {
    register: (body, signal) => post(requests, REGISTER_ROUTE, body, signal),
    push: (body, signal) => post(requests, PUSH_ROUTE, body, signal),
  };
}
