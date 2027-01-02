import { useEffect, useMemo, useRef, useState } from 'react';
import {
  newAccountMcpInstanceConfigId,
  type AccountMcpConnection,
} from '@canopy/protocol/mcp-servers';
import { AccountMcpConnectionError } from '@canopy/execution-engine/types/mcp-servers';
import type {
  McpAccountActionsPort,
  McpSignInPlacementChoice,
} from '@canopy/ui-app/capability';
import { reportClientAppError } from '@canopy/desktop-instrumentation/client';
import { desktopMcpSignInPlacements } from '@/lib/mcpSignInPlacement';
import {
  useAccountMcpSignIn,
  type AccountMcpSignIn,
  type AccountMcpSignInFlow,
  type AccountMcpSignInTarget,
} from './useAccountMcpSignIn';

const SAVE_FAILED = "Couldn't save the account. Try again.";
const REMOVE_FAILED = "Couldn't remove the account. Try again.";
const REMOVE_UNSUPPORTED =
  "Your cloud account can't remove accounts yet, so it was only signed out. Try again after it updates.";
const CATALOG_LOADING =
  'The connector’s setup is still loading. Try again in a moment.';
const ACCOUNT_CHANGED = new AccountMcpConnectionError('account-changed')
  .message;
const SIGN_IN_REQUIRED = 'Log in to connect account servers.';
const SIGN_IN_UNDERWAY = 'Finish the current login first.';
const ACCOUNT_STATE_CHANGED =
  'This account changed since the list was shown. Check it and try again.';
const DEFAULT_CONFIG_ID = 'default';

async function holdsNoCloudAccount(serverKey: string): Promise<boolean> {
  try {
    const connections = await window.mcpServers.listAccountConnections();
    return !connections.some(
      (connection) => connection.serverKey === serverKey,
    );
  } catch (error) {
    reportClientAppError(error);
    return false;
  }
}

async function cloudAccountId(): Promise<string | undefined> {
  try {
    return (await window.api?.loadCanopyCloudAccount?.())?.account?.id;
  } catch (error) {
    reportClientAppError(error);
    return undefined;
  }
}

export function useDesktopMcpAccountActions({
  serverKey,
  firstOpen,
  refresh,
  placement = null,
}: {
  serverKey: string | null;
  firstOpen: boolean;
  refresh: () => Promise<void>;
  placement?: {
    readonly begin: (
      configId: string,
      choice: McpSignInPlacementChoice,
      contextRevision?: number,
    ) => string | null;
  } | null;
}): {
  actions: McpAccountActionsPort | null;
  signIn: AccountMcpSignIn;
  addPending: boolean;
} {
  const signIn = useAccountMcpSignIn(refresh, { enabled: serverKey !== null });
  const [addPending, setAddPending] = useState(false);
  const running = useRef<{ readonly configId: string } | null>(null);
  const mounted = useRef(true);
  const openedUnder = useRef<Promise<string | undefined> | null>(null);
  const placementRef = useRef(placement);
  placementRef.current = placement;
  useEffect(() => {
    mounted.current = true;
    return (): void => {
      mounted.current = false;
    };
  }, []);
  const actions = useMemo((): McpAccountActionsPort | null => {
    if (!serverKey) return null;
    const update = async (
      connectionId: string,
      request: { label?: string | null; isDefault?: true },
    ): Promise<string | null> => {
      try {
        const result = await window.mcpServers.updateAccountConnection(
          connectionId,
          request,
        );
        if ('error' in result) return SAVE_FAILED;
        await refresh();
        return null;
      } catch (error) {
        reportClientAppError(error);
        return SAVE_FAILED;
      }
    };
    let removeReported = false;
    const stillNeedsSignIn = async (
      connection: AccountMcpConnection,
    ): Promise<boolean> => {
      try {
        const current = await window.mcpServers.getAccountConnection(
          connection.id,
        );
        return (
          current.serverKey === serverKey &&
          current.configId === connection.configId &&
          current.enabled !== false &&
          current.status !== 'CONNECTED'
        );
      } catch (error) {
        reportClientAppError(error);
        return false;
      }
    };
    const start = (
      configId: string,
      target: AccountMcpSignInTarget,
      flow: AccountMcpSignInFlow,
      add = false,
    ): void => {
      const entry = { configId };
      running.current = entry;
      if (add) setAddPending(true);
      signIn.connect(target, {
        ...flow,
        onSettled: (): void => {
          if (running.current !== entry) return;
          running.current = null;
          setAddPending(false);
        },
      });
    };
    return {
      beginAddAccount: (): void => {
        openedUnder.current = cloudAccountId();
      },
      addAccount: async (
        label: string,
        choice?: McpSignInPlacementChoice,
      ): Promise<string | null> => {
        const placementShown = placementRef.current;
        const contextRevision = desktopMcpSignInPlacements.contextRevision();
        const accountId = await (openedUnder.current ?? cloudAccountId());
        if (!accountId) return SIGN_IN_REQUIRED;
        if ((await cloudAccountId()) !== accountId) return ACCOUNT_CHANGED;
        const first = firstOpen && (await holdsNoCloudAccount(serverKey));
        if (!mounted.current) return null;
        if ((await cloudAccountId()) !== accountId) return ACCOUNT_CHANGED;
        if (!mounted.current) return null;
        const target = {
          curatedKey: serverKey,
          configId: first ? DEFAULT_CONFIG_ID : newAccountMcpInstanceConfigId(),
        };
        if (signIn.waitsForCatalog(target)) return CATALOG_LOADING;
        if (running.current) return SIGN_IN_UNDERWAY;
        const placementAttemptId =
          choice === undefined
            ? null
            : (placementShown?.begin(
                target.configId,
                choice,
                contextRevision,
              ) ?? null);
        start(
          target.configId,
          target,
          {
            ...(placementAttemptId === null ? {} : { placementAttemptId }),
            label,
            expectedAccountId: accountId,
            discardOnAbandon: true,
            discardNamedRowOnly: first,
          },
          true,
        );
        return null;
      },
      signInAccount: async (connection): Promise<string | null> => {
        const target = {
          connection,
          curatedKey: serverKey,
          configId: connection.configId,
        };
        if (signIn.waitsForCatalog(target)) return CATALOG_LOADING;
        const current = running.current;
        if (current && current.configId !== connection.configId)
          return SIGN_IN_UNDERWAY;
        if (current) {
          if (!signIn.actions.isConnectingConnection(connection))
            return SIGN_IN_UNDERWAY;
          if (!(await stillNeedsSignIn(connection))) {
            await refresh();
            return null;
          }
          return signIn.actions.reopen(connection);
        }
        const accountId = await cloudAccountId();
        if (!accountId) return SIGN_IN_REQUIRED;
        const listed = await stillNeedsSignIn(connection);
        if ((await cloudAccountId()) !== accountId) return ACCOUNT_CHANGED;
        if (!listed) {
          await refresh();
          return ACCOUNT_STATE_CHANGED;
        }
        if (!mounted.current) return null;
        if (running.current) return SIGN_IN_UNDERWAY;
        start(connection.configId, target, { expectedAccountId: accountId });
        return null;
      },
      renameAccount: (connectionId, label) => update(connectionId, { label }),
      makeDefault: (connectionId) => update(connectionId, { isDefault: true }),
      removeAccount: async (connectionId): Promise<string | null> => {
        removeReported = false;
        let pendingKey: string | undefined;
        try {
          const listed = (
            await window.mcpServers.listAccountConnections()
          ).find((connection): boolean => connection.id === connectionId);
          pendingKey = signIn.actions.pendingKeyForConnection({
            id: connectionId,
            serverKey,
            configId: listed?.configId ?? '',
          });
        } catch (error) {
          reportClientAppError(error);
          removeReported = true;
          return REMOVE_FAILED;
        }
        if (pendingKey) {
          let cancelReported = false;
          try {
            cancelReported = await signIn.actions.cancel(
              pendingKey,
              connectionId,
            );
            await signIn.actions.written(pendingKey);
            const remaining = await window.mcpServers.listAccountConnections();
            if (
              !remaining.some(
                (connection): boolean => connection.id === connectionId,
              )
            ) {
              await refresh();
              return null;
            }
          } catch (error) {
            if (!cancelReported) reportClientAppError(error);
            removeReported = true;
            return REMOVE_FAILED;
          }
        }
        try {
          const { removed } =
            await window.mcpServers.removeAccountConnection(connectionId);
          await refresh();
          return removed ? null : REMOVE_UNSUPPORTED;
        } catch (error) {
          reportClientAppError(error);
          removeReported = true;
          return REMOVE_FAILED;
        }
      },
      removeFailureRecorded: (): boolean => removeReported,
    };
  }, [firstOpen, refresh, serverKey, signIn]);
  return { actions, signIn, addPending };
}
