import type {
  LedgerActorKind,
  LedgerAuthorDetails,
  LedgerContainer,
  LedgerOrigin,
} from '@canopy/protocol/canopy-core';

export const LEDGER_CALLER_ROLES = [
  'user',
  'interactive_chat',
  'pipeline_agent',
  'managed_delegation',
  'summary_publisher',
] as const;

export type LedgerCallerRole = (typeof LEDGER_CALLER_ROLES)[number];

export interface LedgerCallerActor {
  kind: LedgerActorKind;
  originKey: string;
  displayName: string;
}

export interface LedgerCallerParentActor {
  readonly kind: 'chat' | 'managed_delegation';
  readonly originKey: string;
  readonly displayName: string;
}

export type LedgerCallerDelegationOrigin = Omit<
  Extract<LedgerOrigin, { kind: 'managed_delegation' }>,
  'ledgerId' | 'parentActorId'
> & { readonly parent: LedgerCallerParentActor };

export type LedgerCallerOrigin =
  | Omit<Extract<LedgerOrigin, { kind: 'pipeline_agent' }>, 'ledgerId'>
  | LedgerCallerDelegationOrigin;

export interface LedgerCallerBindingRegistration {
  container: LedgerContainer;
  containerCreatedAt: string;
  actor: LedgerCallerActor;
  role: LedgerCallerRole;
  authorDetails: LedgerAuthorDetails;
  runtimeGeneration: number;
  origin?: LedgerCallerOrigin;
  secretValues?: readonly string[];
  ttlMs?: number;
}
