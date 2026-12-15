// The sign-in methods an in-app desktop account screen may offer (CAN-10018).
//
// Built from the same predicates the web login page uses, so the desktop
// offers exactly the methods `/login` offers on this host: the configured
// social providers, the OIDC single sign-on provider when it is the chooser
// provider, and email and password when that is on. A host in automatic SSO
// entry with the SSO redirect on offers only SSO, as its login page does. Legacy Unstoppable Domains
// sign-in stays backend-only here, as on the web chooser.

import {
  DESKTOP_SIGN_IN_OPTIONS_VERSION,
  type DesktopSignInOptions,
  type DesktopSignInProviderId,
} from '@canopy/protocol/canopy-server/desktop-sign-in';
import { SSO_SERVER_PROVIDER_ID } from '@/lib/account-api-contracts';
import { browserSocialProviders } from '@/lib/auth/social-providers';
import { isSignUpClosed } from '@/lib/auth/sign-up-policy';
import { isEmailPasswordAuthEnabledForAnonymous } from '@/lib/feature-flags/email-password-auth';
import { isSsoRedirectEnabledForAnonymous } from '@/lib/feature-flags/sso-redirect';
import { resolveWebSignInUiConfig } from '@/lib/web-signin/config';
import { isAutomaticSsoEntry } from '@/lib/web-signin/entry-policy';
import { getRawRequestHostFromHeaders } from '@/lib/request-origin';

/** Whether the OIDC single sign-on provider is offered on the chooser. */
function isSsoOffered(): boolean {
  const config = resolveWebSignInUiConfig();
  return config.signInEnabled && config.providerId === SSO_SERVER_PROVIDER_ID;
}

/**
 * Whether this host's login page goes straight to SSO: the same two checks
 * `/login` makes, the automatic-entry host and the SSO redirect flag.
 */
async function isSsoOnlyHost(
  request: Pick<Request, 'headers'>,
): Promise<boolean> {
  return (
    isAutomaticSsoEntry({
      requestHost: getRawRequestHostFromHeaders(request),
      mode: resolveWebSignInUiConfig().mode,
    }) && (await isSsoRedirectEnabledForAnonymous())
  );
}

async function desktopSignInProviders(
  request: Pick<Request, 'headers'>,
): Promise<{ providers: DesktopSignInProviderId[]; ssoOnly: boolean }> {
  const sso = isSsoOffered();
  if (sso && (await isSsoOnlyHost(request))) {
    return { providers: [SSO_SERVER_PROVIDER_ID], ssoOnly: true };
  }
  const providers: DesktopSignInProviderId[] = [...browserSocialProviders()];
  if (sso) providers.push(SSO_SERVER_PROVIDER_ID);
  return { providers, ssoOnly: false };
}

/** Whether a provider id may start a desktop flow on this host right now. */
export async function isDesktopSignInProviderOffered(
  request: Pick<Request, 'headers'>,
  provider: DesktopSignInProviderId,
): Promise<boolean> {
  return (await desktopSignInProviders(request)).providers.includes(provider);
}

export async function resolveDesktopSignInOptions(
  request: Pick<Request, 'headers'>,
): Promise<DesktopSignInOptions> {
  const { providers, ssoOnly } = await desktopSignInProviders(request);
  return {
    version: DESKTOP_SIGN_IN_OPTIONS_VERSION,
    providers,
    emailPassword: !ssoOnly && (await isEmailPasswordAuthEnabledForAnonymous()),
    signUpClosed: isSignUpClosed(),
  };
}
