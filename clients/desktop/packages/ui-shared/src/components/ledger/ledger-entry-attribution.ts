import type {
  LedgerActorKind,
  LedgerActorLabel,
  LedgerActorRef,
} from '@canopy/protocol/canopy-core';
import { ledgerActorName } from '../../lib/ledger-display';
import { REPLAY_BLOCK_CLASS } from '../../lib/replay-privacy';
import type { WorkPathPart } from '../WorkPath';

export type LedgerEntryRowAttribution =
  | { readonly kind: 'device'; readonly label: string }
  | {
      readonly kind: 'teammate';
      readonly name: string;
      readonly organization: string;
    };

export interface LedgerEntryRowDetails {
  readonly context?: string;
  readonly workPath?: readonly WorkPathPart[];
  readonly attribution?: LedgerEntryRowAttribution;
}

export function ledgerAttributedActorName(
  actor: LedgerActorRef,
  actors: Readonly<Record<string, LedgerActorLabel>>,
  attribution: LedgerEntryRowAttribution | undefined,
): string {
  return attribution?.kind === 'teammate' && actor.kind === 'user'
    ? attribution.name
    : ledgerActorName(actor, actors);
}

export function ledgerActorReplayClass(
  kind: LedgerActorKind,
  localUser: boolean,
): string {
  return kind === 'user' && !localUser ? REPLAY_BLOCK_CLASS : '';
}
