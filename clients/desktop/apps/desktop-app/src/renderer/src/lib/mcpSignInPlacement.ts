import { reportClientAppError } from '@canopy/desktop-instrumentation/client';
import { useEffect, useMemo, useState } from 'react';
import type { AccountMcpConnection } from '@canopy/protocol/mcp-servers';
import { serializeWorkspaceContext } from '@canopy/protocol/workspace-context';
import {
  createMcpSignInPlacementStore,
  mcpAccountProjectsScopeLabel,
  mcpAccountScopeClaimRequest,
  McpAccountScopeRefusal,
  type McpAccountProjectEffect,
  type McpSignInPlacementChoice,
  type McpSignInPlacementPort,
} from '@canopy/ui-app/capability';
import { useWorkspaceContextStore } from '@/stores/workspaceContextStore';

/** One web core request over main's relay, refused by throwing. */
export async function webCoreRequest(request: {
  readonly method: string;
  readonly params: Record<string, unknown>;
}): Promise<void> {
  const reply = await window.canopyCore.invoke({
    kind: 'request',
    method: request.method,
    params: request.params,
    authority: 'web-core',
  });
  if (!reply.ok)
    throw new McpAccountScopeRefusal(reply.error.kind, reply.error.code);
}

/**
 * Claims "All projects" for this computer (CAN-8553): left-out projects are
 * recorded here first, which holds other claims of the scope back until this
 * one is listed, then the claim goes to the web core. A refusal that is final
 * gives the hold up on the next read (`releaseHold`).
 */
export async function claimDesktopMcpScope(
  accountId: string,
  serverKey: string,
  effect: Extract<McpAccountProjectEffect, { kind: 'claim' }>,
): Promise<void> {
  await window.mcpServers.excludeScopeClaimProjects({
    accountId,
    scopeKey: effect.scopeKey,
    serverKey,
    claimId: effect.claimId,
    expectedClaimId: effect.expectedClaimId,
    projects: effect.excludedProjectIds.map((projectId) => ({
      projectId,
      storedFill: effect.excludedFills[projectId],
    })),
  });
  // This computer's projects are never the cloud's.
  await webCoreRequest(mcpAccountScopeClaimRequest(effect, false));
}

/**
 * This window's sign-in placements (CAN-8552). In memory: the sign-in runs in
 * the person's browser, so the window keeps its state while they log in.
 */
export const desktopMcpSignInPlacements = createMcpSignInPlacementStore(null);

// The one place this window learns of context changes: an account switch
// ends every waiting choice; a scope switch, once hydrated, ends the others'.
useWorkspaceContextStore.subscribe((next, previous) => {
  if (next.accountEpoch !== previous.accountEpoch) {
    desktopMcpSignInPlacements.noteContext({
      accountChanged: true,
      scopeKey: null,
    });
    return;
  }
  if (!next.hydrated) return;
  const scopeKey = serializeWorkspaceContext(next.state.context);
  if (scopeKey !== serializeWorkspaceContext(previous.state.context))
    desktopMcpSignInPlacements.noteContext({ scopeKey });
});

/** The settled scope this window shows, or null while it hydrates. */
export function useDesktopSettledScopeKey(): string | null {
  return useWorkspaceContextStore((store) =>
    store.hydrated ? serializeWorkspaceContext(store.state.context) : null,
  );
}

/** Main's read of a scope's claim, for the signed-in account. */
export const desktopMcpSignInPlacementPort: McpSignInPlacementPort = {
  claim: async (effect, serverKey, accountKey) => {
    await claimDesktopMcpScope(accountKey, serverKey, effect);
    // Main reads the account list again: its fill takes the new claim, and
    // the Projects editor and Add read it from there.
    await window.mcpServers
      .readScopeProjects({
        serverKey,
        scopeKey: effect.scopeKey,
        projectIds: [],
        fresh: true,
      })
      .catch((error: unknown): null => {
        reportClientAppError(error);
        return null;
      });
  },
  read: async ({ serverKey, scopeKey, releaseHold }) => {
    const read = await window.mcpServers.readScopeProjects({
      serverKey,
      scopeKey,
      projectIds: [],
      // A claim's projects fill from the list main reads next.
      fresh: true,
      ...(releaseHold === undefined ? {} : { releaseHold }),
    });
    return read === null
      ? null
      : { accountKey: read.accountId, claimId: read.claim?.claimId ?? null };
  },
};

export interface DesktopMcpSignInPlacementScope {
  readonly scopeLabel: string;
  /** The account all projects use now, if any. */
  readonly holderConnectionId: string | null;
  readonly accountKey: string;
  /**
   * Records the choice as a sign-in of `configId` starts, returning the
   * attempt its start carries (null for Specific projects). Pass the
   * {@link desktopMcpSignInPlacements} context revision read before any await
   * since the click, so a switch meanwhile ends it.
   */
  readonly begin: (
    configId: string,
    choice: McpSignInPlacementChoice,
    contextRevision?: number,
  ) => string | null;
  /** Reads the claim again; no offer until it answers (Add opening). */
  readonly refresh: () => void;
}

/**
 * Where a new account of `serverKey` may go (CAN-8552): the selected scope
 * and its claim, read from main as the choice shows. Null signed out, on a
 * cloud without claims, or while it reads.
 */
export function useDesktopMcpSignInPlacementScope(
  serverKey: string | null,
  accounts: readonly AccountMcpConnection[],
): DesktopMcpSignInPlacementScope | null {
  const scopeKey = useDesktopSettledScopeKey();
  const organizations = useWorkspaceContextStore(
    (store) => store.state.organizations,
  );
  const accountIds = accounts.map((account) => account.id).join('\n');
  // Bumped as Add opens: a Projects save may have changed the claim.
  const [generation, setGeneration] = useState(0);
  // Read again as the accounts change, keeping the last read of this server,
  // scope and generation meanwhile: a sign-in started then still records it.
  const identity =
    serverKey === null || scopeKey === null
      ? null
      : `${serverKey}\n${scopeKey}\n${generation}`;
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
    if (readKey === null || serverKey === null || scopeKey === null) return;
    let cancelled = false;
    void window.mcpServers
      .readScopeProjects({
        serverKey,
        scopeKey,
        projectIds: [],
        ...(generation > 0 ? { fresh: true } : {}),
      })
      .catch((error: unknown): null => {
        reportClientAppError(error);
        return null;
      })
      .then((value) => {
        if (cancelled) return;
        setRead(
          value === null
            ? null
            : {
                identity: `${serverKey}\n${scopeKey}\n${generation}`,
                scopeKey,
                accountKey: value.accountId,
                claim: value.claim,
              },
        );
      });
    return (): void => {
      cancelled = true;
    };
  }, [generation, readKey, scopeKey, serverKey]);
  return useMemo(() => {
    if (read === null || read.identity !== identity || serverKey === null)
      return null;
    const readScope = read.scopeKey;
    return {
      accountKey: read.accountKey,
      scopeLabel: mcpAccountProjectsScopeLabel(readScope, organizations),
      holderConnectionId: read.claim?.connectionId ?? null,
      begin: (configId, choice, contextRevision): string | null => {
        const attemptId = globalThis.crypto.randomUUID();
        desktopMcpSignInPlacements.begin({
          attemptId,
          accountKey: read.accountKey,
          serverKey,
          configId,
          scopeKey: readScope,
          expectedClaimId: read.claim?.claimId ?? null,
          choice,
          ...(contextRevision === undefined ? {} : { contextRevision }),
        });
        return choice === 'all' ? attemptId : null;
      },
      refresh: (): void => setGeneration((value) => value + 1),
    };
  }, [identity, organizations, read, serverKey]);
}
