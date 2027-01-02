import { z } from 'zod';
import type {
  SlackMessageOutcome,
  SlackMessageRefusal,
} from '@canopy/agent-actions';
import {
  CanopyErrorPayloadSchema,
  SLACK_MESSAGE_SEND_ERROR_CODES,
  SLACK_MESSAGE_SEND_PATH,
  SlackMessageSendResultSchema,
  SlackMessageWorkspaceChoicesSchema,
  type CanopyErrorPayload,
  type SlackMessageSendParams,
} from '@canopy/protocol/canopy-core';
import { logMainProcessWarn } from '../lib/main-process-logging';
import {
  requestCanopyCloudRaw,
  type CanopyCloudCredentialContext,
  type CanopyCloudRawResponse,
} from './client';

const TIMEOUT_MS = 65_000;
const MAX_RESPONSE_BYTES = 64 * 1024;

const AnswerSchema = z.object({ result: SlackMessageSendResultSchema });
const RefusalSchema = z.object({ error: CanopyErrorPayloadSchema });

const REASONS: ReadonlyMap<string, SlackMessageRefusal> = new Map(
  (
    [
      'notLinked',
      'connectionPaused',
      'connectionEnded',
      'workspaceRequired',
      'workspaceUnknown',
      'workspaceElsewhere',
      'notInstalled',
      'reinstallRequired',
      'channelUnavailable',
      'appNotInChannel',
      'channelArchived',
      'directMessage',
      'threadNotFound',
      'postRefused',
      'emptyText',
      'rateLimited',
      'deliveryUnknown',
      'keyReused',
    ] as const satisfies readonly (keyof typeof SLACK_MESSAGE_SEND_ERROR_CODES)[]
  ).map((reason) => [SLACK_MESSAGE_SEND_ERROR_CODES[reason], reason]),
);

const UNKNOWN: SlackMessageOutcome = {
  status: 'refused',
  reason: 'deliveryUnknown',
};

function parseJson(text: string | null): unknown {
  if (text === null) return undefined;
  try {
    const value: unknown = JSON.parse(text);
    return value;
  } catch {
    return undefined;
  }
}

function refusalOf(error: CanopyErrorPayload): SlackMessageOutcome {
  const retryAfterMs =
    'delayMs' in error.retry ? error.retry.delayMs : undefined;
  const delay = retryAfterMs === undefined ? {} : { retryAfterMs };
  if (error.kind === 'unauthenticated')
    return { status: 'refused', reason: 'signedOut' };
  const reason = error.code === undefined ? undefined : REASONS.get(error.code);
  if (reason === undefined)
    return { status: 'refused', reason: 'unavailable', ...delay };
  const choices = SlackMessageWorkspaceChoicesSchema.safeParse(error.details);
  return {
    status: 'refused',
    reason,
    ...(choices.success ? { workspaces: choices.data.workspaces } : {}),
    ...delay,
  };
}

function outcomeOf(response: CanopyCloudRawResponse): SlackMessageOutcome {
  const body = parseJson(response.text);
  const answer = AnswerSchema.safeParse(body);
  if (answer.success) return { status: 'sent', ...answer.data.result };
  const refusal = RefusalSchema.safeParse(body);
  if (refusal.success) return refusalOf(refusal.data.error);
  if (response.status === 401)
    return { status: 'refused', reason: 'signedOut' };
  if (response.status === 404)
    return { status: 'refused', reason: 'unavailable' };
  return UNKNOWN;
}

export type SlackMessageTransport = typeof requestCanopyCloudRaw;

export async function sendSlackMessage(
  params: SlackMessageSendParams,
  credentialContext: CanopyCloudCredentialContext,
  signal?: AbortSignal,
  transport: SlackMessageTransport = requestCanopyCloudRaw,
): Promise<SlackMessageOutcome> {
  const attempt = async (): Promise<SlackMessageOutcome> => {
    try {
      return outcomeOf(
        await transport(SLACK_MESSAGE_SEND_PATH, {
          method: 'POST',
          headers: {
            Accept: 'application/json',
            'Content-Type': 'application/json',
          },
          body: JSON.stringify(params),
          timeoutMs: TIMEOUT_MS,
          maxResponseBytes: MAX_RESPONSE_BYTES,
          credentialContext,
        }),
      );
    } catch (error) {
      logMainProcessWarn('[slack] A message request got no answer', {
        error: error instanceof Error ? error.name : 'unknown',
      });
      return UNKNOWN;
    }
  };
  const first = await attempt();
  if (first !== UNKNOWN || signal?.aborted) return first;
  const second = await attempt();
  return second.status === 'sent' ? second : UNKNOWN;
}
