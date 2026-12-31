import type {
  LedgerCommandReceipt,
  LedgerEntriesSearchResult,
  LedgerEntryAddParams,
  LedgerEntryUpdateParams,
  LedgerSearchEntriesToolInput,
  LedgerToolFailure,
  LedgerToolsUnavailableReason,
} from '@canopy/protocol/canopy-core';
import type { AgentActionCall } from '../surface/family';

export interface AgentFeedPort<H> {
  add(
    params: AgentFeedParams<LedgerEntryAddParams>,
    idempotencyKey: string | undefined,
    call: AgentActionCall<H>,
  ): Promise<AgentFeedCommandResult>;
  update(
    params: AgentFeedParams<LedgerEntryUpdateParams>,
    idempotencyKey: string | undefined,
    call: AgentActionCall<H>,
  ): Promise<AgentFeedCommandResult>;
  search(
    params: LedgerSearchEntriesToolInput,
    call: AgentActionCall<H>,
  ): Promise<AgentFeedSearchResult>;
}

export type AgentFeedParams<Params> = Omit<Params, '_meta'>;

interface AgentFeedSelf {
  readonly selfActorId: string;
}

export interface AgentFeedCommandResult extends AgentFeedSelf {
  readonly receipt: LedgerCommandReceipt;
}

export interface AgentFeedSearchResult extends AgentFeedSelf {
  readonly result: LedgerEntriesSearchResult;
}

export type AgentFeedRefusal =
  | {
      readonly kind: 'unavailable';
      readonly reason: LedgerToolsUnavailableReason;
    }
  | { readonly kind: 'refused'; readonly failure: LedgerToolFailure };

export class AgentFeedError extends Error {
  constructor(
    readonly refusal: AgentFeedRefusal,
    readonly selfActorId: string | null = null,
  ) {
    super(
      refusal.kind === 'unavailable'
        ? refusal.reason
        : (refusal.failure.details?.reason ??
            refusal.failure.kind ??
            'refused'),
    );
    this.name = 'AgentFeedError';
  }
}
