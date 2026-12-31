'use client';

import { createContext, useContext, type JSX, type ReactNode } from 'react';
import type { InstalledItemSnapshotState } from '@canopy/ui-shared/lib';

export type CustomizeSettingsTarget = 'active' | 'mcp';

export interface CustomizeSettingsPort {
  readonly useInstalledItemSnapshotState: () => InstalledItemSnapshotState;
  readonly openCustomize: (target: CustomizeSettingsTarget) => void;
}

const CustomizeSettingsPortContext =
  createContext<CustomizeSettingsPort | null>(null);

export function CustomizeSettingsPortProvider({
  value,
  children,
}: {
  readonly value: CustomizeSettingsPort;
  readonly children: ReactNode;
}): JSX.Element {
  return (
    <CustomizeSettingsPortContext.Provider value={value}>
      {children}
    </CustomizeSettingsPortContext.Provider>
  );
}

export function useCustomizeSettingsPort(): CustomizeSettingsPort | null {
  return useContext(CustomizeSettingsPortContext);
}
