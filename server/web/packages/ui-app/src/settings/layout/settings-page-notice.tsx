'use client';

import { createContext, useContext, type JSX, type ReactNode } from 'react';

const SettingsPageNoticeContext = createContext<ReactNode>(null);

export function SettingsPageNoticeProvider({
  notice,
  children,
}: {
  readonly notice: ReactNode;
  readonly children: ReactNode;
}): JSX.Element {
  return (
    <SettingsPageNoticeContext.Provider value={notice}>
      {children}
    </SettingsPageNoticeContext.Provider>
  );
}

export function SettingsPageNotice(): ReactNode {
  return useContext(SettingsPageNoticeContext);
}
