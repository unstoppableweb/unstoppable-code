import type { ApprovalMode } from '@canopy/desktop-shared/types';
import {
  WORKER_AGENT_HOST_REQUEST_INPUT_HISTORY_REVISION,
  type WorkerAgentTurnSteerResult,
  type WorkerAgentHostActionRequest,
  WorkerAgentHostActionRequestSchema,
} from '@canopy/protocol/canopy-core';
import {
  readChatInputDeliveryFailure,
  type ChatInputDeliveryEvent,
  type ChatSteeringCapabilities,
} from '@canopy/protocol/remote-control/shell/input-delivery';
import { z } from 'zod';
import type { ProviderEventIngestResult } from '@canopy/core-runtime/node/chat/state/services/provider-event-admission';
import type {
  MainHostedTurnTarget,
  MainHostedProviderFrame,
} from './daemon-chat-provider-event-route';
import { refused } from './daemon-chat-main-hosted-bridge';
import {
  claimedInputs,
  held,
  type MainHostedInputs,
  type RecordSteeredInput,
} from './daemon-chat-main-hosted-inputs';
import {
  type MainHostedOfferAnswer,
  MAIN_HOSTED_OFFER,
  declinedAnswer,
} from './daemon-chat-main-hosted-offer-wire';

export {
  MainHostedStopUnconfirmedError,
  answerStopInTime,
} from './main-hosted-stop-answer';
export { MainHostedInputs } from './daemon-chat-main-hosted-inputs';

export type MainHostedInputRequest = Exclude<
  Extract<
    WorkerAgentHostActionRequest,
    { kind: `chatTurn.mainHosted.${string}` }
  >,
  { kind: 'chatTurn.mainHosted.history' }
>;

function isMainHostedInput(
  request: WorkerAgentHostActionRequest,
): request is MainHostedInputRequest {
  return (
    request.kind.startsWith('chatTurn.mainHosted.') &&
    request.kind !== 'chatTurn.mainHosted.history'
  );
}

type InputAnswer = { turnRunId: string } & (
  | {
      status: 'chatTurn.mainHosted.capabilities';
      capabilities: ChatSteeringCapabilities | null;
      target?: ReturnType<MainHostedInputs['steeringTarget']>;
    }
  | { status: 'chatTurn.mainHosted.steer'; result: WorkerAgentTurnSteerResult }
  | { status: 'chatTurn.mainHosted.stop'; stopped: boolean }
);

export async function mainHostedRunAdmits(
  turnRunId: string,
  messageId: string,
  mode: ApprovalMode,
  steers: boolean,
): Promise<boolean> {
  return (await held.get(turnRunId)?.admits(messageId, mode, steers)) ?? true;
}

export async function answerMainHostedInput(
  raw: unknown,
  signal: AbortSignal,
  revision = 1,
  record?: RecordSteeredInput,
): Promise<InputAnswer | MainHostedOfferAnswer> {
  const request = WorkerAgentHostActionRequestSchema.parse(raw);
  signal.throwIfAborted();
  if (!isMainHostedInput(request))
    throw new Error('Not a main-hosted request.');
  if (request.kind === MAIN_HOSTED_OFFER) {
    const refusal = refused('runs_in_core');
    if (!request.chat) throw refusal;
    return {
      status: request.kind,
      offerId: request.offerId,
      ...declinedAnswer(refusal, revision),
    };
  }
  const { kind: status, turnRunId } = request;
  const inputs = held.get(turnRunId);
  if (status === 'chatTurn.mainHosted.capabilities') {
    const capabilities = inputs ? inputs.capabilities() : null;
    const target =
      capabilities &&
      revision >= WORKER_AGENT_HOST_REQUEST_INPUT_HISTORY_REVISION
        ? inputs?.steeringTarget()
        : undefined;
    return { status, turnRunId, capabilities, ...(target && { target }) };
  }
  if (status === 'chatTurn.mainHosted.stop') {
    const stopping = inputs?.stop();
    void stopping?.catch(() => undefined);
    const { stopAskedWakeRun } = await import('../lib/hosted-wake-turn');
    const askedStopped = await stopAskedWakeRun(
      turnRunId,
      inputs !== undefined,
    );
    const late =
      inputs || askedStopped
        ? undefined
        : (await claimedInputs(turnRunId, signal))?.stop();
    return {
      status,
      turnRunId,
      stopped: ((await (stopping ?? late)) ?? false) || askedStopped,
    };
  }
  if (!inputs || request.params.turnRunId !== turnRunId)
    throw new Error('No matching main-hosted turn.');
  return {
    status,
    turnRunId,
    result: await inputs.steer(request.params, signal, request.input, record),
  };
}

const deliveryId = z.string().min(1).max(512);
const delivery = z.object({
  type: z.literal('canopy_input_delivery'),
  provider: z.enum(['claude', 'codex']),
  generation: deliveryId,
  attemptId: deliveryId,
  phase: z.enum(['accepted', 'picked-up', 'withdrawn', 'completed', 'unknown']),
  providerTurnId: deliveryId.optional(),
  itemId: deliveryId.optional(),
  startsTurn: z.boolean().optional(),
  userMessageId: deliveryId.optional(),
  turnRootAccepted: z.boolean().optional(),
  failure: z.unknown().optional(),
});

export function isMainHostedDelivery(data: unknown): boolean {
  return delivery.safeParse(data).success;
}

export type ObserveMainHostedInput = (params: {
  scope: { projectId: string; worktreeId: string };
  chatId: string;
  turnRunId: string;
  mutationId: string;
  event: ChatInputDeliveryEvent;
  _meta: { idempotencyKey: string };
}) => Promise<{
  observed: boolean;
  pickup?: ProviderEventIngestResult['pickup'];
}>;

export async function observeMainHostedInput(
  observe: ObserveMainHostedInput,
  target: MainHostedTurnTarget,
  turnRunId: string,
  frame: MainHostedProviderFrame,
): Promise<ProviderEventIngestResult> {
  const { failure: raw, ...fields } = delivery.parse(frame.data);
  const failure =
    fields.phase === 'unknown' && readChatInputDeliveryFailure(raw);
  const params = {
    scope: { projectId: target.projectId, worktreeId: target.worktreeId },
    chatId: target.chatId,
    turnRunId,
    mutationId: frame.mutationId,
    event: { ...fields, ...(failure && { failure }) },
    _meta: { idempotencyKey: frame.mutationId },
  };
  const { observed, pickup } = await observe(params);
  const shown =
    fields.phase === 'picked-up'
      ? held.get(turnRunId)?.takePickedUp(fields.attemptId)
      : undefined;
  if (shown)
    shown.record(
      target,
      fields.provider,
      shown,
      fields.startsTurn === true && pickup !== 'rejected',
    );
  return {
    outcome: observed ? 'applied' : 'not-applied',
    ...(fields.phase === 'picked-up' &&
      fields.startsTurn && { pickup: pickup ?? 'rejected' }),
  };
}
