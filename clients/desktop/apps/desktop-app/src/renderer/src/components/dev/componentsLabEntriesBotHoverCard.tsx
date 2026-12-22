import type { ComponentsLabEntry } from './componentsLabCatalog';
import { BotHoverCardSpecimen } from './componentsLabBotHoverCard';

/** Specimen sheet for the sidebar Bot row's hover card (CAN-10633). */
export const BOT_HOVER_CARD_LAB_ENTRIES: readonly ComponentsLabEntry[] = [
  {
    id: 'bot-hover-card',
    name: 'Bot hover card',
    group: 'Unified',
    note: 'A sidebar Bot row’s hover card (CAN-10633): the Bot’s name, its status (working on a chat or idle since its last reply, needs you, unread replies) and its activity (the tasks it drives with their pull request glyphs, its next scheduled run, its active watchers). Read-only.',
    source: 'packages/ui-shared/src/components/BotHoverCard.tsx',
    prs: [],
    View: BotHoverCardSpecimen,
  },
];
