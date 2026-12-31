'use client';

import { useEffect, useRef, type JSX, type ReactNode } from 'react';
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
  useCopilotConnection,
  type CopilotConnectionState,
} from './copilot-connection';
import { harnessRowFailure, useHarnessSetupHost } from './host';

export type CopilotRowActivity = 'active' | 'settled' | 'failed';

export function CopilotConnectionRow({
  client,
  frame = (row): ReactNode => row,
  titleBadge,
  hostStatus,
  startConnect = false,
  onConnectStarted,
  onActivity,
}: {
  readonly client: HarnessSetupClient['copilot'];
  readonly hostStatus?: HarnessCopilotStatus;
  readonly titleBadge?: ReactNode;
  readonly frame?: (row: JSX.Element) => ReactNode;
  readonly startConnect?: boolean;
  readonly onConnectStarted?: () => void;
  readonly onActivity?: (activity: CopilotRowActivity) => void;
}): ReactNode {
  const connection = useCopilotConnection(
    client,
    hostStatus === undefined ? {} : { hostStatus },
  );
  const { resumeConnect, repair } = connection;
  const start = useRef<() => void>(() => undefined);
  start.current = (): void => {
    onConnectStarted?.();
    void resumeConnect();
  };
  useEffect(() => {
    if (!startConnect) return undefined;
    const timer = window.setTimeout(() => start.current(), 0);
    return (): void => window.clearTimeout(timer);
  }, [startConnect]);
  const active = connection.busy || repair.active;
  const report = useRef(onActivity);
  report.current = onActivity;
  const outcome = useRef<CopilotRowActivity>('settled');
  outcome.current = connection.failure === null ? 'settled' : 'failed';
  useEffect(() => {
    if (!active) return undefined;
    report.current?.('active');
    return (): void => report.current?.(outcome.current);
  }, [active]);
  return (
    <>
      <CopilotConnectionRowView
        connection={connection}
        frame={frame}
        titleBadge={titleBadge}
      />
      {repair.dialog}
    </>
  );
}

function CopilotConnectionRowView({
  connection,
  frame,
  titleBadge,
}: {
  readonly connection: CopilotConnectionState;
  readonly frame: (row: JSX.Element) => ReactNode;
  readonly titleBadge: ReactNode;
}): ReactNode {
  const host = useHarnessSetupHost();
  const { status, connected, busy, failure, repair, act, cancel } = connection;
  if (status && !status.supported) {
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
  const rowFailure = harnessRowFailure(
    failure,
    'copilot-connection-error',
    repair.action && {
      label: repair.action.label,
      onSelect: repair.action.run,
      busy: repair.action.busy,
      testId: 'copilot-service-repair',
    },
  );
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
            {...(rowFailure?.details === undefined &&
            rowFailure?.action === undefined
              ? {}
              : {
                  action: <SettingsRowFailureActions failure={rowFailure} />,
                })}
          />,
        )}
      </>
    );
  }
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
              onClick={cancel}
            >
              Cancel
            </Button>
          )}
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
          <Surface
            as="span"
            variant="outline"
            corner="8"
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
