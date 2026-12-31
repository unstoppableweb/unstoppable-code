import {
  AI_CREDITS_GUEST_PURCHASE_LABEL,
  MODEL_LIBRARY_UNLOCK_COPY,
} from './creditsPromptCopy';

export const GUEST_WORK_PRESERVED_COPY =
  'Your guest work comes with you, nothing is lost.';

export interface GuestModelGateCopyInput {
  readonly modelLabel: string;
  readonly appName: string;
  readonly access?: 'needs_sign_in' | 'needs_sign_in_then_purchase';
  readonly fallbackLabel?: string;
  readonly subscriptionAlternative?: boolean;
}

export const GUEST_MODEL_GATE_SUBSCRIPTION_ALTERNATIVE_COPY =
  'Or use the desktop app with your Claude or ChatGPT subscription.';

export interface GuestModelGateCopy {
  readonly title: string;
  readonly body: string;
  readonly signInAction: string;
  readonly fallbackAction?: string;
}

export function guestModelGateCopy({
  modelLabel,
  access = 'needs_sign_in',
  fallbackLabel,
  subscriptionAlternative = false,
}: GuestModelGateCopyInput): GuestModelGateCopy {
  const withAlternative = (body: string): string =>
    subscriptionAlternative
      ? `${body} ${GUEST_MODEL_GATE_SUBSCRIPTION_ALTERNATIVE_COPY}`
      : body;
  const fallback =
    fallbackLabel === undefined
      ? undefined
      : {
          sentence: `As a guest you can use ${fallbackLabel} right now.`,
          action: `Use ${fallbackLabel}`,
        };
  const withFallback =
    fallback === undefined ? {} : { fallbackAction: fallback.action };
  const fallbackSentence = fallback?.sentence;

  if (access === 'needs_sign_in_then_purchase') {
    const requirement = `Using ${modelLabel} requires an account and a purchase of AI Credits.`;
    return {
      title: MODEL_LIBRARY_UNLOCK_COPY.title,
      body: withAlternative(
        fallbackSentence === undefined
          ? requirement
          : `${requirement} ${fallbackSentence}`,
      ),
      signInAction: AI_CREDITS_GUEST_PURCHASE_LABEL,
      ...withFallback,
    };
  }

  const accountSentence = `${modelLabel} needs an account.`;
  return {
    title: `Log in to use ${modelLabel}`,
    body: withAlternative(
      fallbackSentence === undefined
        ? `${accountSentence} ${GUEST_WORK_PRESERVED_COPY}`
        : `${accountSentence} ${fallbackSentence}`,
    ),
    signInAction: `Log in to use ${modelLabel}`,
    ...withFallback,
  };
}
