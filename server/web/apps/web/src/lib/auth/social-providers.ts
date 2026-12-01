// ---------------------------------------------------------------------------
// OAuth sign-in providers, registered only when configured (CAN-7959).
//
// Which providers are configured is decided once, in
// `lib/config/social-provider-settings.ts` (shared with the boot check). This
// module turns that into Better Auth's `socialProviders` option, the
// account-linking trusted list, and the provider ids the browser offers. An
// unconfigured provider is not registered, so its start and callback routes
// don't exist; a half-configured pair registers nothing.
//
// No database or request access here: the profile mappers that read the
// database come in through `deps`.
// ---------------------------------------------------------------------------

import type { AppleOptions, SocialProviders } from 'better-auth';
import {
  SOCIAL_PROVIDER_IDS as BROWSER_SOCIAL_PROVIDER_IDS,
  type SocialProviderId as BrowserSocialProviderId,
} from '@/lib/account-api-contracts';
import type { EnvSource } from '@/lib/config/read-setting';
import {
  appleSignInClientId,
  isPairedProviderConfigured,
  pairedProviderCredentials,
} from '@/lib/config/social-provider-settings';
import { createGitHubRefreshAccessToken } from '@/lib/github/user-token-refresh';
import type { OAuthTokenStorageMode } from '@/lib/oauth-token-storage-mode';

export {
  configuredSocialProviders,
  isAppleSignInConfigured,
} from '@/lib/config/social-provider-settings';

export interface SocialProviderDeps {
  /** The stored address a Google-hosted alias resolves to, else `email`. */
  readonly resolveOAuthLinkEmail: (email: string) => Promise<string>;
  /** Refuses an unverified Apple address; see apple-email-verification-guard.ts. */
  readonly mapAppleProfileToUser: NonNullable<AppleOptions['mapProfileToUser']>;
  readonly oauthTokenStorageMode: OAuthTokenStorageMode;
}

function githubNoreplyEmail(profile: {
  id?: string | number;
  login?: string | null;
}): string | null {
  if (profile.id === undefined || profile.id === null) {
    return null;
  }

  const id = String(profile.id);
  const login = profile.login?.trim();
  return login
    ? `${id}+${login}@users.noreply.github.com`
    : `${id}@users.noreply.github.com`;
}

/** Better Auth's `socialProviders`, holding only the configured providers. */
export function buildSocialProviders(
  env: EnvSource,
  deps: SocialProviderDeps,
): SocialProviders {
  const providers: SocialProviders = {};

  const google = pairedProviderCredentials('google', env);
  if (google) {
    providers.google = {
      clientId: google.clientId,
      clientSecret: google.clientSecret,
      // Dot and plus aliases of an existing Gmail account link into it.
      mapProfileToUser: async (profile) => ({
        email: await deps.resolveOAuthLinkEmail(profile.email),
      }),
    };
  }

  const github = pairedProviderCredentials('github', env);
  if (github) {
    providers.github = {
      clientId: github.clientId,
      clientSecret: github.clientSecret,
      // Ordinary deployments retain Better Auth's existing refresh provider.
      // The classified refresh handler is part of the explicit migration.
      ...(deps.oauthTokenStorageMode === 'legacy'
        ? {}
        : {
            refreshAccessToken: createGitHubRefreshAccessToken({
              clientId: github.clientId,
              clientSecret: github.clientSecret,
            }),
          }),
      // Exact email only: GitHub is a trusted linking provider, and its
      // profile email can be an unverified primary address, so a canonical
      // match would link an unproven alias into an existing account.
      mapProfileToUser: (profile) => ({
        email: profile.email ?? githubNoreplyEmail(profile),
      }),
    };
  }

  const appleClientId = appleSignInClientId(env);
  if (appleClientId !== undefined) {
    // iOS-only native "Sign in with Apple": the mobile app runs Apple's
    // native ASAuthorizationController flow and sends the resulting identity
    // token to `auth.api.signInSocial({ body: { provider: 'apple', idToken } } })`.
    // There is intentionally no web-redirect (authorization-code) flow, so
    // `clientSecret` is deliberately omitted:
    // - `clientSecret` is only read by this provider's
    //   `createAuthorizationURL`/`validateAuthorizationCode` methods (the web
    //   OAuth redirect + code-exchange path), which Canopy never calls.
    // - The native path's `verifyIdToken` only checks the JWT signature
    //   against Apple's JWKS (issuer `https://appleid.apple.com`) plus the
    //   audience — which resolves to `appBundleIdentifier` below, matching the
    //   bundle id native tokens carry as `aud` — and never reads
    //   `clientSecret`. Confirmed against
    //   `@better-auth/core/src/social-providers/apple.ts` and
    //   `oauth-provider.ts` (`ProviderOptions.clientSecret` is optional).
    // `APPLE_CLIENT_ID` supplies both `clientId` and `appBundleIdentifier`;
    // unset, Apple is not registered and native sign-in answers 404.
    providers.apple = {
      clientId: appleClientId,
      appBundleIdentifier: appleClientId,
      // Reject unverified Apple emails (`email_verified` `false`/`"false"`,
      // e.g. Sign in with Apple at Work & School) before Better Auth can
      // create a user. Keeping `'apple'` out of `trustedProviders` (see
      // `accountLinkingTrustedProviders`) only blocks Apple linking INTO an
      // existing account; it does not stop Apple from CREATING an account
      // with an unverified email that a later verified google/github sign-in
      // would implicitly link into (account pre-hijacking). See
      // apple-email-verification-guard.ts.
      mapProfileToUser: deps.mapAppleProfileToUser,
    };
  }

  return providers;
}

const ACCOUNT_LINKING_TRUSTED_PROVIDERS = [
  'google',
  'github',
  'credential',
] as const;

/**
 * Account linking's `trustedProviders`: the configured Google and GitHub plus
 * `credential`. Apple is never trusted; see the account-linking comment in
 * `lib/auth.ts`.
 */
export function accountLinkingTrustedProviders(env: EnvSource): string[] {
  return ACCOUNT_LINKING_TRUSTED_PROVIDERS.filter(
    (provider) =>
      provider === 'credential' || isPairedProviderConfigured(provider, env),
  );
}

/**
 * The configured providers a browser starts an OAuth redirect with: the login
 * page and invite lander buttons, the Security panel's link actions, and the
 * mobile browser leg. Apple is native-only, so it is never listed.
 */
export function browserSocialProviders(
  env: EnvSource = process.env,
): BrowserSocialProviderId[] {
  return BROWSER_SOCIAL_PROVIDER_IDS.filter((provider) =>
    isPairedProviderConfigured(provider, env),
  );
}
