import { randomUUID } from 'node:crypto';
import { LedgerUuidSchema } from '@canopy/protocol/canopy-core';
import {
  LEDGER_MIRROR_CAPABILITIES_HEADER,
  LEDGER_MIRROR_GLOBAL_READ_VERSION,
  LEDGER_MIRROR_OPERATIONS_CAPABILITY,
  LEDGER_MIRROR_VERSION_HEADER,
  LedgerMirrorEntryResponseV2Schema,
  LedgerMirrorSearchRequestV2Schema,
  LedgerMirrorSearchResponseV2Schema,
} from '@canopy/protocol/ledger-sync';
import type {
  CloudAccountRequest,
  CloudAccountRequestPort,
} from '../cloud-account/request-port';
import type {
  LedgerMirrorReader,
  LedgerMirrorReadFailure,
  LedgerMirrorReadResult,
} from './mirror-contracts';

/*
 * The mirror's read API as the Feed calls it on core-daemon (phase 14, LD03;
 * CAN-9905 LG-4), through the daemon's own cloud-account custody (Ruling
 * 12:00 R4): searches of the account's own scopes on every device and of its
 * teammates', and one entry with its history. Every outcome is a value;
 * nothing an entry says reaches a failure.
 *
 * Each read is for one account and is refused unless custody holds exactly
 * that account: an answer is always the account's own, whatever signs in
 * while it is on its way (LD02).
 */

/**
 * Every read negotiates version 2, so rows of global (workflow) scopes come
 * back with their owner, and asks for operations and parents. A mirror
 * without them ignores the headers and answers version 1, which is accepted.
 */
const HEADERS: Readonly<Record<string, string>> = {
  [LEDGER_MIRROR_VERSION_HEADER]: String(LEDGER_MIRROR_GLOBAL_READ_VERSION),
  [LEDGER_MIRROR_CAPABILITIES_HEADER]: LEDGER_MIRROR_OPERATIONS_CAPABILITY,
};

/** A search is a page the person waits for. */
const READ_TIMEOUT_MS = 15_000;

const ACCOUNT_GONE: ReadonlySet<string> = new Set([
  'account_mismatch',
  'inactive',
  'signed_out',
  'session_expired',
  'rejected',
  'stale',
]);

/** The server's machine-readable code: `error.code`, else `code`. */
function serverCode(body: unknown): unknown {
  if (typeof body !== 'object' || body === null) return undefined;
  const error: unknown = Reflect.get(body, 'error');
  const nested: unknown =
    typeof error === 'object' && error !== null
      ? Reflect.get(error, 'code')
      : undefined;
  return nested ?? (Reflect.get(body, 'code') as unknown);
}

async function read<Value>(
  requests: CloudAccountRequestPort,
  input: Pick<CloudAccountRequest, 'method' | 'path' | 'body' | 'signal'>,
  accountId: string,
  parse: (answer: unknown) => Value | null,
): Promise<LedgerMirrorReadResult<Value>> {
  const fail = (failure: LedgerMirrorReadFailure) =>
    ({ ok: false, failure }) as const;
  let result;
  try {
    result = await requests.request({
      ...input,
      audience: { operation: 'core.ledger.feed.search', key: randomUUID() },
      headers: HEADERS,
      expectedAccountId: accountId,
      timeoutMs: READ_TIMEOUT_MS,
    });
  } catch {
    return fail('unavailable');
  }
  // Custody no longer holds the account's credential: nothing was sent.
  if (result.kind === 'refused')
    return fail(
      ACCOUNT_GONE.has(result.reason) ? 'account_changed' : 'unavailable',
    );
  if (result.status < 200 || result.status > 299) {
    if (serverCode(result.body) === 'ledger_cursor_expired')
      return fail('expired');
    return fail(
      result.status === 403 || result.status === 404
        ? 'not_found'
        : 'unavailable',
    );
  }
  const value = parse(result.body);
  // An answer that is not the contract's says nothing the Feed can show.
  return value === null ? fail('unavailable') : { ok: true, value };
}

/** The Feed's mirror reader over the daemon's cloud-account request port. */
export function createLedgerFeedMirrorReader(
  requests: CloudAccountRequestPort,
): LedgerMirrorReader {
  return {
    search: (body, accountId, signal) => {
      // A search the contract would refuse is never sent.
      const outgoing = LedgerMirrorSearchRequestV2Schema.safeParse(body);
      if (!outgoing.success)
        return Promise.resolve({ ok: false, failure: 'unavailable' });
      return read(
        requests,
        {
          method: 'POST',
          path: '/api/v1/ledger/search',
          body: outgoing.data,
          signal,
        },
        accountId,
        (answer) => {
          const parsed = LedgerMirrorSearchResponseV2Schema.safeParse(answer);
          return parsed.success ? parsed.data : null;
        },
      );
    },
    getEntry: (entryId, options, accountId, signal) => {
      if (!LedgerUuidSchema.safeParse(entryId).success)
        return Promise.resolve({ ok: false, failure: 'not_found' });
      const query =
        options.beforeRevision === undefined
          ? ''
          : `?beforeRevision=${String(options.beforeRevision)}`;
      return read(
        requests,
        {
          method: 'GET',
          path: `/api/v1/ledger/entries/${encodeURIComponent(entryId)}${query}`,
          signal,
        },
        accountId,
        (answer) => {
          const parsed = LedgerMirrorEntryResponseV2Schema.safeParse(answer);
          // An answer about another entry says nothing about this one.
          return parsed.success && parsed.data.entry.entryId === entryId
            ? parsed.data
            : null;
        },
      );
    },
  };
}
