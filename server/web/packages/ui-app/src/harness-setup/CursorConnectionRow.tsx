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

/** The Cursor row's state and actions, shared by every host. */
export interface CursorConnectionState {
  /** `null` until the first status read answers. */
  readonly status: HarnessCursorStatus | null;
  /** The status read failed; `recheckStatus` reads it again. */
  readonly statusFailed: boolean;
  readonly recheckStatus: () => void;
  /** `undefined` while the account has not been read for this connection. */
  readonly account: HarnessCursorAccount | null | undefined;
  /** A read that failed: never treated as a sign-out. */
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
  /** Whether an operation is running; read synchronously by action routers. */
  readonly isActive: () => boolean;
}

/**
 * Cursor's connection on the computer: the cheap status read, the account
 * probe once connected, Connect, account changes, Disconnect and Cancel.
 * `onAccountChanged` runs after anything that may change the signed-in
 * account, so a host can refresh what it shows about that account's plan.
 */
export function useCursorConnection(
  client: CursorClient,
  options: {
    readonly onAccountChanged?: () => void;
    /**
     * The status a host has read, such as a page that read it to place the
     * row. The row then shows the host's reads and never reads the status
     * itself, so it cannot disagree with where the host listed it.
     */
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
  // A read that failed is not a sign-out: the button that state offers signs
  // the shared credential store out, so it must never appear on a guess.
  const [accountUnavailable, setAccountUnavailable] = useState(false);
  // Nothing else changes when the cause of a failed read clears, so the retry
  // affordance re-arms the probe effect itself.
  const [accountAttempt, setAccountAttempt] = useState(0);
  const [failure, setFailure] = useState<HarnessSetupFailure | null>(null);
  const connected = Boolean(status?.enabled && status.installed);
  const inProgress = connecting || changingAccount;
  const active = useRef(false);
  const cancelRequested = useRef(false);
  // False while the row is unmounted or its page is kept hidden: a hidden
  // page's effects are cleaned up and run again when it is shown, and the
  // row's state survives the hide.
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
        // Leaving stops the setup, as Cancel does: its rejection is no
        // failure to show, even when it arrives after the page is back.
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
      // A setup or an account change in flight reports its own progress.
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
        // The row's own read failed: it says so and offers the read again
        // (`retryStatus`). A host that supplies the status reports its own.
        if (current && mounted.current) setStatusFailed(true);
      });
    return (): void => {
      current = false;
    };
  }, [client, hostStatus, statusAttempt]);
  // The cheap status read never runs the runtime, so the signed-in account is
  // probed separately once the row knows the runtime is connected; results
  // that did probe (Connect, Change account) carry the account themselves.
  useEffect(() => {
    // A setup or an account change owns the CLI while it runs, and its own
    // result carries the account, so probing under it would only fail.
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
        // The row shows the failed read with Check again.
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
        // An intentional Cancel rejects the connect call; that is not a failure.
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
      // Never guarded: a row hidden when the setup ended is shown again with
      // this state, and nothing else would clear the flags.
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
        // Cancel is not a failure, but sign-out already happened: re-read the
        // account so the row offers sign-in instead of claiming one.
        const shown = hostRef.current.failure(
          cause,
          "Couldn't change the Cursor account.",
          'host-leads',
        );
        if (shown && !cancelRequested.current) setFailure(shown);
        // A sign-out may already have happened, so stop naming the old
        // account immediately; clearing both re-arms the probe effect, which
        // owns the re-read. A second explicit read here would only race it.
        setAccount(undefined);
        const next = await client.status().catch((statusCause: unknown) => {
          hostRef.current.reportError(statusCause);
          return null;
        });
        if (mounted.current)
          setStatus((prev) =>
            next
              ? { ...next, account: undefined }
              : // Without this the stale account survives on `status`, and the
                // probe effect bails on it forever: no account line, no
                // button, and no way back but leaving the page.
                prev && { ...prev, account: undefined },
          );
        // The sign-out may have run before the cancel, so the plan on record
        // may belong to a session that no longer exists.
        accountChanged.current?.();
      }
    } finally {
      active.current = false;
      // Never guarded, as in `connect`.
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
      // Never guarded, as in `connect`.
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
  /**
   * The signed-in account's plan, when the host knows it for this account
   * (the desktop's usage read). The row shows it after the account.
   */
  readonly plan?: string;
  /** Detail under a signed-in account, such as what carries over. */
  readonly signedInDetail?: ReactNode;
  /**
   * A `Badge` after the provider's name, such as the host's mark for a
   * provider that is still in preview.
   */
  readonly titleBadge?: ReactNode;
}

/**
 * The Cursor provider row: the mark, the name over one line of state, and one
 * account action on the trailing edge. Before Cursor is connected the line
 * says what Connect costs (the download and whose plan applies), and what
 * Connect installs is its button's hint, so nothing stands under the row. A
 * failed account read offers its retry there instead of a sign-out it cannot
 * justify; an unanswered read offers nothing yet. Nothing renders while
 * Cursor is unsupported on the computer.
 */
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
  // The size is only news before the archive exists.
  const settingUp = !connected || connecting;
  const downloadSize =
    !status.installed && status.archiveBytes
      ? `${Math.round(status.archiveBytes / 1_000_000)}MB download · `
      : '';
  // A settled connection has no line of its own, as on the Claude and Codex
  // rows: the signed-in line under the name already says it. Before that,
  // the line answers what Connect costs.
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
                ? `Open the Cursor sign-in on ${host.wording.cursorSignInDevice} to finish`
                : 'Finish signing in with your browser'
              : changingAccount
                ? // The pre-flight read can take seconds and can refuse, so
                  // this must not claim a sign-out that has not run.
                  'Checking the Cursor sign-in…'
                : 'Preparing Cursor…';
  const action = settingUp ? (
    // The hint answers what Connect installs, without a paragraph.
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
    // The hint keeps the side effect discoverable without a paragraph. Only
    // macOS shares the credential store (the Keychain) with the person's own
    // Cursor CLI; on Linux and Windows the sign-in lives in the app's private
    // profile, so only that sign-in is signed out. A computer whose system
    // isn't known gets the macOS warning, the wider of the two.
    // A filled capsule, as on the Claude and Codex rows.
    <Tooltip
      label={
        account === null
          ? 'Opens your browser to sign in to Cursor.'
          : host.computerPlatform === undefined ||
              host.computerPlatform === 'darwin'
            ? `Signs out the Cursor CLI on ${computer}, then opens your browser to sign in to Cursor.`
            : `Signs out Cursor in ${host.wording.cursorAppSignIn}, then opens your browser to sign in to Cursor. A Cursor CLI you installed yourself stays signed in.`
      }
      contentClassName="max-w-64 whitespace-normal"
    >
      <ProviderRowAction
        data-testid="cursor-change-account"
        aria-label={
          account === null ? 'Sign in to Cursor' : 'Change Cursor account'
        }
        disabled={busy}
        onClick={(): void => {
          void state.changeAccount(account === null ? 'sign-in' : 'change');
        }}
      >
        {account === null ? 'Sign in' : 'Change account'}
      </ProviderRowAction>
    </Tooltip>
  );
  // A failure takes the subtitle's place; it clears when the next action
  // starts.
  const failure = harnessRowFailure(state.failure, 'cursor-connection-error');
  // Not connected and nothing running: the whole row connects, with the
  // plus of a provider not set up yet. The hint answers what Connect
  // installs.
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
                      'Could not check the Cursor sign-in'
                    ) : account === undefined ? (
                      'Checking sign-in…'
                    ) : account === null ? (
                      'Sign in to use your Cursor account'
                    ) : (
                      // One line, as on the Claude / Codex rows: the account,
                      // then the plan after a middle dot when it is known.
                      // Session replay blocks only the email.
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
          {/* A sign-in started from a controller sends its link here instead
              of opening the computer's browser. */}
          {inProgress && status.phase === 'signing-in' && status.signInUrl && (
            <Button
              size="compact"
              variant="secondary"
              data-testid="cursor-open-sign-in"
              onClick={(): void => {
                // The other computer checked the link before sending it;
                // the host checks again before opening it.
                if (status.signInUrl)
                  host.openSignInLink(status.signInUrl, 'cursor');
              }}
            >
              Open sign-in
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
          {/* While something runs, Cancel is the row's one action: a
              disabled Connect or Change account beside it says nothing. */}
          {inProgress || busy ? null : action}
          {/* The rest of what a connected Cursor offers, in the More menu
              every connected provider row ends with. */}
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
      {/* Only under a signed-in account: a connected runtime with no account
          is still asked to sign in. */}
      {connected &&
        !inProgress &&
        account !== undefined &&
        account !== null &&
        signedInDetail}
    </SettingsRowsRow>
  );
}
