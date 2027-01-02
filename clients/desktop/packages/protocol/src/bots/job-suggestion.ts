import { z } from 'zod';
import type {
  BotTemplateRoutine,
  BotTemplateSuggestedTriggers,
} from './bot-templates';
import { validateBotTemplateContent } from './bot-template-catalog';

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

export interface BotJobSuggestion {
  readonly description: string;
  readonly suggested: {
    readonly routines: readonly BotTemplateRoutine[];
    readonly triggers: BotTemplateSuggestedTriggers;
  };
}

export type BotJobSuggestionResponse =
  | { readonly ok: true; readonly suggestion: BotJobSuggestion }
  | { readonly ok: false; readonly reason: BotJobSuggestionFailure };

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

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
