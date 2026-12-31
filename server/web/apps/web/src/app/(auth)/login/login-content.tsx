'use client';

import { reportWebAppError } from '@/lib/web-app-error';
import { AuthProviderButton } from '@canopy/ui-shared/components';
import {
  AuthRouteCard,
  AuthRouteSurface,
} from '@/components/auth-route-surface';

import { Suspense, useEffect, useState, type JSX } from 'react';
import { useSearchParams } from 'next/navigation';
import { authClient } from '@/lib/auth-client';
import { sanitizeCallbackURL } from '@/lib/callback-url';
import {
  compactDesktopAuthCallbackForSignIn,
  isDesktopAuthCallback,
  stashDesktopAuthCallback,
} from '@/lib/desktop-auth-stash';
import {
  absoluteFrontendAuthCallback,
  LOG_IN_LABEL,
  buildAuthCompleteUrl,
  CALLBACK_URL_PARAM,
  SSO_SERVER_PROVIDER_ID,
  type LoginButtonProviderId,
  type SocialProviderId,
} from '@/lib/account-api-contracts';
import type { SafeWebSignInUiConfig } from '@/lib/web-signin/ui-config';
import { buildSsoFailureUrl } from '@/lib/web-signin/entry-policy';
import { BrandLogo } from '@/components/canopy-logo';
import { GlyphBackdrop } from '@/components/glyph-field';
import { ThemeToggle } from '@/components/theme-toggle';
import { useBrand } from '@/components/brand-provider';
import {
  AuthFocusBody,
  AuthFocusStage,
  AuthFocusTitle,
} from '@/components/auth-focus-stage';
import { hasMarketingSurface } from '@/lib/marketing-surface';
import {
  FinishSignOutNotice,
  useFinishSignOut,
} from '@/lib/web-signin/finish-sign-out';
import { clearPendingSignOut } from '@/lib/web-signin/sign-out';
import { UNCONFIRMED_SIGN_OUT } from '@/lib/web-signin/signed-out';
import { ErrorBanner } from '@canopy/ui-shared/primitives/StatusBlocks';
import { Divider, Notice } from '@canopy/ui-shared/components';
import { inviteCodeFromCallback } from '@/lib/invite-code';
import { isSignUpClosedRefusal } from '@/lib/email-auth-contracts';
import { EmailAuthPanel } from './email-auth-panel';
import {
  parseEmailAuthMode,
  SIGN_UP_CLOSED_ERROR,
  type EmailAuthMode,
  type EmailAuthStep,
} from './email-auth-state';
import { LOGIN_NOTICE_PARAM, parseLoginNotice } from '@/lib/login-notice';
import { LoginNoticeLine, type OwnSourcesOffered } from './login-notice';

export { sanitizeCallbackURL };

interface LoginContentProps {
  emailPasswordAuthEnabled: boolean;
  ownSourcesOffered: OwnSourcesOffered;
  signInUiConfig: SafeWebSignInUiConfig;
  socialProviders: readonly SocialProviderId[];
  signUpClosed: boolean;
}

interface LoginFormProps extends LoginContentProps {
  initialMode: EmailAuthMode;
  signUpRefused: boolean;
}

function showsProviderButtons(step: EmailAuthStep): boolean {
  return step === 'signin' || step === 'signup' || step === 'verified';
}

function marketingTitle(step: EmailAuthStep): string {
  switch (step) {
    case 'signup':
      return 'Create your account';
    case 'verify':
      return 'Check your email';
    case 'forgot':
    case 'reset':
      return 'Reset your password';
    default:
      return LOG_IN_LABEL;
  }
}

function plainIntro(step: EmailAuthStep): string {
  switch (step) {
    case 'signup':
      return 'Create your account';
    case 'verify':
      return 'Check your email';
    case 'forgot':
    case 'reset':
      return 'Reset your password';
    default:
      return 'Log in to continue';
  }
}

function SocialProviderButton({
  provider,
  onClick,
  disabled,
  marketing,
}: {
  provider: SocialProviderId;
  onClick: () => void;
  disabled: boolean;
  marketing: boolean;
}): JSX.Element {
  return (
    <AuthProviderButton
      provider={provider}
      onClick={onClick}
      disabled={disabled}
      align={marketing ? 'center' : 'start'}
    />
  );
}

function LoginForm({
  emailPasswordAuthEnabled,
  ownSourcesOffered,
  signInUiConfig,
  socialProviders,
  signUpClosed,
  initialMode,
  signUpRefused,
}: LoginFormProps): JSX.Element {
  const brand = useBrand();
  const marketing = hasMarketingSurface(brand);
  const searchParams = useSearchParams();
  const callbackURL = sanitizeCallbackURL(searchParams.get(CALLBACK_URL_PARAM));
  const providerCallbackURL = compactDesktopAuthCallbackForSignIn(callbackURL);
  const inviteCode = inviteCodeFromCallback(callbackURL);
  const signUpOffered = !signUpClosed || inviteCode !== undefined;
  const inviteData = inviteCode !== undefined ? { inviteCode } : undefined;
  const finishSignOut = useFinishSignOut(
    searchParams.get('signedOut') === UNCONFIRMED_SIGN_OUT,
  );
  const notice = parseLoginNotice(searchParams.get(LOGIN_NOTICE_PARAM));

  useEffect(() => {
    if (isDesktopAuthCallback(callbackURL)) {
      stashDesktopAuthCallback(callbackURL);
    }
  }, [callbackURL]);

  const [step, setStep] = useState<EmailAuthStep>(initialMode);
  const [submitting, setSubmitting] = useState(false);
  const [socialLoading, setSocialLoading] =
    useState<LoginButtonProviderId | null>(null);
  const [error, setError] = useState<string | null>(() => {
    const errors = searchParams.getAll('error');
    if (errors.length === 0) return null;
    return signUpClosed && isSignUpClosedRefusal(errors)
      ? SIGN_UP_CLOSED_ERROR
      : signInUiConfig.errorMessage;
  });

  const busy = submitting || socialLoading !== null;
  const providersVisible =
    !emailPasswordAuthEnabled || showsProviderButtons(step);
  const showProviderButton =
    signInUiConfig.signInEnabled &&
    signInUiConfig.providerId === SSO_SERVER_PROVIDER_ID;
  const visibleProviderButtonCount =
    socialProviders.length + Number(showProviderButton);
  const showOtherWaysDivider = visibleProviderButtonCount > 2;
  const [firstSocialProvider, ...otherSocialProviders] = socialProviders;
  const noSignInMethod =
    visibleProviderButtonCount === 0 && !emailPasswordAuthEnabled;

  const handleSignInFailure = (): void => {
    setError(signInUiConfig.errorMessage);
    setSocialLoading(null);
  };

  const handleSocialSignIn = async (
    provider: SocialProviderId,
  ): Promise<void> => {
    if (busy) return;
    setError(null);
    setSocialLoading(provider);
    clearPendingSignOut();
    const authCompleteUrl = buildAuthCompleteUrl(providerCallbackURL);
    try {
      const result = await authClient.signIn.social({
        provider,
        ...(inviteData !== undefined ? { additionalData: inviteData } : {}),
        callbackURL: absoluteFrontendAuthCallback(
          authCompleteUrl,
          window.location.origin,
        ),
        errorCallbackURL: absoluteFrontendAuthCallback(
          buildSsoFailureUrl(providerCallbackURL),
          window.location.origin,
        ),
      });
      if (result.error) handleSignInFailure();
    } catch (error) {
      handleSignInFailure();
      reportWebAppError(error, { surface: 'window' });
    }
  };

  const handleProviderSignIn = async (): Promise<void> => {
    if (busy) return;
    const providerId = signInUiConfig.providerId;
    if (!providerId) return;
    setError(null);
    setSocialLoading(providerId);
    clearPendingSignOut();
    try {
      const result = await authClient.signIn.social({
        provider: providerId,
        ...(inviteData !== undefined ? { additionalData: inviteData } : {}),
        callbackURL: absoluteFrontendAuthCallback(
          buildAuthCompleteUrl(providerCallbackURL),
          window.location.origin,
        ),
        errorCallbackURL: absoluteFrontendAuthCallback(
          buildSsoFailureUrl(providerCallbackURL),
          window.location.origin,
        ),
      });
      if (result.error) handleSignInFailure();
    } catch (error) {
      handleSignInFailure();
      reportWebAppError(error, { surface: 'window' });
    }
  };

  const body = (
    <>
      <FinishSignOutNotice state={finishSignOut} />
      <LoginNoticeLine
        notice={notice}
        step={step}
        ownSourcesOffered={ownSourcesOffered}
      />

      {signUpRefused && step === 'signin' && (
        <Notice
          role="status"
          className="w-full"
          data-testid="login-sign-up-closed-notice"
        >
          {SIGN_UP_CLOSED_ERROR}
        </Notice>
      )}

      {noSignInMethod && (
        <Notice
          intent="attention"
          role="status"
          title="No login method is set up"
          className="w-full"
          data-testid="login-no-sign-in-method"
        >
          Ask your admin to set one up.
        </Notice>
      )}

      {providersVisible && visibleProviderButtonCount > 0 && (
        <div
          data-testid="login-provider-options"
          className="flex w-full flex-col gap-4"
        >
          {firstSocialProvider !== undefined && (
            <SocialProviderButton
              provider={firstSocialProvider}
              onClick={() => void handleSocialSignIn(firstSocialProvider)}
              disabled={busy}
              marketing={marketing}
            />
          )}
          {showOtherWaysDivider && (
            <div
              data-testid="login-other-ways-divider"
              className="py-2 flex w-full items-center gap-3"
            >
              <Divider aria-hidden className="flex-1" />
              <span className="text-xs fg-secondary">Other ways to log in</span>
              <Divider aria-hidden className="flex-1" />
            </div>
          )}
          {otherSocialProviders.map((provider) => (
            <SocialProviderButton
              key={provider}
              provider={provider}
              onClick={() => void handleSocialSignIn(provider)}
              disabled={busy}
              marketing={marketing}
            />
          ))}
          {showProviderButton && (
            <AuthProviderButton
              provider={SSO_SERVER_PROVIDER_ID}
              onClick={() => void handleProviderSignIn()}
              disabled={busy}
              align={marketing ? 'center' : 'start'}
            />
          )}
        </div>
      )}

      {emailPasswordAuthEnabled && (
        <>
          {providersVisible && visibleProviderButtonCount > 0 && (
            <div className="flex w-full items-center gap-3">
              <Divider aria-hidden className="flex-1" />
              <span className="text-xs fg-secondary">Or</span>
              <Divider aria-hidden className="flex-1" />
            </div>
          )}
          <ErrorBanner
            errorSource="login-form"
            className="w-full"
            error={error}
          />
          <EmailAuthPanel
            step={step}
            onStepChange={(next) => {
              setStep(next);
              setError(null);
            }}
            callbackURL={callbackURL}
            disabled={socialLoading !== null}
            onBusyChange={setSubmitting}
            socialProviders={socialProviders}
            inviteCode={inviteCode}
            signUpOffered={signUpOffered}
          />
        </>
      )}

      {!emailPasswordAuthEnabled && (
        <ErrorBanner
          errorSource="login-form"
          className="w-full"
          error={error}
        />
      )}
    </>
  );

  if (marketing) {
    return (
      <AuthFocusStage>
        <AuthFocusTitle>{marketingTitle(step)}</AuthFocusTitle>
        <AuthFocusBody>{body}</AuthFocusBody>
      </AuthFocusStage>
    );
  }

  return (
    <AuthRouteSurface marketing={false}>
      <GlyphBackdrop
        rows={44}
        glyphClassName="fg-primary/7"
        maskClassName="[mask-image:radial-gradient(ellipse_70%_60%_at_50%_50%,transparent_30%,black_80%)]"
      />
      <div className="absolute right-4 top-4">
        <ThemeToggle />
      </div>
      <AuthRouteCard marketing={false}>
        <div className="flex flex-col items-center gap-6">
          <div className="flex items-center gap-2.5">
            <BrandLogo size={36} className="fg-accent" />
            <span className="font-mono text-xl font-medium fg-accent">
              {brand.web.title || brand.displayName}
            </span>
          </div>
          <p className="text-s fg-secondary">{plainIntro(step)}</p>
          {body}
        </div>
      </AuthRouteCard>
    </AuthRouteSurface>
  );
}

function LoginFormForUrl(props: LoginContentProps): JSX.Element {
  const searchParams = useSearchParams();
  const requestedMode = parseEmailAuthMode(searchParams.get('mode'));
  const signUpRefused =
    requestedMode === 'signup' &&
    props.signUpClosed &&
    inviteCodeFromCallback(
      sanitizeCallbackURL(searchParams.get(CALLBACK_URL_PARAM)),
    ) === undefined;
  const mode = signUpRefused ? 'signin' : requestedMode;
  return (
    <LoginForm
      {...props}
      initialMode={mode}
      signUpRefused={signUpRefused}
      key={requestedMode}
    />
  );
}

export function LoginContent(props: LoginContentProps): JSX.Element {
  return (
    <Suspense fallback={null}>
      <LoginFormForUrl {...props} />
    </Suspense>
  );
}
