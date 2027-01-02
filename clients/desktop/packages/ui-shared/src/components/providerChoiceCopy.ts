import {
  AI_CREDITS_CHECK_AGAIN_LABEL,
  AI_CREDITS_GUEST_PURCHASE_LABEL,
  AI_CREDITS_PURCHASE_LABEL,
  CONTACT_ORG_ADMIN_COPY,
} from './creditsPromptCopy';

export type ProviderChoiceSourceKey =
  | 'claude'
  | 'codex'
  | 'cursor'
  | 'copilot'
  | 'antigravity'
  | 'gateway'
  | 'ollama'
  | 'credits';

export type ProviderChoiceActionKey =
  | 'use'
  | 'connect'
  | 'set-up'
  | 'buy'
  | 'sign-in-to-buy'
  | 'check-again'
  | 'ask-admin'
  | 'none';

export const SWITCH_PROVIDER_LABEL = 'Switch provider';

export const CHOOSE_ANOTHER_PROVIDER_LABEL = 'Choose another provider';

export const CHOOSE_PROVIDER_LABEL = 'Choose provider';

export const CONTINUE_MENU_LABEL = 'Continue';

export type ProviderChoiceConditionKey =
  | 'out_of_credits'
  | 'quota_limit'
  | 'no_billing_source'
  | 'model_locked'
  | 'queued_held'
  | 'own_key_limit';

export type ProviderChoiceGroupKey = 'ready' | 'needs-setup' | 'unavailable';

export const PROVIDER_CHOICE_GROUP_HEADINGS: Readonly<
  Record<ProviderChoiceGroupKey, string>
> = {
  ready: 'Ready now',
  'needs-setup': 'Needs setup',
  unavailable: 'Not available',
};

export function switchProviderDialogTitle({
  condition,
  modelLabel,
}: {
  readonly condition?: ProviderChoiceConditionKey | null;
  readonly modelLabel?: string;
} = {}): string {
  const label = modelLabel?.trim();
  if (label) return `Choose a provider for ${label}`;
  return condition === 'quota_limit' || condition === 'out_of_credits'
    ? 'Keep this chat going'
    : 'Choose a provider';
}

const CARRIES_OVER = 'Choose another provider and this chat carries over.';

export function usageLimitReasonAfterName(resetsLabel?: string): string {
  const resets = resetsLabel?.trim();
  return resets
    ? `reached its usage limit and resets at ${resets}. ${CARRIES_OVER}`
    : `reached its usage limit. ${CARRIES_OVER}`;
}

export function providerChoiceReason(
  condition: ProviderChoiceConditionKey | null | undefined,
): string | undefined {
  switch (condition) {
    case 'quota_limit':
      return `You reached a usage limit. ${CARRIES_OVER}`;
    case 'out_of_credits':
      return "You're out of credits. Buy more or choose another provider. This chat carries over.";
    case 'no_billing_source':
    case 'queued_held':
      return 'Choose one to send your message.';
    case 'model_locked':
    case 'own_key_limit':
    case null:
    case undefined:
      return undefined;
  }
}

export interface ProviderChoiceOutcomeWords {
  readonly lead: string;
  readonly model?: string;
}

export function staysOn(modelLabel?: string): ProviderChoiceOutcomeWords {
  const model = modelLabel?.trim();
  return model
    ? { lead: 'Stays on', model }
    : { lead: 'Stays on your current model' };
}

export function switchesTo(modelLabel: string): ProviderChoiceOutcomeWords {
  return { lead: 'Switches to', model: modelLabel };
}

export type ProviderChoiceSetupStep =
  | 'connect'
  | 'reconnect'
  | 'add-credits'
  | 'credits-arrive';

export const PROVIDER_CHOICE_SETUP_SUFFIXES: Readonly<
  Record<ProviderChoiceSetupStep, string>
> = {
  connect: 'after you connect',
  reconnect: 'after you reconnect',
  'add-credits': 'after you buy credits',
  'credits-arrive': 'once your credits arrive',
};

export function continueWithLabel(
  source: ProviderChoiceSourceKey,
  providerName: string,
): string {
  return source === 'credits'
    ? 'Continue with credits'
    : `Continue with ${providerName}`;
}

export function providerSwitchFailedMessage(
  source: ProviderChoiceSourceKey,
  providerName: string,
): string {
  const name = source === 'credits' ? 'credits' : providerName;
  return `Couldn't switch to ${name}.`;
}

export function providerSignInFailedMessage(providerName: string): string {
  return `Couldn't open the ${providerName} login. Try again, or choose another provider.`;
}

export function resumeAtLabel(timeLabel?: string): string {
  return timeLabel ? `Resume at ${timeLabel}` : 'Resume at reset';
}

export function usageLimitMessage(resetsLabel?: string): string {
  return resetsLabel
    ? `Your limit resets at ${resetsLabel}. You can wait, or keep going with another provider.`
    : 'You can wait for your limit to reset, or keep going with another provider.';
}

export const USAGE_LIMIT_RESUME_COPY = {
  unknownReset: (providerName: string): string =>
    `${providerName} didn't say when it resets.`,
  resumeWhenBack: (providerName: string): string =>
    `Resume when ${providerName} is back`,
  scheduled: (timeLabel: string): string =>
    `This chat resumes automatically at ${timeLabel}.`,
  checking: (timeLabel: string, providerName: string): string =>
    `We'll check again at ${timeLabel} and resume this chat once ${providerName} is back.`,
  cancel: 'Cancel resume',
  canceled: 'Resume canceled.',
  cancelFailed: "Couldn't cancel the resume.",
  noLongerPending: 'No resume is scheduled now.',
  scheduleFailed: "Couldn't schedule the resume.",
  resumeFailed: "Couldn't resume this chat. Switch provider to keep going.",
  busy: 'This chat is busy. Resume again when it finishes.',
  sendAfterReset: (timeLabel: string): string =>
    `Your limit resets at ${timeLabel}. Send a message after that to continue.`,
  resetUnconfirmed:
    "Couldn't confirm that your limit has reset. If it has, send a message to continue.",
  resetPassed: 'Your limit has reset. Send a message to continue.',
  sendToContinue: 'Send a message after your limit resets to continue.',
  noResumeGuidance: (timeLabel: string | null): string =>
    timeLabel !== null
      ? USAGE_LIMIT_RESUME_COPY.sendAfterReset(timeLabel)
      : USAGE_LIMIT_RESUME_COPY.sendToContinue,
  unreadable: (providerName: string): string =>
    `Couldn't check ${providerName}'s usage, so this chat won't resume by itself. Switch provider to keep going.`,
  refused:
    "This chat didn't take its scheduled resume, so it won't resume by itself. Send a message to keep going.",
  expired: (providerName: string): string =>
    `${providerName} was still limited after 7 days, so this chat didn't resume. Resume when ${providerName} is back, or switch provider.`,
} as const;

export const PROVIDER_CHOICE_ROW_COPY = {
  current: 'Current',
  checking: 'Checking…',
  notConnected: 'Not connected',
  limited: (resetsLabel?: string): string =>
    resetsLabel ? `Limit reached, resets at ${resetsLabel}` : 'Limit reached',
  modelNotOffered: (modelLabel: string): string =>
    `Doesn't offer ${modelLabel}`,
  desktopOnly: 'Available in the desktop app',
  crossHarness: 'Not available for this chat yet',
  policy: 'Turned off by your organization',
  noRunnableModel: 'No model available',
  pickModelOnceConnected: "Choose a model once it's connected",
  notAvailableNow: 'Not available right now',
  askAdmin: CONTACT_ORG_ADMIN_COPY,
} as const;

export const PROVIDER_CHOICE_ACTION_LABELS: Readonly<
  Record<Exclude<ProviderChoiceActionKey, 'ask-admin' | 'none'>, string>
> = {
  use: 'Continue',
  connect: 'Connect',
  'set-up': 'Connect',
  buy: AI_CREDITS_PURCHASE_LABEL,
  'sign-in-to-buy': AI_CREDITS_GUEST_PURCHASE_LABEL,
  'check-again': AI_CREDITS_CHECK_AGAIN_LABEL,
};

export const GATEWAY_ROW_NAME = 'AI gateway';

export const GATEWAY_ROW_DESCRIPTION =
  'Use your own AI gateway, such as OpenRouter or LiteLLM.';

export const PROVIDER_CHOICE_RECONNECT_LABEL = 'Reconnect';

export const CREDITS_ROW_DESCRIPTION =
  'Pay as you go for top models from many providers.';

export const CREDITS_ROW_EMPTY_DESCRIPTION = 'No credits';

export const PROVIDER_ROW_DESCRIPTIONS: Readonly<
  Record<Exclude<ProviderChoiceSourceKey, 'credits'>, string>
> = {
  claude: 'Use your Claude subscription.',
  codex: 'Use your ChatGPT subscription.',
  cursor: 'Use your Cursor subscription.',
  copilot: 'Use your GitHub Copilot subscription.',
  antigravity: 'Use your Google account.',
  gateway: GATEWAY_ROW_DESCRIPTION,
  ollama: 'Run open models on this computer.',
};
