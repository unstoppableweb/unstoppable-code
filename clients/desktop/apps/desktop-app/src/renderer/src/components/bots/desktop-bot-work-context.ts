import { createContext } from 'react';
import type { BotWorkTabProps } from '@canopy/ui-app/bots/work';

export const DesktopBotWorkNeedsYouContext = createContext(false);

export const DesktopBotWorkTabContext = createContext<BotWorkTabProps | null>(
  null,
);
