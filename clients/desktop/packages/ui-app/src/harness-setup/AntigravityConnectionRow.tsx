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

export interface AntigravityRuntimeState {
  readonly runtime: HarnessAntigravityRuntimeStatus | undefined;
  readonly installing: boolean;
  readonly runtimeError: string | undefined;
  readonly install: (connectAfterInstall?: boolean) => Promise<void>;
  readonly cancelInstall: () => void;
  readonly checkInstall: () => Promise<void>;
}

export function useAntigravityRuntime(
  client: HarnessSetupClient['antigravity'],
  options: {
    readonly onInstalled?: (
      connectAfterInstall: boolean,
      status: HarnessAntigravityRuntimeStatus,
    ) => Promise<void> | void;
    readonly newOperationId?: () => string;
    readonly hostStatus?: HarnessAntigravityRuntimeStatus | null;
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
  const mounted = useRef(true);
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
      setInstalling(false);
    }
    if (!final || !mounted.current) return;
    setRuntime(final);
    if (final.phase === 'installed')
      await onInstalled.current?.(connectAfterInstall, final);
  };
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

function useAntigravityRuntimeParts(state: AntigravityRuntimeState): {
  readonly label: string | undefined;
  readonly action: JSX.Element | null;
  readonly failure: ReactNode;
} {
  const host = useHarnessSetupHost();
  const { runtime, installing, runtimeError } = state;
  const installingElsewhere =
    !installing &&
    (runtime?.phase === 'downloading' || runtime?.phase === 'verifying');
  const inProgress = installing || installingElsewhere;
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
  readonly connected: boolean;
  readonly signInUnknown?: boolean;
  readonly disconnected: boolean;
  readonly busy: boolean;
  readonly onRefresh: () => void;
  readonly onDisconnect?: () => void;
  readonly onReconnect?: () => void;
  readonly signInOpen: boolean;
  readonly onSignInOpenChange: (open: boolean) => void;
  readonly error?: ReactNode;
  readonly titleBadge?: ReactNode;
}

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
                  <span data-testid="antigravity-runtime">
                    {cliInstalled
                      ? 'Log in with your personal Google account'
                      : 'Installs the Antigravity CLI · Log in with your personal Google account'}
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
