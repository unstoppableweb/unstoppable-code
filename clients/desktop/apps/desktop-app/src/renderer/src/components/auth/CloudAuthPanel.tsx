import { Notice } from '@canopy/ui-shared/components';
import { reportClientAppError } from '@canopy/desktop-instrumentation/client';
import { SecureStorageNotice } from '@/components/auth/SecureStorageNotice';
import {
  type JSX,
  type ReactNode,
  type RefObject,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import {
  ArchiveIcon,
  GlobeIcon,
  ShareIcon,
  ChevronRightIcon,
} from '@canopy/ui-shared/icons';
import type { AppIcon } from '@canopy/ui-shared/icons/AppIcons';
import { isGuestAccount } from '@canopy/desktop-shared/lib/guest-account';
import { Button } from '@/components/shared/Button';
import { LoadingSpinner } from '@/components/shared/loading';
import { brandText } from '@/lib/brand';
import { CanopyCloudApiKeyField } from './CanopyCloudApiKeyField';
import { CloudAccountRecoveryNotice } from './CloudAccountRecoveryNotice';
import {
  useCanopyCloudAuth,
  type CanopyCloudConnectSuccess,
} from './useCanopyCloudAuth';
import { useCanopyCloudSignInMethods } from './useCanopyCloudSignInMethods';
import {
  AccountSignInPanel,
  type AccountSignInHost,
  type AccountSignInStepKind,
} from '@canopy/ui-app/account-sign-in';

export interface CloudAuthBenefit {
  id: string;
  icon: AppIcon;
  label: string;
}

export const DEFAULT_CLOUD_AUTH_BENEFITS: CloudAuthBenefit[] = [
  {
    id: 'keep-work',
    icon: ArchiveIcon,
    label: 'Keep your work synced to your account',
  },
  {
    id: 'reach-agents',
    icon: GlobeIcon,
    label: 'Reach your agents from your phone or any browser',
  },
  {
    id: 'share-team',
    icon: ShareIcon,
    label: 'Share with your team, synced across your devices',
  },
];

export const CLOUD_AUTH_DEFAULT_LEAD =
  'Sync your work and check on your agents from any device.';

const OAUTH_MICROCOPY = 'Opens your browser.';

const PANEL_GROUP_GAP = 'gap-6';

export interface CloudAuthPanelProps {
  layout?: 'modal' | 'splash';
  lead?: string | null;
  benefits?: CloudAuthBenefit[];
  allowApiKeyFallback?: boolean;
  onConnectedChange?: (connected: boolean) => void;
  onConnectSuccess?: (result: CanopyCloudConnectSuccess) => void;
  onReadyToContinue?: () => void;
  onAuthPendingChange?: (pending: boolean) => void;
  oauthCtaRef?: RefObject<HTMLButtonElement | null>;
}

export function CloudAuthPanel({
  layout = 'modal',
  lead = CLOUD_AUTH_DEFAULT_LEAD,
  benefits = DEFAULT_CLOUD_AUTH_BENEFITS,
  allowApiKeyFallback = true,
  onConnectedChange,
  onConnectSuccess,
  onReadyToContinue,
  onAuthPendingChange,
  oauthCtaRef,
}: CloudAuthPanelProps): JSX.Element {
  const auth = useCanopyCloudAuth({
    onConnectedChange,
    onConnectSuccess,
    autoSaveApiKey: false,
  });
  const {
    cloudName,
    account,
    loading,
    mode,
    setMode,
    apiKeyInput,
    handleApiKeyInputChange,
    handleSubmitApiKey,
    apiKeyVisible,
    setApiKeyVisible,
    validating,
    oauthPending,
    accountUnreadable,
    repairing,
    errorMessage,
    successMessage,
    storageAvailable,
    busy,
    connected,
    connectCompletionPending,
  } = auth;

  const signInMethods = useCanopyCloudSignInMethods();
  const [accountScreenPending, setAccountScreenPending] = useState(false);
  const [accountScreenStep, setAccountScreenStep] =
    useState<AccountSignInStepKind>('signin');
  const onMethodList = accountScreenStep === 'signin';
  const runSignInStep = auth.runSignInStep;
  const cancelOAuthLogin = auth.handleCancelOAuthLogin;
  const accountScreenHost = useMemo<AccountSignInHost>(
    () => ({
      runStep: runSignInStep,
      cancel: async (): Promise<void> => {
        if (await cancelOAuthLogin()) return;
        await window.api
          .cancelCanopyCloudOAuthLogin()
          .catch((error: unknown) => reportClientAppError(error));
      },
    }),
    [cancelOAuthLogin, runSignInStep],
  );

  const isSplash = layout === 'splash';
  const confirmedGuest = isGuestAccount(account);
  const apiKeyFallbackAvailable = allowApiKeyFallback && !confirmedGuest;
  const renderedMode =
    mode === 'api_key' && !apiKeyFallbackAvailable ? 'oauth' : mode;
  const localOauthCtaRef = useRef<HTMLButtonElement | null>(null);
  const ctaRef = oauthCtaRef ?? localOauthCtaRef;
  const oauthCancelRef = useRef<HTMLButtonElement | null>(null);
  const previousOauthPendingRef = useRef(oauthPending);
  const previousValidatingRef = useRef(validating);
  const apiKeyInputRef = useRef<HTMLInputElement | null>(null);
  const apiKeySubmitRef = useRef<HTMLButtonElement | null>(null);
  const modeRef = useRef<string | null>(null);
  const accountScreenEmailRef = useRef<HTMLInputElement | null>(null);
  const readyReportedRef = useRef(false);
  const previousUnreadableRef = useRef(accountUnreadable);

  useEffect(() => {
    const ready = !loading && connected && !connectCompletionPending;
    if (!ready) {
      readyReportedRef.current = false;
      return;
    }
    if (readyReportedRef.current) return;
    readyReportedRef.current = true;
    onReadyToContinue?.();
  }, [connectCompletionPending, connected, loading, onReadyToContinue]);

  const paneKey =
    renderedMode === 'oauth'
      ? `oauth:${signInMethods.kind}`
      : (renderedMode ?? null);
  useEffect(() => {
    const previous = modeRef.current;
    modeRef.current = paneKey;
    if (!paneKey || paneKey === 'oauth:loading' || previous === paneKey) {
      return;
    }
    const frame = requestAnimationFrame(() => {
      const target =
        paneKey === 'api_key'
          ? apiKeyInputRef.current
          : (ctaRef.current ?? accountScreenEmailRef.current);
      if (!target) return;

      if (previous === null || previous === 'oauth:loading') {
        const doc = target.ownerDocument;
        const active = doc.activeElement;
        if (
          active !== doc.body &&
          active?.getAttribute('aria-label') !== 'Close'
        ) {
          return;
        }
      }

      target.focus();
    });
    return (): void => cancelAnimationFrame(frame);
  }, [paneKey, ctaRef]);

  useLayoutEffect(() => {
    onAuthPendingChange?.(
      oauthPending ||
        validating ||
        repairing ||
        connectCompletionPending ||
        accountScreenPending,
    );
  }, [
    accountScreenPending,
    connectCompletionPending,
    oauthPending,
    onAuthPendingChange,
    repairing,
    validating,
  ]);

  useEffect(() => {
    const wasUnreadable = previousUnreadableRef.current;
    previousUnreadableRef.current = accountUnreadable;
    if (!wasUnreadable || accountUnreadable) return;
    const frame = requestAnimationFrame(() => ctaRef.current?.focus());
    return (): void => cancelAnimationFrame(frame);
  }, [accountUnreadable, ctaRef]);

  useLayoutEffect(() => {
    if (signInMethods.kind === 'direct') return;
    const wasPending = previousOauthPendingRef.current;
    previousOauthPendingRef.current = oauthPending;
    if (oauthPending) {
      oauthCancelRef.current?.focus();
    } else if (wasPending) {
      ctaRef.current?.focus();
    }
  }, [ctaRef, oauthPending, signInMethods.kind]);

  useLayoutEffect(() => {
    const wasValidating = previousValidatingRef.current;
    previousValidatingRef.current = validating;
    if (
      !wasValidating ||
      validating ||
      !errorMessage ||
      renderedMode !== 'api_key'
    ) {
      return;
    }
    const input = apiKeyInputRef.current;
    if (!input) return;
    const doc = input.ownerDocument;
    if (
      doc.activeElement === doc.body ||
      doc.activeElement === apiKeySubmitRef.current
    ) {
      input.focus();
    }
  }, [errorMessage, renderedMode, validating]);

  const handleApiKeyFormSubmit = (
    e: React.FormEvent<HTMLFormElement>,
  ): void => {
    e.preventDefault();
    void handleSubmitApiKey();
  };

  const rootClass = isSplash
    ? 'flex min-h-60 w-full flex-1 flex-col gap-5 text-center'
    : 'flex min-h-60 flex-1 flex-col gap-5 px-6 pb-6 pt-0';

  const errorSlot =
    errorMessage && !validating && !auth.secureStorageFailure ? (
      <Notice intent="attention" data-testid="cloud-auth-panel-error">
        {errorMessage}
      </Notice>
    ) : null;
  const leadSlot =
    lead === null ? null : <p className="text-s fg-secondary">{lead}</p>;

  let panel: ReactNode;
  if (
    loading ||
    !mode ||
    (renderedMode === 'oauth' && signInMethods.kind === 'loading')
  ) {
    panel = (
      <div className={`flex flex-1 flex-col ${PANEL_GROUP_GAP}`}>
        <p className="text-s fg-secondary">
          Checking {cloudName} account&hellip;
        </p>
      </div>
    );
  } else if (accountUnreadable) {
    panel = (
      <div
        key="recovery"
        className={`flex flex-1 flex-col ${PANEL_GROUP_GAP} animate-fade-in`}
        data-testid="settings-account-canopy-cloud-recovery"
      >
        <CloudAccountRecoveryNotice
          resetting={repairing}
          errorMessage={errorMessage}
          onReset={auth.resetUnreadableAccount}
        />
      </div>
    );
  } else if (renderedMode === 'oauth' && signInMethods.kind === 'direct') {
    const leadShown = onMethodList && leadSlot !== null;
    panel = (
      <div
        key="account-screen"
        className={`flex flex-1 flex-col gap-4 animate-fade-in ${
          isSplash ? 'items-stretch text-left' : ''
        }${!isSplash && !leadShown ? ' pt-2' : ''}`}
        data-testid="settings-account-canopy-cloud-account-screen"
      >
        {onMethodList && leadSlot}
        {errorSlot}
        <AccountSignInPanel
          options={signInMethods.options}
          host={accountScreenHost}
          disabled={!storageAvailable}
          hostBusy={oauthPending}
          onPendingChange={setAccountScreenPending}
          onStepChange={setAccountScreenStep}
          firstControlRef={ctaRef}
          emailFieldRef={accountScreenEmailRef}
        />
        {apiKeyFallbackAvailable && onMethodList && !accountScreenPending ? (
          <div className="flex justify-center">
            <Button
              variant="ghost"
              size="compact"
              onClick={(): void => setMode('api_key')}
              disabled={busy}
              data-testid="settings-account-canopy-cloud-mode-api-key"
            >
              Use an API key instead
            </Button>
          </div>
        ) : null}
      </div>
    );
  } else if (renderedMode === 'oauth') {
    panel = (
      <div
        key="oauth"
        className={`flex flex-1 flex-col ${PANEL_GROUP_GAP} animate-fade-in ${
          isSplash ? 'items-stretch' : ''
        }`}
        data-testid="settings-account-canopy-cloud-oauth"
      >
        {lead === CLOUD_AUTH_DEFAULT_LEAD ? null : leadSlot}
        <ul className={`flex flex-col gap-3 ${isSplash ? 'text-left' : ''}`}>
          {benefits.map((benefit) => {
            const Icon = benefit.icon;
            return (
              <li
                key={benefit.id}
                className="flex items-start gap-3"
                data-testid={`cloud-auth-benefit-${benefit.id}`}
              >
                <Icon
                  size="sm"
                  className="mt-0.5 shrink-0 fg-accent"
                  aria-hidden="true"
                />
                <span className="text-s fg-primary">{benefit.label}</span>
              </li>
            );
          })}
        </ul>

        <div className={`${isSplash ? 'mt-auto ' : ''}flex flex-col gap-2`}>
          {errorSlot}
          <Button
            ref={ctaRef}
            type="button"
            variant="primary"
            size="lg"
            className="w-full"
            onClick={(): void => void auth.handleStartOAuthLogin()}
            disabled={busy || !storageAvailable}
            aria-busy={oauthPending || undefined}
            data-testid="settings-account-canopy-cloud-oauth-login"
          >
            {oauthPending && <LoadingSpinner decorative />}
            {oauthPending
              ? 'Waiting for browser…'
              : `Log in with ${brandText.appName}`}
          </Button>
          <p className="text-center text-xs fg-secondary">{OAUTH_MICROCOPY}</p>
          {oauthPending ? (
            <div className="flex justify-center">
              <Button
                variant="ghost"
                size="compact"
                ref={oauthCancelRef}
                onClick={(): void => void auth.handleCancelOAuthLogin()}
                data-testid="settings-account-canopy-cloud-oauth-cancel"
              >
                Cancel
              </Button>
            </div>
          ) : apiKeyFallbackAvailable ? (
            <div className="flex justify-center">
              <Button
                variant="ghost"
                size="compact"
                onClick={(): void => setMode('api_key')}
                disabled={busy}
                data-testid="settings-account-canopy-cloud-mode-api-key"
              >
                Use an API key instead
              </Button>
            </div>
          ) : null}
        </div>
      </div>
    );
  } else {
    panel = (
      <form
        key="api_key"
        onSubmit={handleApiKeyFormSubmit}
        className={`flex flex-1 flex-col ${PANEL_GROUP_GAP} animate-fade-in text-left`}
        data-testid="settings-account-canopy-cloud-api-key"
      >
        <div>
          <Button
            variant="ghost"
            size="compact"
            onClick={(): void => setMode('oauth')}
            disabled={busy || validating}
            data-testid="settings-account-canopy-cloud-mode-oauth"
          >
            <ChevronRightIcon
              size="sm"
              className="-scale-x-100"
              aria-hidden="true"
            />
            Back to log in
          </Button>
        </div>

        {leadSlot}

        <CanopyCloudApiKeyField
          value={apiKeyInput}
          onChange={handleApiKeyInputChange}
          visible={apiKeyVisible}
          onToggleVisible={(): void => setApiKeyVisible((prev) => !prev)}
          disabled={loading || !storageAvailable || busy || validating}
          inputRef={apiKeyInputRef}
        />

        <div className="flex flex-col mt-auto gap-2">
          {errorSlot}
          <Button
            ref={apiKeySubmitRef}
            type="submit"
            variant="primary"
            size="lg"
            className="w-full"
            disabled={
              busy || !storageAvailable || apiKeyInput.trim().length === 0
            }
            aria-disabled={validating || undefined}
            aria-busy={validating || undefined}
            data-testid="settings-account-canopy-cloud-api-key-submit"
          >
            {validating && <LoadingSpinner decorative />}
            {validating ? 'Connecting…' : 'Connect'}
          </Button>
        </div>
      </form>
    );
  }

  return (
    <>
      <div className={rootClass} data-testid="cloud-auth-panel">
        <SecureStorageNotice
          failure={auth.secureStorageFailure}
          retrying={auth.storageRetrying}
          onRetry={(): void => void auth.retrySecureStorage()}
        />
        {successMessage && !errorMessage && (
          <p
            role="status"
            data-testid="cloud-auth-panel-status"
            className="text-s fg-secondary"
          >
            {successMessage}
          </p>
        )}
        {panel}
      </div>
    </>
  );
}
