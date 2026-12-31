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
  /**
   * Notifies the host whenever the authoritative connection state changes.
   * The first notification is sent after the initial account load resolves,
   * so hosts can keep controls safely disabled without showing disconnected
   * copy during the loading state.
   * The connection signal is mode-independent and remains true when a saved
   * OAuth credential exists while the user is viewing the API-key editor.
   */
  onConnectedChange?: (connected: boolean) => void;
  /**
   * `row` (the default) names the cloud account with its mark and status,
   * for Accounts and Privacy. `switch-account` is the Account page's last
   * Profile row: the email above already says who is signed in, so while
   * connected it reads "Switch account" with Change account alone (signing
   * out is in the account menu), and otherwise "Sign in". A guest, an ended
   * sign-in, or a host that reports signed out (`signInNeeded`) also reads
   * "Sign in": the page has no email to show then.
   */
  presentation?: 'row' | 'switch-account';
  /**
   * The host's account pages could not use this computer's sign-in (the
   * server answered signed out), so the Switch account row asks to sign in.
   */
  signInNeeded?: boolean;
  /**
   * With `switch-account`, under the Account page's profile header: one
   * "Switch account" button while signed in and idle, and the full row in a
   * box of its own as soon as it has something to say or ask (waiting for
   * the browser, an error, an API key, a sign-in that ended).
   */
  underProfile?: boolean;
  /**
   * With `switch-account`, where this row is the whole page (the Account
   * page, signed out): nobody is signed in and nothing else is going on, so
   * the sign-in is the page's centered state (art, what signing in gives,
   * Sign in and the API key fallback) instead of a row named "Not signed
   * in". Waiting for the browser and a failed sign-in stay in that state.
   * Anything it has no room for (an API key, a guest, an ended sign-in,
   * storage that needs repair) is the row, in its box.
   */
  standalone?: boolean;
}

/**
 * The cloud account as one settings row, for a `SettingsGroup` on Settings →
 * Accounts and Privacy: mark, name, and status dot as the label, the account
 * state as the hint, and every action as a capsule in the row's control: the
 * sign-in actions, and the switch between browser sign-in and an API key.
 * The API-key field sits under the row while that mode is active.
 *
 * The mode switch is a quiet (ghost) capsule, not a peer of the sign-in
 * action: on a surface whose whole job is one decision, presenting the manual
 * fallback with equal weight split the user's attention between the method
 * and the action.
 *
 * The blocking sign-in splash and the cloud-connect modal do not render this
 * row: they share `components/auth/CloudAuthPanel`, which is built for a
 * single conversion decision rather than for sitting among account rows.
 */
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

  // After a successful reset the tile swaps from the recovery notice back to
  // the OAuth pane; put focus on the login CTA the user is now expected to
  // press instead of leaving it on the removed button's former position.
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

  // Session replay blocks the account's name and email, not the copy around
  // them.
  const signedInAs: ReactNode = accountInfo ? (
    <>
      Signed in as{' '}
      <span className={POSTHOG_REPLAY_BLOCK_CLASS}>{accountInfo.name}</span> (
      <span className={POSTHOG_REPLAY_BLOCK_CLASS}>{accountInfo.email}</span>)
    </>
  ) : null;

  // The row's one status line: what the account is doing right now.
  let statusLine: ReactNode = null;
  if (loading) {
    statusLine = <>Checking {cloudName} account&hellip;</>;
  } else if (!accountUnreadable && mode === 'oauth') {
    let oauthStatus: ReactNode;
    if (oauthPending) {
      // The button already says it is waiting: this line says what to do.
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
  // A guest or an ended sign-in is connected on this computer but has no
  // account for the page to show, so the Switch account row asks to sign in.
  const sessionEnded =
    connected &&
    !guestAccount &&
    (auth.account?.sessionExpired === true || signInNeeded);
  const signedIn = connected && !guestAccount && !sessionEnded;
  // Switch account: the row says what it does, not who is signed in (the
  // Email row above does), until something needs saying.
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
    // A guest credential never counts as connected (neither OAuth nor an API
    // key), so the guest line does not wait for `connected`.
    // Says where the work is now and what logging in adds; a guest's work
    // comes with them when they log in, so nothing is at risk.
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
      // The row's button already says Sign in: the title says what happened.
      'Your login ended'
    ) : (
      // A guest and no account at all look the same to the person.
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
                    {/* Signing in is all this page offers while signed out,
                        so it is the one primary button; the API key is the
                        secondary way in (Daniil, 2026-11-26). */}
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
              {/* A manual key overwrites the guest credential without a
                  guest-link ticket, so it cannot preserve guest work. Keep the
                  fallback hidden until that destructive transition has
                  confirmation and recovery semantics. */}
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
              {/* Disconnect is the quieter account action beside the main
                  "Change account". */}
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
            // API-key mode connects through its field under the row.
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

        {/* Recovery replaces both sign-in panes. Saving a new credential next
            to an entry this build cannot decrypt would leave the user in the
            same state, so the reset has to come first. */}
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
  // On its own page the row is its own box; in a caller's group it is a row.
  return standalone ? <SettingsGroup>{row}</SettingsGroup> : row;
}
