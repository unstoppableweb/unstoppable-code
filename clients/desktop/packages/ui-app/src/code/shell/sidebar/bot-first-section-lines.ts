'use client';

import { APP_ADVISOR_BOT_ID } from '@canopy/protocol/chat-targets';
import { useBotIdentity } from '@canopy/ui-shared/components';

/**
 * What an empty Chats or Projects section is for, once the Orchestrator is
 * the first stop (CAN-10441): Chats talk to any model, and Projects are
 * where a project gets added. The lines show only while a section is empty.
 */
export interface BotFirstSectionLines {
  readonly chats: string;
  readonly projects: string;
}

const BOT_FIRST_SECTION_LINES: BotFirstSectionLines = Object.freeze({
  chats: 'Talk to any model',
  projects: 'Add a project',
});

/**
 * The empty-section lines while Bots is on, else `null`. The host gives a Bot
 * identity directory only while the `bots` Labs experiment is on and the
 * registry is read, so with Bots off the sections read as before.
 */
export function useBotFirstSectionLines(): BotFirstSectionLines | null {
  // The same test as `useOrchestratorTarget`, so the lines and Home's bot
  // target always show together.
  return useBotIdentity(APP_ADVISOR_BOT_ID)?.live === true
    ? BOT_FIRST_SECTION_LINES
    : null;
}
