import type {
  LedgerMirrorEntryResponseV2,
  LedgerMirrorSearchRequestV2,
  LedgerMirrorSearchResponseV2,
  LedgerScopeRegisterRequest,
  LedgerScopeRegisterResponse,
  LedgerSyncPushRequest,
  LedgerSyncPushResponse,
} from '@canopy/protocol/ledger-sync';
import type { LedgerSyncRepairReason } from './store';

/*
 * The mirror's read and write APIs as the Feed and Ledger sync call them.
 * The host implements both over its authenticated cloud client.
 */

/** Why a read did not succeed, as what the Feed does about it. */
export type LedgerMirrorReadFailure =
  /** The cloud could not be reached, or failed: show this device's work. */
  | 'unavailable'
  /** The search's cursor expired or its snapshot changed: search again. */
  | 'expired'
  /** The entry is not in the mirror, or the account may not read it. */
  | 'not_found'
  /** The read's account is no longer the one signed in: nothing was sent. */
  | 'account_changed';

export type LedgerMirrorReadResult<Value> =
  | { readonly ok: true; readonly value: Value }
  | { readonly ok: false; readonly failure: LedgerMirrorReadFailure };

/** Each call reads as `accountId`, and can be cancelled with `signal`. */
export interface LedgerMirrorReader {
  search(
    request: LedgerMirrorSearchRequestV2,
    accountId: string,
    signal?: AbortSignal,
  ): Promise<LedgerMirrorReadResult<LedgerMirrorSearchResponseV2>>;
  getEntry(
    entryId: string,
    options: { readonly beforeRevision?: number },
    accountId: string,
    signal?: AbortSignal,
  ): Promise<LedgerMirrorReadResult<LedgerMirrorEntryResponseV2>>;
}

/** Why a call did not succeed, as what to do about it. */
export type LedgerSyncFailure =
  /** Try again later: the network, the server, or ingest switched off. */
  | { readonly kind: 'retry'; readonly retryAfterMs?: number }
  /** Nothing can be sent until the account or its access changes. */
  | { readonly kind: 'paused' }
  /** An organization prohibits sharing summaries. */
  | { readonly kind: 'prohibited' }
  /** The project asked for cannot share this scope with an organization. */
  | { readonly kind: 'audience_forbidden' }
  /** The request named an account other than the one signed in. */
  | { readonly kind: 'stale_binding' }
  /** The mirror does not hold the scope for this account: register first. */
  | { readonly kind: 'not_registered' }
  /** A request rejected by local contract validation was never sent. */
  | { readonly kind: 'local_invalid_request' }
  /** The scope cannot sync until it is repaired. */
  | { readonly kind: 'repair'; readonly reason: LedgerSyncRepairReason };

export type LedgerSyncResult<Value> =
  | { readonly ok: true; readonly value: Value }
  | { readonly ok: false; readonly failure: LedgerSyncFailure };

/** Each call can be cancelled with `signal`; a cancelled call is retried. */
export interface LedgerMirrorClient {
  register(
    request: LedgerScopeRegisterRequest,
    signal?: AbortSignal,
  ): Promise<LedgerSyncResult<LedgerScopeRegisterResponse>>;
  push(
    request: LedgerSyncPushRequest,
    signal?: AbortSignal,
  ): Promise<LedgerSyncResult<LedgerSyncPushResponse>>;
}
