import type { CreditsPurchaseMode } from './openers';
import type { CreditsCheckFeedbackKind } from './types';

export type CreditsPromptCondition =
  | 'out_of_credits'
  | 'quota_limit'
  | 'no_billing_source'
  | 'model_locked'
  | 'queued_held'
  | 'own_key_limit';

export type CreditsPromptReason = CreditsPromptCondition | 'top_up';

export type CreditsPromptViewer = 'guest' | 'signed-in' | 'unknown';

export type CreditsPromptOwner =
  | { readonly kind: 'personal' }
  | {
      readonly kind: 'organization';
      readonly canFund: boolean;
      readonly creditPool: boolean;
    }
  | { readonly kind: 'unknown' };

export interface CreditsPromptState {
  readonly billingEnabled: boolean;
  readonly viewer: CreditsPromptViewer;
  readonly owner: CreditsPromptOwner;
  readonly condition: CreditsPromptReason;
  readonly purchaseMode: CreditsPurchaseMode;
  readonly pending: boolean;
  readonly pendingFeedback?: CreditsCheckFeedbackKind | null;
  readonly purchaseOnUnknownOwner?: boolean;
}

export type CreditsPromptAudience =
  | 'buyer'
  | 'guest'
  | 'org-member'
  | 'unknown';

export type CreditsPromptAction =
  | 'buy'
  | 'sign-in'
  | 'check-again'
  | 'reopen-billing'
  | 'contact-admin'
  | 'retry-queued'
  | 'none';

export interface CreditsPrompt {
  readonly reason: CreditsPromptReason;
  readonly audience: CreditsPromptAudience;
  readonly canPurchase: boolean;
  readonly pending: boolean;
  readonly primary: CreditsPromptAction;
  readonly secondary?: CreditsPromptAction;
}

function prompt(
  state: CreditsPromptState,
  audience: CreditsPromptAudience,
  canPurchase: boolean,
  primary: CreditsPromptAction,
  secondary?: CreditsPromptAction,
): CreditsPrompt {
  return {
    reason: state.condition,
    audience,
    canPurchase,
    pending: state.pending && canPurchase,
    primary,
    ...(secondary !== undefined ? { secondary } : {}),
  };
}

export function resolveCreditsPrompt(state: CreditsPromptState): CreditsPrompt {
  if (state.viewer === 'guest') {
    return state.billingEnabled && state.purchaseMode !== 'unavailable'
      ? prompt(state, 'guest', false, 'sign-in')
      : prompt(state, 'guest', false, 'none');
  }
  if (state.viewer === 'unknown') {
    return prompt(state, 'unknown', false, 'none');
  }
  const { owner } = state;
  if (owner.kind === 'organization' && !owner.canFund) {
    if (owner.creditPool || state.condition === 'model_locked') {
      return prompt(state, 'org-member', false, 'contact-admin');
    }
  }
  if (!state.billingEnabled || state.purchaseMode === 'unavailable') {
    return prompt(
      state,
      owner.kind === 'unknown' ? 'unknown' : 'buyer',
      false,
      'none',
    );
  }
  if (owner.kind === 'unknown' && state.purchaseOnUnknownOwner !== true) {
    return prompt(state, 'unknown', false, 'none');
  }
  const audience: CreditsPromptAudience =
    owner.kind === 'unknown' ? 'unknown' : 'buyer';
  if (state.pending && state.purchaseMode === 'handoff') {
    return state.pendingFeedback === 'check-failed'
      ? prompt(state, audience, true, 'check-again')
      : prompt(state, audience, true, 'check-again', 'reopen-billing');
  }
  if (state.condition === 'queued_held') {
    return prompt(state, audience, true, 'buy', 'retry-queued');
  }
  return prompt(state, audience, true, 'buy');
}
