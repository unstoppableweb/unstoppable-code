import { createContext, useContext } from 'react';
import type { DesktopBotsSidebar } from './useDesktopBotsSidebar';

const DesktopBotsSidebarContext = createContext<DesktopBotsSidebar | null>(
  null,
);

export const DesktopBotsSidebarProvider = DesktopBotsSidebarContext.Provider;

export function useDesktopBotsSidebarContext(): DesktopBotsSidebar | null {
  return useContext(DesktopBotsSidebarContext);
}
