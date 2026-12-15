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
// The open account's own fields (a token, an endpoint, an OAuth app) aren't
// filled in yet, or its sign-in is already under way.
const DETAILS_REQUIRED =
  "Fill in this account's login details below, or finish the login already open.";
// The connector asks for setup the web panel cannot collect for a new account
// (a token, the person's own OAuth app, or a choice of endpoint).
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

/** The sentence for a start that didn't reach a sign-in, or null when it did. */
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

/**
 * The Portal's account controls for one curated connector (CAN-6226): Add
 * another account starts a sign-in to a new configuration named by the
 * person, Rename and Make default edit the cloud connection in place, and
 * Remove deletes it from the account.
 * `template` is the connector's own sign-in target, which the new account
 * copies with a fresh configuration and its name. A row's Sign in runs on the
 * open account only, through the panel's own controller and target, so the
 * row and the panel share one sign-in; on another row it opens that account.
 */
export function useRemoteControlMcpAccountActions({
  manageable,
  template,
  signIn,
  startRequests,
  onRefresh,
  placement = null,
}: {
  /** The person holds accounts of a curated connector they may manage. */
  manageable: boolean;
  /**
   * What a new account signs in with; null where the Portal can't start one
   * (a connector only the desktop signs in to), which offers no Add.
   */
  template: AccountMcpConnectionTarget | null;
  /**
   * The panel's sign-in for the open account: its controller, its target
   * and which account it is, plus how to open another. Null where the Portal
   * can't sign an account in (a desktop-only connector), which offers no
   * row Sign in.
   */
  signIn: {
    readonly start: AccountMcpConnectionStart;
    readonly target: AccountMcpConnectionTarget;
    readonly openConnectionId: string | null;
    readonly openAccount: (connectionId: string) => void;
  } | null;
  startRequests?: AccountMcpStartRequests;
  onRefresh: () => void | Promise<void>;
  /** Records where an added account goes, as its sign-in starts (CAN-8552). */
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
          // A new account has no endpoint yet; the panel has no endpoint
          // choice for it, so a connector with several sends the person on.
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
    // Called from the row's click, so the start opens its tab with the
    // gesture. Another row opens its account first; the open one starts only
    // when its fields are ready (a typed token, a chosen endpoint, an OAuth
    // app), as the panel's own Sign in does, and any setup or failure shows
    // in that row's fields.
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
