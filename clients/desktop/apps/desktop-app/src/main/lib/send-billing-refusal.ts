import type { ChatModel } from '@canopy/desktop-shared/types';
import {
  judgeConcreteModelBilling,
  type ConcreteModelCreditsRefusal,
  type LaneCredentialScope,
} from './default-model-lane-resolver';

export const NO_BILLING_SOURCE_SEND_MESSAGE =
  'No model is available to send this message. Add a billing source, then try again.';

export class SendCreditsRefusedError extends Error {
  readonly credits: ConcreteModelCreditsRefusal;

  constructor(message: string, credits: ConcreteModelCreditsRefusal) {
    super(message);
    this.name = 'SendCreditsRefusedError';
    this.credits = credits;
  }
}

const RECENT_REFUSALS_MAX = 64;
const RECENT_REFUSAL_TTL_MS = 10 * 60_000;
const recentRefusals = new Map<
  string,
  { credits: ConcreteModelCreditsRefusal; at: number }
>();

export function noteSendCreditsRefusal(
  userMessageId: string,
  credits: ConcreteModelCreditsRefusal,
  now = Date.now(),
): void {
  recentRefusals.delete(userMessageId);
  recentRefusals.set(userMessageId, { credits, at: now });
  for (const [key, entry] of recentRefusals)
    if (
      recentRefusals.size > RECENT_REFUSALS_MAX ||
      now - entry.at > RECENT_REFUSAL_TTL_MS
    )
      recentRefusals.delete(key);
    else break;
}

export function takeSendCreditsRefusal(
  userMessageId: string,
  now = Date.now(),
): ConcreteModelCreditsRefusal | undefined {
  const entry = recentRefusals.get(userMessageId);
  recentRefusals.delete(userMessageId);
  return entry === undefined || now - entry.at > RECENT_REFUSAL_TTL_MS
    ? undefined
    : entry.credits;
}

export async function resolveSendBillingRefusal(input: {
  concreteModel?: ChatModel;
  credentialScope: LaneCredentialScope;
}): Promise<Error | null> {
  if (input.concreteModel === undefined) return null;
  const judged = await judgeConcreteModelBilling(
    input.concreteModel,
    input.credentialScope,
  );
  if (judged.verdict === 'dispatchable') return null;
  return judged.credits === undefined
    ? new Error(NO_BILLING_SOURCE_SEND_MESSAGE)
    : new SendCreditsRefusedError(
        NO_BILLING_SOURCE_SEND_MESSAGE,
        judged.credits,
      );
}
