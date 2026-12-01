'use client';

import { useEffect, useRef, useState, type JSX, type ReactNode } from 'react';
import type { HarnessSetupClient } from '@canopy/app-core';
import type { HarnessOpenCodeStatus } from '@canopy/protocol/remote-control/harness-setup';
import {
  Button,
  DetailMoreMenu,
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
import { ProviderRowAction } from './ProviderRowAction';

/**
 * The OpenCode provider row: Connect downloads OpenCode, and "Sign in to a
 * provider" runs OpenCode's own sign-in through the host's sign-in surface.
 * `onSignInClosed` runs when that sign-in closes, so the host can load the
 * provider's models again. Nothing renders while OpenCode is unsupported on
 * the computer.
 */
export function OpenCodeConnectionRow({
  client,
  onSignInClosed,
  frame = (row): ReactNode => row,
  titleBadge,
  hostStatus,
}: {
  readonly client: HarnessSetupClient['opencode'];
  /**
   * The status a host has read, such as a page that read it to place the
   * row. The row then shows the host's reads and never reads the status
   * itself, so it cannot disagree with where the host listed it.
   */
  readonly hostStatus?: HarnessOpenCodeStatus;
  /**
   * A `Badge` after the provider's name, such as the host's mark for a
   * provider that is still in preview.
   */
  readonly titleBadge?: ReactNode;
  readonly onSignInClosed?: () => void;
  /**
   * Wraps the row when it renders, such as in its own section; nothing is
   * framed while OpenCode is unsupported.
   */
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
  // False while the row is unmounted or its page is kept hidden: a hidden
  // page's effects are cleaned up and run again when it is shown, and the
  // row's state survives the hide.
  const mounted = useRef(true);
  const operation = useRef(false);
  // A cancelled setup rejects with an abort; that is the person's choice, not
  // a failure to report.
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
        // Leaving stops the setup, as Cancel does: its rejection is no
        // failure to show, even when it arrives after the page is back.
        cancelRequested.current = true;
        void client.cancel().catch((reason: unknown) => {
          hostRef.current.reportError(reason);
        });
      }
    };
  }, [client]);
  useEffect(() => {
    if (hostStatus !== undefined) {
      // A setup in flight reports its own progress.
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
      // Never guarded: a row hidden when the action ended is shown again with
      // this state, and nothing else would clear the flag.
      setBusy(false);
    }
  };
  if (status && !status.supported) return null;
  const connected = status?.enabled && status.installed;
  // Before OpenCode is connected the line says what Connect costs, so no
  // paragraph stands under the row.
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
  // A failure takes the subtitle's place; it clears when the next action
  // starts.
  const rowFailure = harnessRowFailure(failure, 'opencode-connection-error');
  const subtitle = rowFailure ? (
    <SettingsRowFailureText failure={rowFailure} />
  ) : (
    <span role="status" data-testid="opencode-connection-status">
      {label}
    </span>
  );
  // Not installed and nothing running: the whole row connects, with the plus
  // of a provider not set up yet. Once OpenCode is installed the row has two
  // actions (connect, and sign in to a provider), so it keeps its buttons.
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
              {/* While something runs, Cancel is the row's one action.
                  Connected: the providers action as a capsule, then the
                  More menu with Disconnect, as on every connected provider
                  row. Installed but not connected keeps its two actions. */}
              {busy || !status ? null : connected ? (
                <>
                  <ProviderRowAction
                    data-testid="opencode-provider-login"
                    onClick={() => setLogin(true)}
                  >
                    Manage providers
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
                      Sign in to a provider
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
