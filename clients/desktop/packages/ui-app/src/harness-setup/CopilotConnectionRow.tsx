'use client';

import { useEffect, useRef, useState, type JSX, type ReactNode } from 'react';
import type { HarnessSetupClient } from '@canopy/app-core';
import type { HarnessCopilotStatus } from '@canopy/protocol/remote-control/harness-setup';
import {
  Button,
  CopyButton,
  DetailMoreMenu,
  ProviderRowAction,
  SettingsButtonRow,
  SettingsMarkLabel,
  SettingsRowFailureActions,
  SettingsRowFailureText,
  SettingsRowsRow,
  Surface,
} from '@canopy/ui-shared/components';
import { GitHubIcon, LogoutIcon } from '@canopy/ui-shared/icons/AppIcons';
import { REPLAY_BLOCK_CLASS } from '@canopy/ui-shared/lib/replay-privacy';
import {
  harnessRowFailure,
  useHarnessSetupHost,
  type HarnessSetupFailure,
} from './host';

const ACTION_FAILED: Readonly<
  Record<'connect' | 'disconnect' | 'changeAccount', string>
> = {
  connect: "Couldn't connect Copilot.",
  disconnect: "Couldn't disconnect Copilot.",
  changeAccount: "Couldn't change the Copilot account.",
};

/**
 * The GitHub Copilot provider row. Connect downloads the runtime and runs
 * GitHub's device flow: the code and the GitHub page show here, so the
 * person enters the code wherever they are. While Copilot is unsupported on
 * the computer, a Linux computer shows the row as not available yet, and
 * other computers render nothing.
 */
export function CopilotConnectionRow({
  client,
  frame = (row): ReactNode => row,
  titleBadge,
  hostStatus,
}: {
  readonly client: HarnessSetupClient['copilot'];
  /**
   * The status a host has read, such as a page that read it to place the
   * row. The row then shows the host's reads and never reads the status
   * itself, so it cannot disagree with where the host listed it.
   */
  readonly hostStatus?: HarnessCopilotStatus;
  /**
   * A `Badge` after the provider's name, such as the host's mark for a
   * provider that is still in preview.
   */
  readonly titleBadge?: ReactNode;
  /**
   * Wraps the row when it renders, such as in its own section; nothing is
   * framed while nothing renders.
   */
  readonly frame?: (row: JSX.Element) => ReactNode;
}): ReactNode {
  const host = useHarnessSetupHost();
  const hostRef = useRef(host);
  hostRef.current = host;
  const [status, setStatus] = useState<HarnessCopilotStatus | undefined>(
    hostStatus,
  );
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
  // The failure the check below put up. A later check that ends clean (a
  // page kept hidden checks again each time it is shown) ends that one, and
  // leaves an action's failure alone.
  const checkFailure = useRef<HarnessSetupFailure | null>(null);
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
    // A setup in flight reports its own progress.
    if (hostStatus !== undefined && operation.current) return undefined;
    let current = true;
    const failCheck = (shown: HarnessSetupFailure): void => {
      checkFailure.current = shown;
      setFailure(shown);
    };
    const passCheck = (): void => {
      const ended = checkFailure.current;
      checkFailure.current = null;
      if (ended) setFailure((now) => (now === ended ? null : now));
    };
    const read =
      hostStatus === undefined ? client.status() : Promise.resolve(hostStatus);
    void read
      .then(async (value) => {
        if (!current || !mounted.current) return;
        setStatus(value);
        if (!(value.enabled && value.installed)) {
          passCheck();
          return;
        }
        const account = await client.account();
        if (!current || !mounted.current || operation.current) return;
        if (
          !account ||
          account.host !== value.account?.host ||
          account.login !== value.account?.login
        ) {
          setStatus({
            ...value,
            enabled: false,
            account: null,
            phase: 'idle',
          });
          failCheck({
            error:
              'Copilot sign-in changed. Reconnect the account you want to use.',
          });
        } else {
          passCheck();
        }
      })
      .catch((reason: unknown) => {
        const shown = hostRef.current.failure(
          reason,
          "Couldn't check Copilot setup. Reopen this page to check again.",
          'fallback',
        );
        if (shown && current && mounted.current && !operation.current)
          failCheck(shown);
      });
    return (): void => {
      current = false;
    };
  }, [client, hostStatus]);

  const act = async (
    kind: 'connect' | 'disconnect' | 'changeAccount',
  ): Promise<void> => {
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
      // The computer writes its own sentences (a declined sign-in, a blocking
      // policy), which lead; raw text leaves ours leading.
      const shown = hostRef.current.failure(
        reason,
        ACTION_FAILED[kind],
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
  if (status && !status.supported) {
    // A Linux computer without a Copilot pin says so rather than hide the
    // provider. Other computers without a pin keep hiding it, as before.
    if (host.computerPlatform !== 'linux') return null;
    return frame(
      <SettingsRowsRow
        dataTestId="copilot-connection"
        label={
          <span className="inline-flex items-center gap-2">
            <GitHubIcon size="md" className="shrink-0 fg-primary" aria-hidden />
            GitHub Copilot
          </span>
        }
        description={
          <span
            role="status"
            data-testid="copilot-connection-status"
            className="block"
          >
            Not available on Linux yet
          </span>
        }
        control={
          <Button size="compact" disabled data-testid="copilot-connect">
            Connect Copilot
          </Button>
        }
      />,
    );
  }
  const connected = status?.enabled && status.installed;
  // Before Copilot is connected the line says what Connect costs, so no
  // paragraph stands under the row.
  const downloadSize = status?.archiveBytes
    ? `${Math.round(status.archiveBytes / 1_000_000)}MB download · `
    : '';
  const label = !status
    ? 'Checking setup…'
    : !busy
      ? connected
        ? 'Copilot connected'
        : `${downloadSize}Your Copilot plan and usage limits apply`
      : status.phase === 'downloading'
        ? `Downloading Copilot${status.percent === undefined ? '…' : `… ${status.percent}%`}`
        : status.phase === 'authorizing'
          ? 'Enter this code on GitHub to connect Copilot'
          : status.phase === 'checking'
            ? 'Checking Copilot access…'
            : status.phase === 'verifying'
              ? 'Verifying download…'
              : 'Preparing Copilot…';
  // A failure takes the subtitle's place; it clears when the next action
  // starts.
  const rowFailure = harnessRowFailure(failure, 'copilot-connection-error');
  // Not connected and nothing running: the whole row connects, with the plus
  // of a provider not set up yet. The hint says what Connect is for.
  if (status && !connected && !busy) {
    return (
      <>
        {frame(
          <SettingsButtonRow
            trailing="add"
            rowTestId="copilot-connection"
            data-testid="copilot-connect"
            aria-label="Connect GitHub Copilot"
            tooltip="Connect your GitHub account to use Copilot models, tools, and skills."
            onClick={(): void => {
              void act('connect');
            }}
            label={
              <SettingsMarkLabel
                mark={<GitHubIcon size="lg" className="shrink-0 fg-primary" />}
                title="GitHub Copilot"
                badge={titleBadge}
                subtitle={
                  rowFailure ? (
                    <SettingsRowFailureText failure={rowFailure} />
                  ) : (
                    <span
                      role="status"
                      data-testid="copilot-connection-status"
                      className="block"
                    >
                      {label}
                    </span>
                  )
                }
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
  // The mark in its own column, the name over its state in words (no status
  // dot); the account actions sit on the row's trailing edge.
  return frame(
    <SettingsRowsRow
      dataTestId="copilot-connection"
      label={
        <SettingsMarkLabel
          mark={<GitHubIcon size="lg" className="shrink-0 fg-primary" />}
          title="GitHub Copilot"
          badge={titleBadge}
          subtitle={
            rowFailure ? (
              <SettingsRowFailureText failure={rowFailure} />
            ) : (
              <>
                <span
                  role="status"
                  data-testid="copilot-connection-status"
                  className="block"
                >
                  {label}
                </span>
                {connected && status?.account && !busy && (
                  <span
                    data-testid="copilot-connection-account"
                    className="block"
                  >
                    Signed in as{' '}
                    <span className={REPLAY_BLOCK_CLASS}>
                      {status.account.login}
                    </span>
                  </span>
                )}
              </>
            )
          }
        />
      }
      control={
        <>
          {rowFailure ? (
            <SettingsRowFailureActions failure={rowFailure} />
          ) : null}
          {busy && (
            <Button
              size="compact"
              variant="secondary"
              data-testid="copilot-cancel"
              onClick={() => {
                cancelRequested.current = true;
                void client.cancel().catch((reason: unknown) => {
                  const shown = hostRef.current.failure(
                    reason,
                    "Couldn't stop Copilot setup.",
                    'fallback',
                  );
                  if (shown && mounted.current) setFailure(shown);
                });
              }}
            >
              Cancel
            </Button>
          )}
          {/* Connected: the account action as a capsule, then the More
              menu with Disconnect, as on every connected provider row. A
              row that is not connected is the full-row press above. */}
          {connected && !busy && (
            <>
              <ProviderRowAction
                data-testid="copilot-change-account"
                aria-label="Change GitHub Copilot account"
                onClick={() => {
                  void act('changeAccount');
                }}
              >
                Change account
              </ProviderRowAction>
              <DetailMoreMenu
                name="GitHub Copilot"
                variant="ghost"
                placement="bottom-right"
                triggerTestId="copilot-more"
                menuTestId="copilot-menu"
                items={[
                  {
                    id: 'disconnect',
                    label: 'Disconnect',
                    icon: <LogoutIcon size={16} aria-hidden />,
                    testId: 'copilot-connect',
                    onSelect: (): void => {
                      void act('disconnect');
                    },
                    destructive: true,
                  },
                ]}
              />
            </>
          )}
        </>
      }
    >
      {busy && status?.phase === 'authorizing' && status.userCode && (
        <div className="flex flex-wrap items-center gap-2">
          {/* The device code is a live sign-in secret. */}
          <Surface
            as="span"
            variant="outline"
            size="small"
            replay="block"
            data-testid="copilot-device-code"
            aria-label={`Device code ${status.userCode}`}
          >
            <span className="block px-3 py-1 font-mono text-m fg-primary">
              {status.userCode}
            </span>
          </Surface>
          <CopyButton
            variant="secondary"
            size="compact"
            label="Copy code"
            value={status.userCode}
            dataTestId="copilot-copy-code"
          />
          <Button
            size="compact"
            variant="secondary"
            data-testid="copilot-open-github"
            onClick={() => {
              if (status.verificationUri)
                host.openSignInLink(status.verificationUri, 'github-device');
            }}
          >
            Open GitHub
          </Button>
        </div>
      )}
    </SettingsRowsRow>,
  );
}
