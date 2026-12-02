import type { JSX, ReactNode } from 'react';
import { ModelProviderIcon } from '../../icons/ModelProviderIcon';
import { LogoutIcon } from '../../icons/AppIcons';
import { Tooltip } from '../../primitives/Tooltip';
import { DetailMoreMenu } from '../DetailMoreMenu';
import { ProviderRowLabel, ProviderStatusDot } from '../ProviderRowLabel';
import { ProviderRowAction } from './ProviderRowAction';
import { SettingsMarkLabel } from './SettingsMarkLabel';
import { SettingsRowsRow } from './SettingsRows';

// Google keeps one sign-in per computer, so a sign-in here (directly, or after
// Reconnect finds no models) can change the account the user's own Antigravity
// uses. Both states that lead to sign-in say so: under the name in the plain
// row, and as the hint of the button that leads there in the mark row, whose
// subtitle stays one line of state.
const SHARED_SIGN_IN =
  'Signing in here can also change the account Antigravity uses on this computer.';

/** Host-neutral connection row; the host owns authentication and discovery. */
export function GoogleSubscriptionRow({
  connected,
  signInUnknown = false,
  disconnected,
  appName,
  busy,
  onSignIn,
  onRefresh,
  onDisconnect,
  onReconnect,
  runtime,
  runtimeLabel,
  runtimeAction,
  error,
  markLabel = false,
  titleBadge,
}: {
  readonly connected: boolean;
  readonly signInUnknown?: boolean;
  readonly disconnected: boolean;
  readonly appName: string;
  readonly busy: boolean;
  readonly onSignIn: () => void;
  readonly onRefresh: () => void;
  /**
   * Withdraws this app's access. Absent where the host can't change the
   * setting (a browser controlling the computer): no Disconnect button.
   */
  readonly onDisconnect?: () => void;
  /** Absent where the host can't change the setting: Reconnect is disabled. */
  readonly onReconnect?: () => void;
  /** Under the row: the host's failed Antigravity CLI check or install. */
  readonly runtime?: ReactNode;
  /** The Antigravity CLI's state in words; it joins the row's state line. */
  readonly runtimeLabel?: string;
  /** The CLI's action (Install, Cancel, Check again), before the account's. */
  readonly runtimeAction?: ReactNode;
  readonly error?: ReactNode;
  /**
   * Settings, Providers: the mark in its own column with the state in words
   * under the name, and no status dot. Off, the shared provider label.
   */
  readonly markLabel?: boolean;
  /** With `markLabel`: a `Badge` after the name, such as a preview mark. */
  readonly titleBadge?: ReactNode;
}): JSX.Element {
  const checkConnection = signInUnknown && !disconnected && !connected;
  const leadsToSignIn = disconnected || (!connected && !checkConnection);
  const state = disconnected
    ? `Disconnected from ${appName}. Your Google sign-in is unchanged.`
    : connected
      ? // Discovery confirms account access, not a paid subscription tier.
        'Antigravity connected.'
      : signInUnknown
        ? 'Google sign-in status is unknown.'
        : 'Sign in with your personal Google account.';
  // The mark row keeps the sign-in's side effect for the button's hint.
  const account =
    leadsToSignIn && !markLabel ? `${state} ${SHARED_SIGN_IN}` : state;
  const description = runtimeLabel ? (
    <>
      <span className="block">{account}</span>
      <span role="status" data-testid="antigravity-runtime" className="block">
        {runtimeLabel}
      </span>
    </>
  ) : (
    account
  );
  const accountButton = (
    <ProviderRowAction
      disabled={busy || (disconnected && !onReconnect)}
      onClick={
        disconnected
          ? onReconnect
          : connected || checkConnection
            ? onRefresh
            : onSignIn
      }
    >
      {busy
        ? 'Updating…'
        : disconnected
          ? 'Reconnect'
          : connected
            ? 'Refresh models'
            : checkConnection
              ? 'Check connection'
              : 'Connect account'}
    </ProviderRowAction>
  );
  return (
    <SettingsRowsRow
      label={
        markLabel ? (
          <SettingsMarkLabel
            mark={<ModelProviderIcon provider="antigravity" size="md" />}
            title="Antigravity"
            badge={titleBadge}
            subtitle={description}
          />
        ) : (
          <ProviderRowLabel
            icon={<ModelProviderIcon provider="antigravity" size="md" />}
            name="Antigravity"
            status={
              <ProviderStatusDot
                tone={connected ? 'connected' : 'signed-out'}
              />
            }
          />
        )
      }
      description={markLabel ? undefined : description}
      dataTestId="google-subscription-connection"
      control={
        <div className="flex flex-wrap items-center justify-end gap-2">
          {runtimeAction}
          {markLabel && leadsToSignIn ? (
            <Tooltip
              label={SHARED_SIGN_IN}
              contentClassName="max-w-64 whitespace-normal"
            >
              {accountButton}
            </Tooltip>
          ) : (
            accountButton
          )}
          {connected && !disconnected && onDisconnect ? (
            <DetailMoreMenu
              name="Antigravity"
              variant="ghost"
              placement="bottom-right"
              triggerTestId="antigravity-more"
              menuTestId="antigravity-menu"
              items={[
                {
                  id: 'disconnect',
                  label: 'Disconnect',
                  icon: <LogoutIcon size={16} aria-hidden />,
                  testId: 'antigravity-disconnect',
                  onSelect: onDisconnect,
                  disabled: busy,
                  destructive: true,
                },
              ]}
            />
          ) : null}
        </div>
      }
    >
      {runtime}
      {error}
    </SettingsRowsRow>
  );
}
