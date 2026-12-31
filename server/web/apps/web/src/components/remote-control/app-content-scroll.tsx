'use client';

import { createContext, useContext, type JSX, type ReactNode } from 'react';

const AppContentScrollContext = createContext<HTMLElement | null>(null);

export function AppContentScrollProvider({
  element,
  children,
}: {
  element: HTMLElement | null;
  children: ReactNode;
}): JSX.Element {
  return (
    <AppContentScrollContext.Provider value={element}>
      {children}
    </AppContentScrollContext.Provider>
  );
}

export function useAppContentScrollElement(): HTMLElement | null {
  return useContext(AppContentScrollContext);
}
