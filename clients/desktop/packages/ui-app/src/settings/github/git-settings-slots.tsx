'use client';

import {
  createContext,
  useContext,
  type ComponentType,
  type JSX,
  type ReactNode,
} from 'react';

/**
 * Host-supplied pieces of the Git page (`/account/git`). Every slot is
 * optional: without one the page renders the shared sections alone, never a
 * host fork.
 */
export interface GitSettingsSlots {
  /**
   * A host's own GitHub section, placed before GitHub in the cloud: desktop's
   * GitHub sign-in on this computer (the GitHub CLI or a token), which its
   * Git and agents use. A different connection from the linked account, so
   * a section of its own rather than rows of the cloud one.
   */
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
