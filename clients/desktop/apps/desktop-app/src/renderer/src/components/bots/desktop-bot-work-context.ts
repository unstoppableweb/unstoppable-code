import { createContext, useContext } from 'react';
import type { BotWorkTabProps } from '@canopy/ui-app/bots/work';

export interface DesktopBotWorkEntry {
  readonly needsYou: boolean;
  readonly open: () => void;
}

export const DesktopBotWorkEntryContext =
  createContext<DesktopBotWorkEntry | null>(null);

export const DesktopBotWorkTabContext = createContext<BotWorkTabProps | null>(
  null,
);

export function useDesktopBotWorkEntry(): DesktopBotWorkEntry | null {
  return useContext(DesktopBotWorkEntryContext);
}
