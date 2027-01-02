import { randomUUID } from 'node:crypto';
import type { IpcMainInvokeEvent } from 'electron';
import { z } from 'zod';
import type {
  BotDecisionAnswerResponse,
  BotDecisionArtifactResponse,
  BotDecisionsListResponse,
} from '@canopy/desktop-shared/lib/bot-decision-inbox';
import { IPC_CHANNELS } from '@canopy/desktop-shared/types';
import { CanopyOperationError } from '@canopy/core-runtime';
import {
  BotDecisionAnswerSchema,
  BotDecisionIdSchema,
  BotDecisionsReadArtifactParamsSchema,
  BotIdSchema,
  type BotDecisionsAnswerParams,
  type BotDecisionsAnswerResult,
  type BotDecisionsListParams,
  type BotDecisionsListResult,
  type BotDecisionsReadArtifactParams,
  type BotDecisionsReadArtifactResult,
  type BotDecisionView,
} from '@canopy/protocol/canopy-core';
import {
  RemoteBotDecisionsAnswerRequestSchema,
  RemoteBotDecisionsListRequestSchema,
  RemoteBotDecisionsReadArtifactRequestSchema,
  type RemoteBotDecisionsAnswerReply,
  type RemoteBotDecisionsListReply,
  type RemoteBotDecisionsReadArtifactReply,
} from '@canopy/protocol/remote-control/bot-decisions';
import { logMainProcessWarn } from '../lib/main-process-logging';
import type { RemoteBridgeOwnerDevice } from '../remote-control/host/bridge-window';
import { registerIpcHandler } from './register';

interface SenderEvent {
  readonly sender: { readonly id: number };
}

export interface BotDecisionsHandlerDependencies<
  Event extends SenderEvent = IpcMainInvokeEvent,
> {
  readonly isTrustedSender: (event: Event) => boolean;
  readonly ownerDevice: (event: Event) => RemoteBridgeOwnerDevice | null;
  readonly isEnabled: () => boolean;
  readonly isPhoneEnabled: () => boolean;
  readonly list: (
    params: BotDecisionsListParams,
  ) => Promise<BotDecisionsListResult>;
  readonly answer: (
    params: BotDecisionsAnswerParams,
    canSend?: () => boolean,
  ) => Promise<BotDecisionsAnswerResult>;
  readonly readArtifact: (
    params: BotDecisionsReadArtifactParams,
  ) => Promise<BotDecisionsReadArtifactResult>;
}

const AnswerSchema = z.strictObject({
  botId: BotIdSchema,
  decisionId: BotDecisionIdSchema,
  expectedRevision: z.int().min(1),
  answer: BotDecisionAnswerSchema,
});

const REFUSALS = new Set([
  'revision_conflict',
  'decision_not_found',
  'not_open',
  'invalid_answer',
] as const);

function reasonOf(error: unknown): unknown {
  return error instanceof CanopyOperationError
    ? Reflect.get(Object(error.payload.details), 'reason')
    : undefined;
}

function refusalOf(
  error: unknown,
): Extract<BotDecisionAnswerResponse, { kind: 'refused' }>['reason'] | null {
  const reason = reasonOf(error);
  for (const known of REFUSALS) if (known === reason) return known;
  return null;
}

function phoneRefusalOf(
  error: unknown,
): ReturnType<typeof refusalOf> | 'request_key_reused' {
  const reason = reasonOf(error);
  if (reason === 'unknown_bot') return 'decision_not_found';
  return reason === 'invalid_change' ? 'request_key_reused' : refusalOf(error);
}

function outcomeUnknown(error: unknown): boolean {
  return (
    error instanceof CanopyOperationError &&
    Reflect.get(Object(error.payload.details), 'outcomeUnknown') === true
  );
}

function mayRetryWithSameKey(error: unknown): boolean {
  return (
    error instanceof CanopyOperationError &&
    error.payload.retry.kind === 'same_idempotency_key'
  );
}

function admit<Event extends SenderEvent>(
  dependencies: BotDecisionsHandlerDependencies<Event>,
  event: Event,
): RemoteBridgeOwnerDevice | null {
  if (dependencies.isTrustedSender(event)) return null;
  const device = dependencies.ownerDevice(event);
  if (device?.kind !== 'mobile')
    throw new Error(
      'Decisions answer only in this computer’s app window or on its owner’s paired phone.',
    );
  return device;
}

function artifactReply(
  result: BotDecisionsReadArtifactResult,
): Extract<BotDecisionArtifactResponse, { kind: 'ok' | 'unreadable' }> {
  return result.status === 'ok'
    ? { kind: 'ok', format: result.format, content: result.content }
    : { kind: 'unreadable', reason: result.reason };
}

function artifactFailure(
  error: unknown,
): Extract<
  BotDecisionArtifactResponse,
  { kind: 'unreadable' | 'unavailable' }
> {
  return refusalOf(error) === 'decision_not_found'
    ? { kind: 'unreadable', reason: 'not_found' }
    : { kind: 'unavailable' };
}

export function createBotDecisionsHandlers<
  Event extends SenderEvent = IpcMainInvokeEvent,
>(
  dependencies: BotDecisionsHandlerDependencies<Event>,
): {
  list(
    event: Event,
    request?: unknown,
  ): Promise<BotDecisionsListResponse | RemoteBotDecisionsListReply>;
  answer(
    event: Event,
    request: unknown,
  ): Promise<BotDecisionAnswerResponse | RemoteBotDecisionsAnswerReply>;
  readArtifact(
    event: Event,
    request: unknown,
  ): Promise<BotDecisionArtifactResponse | RemoteBotDecisionsReadArtifactReply>;
} {
  const phoneServed = (): boolean =>
    dependencies.isEnabled() && dependencies.isPhoneEnabled();

  async function currentDecision(
    botId: BotDecisionsAnswerParams['botId'],
    decisionId: BotDecisionsAnswerParams['decisionId'],
  ): Promise<BotDecisionView | null> {
    const { decisions } = await dependencies.list({ botId, status: 'all' });
    return (
      decisions.find((decision) => decision.decisionId === decisionId) ?? null
    );
  }

  async function listOnPhone(
    request: unknown,
  ): Promise<RemoteBotDecisionsListReply> {
    const parsed = RemoteBotDecisionsListRequestSchema.safeParse(request);
    if (!parsed.success) throw new Error('Invalid decisions request.');
    if (!phoneServed()) return { kind: 'off' };
    try {
      const { decisions } = await dependencies.list(parsed.data);
      return { kind: 'ok', decisions };
    } catch (error) {
      logMainProcessWarn('Could not list decisions for a phone', error);
      return { kind: 'unavailable' };
    }
  }

  async function answerFromPhone(
    device: RemoteBridgeOwnerDevice,
    request: unknown,
  ): Promise<RemoteBotDecisionsAnswerReply> {
    const parsed = RemoteBotDecisionsAnswerRequestSchema.safeParse(request);
    if (!parsed.success) throw new Error('Invalid decision answer.');
    if (!phoneServed()) return { kind: 'off' };
    const { botId, decisionId } = parsed.data;
    try {
      const result = await dependencies.answer(
        {
          ...parsed.data,
          requestKey: `bot-decision:person:${device.deviceId}:${parsed.data.requestKey}`,
          answeredFrom: 'paired_device',
        },
        () => device.holds() && phoneServed(),
      );
      return {
        kind: 'ok',
        decision: result.decision,
        delivery: result.delivery,
      };
    } catch (error) {
      if (reasonOf(error) === 'experiment_off')
        return { kind: phoneServed() ? 'unavailable' : 'off' };
      const reason = phoneRefusalOf(error);
      if (reason !== null)
        return {
          kind: 'refused',
          reason,
          decision: await currentDecision(botId, decisionId).catch(
            (failure: unknown) => {
              logMainProcessWarn(
                'Could not read the decision for a refused phone answer',
                failure,
              );
              return null;
            },
          ),
        };
      logMainProcessWarn('Could not confirm a phone answer', error);
      return outcomeUnknown(error) || mayRetryWithSameKey(error)
        ? { kind: 'outcome_unknown' }
        : { kind: 'unavailable' };
    }
  }

  async function readArtifactOnPhone(
    request: unknown,
  ): Promise<RemoteBotDecisionsReadArtifactReply> {
    const parsed =
      RemoteBotDecisionsReadArtifactRequestSchema.safeParse(request);
    if (!parsed.success) throw new Error('Invalid decision artifact.');
    if (!phoneServed()) return { kind: 'off' };
    try {
      return artifactReply(await dependencies.readArtifact(parsed.data));
    } catch (error) {
      if (phoneRefusalOf(error) === 'decision_not_found')
        return { kind: 'unreadable', reason: 'not_found' };
      logMainProcessWarn('Could not read a decision file for a phone', error);
      return { kind: 'unavailable' };
    }
  }

  return {
    async list(event, request) {
      if (admit(dependencies, event) !== null) return listOnPhone(request);
      if (!dependencies.isEnabled()) return { kind: 'unavailable' };
      try {
        const { decisions } = await dependencies.list({ status: 'all' });
        return { kind: 'ok', decisions };
      } catch {
        return { kind: 'unavailable' };
      }
    },
    async answer(event, request) {
      const device = admit(dependencies, event);
      if (device !== null) return answerFromPhone(device, request);
      const parsed = AnswerSchema.safeParse(request);
      if (!parsed.success) throw new Error('Invalid decision answer.');
      if (!dependencies.isEnabled()) return { kind: 'unavailable' };
      try {
        const result = await dependencies.answer({
          ...parsed.data,
          requestKey: `bot-decision:person:${randomUUID()}`,
          answeredFrom: 'this_computer',
        });
        return {
          kind: 'ok',
          decision: result.decision,
          delivery: result.delivery,
        };
      } catch (error) {
        const reason = refusalOf(error);
        if (reason !== null) return { kind: 'refused', reason };
        return outcomeUnknown(error)
          ? { kind: 'outcome_unknown' }
          : { kind: 'unavailable' };
      }
    },
    async readArtifact(event, request) {
      if (admit(dependencies, event) !== null)
        return readArtifactOnPhone(request);
      const parsed = BotDecisionsReadArtifactParamsSchema.safeParse(request);
      if (!parsed.success) throw new Error('Invalid decision artifact.');
      if (!dependencies.isEnabled()) return { kind: 'unavailable' };
      try {
        return artifactReply(await dependencies.readArtifact(parsed.data));
      } catch (error) {
        return artifactFailure(error);
      }
    },
  };
}

export function registerBotDecisionsHandlers(
  dependencies: BotDecisionsHandlerDependencies,
): void {
  const handlers = createBotDecisionsHandlers(dependencies);
  registerIpcHandler<
    [unknown],
    BotDecisionsListResponse | RemoteBotDecisionsListReply
  >(IPC_CHANNELS.botDecisionsList, (event, request) =>
    handlers.list(event, request),
  );
  registerIpcHandler<
    [unknown],
    BotDecisionAnswerResponse | RemoteBotDecisionsAnswerReply
  >(IPC_CHANNELS.botDecisionsAnswer, (event, request) =>
    handlers.answer(event, request),
  );
  registerIpcHandler<
    [unknown],
    BotDecisionArtifactResponse | RemoteBotDecisionsReadArtifactReply
  >(IPC_CHANNELS.botDecisionsReadArtifact, (event, request) =>
    handlers.readArtifact(event, request),
  );
}
