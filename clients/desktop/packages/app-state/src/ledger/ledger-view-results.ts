import type {
  LedgerActorLabel,
  LedgerErrorReason,
} from '@canopy/protocol/canopy-core';
import type {
  LedgerViewResult,
  LedgerViewUnavailableReason,
} from '@canopy/protocol/ledger-view';
import { sameLedgerValue } from './ledger-structural-sharing';

export type LedgerViewProblem =
  | {
      readonly kind: 'unavailable';
      readonly reason: LedgerViewUnavailableReason;
    }
  | {
      readonly kind: 'error';
      readonly reason: LedgerErrorReason | 'UNKNOWN';
      readonly message: string;
    };

export function problemOf(
  result: Exclude<LedgerViewResult<unknown>, { status: 'ok' }>,
): LedgerViewProblem {
  return result.status === 'unavailable'
    ? { kind: 'unavailable', reason: result.reason }
    : keepCause(
        { kind: 'error', reason: result.reason, message: result.message },
        result,
      );
}

export function keepCause<T extends object>(value: T, from: object): T {
  const cause: unknown = Reflect.get(from, 'cause');
  if (cause !== undefined)
    Object.defineProperty(value, 'cause', { value: cause, enumerable: false });
  return value;
}

export function thrownResult(error: unknown): LedgerViewResult<never> {
  const result: LedgerViewResult<never> = {
    status: 'error',
    reason: 'UNKNOWN',
    message: "Couldn't complete this action.",
  };
  Object.defineProperty(result, 'cause', { value: error, enumerable: false });
  return result;
}

export { normalizeLedgerViewQuery as normalizeQuery } from '@canopy/protocol/ledger-view';

export function withActors(
  current: Readonly<Record<string, LedgerActorLabel>>,
  labels: readonly LedgerActorLabel[] | undefined,
): Readonly<Record<string, LedgerActorLabel>> {
  if (labels === undefined || labels.length === 0) return current;
  const changed = labels.filter(
    (label) => !sameLedgerValue(current[label.actorId], label),
  );
  if (changed.length === 0) return current;
  const next: Record<string, LedgerActorLabel> = { ...current };
  for (const label of changed) next[label.actorId] = label;
  return next;
}
