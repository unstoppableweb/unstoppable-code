'use client';

import { createContext, useContext, type JSX, type ReactNode } from 'react';
import type { WorkspaceContext } from '@canopy/protocol/workspace-context';
import { useWorkspaceContextOrganizations } from '@/components/WorkspaceContextOrganizationsProvider';
import {
  useOrgProjectCatalog,
  type OrgProjectCatalogValue,
} from './use-org-project-catalog';

interface CatalogContextValue {
  accountIdentity: string | null;
  context: Extract<WorkspaceContext, { kind: 'organization' }> | null;
  catalog: OrgProjectCatalogValue;
}
const CatalogContext = createContext<CatalogContextValue>({
  accountIdentity: null,
  context: null,
  catalog: {
    projects: [],
    loaded: false,
    degraded: false,
    refreshing: false,
    pending: false,
    error: null,
    setPreference: (): Promise<boolean> => Promise.resolve(false),
    refresh: (): number => 0,
    settledRefresh: -1,
  },
});

/** The shell owns requests even while an Advisor override unmounts the rail. */
export function OrgProjectCatalogProvider({
  children,
  accountIdentity = null,
}: {
  children: ReactNode;
  accountIdentity?: string | null;
}): JSX.Element {
  const { enabled, workspaceContext } = useWorkspaceContextOrganizations();
  const context =
    enabled && workspaceContext.kind === 'organization'
      ? workspaceContext
      : null;
  const catalog = useOrgProjectCatalog(context, accountIdentity);
  return (
    <CatalogContext.Provider value={{ context, catalog, accountIdentity }}>
      {children}
    </CatalogContext.Provider>
  );
}

export function useRemoteControlOrgProjectCatalog(): CatalogContextValue {
  return useContext(CatalogContext);
}
