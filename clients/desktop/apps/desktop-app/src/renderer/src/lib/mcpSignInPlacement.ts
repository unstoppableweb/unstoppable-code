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
  await webCoreRequest(mcpAccountScopeClaimRequest(effect, false));
}

export const desktopMcpSignInPlacements = createMcpSignInPlacementStore(null);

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

export function useDesktopSettledScopeKey(): string | null {
  return useWorkspaceContextStore((store) =>
    store.hydrated ? serializeWorkspaceContext(store.state.context) : null,
  );
}

export const desktopMcpSignInPlacementPort: McpSignInPlacementPort = {
  claim: async (effect, serverKey, accountKey) => {
    await claimDesktopMcpScope(accountKey, serverKey, effect);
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
  readonly holderConnectionId: string | null;
  readonly accountKey: string;
  readonly begin: (
    configId: string,
    choice: McpSignInPlacementChoice,
    contextRevision?: number,
  ) => string | null;
  readonly refresh: () => void;
}

export function useDesktopMcpSignInPlacementScope(
  serverKey: string | null,
  accounts: readonly AccountMcpConnection[],
): DesktopMcpSignInPlacementScope | null {
  const scopeKey = useDesktopSettledScopeKey();
  const organizations = useWorkspaceContextStore(
    (store) => store.state.organizations,
  );
  const accountIds = accounts.map((account) => account.id).join('\n');
  const [generation, setGeneration] = useState(0);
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
