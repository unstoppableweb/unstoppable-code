import type { BotGlyph } from '@canopy/protocol/bot-glyph';

/** The starter templates the New Bot dialog offers (decision D8). */
export const BOT_STARTER_TEMPLATE_IDS = [
  'release-coordinator',
  'project-triage',
] as const;

export type BotStarterTemplateId = (typeof BOT_STARTER_TEMPLATE_IDS)[number];

/**
 * A starter template only prefills the New Bot form: the person can change
 * any field before the Bot is created, and the Bot keeps no link to it. The
 * instructions come from the orchestration template with these name and
 * description values (`renderBotDefaultInstructions`).
 */
export interface BotStarterTemplate {
  readonly id: BotStarterTemplateId;
  readonly name: string;
  readonly description: string;
  readonly glyph: BotGlyph;
}

/**
 * Decision D8 (2026-11-16): two local starter templates, "Release
 * coordinator" and "Project triage". They become the first built-in Bot
 * Templates when the template store lands; until then they are constants.
 */
export const BOT_STARTER_TEMPLATES: readonly BotStarterTemplate[] = [
  {
    id: 'release-coordinator',
    name: 'Release coordinator',
    description:
      'Tracks what is ready to ship across projects, chases blockers and reports release status.',
    glyph: {
      kind: 'icon',
      name: 'rocket',
      color: { kind: 'theme', key: 'categorical-1' },
    },
  },
  {
    id: 'project-triage',
    name: 'Project triage',
    description:
      'Sorts new issues and requests, asks for missing details and routes each one to the right project.',
    glyph: {
      kind: 'icon',
      name: 'bug',
      color: { kind: 'theme', key: 'categorical-3' },
    },
  },
];

/** The starter template with this id, if it is one. */
export function botStarterTemplate(id: string): BotStarterTemplate | undefined {
  return BOT_STARTER_TEMPLATES.find((template) => template.id === id);
}
