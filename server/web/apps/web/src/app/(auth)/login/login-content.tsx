'use client';

import { reportWebAppError } from '@/lib/web-app-error';
import { Button } from '@canopy/ui-shared/components';
import {
  AuthRouteCard,
  AuthRouteSurface,
} from '@/components/auth-route-surface';

import { Heading } from '@canopy/ui-shared/primitives/Heading';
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
  buildAuthCompleteUrl,
  CALLBACK_URL_PARAM,
  SSO_SERVER_PROVIDER_ID,
  type LoginButtonProviderId,
  type SocialProviderId,
} from '@/lib/account-api-contracts';
import type {
  SafeWebSignInUiConfig,
  WebSignInProviderId,
} from '@/lib/web-signin/ui-config';
import { buildSsoFailureUrl } from '@/lib/web-signin/entry-policy';
import { BrandLogo } from '@/components/canopy-logo';
import { GlyphBackdrop } from '@/components/glyph-field';
import { GoogleIcon } from '@/components/google-icon';
import { GitHubIcon } from '@/components/github-icon';
import { SingleSignOnIcon } from '@/components/single-sign-on-icon';
import { ThemeToggle } from '@/components/theme-toggle';
import { useBrand } from '@/components/brand-provider';
import { UnstoppableAuthAside } from '@/components/unstoppable-marketing-shell';
import marketingStyles from '@/components/unstoppable-marketing-pages.module.css';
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

// The `callbackURL` sanitization rule lives in the shared transport module so
// the backend `/auth-complete` route and every auth page apply the identical
// rule (Transport plan — Contract C). Re-exported here to preserve the existing
// public import surface (and tests) of this page.
export { sanitizeCallbackURL };

interface LoginContentProps {
  emailPasswordAuthEnabled: boolean;
  /**
   * What a new account may connect instead of buying credits (CAN-7502):
   * its own Claude or ChatGPT key, and its AI gateway.
   */
  ownSourcesOffered: OwnSourcesOffered;
  /** Secret-free configuration for at most one generic-OAuth provider. */
  signInUiConfig: SafeWebSignInUiConfig;
  /**
   * The configured social providers, in display order (CAN-7959). An
   * unconfigured provider has no button and no route.
   */
  socialProviders: readonly SocialProviderId[];
  /** Sign-up needs an invite (`CANOPY_SIGN_UP=closed`, CAN-7959). */
  signUpClosed: boolean;
}

interface LoginFormProps extends LoginContentProps {
  initialMode: EmailAuthMode;
  /** `?mode=signup` was asked for, but sign-up is closed and no invite came. */
  signUpRefused: boolean;
}

const SOCIAL_PROVIDER_BUTTONS: Record<
  SocialProviderId,
  { testId: string; label: string; icon: JSX.Element }
> = {
  google: {
    testId: 'login-google-signin',
    label: 'Continue with Google',
    icon: <GoogleIcon />,
  },
  github: {
    testId: 'login-github-signin',
    label: 'Continue with GitHub',
    icon: <GitHubIcon size={18} />,
  },
};

/** Code and reset steps hide the provider buttons to keep one task in view. */
function showsProviderButtons(step: EmailAuthStep): boolean {
  return step === 'signin' || step === 'signup' || step === 'verified';
}

function marketingIntro(step: EmailAuthStep): {
  eyebrow: string | null;
  title: string;
  body: string | null;
} {
  switch (step) {
    case 'signup':
      return {
        eyebrow: 'Get started',
        title: 'Create your account',
        body: 'Create one project for every agent and every kind of work.',
      };
    case 'verify':
      return { eyebrow: null, title: 'Check your email', body: null };
    case 'forgot':
    case 'reset':
      return { eyebrow: null, title: 'Reset your password', body: null };
    default:
      return { eyebrow: null, title: 'Sign in', body: null };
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
      return 'Sign in to continue';
  }
}

interface ProviderButton {
  testId: string;
  label: string;
  icon: JSX.Element;
}

function resolveProviderButton(
  providerId: WebSignInProviderId | null,
): ProviderButton | null {
  switch (providerId) {
    case SSO_SERVER_PROVIDER_ID:
      return {
        testId: 'login-sso-signin',
        label: 'Continue with Single Sign-On',
        icon: <SingleSignOnIcon />,
      };
    default:
      return null;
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
  const button = SOCIAL_PROVIDER_BUTTONS[provider];
  return (
    <Button
      type="button"
      data-testid={button.testId}
      onClick={onClick}
      disabled={disabled}
      variant="secondary"
      size="lg"
      leadingIcon
      data-auth-action="provider"
      className={marketing ? undefined : 'w-full justify-start'}
    >
      {button.icon}
      {button.label}
    </Button>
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
  // The invite lander sends visitors here with its accept path as the
  // callback; that is the only invite carrier (CAN-7959).
  const inviteCode = inviteCodeFromCallback(callbackURL);
  const signUpOffered = !signUpClosed || inviteCode !== undefined;
  const inviteData = inviteCode !== undefined ? { inviteCode } : undefined;
  const finishSignOut = useFinishSignOut(
    searchParams.get('signedOut') === UNCONFIRMED_SIGN_OUT,
  );
  const notice = parseLoginNotice(searchParams.get(LOGIN_NOTICE_PARAM));

  // Desktop connect flows carry their OAuth params inside the callbackURL, and
  // the sign-in round trip (provider redirects, /auth-complete, /two-factor)
  // has repeatedly mangled that nested query in the wild. Stash the callback in
  // sessionStorage so /desktop-auth can restore the params if the query
  // arrives broken after sign-in.
  useEffect(() => {
    if (isDesktopAuthCallback(callbackURL)) {
      stashDesktopAuthCallback(callbackURL);
    }
  }, [callbackURL]);

  const [step, setStep] = useState<EmailAuthStep>(initialMode);
  const [submitting, setSubmitting] = useState(false);
  const [socialLoading, setSocialLoading] =
    useState<LoginButtonProviderId | null>(null);
  // The provider-supplied error value is untrusted; only its presence selects
  // the mode-specific internal copy. The one value matched is closed
  // sign-up's own code, and only while sign-up is closed.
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
  const intro = marketingIntro(step);
  const providerButton = resolveProviderButton(signInUiConfig.providerId);
  const showProviderButton =
    signInUiConfig.signInEnabled && providerButton !== null;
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
    // OAuth sign-in always returns through the backend `/auth-complete` route so
    // the 2FA gate can interpose `/two-factor` before reaching the final target
    // (Transport Contract C).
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

  // The optional SSO control uses the generic-OAuth path and the `/auth-complete`
  // chokepoint that enforces the 2FA gate. Legacy UD remains backend-only.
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
        // Never expose provider-controlled error details in the callback URL;
        // only the sanitized destination survives the failure.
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

  return (
    <AuthRouteSurface marketing={marketing}>
      {/* Shared glyph theme; mask clears the center so the card floats on
          clean background with the texture at the edges. */}
      {marketing ? (
        <>
          <UnstoppableAuthAside />
          <div className={marketingStyles.authThemeToggle}>
            <ThemeToggle />
          </div>
        </>
      ) : (
        <>
          <GlyphBackdrop
            rows={44}
            glyphClassName="fg-primary/7"
            maskClassName="[mask-image:radial-gradient(ellipse_70%_60%_at_50%_50%,transparent_30%,black_80%)]"
          />
          <div className="absolute right-4 top-4">
            <ThemeToggle />
          </div>
        </>
      )}
      <AuthRouteCard marketing={marketing}>
        <div
          className={`flex flex-col items-center gap-6 ${
            marketing ? marketingStyles.authFormBody : ''
          }`}
        >
          {marketing ? (
            <div className={marketingStyles.authIntro}>
              {intro.eyebrow !== null && <span>{intro.eyebrow}</span>}
              <Heading level={1} variant="page">
                {intro.title}
              </Heading>
              {intro.body !== null && <p>{intro.body}</p>}
            </div>
          ) : (
            <>
              <div className="flex items-center gap-2.5">
                <BrandLogo size={36} className="fg-accent" />
                <span className="font-mono text-xl font-semibold fg-accent">
                  {brand.web.title || brand.displayName}
                </span>
              </div>
              <p className="text-s fg-secondary">{plainIntro(step)}</p>
            </>
          )}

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
            // Fixed operator-facing state: nothing to sign in with
            // (CAN-7959). Not an error report, so it records nothing.
            <Notice
              intent="attention"
              role="status"
              title="No sign-in method is set up"
              className="w-full"
              data-testid="login-no-sign-in-method"
            >
              Ask your admin to set one up.
            </Notice>
          )}

          {providersVisible && visibleProviderButtonCount > 0 && (
            <div
              data-testid="login-provider-options"
              className="flex w-full flex-col gap-3"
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
                  <span className="text-xs fg-secondary">
                    Other ways to sign in
                  </span>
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
              {showProviderButton && providerButton !== null && (
                <Button
                  type="button"
                  data-testid={providerButton.testId}
                  onClick={() => void handleProviderSignIn()}
                  disabled={busy}
                  variant="secondary"
                  size="lg"
                  leadingIcon
                  data-auth-action="provider"
                  className={marketing ? undefined : 'w-full justify-start'}
                >
                  {providerButton.icon}
                  {providerButton.label}
                </Button>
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
              {/* Full width: the card centres its children, which would
                  otherwise shrink the banner to its narrowest word. The
                  card's gap spaces it. */}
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
        </div>
      </AuthRouteCard>
    </AuthRouteSurface>
  );
}

function LoginFormForUrl(props: LoginContentProps): JSX.Element {
  const searchParams = useSearchParams();
  const requestedMode = parseEmailAuthMode(searchParams.get('mode'));
  // Closed sign-up without an invite renders sign-in with a notice instead.
  const signUpRefused =
    requestedMode === 'signup' &&
    props.signUpClosed &&
    inviteCodeFromCallback(
      sanitizeCallbackURL(searchParams.get(CALLBACK_URL_PARAM)),
    ) === undefined;
  const mode = signUpRefused ? 'signin' : requestedMode;
  // A top-nav click while already on /login changes only the query string.
  // Remount the form for that explicit intent so its local mode does not keep
  // the previous view, while the in-form mode switch still works normally.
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
  // `useSearchParams` requires a Suspense boundary so static prerendering does
  // not de-opt the whole route to client-side rendering.
  return (
    <Suspense fallback={null}>
      <LoginFormForUrl {...props} />
    </Suspense>
  );
}
