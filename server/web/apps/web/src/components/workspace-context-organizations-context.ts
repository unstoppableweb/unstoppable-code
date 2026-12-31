'use client';

import { createContext, useContext } from 'react';
import type {
  WorkspaceContext,
  WorkspaceContextOrganization,
} from '@canopy/protocol/workspace-context';

export interface WorkspaceContextOrganizations {
  accountId: number | null;
  enabled: boolean;
  switcherEnabled: boolean;
  organizationDigestsEnabled?: boolean;
  personalDigestsEnabled?: boolean;
  loaded: boolean;
  organizations: readonly WorkspaceContextOrganization[];
  personalOrganizationId: string | null;
  workspaceContext: WorkspaceContext;
  settledScopeKey?: string | null;
  setWorkspaceContext: (context: WorkspaceContext) => void;
  subscribeToContextChoice?: (listener: () => void) => () => void;
  selectOrganizationWhenListed: (
    organizationId: string,
    onSettled?: (selected: boolean) => void,
    signal?: AbortSignal,
  ) => void;
}

export const EMPTY_ORGANIZATIONS: readonly WorkspaceContextOrganization[] = [];

export const WorkspaceContextOrganizationsContext =
  createContext<WorkspaceContextOrganizations>({
    enabled: false,
    switcherEnabled: false,
    loaded: false,
    organizations: EMPTY_ORGANIZATIONS,
    personalOrganizationId: null,
    accountId: null,
    workspaceContext: { kind: 'personal' },
    setWorkspaceContext: (): void => {},
    selectOrganizationWhenListed: (): void => {},
  });

export function useWorkspaceContextOrganizations(): WorkspaceContextOrganizations {
  return useContext(WorkspaceContextOrganizationsContext);
}
