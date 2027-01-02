'use client';

import { useEffect, useRef, useState, type JSX, type ReactNode } from 'react';
import type { HarnessSetupClient } from '@canopy/app-core';
import type { HarnessOpenCodeStatus } from '@canopy/protocol/remote-control/harness-setup';
import {
  Button,
  DetailMoreMenu,
  ProviderRowAction,
  SettingsButtonRow,
  SettingsMarkLabel,
  SettingsRowFailureActions,
  SettingsRowFailureText,
  SettingsRowsRow,
} from '@canopy/ui-shared/components';
import { ModelProviderIcon } from '@canopy/ui-shared';
import { LogoutIcon } from '@canopy/ui-shared/icons/AppIcons';
import {
  harnessRowFailure,
  useHarnessSetupHost,
  type HarnessSetupFailure,
} from './host';

export function OpenCodeConnectionRow({
  client,
  onSignInClosed,
  frame = (row): ReactNode => row,
  titleBadge,
  hostStatus,
}: {
  readonly client: HarnessSetupClient['opencode'];
  readonly hostStatus?: HarnessOpenCodeStatus;
  readonly titleBadge?: ReactNode;
  readonly onSignInClosed?: () => void;
  readonly frame?: (row: JSX.Element) => ReactNode;
}): ReactNode {
  const host = useHarnessSetupHost();
  const hostRef = useRef(host);
  hostRef.current = host;
  const [status, setStatus] = useState<HarnessOpenCodeStatus | undefined>(
    hostStatus,
  );
  const [login, setLogin] = useState(false);
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState<HarnessSetupFailure | null>(null);
  const mounted = useRef(true);
  const operation = useRef(false);
  const cancelRequested = useRef(false);
  useEffect(() => {
    mounted.current = true;
    const off = client.onProgress((value) => {
      if (mounted.current) setStatus(value);
    });
    return (): void => {
      mounted.current = false;
      off();
      if (operation.current) {
        cancelRequested.current = true;
        void client.cancel().catch((reason: unknown) => {
          hostRef.current.reportError(reason);
        });
      }
    };
  }, [client]);
  useEffect(() => {
    if (hostStatus !== undefined) {
      if (!operation.current) setStatus(hostStatus);
      return undefined;
    }
    let current = true;
    void client
      .status()
      .then((value) => {
        if (current && mounted.current && !operation.current) setStatus(value);
      })
      .catch((reason: unknown) => {
        const shown = hostRef.current.failure(
          reason,
          "Couldn't check OpenCode setup. Reopen this page to check again.",
          'fallback',
        );
        if (shown && current && mounted.current) setFailure(shown);
      });
    return (): void => {
      current = false;
    };
  }, [client, hostStatus]);
  const act = async (kind: 'connect' | 'disconnect'): Promise<void> => {
    if (operation.current) return;
    operation.current = true;
    cancelRequested.current = false;
    setBusy(true);
    setFailure(null);
    try {
      await client[kind]();
      const next = await client.status();
      await hostRef.current.afterConnectionChange?.();
      if (mounted.current) setStatus(next);
    } catch (reason) {
      const shown = hostRef.current.failure(
        reason,
        kind === 'connect'
          ? "Couldn't connect OpenCode."
          : "Couldn't disconnect OpenCode.",
        'host-leads',
      );
      if (shown && mounted.current && !cancelRequested.current)
        setFailure(shown);
    } finally {
      operation.current = false;
      setBusy(false);
    }
  };
  if (status && !status.supported) return null;
  const connected = status?.enabled && status.installed;
  const downloadSize = status?.archiveBytes
    ? ` · ${Math.round(status.archiveBytes / 1_000_000)} MB download`
    : '';
  const label = !status
    ? 'Checking setup…'
    : !busy
      ? connected
        ? 'OpenCode connected'
        : `Uses your OpenCode providers and their billing${downloadSize}`
      : status.phase === 'downloading'
        ? `Downloading OpenCode${status.percent === undefined ? '…' : `… ${status.percent}%`}`
        : status.phase === 'discovering'
          ? 'Loading your OpenCode models…'
          : status.phase === 'verifying'
            ? 'Verifying download…'
            : 'Preparing OpenCode…';
  const rowFailure = harnessRowFailure(failure, 'opencode-connection-error');
  const subtitle = rowFailure ? (
    <SettingsRowFailureText failure={rowFailure} />
  ) : (
    <span role="status" data-testid="opencode-connection-status">
      {label}
    </span>
  );
  if (status && !connected && !busy && !status.installed) {
    return (
      <>
        {frame(
          <SettingsButtonRow
            trailing="add"
            rowTestId="opencode-connection"
            data-testid="opencode-connect"
            aria-label="Connect OpenCode"
            onClick={(): void => {
              void act('connect');
            }}
            label={
              <SettingsMarkLabel
                mark={
                  <ModelProviderIcon
                    provider="opencode"
                    size="md"
                    className="shrink-0 fg-primary"
                  />
                }
                title="OpenCode"
                badge={titleBadge}
                subtitle={subtitle}
              />
            }
            {...(rowFailure?.details === undefined
              ? {}
              : {
                  action: <SettingsRowFailureActions failure={rowFailure} />,
                })}
          />,
        )}
      </>
    );
  }
  return (
    <>
      {frame(
        <SettingsRowsRow
          dataTestId="opencode-connection"
          label={
            <SettingsMarkLabel
              mark={
                <ModelProviderIcon
                  provider="opencode"
                  size="md"
                  className="shrink-0 fg-primary"
                />
              }
              title="OpenCode"
              badge={titleBadge}
              subtitle={subtitle}
            />
          }
          control={
            <>
              {rowFailure ? (
                <SettingsRowFailureActions failure={rowFailure} />
              ) : null}
              {busy || !status ? null : connected ? (
                <>
                  <ProviderRowAction
                    data-testid="opencode-provider-login"
                    onClick={() => setLogin(true)}
                  >
                    Manage
                  </ProviderRowAction>
                  <DetailMoreMenu
                    name="OpenCode"
                    variant="ghost"
                    placement="bottom-right"
                    triggerTestId="opencode-more"
                    menuTestId="opencode-menu"
                    items={[
                      {
                        id: 'disconnect',
                        label: 'Disconnect',
                        icon: <LogoutIcon size={16} aria-hidden />,
                        testId: 'opencode-connect',
                        onSelect: (): void => {
                          void act('disconnect');
                        },
                        destructive: true,
                      },
                    ]}
                  />
                </>
              ) : (
                <>
                  <Button
                    size="compact"
                    variant="secondary"
                    data-testid="opencode-connect"
                    onClick={() => {
                      void act('connect');
                    }}
                  >
                    Connect
                  </Button>
                  {status.installed && (
                    <Button
                      size="compact"
                      variant="secondary"
                      data-testid="opencode-provider-login"
                      onClick={() => setLogin(true)}
                    >
                      Log in to a provider
                    </Button>
                  )}
                </>
              )}
              {busy && (
                <Button
                  size="compact"
                  variant="secondary"
                  data-testid="opencode-cancel"
                  onClick={() => {
                    cancelRequested.current = true;
                    void client.cancel().catch((reason: unknown) => {
                      const shown = hostRef.current.failure(
                        reason,
                        "Couldn't cancel OpenCode setup.",
                        'fallback',
                      );
                      if (shown && mounted.current) setFailure(shown);
                    });
                  }}
                >
                  Cancel
                </Button>
              )}
            </>
          }
        />,
      )}
      {login
        ? host.renderSignIn({
            provider: 'opencode',
            onClose: () => {
              setLogin(false);
              onSignInClosed?.();
            },
          })
        : null}
    </>
  );
}
