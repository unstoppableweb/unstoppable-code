import { z } from 'zod';

import { BotIdSchema } from '../canopy-core/core/bots/record';
import {
  SLACK_INTEREST_PROFILE_MAX_TERMS,
  SLACK_INTEREST_TERM_KINDS,
  SLACK_INTEREST_TERM_MAX_LENGTH,
} from '../canopy-core/core/slack/interest-profile';

/**
 * An agent's Slack interest terms (CAN-9847): the derived terms the agent
 * contributes to the Slack interest profile this computer shares (CAN-9803),
 * listed in its Slack tab, and the removal of one. The tunneled channels
 * `slack-interest:list-terms` and `slack-interest:remove-term`, served by
 * Electron main to this computer's windows, to paired desktops and to web
 * Remote Control, only to a controller it announced
 * `features.slackInterestTerms` to.
 *
 * A removal puts the term's text on this computer's block list, so it never
 * syncs again; nobody can add a term. Requests name only the agent and the
 * text, and the host removes only a term it currently lists for that agent.
 */

/** The agent a term belongs to: the Orchestrator or one custom Bot. */
export const SlackInterestAgentSchema = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('orchestrator') }),
  z.strictObject({ kind: z.literal('bot'), botId: BotIdSchema }),
]);
export type SlackInterestAgent = z.output<typeof SlackInterestAgentSchema>;

/**
 * Where a term came from: a project or repo name, an open pull request
 * (number or title), a Linear issue assigned to the person (identifier or
 * title), or a custom Bot's name or description.
 */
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

/** Request of `slack-interest:list-terms`. */
export const SlackInterestTermsListRequestSchema = z.strictObject({
  agent: SlackInterestAgentSchema,
});
export type SlackInterestTermsListRequest = z.output<
  typeof SlackInterestTermsListRequestSchema
>;

/** Request of `slack-interest:remove-term`: one listed term's text. */
export const SlackInterestTermRemoveRequestSchema = z.strictObject({
  agent: SlackInterestAgentSchema,
  text: z.string().min(1).max(SLACK_INTEREST_TERM_MAX_LENGTH),
});
export type SlackInterestTermRemoveRequest = z.output<
  typeof SlackInterestTermRemoveRequestSchema
>;

/** One listed term. Unknown keys a newer host adds are dropped. */
export const SlackInterestListedTermSchema = z.object({
  text: z.string().min(1).max(SLACK_INTEREST_TERM_MAX_LENGTH),
  kind: z.enum(SLACK_INTEREST_TERM_KINDS),
  origin: z.enum(SLACK_INTEREST_TERM_ORIGINS),
});
export type SlackInterestListedTerm = z.output<
  typeof SlackInterestListedTermSchema
>;

/**
 * Reply of `slack-interest:list-terms`. `off`: Slack isn't enabled on the
 * computer (its flag or the person's listening setting). With `offered`,
 * Slack's flag is on there and only listening is off, so the tab shows how
 * to connect; without it no tab shows (and a controller that predates
 * `offered` drops it, so it hides the tab as before). `unreadable`: the
 * block list can't be read, so nothing is shared and nothing can be
 * removed. `terms`: the agent's terms, none when it has none
 * yet or no source is connected.
 */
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

/**
 * Reply of `slack-interest:remove-term`. `removed`: it is on the block list
 * and the profile is shared again without it. `notFound`: the agent doesn't
 * list that term now. `off`: Slack isn't enabled. `refused`: the block list
 * can't take it (unreadable, from a newer version, or full); nothing changed.
 */
export const SlackInterestTermRemoveReplySchema = z.object({
  outcome: z.enum(['removed', 'notFound', 'off', 'refused']),
});
export type SlackInterestTermRemoveReply = z.output<
  typeof SlackInterestTermRemoveReplySchema
>;
