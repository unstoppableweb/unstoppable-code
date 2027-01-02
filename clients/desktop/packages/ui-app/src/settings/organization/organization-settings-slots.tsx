'use client';

import type { ProjectLocalSetupPort } from '../../capability/project-setup/project-local-setup';
import {
  createContext,
  useCallback,
  useContext,
  useSyncExternalStore,
  type ComponentType,
  type JSX,
  type ReactNode,
} from 'react';
import type { OrgProjectSummary } from '@canopy/protocol/org-projects';
import type { DataSharingOptInFeature } from '@canopy/protocol';

export interface OrganizationPromotionDialogProps {
  readonly accountKey: string;
  readonly personalOrganizationId: string;
  readonly inviteRequired?: boolean;
  readonly onClose: () => void;
}

export type OrgProjectLocalState =
  | 'not-set-up'
  | 'setting-up'
  | 'ready'
  | 'failed';

export interface OrgProjectLocalStatus {
  readonly state: OrgProjectLocalState;
  readonly message?: string;
}

export interface OrgProjectLocalSetupSlot {
  readonly subscribe: (
    organizationId: string,
    onChange: () => void,
  ) => () => void;
  readonly getLocalStatuses: (
    organizationId: string,
  ) => ReadonlyMap<string, OrgProjectLocalStatus>;
  readonly setUp: (
    organizationId: string,
    project: OrgProjectSummary,
    signal: AbortSignal,
  ) => Promise<void>;
  readonly open: (
    organizationId: string,
    project: OrgProjectSummary,
    signal: AbortSignal,
  ) => Promise<void>;
}

export interface OrganizationDataSharingOptInProps {
  readonly feature: DataSharingOptInFeature;
  readonly organizationId: string;
  readonly className?: string;
}

export interface OrganizationSettingsSlots {
  readonly PromotionDialog?: ComponentType<OrganizationPromotionDialogProps>;
  readonly orgProjectLocalSetup?: OrgProjectLocalSetupSlot;
  readonly projectLocalSetup?: (
    organizationId: string,
    projectId: string,
  ) => ProjectLocalSetupPort;
  readonly DataSharingOptIn?: ComponentType<OrganizationDataSharingOptInProps>;
}

const NO_SLOTS: OrganizationSettingsSlots = {};

const OrganizationSettingsSlotsContext =
  createContext<OrganizationSettingsSlots>(NO_SLOTS);

export interface OrganizationSettingsSlotsProviderProps {
  readonly slots: OrganizationSettingsSlots;
  readonly children: ReactNode;
}

export function OrganizationSettingsSlotsProvider({
  slots,
  children,
}: OrganizationSettingsSlotsProviderProps): JSX.Element {
  return (
    <OrganizationSettingsSlotsContext.Provider value={slots}>
      {children}
    </OrganizationSettingsSlotsContext.Provider>
  );
}

export function useOrganizationSettingsSlots(): OrganizationSettingsSlots {
  return useContext(OrganizationSettingsSlotsContext);
}

const NO_LOCAL_STATUSES: ReadonlyMap<string, OrgProjectLocalStatus> = new Map();

function subscribeToNothing(): () => void {
  return (): void => {};
}

export function useOrgProjectLocalStatuses(
  organizationId: string,
): ReadonlyMap<string, OrgProjectLocalStatus> {
  const slot = useContext(
    OrganizationSettingsSlotsContext,
  ).orgProjectLocalSetup;
  const subscribe = useCallback(
    (onChange: () => void): (() => void) =>
      slot === undefined
        ? subscribeToNothing()
        : slot.subscribe(organizationId, onChange),
    [slot, organizationId],
  );
  const getSnapshot = useCallback(
    (): ReadonlyMap<string, OrgProjectLocalStatus> =>
      slot === undefined
        ? NO_LOCAL_STATUSES
        : slot.getLocalStatuses(organizationId),
    [slot, organizationId],
  );
  return useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
}
