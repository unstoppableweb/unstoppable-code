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
  readonly resolveOAuthLinkEmail: (email: string) => Promise<string>;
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
      ...(deps.oauthTokenStorageMode === 'legacy'
        ? {}
        : {
            refreshAccessToken: createGitHubRefreshAccessToken({
              clientId: github.clientId,
              clientSecret: github.clientSecret,
            }),
          }),
      mapProfileToUser: (profile) => ({
        email: profile.email ?? githubNoreplyEmail(profile),
      }),
    };
  }

  const appleClientId = appleSignInClientId(env);
  if (appleClientId !== undefined) {
    providers.apple = {
      clientId: appleClientId,
      appBundleIdentifier: appleClientId,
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

export function accountLinkingTrustedProviders(env: EnvSource): string[] {
  return ACCOUNT_LINKING_TRUSTED_PROVIDERS.filter(
    (provider) =>
      provider === 'credential' || isPairedProviderConfigured(provider, env),
  );
}

export function browserSocialProviders(
  env: EnvSource = process.env,
): BrowserSocialProviderId[] {
  return BROWSER_SOCIAL_PROVIDER_IDS.filter((provider) =>
    isPairedProviderConfigured(provider, env),
  );
}
