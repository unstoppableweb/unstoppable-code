import type { DefaultModelLaneResolution } from '@canopy/desktop-shared/lib/default-model-lane';
import type { ChatModel } from '@canopy/desktop-shared/types';
import {
  judgeConcreteModelBilling,
  type ConcreteModelCreditsRefusal,
  type LaneCredentialScope,
} from './default-model-lane-resolver';

/** The send refusal for a billing dead end. */
export const NO_BILLING_SOURCE_SEND_MESSAGE =
  'No model is available to send this message. Add a billing source, then try again.';

/** The send refusal when organization policy allows no runnable model. */
export const NO_POLICY_ALLOWED_MODEL_SEND_MESSAGE =
  'Your organization policy allows no model that can run this message.';

type NoDispatchableModelMissing = Extract<
  DefaultModelLaneResolution,
  { outcome: 'no-dispatchable-model' }
>['missing'];

/** The send refusal for a default-lane `no-dispatchable-model` outcome. */
export function noDispatchableModelSendMessage(
  missing: NoDispatchableModelMissing,
): string {
  return missing === 'policy-allowance'
    ? NO_POLICY_ALLOWED_MODEL_SEND_MESSAGE
    : NO_BILLING_SOURCE_SEND_MESSAGE;
}

/**
 * CAN-5727: a send refused before its turn started because its AI Credits
 * ran out, with the wallet the credits read judged. A workflow's send step
 * reports it as a credits refusal, so its schedule waits for credits.
 */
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

/**
 * CAN-5727: notes that the send of `userMessageId` was refused for credits.
 * The send can reach the preflight through layers that turn the typed error
 * into a plain refusal (a chat command dispatch, a new chat's first message),
 * so the workflow step that chose the message's ID reads it back here.
 */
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

/** The credits refusal noted for `userMessageId`'s send, once. */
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

/**
 * The billing refusal a send gets before its turn starts, as the error to
 * throw, or `null` to let it through. Shared by the worktree, cowork and Portal send paths so they refuse
 * the same dead ends with the same words.
 *
 * `noDispatchableModel` is a default-lane resolution the caller already has;
 * this never resolves the implicit default itself. Otherwise a `concreteModel`
 * is judged by {@link resolveConcreteModelDispatchability}, which fails open:
 * a model outside the registry (including a non-concrete selection such as
 * Auto, whose runtime model is only known at dispatch) or an unsettled probe
 * gets `null`, and dispatch gives the specific error.
 */
export async function resolveSendBillingRefusal(input: {
  concreteModel?: ChatModel;
  noDispatchableModel?: { missing: NoDispatchableModelMissing };
  credentialScope: LaneCredentialScope;
}): Promise<Error | null> {
  if (input.noDispatchableModel) {
    return new Error(
      noDispatchableModelSendMessage(input.noDispatchableModel.missing),
    );
  }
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
