'use client';

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useOptionalCanopyClient } from '@canopy/app-state';
import type { RecommendedConnectorsClient } from '@canopy/app-core/client';
import type {
  McpNeedsYouAccount,
  McpNeedsYouHost,
  McpNeedsYouUseHereResult,
  ProjectSelection,
} from '@canopy/ui-app/capability';
import {
  ownMcpConnectedSince,
  subscribeMcpConnectionCompletions,
} from '@/lib/remote-control/mcp-sign-in-page-state';
import {
  readOrganizationWorkspaces,
  runCloudUseHere,
  workspaceSelects,
  type OrganizationWorkspace,
} from '@/lib/cloud-client/cloud-use-here';

export function useCloudUseHere(
  accounts: readonly McpNeedsYouAccount[] | null,
): Pick<
  McpNeedsYouHost,
  | 'selectsUsableAccountInOrganization'
  | 'useHere'
  | 'onRecommendationsChanged'
  | 'signedInHere'
  | 'canUseHereIn'
  | 'useHereReady'
> {
  const client = useOptionalCanopyClient();
  const port: RecommendedConnectorsClient | undefined =
    client?.capabilities.recommendedConnectors === true
      ? client.recommendedConnectors
      : undefined;
  const [read, setRead] = useState<{
    readonly port: RecommendedConnectorsClient;
    readonly workspaces: readonly OrganizationWorkspace[] | 'unknown';
  } | null>(null);
  const workspaces =
    read !== null && read.port === port ? read.workspaces : null;
  const [refresh, setRefresh] = useState(0);
  const reading = useRef<{
    queued: boolean;
    readonly port: RecommendedConnectorsClient;
  } | null>(null);
  const reread = useCallback((): void => {
    if (reading.current === null) setRefresh((count) => count + 1);
    else reading.current.queued = true;
  }, []);
  useEffect(() => subscribeMcpConnectionCompletions(() => {}), []);
  useEffect(() => {
    window.addEventListener('focus', reread);
    return (): void => window.removeEventListener('focus', reread);
  }, [reread]);
  useEffect(() => {
    if (port === undefined) return;
    const pending = reading.current;
    if (pending !== null && pending.port === port) {
      pending.queued = true;
      return;
    }
    let current = true;
    const batch = { queued: false, port };
    reading.current = batch;
    void (async (): Promise<void> => {
      try {
        const workspaces = await readOrganizationWorkspaces();
        if (current) setRead({ port, workspaces });
      } catch {
        if (current) setRead({ port, workspaces: 'unknown' });
      } finally {
        if (reading.current === batch) {
          reading.current = null;
          if (batch.queued) setRefresh((count) => count + 1);
        }
      }
    })();
    return (): void => {
      current = false;
    };
  }, [port, refresh]);

  const useHere = useCallback(
    async ({
      serverKey,
      account,
      scopes,
      isCurrent,
    }: Parameters<
      NonNullable<McpNeedsYouHost['useHere']>
    >[0]): Promise<McpNeedsYouUseHereResult> => {
      if (port?.useHere === undefined || !Array.isArray(workspaces))
        return {
          added: 0,
          skipped: 0,
          failed: 1,
          excluded: 0,
          unresolved: 0,
          stopped: false,
          accountNeedsAttention: false,
        };
      const organizations = new Set(
        scopes.flatMap((scope) =>
          scope.kind === 'organization' && !scope.dismissed
            ? [scope.organizationId.toLowerCase()]
            : [],
        ),
      );
      const destinations = workspaces.filter((workspace) =>
        organizations.has(workspace.organizationId),
      );
      if (destinations.length === 0)
        return {
          added: 0,
          skipped: 0,
          failed: 0,
          excluded: 0,
          unresolved: 0,
          stopped: false,
          accountNeedsAttention: false,
          noDestinations: true,
        };
      const result = await runCloudUseHere(port, {
        destinations,
        serverKey,
        account,
        otherAccounts: accounts ?? [],
        ...(isCurrent === undefined ? {} : { isCurrent }),
      });
      reread();
      return result;
    },
    [port, workspaces, accounts, reread],
  );

  return useMemo(() => {
    if (port === undefined) return {};
    return {
      selectsUsableAccountInOrganization: (
        organizationId: string,
        serverKey: string,
        usableConnectionIds: ReadonlySet<string>,
      ): ProjectSelection => {
        if (workspaces === null) return null;
        if (workspaces === 'unknown') return 'unknown';
        const serverAccounts = (accounts ?? []).filter(
          (candidate) => candidate.serverKey === serverKey,
        );
        const answers = workspaces
          .filter(
            (workspace) =>
              workspace.organizationId === organizationId.toLowerCase(),
          )
          .map((workspace) =>
            workspaceSelects(
              workspace,
              serverKey,
              serverAccounts,
              usableConnectionIds,
            ),
          );
        if (answers.length === 0) return null;
        if (answers.includes(false)) return false;
        return answers.includes('unknown') ? 'unknown' : true;
      },
      ...(port.useHere === undefined
        ? {}
        : {
            useHere,
            signedInHere: (account: McpNeedsYouAccount, since: number) =>
              ownMcpConnectedSince(account, since),
            canUseHereIn: (scope: { readonly kind: string }) =>
              scope.kind === 'organization',
            useHereReady: workspaces !== null,
          }),
      onRecommendationsChanged: reread,
    };
  }, [port, workspaces, accounts, useHere, reread]);
}
