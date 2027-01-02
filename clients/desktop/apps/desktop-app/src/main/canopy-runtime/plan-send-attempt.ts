import { AsyncLocalStorage } from 'node:async_hooks';
import { isDeepStrictEqual } from 'node:util';
import { CanopyOperationError } from '@canopy/core-runtime/runtime/errors';
import type {
  CanopyInstructionParams,
  CanopyInstructionResult,
} from '@canopy/protocol/canopy-core';

type SendParams = CanopyInstructionParams<'core.chat.message.send'>;
type SendResult = CanopyInstructionResult<'core.chat.message.send'>;
export type PlanSendFacts = Pick<
  SendParams,
  'planReviewApproval' | 'trackedPlanImplementation'
>;

export class PlanSendAttempt {
  answer: SendResult | undefined;
  started = false;
  withdrawn = false;

  constructor(
    readonly messageId: string,
    readonly facts: PlanSendFacts,
    readonly fromFullWindow = false,
  ) {}

  answered(sent: SendResult): void {
    this.answer = sent;
  }

  names(params: SendParams): boolean {
    return (
      params.messageId === this.messageId &&
      isDeepStrictEqual(
        params.planReviewApproval,
        this.facts.planReviewApproval,
      ) &&
      isDeepStrictEqual(
        params.trackedPlanImplementation,
        this.facts.trackedPlanImplementation,
      )
    );
  }
}

const current = new AsyncLocalStorage<PlanSendAttempt>();

export function runPlanSendAttempt<Result>(
  attempt: PlanSendAttempt,
  run: () => Promise<Result>,
): Promise<Result> {
  return current.run(attempt, run);
}

export function planSendAttemptOf(
  messageId: string,
): PlanSendAttempt | undefined {
  const attempt = current.getStore();
  return attempt?.messageId === messageId ? attempt : undefined;
}

export async function planStartsFromFullWindow(
  messageId: string,
  bridge: { readonly bridgeId: number } | undefined,
): Promise<boolean> {
  const attempt = planSendAttemptOf(messageId);
  if (
    !bridge ||
    attempt?.fromFullWindow !== true ||
    attempt.facts.trackedPlanImplementation === undefined
  )
    return false;
  const { remoteBridgeIsFullControl } =
    await import('../remote-control/host/bridge-window');
  return remoteBridgeIsFullControl({ id: bridge.bridgeId });
}

export function planSendFromCaller(): CanopyOperationError {
  return new CanopyOperationError({
    kind: 'capability_unavailable',
    message: 'A plan is approved only by a person in the desktop app.',
    details: { reason: 'plan_sender_unverifiable' },
    retry: { kind: 'never' },
  });
}
