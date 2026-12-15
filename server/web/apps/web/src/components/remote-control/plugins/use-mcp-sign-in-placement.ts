import { useEffect, useMemo, useState } from 'react';
import type { AccountMcpConnection } from '@canopy/protocol/mcp-servers';
import {
  mcpAccountProjectsScopeLabel,
  useMcpSignInPlacementDriver,
  type McpSignInPlacementChoice,
} from '@canopy/ui-app/capability';
import { useWorkspaceContextOrganizations } from '@/components/workspace-context-organizations-context';
import { useMcpRouteWebCore } from '@/components/use-account-recommended-connectors';
import { onlineWebCore } from '@/lib/cloud-client/cloud-workspace-defaults';
import {
  readScopeProjects,
  webMcpSignInPlacementPort,
  webMcpSignInPlacements,
} from '@/lib/remote-control/mcp-sign-in-placement';

export interface WebMcpSignInPlacementScope {
  readonly scopeLabel: string;
  /** The account all projects use now, if any. */
  readonly holderConnectionId: string | null;
  readonly accountKey: string;
  /**
   * Records the choice as a sign-in of `configId` starts, returning the
   * attempt its start carries (null for Specific projects).
   */
  readonly begin: (
    configId: string,
    choice: McpSignInPlacementChoice,
  ) => string | null;
  /** Reads the claim again; no offer until it answers (Add opening). */
  readonly refresh: () => void;
}

/**
 * Where a new account of `serverKey` may go (CAN-8552): the settled scope
 * and its claim, read over Customize's web core connection as the choice
 * shows. Null signed out, without that connection, or while it reads.
 */
export function useWebMcpSignInPlacementScope(
  serverKey: string | null,
  accounts: readonly AccountMcpConnection[],
): WebMcpSignInPlacementScope | null {
  const {
    accountId,
    settledScopeKey = null,
    organizations,
  } = useWorkspaceContextOrganizations();
  const webCore = useMcpRouteWebCore();
  const accountIds = accounts.map((account) => account.id).join('\n');
  // Bumped as Add opens: a Projects save may have changed the claim.
  const [generation, setGeneration] = useState(0);
  // Read again as the accounts change, keeping the last read of this server,
  // scope, account and generation meanwhile: a sign-in started then still
  // records it.
  const identity =
    serverKey === null || settledScopeKey === null || accountId === null
      ? null
      : `${serverKey}\n${settledScopeKey}\n${String(accountId)}\n${generation}`;
  const readKey = identity === null ? null : `${identity}\n${accountIds}`;
  const [read, setRead] = useState<{
    readonly identity: string;
    readonly scopeKey: string;
    readonly accountKey: string;
    readonly claim: {
      readonly claimId: string;
      readonly connectionId: string;
    } | null;
  } | null>(null);
  useEffect(() => {
    if (
      readKey === null ||
      serverKey === null ||
      settledScopeKey === null ||
      accountId === null ||
      webCore === undefined ||
      webCore === null
    )
      return;
    let cancelled = false;
    void onlineWebCore(webCore)
      .then((live) => readScopeProjects(live, serverKey, settledScopeKey))
      .catch(() => null)
      .then((value) => {
        if (cancelled) return;
        setRead(
          value === null
            ? null
            : {
                identity: `${serverKey}\n${settledScopeKey}\n${String(accountId)}\n${generation}`,
                scopeKey: settledScopeKey,
                accountKey: String(accountId),
                claim: value.claim,
              },
        );
      });
    return (): void => {
      cancelled = true;
    };
  }, [accountId, generation, readKey, serverKey, settledScopeKey, webCore]);
  return useMemo(() => {
    if (read === null || read.identity !== identity || serverKey === null)
      return null;
    const { scopeKey, accountKey, claim } = read;
    return {
      accountKey,
      scopeLabel: mcpAccountProjectsScopeLabel(scopeKey, organizations),
      holderConnectionId: claim?.connectionId ?? null,
      begin: (configId, choice): string | null => {
        const attemptId = globalThis.crypto.randomUUID();
        webMcpSignInPlacements.begin({
          attemptId,
          accountKey,
          serverKey,
          configId,
          scopeKey,
          expectedClaimId: claim?.claimId ?? null,
          choice,
        });
        return choice === 'all' ? attemptId : null;
      },
      refresh: (): void => setGeneration((value) => value + 1),
    };
  }, [identity, organizations, read, serverKey]);
}

/**
 * Claims each sign-in's "All projects" once its account connects, while
 * Customize lists the person's accounts (CAN-8552).
 */
export function useWebMcpSignInPlacementDriver(
  connections: readonly AccountMcpConnection[] | null,
): void {
  const { accountId, settledScopeKey = null } =
    useWorkspaceContextOrganizations();
  const webCore = useMcpRouteWebCore();
  useMcpSignInPlacementDriver(
    webMcpSignInPlacements,
    // Until the web core is open nothing can be sent or read, so a restored
    // claim waits for it instead of settling as a failure.
    accountId === null || webCore === undefined || webCore === null
      ? null
      : {
          ...webMcpSignInPlacementPort(webCore, String(accountId)),
          observed: {
            accountKey: String(accountId),
            scopeKey: settledScopeKey,
            accounts: connections,
          },
        },
  );
}
