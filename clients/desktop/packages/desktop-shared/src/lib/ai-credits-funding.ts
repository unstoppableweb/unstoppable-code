import type { AiCreditsBalance, WorkOwner } from '@canopy/protocol/llm-gateway';
import type { CanopyCloudAiCreditsState } from '../types';

export const CREDIT_HELD_PRESS_REFUSALS = {
  missing: 'There are no credits yet. The message is still queued.',
  unknown:
    "Your credits couldn't be checked. The message is still queued. Try again.",
} as const;

export function isCreditHeldPressRefusal(
  reason: string | undefined,
): reason is (typeof CREDIT_HELD_PRESS_REFUSALS)[keyof typeof CREDIT_HELD_PRESS_REFUSALS] {
  return (
    reason === CREDIT_HELD_PRESS_REFUSALS.missing ||
    reason === CREDIT_HELD_PRESS_REFUSALS.unknown
  );
}

export function scopeAiCreditsBalanceToWorkOwner(
  balance: AiCreditsBalance,
  owner: WorkOwner | undefined,
): AiCreditsBalance {
  if (
    owner?.kind !== 'organization' ||
    balance.orgPool?.orgId !== owner.organizationId
  ) {
    return {
      ...balance,
      eligible: balance.credits > 0,
      orgPool: null,
      orgFundingAvailable: false,
    };
  }
  return balance;
}

export type AiCreditsFundingSource =
  | { kind: 'personal'; credits: number }
  | { kind: 'org-pool'; orgName: string }
  | { kind: 'empty' }
  | { kind: 'unknown' };

export function resolveAiCreditsFundingSource(
  state: CanopyCloudAiCreditsState | null,
): AiCreditsFundingSource {
  if (!state || !state.connected || state.noUdAccount || state.error) {
    return { kind: 'unknown' };
  }
  const balance = state.balance;
  if (!balance) {
    return { kind: 'unknown' };
  }
  const credits = balance.credits;
  if (typeof credits === 'number' && credits > 0) {
    return { kind: 'personal', credits };
  }
  const orgName = balance.orgPool?.orgName;
  if (typeof orgName === 'string' && orgName.length > 0) {
    return { kind: 'org-pool', orgName };
  }
  if (typeof credits === 'number' && !balance.orgPool) {
    return { kind: 'empty' };
  }
  return { kind: 'unknown' };
}
