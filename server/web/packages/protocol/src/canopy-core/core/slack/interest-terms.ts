import { z } from 'zod';
import {
  defineCanopyInstruction,
  defineCanopyInstructionRegistry,
  defineCanopyQuery,
  defineCanopyQueryRegistry,
} from '../../definitions';
import { BotIdSchema } from '../bots/record';
import {
  CanopyErrorPayloadSchema,
  CanopyQueryRetryDirectiveSchema,
} from '../shared';
import {
  SLACK_INTEREST_PROFILE_MAX_TERMS,
  SLACK_INTEREST_TERM_KINDS,
  SLACK_INTEREST_TERM_MAX_LENGTH,
} from './interest-profile';

export const CORE_SLACK_INTEREST_TERMS_GRANTS = {
  read: 'core.slack.interestTerms.read',
  write: 'core.slack.interestTerms.write',
} as const;

export const CORE_SLACK_INTEREST_TERM_ORIGINS = [
  'project',
  'repo',
  'pullRequest',
  'issue',
  'botName',
  'botDescription',
] as const;
export type CoreSlackInterestTermOrigin =
  (typeof CORE_SLACK_INTEREST_TERM_ORIGINS)[number];

export const CoreSlackInterestAgentSchema = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('orchestrator') }),
  z.strictObject({ kind: z.literal('bot'), botId: BotIdSchema }),
]);
export type CoreSlackInterestAgent = z.output<
  typeof CoreSlackInterestAgentSchema
>;

export const CoreSlackInterestListedTermSchema = z.strictObject({
  text: z.string().min(1).max(SLACK_INTEREST_TERM_MAX_LENGTH),
  kind: z.enum(SLACK_INTEREST_TERM_KINDS),
  origin: z.enum(CORE_SLACK_INTEREST_TERM_ORIGINS),
});
export type CoreSlackInterestListedTerm = z.output<
  typeof CoreSlackInterestListedTermSchema
>;

export const CoreSlackInterestLocalTermSchema = z.strictObject({
  text: z.string().min(1).max(SLACK_INTEREST_TERM_MAX_LENGTH),
  kind: z.enum(SLACK_INTEREST_TERM_KINDS),
  origin: z.enum(CORE_SLACK_INTEREST_TERM_ORIGINS),
  source: CoreSlackInterestAgentSchema,
});
export type CoreSlackInterestLocalTerm = z.output<
  typeof CoreSlackInterestLocalTermSchema
>;

export const CoreSlackInterestTermsListParamsSchema = z.strictObject({
  agent: CoreSlackInterestAgentSchema,
});
export type CoreSlackInterestTermsListParams = z.output<
  typeof CoreSlackInterestTermsListParamsSchema
>;

export const CoreSlackInterestTermsListResultSchema = z.discriminatedUnion(
  'state',
  [
    z.strictObject({
      state: z.literal('off'),
      offered: z.boolean().optional(),
    }),
    z.strictObject({ state: z.literal('unreadable') }),
    z.strictObject({
      state: z.literal('terms'),
      terms: z
        .array(CoreSlackInterestListedTermSchema)
        .max(SLACK_INTEREST_PROFILE_MAX_TERMS),
    }),
  ],
);
export type CoreSlackInterestTermsListResult = z.output<
  typeof CoreSlackInterestTermsListResultSchema
>;

export const CoreSlackInterestTermsRemoveParamsSchema = z.strictObject({
  agent: CoreSlackInterestAgentSchema,
  text: z.string().min(1).max(SLACK_INTEREST_TERM_MAX_LENGTH),
});
export type CoreSlackInterestTermsRemoveParams = z.output<
  typeof CoreSlackInterestTermsRemoveParamsSchema
>;

export const CoreSlackInterestTermsRemoveResultSchema = z.strictObject({
  outcome: z.enum(['removed', 'notFound', 'off', 'refused']),
});
export type CoreSlackInterestTermsRemoveResult = z.output<
  typeof CoreSlackInterestTermsRemoveResultSchema
>;

export const CoreSlackInterestTermsCurrentResultSchema = z.strictObject({
  listening: z.boolean(),
  terms: z
    .array(CoreSlackInterestLocalTermSchema)
    .max(SLACK_INTEREST_PROFILE_MAX_TERMS)
    .nullable(),
});
export type CoreSlackInterestTermsCurrentResult = z.output<
  typeof CoreSlackInterestTermsCurrentResultSchema
>;

const CoreSlackInterestTermsErrorSchema = CanopyErrorPayloadSchema.omit({
  code: true,
}).extend({
  retry: CanopyQueryRetryDirectiveSchema,
});

const common = {
  plane: 'core',
  domain: 'slack',
  version: 1,
  placement: 'core-only',
  idempotency: 'inherent',
  error: CoreSlackInterestTermsErrorSchema,
} as const;

export const CORE_SLACK_INTEREST_TERMS_QUERY_DEFINITIONS =
  defineCanopyQueryRegistry('core', {
    'core.slack.interestTerms.list': defineCanopyQuery({
      ...common,
      requiredGrants: [CORE_SLACK_INTEREST_TERMS_GRANTS.read],
      params: CoreSlackInterestTermsListParamsSchema,
      result: CoreSlackInterestTermsListResultSchema,
    }),
    'core.slack.interestTerms.current': defineCanopyQuery({
      ...common,
      requiredGrants: [CORE_SLACK_INTEREST_TERMS_GRANTS.read],
      params: z.strictObject({}),
      result: CoreSlackInterestTermsCurrentResultSchema,
    }),
  });

export const CORE_SLACK_INTEREST_TERMS_INSTRUCTION_DEFINITIONS =
  defineCanopyInstructionRegistry('core', {
    'core.slack.interestTerms.remove': defineCanopyInstruction({
      ...common,
      requiredGrants: [CORE_SLACK_INTEREST_TERMS_GRANTS.write],
      params: CoreSlackInterestTermsRemoveParamsSchema,
      result: CoreSlackInterestTermsRemoveResultSchema,
    }),
  });
