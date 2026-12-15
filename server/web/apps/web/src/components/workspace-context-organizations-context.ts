'use client';

import { createContext, useContext } from 'react';
import type {
  WorkspaceContext,
  WorkspaceContextOrganization,
} from '@canopy/protocol/workspace-context';

/**
 * The workspace context organizations context and its hook, apart from the
 * provider. The provider pulls in the capability UI (`ResourceContextProvider`);
 * readers mounted at the root, such as the web settings host, import this
 * module instead so public routes do not load that UI.
 */

export interface WorkspaceContextOrganizations {
  accountId: number | null;
  enabled: boolean;
  /**
   * Whether the rail's top context switcher shows: the org-projects flag, for
   * guests too. `enabled` stays off for a guest (no organizations to scope
   * to), but the switcher still shows Personal, as it does signed out on
   * desktop; its actions need a signed-in account.
   */
  switcherEnabled: boolean;
  /** Organization digests are on: the switcher offers an organization's Digests. */
  organizationDigestsEnabled?: boolean;
  /** Your own digests are on: the switcher offers Personal's Digests. */
  personalDigestsEnabled?: boolean;
  loaded: boolean;
  organizations: readonly WorkspaceContextOrganization[];
  /**
   * External ID of the viewer's personal organization, or `null` for guests
   * and accounts without one. Excluded from `organizations`: it is not a team
   * and never appears in the picker.
   */
  personalOrganizationId: string | null;
  workspaceContext: WorkspaceContext;
  /**
   * `workspaceContext` serialized once the selection saved for this account
   * is restored; null before, while the first render still shows Personal.
   */
  settledScopeKey?: string | null;
  setWorkspaceContext: (context: WorkspaceContext) => void;
  /** Observe explicit choices, including reselecting the current context. */
  subscribeToContextChoice?: (listener: () => void) => () => void;
  /**
   * Select an organization as soon as refreshed account data lists it, e.g.
   * the team a Personal promotion just created (CAN-3706). Selecting it
   * directly would be reconciled straight back to Personal.
   */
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
