'use client';

import type { JSX } from 'react';
import { Button } from '@canopy/ui-shared/components';
import { authClient } from '@/lib/auth-client';
import { clearPendingSignOut } from '@/lib/web-signin/sign-out';
import {
  absoluteFrontendAuthCallback,
  OAUTH_ERROR_CALLBACK_URL,
  type SocialProviderId,
} from '@/lib/account-api-contracts';
import { sanitizeCallbackURL } from '@/lib/callback-url';
import { inviteCodeFromCallback } from '@/lib/invite-code';
import { GoogleIcon } from '@/components/google-icon';
import { GitHubIcon } from '@/components/github-icon';

interface SocialSignInButtonProps {
  /** OAuth provider to start the sign-in flow with. */
  provider: SocialProviderId;
  /** Internal path to return to after the OAuth round trip. */
  callbackURL: string;
}

const PROVIDER_LABEL: Record<SocialProviderId, string> = {
  google: 'Continue with Google',
  github: 'Continue with GitHub',
};

const PROVIDER_GLYPH: Record<SocialProviderId, JSX.Element> = {
  google: <GoogleIcon />,
  github: <GitHubIcon size="lg" />,
};

/**
 * Standardized social sign-in button. Starts the OAuth flow directly via Better
 * Auth and returns the user to `callbackURL` afterward, so callers never need to
 * bounce through the login page first. Used by surfaces (like the invite lander)
 * that want a one-click provider hand-off straight to a specific destination.
 */
export function SocialSignInButton({
  provider,
  callbackURL,
}: SocialSignInButtonProps): JSX.Element {
  const handleClick = (): void => {
    clearPendingSignOut();
    const safeCallbackURL = sanitizeCallbackURL(callbackURL);
    // An invite accept path carries the code closed sign-up needs to admit a
    // new account (CAN-7959).
    const inviteCode = inviteCodeFromCallback(safeCallbackURL);
    void authClient.signIn.social({
      provider,
      ...(inviteCode !== undefined ? { additionalData: { inviteCode } } : {}),
      callbackURL: absoluteFrontendAuthCallback(
        safeCallbackURL,
        window.location.origin,
      ),
      errorCallbackURL: absoluteFrontendAuthCallback(
        OAUTH_ERROR_CALLBACK_URL,
        window.location.origin,
      ),
    });
  };

  return (
    <Button
      variant="secondary"
      size="lg"
      onClick={handleClick}
      className="w-full"
    >
      {PROVIDER_GLYPH[provider]}
      {PROVIDER_LABEL[provider]}
    </Button>
  );
}
