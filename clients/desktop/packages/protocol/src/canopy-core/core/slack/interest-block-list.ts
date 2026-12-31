import { z } from 'zod';
import {
  defineCanopyInstruction,
  defineCanopyInstructionRegistry,
  defineCanopyQuery,
  defineCanopyQueryRegistry,
} from '../../definitions';
import { inherentOperationErrorSchema } from '../shared';
import { normalizeSlackInterestText } from './interest-profile';

export const CORE_SLACK_INTEREST_BLOCK_LIST_GRANTS = {
  read: 'core.slack.interestBlockList.read',
  write: 'core.slack.interestBlockList.write',
} as const;

export const SLACK_INTEREST_BLOCK_LIST_MAX = 10_000;

export const SLACK_INTEREST_BLOCK_LIST_STORED_KEY_MAX = 1_024;

export const SLACK_INTEREST_BLOCK_LIST_KEY_MAX = 32_768;

export const SlackInterestBlockListAgentSchema = z.string().min(1).max(256);

export function slackInterestBlockListKey(agent: string, text: string): string {
  return `${agent}\u0000${normalizeSlackInterestText(text)}`;
}

export const SlackInterestBlockListTextSchema = z.string().min(1).max(1_024);

export const SlackInterestBlockListFileSchema = z.object({
  version: z.number().int(),
  blocked: z.array(
    z.string().min(1).max(SLACK_INTEREST_BLOCK_LIST_STORED_KEY_MAX),
  ),
  removed: z
    .array(
      z.object({
        agent: SlackInterestBlockListAgentSchema,
        text: SlackInterestBlockListTextSchema,
      }),
    )
    .optional()
    .default([]),
});
export type SlackInterestBlockListFile = z.output<
  typeof SlackInterestBlockListFileSchema
>;

export const CoreSlackInterestBlockListReadResultSchema = z.discriminatedUnion(
  'state',
  [
    z.strictObject({
      state: z.literal('read'),
      keys: z
        .array(z.string().min(1).max(SLACK_INTEREST_BLOCK_LIST_KEY_MAX))
        .max(2 * SLACK_INTEREST_BLOCK_LIST_MAX),
    }),
    z.strictObject({ state: z.literal('unreadable') }),
  ],
);
export type CoreSlackInterestBlockListReadResult = z.output<
  typeof CoreSlackInterestBlockListReadResultSchema
>;

export const CoreSlackInterestBlockListAddParamsSchema = z.strictObject({
  agent: SlackInterestBlockListAgentSchema,
  text: SlackInterestBlockListTextSchema,
});
export type CoreSlackInterestBlockListAddParams = z.output<
  typeof CoreSlackInterestBlockListAddParamsSchema
>;

export const CoreSlackInterestBlockListAddResultSchema = z.strictObject({
  outcome: z.enum(['added', 'unchanged']),
});
export type CoreSlackInterestBlockListAddResult = z.output<
  typeof CoreSlackInterestBlockListAddResultSchema
>;

export const SLACK_INTEREST_BLOCK_LIST_ERROR_CODES = {
  newer: 'core.slack.interestBlockList.newer',
  unreadable: 'core.slack.interestBlockList.unreadable',
  full: 'core.slack.interestBlockList.full',
} as const;

const common = {
  plane: 'core',
  domain: 'slack',
  version: 1,
  placement: 'core-only',
  idempotency: 'inherent',
  error: inherentOperationErrorSchema([
    SLACK_INTEREST_BLOCK_LIST_ERROR_CODES.newer,
    SLACK_INTEREST_BLOCK_LIST_ERROR_CODES.unreadable,
    SLACK_INTEREST_BLOCK_LIST_ERROR_CODES.full,
  ]),
} as const;

export const CORE_SLACK_INTEREST_BLOCK_LIST_QUERY_DEFINITIONS =
  defineCanopyQueryRegistry('core', {
    'core.slack.interestBlockList.read': defineCanopyQuery({
      ...common,
      requiredGrants: [CORE_SLACK_INTEREST_BLOCK_LIST_GRANTS.read],
      params: z.strictObject({}),
      result: CoreSlackInterestBlockListReadResultSchema,
    }),
  });

export const CORE_SLACK_INTEREST_BLOCK_LIST_INSTRUCTION_DEFINITIONS =
  defineCanopyInstructionRegistry('core', {
    'core.slack.interestBlockList.add': defineCanopyInstruction({
      ...common,
      requiredGrants: [CORE_SLACK_INTEREST_BLOCK_LIST_GRANTS.write],
      params: CoreSlackInterestBlockListAddParamsSchema,
      result: CoreSlackInterestBlockListAddResultSchema,
    }),
  });
