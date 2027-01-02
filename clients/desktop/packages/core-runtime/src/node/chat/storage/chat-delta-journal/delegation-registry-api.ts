import type { DelegationChildRow } from '@canopy/agent-transcript';
import type {
  TranscriptStreamDescriptor,
  TranscriptStreamDescriptorUpdate,
  CardStateDraft,
} from '@canopy/protocol/canopy-core';
import type {
  DelegationTranscriptContentRange,
  DelegationTranscriptCardStateRequest,
  DelegationTranscriptStreamState,
  DelegationTranscriptPortError,
  DelegationTranscriptGeneration,
  DelegationTranscriptGenerationEntry,
  DelegationTranscriptGenerationRegistration,
  DelegationTranscriptGenerationRequest,
  DelegationTranscriptGenerationsPage,
  DelegationTranscriptRegistryIdentity,
  DelegationTranscriptRegistryPageRequest,
  DelegationTranscriptResultAnswerRequest,
  DelegationTranscriptResultEntry,
  DelegationTranscriptResultRequest,
  DelegationTranscriptResultsPage,
  DelegationTranscriptReceiptAppendResult,
  DelegationTranscriptReceiptEntry,
  DelegationTranscriptReceiptIdentity,
  DelegationTranscriptSettleRequest,
  DelegationTranscriptSettleResult,
  DelegationTranscriptTarget,
} from '../../delegation/transcript-port';
import { DELEGATION_REGISTRY_MAX_ENTRY_BYTES } from '../../delegation/transcript-port';
import { canonicalDelegationJson } from '../../delegation/settlement-identity';

export function delegationRegistryJsonFits(value: unknown): boolean {
  return (
    Buffer.byteLength(canonicalDelegationJson(value), 'utf8') <=
    DELEGATION_REGISTRY_MAX_ENTRY_BYTES
  );
}

export type DelegationRegistryFailure = DelegationTranscriptPortError;

export interface DelegationRegistryChildWrite {
  readonly target: DelegationTranscriptTarget;
  readonly rows: DelegationChildRow[];
  readonly mutationKey?: string;
  readonly settle?: {
    readonly key: string;
    readonly descriptorUpdate: TranscriptStreamDescriptorUpdate;
  };
}

export interface DelegationItemAdmissionMetadata {
  readonly id: string;
  readonly itemRevision: number;
  readonly admittingStreamRevision: number;
  readonly mutationKey: string;
}

export type DelegationRegistryEntry =
  | DelegationTranscriptGenerationEntry
  | DelegationTranscriptResultEntry
  | DelegationTranscriptReceiptEntry;

export type DelegationRegistryOwner =
  | {
      readonly kind: 'delegation';
      readonly chatId: string;
      readonly delegationId: string;
    }
  | { readonly kind: 'chat_receipts'; readonly chatId: string };

export type DelegationRegistryJournalEffect =
  | {
      readonly kind: 'delegation-generation';
      readonly identity: DelegationTranscriptRegistryIdentity;
      readonly entry: DelegationTranscriptGenerationEntry;
    }
  | {
      readonly kind: 'delegation-result';
      readonly target: DelegationTranscriptTarget;
      readonly entry: DelegationTranscriptResultEntry;
    }
  | {
      readonly kind: 'child-admission';
      readonly target: DelegationTranscriptTarget;
      readonly items: readonly DelegationItemAdmissionMetadata[];
    }
  | {
      readonly kind: 'delegation-receipt';
      readonly owner: Extract<
        DelegationRegistryOwner,
        { kind: 'chat_receipts' }
      >;
      readonly entry: DelegationTranscriptReceiptEntry;
    };

export interface DelegationAdmissionRequest {
  readonly target: DelegationTranscriptTarget;
  readonly messageId: string;
  readonly itemRevision: number;
}
export type DelegationSettlementKeyRequest =
  DelegationTranscriptRegistryIdentity & {
    readonly settlementKey: string;
  };

export interface DelegationRegistrySettleMutation {
  readonly cardDraft?: CardStateDraft;
  readonly cardRevision?: number;
  readonly target: DelegationTranscriptTarget;
  readonly mutationId: string;
  readonly mutationKey: string;
  readonly finalRows: readonly DelegationChildRow[];
  readonly descriptorSettle: {
    readonly expectedStreamRevision: number;
  };
  readonly resultEntry: Omit<
    DelegationTranscriptResultEntry,
    'answer' | 'settlement'
  >;
  readonly answerBody: DelegationTranscriptSettleRequest['answer'];
  readonly openRows: 'reject' | 'finalize';
}

export interface DelegationRegistryReceiptMutation {
  readonly mutationId: string;
  readonly entry: DelegationTranscriptReceiptEntry;
}

export interface DelegationRegistryGenerationMutation {
  readonly mutationId: string;
  readonly registration: DelegationTranscriptGenerationRegistration;
}
export interface DelegationRegistryGenerationResult {
  readonly entry: DelegationTranscriptGenerationEntry;
  readonly replayed: boolean;
}

export interface DelegationRegistryCursorContext {
  readonly projectId: string;
  readonly worktreeId: string;
  readonly archive:
    | { readonly kind: 'live' }
    | { readonly kind: 'container'; readonly id: string }
    | { readonly kind: 'standalone' };
  readonly storageIdentity: string;
}

export interface DelegationRegistryCursor {
  readonly version: 1;
  readonly scopeIdentity: string;
  readonly identity: DelegationTranscriptRegistryIdentity;
  readonly kind: 'results' | 'generations';
  readonly position: number;
  readonly highWater: number;
}

export interface DelegationRegistryReader {
  result(
    input: DelegationTranscriptResultRequest,
  ): Promise<DelegationTranscriptResultEntry | undefined>;
  resultBySettlementKey(
    input: DelegationSettlementKeyRequest,
  ): Promise<DelegationTranscriptResultEntry | undefined>;
  resultByGeneration(
    input: DelegationTranscriptGenerationRequest,
  ): Promise<DelegationTranscriptResultEntry | undefined>;
  generation(
    input: DelegationTranscriptGenerationRequest,
  ): Promise<DelegationTranscriptGeneration | undefined>;
  resultsPage(
    input: DelegationTranscriptRegistryPageRequest,
    context: DelegationRegistryCursorContext,
  ): Promise<DelegationTranscriptResultsPage>;
  generationsPage(
    input: DelegationTranscriptRegistryPageRequest,
    context: DelegationRegistryCursorContext,
  ): Promise<DelegationTranscriptGenerationsPage>;
  resultAnswerRange(
    input: DelegationTranscriptResultAnswerRequest,
    signal?: AbortSignal,
  ): Promise<DelegationTranscriptContentRange>;
  itemAdmission(
    input: DelegationAdmissionRequest,
  ): Promise<DelegationItemAdmissionMetadata | undefined>;
  receipt(
    input: DelegationTranscriptReceiptIdentity,
  ): Promise<DelegationTranscriptReceiptEntry | undefined>;
}

export interface DelegationRegistryWriter extends DelegationRegistryReader {
  registerGeneration(
    input: DelegationRegistryGenerationMutation,
  ): Promise<DelegationRegistryGenerationResult>;
  settleDelegationResult(
    input: DelegationRegistrySettleMutation,
  ): Promise<DelegationTranscriptSettleResult>;
  appendDelegationReceipt(
    input: DelegationRegistryReceiptMutation,
  ): Promise<DelegationTranscriptReceiptAppendResult>;
}

export interface DelegationRegistryOperations extends Omit<
  DelegationRegistryReader,
  'resultsPage' | 'generationsPage'
> {
  updateCardState(
    input: DelegationTranscriptCardStateRequest,
  ): Promise<DelegationTranscriptStreamState>;
  resultsPage(
    input: DelegationTranscriptRegistryPageRequest,
  ): Promise<DelegationTranscriptResultsPage>;
  generationsPage(
    input: DelegationTranscriptRegistryPageRequest,
  ): Promise<DelegationTranscriptGenerationsPage>;
  registerGeneration(
    input: DelegationTranscriptGenerationRegistration,
  ): Promise<DelegationRegistryGenerationResult>;
  settleDelegationResult(
    input: DelegationTranscriptSettleRequest,
  ): Promise<DelegationTranscriptSettleResult>;
  appendDelegationReceipt(
    input: DelegationTranscriptReceiptEntry,
  ): Promise<DelegationTranscriptReceiptAppendResult>;
}

export interface DelegationRegistryCheckpoint {
  readonly identity:
    | DelegationTranscriptRegistryIdentity
    | Extract<DelegationRegistryOwner, { kind: 'chat_receipts' }>;
  readonly highWater: number;
  readonly entriesSha256: string;
}
export interface DelegationRegistryCheckpointReader extends DelegationRegistryReader {
  highWater(
    input: DelegationRegistryCheckpoint['identity'],
  ): Promise<DelegationRegistryCheckpoint>;
  answerReferences(
    chatId: string,
  ): AsyncIterable<
    Extract<DelegationTranscriptResultEntry['answer'], { kind: 'body' }>['ref']
  >;
}
export interface DelegationRegistryCheckpointWriter {
  checkpointDelegationRegistry(
    input: DelegationRegistryCheckpoint,
  ): Promise<DelegationRegistryCheckpoint>;
}

export interface DelegationRegistryReadView {
  readonly registry: DelegationRegistryCheckpointReader;
  dispose(): Promise<void>;
  descriptor(
    target: DelegationTranscriptTarget,
  ): Promise<TranscriptStreamDescriptor | undefined>;
}
