'use client';

import type { JSX } from 'react';
import { AuthProviderButton } from '@canopy/ui-shared/components';
import { authClient } from '@/lib/auth-client';
import { clearPendingSignOut } from '@/lib/web-signin/sign-out';
import {
  absoluteFrontendAuthCallback,
  OAUTH_ERROR_CALLBACK_URL,
  type SocialProviderId,
} from '@/lib/account-api-contracts';
import { sanitizeCallbackURL } from '@/lib/callback-url';
import { inviteCodeFromCallback } from '@/lib/invite-code';

interface SocialSignInButtonProps {
  provider: SocialProviderId;
  callbackURL: string;
}

export function SocialSignInButton({
  provider,
  callbackURL,
}: SocialSignInButtonProps): JSX.Element {
  const handleClick = (): void => {
    clearPendingSignOut();
    const safeCallbackURL = sanitizeCallbackURL(callbackURL);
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
    <AuthProviderButton
      provider={provider}
      onClick={handleClick}
      align="center"
    />
  );
}
