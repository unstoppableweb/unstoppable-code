import { APP_ERROR_CATALOG } from '@canopy/protocol/app-errors';
import type { ModelLibraryAccess } from '@canopy/protocol/models';
import { formatCredits } from '../lib/billing-format';

export const AI_CREDITS_PURCHASE_LABEL = 'Buy credits';

export const AI_CREDITS_BALANCE_CHECKING_LABEL = 'Checking…';

export const AI_CREDITS_GUEST_PURCHASE_LABEL = 'Log in to buy credits';

export const AI_CREDITS_CHECK_AGAIN_LABEL = 'Check again';

export const AI_CREDITS_REOPEN_BILLING_LABEL = 'Reopen billing';

export const AI_CREDITS_HANDOFF_COPY = {
  waiting: {
    title: 'Finish checkout in your browser',
    message: 'Your credits show up here once the payment goes through.',
  },
  uncovered: {
    title: 'No credits yet',
    message: "If you've paid, they may still be on the way.",
  },
  checkFailed: {
    title: "Couldn't check your balance",
    message: '',
  },
} as const;

export function aiCreditsHandoffSentence(entry: {
  readonly title: string;
  readonly message: string;
}): string {
  return entry.message === ''
    ? `${entry.title}.`
    : `${entry.title}. ${entry.message}`;
}

export const AI_CREDITS_PROCESSING_TITLE = 'Payment received';
export const AI_CREDITS_PROCESSING_MESSAGE =
  "Your credits are still processing. You won't be charged again.";
export const AI_CREDITS_PROCESSING_COPY = `${AI_CREDITS_PROCESSING_TITLE}. ${AI_CREDITS_PROCESSING_MESSAGE}`;

export const AI_CREDITS_STOP_COPY =
  'Message not sent. This chat needs a provider.';

export const AI_CREDITS_INTERRUPTED_STOP_COPY =
  'Stopped partway: out of credits. Any changes made so far are kept.';

export const INTERRUPTED_TURN_KEPT_COPY = 'Any changes made so far are kept.';

export function interruptedTurnMessage(step: string): string {
  return `${INTERRUPTED_TURN_KEPT_COPY} ${step}, then ask the agent to continue.`;
}

export const INTERRUPTED_TURN_CONTINUE_COPY = 'Ask the agent to continue.';

export interface CreditsRecoveryCopy {
  readonly title: string;
  readonly message: string;
}

export const CONTACT_ORG_ADMIN_COPY =
  'Ask an org admin to raise your spending limit.';

export const MESSAGE_QUEUED_TITLE = 'Message queued';

const QUEUED_MESSAGE_WAITING_COPY = 'It sends once you have credits.';

const QUEUED_MESSAGE_ORG_WAITING_COPY =
  'It sends once your organization has credits.';

const QUEUED_MESSAGE_RETRY_COPY =
  'Once you have credits, choose Try again to send it.';

const QUEUED_MESSAGE_ORG_RETRY_COPY =
  'Once your organization has credits, choose Try again to send it.';

export const QUEUED_MESSAGE_CREDITS_ARRIVED_COPY =
  'Choose Try again to send your queued message.';

export const CREDIT_HELD_MESSAGE_WARNING_COPY = QUEUED_MESSAGE_WAITING_COPY;

export function queuedMessageCopy({
  orgFunds,
  chooseProvider,
  heldUntilRetry = false,
}: {
  readonly orgFunds: boolean;
  readonly chooseProvider: boolean;
  readonly heldUntilRetry?: boolean;
}): string {
  if (orgFunds)
    return heldUntilRetry
      ? QUEUED_MESSAGE_ORG_RETRY_COPY
      : QUEUED_MESSAGE_ORG_WAITING_COPY;
  const copy = heldUntilRetry
    ? QUEUED_MESSAGE_RETRY_COPY
    : QUEUED_MESSAGE_WAITING_COPY;
  return chooseProvider ? `${copy} Buy them under Choose provider.` : copy;
}

export const OUT_OF_CREDITS_TITLE = "You're out of credits";

export function retainedMessageCopy(
  origin: 'composer' | 'create' | 'first',
  { canBuy = true }: { readonly canBuy?: boolean } = {},
): string {
  if (origin === 'first') {
    return canBuy
      ? 'Your first message is saved, so try it again after you buy more.'
      : 'Your first message is saved.';
  }
  if (origin === 'create') {
    return canBuy
      ? 'Nothing was sent, so try again after you buy more.'
      : 'Nothing was sent.';
  }
  return canBuy
    ? 'Your message is saved, so send it again after you buy more.'
    : 'Your message is saved.';
}

const NO_PROVIDER_TITLE = 'This chat needs a provider';

export const POLICY_ONLY_DEAD_END_COPY: CreditsRecoveryCopy = {
  title: 'No model allowed',
  message:
    'Your organization blocks every model you can use. Ask an org admin to allow one.',
};

export const CREDITS_ONLY_DEAD_END_COPY: CreditsRecoveryCopy = {
  title: 'This chat needs credits',
  message: 'Your organization allows only models that run on credits.',
};

export const POLICY_BILLING_DEAD_END_COPY: CreditsRecoveryCopy = {
  title: NO_PROVIDER_TITLE,
  message:
    'Connect one or buy credits to use a model your organization allows.',
};

export const NO_PROVIDER_COPY: CreditsRecoveryCopy = {
  title: NO_PROVIDER_TITLE,
  message: 'Choose one to send your message.',
};

export const FAILED_TURN_COPY: CreditsRecoveryCopy = {
  title: 'Message not sent',
  message: 'This chat needs a provider. Choose one, then send it again.',
};

export const INTERRUPTED_TURN_COPY: CreditsRecoveryCopy = {
  title: OUT_OF_CREDITS_TITLE,
  message: interruptedTurnMessage('Choose a provider'),
};

export function readyProviderMessage(
  continueLabel: string,
  {
    failedTurn,
    interrupted = false,
  }: { readonly failedTurn: boolean; readonly interrupted?: boolean },
): string {
  if (interrupted) return interruptedTurnMessage(continueLabel);
  return failedTurn
    ? `${continueLabel}, then send it again.`
    : `${continueLabel}, or choose another.`;
}

export function signedOutTurnMessage(
  providerLabel: string,
  continueLabel = 'Choose a provider',
): string {
  return `You're signed out of ${providerLabel}. ${continueLabel}, then send it again.`;
}

export function connectProviderLabel(providerLabel: string): string {
  return `Connect ${providerLabel}`;
}

export const EMPTY_CREDIT_POOL_COPY: CreditsRecoveryCopy = {
  title: 'No credits yet',
  message: 'Buy credits so your team can use AI features.',
};

export type LockedModelLibraryAccess = Exclude<ModelLibraryAccess, 'unlocked'>;

export const MODEL_LIBRARY_UNLOCK_HINTS: Readonly<
  Record<LockedModelLibraryAccess, string>
> = {
  needs_sign_in: 'Unlock by logging in',
  needs_sign_in_then_purchase: 'Unlock by logging in and buying credits',
  needs_purchase: 'Unlock by buying credits',
};

const PURCHASE_SCOPE_BODY = 'Advanced models use credits.';

export const MODEL_LIBRARY_UNLOCK_COPY = {
  title: 'Unlock advanced models',
  purchaseBody: `${PURCHASE_SCOPE_BODY} We'll switch to your model once you've paid.`,
  purchaseBodyWithoutSelection: PURCHASE_SCOPE_BODY,
  guestBody: 'Log in, then buy credits.',
  purchaseAction: AI_CREDITS_PURCHASE_LABEL,
  signInAction: 'Log in',
  signInThenPurchaseLabel: AI_CREDITS_GUEST_PURCHASE_LABEL,
  dismissAction: 'Not now',
  confirmed: 'Advanced models are unlocked.',
  selectionFailed: "Couldn't select your model.",
  retrySelection: 'Try again',
  waitingInBrowser: `${AI_CREDITS_HANDOFF_COPY.waiting.title}. We'll check when the payment goes through.`,
  pendingTitle: AI_CREDITS_HANDOFF_COPY.waiting.title,
  timedOutTitle: 'We stopped checking for your payment',
  timedOutBody: `Your purchase may still be in progress. ${AI_CREDITS_CHECK_AGAIN_LABEL} once it's complete.`,
  newPurchaseHelp: "Starting a new purchase won't cancel the previous one.",
  dismissHelp:
    "Dismissing this notice stops tracking this purchase. It won't cancel your purchase.",
  checkNowAction: AI_CREDITS_CHECK_AGAIN_LABEL,
  checkingAction: 'Checking…',
  newPurchaseAction: 'Start a new purchase',
  dismissPaymentAction: 'Dismiss payment notice',
  proxyRefusalTitle: 'This model needs credits',
  proxyRefusalBody:
    'Choose a provider that offers this model, then send your message again.',
  confirmedCredits: (credits: number): string =>
    `You have ${formatCredits(credits)} AI Credits.`,
  confirmedModelSelected: (modelLabel: string): string =>
    `${modelLabel} is selected. Send your message again.`,
  dismissConfirmation: 'Dismiss unlock confirmation',
} as const;

export const MODEL_LIBRARY_UNLOCK_LABELS: Readonly<
  Record<LockedModelLibraryAccess, string>
> = {
  needs_sign_in: MODEL_LIBRARY_UNLOCK_COPY.signInAction,
  needs_sign_in_then_purchase:
    MODEL_LIBRARY_UNLOCK_COPY.signInThenPurchaseLabel,
  needs_purchase: MODEL_LIBRARY_UNLOCK_COPY.purchaseAction,
};

export function modelLibraryUnlockTitle(modelLabel?: string): string {
  const label = modelLabel?.trim();
  return label ? `Unlock ${label}` : MODEL_LIBRARY_UNLOCK_COPY.title;
}

export function modelLibraryWaitingInBrowserBody(modelLabel?: string): string {
  return modelLabel === undefined
    ? `${AI_CREDITS_HANDOFF_COPY.waiting.title}. Closing this dialog won't cancel your purchase. We'll unlock advanced models once the payment goes through.`
    : `${AI_CREDITS_HANDOFF_COPY.waiting.title}. Closing this dialog won't cancel your purchase. We'll switch to ${modelLabel} in the chat where you started the purchase once the payment goes through.`;
}

export function modelLibraryPendingBody(modelLabel?: string): string {
  return modelLabel === undefined
    ? "We'll unlock advanced models once the payment goes through."
    : `We'll switch to ${modelLabel} once the payment goes through.`;
}

export type CreditsCopyReason =
  | 'out_of_credits'
  | 'quota_limit'
  | 'no_billing_source'
  | 'model_locked'
  | 'queued_held'
  | 'own_key_limit'
  | 'top_up';

export type CreditsCopyAudience = 'buyer' | 'guest' | 'org-member' | 'unknown';

export interface CreditsPromptCopy {
  readonly action: string | null;
  readonly message?: string;
}

export const OWN_KEY_LIMIT_COPY =
  "This month's free compute for your own keys is used up.";

export function ownKeyLimitMessage(resetDay: string | null): string {
  return resetDay === null
    ? OWN_KEY_LIMIT_COPY
    : `${OWN_KEY_LIMIT_COPY} It resets on ${resetDay}.`;
}

const BUYER: CreditsPromptCopy = { action: AI_CREDITS_PURCHASE_LABEL };
const GUEST: CreditsPromptCopy = { action: AI_CREDITS_GUEST_PURCHASE_LABEL };
const ORG_MEMBER: CreditsPromptCopy = { action: null };

const CREDITS_PROMPT_COPY: Readonly<
  Record<
    CreditsCopyReason,
    Readonly<Record<CreditsCopyAudience, CreditsPromptCopy>>
  >
> = {
  out_of_credits: {
    buyer: BUYER,
    guest: GUEST,
    'org-member': ORG_MEMBER,
    unknown: BUYER,
  },
  quota_limit: {
    buyer: BUYER,
    guest: GUEST,
    'org-member': ORG_MEMBER,
    unknown: BUYER,
  },
  no_billing_source: {
    buyer: BUYER,
    guest: GUEST,
    'org-member': ORG_MEMBER,
    unknown: BUYER,
  },
  model_locked: {
    buyer: { ...BUYER, message: MODEL_LIBRARY_UNLOCK_COPY.purchaseBody },
    guest: { ...GUEST, message: MODEL_LIBRARY_UNLOCK_COPY.guestBody },
    'org-member': { action: null, message: CONTACT_ORG_ADMIN_COPY },
    unknown: { ...BUYER, message: MODEL_LIBRARY_UNLOCK_COPY.purchaseBody },
  },
  queued_held: {
    buyer: { ...BUYER, message: QUEUED_MESSAGE_WAITING_COPY },
    guest: { ...GUEST, message: QUEUED_MESSAGE_WAITING_COPY },
    'org-member': { action: null, message: QUEUED_MESSAGE_ORG_WAITING_COPY },
    unknown: { ...BUYER, message: QUEUED_MESSAGE_WAITING_COPY },
  },
  own_key_limit: {
    buyer: { ...BUYER, message: OWN_KEY_LIMIT_COPY },
    guest: { ...GUEST, message: OWN_KEY_LIMIT_COPY },
    'org-member': { action: null, message: OWN_KEY_LIMIT_COPY },
    unknown: { ...BUYER, message: OWN_KEY_LIMIT_COPY },
  },
  top_up: {
    buyer: BUYER,
    guest: GUEST,
    'org-member': ORG_MEMBER,
    unknown: BUYER,
  },
};

export function creditsPromptCopy(
  reason: CreditsCopyReason,
  audience: CreditsCopyAudience,
): CreditsPromptCopy {
  return CREDITS_PROMPT_COPY[reason][audience];
}

export function outOfAiCreditsCopy(
  canConnectClaude: boolean,
  orgPoolUnavailable = false,
  { interrupted = false }: { readonly interrupted?: boolean } = {},
): { title: string; message: string } {
  if (interrupted) {
    return {
      title: OUT_OF_CREDITS_TITLE,
      message: orgPoolUnavailable
        ? `${INTERRUPTED_TURN_KEPT_COPY} Your organization's credits aren't available. ${
            canConnectClaude
              ? 'Buy your own, connect Claude, or ask an org admin'
              : 'Buy your own or ask an org admin'
          }, then ask the agent to continue.`
        : interruptedTurnMessage(
            canConnectClaude ? 'Buy more or connect Claude' : 'Buy credits',
          ),
    };
  }
  return {
    title: APP_ERROR_CATALOG['external.ai_credits_required'].copy.title,
    message: orgPoolUnavailable
      ? canConnectClaude
        ? "Your organization's credits aren't available. Buy your own, connect Claude, or ask an org admin."
        : "Your organization's credits aren't available. Buy your own, or ask an org admin."
      : canConnectClaude
        ? 'Buy more, or connect Claude.'
        : '',
  };
}

export function sendFundingShortfallMessage(owed: string): string {
  return `You're ${owed} short. ${AI_CREDITS_PURCHASE_LABEL} to send this.`;
}

export const SEND_FUNDING_READ_FAILED_TITLE = "Couldn't check your credits";
export const SEND_FUNDING_READ_FAILED_MESSAGE = 'Your message is still here.';

export const SEND_FUNDING_CHECKOUT_CLOSED_MESSAGE = `Your message is still here. ${AI_CREDITS_PURCHASE_LABEL} to send it.`;

export const SEND_FUNDING_PURCHASE_UNAVAILABLE_MESSAGE =
  "Buying credits isn't available right now.";

export const DESKTOP_APP_ALTERNATIVE_LABEL = 'Use the desktop app';
