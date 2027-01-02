import { z } from 'zod';
import {
  SlackMessageSendParamsSchema,
  type SLACK_MESSAGE_SEND_ERROR_CODES,
  type SlackMessageSendResult,
  type SlackMessageWorkspace,
} from '@canopy/protocol/canopy-core';

export const SLACK_MESSAGE_ACTION_TYPES = ['slack.send_message'] as const;

const send = SlackMessageSendParamsSchema.shape;

export const slackMessageActionSchema = z.discriminatedUnion('type', [
  z.strictObject({
    type: z.literal('slack.send_message'),
    workspace: send.workspace,
    channel: send.channel,
    threadTs: send.threadTs,
    text: send.text,
  }),
]);

export type SlackMessageAction = z.output<typeof slackMessageActionSchema>;

export type AgentSlackMessageRequest = Omit<SlackMessageAction, 'type'>;

export type SlackMessageRefusal =
  | keyof typeof SLACK_MESSAGE_SEND_ERROR_CODES
  | 'signedOut'
  | 'unavailable';

export type SlackMessageOutcome =
  | ({ readonly status: 'sent' } & SlackMessageSendResult)
  | {
      readonly status: 'refused';
      readonly reason: SlackMessageRefusal;
      readonly workspaces?: readonly SlackMessageWorkspace[];
      readonly retryAfterMs?: number;
    };
