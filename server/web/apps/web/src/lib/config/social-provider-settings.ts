import type { SettingName } from './env-schema';
import { readSetting, type EnvSource } from './read-setting';

export const SOCIAL_PROVIDER_IDS = ['google', 'github', 'apple'] as const;
export type SocialProviderId = (typeof SOCIAL_PROVIDER_IDS)[number];

export const PAIRED_PROVIDER_SETTINGS = {
  google: { id: 'GOOGLE_CLIENT_ID', secret: 'GOOGLE_CLIENT_SECRET' },
  github: { id: 'GITHUB_CLIENT_ID', secret: 'GITHUB_CLIENT_SECRET' },
} as const satisfies Record<
  string,
  { readonly id: SettingName; readonly secret: SettingName }
>;
export type PairedProviderId = keyof typeof PAIRED_PROVIDER_SETTINGS;

function readPair(
  provider: PairedProviderId,
  env: EnvSource,
): { readonly id: string | undefined; readonly secret: string | undefined } {
  switch (provider) {
    case 'google':
      return {
        id: readSetting('GOOGLE_CLIENT_ID', env),
        secret: readSetting('GOOGLE_CLIENT_SECRET', env),
      };
    case 'github':
      return {
        id: readSetting('GITHUB_CLIENT_ID', env),
        secret: readSetting('GITHUB_CLIENT_SECRET', env),
      };
  }
}

interface PairedProviderCredentials {
  readonly clientId: string;
  readonly clientSecret: string;
}

export function pairedProviderCredentials(
  provider: PairedProviderId,
  env: EnvSource = process.env,
): PairedProviderCredentials | undefined {
  const { id, secret } = readPair(provider, env);
  return id !== undefined && secret !== undefined
    ? { clientId: id, clientSecret: secret }
    : undefined;
}

export function isPairedProviderConfigured(
  provider: PairedProviderId,
  env: EnvSource = process.env,
): boolean {
  return pairedProviderCredentials(provider, env) !== undefined;
}

export function isPairedProviderPartial(
  provider: PairedProviderId,
  env: EnvSource = process.env,
): boolean {
  const { id, secret } = readPair(provider, env);
  return (id !== undefined) !== (secret !== undefined);
}

export function appleSignInClientId(
  env: EnvSource = process.env,
): string | undefined {
  return readSetting('APPLE_CLIENT_ID', env);
}

export function isAppleSignInConfigured(env: EnvSource = process.env): boolean {
  return appleSignInClientId(env) !== undefined;
}

export function configuredSocialProviders(
  env: EnvSource = process.env,
): SocialProviderId[] {
  const providers: SocialProviderId[] = [];
  if (isPairedProviderConfigured('google', env)) providers.push('google');
  if (isPairedProviderConfigured('github', env)) providers.push('github');
  if (isAppleSignInConfigured(env)) providers.push('apple');
  return providers;
}
