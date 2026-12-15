'use client';

import { ResourceContextProvider } from '@canopy/ui-app/capability';
import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type JSX,
  type ReactNode,
} from 'react';
import {
  serializeWorkspaceContext,
  type WorkspaceContext,
  type WorkspaceContextOrganization,
} from '@canopy/protocol/workspace-context';
import { webMcpSignInPlacements } from '@/lib/remote-control/mcp-sign-in-placement';
import {
  PERSONAL_CONTEXT_SENTINEL,
  readPersistedWorkspaceOrganizationId,
  writePersistedWorkspaceOrganizationId,
  resolvePersistedWorkspaceContext,
} from './team/organizationSelectionPersistence';
import {
  EMPTY_ORGANIZATIONS,
  WorkspaceContextOrganizationsContext,
  useWorkspaceContextOrganizations,
  type WorkspaceContextOrganizations,
} from './workspace-context-organizations-context';

export interface WorkspaceContextOrganizationsProviderProps {
  accountId: number;
  enabled: boolean;
  /** The context switcher shows; defaults to `enabled`. */
  switcherEnabled?: boolean;
  /** Organization digests are on: the switcher offers an organization's Digests. */
  organizationDigestsEnabled?: boolean;
  /** Your own digests are on: the switcher offers Personal's Digests. */
  personalDigestsEnabled?: boolean;
  organizations: readonly WorkspaceContextOrganization[] | null;
  personalOrganizationId?: string | null;
  children: ReactNode;
}

export function WorkspaceContextOrganizationsProvider({
  children,
  accountId,
  enabled,
  switcherEnabled = enabled,
  organizationDigestsEnabled = false,
  personalDigestsEnabled = false,
  organizations,
  personalOrganizationId = null,
}: WorkspaceContextOrganizationsProviderProps): JSX.Element {
  const [selection, setSelection] = useState<{
    accountId: number;
    id: string | null;
  } | null>(null);
  const loaded = organizations !== null;
  const availableOrganizations = organizations ?? EMPTY_ORGANIZATIONS;
  const selectedId = selection?.accountId === accountId ? selection.id : null;
  useEffect(() => {
    const id =
      selection?.accountId === accountId
        ? selection.id
        : readPersistedWorkspaceOrganizationId(accountId);
    const nextId =
      loaded &&
      id &&
      id !== PERSONAL_CONTEXT_SENTINEL &&
      !availableOrganizations.some((organization) => organization.id === id)
        ? PERSONAL_CONTEXT_SENTINEL
        : id;
    if (nextId !== id)
      writePersistedWorkspaceOrganizationId(
        accountId,
        PERSONAL_CONTEXT_SENTINEL,
      );
    if (selection?.accountId !== accountId || selection.id !== nextId) {
      // Restore after hydration and reconcile authoritative membership changes.
      // eslint-disable-next-line react-hooks/set-state-in-effect
      setSelection({ accountId, id: nextId });
    }
  }, [accountId, availableOrganizations, loaded, selection]);
  // Memoized: every rail and page consumer re-rendered on each provider render
  // because the value, the resolved context, and the setter were new objects.
  const workspaceContext = useMemo(
    () =>
      resolvePersistedWorkspaceContext(
        availableOrganizations.map((organization) => organization.id),
        selectedId,
      ),
    [availableOrganizations, selectedId],
  );
  // The one place this tab learns of context changes (CAN-8552): a sign-in's
  // "All projects" choice ends once another account or scope settles. Only
  // the selection restored for this account counts, never the first render's
  // Personal before it.
  const restored = loaded && selection?.accountId === accountId;
  const settledScopeKey = restored
    ? serializeWorkspaceContext(workspaceContext)
    : null;
  useEffect(() => {
    if (settledScopeKey === null) return;
    webMcpSignInPlacements.noteContext({
      accountKey: String(accountId),
      scopeKey: settledScopeKey,
    });
  }, [accountId, settledScopeKey]);
  const cancelPending = useRef<(() => void) | null>(null);
  const contextChoiceListeners = useRef(new Set<() => void>());
  const subscribeToContextChoice = useCallback(
    (listener: () => void): (() => void) => {
      contextChoiceListeners.current.add(listener);
      return (): void => {
        contextChoiceListeners.current.delete(listener);
      };
    },
    [],
  );
  const attemptPending = useRef<(() => void) | null>(null);
  const listed = useRef(availableOrganizations);
  useEffect(() => {
    listed.current = availableOrganizations;
    attemptPending.current?.();
  }, [availableOrganizations]);
  useEffect(
    () => (): void => {
      cancelPending.current?.();
    },
    [accountId],
  );
  const commitContext = useCallback(
    (context: WorkspaceContext): void => {
      const id =
        context.kind === 'organization'
          ? context.organizationId
          : PERSONAL_CONTEXT_SENTINEL;
      setSelection({ accountId, id });
      writePersistedWorkspaceOrganizationId(accountId, id);
    },
    [accountId],
  );
  const setWorkspaceContext = useCallback(
    (context: WorkspaceContext): void => {
      for (const listener of contextChoiceListeners.current) listener();
      cancelPending.current?.();
      commitContext(context);
    },
    [commitContext],
  );
  const selectOrganizationWhenListed = useCallback(
    (
      organizationId: string,
      onSettled?: (selected: boolean) => void,
      signal?: AbortSignal,
    ): void => {
      cancelPending.current?.();
      let settled = false;
      const finish = (selected: boolean): void => {
        if (settled) return;
        settled = true;
        clearTimeout(timeout);
        signal?.removeEventListener('abort', cancel);
        if (cancelPending.current === cancel) {
          cancelPending.current = null;
          attemptPending.current = null;
        }
        onSettled?.(selected);
      };
      const cancel = (): void => finish(false);
      const attempt = (): void => {
        if (settled) return;
        const organization = listed.current.find(
          (org) => org.id === organizationId,
        );
        if (organization === undefined) return;
        commitContext({
          kind: 'organization',
          organizationId: organization.id,
        });
        finish(true);
      };
      const timeout = setTimeout(cancel, 15_000);
      cancelPending.current = cancel;
      attemptPending.current = attempt;
      signal?.addEventListener('abort', cancel);
      if (signal?.aborted) cancel();
      else attempt();
    },
    [commitContext],
  );
  const value = useMemo(
    (): WorkspaceContextOrganizations => ({
      accountId,
      enabled,
      switcherEnabled,
      organizationDigestsEnabled,
      personalDigestsEnabled,
      loaded,
      organizations: availableOrganizations,
      personalOrganizationId,
      workspaceContext,
      settledScopeKey,
      setWorkspaceContext,
      subscribeToContextChoice,
      selectOrganizationWhenListed,
    }),
    [
      accountId,
      enabled,
      switcherEnabled,
      organizationDigestsEnabled,
      personalDigestsEnabled,
      loaded,
      availableOrganizations,
      personalOrganizationId,
      workspaceContext,
      settledScopeKey,
      setWorkspaceContext,
      subscribeToContextChoice,
      selectOrganizationWhenListed,
    ],
  );
  return (
    <WorkspaceContextOrganizationsContext.Provider value={value}>
      <ResourceContextProvider
        context={enabled && loaded ? workspaceContext : undefined}
        personalOrganizationId={personalOrganizationId}
        ready={!enabled || loaded}
      >
        {children}
      </ResourceContextProvider>
    </WorkspaceContextOrganizationsContext.Provider>
  );
}

export { useWorkspaceContextOrganizations };
