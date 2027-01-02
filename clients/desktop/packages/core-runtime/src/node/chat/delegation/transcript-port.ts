import type { DelegationChildRow } from '@canopy/agent-transcript';
import type {
  CardState,
  CardStateDraft,
  PersistedToolOutputReference,
  TranscriptContentField,
  TranscriptTarget,
} from '@canopy/protocol/canopy-core';

import type { DelegationReceiptReplyV1 } from './receipt-reply';
import type {
  AgentDelegationErrorCode,
  AgentDelegationUsage,
  AgentDelegationSpawnRequest,
  DelegateSettledStatus,
  DelegationStopReason,
} from '@canopy/protocol/delegation';

export const DELEGATION_REGISTRY_MAX_ID_LENGTH = 256;
export const DELEGATION_REGISTRY_MAX_ERROR_LENGTH = 4096;
export const DELEGATION_REGISTRY_MAX_ENTRY_BYTES = 16 * 1024;
export const DELEGATION_REGISTRY_MAX_CACHED_DELEGATIONS = 64;
export const DELEGATION_REGISTRY_MAX_CURSOR_LENGTH = 2048;
export const DELEGATION_REGISTRY_DEFAULT_PAGE_LIMIT = 100;
export const DELEGATION_REGISTRY_MAX_PAGE_LIMIT = 100;

export type DelegationTranscriptTarget = Extract<
  TranscriptTarget,
  { kind: 'delegation' }
>;

export type DelegationTranscriptPortErrorCode =
  | 'invalid_request'
  | 'not_found'
  | 'unauthorized'
  | 'stale_identity'
  | 'conflict'
  | 'unsupported_format'
  | 'storage_failure'
  | 'corruption'
  | 'answer_unavailable';

export interface DelegationTranscriptPortError {
  readonly code: DelegationTranscriptPortErrorCode;
  readonly message: string;
  readonly retryable: boolean;
  readonly storedItemRevision?: number;
  readonly storedLastResultIndex?: number;
}

export type DelegationTranscriptPortResult<T> =
  | { readonly ok: true; readonly value: T }
  | { readonly ok: false; readonly error: DelegationTranscriptPortError };

export interface DelegationTranscriptStreamState {
  readonly target: DelegationTranscriptTarget;
  readonly status: 'open' | 'settled';
  readonly streamRevision: number;
  readonly openedAt: number | null;
  readonly latestRowTimestamp: number | null;
  readonly cardState?: CardState | null;
}

export interface DelegationTranscriptCardStateRequest {
  readonly target: DelegationTranscriptTarget;
  readonly cardRevision: number;
  readonly cardDraft: CardStateDraft;
}

export interface DelegationTranscriptChange {
  readonly row: DelegationChildRow;
}

export interface DelegationTranscriptItemVersion {
  readonly id: string;
  readonly itemRevision: number;
  readonly final: boolean;
}

export interface DelegationTranscriptReceipt {
  readonly target: DelegationTranscriptTarget;
  readonly mutationKey: string;
  readonly streamRevision: number;
  readonly items: readonly DelegationTranscriptItemVersion[];
  readonly replayed: boolean;
}

export interface DelegationTranscriptPinnedRead {
  readonly target: DelegationTranscriptTarget;
  readonly streamRevision: number;
}

export interface DelegationTranscriptRowsPage {
  readonly rows: readonly DelegationChildRow[];
  readonly streamRevision: number;
  readonly cursor?: string;
}

export interface DelegationTranscriptContentRange {
  readonly text: string;
  readonly nextOffset?: number;
  readonly byteLength: number;
  readonly encoding: 'utf8' | 'utf16le';
}

export interface DelegationTranscriptRegistryIdentity {
  readonly chatId: string;
  readonly delegationId: string;
}

export interface DelegationTranscriptGenerationRegistration extends DelegationTranscriptRegistryIdentity {
  readonly runGeneration: number;
  readonly createdAt: number;
  readonly store: 'stream' | 'legacy';
  readonly origin: {
    readonly kind: 'launch' | 'follow_up' | 'resume' | 'continuation';
    readonly anchorMessageId?: string;
    readonly authoredItemId?: string;
  };
  readonly executionMode: AgentDelegationSpawnRequest['executionMode'];
}

export interface DelegationTranscriptGenerationEntry extends DelegationTranscriptGenerationRegistration {
  readonly version: 1;
  readonly kind: 'generation';
}

export type SettledDelegationErrorCode = Exclude<
  AgentDelegationErrorCode,
  'lifetime_limit_reached'
>;

export interface DelegationTranscriptSettlementOutcome {
  readonly status: DelegateSettledStatus;
  readonly error?: {
    readonly code: SettledDelegationErrorCode;
    readonly message: string;
    readonly retryable: boolean;
  };
  readonly usage?: AgentDelegationUsage;
  readonly stopReason?: DelegationStopReason;
  readonly startedAt?: number;
  readonly finishedAt: number;
}

export type DelegationTranscriptAnswer =
  | { readonly kind: 'none' }
  | { readonly kind: 'empty'; readonly role: 'final' | 'partial' }
  | {
      readonly kind: 'body';
      readonly role: 'final' | 'partial';
      readonly byteLength: number;
      readonly encoding: 'utf8' | 'utf16le';
      readonly sha256: string;
      readonly ref: PersistedToolOutputReference;
    }
  | {
      readonly kind: 'lost';
      readonly role: 'final' | 'partial';
      readonly sha256: string;
      readonly length: number;
    };

export interface DelegationTranscriptSettlement {
  readonly streamRevision: number;
  readonly contentRevision: number;
  readonly finalItemCount: number;
  readonly finalItemsDigest: string;
}

export interface DelegationTranscriptResultEntry {
  readonly version: 1;
  readonly kind: 'result';
  readonly resultIndex: number;
  readonly runGeneration: number;
  readonly settlementKey: string;
  readonly settlementDigest: string;
  readonly outcome: DelegationTranscriptSettlementOutcome;
  readonly answer: DelegationTranscriptAnswer;
  readonly settlement: DelegationTranscriptSettlement;
}

export interface DelegationTranscriptSettleRequest {
  readonly cardDraft?: CardStateDraft;
  readonly cardRevision?: number;
  readonly target: DelegationTranscriptTarget;
  readonly settlementKey: string;
  readonly resultIndex: number;
  readonly outcome: DelegationTranscriptSettlementOutcome;
  readonly finalChanges: readonly DelegationTranscriptChange[];
  readonly answer: DelegationTranscriptSettleAnswer;
  readonly openRows?: 'reject' | 'finalize';
}

export type DelegationTranscriptSettleAnswer =
  | {
      readonly role: 'final' | 'partial';
      readonly text: string;
    }
  | {
      readonly role: 'final' | 'partial';
      readonly lost: {
        readonly sha256: string;
        readonly length: number;
      };
    }
  | null;

export interface DelegationTranscriptSettleResult {
  readonly settlement: {
    readonly target: DelegationTranscriptTarget;
    readonly settlementKey: string;
    readonly streamRevision: number;
    readonly contentRevision: number;
    readonly finalItemCount: number;
    readonly replayed: boolean;
  };
  readonly result: DelegationTranscriptResultEntry;
}

export interface DelegationTranscriptGeneration {
  readonly entry: DelegationTranscriptGenerationEntry;
  readonly stream:
    | (DelegationTranscriptStreamState & {
        readonly contentRevision: number | null;
      })
    | null;
  readonly result: DelegationTranscriptResultEntry | null;
}

export interface DelegationTranscriptRegistryPageRequest extends DelegationTranscriptRegistryIdentity {
  readonly cursor?: string;
  readonly limit: number;
}
export interface DelegationTranscriptResultsPage {
  readonly results: readonly DelegationTranscriptResultEntry[];
  readonly cursor?: string;
}
export interface DelegationTranscriptGenerationsPage {
  readonly generations: readonly DelegationTranscriptGeneration[];
  readonly cursor?: string;
}
export type DelegationTranscriptResultRequest =
  DelegationTranscriptRegistryIdentity & {
    readonly resultIndex: number;
  };
export type DelegationTranscriptGenerationRequest =
  DelegationTranscriptRegistryIdentity & {
    readonly runGeneration: number;
  };
export type DelegationTranscriptReceiptKind =
  | 'command'
  | 'stop'
  | 'stop_outcome';

export type DelegationTranscriptReceiptOperation =
  | 'follow_up'
  | 'resume'
  | 'steer'
  | 'interrupt'
  | 'apply'
  | 'discard'
  | 'stop';

export interface DelegationTranscriptReceiptIdentity {
  readonly chatId: string;
  readonly receiptKind: DelegationTranscriptReceiptKind;
  readonly key: string;
}

export interface DelegationTranscriptReceiptEntry extends DelegationTranscriptReceiptIdentity {
  readonly version: 1;
  readonly kind: 'receipt';
  readonly delegationId: string;
  readonly runGeneration: number | null;
  readonly operationId: string;
  readonly requestHash: string | null;
  readonly operation: DelegationTranscriptReceiptOperation;
  readonly admittedAt: number;
  readonly reply: DelegationReceiptReplyV1;
}

export interface DelegationTranscriptReceiptAppendResult {
  readonly entry: DelegationTranscriptReceiptEntry;
  readonly replayed: boolean;
}

export type DelegationTranscriptSettlementKeyRequest =
  DelegationTranscriptRegistryIdentity & {
    readonly settlementKey: string;
  };
export type DelegationTranscriptResultAnswerRequest =
  DelegationTranscriptResultRequest & {
    readonly offset: number;
    readonly limit: number;
  };

export interface DelegationTranscriptPort {
  appendReceipt(
    input: DelegationTranscriptReceiptEntry,
    signal?: AbortSignal,
  ): Promise<
    DelegationTranscriptPortResult<DelegationTranscriptReceiptAppendResult>
  >;
  receipt(
    input: DelegationTranscriptReceiptIdentity,
    signal?: AbortSignal,
  ): Promise<DelegationTranscriptPortResult<DelegationTranscriptReceiptEntry>>;
  open(
    input: { readonly target: DelegationTranscriptTarget },
    signal?: AbortSignal,
  ): Promise<DelegationTranscriptPortResult<DelegationTranscriptStreamState>>;
  appendChanges(
    input: {
      readonly target: DelegationTranscriptTarget;
      readonly mutationKey: string;
      readonly changes: readonly DelegationTranscriptChange[];
    },
    signal?: AbortSignal,
  ): Promise<DelegationTranscriptPortResult<DelegationTranscriptReceipt>>;
  flush(
    input: {
      readonly target: DelegationTranscriptTarget;
      readonly streamRevision: number;
    },
    signal?: AbortSignal,
  ): Promise<DelegationTranscriptPortResult<DelegationTranscriptStreamState>>;
  settle(
    input: DelegationTranscriptSettleRequest,
    signal?: AbortSignal,
  ): Promise<DelegationTranscriptPortResult<DelegationTranscriptSettleResult>>;
  updateCardState(
    input: DelegationTranscriptCardStateRequest,
    signal?: AbortSignal,
  ): Promise<DelegationTranscriptPortResult<DelegationTranscriptStreamState>>;
  registerGeneration(
    input: DelegationTranscriptGenerationRegistration,
    signal?: AbortSignal,
  ): Promise<
    DelegationTranscriptPortResult<DelegationTranscriptGenerationEntry>
  >;
  result(
    input: DelegationTranscriptResultRequest,
    signal?: AbortSignal,
  ): Promise<DelegationTranscriptPortResult<DelegationTranscriptResultEntry>>;
  resultBySettlementKey(
    input: DelegationTranscriptSettlementKeyRequest,
    signal?: AbortSignal,
  ): Promise<DelegationTranscriptPortResult<DelegationTranscriptResultEntry>>;
  resultByGeneration(
    input: DelegationTranscriptGenerationRequest,
    signal?: AbortSignal,
  ): Promise<DelegationTranscriptPortResult<DelegationTranscriptResultEntry>>;
  generation(
    input: DelegationTranscriptGenerationRequest,
    signal?: AbortSignal,
  ): Promise<DelegationTranscriptPortResult<DelegationTranscriptGeneration>>;
  generationsPage(
    input: DelegationTranscriptRegistryPageRequest,
    signal?: AbortSignal,
  ): Promise<
    DelegationTranscriptPortResult<DelegationTranscriptGenerationsPage>
  >;
  resultAnswerRange(
    input: DelegationTranscriptResultAnswerRequest,
    signal?: AbortSignal,
  ): Promise<DelegationTranscriptPortResult<DelegationTranscriptContentRange>>;
  page(
    input: DelegationTranscriptPinnedRead & {
      readonly cursor?: string;
      readonly limit?: number;
    },
    signal?: AbortSignal,
  ): Promise<DelegationTranscriptPortResult<DelegationTranscriptRowsPage>>;
  message(
    input: DelegationTranscriptPinnedRead & { readonly messageId: string },
    signal?: AbortSignal,
  ): Promise<DelegationTranscriptPortResult<DelegationChildRow>>;
  contentRange(
    input: DelegationTranscriptPinnedRead & {
      readonly messageId: string;
      readonly blockOrdinal: number;
      readonly field: TranscriptContentField;
      readonly offset: number;
      readonly limit: number;
    },
    signal?: AbortSignal,
  ): Promise<DelegationTranscriptPortResult<DelegationTranscriptContentRange>>;
  resultsPage(
    input: DelegationTranscriptRegistryPageRequest,
    signal?: AbortSignal,
  ): Promise<DelegationTranscriptPortResult<DelegationTranscriptResultsPage>>;
}

export function delegationTranscriptRegistryUnsupported(): {
  readonly ok: false;
  readonly error: DelegationTranscriptPortError;
} {
  return {
    ok: false,
    error: {
      code: 'unsupported_format',
      message:
        'Delegation results need the result registry, which this storage version does not have.',
      retryable: false,
    },
  };
}
