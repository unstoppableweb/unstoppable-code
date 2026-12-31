import type { BillingPresentation, EntitlementSource } from './types';

export type SubscriptionStatusKind = 'trial' | 'paid' | 'org' | 'free';

export type SubscriptionStatusTone =
  | 'neutral'
  | 'warning'
  | 'critical'
  | 'positive';

export interface SubscriptionStatusInput {
  source: EntitlementSource;
  plan: { key: string; displayName: string } | null;
  trial: { active: boolean; endsAt: string } | null;
  displayPlan?: {
    key: string;
    displayName: string;
    source: EntitlementSource;
  } | null;
  billingPresentation?: BillingPresentation | null;
}

export interface SubscriptionStatus {
  kind: SubscriptionStatusKind;
  label: string;
  tone: SubscriptionStatusTone;
  trialEndsAt?: string | null;
  billingPresentation?: BillingPresentation | null;
}

function status(
  kind: SubscriptionStatusKind,
  label: string,
  tone: SubscriptionStatusTone,
  trialEndsAt: string | null = null,
  billingPresentation: BillingPresentation | null = null,
): SubscriptionStatus {
  return {
    kind,
    label,
    tone,
    ...(trialEndsAt !== null ? { trialEndsAt } : {}),
    ...(billingPresentation !== null ? { billingPresentation } : {}),
  };
}

export function computeSubscriptionStatus(
  input: SubscriptionStatusInput,
  nowMs: number,
): SubscriptionStatus {
  const { source, plan, trial, displayPlan } = input;
  const presentation = input.billingPresentation ?? null;

  if (presentation) {
    const endsMs = presentation.trialEndsAt
      ? Date.parse(presentation.trialEndsAt)
      : Number.NaN;
    const activeTrial =
      presentation.lifecycle === 'trial' &&
      presentation.trialEndsAt !== null &&
      !Number.isNaN(endsMs) &&
      nowMs < endsMs;
    if (presentation.lifecycle === 'trial' && !activeTrial) {
      return status('free', 'Free', 'neutral');
    }
    return status(
      activeTrial
        ? 'trial'
        : presentation.owner.type === 'organization'
          ? 'org'
          : 'paid',
      presentation.plan.displayName,
      activeTrial ? 'neutral' : 'positive',
      activeTrial ? presentation.trialEndsAt : null,
      presentation,
    );
  }

  if (displayPlan) {
    return status(
      displayPlan.source === 'org_seat' ? 'org' : 'paid',
      displayPlan.displayName,
      'positive',
    );
  }

  if (source === 'subscription') {
    return status('paid', plan?.displayName ?? 'Paid', 'positive');
  }

  if (source === 'org_seat') {
    return status('org', plan?.displayName ?? 'Team', 'neutral');
  }

  if (source === 'trial' && plan) {
    if (!trial) {
      return status('trial', plan.displayName, 'neutral');
    }
    const endsMs = Date.parse(trial.endsAt);
    const expired =
      trial.active === false || Number.isNaN(endsMs) || nowMs >= endsMs;
    if (!expired) {
      return status('trial', plan.displayName, 'neutral', trial.endsAt);
    }
  }

  return status('free', 'Free', 'neutral');
}
