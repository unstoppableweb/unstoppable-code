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

export interface SidebarBotsHandOff {
  readonly openAppAdvisor: () => void;
  readonly openBot: (botId: string) => void;
  readonly openBotsList: () => void;
}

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
