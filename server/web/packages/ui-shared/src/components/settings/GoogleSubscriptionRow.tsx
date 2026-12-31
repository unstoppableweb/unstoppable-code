import type { JSX, ReactNode } from 'react';
import { ModelProviderIcon } from '../../icons/ModelProviderIcon';
import { LogoutIcon } from '../../icons/AppIcons';
import { Tooltip } from '../../primitives/Tooltip';
import { DetailMoreMenu } from '../DetailMoreMenu';
import { ProviderRowLabel, ProviderStatusDot } from '../ProviderRowLabel';
import { ProviderRowAction } from './ProviderRowAction';
import { SettingsMarkLabel } from './SettingsMarkLabel';
import { SettingsRowsRow } from './SettingsRows';

const SHARED_SIGN_IN =
  'Logging in here can also change the account Antigravity uses on this computer.';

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
  readonly onDisconnect?: () => void;
  readonly onReconnect?: () => void;
  readonly runtime?: ReactNode;
  readonly runtimeLabel?: string;
  readonly runtimeAction?: ReactNode;
  readonly error?: ReactNode;
  readonly markLabel?: boolean;
  readonly titleBadge?: ReactNode;
}): JSX.Element {
  const checkConnection = signInUnknown && !disconnected && !connected;
  const leadsToSignIn = disconnected || (!connected && !checkConnection);
  const state = disconnected
    ? `Disconnected from ${appName}. Your Google login is unchanged.`
    : connected
      ? 'Antigravity connected.'
      : signInUnknown
        ? 'Google login status is unknown.'
        : 'Log in with your personal Google account.';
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
