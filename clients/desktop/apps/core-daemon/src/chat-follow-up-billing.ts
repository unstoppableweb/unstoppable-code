import { CanopyOperationError } from '@canopy/core-runtime/runtime/errors';
import {
  CORE_CHAT_FOLLOW_UP_BILLING_UNSERVED,
  type CoreChatTurnBillingSource,
  type WorkerAgentTurnCredentialRoute,
} from '@canopy/protocol/canopy-core';

export const DISPLAYED_ROUTE: Readonly<
  Record<
    Exclude<CoreChatTurnBillingSource, 'pending'>,
    WorkerAgentTurnCredentialRoute
  >
> = {
  subscription: 'native',
  ai_credits: 'aiCredits',
  account_proxy: 'accountProxy',
  model_gateway: 'modelGateway',
};

const WAITS = {
  reply: {
    message: 'a message sent while the agent is replying',
    again: 'Send it again when the reply ends.',
  },
  sign_in: {
    message: 'a message sent during a sign-in',
    again: 'Send it again when the sign-in is done.',
  },
  background_work: {
    message: 'a message that waits for background work',
    again: 'Send it again when the background work ends.',
  },
  setup: {
    message: 'a message sent while the worktree is being created',
    again: 'Send it again when the worktree is ready.',
  },
  over: {
    message: 'a message that waited in the queue',
    again: 'Send it again when the chat is free.',
  },
} as const;

export type DaemonTurnBillingWait = keyof typeof WAITS;

const SHOWN = {
  chat_credits: (message: string) =>
    `This chat uses AI Credits, and ${message} can't use them yet.`,
  credits_on: (message: string) =>
    `AI Credits pay for your chats, and ${message} can't use them yet.`,
  credits_at_limit: (message: string) =>
    `AI Credits are set to start when you reach your usage limit, and ${message} can't work with that setting yet.`,
  credits_chosen_last: (message: string) =>
    `AI Credits were the last way to pay you chose, and ${message} can't use them yet.`,
  subscription_chosen: (message: string) =>
    `This chat is set to My subscription, but your account settings let AI Credits pay, and ${message} can't be kept off them yet.`,
  account_proxy: (message: string) =>
    `Your account proxy is connected, and ${message} can't use it yet.`,
} as const;

export type DaemonTurnBillingBlock = keyof typeof SHOWN;

export const followUpBillingShown = (
  block: DaemonTurnBillingBlock,
  waitsFor: DaemonTurnBillingWait = 'reply',
  againHelps = false,
): string => {
  const { message, again } = WAITS[waitsFor];
  const shown = SHOWN[block](message);
  return againHelps ? `${shown} ${again}` : shown;
};

export function followUpBillingUnserved(
  block: DaemonTurnBillingBlock,
  waitsFor?: DaemonTurnBillingWait,
  againHelps?: boolean,
): CanopyOperationError {
  return new CanopyOperationError({
    kind: 'capability_unavailable',
    message: followUpBillingShown(block, waitsFor, againHelps),
    details: { reason: CORE_CHAT_FOLLOW_UP_BILLING_UNSERVED, billing: block },
    retry: { kind: 'never' },
  });
}
