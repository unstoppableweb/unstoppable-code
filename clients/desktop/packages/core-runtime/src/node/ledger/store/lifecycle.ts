import type {
  LedgerContainer,
  LedgerErrorReason,
} from '@canopy/protocol/canopy-core';

import {
  LEDGER_SCOPE_LIFECYCLE_STATES,
  type LedgerScopeLifecycleState,
} from './types';

export type LedgerScopeLifecycleTarget = LedgerScopeLifecycleState | 'purged';

export const LEDGER_SCOPE_LIFECYCLE_TRANSITIONS: {
  readonly [
    From in LedgerScopeLifecycleState
  ]: readonly LedgerScopeLifecycleTarget[];
} = {
  active: ['archived', 'retirement_pending'],
  archived: ['active', 'retirement_pending'],
  retirement_pending: ['purged'],
};

export type LedgerScopeLifecycleStep = 'unchanged' | 'transition' | 'forbidden';

export function ledgerScopeLifecycleStep(
  from: LedgerScopeLifecycleState,
  to: LedgerScopeLifecycleTarget,
): LedgerScopeLifecycleStep {
  if (from === to) return 'unchanged';
  return LEDGER_SCOPE_LIFECYCLE_TRANSITIONS[from].includes(to)
    ? 'transition'
    : 'forbidden';
}

export function canTransitionLedgerScope(
  from: LedgerScopeLifecycleState,
  to: LedgerScopeLifecycleTarget,
): boolean {
  return ledgerScopeLifecycleStep(from, to) !== 'forbidden';
}

export function isLedgerScopeWritable(
  state: LedgerScopeLifecycleState,
): boolean {
  return state === 'active';
}

export function canRebindLedgerScope(
  state: LedgerScopeLifecycleState,
): boolean {
  return ledgerScopeLifecycleStep(state, 'active') === 'transition';
}

export function canPurgeLedgerScope(state: LedgerScopeLifecycleState): boolean {
  return ledgerScopeLifecycleStep(state, 'purged') === 'transition';
}

export function ledgerScopeLifecycleRejection(
  from: LedgerScopeLifecycleState,
): Extract<LedgerErrorReason, 'SCOPE_RETIRED' | 'FORBIDDEN'> {
  return from === 'retirement_pending' ? 'SCOPE_RETIRED' : 'FORBIDDEN';
}

export function hasLedgerContainerLifecycle(
  container: LedgerContainer,
): boolean {
  return container.kind !== 'global';
}

export function isLedgerScopeLifecycleState(
  value: unknown,
): value is LedgerScopeLifecycleState {
  return LEDGER_SCOPE_LIFECYCLE_STATES.some(
    (state: LedgerScopeLifecycleState): boolean => state === value,
  );
}
