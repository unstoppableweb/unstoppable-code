import type { Metadata } from 'next';
import { getBrandForCurrentRequest } from '@/lib/brand';
import { buildBrandMetadata } from '@/lib/metadata';
import { appCanonicalOrigin } from '@/lib/seo/site-origin';
import type { JSX } from 'react';
import { headers } from 'next/headers';
import { redirect } from 'next/navigation';
import { readViewerSession } from '@/lib/account/viewer-session';
import { CALLBACK_URL_PARAM, sanitizeCallbackURL } from '@/lib/callback-url';
import { isEmailPasswordAuthEnabledForAnonymous } from '@/lib/feature-flags/email-password-auth';
import {
  isCloudAiGatewayEnabledForAnonymous,
  isCloudProviderKeysEnabledForAnonymous,
} from '@/lib/feature-flags/ai-gateway';
import { isSsoRedirectEnabledForAnonymous } from '@/lib/feature-flags/sso-redirect';
import { resolveGitHubSetupForwardTarget } from '@/lib/github-setup-forward';
import { resolveWebSignInUiConfig } from '@/lib/web-signin/config';
import {
  buildAuthCompleteUrl,
  CHAT_PAGE,
  SSO_SERVER_PROVIDER_ID,
} from '@/lib/account-api-contracts';
import { getRawRequestHostFromHeaders } from '@/lib/request-origin';
import { isAutomaticSsoEntry } from '@/lib/web-signin/entry-policy';
import {
  isSignedOutLanding,
  UNCONFIRMED_SIGN_OUT,
} from '@/lib/web-signin/signed-out';
import { getFreshSessionUser } from '@/lib/account/auth-gate-service';
import { browserSocialProviders } from '@/lib/auth/social-providers';
import { isSignUpClosed } from '@/lib/auth/sign-up-policy';
import { isSignUpClosedRefusal } from '@/lib/email-auth-contracts';
import { LoginContent } from './login-content';
import { SsoLoginContent, type SsoLoginState } from './sso-login-content';

export { sanitizeCallbackURL };

interface LoginPageProps {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}

export async function generateMetadata(): Promise<Metadata> {
  const brand = await getBrandForCurrentRequest();
  return buildBrandMetadata({
    brand,
    origin: new URL(appCanonicalOrigin()),
    canonicalScope: 'app',
    title: 'Log in',
    index: false,
    canonicalPath: '/login',
  });
}

export default async function LoginPage({
  searchParams,
}: LoginPageProps): Promise<JSX.Element> {
  const resolvedSearchParams = await searchParams;
  const signedOut = isSignedOutLanding(resolvedSearchParams.signedOut);
  const unconfirmedSignOut =
    resolvedSearchParams.signedOut === UNCONFIRMED_SIGN_OUT;
  const forwardTarget = resolveGitHubSetupForwardTarget(resolvedSearchParams);
  if (forwardTarget) redirect(forwardTarget);

  const signInUiConfig = resolveWebSignInUiConfig();
  const currentHeaders = await headers();
  const automaticEntryHost = isAutomaticSsoEntry({
    requestHost: getRawRequestHostFromHeaders({ headers: currentHeaders }),
    mode: signInUiConfig.mode,
  });
  const automaticEntry =
    automaticEntryHost && (await isSsoRedirectEnabledForAnonymous());
  const callbackReturn =
    automaticEntryHost &&
    resolvedSearchParams[CALLBACK_URL_PARAM] !== undefined;

  if (automaticEntry || callbackReturn) {
    const rawCallback = resolvedSearchParams[CALLBACK_URL_PARAM];
    const callbackURL = sanitizeCallbackURL(
      typeof rawCallback === 'string' ? rawCallback : null,
    );
    const account = await getFreshSessionUser(currentHeaders, {
      disableCookieCache: true,
    });
    const signInEnabled =
      signInUiConfig.signInEnabled &&
      signInUiConfig.providerId === SSO_SERVER_PROVIDER_ID;
    const memberAccount = account?.isAnonymous === false ? account : null;
    const terminalState: SsoLoginState | null =
      resolvedSearchParams.error !== undefined
        ? isSignUpClosed() && isSignUpClosedRefusal(resolvedSearchParams.error)
          ? 'sign-up-closed'
          : 'error'
        : signedOut
          ? 'signed-out'
          : null;

    if (memberAccount?.status === 'INACTIVE') {
      return (
        <SsoLoginContent
          key="inactive"
          callbackURL={callbackURL}
          initialState="inactive"
          signInEnabled={signInEnabled}
          unconfirmedSignOut={unconfirmedSignOut}
        />
      );
    }

    if (
      automaticEntry &&
      terminalState === null &&
      (memberAccount?.status === 'ACTIVE' ||
        memberAccount?.status === 'PENDING')
    ) {
      redirect(buildAuthCompleteUrl(callbackURL));
    }

    if (automaticEntry) {
      const initialState: SsoLoginState = !signInEnabled
        ? 'unavailable'
        : (terminalState ?? 'redirecting');

      return (
        <SsoLoginContent
          key={initialState}
          callbackURL={callbackURL}
          initialState={initialState}
          signInEnabled={signInEnabled}
          unconfirmedSignOut={unconfirmedSignOut}
        />
      );
    }
  }

  if (
    resolvedSearchParams[CALLBACK_URL_PARAM] === undefined &&
    !unconfirmedSignOut
  ) {
    const session = await readViewerSession(currentHeaders);
    if (session && session.user.isAnonymous !== true) {
      redirect(CHAT_PAGE);
    }
  }

  return (
    <LoginContent
      emailPasswordAuthEnabled={await isEmailPasswordAuthEnabledForAnonymous()}
      ownSourcesOffered={{
        keys: await isCloudProviderKeysEnabledForAnonymous(),
        gateway: await isCloudAiGatewayEnabledForAnonymous(),
      }}
      signInUiConfig={signInUiConfig}
      socialProviders={browserSocialProviders()}
      signUpClosed={isSignUpClosed()}
    />
  );
}
