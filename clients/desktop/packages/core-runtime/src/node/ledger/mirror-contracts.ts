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

export type LedgerMirrorReadFailure =
  | 'unavailable'
  | 'expired'
  | 'not_found'
  | 'account_changed';

export type LedgerMirrorReadResult<Value> =
  | { readonly ok: true; readonly value: Value }
  | { readonly ok: false; readonly failure: LedgerMirrorReadFailure };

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

export type LedgerSyncFailure =
  | { readonly kind: 'retry'; readonly retryAfterMs?: number }
  | { readonly kind: 'paused' }
  | { readonly kind: 'prohibited' }
  | { readonly kind: 'audience_forbidden' }
  | { readonly kind: 'stale_binding' }
  | { readonly kind: 'not_registered' }
  | { readonly kind: 'local_invalid_request' }
  | { readonly kind: 'repair'; readonly reason: LedgerSyncRepairReason };

export type LedgerSyncResult<Value> =
  | { readonly ok: true; readonly value: Value }
  | { readonly ok: false; readonly failure: LedgerSyncFailure };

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
