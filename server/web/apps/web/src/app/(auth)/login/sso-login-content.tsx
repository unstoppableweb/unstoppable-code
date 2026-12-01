'use client';

import {
  AuthRouteCard,
  AuthRouteSurface,
} from '@/components/auth-route-surface';

import { useCallback, useEffect, useRef, useState, type JSX } from 'react';
import { Button } from '@canopy/ui-shared/components';
import { authClient } from '@/lib/auth-client';
import {
  absoluteFrontendAuthCallback,
  buildAuthCompleteUrl,
  SSO_SERVER_PROVIDER_ID,
} from '@/lib/account-api-contracts';
import {
  compactDesktopAuthCallbackForSignIn,
  isDesktopAuthCallback,
  stashDesktopAuthCallback,
} from '@/lib/desktop-auth-stash';
import { navigateToHref } from '@/lib/browser-navigation';
import { buildSsoFailureUrl } from '@/lib/web-signin/entry-policy';
import { inviteCodeFromCallback } from '@/lib/invite-code';
import { clearPendingSignOut, signOutLocally } from '@/lib/web-signin/sign-out';
import {
  FinishSignOutNotice,
  useFinishSignOut,
} from '@/lib/web-signin/finish-sign-out';
import { BrandLogo } from '@/components/canopy-logo';
import { GlyphBackdrop } from '@/components/glyph-field';
import { ThemeToggle } from '@/components/theme-toggle';
import { useBrand } from '@/components/brand-provider';
import { UnstoppableAuthAside } from '@/components/unstoppable-marketing-shell';
import marketingStyles from '@/components/unstoppable-marketing-pages.module.css';
import { hasMarketingSurface } from '@/lib/marketing-surface';
import { SIGN_UP_CLOSED_ERROR } from './email-auth-state';

export type SsoLoginState =
  | 'redirecting'
  | 'error'
  /**
   * Closed sign-up refused a new account (CAN-8123). Terminal like `'error'`:
   * it never starts the automatic redirect, so an identity provider that
   * signs the same account back in silently can't loop.
   */
  | 'sign-up-closed'
  | 'signed-out'
  | 'unavailable'
  | 'inactive';

export interface SsoLoginContentProps {
  callbackURL: string;
  initialState: SsoLoginState;
  signInEnabled: boolean;
  /** The user arrived from a sign-out the server didn't confirm in time. */
  unconfirmedSignOut?: boolean;
}

export function SsoLoginContent({
  callbackURL,
  initialState,
  signInEnabled,
  unconfirmedSignOut = false,
}: SsoLoginContentProps): JSX.Element {
  const brand = useBrand();
  const marketing = hasMarketingSurface(brand);
  const [state, setState] = useState<SsoLoginState>(initialState);
  const finishSignOut = useFinishSignOut(unconfirmedSignOut);
  const [signOutPending, setSignOutPending] = useState(false);
  const signInPendingRef = useRef(false);

  const failSignIn = useCallback((): void => {
    signInPendingRef.current = false;
    setState('error');
  }, []);

  const startSignIn = useCallback((): void => {
    if (!signInEnabled || signInPendingRef.current) return;
    signInPendingRef.current = true;
    setState('redirecting');
    clearPendingSignOut();

    if (isDesktopAuthCallback(callbackURL)) {
      stashDesktopAuthCallback(callbackURL);
    }
    const compactedCallback = compactDesktopAuthCallbackForSignIn(callbackURL);
    // Closed sign-up admits a new SSO account only with an invite (CAN-7959).
    const inviteCode = inviteCodeFromCallback(callbackURL);

    void authClient.signIn
      .social({
        provider: SSO_SERVER_PROVIDER_ID,
        ...(inviteCode !== undefined ? { additionalData: { inviteCode } } : {}),
        // Absolute on the page's own origin, as on the main sign-in page: on
        // API gateway ingress a relative callback would resolve against the
        // API host and name no brand.
        callbackURL: absoluteFrontendAuthCallback(
          buildAuthCompleteUrl(compactedCallback),
          window.location.origin,
        ),
        errorCallbackURL: absoluteFrontendAuthCallback(
          buildSsoFailureUrl(compactedCallback),
          window.location.origin,
        ),
      })
      .then((result) => {
        if (result.error) failSignIn();
      })
      .catch(failSignIn);
  }, [callbackURL, failSignIn, signInEnabled]);

  useEffect(() => {
    if (initialState === 'redirecting') startSignIn();
  }, [initialState, startSignIn]);

  const handleSignOut = async (): Promise<void> => {
    if (signOutPending) return;
    setSignOutPending(true);
    await signOutLocally(navigateToHref);
  };

  let message: string;
  let role: 'alert' | 'status' | undefined;
  let action: JSX.Element | null = null;

  switch (state) {
    case 'redirecting':
      message = 'Redirecting to sign in…';
      role = 'status';
      break;
    case 'error':
      message = 'Sign-in failed. Please try again.';
      role = 'alert';
      action = (
        <Button variant="primary" onClick={startSignIn}>
          Try again
        </Button>
      );
      break;
    case 'sign-up-closed':
      message = SIGN_UP_CLOSED_ERROR;
      role = 'alert';
      // For someone who picked the wrong identity-provider account. The
      // invite code, if any, rides along from the callback URL.
      action = (
        <Button variant="primary" onClick={startSignIn}>
          Sign in
        </Button>
      );
      break;
    case 'signed-out':
      message = "You're signed out.";
      action = (
        <Button variant="primary" onClick={startSignIn}>
          Sign in
        </Button>
      );
      break;
    case 'unavailable':
      message = 'Sign-in is temporarily unavailable.';
      role = 'alert';
      action = (
        <Button variant="primary" onClick={() => window.location.reload()}>
          Try again
        </Button>
      );
      break;
    case 'inactive':
      message = 'Your account is inactive.';
      role = 'alert';
      action = (
        <Button
          variant="secondary"
          disabled={signOutPending}
          onClick={() => void handleSignOut()}
        >
          Sign out
        </Button>
      );
      break;
  }

  return (
    <AuthRouteSurface marketing={marketing}>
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
          className={`flex flex-col items-center gap-6 text-center ${
            marketing ? marketingStyles.authFormBody : ''
          }`}
        >
          {!marketing && (
            <div className="flex items-center gap-2.5">
              <BrandLogo size={36} className="fg-accent" />
              <span className="font-mono text-xl font-semibold fg-accent">
                {brand.web.title || brand.displayName}
              </span>
            </div>
          )}
          <p className="text-s fg-primary" role={role}>
            {message}
          </p>
          {action}
          <FinishSignOutNotice state={finishSignOut} />
        </div>
      </AuthRouteCard>
    </AuthRouteSurface>
  );
}
