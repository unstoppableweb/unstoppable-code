'use client';

import { useEffect, useRef, useState, type JSX, type ReactNode } from 'react';
import type { HarnessSetupClient } from '@canopy/app-core';
import type { HarnessAntigravityRuntimeStatus } from '@canopy/protocol/remote-control/harness-setup';
import { ModelProviderIcon } from '@canopy/ui-shared';
import {
  Button,
  GoogleSubscriptionRow,
  SettingsButtonRow,
  SettingsMarkLabel,
  SettingsRowFailureText,
  SettingsRowsRow,
} from '@canopy/ui-shared/components';
import { useHarnessSetupHost } from './host';

/** The managed Antigravity CLI's status and the install this row started. */
export interface AntigravityRuntimeState {
  readonly runtime: HarnessAntigravityRuntimeStatus | undefined;
  readonly installing: boolean;
  readonly runtimeError: string | undefined;
  readonly install: (connectAfterInstall?: boolean) => Promise<void>;
  readonly cancelInstall: () => void;
  /**
   * Reads the status again while an install this row isn't waiting on runs
   * (another surface started it, or this row joined it and then cancelled).
   */
  readonly checkInstall: () => Promise<void>;
}

/**
 * Reads the Antigravity CLI's status and runs its managed install.
 * `onInstalled` runs once an install this row started finishes installed, or
 * Check again finds the managed CLI installed.
 */
export function useAntigravityRuntime(
  client: HarnessSetupClient['antigravity'],
  options: {
    readonly onInstalled?: (
      connectAfterInstall: boolean,
      status: HarnessAntigravityRuntimeStatus,
    ) => Promise<void> | void;
    /** Mints the install's operation id; a UUID. */
    readonly newOperationId?: () => string;
    /**
     * The status a host reads for the row, such as a page that read it to
     * place the row. With it the row never reads the status itself, which
     * can resolve and hash the executable: it starts on this one and follows
     * each newer one the host passes, except while its own install runs.
     * `null` while the host's read is on its way.
     */
    readonly hostStatus?: HarnessAntigravityRuntimeStatus | null;
    /**
     * Reads the status again this often while an install this row didn't
     * start runs, which sends it no progress, until that install ends. Off
     * by default: the runtime line offers Check again instead.
     */
    readonly observeElsewhereMs?: number;
  } = {},
): AntigravityRuntimeState {
  const host = useHarnessSetupHost();
  const hostRef = useRef(host);
  hostRef.current = host;
  const onInstalled = useRef(options.onInstalled);
  onInstalled.current = options.onInstalled;
  const newOperationId = useRef(
    options.newOperationId ?? ((): string => crypto.randomUUID()),
  );
  const hostReads = options.hostStatus !== undefined;
  const hostStatus = options.hostStatus ?? undefined;
  const [runtime, setRuntime] = useState<
    HarnessAntigravityRuntimeStatus | undefined
  >(hostStatus);
  const [installing, setInstalling] = useState(false);
  const [runtimeError, setRuntimeError] = useState<string>();
  // False while the row is unmounted or its page is kept hidden: a hidden
  // page's effects are cleaned up and run again when it is shown, and the
  // row's state survives the hide.
  const mounted = useRef(true);
  // The install this row started; only it can cancel the download.
  const operation = useRef<string | undefined>(undefined);
  useEffect(() => {
    mounted.current = true;
    const off = client.onProgress((status) => {
      if (mounted.current && operation.current) setRuntime(status);
    });
    if (hostReads) {
      return (): void => {
        mounted.current = false;
        off();
        const pending = operation.current;
        if (pending)
          void client.cancel(pending).catch((reason: unknown) => {
            hostRef.current.reportError(reason);
          });
      };
    }
    void client
      .status()
      .then((status) => {
        if (mounted.current && !operation.current) setRuntime(status);
      })
      .catch((reason: unknown) => {
        hostRef.current.reportError(reason);
        if (mounted.current)
          setRuntimeError(
            "Couldn't check the Antigravity CLI. Reopen Settings to check again.",
          );
      });
    return (): void => {
      mounted.current = false;
      off();
      const pending = operation.current;
      if (pending)
        void client.cancel(pending).catch((reason: unknown) => {
          hostRef.current.reportError(reason);
        });
    };
  }, [client, hostReads]);
  // A newer status from the host, while this row runs no install of its own.
  useEffect(() => {
    if (hostStatus !== undefined && !operation.current) setRuntime(hostStatus);
  }, [hostStatus]);
  const observeMs = options.observeElsewhereMs;
  const observing =
    observeMs !== undefined &&
    !installing &&
    (runtime?.phase === 'downloading' || runtime?.phase === 'verifying');
  useEffect(() => {
    if (!observing || observeMs === undefined) return undefined;
    const timer = setInterval(() => {
      if (operation.current) return;
      void client
        .status()
        .then((status) => {
          if (mounted.current && !operation.current) setRuntime(status);
        })
        .catch((reason: unknown) => {
          hostRef.current.reportError(reason);
        });
    }, observeMs);
    return (): void => clearInterval(timer);
  }, [client, observing, observeMs]);
  const install = async (connectAfterInstall = false): Promise<void> => {
    if (operation.current) return;
    const operationId = newOperationId.current();
    operation.current = operationId;
    setInstalling(true);
    setRuntimeError(undefined);
    let final: HarnessAntigravityRuntimeStatus | undefined;
    try {
      final = await client.install(operationId);
    } catch (reason) {
      hostRef.current.reportError(reason);
      if (mounted.current)
        setRuntimeError("Couldn't install the Antigravity CLI. Try again.");
    } finally {
      if (operation.current === operationId) operation.current = undefined;
      // Never guarded: a row hidden when the install ended is shown again
      // with this state, and nothing else would clear the flag.
      setInstalling(false);
    }
    // A hidden row drops the answer: shown again, it takes the host's status
    // or reads its own.
    if (!final || !mounted.current) return;
    setRuntime(final);
    if (final.phase === 'installed')
      await onInstalled.current?.(connectAfterInstall, final);
  };
  // Reads the status again while another surface's install runs; the row
  // gets no progress for an install it isn't waiting on.
  const checkInstall = async (): Promise<void> => {
    setRuntimeError(undefined);
    let status: HarnessAntigravityRuntimeStatus;
    try {
      status = await client.status();
    } catch (reason) {
      hostRef.current.reportError(reason);
      if (mounted.current)
        setRuntimeError("Couldn't check the Antigravity CLI. Try again.");
      return;
    }
    if (!mounted.current || operation.current) return;
    setRuntime(status);
    if (status.phase === 'installed' && status.managed)
      await onInstalled.current?.(false, status);
  };
  const cancelInstall = (): void => {
    const pending = operation.current;
    if (!pending) return;
    void client.cancel(pending).catch((reason: unknown) => {
      hostRef.current.reportError(reason);
      if (mounted.current)
        setRuntimeError("Couldn't cancel the Antigravity CLI download.");
    });
  };
  return {
    runtime,
    installing,
    runtimeError,
    install,
    cancelInstall,
    checkInstall,
  };
}

/**
 * The Antigravity CLI's part of the Antigravity row: its version and state
 * in words for the row's subtitle, the one action that fits it (Install,
 * Cancel or Check again) for the row's trailing edge, and a failed check or
 * install. Progress reaches only the surface that started or joined an
 * install.
 */
function useAntigravityRuntimeParts(state: AntigravityRuntimeState): {
  readonly label: string | undefined;
  readonly action: JSX.Element | null;
  readonly failure: ReactNode;
} {
  const host = useHarnessSetupHost();
  const { runtime, installing, runtimeError } = state;
  // An install this row isn't waiting on (another window started it, or this
  // row joined it and then cancelled, which only detaches) shows as such,
  // with Check again to read its status.
  const installingElsewhere =
    !installing &&
    (runtime?.phase === 'downloading' || runtime?.phase === 'verifying');
  const inProgress = installing || installingElsewhere;
  // A browser never receives the path of the person's own copy, and its
  // wording names none.
  const ownCopyName =
    runtime?.executable ?? host.wording.antigravityOwnCopyFallback;
  const ownCopy = ownCopyName === undefined ? '' : ` at ${ownCopyName}`;
  const label = !runtime
    ? undefined
    : installingElsewhere
      ? 'Another window is installing the Antigravity CLI.'
      : inProgress
        ? runtime.phase === 'verifying'
          ? 'Verifying…'
          : 'Downloading…'
        : runtime.installed && runtime.managed
          ? `Antigravity CLI ${runtime.version}: installed (managed)`
          : runtime.installed
            ? `Antigravity CLI: your own copy${ownCopy} (version checked at launch)`
            : `Antigravity CLI ${runtime.version} isn't installed.`;
  const runtimeFailure =
    runtimeError ?? (inProgress ? undefined : runtime?.error);
  const action = !label ? null : installing ? (
    <Button
      variant="secondary"
      size="compact"
      data-testid="antigravity-runtime-cancel"
      onClick={state.cancelInstall}
    >
      Cancel
    </Button>
  ) : installingElsewhere ? (
    <Button
      variant="secondary"
      size="compact"
      data-testid="antigravity-runtime-check"
      onClick={(): void => {
        void state.checkInstall();
      }}
    >
      Check again
    </Button>
  ) : runtime?.supported && !runtime.managed && !inProgress ? (
    <Button
      variant="secondary"
      size="compact"
      data-testid="antigravity-runtime-install"
      onClick={(): void => {
        void state.install();
      }}
    >
      Install
    </Button>
  ) : null;
  return {
    label,
    action,
    failure: runtimeFailure
      ? host.renderFailure({
          source: 'antigravity-runtime-install',
          failure: { error: runtimeFailure },
        })
      : null,
  };
}

export interface AntigravityConnectionRowProps {
  readonly runtime: AntigravityRuntimeState;
  /** The native session accepted the Google sign-in. */
  readonly connected: boolean;
  readonly signInUnknown?: boolean;
  /** The person disconnected Antigravity from this app. */
  readonly disconnected: boolean;
  readonly busy: boolean;
  /** Re-checks Antigravity and reloads its models. */
  readonly onRefresh: () => void;
  /** Absent where the host can't change the connection setting. */
  readonly onDisconnect?: () => void;
  readonly onReconnect?: () => void;
  /** Whether the sign-in is open; the host decides when it opens itself. */
  readonly signInOpen: boolean;
  readonly onSignInOpenChange: (open: boolean) => void;
  readonly error?: ReactNode;
  /**
   * A `Badge` after the provider's name, such as the host's mark for a
   * provider that is still in preview.
   */
  readonly titleBadge?: ReactNode;
}

/**
 * The Antigravity provider row: the Google sign-in, the managed CLI and the
 * connection setting, as one line of state under the name with their actions
 * on the trailing edge. The sign-in runs Antigravity's own sign-in through
 * the host's sign-in surface; closing it re-checks the models.
 */
export function AntigravityConnectionRow({
  runtime,
  connected,
  signInUnknown = false,
  disconnected,
  busy,
  onRefresh,
  onDisconnect,
  onReconnect,
  signInOpen,
  onSignInOpenChange,
  error,
  titleBadge,
}: AntigravityConnectionRowProps): JSX.Element {
  const host = useHarnessSetupHost();
  const cli = useAntigravityRuntimeParts(runtime);
  const cliInstalled = runtime.runtime?.installed === true;
  const signIn = signInOpen
    ? host.renderSignIn({
        provider: 'antigravity',
        onClose: (): void => {
          onSignInOpenChange(false);
          onRefresh();
        },
      })
    : null;
  const installingElsewhere =
    !runtime.installing &&
    (runtime.runtime?.phase === 'downloading' ||
      runtime.runtime?.phase === 'verifying');
  // The install this row started, before an account is connected: one line
  // of progress and Cancel, like every provider while it sets up.
  if (
    runtime.runtime?.supported === true &&
    !connected &&
    !disconnected &&
    runtime.installing
  ) {
    return (
      <>
        <SettingsRowsRow
          dataTestId="google-subscription-connection"
          label={
            <SettingsMarkLabel
              mark={<ModelProviderIcon provider="antigravity" size="md" />}
              title="Antigravity"
              badge={titleBadge}
              subtitle={
                <span role="status" data-testid="antigravity-runtime">
                  {runtime.runtime.phase === 'downloading'
                    ? 'Downloading the Antigravity CLI…'
                    : runtime.runtime.phase === 'verifying'
                      ? 'Verifying download…'
                      : 'Installing the Antigravity CLI…'}
                </span>
              }
            />
          }
          control={cli.action}
        />
        {signIn}
      </>
    );
  }
  // Not connected and nothing running: the whole row connects, with the plus
  // of a provider not set up yet, like every other provider (Daniil,
  // 2026-11-26). A failed install or check takes the subtitle's place.
  if (
    runtime.runtime?.supported === true &&
    !connected &&
    !disconnected &&
    !busy &&
    !(cliInstalled && signInUnknown) &&
    !runtime.installing &&
    !installingElsewhere
  ) {
    const failure = runtime.runtimeError ?? runtime.runtime.error;
    return (
      <>
        <SettingsButtonRow
          trailing="add"
          rowTestId="google-subscription-connection"
          data-testid="antigravity-connect"
          aria-label="Connect Antigravity"
          onClick={(): void => {
            if (cliInstalled) {
              onSignInOpenChange(true);
              return;
            }
            void runtime.install(true);
          }}
          label={
            <SettingsMarkLabel
              mark={<ModelProviderIcon provider="antigravity" size="md" />}
              title="Antigravity"
              badge={titleBadge}
              subtitle={
                failure ? (
                  <SettingsRowFailureText
                    failure={{
                      message: failure,
                      errorSource: 'antigravity-connection-error',
                      testId: 'antigravity-connection-error',
                    }}
                  />
                ) : (
                  // The CLI's state, under the id every form of the row
                  // gives it.
                  <span data-testid="antigravity-runtime">
                    {cliInstalled
                      ? 'Sign in with your personal Google account'
                      : 'Installs the Antigravity CLI · Sign in with your personal Google account'}
                  </span>
                )
              }
            />
          }
        >
          {error}
        </SettingsButtonRow>
        {signIn}
      </>
    );
  }
  return (
    <>
      <GoogleSubscriptionRow
        markLabel
        connected={connected && !disconnected}
        signInUnknown={cliInstalled && signInUnknown}
        disconnected={disconnected}
        appName={host.appName}
        busy={busy}
        {...(onDisconnect ? { onDisconnect } : {})}
        {...(onReconnect ? { onReconnect } : {})}
        onSignIn={(): void => onSignInOpenChange(true)}
        onRefresh={onRefresh}
        {...(cli.label ? { runtimeLabel: cli.label } : {})}
        runtimeAction={cli.action}
        runtime={cli.failure}
        error={error}
        titleBadge={titleBadge}
      />
      {signIn}
    </>
  );
}
