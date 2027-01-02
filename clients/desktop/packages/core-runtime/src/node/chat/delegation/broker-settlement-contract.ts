import type { CardStateDraft } from '@canopy/protocol/canopy-core';
import { createHash } from 'node:crypto';
import type {
  DelegationTranscriptGenerationRegistration,
  DelegationTranscriptPort,
  DelegationTranscriptPortError,
  DelegationTranscriptResultEntry,
  DelegationTranscriptSettleAnswer,
  DelegationTranscriptSettleRequest,
  DelegationTranscriptSettleResult,
  DelegationTranscriptStreamState,
  DelegationTranscriptTarget,
} from './transcript-port';
import type {
  StoredDelegationV3Answer,
  StoredDelegationV3ResultLocator,
  StoredDelegationV3Settling,
} from './record-v3';

export const STORED_DELEGATION_V3_PREVIEW_LIMIT = 4096;

export function captureSettlementAnswer(finalText: string | undefined): {
  readonly answer: StoredDelegationV3Answer;
  readonly settleAnswer: DelegationTranscriptSettleAnswer;
} {
  if (finalText === undefined) return { answer: 'none', settleAnswer: null };
  if (finalText.length === 0) {
    return {
      answer: { role: 'final', empty: true },
      settleAnswer: { role: 'final', text: '' },
    };
  }
  const sha256 = createHash('sha256')
    .update(Buffer.from(finalText, 'utf16le'))
    .digest('hex');
  return {
    answer: { role: 'final', sha256, length: finalText.length },
    settleAnswer: { role: 'final', text: finalText },
  };
}

export function v3StatePreview(text: string): string {
  if (text.length <= STORED_DELEGATION_V3_PREVIEW_LIMIT) return text;
  const boundary = STORED_DELEGATION_V3_PREVIEW_LIMIT;
  const finalCodeUnit = text.charCodeAt(boundary - 1);
  const nextCodeUnit = text.charCodeAt(boundary);
  const end =
    finalCodeUnit >= 0xd800 &&
    finalCodeUnit <= 0xdbff &&
    nextCodeUnit >= 0xdc00 &&
    nextCodeUnit <= 0xdfff
      ? boundary - 1
      : boundary;
  return text.slice(0, end);
}

export interface V3SettlementContractInput {
  readonly cardDraft?: CardStateDraft;
  readonly cardRevision?: number;
  readonly target: DelegationTranscriptTarget;
  readonly registration: DelegationTranscriptGenerationRegistration;
  readonly intent: StoredDelegationV3Settling;
  readonly settleAnswer: DelegationTranscriptSettleAnswer;
}

export interface V3SettlementContractDependencies {
  commitIntent(intent: StoredDelegationV3Settling): Promise<void>;
  ensureRegisteredAndOpen(
    registration: DelegationTranscriptGenerationRegistration,
    target: DelegationTranscriptTarget,
  ): Promise<
    | { readonly ok: true; readonly value: DelegationTranscriptStreamState }
    | { readonly ok: false; readonly error: DelegationTranscriptPortError }
  >;
  settle(
    request: DelegationTranscriptSettleRequest,
  ): ReturnType<DelegationTranscriptPort['settle']>;
  resultBySettlementKey(
    input: Parameters<DelegationTranscriptPort['resultBySettlementKey']>[0],
  ): ReturnType<DelegationTranscriptPort['resultBySettlementKey']>;
  resultByGeneration(
    input: Parameters<DelegationTranscriptPort['resultByGeneration']>[0],
  ): ReturnType<DelegationTranscriptPort['resultByGeneration']>;
  commitLocator(locator: StoredDelegationV3ResultLocator): Promise<void>;
  reconcileCardPublication?(): Promise<void>;
  notify(locator: StoredDelegationV3ResultLocator): Promise<void>;
  markNotified(locator: StoredDelegationV3ResultLocator): Promise<void>;
}

export type V3SettlementContractResult =
  | {
      readonly kind: 'settled';
      readonly result: DelegationTranscriptResultEntry;
      readonly locator: StoredDelegationV3ResultLocator;
    }
  | {
      readonly kind: 'adopted';
      readonly result: DelegationTranscriptResultEntry;
      readonly locator: StoredDelegationV3ResultLocator;
    }
  | {
      readonly kind: 'retry';
      readonly stage:
        | 'intent'
        | 'registration'
        | 'open'
        | 'settle'
        | 'lookup'
        | 'locator'
        | 'card'
        | 'notify';
      readonly error?: DelegationTranscriptPortError;
    }
  | {
      readonly kind: 'conflict';
      readonly reason: string;
    };

export type V3SettlementContractHelper = (
  input: V3SettlementContractInput,
  dependencies: V3SettlementContractDependencies,
) => Promise<V3SettlementContractResult>;

export function v3SettlementRequest(
  input: V3SettlementContractInput,
): DelegationTranscriptSettleRequest {
  return {
    ...(input.cardDraft === undefined
      ? {}
      : { cardDraft: input.cardDraft, cardRevision: input.cardRevision }),
    target: input.target,
    settlementKey: input.intent.settlementKey,
    resultIndex: input.intent.assertedResultIndex,
    outcome: input.intent.outcome,
    finalChanges: [],
    answer: input.settleAnswer,
    openRows: 'finalize',
  };
}

export function locatorFromSettlement(
  result: DelegationTranscriptSettleResult,
): StoredDelegationV3ResultLocator {
  return {
    resultIndex: result.result.resultIndex,
    runGeneration: result.result.runGeneration,
    status: result.result.outcome.status,
    settledAt: result.result.outcome.finishedAt,
    ...(result.result.outcome.stopReason !== undefined
      ? { stopReason: result.result.outcome.stopReason }
      : {}),
  };
}
