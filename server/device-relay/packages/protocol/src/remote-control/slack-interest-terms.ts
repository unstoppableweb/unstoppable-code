import { z } from 'zod';

import { BotIdSchema } from '../canopy-core/core/bots/record';
import {
  SLACK_INTEREST_PROFILE_MAX_TERMS,
  SLACK_INTEREST_TERM_KINDS,
  SLACK_INTEREST_TERM_MAX_LENGTH,
} from '../canopy-core/core/slack/interest-profile';

export const SlackInterestAgentSchema = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('orchestrator') }),
  z.strictObject({ kind: z.literal('bot'), botId: BotIdSchema }),
]);
export type SlackInterestAgent = z.output<typeof SlackInterestAgentSchema>;

export const SLACK_INTEREST_TERM_ORIGINS = [
  'project',
  'repo',
  'pullRequest',
  'issue',
  'botName',
  'botDescription',
] as const;
export type SlackInterestTermOrigin =
  (typeof SLACK_INTEREST_TERM_ORIGINS)[number];

export const SlackInterestTermsListRequestSchema = z.strictObject({
  agent: SlackInterestAgentSchema,
});
export type SlackInterestTermsListRequest = z.output<
  typeof SlackInterestTermsListRequestSchema
>;

export const SlackInterestTermRemoveRequestSchema = z.strictObject({
  agent: SlackInterestAgentSchema,
  text: z.string().min(1).max(SLACK_INTEREST_TERM_MAX_LENGTH),
});
export type SlackInterestTermRemoveRequest = z.output<
  typeof SlackInterestTermRemoveRequestSchema
>;

export const SlackInterestListedTermSchema = z.object({
  text: z.string().min(1).max(SLACK_INTEREST_TERM_MAX_LENGTH),
  kind: z.enum(SLACK_INTEREST_TERM_KINDS),
  origin: z.enum(SLACK_INTEREST_TERM_ORIGINS),
});
export type SlackInterestListedTerm = z.output<
  typeof SlackInterestListedTermSchema
>;

export const SlackInterestTermsListReplySchema = z.discriminatedUnion('state', [
  z.object({ state: z.literal('off'), offered: z.boolean().optional() }),
  z.object({ state: z.literal('unreadable') }),
  z.object({
    state: z.literal('terms'),
    terms: z
      .array(SlackInterestListedTermSchema)
      .max(SLACK_INTEREST_PROFILE_MAX_TERMS),
  }),
]);
export type SlackInterestTermsListReply = z.output<
  typeof SlackInterestTermsListReplySchema
>;

export const SlackInterestTermRemoveReplySchema = z.object({
  outcome: z.enum(['removed', 'notFound', 'off', 'refused']),
});
export type SlackInterestTermRemoveReply = z.output<
  typeof SlackInterestTermRemoveReplySchema
>;
