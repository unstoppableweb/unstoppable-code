import { openAccountScreen } from '@/lib/account-screen';
import { SecureStorageNotice } from '@/components/auth/SecureStorageNotice';
import {
  type JSX,
  type ReactNode,
  useCallback,
  useLayoutEffect,
  useRef,
} from 'react';
import { POSTHOG_REPLAY_BLOCK_CLASS } from '@canopy/desktop-instrumentation/posthog-replay-privacy';
import { isGuestAccount } from '@canopy/desktop-shared/lib/guest-account';
import { BrandLogo } from '@/components/BrandLogo';
import {
  Button,
  EmptyState,
  ProviderStatusDot,
  StatusLabel,
} from '@canopy/ui-shared/components';
import { PersonIcon } from '@canopy/ui-shared/icons/AppIcons';
import { CanopyCloudApiKeyField } from '@/components/auth/CanopyCloudApiKeyField';
import { CloudAccountRecoveryNotice } from '@/components/auth/CloudAccountRecoveryNotice';
import {
  useCanopyCloudAuth,
  type CanopyCloudConnectSuccess,
} from '@/components/auth/useCanopyCloudAuth';
import {
  didGuestMergeFail,
  showGuestMergeFailureToast,
} from '@/components/auth/guestMergeFailure';
import { SettingsGroup, SettingsRow } from './SettingsLayout';

export interface CanopyCloudAccountSectionProps {
  onConnectedChange?: (connected: boolean) => void;
  presentation?: 'row' | 'switch-account';
  signInNeeded?: boolean;
  underProfile?: boolean;
  standalone?: boolean;
}

export function CanopyCloudAccountSection({
  onConnectedChange,
  presentation = 'row',
  signInNeeded = false,
  underProfile = false,
  standalone = false,
}: CanopyCloudAccountSectionProps = {}): JSX.Element {
  const handleConnectSuccess = useCallback(
    (result: CanopyCloudConnectSuccess): void => {
      if (didGuestMergeFail(result)) showGuestMergeFailureToast();
    },
    [],
  );
  const auth = useCanopyCloudAuth({
    onConnectedChange,
    onConnectSuccess: handleConnectSuccess,
  });
  const {
    cloudName,
    accountInfo,
    loading,
    mode,
    setMode,
    apiKeyInput,
    handleApiKeyInputChange,
    apiKeyVisible,
    setApiKeyVisible,
    validating,
    oauthPending,
    disconnecting,
    accountUnreadable,
    repairing,
    errorMessage,
    successMessage,
    storageAvailable,
    apiKeyConnected,
    oauthConnected,
    busy,
    statusGreen,
  } = auth;
  const oauthLoginRef = useRef<HTMLButtonElement | null>(null);
  const oauthCancelRef = useRef<HTMLButtonElement | null>(null);
  const previousOauthPendingRef = useRef(oauthPending);
  const previousUnreadableRef = useRef(accountUnreadable);
  const guestAccount = isGuestAccount(auth.account);

  useLayoutEffect(() => {
    const wasUnreadable = previousUnreadableRef.current;
    previousUnreadableRef.current = accountUnreadable;
    if (!wasUnreadable || accountUnreadable) return;
    const login = oauthLoginRef.current;
    if (
      login &&
      login.ownerDocument.activeElement === login.ownerDocument.body
    ) {
      login.focus();
    }
  }, [accountUnreadable]);

  useLayoutEffect(() => {
    const wasPending = previousOauthPendingRef.current;
    previousOauthPendingRef.current = oauthPending;
    if (oauthPending) {
      oauthCancelRef.current?.focus();
    } else if (wasPending) {
      const login = oauthLoginRef.current;
      if (
        login &&
        login.ownerDocument.activeElement === login.ownerDocument.body
      ) {
        login.focus();
      }
    }
  }, [oauthPending]);

  const signedInAs: ReactNode = accountInfo ? (
    <>
      Signed in as{' '}
      <span className={POSTHOG_REPLAY_BLOCK_CLASS}>{accountInfo.name}</span> (
      <span className={POSTHOG_REPLAY_BLOCK_CLASS}>{accountInfo.email}</span>)
    </>
  ) : null;

  let statusLine: ReactNode = null;
  if (loading) {
    statusLine = <>Checking {cloudName} account&hellip;</>;
  } else if (!accountUnreadable && mode === 'oauth') {
    let oauthStatus: ReactNode;
    if (oauthPending) {
      oauthStatus = 'Finish logging in from your browser.';
    } else if (disconnecting) {
      oauthStatus = <>Disconnecting&hellip;</>;
    } else if (oauthConnected && accountInfo && !errorMessage) {
      oauthStatus = signedInAs;
    } else if (errorMessage) {
      oauthStatus = <StatusLabel>{errorMessage}</StatusLabel>;
    } else {
      oauthStatus = `Log in through your browser to connect your ${cloudName} account.`;
    }
    statusLine = (
      <span data-testid="settings-account-canopy-cloud-oauth">
        {oauthStatus}
      </span>
    );
  } else if (!accountUnreadable && mode === 'api_key') {
    let apiKeyStatus: ReactNode;
    if (validating) {
      apiKeyStatus = <>Validating {cloudName} API key&hellip;</>;
    } else if (errorMessage) {
      apiKeyStatus = <StatusLabel>{errorMessage}</StatusLabel>;
    } else if (apiKeyConnected && accountInfo) {
      apiKeyStatus = signedInAs;
    } else {
      apiKeyStatus = `Paste a ${cloudName} API key to connect your account.`;
    }
    statusLine = (
      <span data-testid="settings-account-canopy-cloud-api-key">
        {apiKeyStatus}
      </span>
    );
  }

  const oauthActive = !loading && !accountUnreadable && mode === 'oauth';
  const apiKeyActive = !loading && !accountUnreadable && mode === 'api_key';
  const showSuccess =
    Boolean(successMessage) &&
    !errorMessage &&
    (oauthActive ? !oauthPending : apiKeyActive && !validating);

  const switchAccount = presentation === 'switch-account';
  const connected = oauthConnected || apiKeyConnected;
  const sessionEnded =
    connected &&
    !guestAccount &&
    (auth.account?.sessionExpired === true || signInNeeded);
  const signedIn = connected && !guestAccount && !sessionEnded;
  const switchAccountIdle =
    switchAccount &&
    !loading &&
    !accountUnreadable &&
    !oauthPending &&
    !disconnecting &&
    !validating &&
    !errorMessage;
  let switchAccountHint: ReactNode = null;
  if (switchAccountIdle && guestAccount) {
    switchAccountHint =
      'Your work stays on this computer. Log in to sync it and share it with your team.';
  } else if (switchAccountIdle && connected) {
    switchAccountHint = signedIn
      ? 'Log in on this computer with a different account.'
      : 'Log in again to see your account and organizations.';
  }
  const label: ReactNode = switchAccount ? (
    signedIn ? (
      'Switch account'
    ) : sessionEnded ? (
      'Your login ended'
    ) : (
      'Not logged in'
    )
  ) : (
    <span className="inline-flex items-center gap-2">
      <BrandLogo size={16} className="shrink-0" aria-hidden />
      {cloudName}
      {!loading && mode && (
        <ProviderStatusDot
          data-testid="settings-account-canopy-cloud-status-dot"
          tone={statusGreen ? 'connected' : 'failed'}
        />
      )}
    </span>
  );

  if (underProfile && switchAccountIdle && signedIn && oauthActive) {
    return (
      <Button
        size="compact"
        ref={oauthLoginRef}
        variant="secondary"
        onClick={(): void => openAccountScreen({ title: 'Switch account' })}
        disabled={busy || !storageAvailable}
        data-testid="settings-account-canopy-cloud-oauth-login"
      >
        Switch account
      </Button>
    );
  }

  if (
    standalone &&
    switchAccount &&
    oauthActive &&
    !connected &&
    !guestAccount &&
    storageAvailable &&
    !auth.secureStorageFailure &&
    !showSuccess
  ) {
    return (
      <div data-testid="settings-account-canopy-cloud-section">
        <EmptyState
          testId="settings-account-signed-out"
          art={PersonIcon}
          title={`Log in to ${cloudName}`}
          subtitle={
            oauthPending
              ? 'Finish logging in from your browser.'
              : 'Sync your work, share it with your team, and manage your account and organizations.'
          }
          action={
            <div className="flex flex-col items-center gap-3">
              {errorMessage && !oauthPending ? (
                <span data-testid="settings-account-canopy-cloud-oauth">
                  <StatusLabel>{errorMessage}</StatusLabel>
                </span>
              ) : null}
              <div className="flex items-center gap-2">
                {oauthPending ? (
                  <Button
                    size="compact"
                    ref={oauthCancelRef}
                    variant="secondary"
                    onClick={(): void => void auth.handleCancelOAuthLogin()}
                    data-testid="settings-account-canopy-cloud-oauth-cancel"
                  >
                    Cancel
                  </Button>
                ) : (
                  <>
                    <Button
                      size="compact"
                      ref={oauthLoginRef}
                      variant="primary"
                      onClick={(): void => openAccountScreen()}
                      disabled={busy}
                      data-testid="settings-account-canopy-cloud-oauth-login"
                    >
                      Log in
                    </Button>
                    <Button
                      size="compact"
                      variant="secondary"
                      onClick={(): void => setMode('api_key')}
                      disabled={busy}
                      data-testid="settings-account-canopy-cloud-mode-api-key"
                    >
                      Use an API key instead
                    </Button>
                  </>
                )}
              </div>
            </div>
          }
        />
      </div>
    );
  }

  const row = (
    <>
      <SettingsRow
        dataTestId="settings-account-canopy-cloud-section"
        label={label}
        description={switchAccountHint ?? statusLine}
        control={
          oauthActive ? (
            <>
              {!guestAccount && !(switchAccount && oauthConnected) && (
                <Button
                  size="compact"
                  variant="secondary"
                  onClick={(): void => setMode('api_key')}
                  disabled={busy}
                  data-testid="settings-account-canopy-cloud-mode-api-key"
                >
                  Use an API key instead
                </Button>
              )}
              {oauthPending && (
                <Button
                  size="compact"
                  ref={oauthCancelRef}
                  variant="secondary"
                  onClick={(): void => void auth.handleCancelOAuthLogin()}
                  data-testid="settings-account-canopy-cloud-oauth-cancel"
                >
                  Cancel
                </Button>
              )}
              {oauthConnected && !oauthPending && !switchAccount && (
                <Button
                  size="compact"
                  variant="secondary"
                  onClick={(): void => void auth.handleDisconnect()}
                  disabled={busy}
                  data-testid="settings-account-canopy-cloud-disconnect"
                >
                  Disconnect
                </Button>
              )}
              <Button
                size="compact"
                ref={oauthLoginRef}
                variant="secondary"
                onClick={(): void =>
                  oauthConnected && (!switchAccount || signedIn)
                    ? openAccountScreen({ title: 'Change account' })
                    : openAccountScreen()
                }
                disabled={busy || !storageAvailable}
                data-testid="settings-account-canopy-cloud-oauth-login"
              >
                {oauthPending
                  ? 'Waiting for browser…'
                  : oauthConnected && (!switchAccount || signedIn)
                    ? 'Change account'
                    : 'Log in'}
              </Button>
            </>
          ) : apiKeyActive ? (
            <Button
              size="compact"
              variant="secondary"
              onClick={(): void => setMode('oauth')}
              disabled={busy}
              data-testid="settings-account-canopy-cloud-mode-oauth"
            >
              Back to log in
            </Button>
          ) : null
        }
      >
        <SecureStorageNotice
          failure={auth.secureStorageFailure}
          retrying={auth.storageRetrying}
          onRetry={(): void => void auth.retrySecureStorage()}
        />

        {!loading && accountUnreadable && (
          <div data-testid="settings-account-canopy-cloud-recovery">
            <CloudAccountRecoveryNotice
              resetting={repairing}
              errorMessage={errorMessage}
              onReset={auth.resetUnreadableAccount}
            />
          </div>
        )}

        {showSuccess && (
          <p className="text-xs fg-secondary">{successMessage}</p>
        )}

        {apiKeyActive && (
          <CanopyCloudApiKeyField
            value={apiKeyInput}
            onChange={handleApiKeyInputChange}
            visible={apiKeyVisible}
            onToggleVisible={(): void => setApiKeyVisible((prev) => !prev)}
            disabled={loading || !storageAvailable || busy}
          />
        )}
      </SettingsRow>
    </>
  );
  if (underProfile)
    return (
      <div className="w-full pt-2 text-left">
        <SettingsGroup>{row}</SettingsGroup>
      </div>
    );
  return standalone ? <SettingsGroup>{row}</SettingsGroup> : row;
}
