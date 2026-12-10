import { z } from 'zod';
import {
  defineCanopyInstruction,
  defineCanopyInstructionRegistry,
} from '../../definitions';
import { inherentOperationErrorSchema } from '../shared';

/**
 * `core.slack.interestProfile.put` (CAN-9803): a linked person's Slack
 * interest profile, the derived terms their computer says they work on,
 * stored by the web core so an untagged Slack post on one of those topics can
 * reach their agent. Terms are derived only (project and repo names, open
 * pull request numbers and titles, assigned issue identifiers and titles, Bot
 * names and descriptions), never chat text, file contents or memory. The
 * web core stores them encrypted with an expiry, so a computer that stops
 * refreshing drops out.
 *
 * The matching rule lives here, in one place, so it can be tuned.
 */

/** A desktop key only; browser and agent sessions never hold it. */
export const SLACK_INTEREST_PROFILE_GRANT = 'core.slack.interestProfile';

export const SLACK_INTEREST_PROFILE_ERROR_CODES = {
  /** The account has no active Slack link, so nothing is stored. */
  notLinked: 'core.slack.interestProfile.notLinked',
} as const;

/**
 * What a term is: an exact identifier (a pull request number such as
 * `#12544`, an issue identifier such as `CAN-9803`), a repo or project name,
 * or any other phrase (a title, a Bot's name or description).
 */
export const SLACK_INTEREST_TERM_KINDS = ['id', 'name', 'phrase'] as const;
export type SlackInterestTermKind = (typeof SLACK_INTEREST_TERM_KINDS)[number];

/** How much one matched term counts toward a person's match sum. */
export const SLACK_INTEREST_TERM_WEIGHTS: Readonly<
  Record<SlackInterestTermKind, number>
> = { id: 1, name: 0.6, phrase: 0.3 };

/** A person is a candidate when their matched terms sum to at least this. */
export const SLACK_INTEREST_CANDIDATE_MIN_SUM = 1;

/** The most candidates the web asks for a relevance score per post. */
export const SLACK_INTEREST_TRIAGE_MAX = 3;

/** A relevance score below this means "don't reply". */
export const SLACK_INTEREST_RELEVANCE_MIN_SCORE = 60;

/** The most terms one profile holds. */
export const SLACK_INTEREST_PROFILE_MAX_TERMS = 300;

/** The longest term. */
export const SLACK_INTEREST_TERM_MAX_LENGTH = 200;

/** How long a stored profile counts without a refresh; computers push daily. */
export const SLACK_INTEREST_PROFILE_TTL_MS = 3 * 24 * 60 * 60_000;

/**
 * The form terms and posts are compared in: lowercase, with every run of
 * characters other than letters, digits, `#` and `-` turned into one space,
 * and a `#` after a letter or digit starting a word of its own (`PR#12544`
 * reads as `pr #12544`). Trimmed.
 *
 * The desktop's block list compares removed terms in this form too. It keeps
 * each removal's raw text and normalizes it again when read (CAN-9847), so a
 * change here still blocks every earlier removal.
 */
export function normalizeSlackInterestText(text: string): string {
  return text
    .normalize('NFKC')
    .toLowerCase()
    .replace(/(?<=[\p{L}\p{N}])#/gu, ' #')
    .replace(/[^\p{L}\p{N}#-]+/gu, ' ')
    .trim();
}

/** A term whose normalized form is empty never matches; the web drops it. */
export const SlackInterestTermSchema = z.strictObject({
  text: z.string().min(1).max(SLACK_INTEREST_TERM_MAX_LENGTH),
  kind: z.enum(SLACK_INTEREST_TERM_KINDS),
});
export type SlackInterestTerm = z.output<typeof SlackInterestTermSchema>;

export const SlackInterestProfilePutParamsSchema = z.strictObject({
  /** The whole profile; none deletes the stored one. */
  terms: z.array(SlackInterestTermSchema).max(SLACK_INTEREST_PROFILE_MAX_TERMS),
});
export type SlackInterestProfilePutParams = z.output<
  typeof SlackInterestProfilePutParamsSchema
>;

export const SlackInterestProfilePutResultSchema = z.strictObject({
  /** The terms stored; 0 when the profile was deleted. */
  stored: z.number().int().min(0).max(SLACK_INTEREST_PROFILE_MAX_TERMS),
  /** Epoch ms the stored profile stops counting; null when none is stored. */
  expiresAt: z.number().int().positive().nullable(),
});
export type SlackInterestProfilePutResult = z.output<
  typeof SlackInterestProfilePutResultSchema
>;

// Web-core only. Do not compose into desktop or daemon definitions: desktop
// main calls it on the web core and serves it nowhere itself.
export const CORE_SLACK_INTEREST_PROFILE_INSTRUCTIONS =
  defineCanopyInstructionRegistry('core', {
    'core.slack.interestProfile.put': defineCanopyInstruction({
      plane: 'core',
      domain: 'slack',
      version: 1,
      placement: 'core-only',
      // The whole profile replaces the stored one, so a retry lands the same
      // state.
      idempotency: 'inherent',
      requiredGrants: [SLACK_INTEREST_PROFILE_GRANT],
      error: inherentOperationErrorSchema([
        SLACK_INTEREST_PROFILE_ERROR_CODES.notLinked,
      ]),
      params: SlackInterestProfilePutParamsSchema,
      result: SlackInterestProfilePutResultSchema,
    }),
  });
