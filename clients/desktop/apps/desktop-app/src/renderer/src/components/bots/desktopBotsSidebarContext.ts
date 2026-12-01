import { createContext, useContext } from 'react';
import type { DesktopBotsSidebar } from './useDesktopBotsSidebar';

const DesktopBotsSidebarContext = createContext<DesktopBotsSidebar | null>(
  null,
);

/** Shares the sidebar's Bots state with the pinned rows under projects. */
export const DesktopBotsSidebarProvider = DesktopBotsSidebarContext.Provider;

/** The sidebar's Bots state; `null` outside the sidebar. */
export function useDesktopBotsSidebarContext(): DesktopBotsSidebar | null {
  return useContext(DesktopBotsSidebarContext);
}
