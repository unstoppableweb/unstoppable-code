'use client';

import { useEffect, useRef, useState, type JSX, type ReactNode } from 'react';
import type { HarnessSetupClient } from '@canopy/app-core';
import type {
  HarnessCursorAccount,
  HarnessCursorAccountIntent,
  HarnessCursorStatus,
} from '@canopy/protocol/remote-control/harness-setup';
import {
  Button,
  DetailMoreMenu,
  ProviderRowAction,
  SettingsButtonRow,
  SettingsMarkLabel,
  SettingsRowFailureActions,
  SettingsRowFailureText,
  SettingsRowsRow,
  Tooltip,
} from '@canopy/ui-shared/components';
import { CursorIcon, LogoutIcon } from '@canopy/ui-shared/icons/AppIcons';
import { REPLAY_BLOCK_CLASS } from '@canopy/ui-shared/lib/replay-privacy';
import {
  harnessRowFailure,
  useHarnessSetupHost,
  type HarnessSetupFailure,
} from './host';

type CursorClient = HarnessSetupClient['cursor'];

export interface CursorConnectionState {
  readonly status: HarnessCursorStatus | null;
  readonly statusFailed: boolean;
  readonly recheckStatus: () => void;
  readonly account: HarnessCursorAccount | null | undefined;
  readonly accountUnavailable: boolean;
  readonly busy: boolean;
  readonly connecting: boolean;
  readonly changingAccount: boolean;
  readonly connected: boolean;
  readonly inProgress: boolean;
  readonly failure: HarnessSetupFailure | null;
  readonly connect: () => Promise<void>;
  readonly changeAccount: (intent: HarnessCursorAccountIntent) => Promise<void>;
  readonly disconnect: () => Promise<void>;
  readonly cancel: () => void;
  readonly retryAccount: () => void;
  readonly dismissFailure: () => void;
  readonly isActive: () => boolean;
}

export function useCursorConnection(
  client: CursorClient,
  options: {
    readonly onAccountChanged?: () => void;
    readonly hostStatus?: HarnessCursorStatus;
  } = {},
): CursorConnectionState {
  const host = useHarnessSetupHost();
  const [status, setStatus] = useState<HarnessCursorStatus | null>(
    options.hostStatus ?? null,
  );
  const [busy, setBusy] = useState(false);
  const [connecting, setConnecting] = useState(false);
  const [changingAccount, setChangingAccount] = useState(false);
  const [account, setAccount] = useState<
    HarnessCursorAccount | null | undefined
  >(undefined);
  const [accountUnavailable, setAccountUnavailable] = useState(false);
  const [accountAttempt, setAccountAttempt] = useState(0);
  const [failure, setFailure] = useState<HarnessSetupFailure | null>(null);
  const connected = Boolean(status?.enabled && status.installed);
  const inProgress = connecting || changingAccount;
  const active = useRef(false);
  const cancelRequested = useRef(false);
  const mounted = useRef(true);
  const hostRef = useRef(host);
  hostRef.current = host;
  const accountChanged = useRef(options.onAccountChanged);
  accountChanged.current = options.onAccountChanged;
  const [statusFailed, setStatusFailed] = useState(false);
  const [statusAttempt, setStatusAttempt] = useState(0);
  useEffect(() => {
    mounted.current = true;
    const off = client.onProgress((next) => {
      if (mounted.current && active.current) setStatus(next);
    });
    return (): void => {
      mounted.current = false;
      off();
      if (active.current) {
        cancelRequested.current = true;
        void client.cancel().catch((cause: unknown) => {
          hostRef.current.reportError(cause);
        });
      }
    };
  }, [client]);
  const hostStatus = options.hostStatus;
  useEffect(() => {
    if (hostStatus !== undefined) {
      if (!active.current) setStatus(hostStatus);
      return undefined;
    }
    let current = true;
    void client
      .status()
      .then((next) => {
        if (current && mounted.current) setStatus(next);
      })
      .catch((cause: unknown) => {
        hostRef.current.reportError(cause);
        if (current && mounted.current) setStatusFailed(true);
      });
    return (): void => {
      current = false;
    };
  }, [client, hostStatus, statusAttempt]);
  useEffect(() => {
    if (!connected || inProgress || status?.account !== undefined) return;
    let current = true;
    void client
      .account()
      .then((next) => {
        if (!current || !mounted.current) return;
        setAccountUnavailable(false);
        setAccount(next);
      })
      .catch((cause: unknown) => {
        hostRef.current.reportError(cause);
        if (current && mounted.current) setAccountUnavailable(true);
      });
    return (): void => {
      current = false;
    };
  }, [client, connected, inProgress, status?.account, accountAttempt]);
  useEffect(() => {
    if (status?.account !== undefined) {
      setAccountUnavailable(false);
      setAccount(status.account);
    } else if (!connected) {
      setAccountUnavailable(false);
      setAccount(undefined);
    }
  }, [connected, status?.account]);
  const afterChange = async (): Promise<void> => {
    await hostRef.current.afterConnectionChange?.();
  };
  const connect = async (): Promise<void> => {
    if (active.current) return;
    active.current = true;
    cancelRequested.current = false;
    setBusy(true);
    setConnecting(true);
    setFailure(null);
    try {
      const next = await client.connect();
      if (mounted.current) setStatus(next);
      await afterChange();
      accountChanged.current?.();
    } catch (cause) {
      if (mounted.current) {
        const shown = hostRef.current.failure(
          cause,
          "Couldn't connect Cursor.",
          'host-leads',
        );
        if (shown && !cancelRequested.current) setFailure(shown);
        const next = await client.status().catch((statusCause: unknown) => {
          hostRef.current.reportError(statusCause);
          return null;
        });
        if (mounted.current && next) setStatus(next);
      }
    } finally {
      active.current = false;
      setBusy(false);
      setConnecting(false);
    }
  };
  const changeAccount = async (
    intent: HarnessCursorAccountIntent,
  ): Promise<void> => {
    if (active.current || !connected) return;
    active.current = true;
    cancelRequested.current = false;
    setBusy(true);
    setChangingAccount(true);
    setFailure(null);
    try {
      const next = await client.changeAccount(intent);
      if (mounted.current) setStatus(next);
      accountChanged.current?.();
    } catch (cause) {
      if (mounted.current) {
        const shown = hostRef.current.failure(
          cause,
          "Couldn't change the Cursor account.",
          'host-leads',
        );
        if (shown && !cancelRequested.current) setFailure(shown);
        setAccount(undefined);
        const next = await client.status().catch((statusCause: unknown) => {
          hostRef.current.reportError(statusCause);
          return null;
        });
        if (mounted.current)
          setStatus((prev) =>
            next
              ? { ...next, account: undefined }
              : prev && { ...prev, account: undefined },
          );
        accountChanged.current?.();
      }
    } finally {
      active.current = false;
      setBusy(false);
      setChangingAccount(false);
    }
  };
  const disconnect = async (): Promise<void> => {
    if (active.current) return;
    active.current = true;
    setBusy(true);
    setFailure(null);
    try {
      await client.disconnect();
      const next = await client.status();
      if (mounted.current) setStatus(next);
      await afterChange();
    } catch (cause) {
      const shown = hostRef.current.failure(
        cause,
        "Couldn't disconnect Cursor.",
        'fallback',
      );
      if (shown && mounted.current) setFailure(shown);
    } finally {
      active.current = false;
      setBusy(false);
    }
  };
  const cancel = (): void => {
    cancelRequested.current = true;
    void client.cancel().catch((cause: unknown) => {
      const shown = hostRef.current.failure(
        cause,
        "Couldn't stop Cursor setup.",
        'fallback',
      );
      if (shown && mounted.current) setFailure(shown);
    });
  };
  return {
    status,
    statusFailed,
    recheckStatus: (): void => {
      setStatusFailed(false);
      setStatusAttempt((attempt) => attempt + 1);
    },
    account,
    accountUnavailable,
    busy,
    connecting,
    changingAccount,
    connected,
    inProgress,
    failure,
    connect,
    changeAccount,
    disconnect,
    cancel,
    retryAccount: (): void => {
      setAccountUnavailable(false);
      setAccountAttempt((attempt) => attempt + 1);
    },
    dismissFailure: (): void => setFailure(null),
    isActive: (): boolean => active.current,
  };
}

export interface CursorConnectionRowProps {
  readonly state: CursorConnectionState;
  readonly plan?: string;
  readonly signedInDetail?: ReactNode;
  readonly titleBadge?: ReactNode;
}

export function CursorConnectionRow({
  state,
  plan,
  signedInDetail,
  titleBadge,
}: CursorConnectionRowProps): JSX.Element | null {
  const host = useHarnessSetupHost();
  const {
    status,
    account,
    accountUnavailable,
    busy,
    connecting,
    changingAccount,
    connected,
    inProgress,
  } = state;
  if (!status?.supported) return null;
  const { computer } = host.wording;
  const settingUp = !connected || connecting;
  const downloadSize =
    !status.installed && status.archiveBytes
      ? `${Math.round(status.archiveBytes / 1_000_000)}MB download · `
      : '';
  const description = !inProgress
    ? busy
      ? 'Disconnecting…'
      : connected
        ? undefined
        : `${downloadSize}Your Cursor plan and usage limits apply`
    : status.phase === 'downloading'
      ? `Downloading Cursor${status.percent === undefined ? '…' : `… ${status.percent}%`}`
      : status.phase === 'verifying'
        ? 'Verifying download…'
        : status.phase === 'installing'
          ? 'Installing Cursor…'
          : status.phase === 'signing-out'
            ? 'Signing out of Cursor…'
            : status.phase === 'signing-in'
              ? status.signInUrl
                ? `Open the Cursor login on ${host.wording.cursorSignInDevice} to finish`
                : 'Finish logging in with your browser'
              : changingAccount
                ? 'Checking the Cursor login…'
                : 'Preparing Cursor…';
  const action = settingUp ? (
    <Tooltip
      label="Connects a separate, tested copy of Cursor for this app. Your existing Cursor installation keeps its own updates."
      contentClassName="max-w-64 whitespace-normal"
    >
      <Button
        size="compact"
        data-testid="cursor-connect"
        disabled={busy}
        onClick={(): void => {
          void state.connect();
        }}
      >
        Connect
      </Button>
    </Tooltip>
  ) : accountUnavailable ? (
    <Button
      size="compact"
      data-testid="cursor-account-retry"
      disabled={busy}
      onClick={state.retryAccount}
    >
      Check again
    </Button>
  ) : account === undefined ? null : (
    <Tooltip
      label={
        account === null
          ? 'Opens your browser to log in to Cursor.'
          : host.computerPlatform === undefined ||
              host.computerPlatform === 'darwin'
            ? `Signs out the Cursor CLI on ${computer}, then opens your browser to log in to Cursor.`
            : `Signs out Cursor in ${host.wording.cursorAppSignIn}, then opens your browser to log in to Cursor. A Cursor CLI you installed yourself stays signed in.`
      }
      contentClassName="max-w-64 whitespace-normal"
    >
      <ProviderRowAction
        data-testid="cursor-change-account"
        aria-label={
          account === null ? 'Log in to Cursor' : 'Change Cursor account'
        }
        disabled={busy}
        onClick={(): void => {
          void state.changeAccount(account === null ? 'sign-in' : 'change');
        }}
      >
        {account === null ? 'Log in' : 'Change account'}
      </ProviderRowAction>
    </Tooltip>
  );
  const failure = harnessRowFailure(state.failure, 'cursor-connection-error');
  if (settingUp && !inProgress) {
    return (
      <>
        <SettingsButtonRow
          trailing="add"
          rowTestId="cursor-connection"
          data-testid="cursor-connect"
          aria-label="Connect Cursor"
          disabled={busy}
          tooltip="Connects a separate, tested copy of Cursor for this app. Your existing Cursor installation keeps its own updates."
          onClick={(): void => {
            void state.connect();
          }}
          label={
            <SettingsMarkLabel
              mark={
                <CursorIcon
                  size="md"
                  data-testid="cursor-connection-logo"
                  className="shrink-0 fg-primary"
                />
              }
              title="Cursor"
              badge={titleBadge}
              subtitle={
                failure ? (
                  <SettingsRowFailureText failure={failure} />
                ) : description ? (
                  <span
                    role="status"
                    data-testid="cursor-connection-status"
                    className="block"
                  >
                    {description}
                  </span>
                ) : undefined
              }
            />
          }
          {...(failure?.details === undefined
            ? {}
            : { action: <SettingsRowFailureActions failure={failure} /> })}
        />
      </>
    );
  }
  return (
    <SettingsRowsRow
      dataTestId="cursor-connection"
      label={
        <SettingsMarkLabel
          mark={
            <CursorIcon
              size="md"
              data-testid="cursor-connection-logo"
              className="shrink-0 fg-primary"
            />
          }
          title="Cursor"
          badge={titleBadge}
          subtitle={
            failure ? (
              <SettingsRowFailureText failure={failure} />
            ) : description || (connected && !inProgress && !busy) ? (
              <>
                {description && (
                  <span
                    role="status"
                    data-testid="cursor-connection-status"
                    className="block"
                  >
                    {description}
                  </span>
                )}
                {connected && !inProgress && !busy && (
                  <span
                    role="status"
                    data-testid="cursor-connection-account"
                    className="block"
                  >
                    {accountUnavailable ? (
                      'Could not check the Cursor login'
                    ) : account === undefined ? (
                      'Checking login…'
                    ) : account === null ? (
                      'Log in to use your Cursor account'
                    ) : (
                      <>
                        {account.email ? (
                          <>
                            Signed in as{' '}
                            <span className={REPLAY_BLOCK_CLASS}>
                              {account.email}
                            </span>
                          </>
                        ) : (
                          'Signed in'
                        )}
                        {plan ? ` · ${plan}` : null}
                      </>
                    )}
                  </span>
                )}
              </>
            ) : undefined
          }
        />
      }
      control={
        <>
          {failure ? <SettingsRowFailureActions failure={failure} /> : null}
          {inProgress && status.phase === 'signing-in' && status.signInUrl && (
            <Button
              size="compact"
              variant="secondary"
              data-testid="cursor-open-sign-in"
              onClick={(): void => {
                if (status.signInUrl)
                  host.openSignInLink(status.signInUrl, 'cursor');
              }}
            >
              Open login
            </Button>
          )}
          {inProgress && (
            <Button
              size="compact"
              variant="secondary"
              data-testid="cursor-connect-cancel"
              onClick={state.cancel}
            >
              Cancel
            </Button>
          )}
          {inProgress || busy ? null : action}
          {connected && !inProgress && !busy ? (
            <DetailMoreMenu
              name="Cursor"
              variant="ghost"
              placement="bottom-right"
              triggerTestId="cursor-more"
              menuTestId="cursor-menu"
              items={[
                {
                  id: 'disconnect',
                  label: 'Disconnect',
                  icon: <LogoutIcon size={16} aria-hidden />,
                  testId: 'cursor-disconnect',
                  onSelect: (): void => {
                    void state.disconnect();
                  },
                  destructive: true,
                },
              ]}
            />
          ) : null}
        </>
      }
    >
      {connected &&
        !inProgress &&
        account !== undefined &&
        account !== null &&
        signedInDetail}
    </SettingsRowsRow>
  );
}
