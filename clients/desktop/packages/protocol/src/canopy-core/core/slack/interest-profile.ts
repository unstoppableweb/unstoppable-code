import { z } from 'zod';
import {
  defineCanopyInstruction,
  defineCanopyInstructionRegistry,
} from '../../definitions';
import { inherentOperationErrorSchema } from '../shared';

export const SLACK_INTEREST_PROFILE_GRANT = 'core.slack.interestProfile';

export const SLACK_INTEREST_PROFILE_ERROR_CODES = {
  notLinked: 'core.slack.interestProfile.notLinked',
} as const;

export const SLACK_INTEREST_TERM_KINDS = ['id', 'name', 'phrase'] as const;
export type SlackInterestTermKind = (typeof SLACK_INTEREST_TERM_KINDS)[number];

export const SLACK_INTEREST_TERM_WEIGHTS: Readonly<
  Record<SlackInterestTermKind, number>
> = { id: 1, name: 0.6, phrase: 0.3 };

export const SLACK_INTEREST_CANDIDATE_MIN_SUM = 1;

export const SLACK_INTEREST_TRIAGE_MAX = 3;

export const SLACK_INTEREST_RELEVANCE_MIN_SCORE = 60;

export const SLACK_INTEREST_PROFILE_MAX_TERMS = 300;

export const SLACK_INTEREST_TERM_MAX_LENGTH = 200;

export const SLACK_INTEREST_PROFILE_TTL_MS = 3 * 24 * 60 * 60_000;

export function normalizeSlackInterestText(text: string): string {
  return text
    .normalize('NFKC')
    .toLowerCase()
    .replace(/(?<=[\p{L}\p{N}])#/gu, ' #')
    .replace(/[^\p{L}\p{N}#-]+/gu, ' ')
    .trim();
}

export const SlackInterestTermSchema = z.strictObject({
  text: z.string().min(1).max(SLACK_INTEREST_TERM_MAX_LENGTH),
  kind: z.enum(SLACK_INTEREST_TERM_KINDS),
});
export type SlackInterestTerm = z.output<typeof SlackInterestTermSchema>;

export const SlackInterestProfilePutParamsSchema = z.strictObject({
  terms: z.array(SlackInterestTermSchema).max(SLACK_INTEREST_PROFILE_MAX_TERMS),
});
export type SlackInterestProfilePutParams = z.output<
  typeof SlackInterestProfilePutParamsSchema
>;

export const SlackInterestProfilePutResultSchema = z.strictObject({
  stored: z.number().int().min(0).max(SLACK_INTEREST_PROFILE_MAX_TERMS),
  expiresAt: z.number().int().positive().nullable(),
});
export type SlackInterestProfilePutResult = z.output<
  typeof SlackInterestProfilePutResultSchema
>;

export const CORE_SLACK_INTEREST_PROFILE_INSTRUCTIONS =
  defineCanopyInstructionRegistry('core', {
    'core.slack.interestProfile.put': defineCanopyInstruction({
      plane: 'core',
      domain: 'slack',
      version: 1,
      placement: 'core-only',
      idempotency: 'inherent',
      requiredGrants: [SLACK_INTEREST_PROFILE_GRANT],
      error: inherentOperationErrorSchema([
        SLACK_INTEREST_PROFILE_ERROR_CODES.notLinked,
      ]),
      params: SlackInterestProfilePutParamsSchema,
      result: SlackInterestProfilePutResultSchema,
    }),
  });
