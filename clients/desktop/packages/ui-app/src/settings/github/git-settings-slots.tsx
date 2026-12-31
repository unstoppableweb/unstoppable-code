'use client';

import {
  createContext,
  useContext,
  type ComponentType,
  type JSX,
  type ReactNode,
} from 'react';

export interface GitSettingsSlots {
  readonly GitHubDeviceSection?: ComponentType;
}

const NO_SLOTS: GitSettingsSlots = {};

const GitSettingsSlotsContext = createContext<GitSettingsSlots>(NO_SLOTS);

export interface GitSettingsSlotsProviderProps {
  readonly slots: GitSettingsSlots;
  readonly children: ReactNode;
}

export function GitSettingsSlotsProvider({
  slots,
  children,
}: GitSettingsSlotsProviderProps): JSX.Element {
  return (
    <GitSettingsSlotsContext.Provider value={slots}>
      {children}
    </GitSettingsSlotsContext.Provider>
  );
}

export function useGitSettingsSlots(): GitSettingsSlots {
  return useContext(GitSettingsSlotsContext);
}
