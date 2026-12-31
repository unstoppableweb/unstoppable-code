'use client';

import { createContext, useContext, type JSX, type ReactNode } from 'react';
import type { OrganizationDetail } from '@canopy/protocol/settings/organization';

export interface OrganizationSettingsSubtabSlots {
  readonly followGitHubInstallUrl?: (url: string) => void;
  readonly renderExternalAgentsPolicy?: (
    detail: OrganizationDetail,
  ) => ReactNode;
}

const NO_SLOTS: OrganizationSettingsSubtabSlots = {};

const OrganizationSettingsSubtabSlotsContext =
  createContext<OrganizationSettingsSubtabSlots>(NO_SLOTS);

export interface OrganizationSettingsSubtabSlotsProviderProps {
  readonly slots: OrganizationSettingsSubtabSlots;
  readonly children: ReactNode;
}

export function OrganizationSettingsSubtabSlotsProvider({
  slots,
  children,
}: OrganizationSettingsSubtabSlotsProviderProps): JSX.Element {
  return (
    <OrganizationSettingsSubtabSlotsContext.Provider value={slots}>
      {children}
    </OrganizationSettingsSubtabSlotsContext.Provider>
  );
}

export function useOrganizationSettingsSubtabSlots(): OrganizationSettingsSubtabSlots {
  return useContext(OrganizationSettingsSubtabSlotsContext);
}
