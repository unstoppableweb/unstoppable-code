'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import type { WorkspaceContext } from '@canopy/protocol/workspace-context';
import {
  isOrgProjectCatalogResponse,
  type OrgProjectSummary,
  type OrgProjectPreference,
} from '@canopy/protocol/org-projects';
import { fetchBackendUrl } from '@/lib/backend-api/base';
import { orgProjectCatalogSettingsClient } from './org-project-catalog-settings-client';
import { createVisibilityAwarePoll } from './visibility-aware-poll';

export interface OrgProjectCatalogValue {
  projects: readonly OrgProjectSummary[];
  /** False until this organization's first catalog read settles. */
  loaded: boolean;
  degraded: boolean;
  refreshing: boolean;
  pending: boolean;
  error: string | null;
  /** Resolves `true` once the server confirmed the new preference. */
  setPreference: (
    projectId: string,
    preference: OrgProjectPreference,
  ) => Promise<boolean>;
  /** Request a catalog read and return its completion token. */
  refresh: () => number;
  /** Last requested refresh that settled for the selected organization. */
  settledRefresh: number;
}
interface CatalogState {
  accountIdentity: string | null;
  refreshRevision: number;
  organizationId: string | null;
  projects: readonly OrgProjectSummary[];
  degraded: boolean;
  error: string | null;
}
const EMPTY_PROJECTS: readonly OrgProjectSummary[] = [];

export function useOrgProjectCatalog(
  context: WorkspaceContext | null,
  accountIdentity: string | null = null,
): OrgProjectCatalogValue {
  const organizationId =
    context?.kind === 'organization' ? context.organizationId : null;
  const [state, setState] = useState<CatalogState>({
    accountIdentity: null,
    refreshRevision: -1,
    organizationId: null,
    projects: EMPTY_PROJECTS,
    degraded: false,
    error: null,
  });
  const [pending, setPending] = useState(false);
  const [revision, setRevision] = useState(0);
  const refreshRevision = useRef(0);
  const refresh = useCallback((): number => {
    refreshRevision.current += 1;
    setRevision(refreshRevision.current);
    return refreshRevision.current;
  }, []);
  const operation = useRef(false);
  useEffect(() => {
    if (organizationId === null || pending) return undefined;
    const controller = new AbortController();
    const refresh = async (): Promise<void> => {
      let unavailable = false;
      try {
        const projects = new Map<string, OrgProjectSummary>();
        const cursors = new Set<string>();
        let cursor: string | null = null;
        do {
          const query = new URLSearchParams({ view: 'member' });
          if (cursor !== null) query.set('cursor', cursor);
          const response = await fetchBackendUrl(
            `/account/organizations/${encodeURIComponent(organizationId)}/projects?${query}`,
            { cache: 'no-store', signal: controller.signal },
          );
          if (response.ok === false) {
            unavailable = [401, 403, 404].includes(response.status);
            throw new Error('Catalog unavailable');
          }
          const page: unknown = await response.json();
          if (isOrgProjectCatalogResponse(page) === false) {
            unavailable = true;
            throw new Error('Invalid catalog');
          }
          for (const project of page.data) {
            if (project.organizationId !== organizationId) {
              unavailable = true;
              throw new Error('Invalid catalog scope');
            }
            if (project.state === 'ACTIVE' && project.capabilities.use)
              projects.set(project.id, project);
          }
          cursor = page.nextCursor;
          if (cursor !== null) {
            if (cursors.has(cursor)) throw new Error('Invalid catalog cursor');
            cursors.add(cursor);
          }
        } while (cursor !== null && controller.signal.aborted === false);
        if (controller.signal.aborted) return;
        const next = [...projects.values()];
        setState((previous) =>
          previous.organizationId === organizationId &&
          previous.accountIdentity === accountIdentity &&
          previous.refreshRevision === revision &&
          previous.degraded === false &&
          JSON.stringify(previous.projects) === JSON.stringify(next)
            ? previous
            : {
                refreshRevision: revision,
                accountIdentity,
                organizationId,
                projects: next,
                degraded: false,
                error:
                  previous.organizationId === organizationId &&
                  previous.accountIdentity === accountIdentity
                    ? previous.error
                    : null,
              },
        );
      } catch {
        if (controller.signal.aborted) return;
        setState((previous) => ({
          refreshRevision: revision,
          accountIdentity,
          organizationId,
          projects:
            unavailable === false &&
            previous.organizationId === organizationId &&
            previous.accountIdentity === accountIdentity
              ? previous.projects
              : EMPTY_PROJECTS,
          degraded: true,
          error:
            previous.organizationId === organizationId &&
            previous.accountIdentity === accountIdentity
              ? previous.error
              : null,
        }));
      }
    };
    const poll = createVisibilityAwarePoll(refresh, 30_000);
    poll.start();
    return () => {
      controller.abort();
      poll.stop();
    };
  }, [organizationId, accountIdentity, revision, pending]);
  const setPreference = useCallback(
    async (
      projectId: string,
      preference: OrgProjectPreference,
    ): Promise<boolean> => {
      if (
        operation.current ||
        state.degraded ||
        organizationId === null ||
        state.accountIdentity !== accountIdentity ||
        state.organizationId !== organizationId
      )
        return false;
      const project = state.projects.find(
        (candidate) => candidate.id === projectId,
      );
      if (
        project === undefined ||
        project.organizationId !== organizationId ||
        project.state !== 'ACTIVE' ||
        project.capabilities.use === false
      )
        return false;
      operation.current = true;
      setPending(true);
      setState((previous) => ({ ...previous, error: null }));
      try {
        // The settings API loads with the first preference change, off the
        // signed-in shell's first load.
        const { setOrganizationProjectPreference } =
          await import('@/components/team/team-api');
        const fresh = await setOrganizationProjectPreference(
          orgProjectCatalogSettingsClient,
          organizationId,
          projectId,
          preference,
        );
        if (
          fresh.organizationId !== organizationId ||
          fresh.id !== projectId ||
          fresh.state !== 'ACTIVE' ||
          fresh.capabilities.use === false
        )
          throw new Error('Project not available');
        setState((previous) =>
          previous.organizationId === organizationId &&
          previous.accountIdentity === accountIdentity
            ? {
                ...previous,
                projects: previous.projects.map((item) =>
                  item.id === projectId ? fresh : item,
                ),
              }
            : previous,
        );
        refresh();
        return true;
      } catch {
        setState((previous) =>
          previous.organizationId === organizationId &&
          previous.accountIdentity === accountIdentity
            ? { ...previous, error: 'Could not update project preference' }
            : previous,
        );
        return false;
      } finally {
        operation.current = false;
        setPending(false);
      }
    },
    [
      organizationId,
      accountIdentity,
      state.accountIdentity,
      state.organizationId,
      state.projects,
      state.degraded,
      refresh,
    ],
  );
  const current =
    state.organizationId === organizationId &&
    state.accountIdentity === accountIdentity &&
    organizationId !== null;
  return {
    projects: current ? state.projects : EMPTY_PROJECTS,
    loaded: current,
    settledRefresh: current ? state.refreshRevision : -1,
    degraded: current && state.degraded,
    refreshing: current && state.refreshRevision < revision,
    error: current ? state.error : null,
    pending,
    setPreference,
    refresh,
  };
}
