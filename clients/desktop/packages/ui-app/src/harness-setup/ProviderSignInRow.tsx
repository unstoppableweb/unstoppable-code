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

/** A provider that signs in through its own command-line sign-in. */
export type ProviderSignInRowProvider = 'claude' | 'codex';

/**
 * The plan, and the Codex workspace, once signed in. Prefers the friendly
 * subscription label from the shared plan catalog (`Claude Max 20x`,
 * `ChatGPT Business`) over the raw provider `detail` (`claude.ai (max)`),
 * matching the provider Usage cards; falls back to `detail` for API-key and
 * Bedrock sign-ins with no subscription plan.
 */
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
  // Codex reports which ChatGPT workspace the account uses (Codex 0.165+).
  const workspaceName = authenticated ? status?.workspaceName : null;
  // Workspace names can name a person, so replay blocks that part only.
  return planText && workspaceName ? (
    <>
      {planText} · <span className={REPLAY_BLOCK_CLASS}>{workspaceName}</span>
    </>
  ) : (
    planText
  );
}

/** A signed-in row's one status line: the account, then the plan. */
export function signedInProviderLine(
  status: Pick<HarnessProviderAuthStatus, 'accountLabel'>,
  detail: ReactNode,
): ReactNode {
  // Session replay blocks the account label, not the copy around it.
  // One line: a long address gives way with an ellipsis (the whole of it is
  // its hover text) and the plan after it always shows.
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
  /** The sign-in status; `null` while it is read. */
  readonly status: HarnessProviderAuthStatus | null;
  /** The plan detail, usually {@link providerPlanDetail}. */
  readonly detail: ReactNode;
  readonly onSignIn: () => void;
  /**
   * Opens the provider's own settings, from the row's More menu. Sign in or
   * Change account stays a control of its own beside it, so the account
   * changes without opening anything.
   */
  readonly onOpenSettings?: () => void;
  /** The row's test id; `auth-panel-<provider>` unless the host names it. */
  readonly dataTestId?: string;
  /** Detail under the row and the sign-in surface while it is open. */
  readonly children?: ReactNode;
}

/**
 * Claude's or Codex's provider row: the mark in its own column, the name
 * over one status line, in words with no status dot (the account and plan when signed in, the provider's own error
 * otherwise) and Sign in or Change account. With `onOpenSettings` the row
 * also opens the provider's settings.
 */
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
    'Checking sign-in…'
  ) : status.authenticated ? (
    signedInProviderLine(status, detail)
  ) : (
    <StatusLabel>{status.error || 'Not signed in.'}</StatusLabel>
  );
  const label = (
    <SettingsMarkLabel mark={mark} title={name} subtitle={statusLine} />
  );
  // A filled capsule, where a row's other actions are quiet text: changing
  // the account is the row's one action, beside the chevron that opens the
  // provider's settings (Daniil, 2026-11-26).
  const account = (
    <ProviderRowAction
      onClick={onSignIn}
      disabled={status === null}
      data-testid={`auth-panel-${provider}-connect`}
      aria-label={
        status?.authenticated ? `Change ${name} account` : `Sign in to ${name}`
      }
    >
      {status?.authenticated ? 'Change account' : 'Sign in'}
    </ProviderRowAction>
  );
  if (onOpenSettings) {
    // Every connected provider row ends the same way: its account action,
    // then the More menu with the rest (Daniil, 2026-11-26). Here that is
    // the provider's settings.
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
