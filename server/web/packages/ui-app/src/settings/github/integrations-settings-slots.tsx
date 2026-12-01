'use client';

import {
  createContext,
  useContext,
  type ComponentType,
  type JSX,
  type ReactNode,
} from 'react';

export interface GitHubConnectionFrameProps {
  /** The GitHub account rows (the linked account and the app install). */
  readonly children: ReactNode;
}

/**
 * Host-supplied pieces of the Connections page (`/account/integrations`).
 * Every slot is optional: without one the page renders the shared rows
 * alone, never a host fork.
 */
export interface IntegrationsSettingsSlots {
  /**
   * Places the GitHub card's account rows among a host's own GitHub rows,
   * such as this computer's GitHub sign-in: it renders rows of the card's
   * settings group before and after `children`, keeping `children` in place.
   * Without it the card shows the account rows alone.
   */
  readonly GitHubConnectionFrame?: ComponentType<GitHubConnectionFrameProps>;
}

const NO_SLOTS: IntegrationsSettingsSlots = {};

const IntegrationsSettingsSlotsContext =
  createContext<IntegrationsSettingsSlots>(NO_SLOTS);

export interface IntegrationsSettingsSlotsProviderProps {
  readonly slots: IntegrationsSettingsSlots;
  readonly children: ReactNode;
}

export function IntegrationsSettingsSlotsProvider({
  slots,
  children,
}: IntegrationsSettingsSlotsProviderProps): JSX.Element {
  return (
    <IntegrationsSettingsSlotsContext.Provider value={slots}>
      {children}
    </IntegrationsSettingsSlotsContext.Provider>
  );
}

export function useIntegrationsSettingsSlots(): IntegrationsSettingsSlots {
  return useContext(IntegrationsSettingsSlotsContext);
}
