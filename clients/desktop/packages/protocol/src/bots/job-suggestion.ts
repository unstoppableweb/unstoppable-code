/**
 * CAN-10625: the New Bot setup's typed job, turned into a Bot description
 * and the triggers and routine to suggest, in a template's shape. One model
 * call from this computer's app window; these are its request and reply
 * shapes. The reply is input, never authority: it prefills the setup, and
 * nothing is written until the person turns the Bot on.
 */
import { z } from 'zod';
import type {
  BotTemplateRoutine,
  BotTemplateSuggestedTriggers,
} from './bot-templates';
import { validateBotTemplateContent } from './bot-template-catalog';

/** Longest typed job sent, in characters, after trimming. */
export const BOT_JOB_SUGGESTION_JOB_MAX = 4_000;

export const BotJobSuggestionRequestSchema = z.strictObject({
  requestId: z.string().min(1).max(100),
  job: z.string().trim().min(1).max(BOT_JOB_SUGGESTION_JOB_MAX),
});
export type BotJobSuggestionRequest = z.input<
  typeof BotJobSuggestionRequestSchema
>;

export const BOT_JOB_SUGGESTION_FAILURES = [
  'cancelled',
  'no_access',
  'policy_blocked',
  'timeout',
  'invalid',
  'failed',
] as const;
export type BotJobSuggestionFailure =
  (typeof BOT_JOB_SUGGESTION_FAILURES)[number];

/** What a typed job suggests, as a template would. */
export interface BotJobSuggestion {
  /** The Bot's one-line description. */
  readonly description: string;
  readonly suggested: {
    readonly routines: readonly BotTemplateRoutine[];
    readonly triggers: BotTemplateSuggestedTriggers;
  };
}

/** Reason codes only: a reply never carries text about the job. */
export type BotJobSuggestionResponse =
  | { readonly ok: true; readonly suggestion: BotJobSuggestion }
  | { readonly ok: false; readonly reason: BotJobSuggestionFailure };

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * A suggestion as the model (or main) gave it, checked with the template
 * schema (`validateBotTemplateContent`): the closed shape, the plain-prose
 * screen, each source's events once in the Triggers tab order, valid
 * recurring cron and prompts. An empty event list means "none". `null`
 * when it doesn't pass; the caller falls back without saying why.
 */
export function parseBotJobSuggestion(value: unknown): BotJobSuggestion | null {
  if (!isRecord(value) || !isRecord(value.suggested)) return null;
  const { description, suggested } = value;
  const { routines, triggers } = suggested;
  if (
    Object.keys(value).length !== 2 ||
    Object.keys(suggested).length !== 2 ||
    !isRecord(triggers)
  )
    return null;
  const named: Record<string, unknown> = {};
  for (const [source, kinds] of Object.entries(triggers)) {
    if (Array.isArray(kinds) && kinds.length === 0) continue;
    named[source] = kinds;
  }
  const checked = validateBotTemplateContent({
    name: 'Bot',
    description,
    glyph: {
      kind: 'icon',
      name: 'code',
      color: { kind: 'theme', key: 'neutral' },
    },
    job: [description],
    suggestedTriggers: named,
    routines,
  });
  if (!checked.ok) return null;
  const { content } = checked;
  const { linear, github, webhook } = content.suggestedTriggers;
  return {
    description: content.description,
    suggested: {
      routines: content.routines,
      triggers: {
        ...(linear === undefined ? {} : { linear }),
        ...(github === undefined ? {} : { github }),
        ...(webhook === undefined ? {} : { webhook }),
      },
    },
  };
}
