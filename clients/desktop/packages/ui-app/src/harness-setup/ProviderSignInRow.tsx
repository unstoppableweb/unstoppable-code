'use client';

import type { JSX, ReactNode } from 'react';
import type { HarnessProviderAuthStatus } from '@canopy/protocol/remote-control/harness-setup';
import { subscriptionLabelForPlanType } from '@canopy/protocol/telemetry';
import {
  DetailMoreMenu,
  ProviderRowAction,
  SettingsMarkLabel,
  SettingsRowsRow,
  StatusLabel,
} from '@canopy/ui-shared/components';
import {
  ClaudeIcon,
  CodexIcon,
  SettingsIcon,
} from '@canopy/ui-shared/icons/AppIcons';
import { REPLAY_BLOCK_CLASS } from '@canopy/ui-shared/lib/replay-privacy';

export type ProviderSignInRowProvider = 'claude' | 'codex';

export function providerPlanDetail(
  provider: ProviderSignInRowProvider,
  status: HarnessProviderAuthStatus | null,
): ReactNode {
  const authenticated = status?.authenticated === true;
  const subscriptionLabel =
    authenticated && status?.planType
      ? subscriptionLabelForPlanType(provider, status.planType)
      : null;
  const planText = subscriptionLabel ?? status?.detail ?? null;
  const workspaceName = authenticated ? status?.workspaceName : null;
  return planText && workspaceName ? (
    <>
      {planText} · <span className={REPLAY_BLOCK_CLASS}>{workspaceName}</span>
    </>
  ) : (
    planText
  );
}

export function signedInProviderLine(
  status: Pick<HarnessProviderAuthStatus, 'accountLabel'>,
  detail: ReactNode,
): ReactNode {
  const account: ReactNode = status.accountLabel ? (
    <span
      className={`min-w-0 truncate ${REPLAY_BLOCK_CLASS}`}
      title={status.accountLabel}
    >
      {status.accountLabel}
    </span>
  ) : (
    'Signed in'
  );
  return (
    <span className="flex min-w-0 whitespace-nowrap">
      {account}
      {detail ? (
        <span className="shrink-0 whitespace-pre"> · {detail}</span>
      ) : null}
    </span>
  );
}

export interface ProviderSignInRowProps {
  readonly provider: ProviderSignInRowProvider;
  readonly status: HarnessProviderAuthStatus | null;
  readonly detail: ReactNode;
  readonly onSignIn: () => void;
  readonly onOpenSettings?: () => void;
  readonly dataTestId?: string;
  readonly children?: ReactNode;
}

export function ProviderSignInRow({
  provider,
  status,
  detail,
  onSignIn,
  onOpenSettings,
  dataTestId = `auth-panel-${provider}`,
  children,
}: ProviderSignInRowProps): JSX.Element {
  const name = provider === 'claude' ? 'Claude' : 'Codex';
  const mark =
    provider === 'claude' ? (
      <ClaudeIcon size="md" className="shrink-0 fg-primary" />
    ) : (
      <CodexIcon size="md" className="shrink-0 fg-primary" />
    );
  const statusLine: ReactNode = !status ? (
    'Checking login…'
  ) : status.authenticated ? (
    signedInProviderLine(status, detail)
  ) : (
    <StatusLabel>{status.error || 'Not signed in.'}</StatusLabel>
  );
  const label = (
    <SettingsMarkLabel mark={mark} title={name} subtitle={statusLine} />
  );
  const account = (
    <ProviderRowAction
      onClick={onSignIn}
      disabled={status === null}
      data-testid={`auth-panel-${provider}-connect`}
      aria-label={
        status?.authenticated ? `Change ${name} account` : `Log in to ${name}`
      }
    >
      {status?.authenticated ? 'Change account' : 'Log in'}
    </ProviderRowAction>
  );
  if (onOpenSettings) {
    return (
      <>
        <SettingsRowsRow
          dataTestId={dataTestId}
          label={label}
          control={
            <>
              {account}
              <DetailMoreMenu
                name={name}
                variant="ghost"
                placement="bottom-right"
                triggerTestId={`${dataTestId}-more`}
                menuTestId={`${dataTestId}-menu`}
                items={[
                  {
                    id: 'settings',
                    label: 'Settings',
                    icon: <SettingsIcon size={16} aria-hidden />,
                    testId: `${dataTestId}-settings`,
                    onSelect: onOpenSettings,
                  },
                ]}
              />
            </>
          }
        />
        {children}
      </>
    );
  }
  return (
    <SettingsRowsRow dataTestId={dataTestId} label={label} control={account}>
      {children}
    </SettingsRowsRow>
  );
}
