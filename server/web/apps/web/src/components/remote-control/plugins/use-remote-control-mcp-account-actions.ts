'use client';

import { useMemo, useSyncExternalStore } from 'react';
import {
  newAccountMcpInstanceConfigId,
  type AccountMcpConnection,
  type UpdateAccountMcpConnectionRequest,
} from '@canopy/protocol/mcp-servers';
import type {
  McpAccountActionsPort,
  McpSignInPlacementChoice,
} from '@canopy/ui-app/capability';
import {
  useAccountMcpConnectionStart,
  type AccountMcpConnectionStart,
  type AccountMcpConnectionTarget,
  type AccountMcpStartOutcome,
} from '@/components/remote-control/chat/AccountMcpConnection';
import {
  accountMcpStartRequestKey,
  type AccountMcpStartRequests,
} from '@/lib/remote-control/mcp-sign-in-page-state';
import {
  removeAccountMcpConnection,
  updateAccountMcpConnection,
} from '@/lib/cloud-client/mcp-connection-edit';

const SAVE_FAILED = "Couldn't save the account. Try again.";
const REMOVE_FAILED = "Couldn't remove the account. Try again.";
const ADD_FAILED = "Couldn't start logging in to the account. Try again.";
const DETAILS_REQUIRED =
  "Fill in this account's login details below, or finish the login already open.";
const ADD_NEEDS_SETUP =
  'This connector needs more setup to add an account. Add it from the desktop app.';

const NO_TARGETS: readonly AccountMcpConnectionTarget[] = [];
const subscribeWithoutStartRequests = (): (() => void) => () => undefined;
const noSavedAdd = (): undefined => undefined;
const noRecoveryRead = (): boolean => false;

const NO_ATTEMPTS: ReturnType<AccountMcpStartRequests['getAttempts']> =
  new Map();
const noAttempts = (): typeof NO_ATTEMPTS => NO_ATTEMPTS;

export function useMcpSavedAdd(
  requests: AccountMcpStartRequests | undefined,
  serverKey: string | undefined,
  configId?: string,
) {
  const addKey =
    serverKey === undefined
      ? undefined
      : accountMcpStartRequestKey({ serverKey, addAccount: true });
  const subscribe = requests?.subscribe ?? subscribeWithoutStartRequests;
  const savedAdd = useSyncExternalStore(
    subscribe,
    () => {
      const saved =
        addKey === undefined ? undefined : requests?.getSavedAdds().get(addKey);
      return configId === undefined || saved?.configId === configId
        ? saved
        : undefined;
    },
    noSavedAdd,
  );
  const startAttempts = useSyncExternalStore(
    subscribe,
    requests?.getAttempts ?? noAttempts,
    noAttempts,
  );
  const hasCompletedStart = [...startAttempts.values()].some(
    (entry) =>
      entry.serverKey === serverKey &&
      (configId === undefined || entry.configId === configId) &&
      entry.afterRead !== undefined,
  );
  const refreshing = useSyncExternalStore(
    subscribe,
    () =>
      (savedAdd !== undefined || hasCompletedStart) &&
      (requests?.isRetryingSavedAdd() ?? false),
    noRecoveryRead,
  );
  return {
    savedAdd,
    connectionRecovery:
      serverKey && requests && hasCompletedStart
        ? {
            refreshing,
            refresh: (): void => {
              void requests.retrySavedAdd();
            },
            isPending: (configId: string): boolean =>
              startAttempts.get(
                accountMcpStartRequestKey({ serverKey, configId }),
              )?.afterRead !== undefined,
          }
        : undefined,
    recovery:
      savedAdd && requests
        ? {
            refreshing,
            unconfirmed: savedAdd.unconfirmed,
            refresh: (): void => {
              void requests.retrySavedAdd();
            },
          }
        : undefined,
  };
}

function startFailure(
  outcome: AccountMcpStartOutcome,
  needsSetup: string,
): string | null {
  if (
    outcome.kind === 'connected' ||
    outcome.kind === 'authorizing' ||
    (outcome.kind === 'failed' && outcome.recoveringAdd)
  )
    return null;
  if (
    outcome.kind === 'token_required' ||
    outcome.kind === 'client_required' ||
    (outcome.kind === 'failed' &&
      (outcome.code === 'endpoint_required' ||
        outcome.code === 'configuration_required'))
  )
    return needsSetup;
  return ADD_FAILED;
}

export function useRemoteControlMcpAccountActions({
  manageable,
  template,
  signIn,
  startRequests,
  onRefresh,
  placement = null,
}: {
  manageable: boolean;
  template: AccountMcpConnectionTarget | null;
  signIn: {
    readonly start: AccountMcpConnectionStart;
    readonly target: AccountMcpConnectionTarget;
    readonly openConnectionId: string | null;
    readonly openAccount: (connectionId: string) => void;
  } | null;
  startRequests?: AccountMcpStartRequests;
  onRefresh: () => void | Promise<void>;
  placement?: {
    readonly begin: (
      configId: string,
      choice: McpSignInPlacementChoice,
    ) => string | null;
  } | null;
}): McpAccountActionsPort | null {
  const start = useAccountMcpConnectionStart(NO_TARGETS, onRefresh, {
    cancelOnUnmount: startRequests !== undefined,
    startRequests,
  });
  return useMemo((): McpAccountActionsPort | null => {
    if (!manageable) return null;
    const update = async (
      connectionId: string,
      request: UpdateAccountMcpConnectionRequest,
    ): Promise<string | null> => {
      const result = await updateAccountMcpConnection(connectionId, request);
      if (!result.ok) return SAVE_FAILED;
      await onRefresh();
      return null;
    };
    const addAccount = template
      ? async (
          label: string,
          choice?: McpSignInPlacementChoice,
        ): Promise<string | null> => {
          if (template.endpointChoiceRequired) return ADD_NEEDS_SETUP;
          const configId =
            startRequests?.retryAddConfigId(template.serverKey) ??
            newAccountMcpInstanceConfigId();
          const placementAttemptId =
            choice === undefined
              ? null
              : (placement?.begin(configId, choice) ?? null);
          return startFailure(
            await start.start({
              ...template,
              ...(placementAttemptId === null ? {} : { placementAttemptId }),
              key: `${template.key}:add:${configId}`,
              configId,
              label,
              addAccount: true,
              connectionState: 'not_connected',
            }),
            ADD_NEEDS_SETUP,
          );
        }
      : undefined;
    const signInAccount = signIn
      ? (connection: AccountMcpConnection): Promise<string | null> => {
          if (connection.id !== signIn.openConnectionId) {
            signIn.openAccount(connection.id);
            return Promise.resolve(null);
          }
          if (!signIn.start.stateFor(signIn.target).canStart)
            return Promise.resolve(DETAILS_REQUIRED);
          void signIn.start.start(signIn.target);
          return Promise.resolve(null);
        }
      : undefined;
    return {
      ...(addAccount ? { addAccount } : {}),
      ...(signInAccount ? { signInAccount } : {}),
      renameAccount: (connectionId, label) => update(connectionId, { label }),
      makeDefault: (connectionId) => update(connectionId, { isDefault: true }),
      removeAccount: async (connectionId): Promise<string | null> => {
        if (!(await removeAccountMcpConnection(connectionId)))
          return REMOVE_FAILED;
        await onRefresh();
        return null;
      },
    };
  }, [
    manageable,
    onRefresh,
    placement,
    startRequests,
    signIn,
    start,
    template,
  ]);
}
