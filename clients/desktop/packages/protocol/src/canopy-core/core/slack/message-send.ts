import { z } from 'zod';
import { CanopyRequestMetadataSchema } from '../../common';
import {
  defineCanopyInstruction,
  defineCanopyInstructionRegistry,
} from '../../definitions';
import type { CanopyErrorKind } from '../../errors';
import { BotIdSchema } from '../bots/record';
import { keyedOperationErrorSchema } from '../shared';

export const SLACK_MESSAGE_SEND_GRANT = 'core.slack.message.write';

export const SLACK_MESSAGE_SEND_PATH = '/api/v1/slack/messages';

export const SLACK_MESSAGE_TEXT_MAX = 8_000;

export const SLACK_MESSAGE_THREAD_TS_PATTERN = /^\d{1,12}\.\d{1,9}$/;

export const SLACK_MESSAGE_SEND_ERROR_CODES = {
  notLinked: 'core.slack.message.notLinked',
  connectionPaused: 'core.slack.message.connectionPaused',
  connectionEnded: 'core.slack.message.connectionEnded',
  workspaceRequired: 'core.slack.message.workspaceRequired',
  workspaceUnknown: 'core.slack.message.workspaceUnknown',
  workspaceElsewhere: 'core.slack.message.workspaceElsewhere',
  notInstalled: 'core.slack.message.notInstalled',
  reinstallRequired: 'core.slack.message.reinstallRequired',
  channelUnavailable: 'core.slack.message.channelUnavailable',
  appNotInChannel: 'core.slack.message.appNotInChannel',
  channelArchived: 'core.slack.message.channelArchived',
  directMessage: 'core.slack.message.directMessage',
  threadNotFound: 'core.slack.message.threadNotFound',
  postRefused: 'core.slack.message.postRefused',
  emptyText: 'core.slack.message.emptyText',
  rateLimited: 'core.slack.message.rateLimited',
  deliveryUnknown: 'core.slack.message.deliveryUnknown',
  keyReused: 'core.slack.message.keyReused',
} as const;
export type SlackMessageSendErrorCode =
  (typeof SLACK_MESSAGE_SEND_ERROR_CODES)[keyof typeof SLACK_MESSAGE_SEND_ERROR_CODES];

const C = SLACK_MESSAGE_SEND_ERROR_CODES;

export const SLACK_MESSAGE_SEND_ERROR_KINDS = {
  [C.notLinked]: 'failed_precondition',
  [C.connectionPaused]: 'failed_precondition',
  [C.connectionEnded]: 'failed_precondition',
  [C.workspaceRequired]: 'invalid_argument',
  [C.workspaceUnknown]: 'invalid_argument',
  [C.workspaceElsewhere]: 'capability_unavailable',
  [C.notInstalled]: 'failed_precondition',
  [C.reinstallRequired]: 'failed_precondition',
  [C.channelUnavailable]: 'not_found',
  [C.appNotInChannel]: 'failed_precondition',
  [C.channelArchived]: 'failed_precondition',
  [C.directMessage]: 'invalid_argument',
  [C.threadNotFound]: 'not_found',
  [C.postRefused]: 'failed_precondition',
  [C.emptyText]: 'invalid_argument',
  [C.rateLimited]: 'resource_exhausted',
  [C.deliveryUnknown]: 'unavailable',
  [C.keyReused]: 'conflict',
} as const satisfies Record<SlackMessageSendErrorCode, CanopyErrorKind>;

export const SlackMessageAgentSchema = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('agent') }),
  z.strictObject({
    kind: z.literal('bot'),
    botId: BotIdSchema,
    name: z.string().min(1).max(256),
    imageUrl: z.string().max(2_048).optional(),
  }),
]);
export type SlackMessageAgent = z.output<typeof SlackMessageAgentSchema>;

export const SlackMessageSourceSchema = z.strictObject({
  projectId: z.string().min(1).max(256),
  worktreeId: z.string().min(1).max(256),
  chatId: z.string().min(1).max(64),
});
export type SlackMessageSource = z.output<typeof SlackMessageSourceSchema>;

export const SlackMessageSendParamsSchema = z.strictObject({
  workspace: z.string().trim().min(1).max(120).optional(),
  channel: z.string().trim().min(1).max(120),
  threadTs: z.string().regex(SLACK_MESSAGE_THREAD_TS_PATTERN).optional(),
  text: z.string().min(1).max(SLACK_MESSAGE_TEXT_MAX),
  agent: SlackMessageAgentSchema,
  source: SlackMessageSourceSchema,
  _meta: CanopyRequestMetadataSchema.extend({
    idempotencyKey: z.string().min(1).max(512),
  }),
});
export type SlackMessageSendParams = z.output<
  typeof SlackMessageSendParamsSchema
>;

export const SlackMessageWorkspaceSchema = z.strictObject({
  id: z.string().min(1).max(32),
  name: z.string().max(120),
});
export type SlackMessageWorkspace = z.output<
  typeof SlackMessageWorkspaceSchema
>;

export const SlackMessageWorkspaceChoicesSchema = z.object({
  workspaces: z.array(SlackMessageWorkspaceSchema).min(1).max(50),
});

export const SlackMessageSendResultSchema = z.strictObject({
  workspaceId: z.string().min(1).max(32),
  channelId: z.string().min(1).max(32),
  messageTs: z.string().regex(SLACK_MESSAGE_THREAD_TS_PATTERN),
  threadTs: z.string().regex(SLACK_MESSAGE_THREAD_TS_PATTERN),
  replayed: z.boolean(),
});
export type SlackMessageSendResult = z.output<
  typeof SlackMessageSendResultSchema
>;

export const CORE_SLACK_MESSAGE_INSTRUCTIONS = defineCanopyInstructionRegistry(
  'core',
  {
    'core.slack.message.send': defineCanopyInstruction({
      plane: 'core',
      domain: 'slack',
      version: 1,
      placement: 'core-only',
      idempotency: 'keyed',
      requiredGrants: [SLACK_MESSAGE_SEND_GRANT],
      error: keyedOperationErrorSchema([
        C.notLinked,
        C.connectionPaused,
        C.connectionEnded,
        C.workspaceRequired,
        C.workspaceUnknown,
        C.workspaceElsewhere,
        C.notInstalled,
        C.reinstallRequired,
        C.channelUnavailable,
        C.appNotInChannel,
        C.channelArchived,
        C.directMessage,
        C.threadNotFound,
        C.postRefused,
        C.emptyText,
        C.rateLimited,
        C.deliveryUnknown,
        C.keyReused,
      ]),
      params: SlackMessageSendParamsSchema,
      result: SlackMessageSendResultSchema,
    }),
  },
);
