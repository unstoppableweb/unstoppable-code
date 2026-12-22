'use client';

import type { ReactNode } from 'react';
import type { SidebarSectionsStore } from '@canopy/app-state';
import {
  deriveBotsSection,
  useSharedBotsSnapshot,
} from '@canopy/app-state/bots';
import { APP_ADVISOR_BOT_ID } from '@canopy/protocol/chat-targets';
import { BotsSidebarSection } from '@canopy/ui-app/bots';
import { useBotsLabsEnabled } from '@/components/bots/bots-labs';
import {
  useOptionalSidebarBotOrder,
  useOptionalSidebarSectionCollapsed,
} from './web-sidebar-sections';

/**
 * How a route without the Bots surfaces hands a Bots row to `/chat`: the
 * default Bot opens the Orchestrator there, another Bot its page, and All
 * Bots the list.
 */
export interface SidebarBotsHandOff {
  readonly openAppAdvisor: () => void;
  readonly openBot: (botId: string) => void;
  readonly openBotsList: () => void;
}

/**
 * The Bots section on a route `/chat` doesn't own: the controlled computer's
 * Bots from the app-wide read, in the same place `/chat` lists them. `null`
 * while Bots are unavailable (Labs off, no computer, or one that doesn't
 * serve Bots), so the rail keeps its Orchestrator row instead. A failed read
 * keeps the section with its failure row.
 */
export function useBaselineBotsSection(
  handOff: SidebarBotsHandOff | undefined,
  sections: SidebarSectionsStore | undefined,
  touch: boolean,
): ReactNode | null {
  const botsLabsEnabled = useBotsLabsEnabled();
  const snapshot = useSharedBotsSnapshot();
  const collapsed = useOptionalSidebarSectionCollapsed(sections, 'bots');
  const botOrder = useOptionalSidebarBotOrder(sections);
  if (
    handOff === undefined ||
    !botsLabsEnabled ||
    deriveBotsSection(snapshot) === null
  )
    return null;
  return (
    <BotsSidebarSection
      snapshot={snapshot}
      collapsed={collapsed}
      onCollapsedChange={(next): void => {
        void sections?.setSectionCollapsed('bots', next);
      }}
      selectedBotId={null}
      onOpenBot={(botId): void => {
        if (botId === APP_ADVISOR_BOT_ID) handOff.openAppAdvisor();
        else handOff.openBot(botId);
      }}
      onOpenBotsList={handOff.openBotsList}
      touch={touch}
      botOrder={botOrder}
      {...(sections === undefined
        ? {}
        : {
            onReorderBots: (order: readonly string[]): void => {
              void sections.setBotOrder(order);
            },
          })}
    />
  );
}
