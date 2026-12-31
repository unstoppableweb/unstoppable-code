import type { AppError } from '@canopy/protocol/app-errors';
import {
  standingConditionCountLabel,
  standingConditionTitle,
  visibleStandingConditions,
  type StandingCondition,
  type StandingConditionAction,
} from './standing-conditions';

export interface StandingConditionToast {
  readonly id: string;
  readonly type: 'error' | 'warning';
  readonly title: string;
  readonly message: string;
  readonly messageContext?: string;
  readonly action?: StandingConditionAction;
  readonly error: AppError;
}

export function standingConditionToast(
  conditions: readonly StandingCondition[],
  closedReference: string | null,
): StandingConditionToast | null {
  const [top, ...remaining] = visibleStandingConditions(conditions);
  if (!top || top.error.referenceId === closedReference) return null;
  return {
    id: `standing-condition-${top.id}`,
    type: top.error.kind === 'defect' ? 'error' : 'warning',
    title: standingConditionTitle(top),
    message: top.error.copy.description ?? '',
    ...(remaining.length > 0
      ? { messageContext: standingConditionCountLabel(remaining.length) }
      : {}),
    ...(top.action === undefined ? {} : { action: top.action }),
    error: top.error,
  };
}
