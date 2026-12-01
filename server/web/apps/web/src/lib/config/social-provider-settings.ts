// ---------------------------------------------------------------------------
// Which OAuth sign-in providers are configured (CAN-7959).
//
// One pairing rule, shared by the boot check (`validateEnv`, which cannot
// import `lib/auth`) and `lib/auth/social-providers.ts`: Google and GitHub
// each need both their client ID and secret; an empty string is unset. Apple
// needs only `APPLE_CLIENT_ID`. Imports nothing outside `lib/config`.
// ---------------------------------------------------------------------------

import type { SettingName } from './env-schema';
import { readSetting, type EnvSource } from './read-setting';

export const SOCIAL_PROVIDER_IDS = ['google', 'github', 'apple'] as const;
export type SocialProviderId = (typeof SOCIAL_PROVIDER_IDS)[number];

/** The client ID and secret each paired provider needs. */
export const PAIRED_PROVIDER_SETTINGS = {
  google: { id: 'GOOGLE_CLIENT_ID', secret: 'GOOGLE_CLIENT_SECRET' },
  github: { id: 'GITHUB_CLIENT_ID', secret: 'GITHUB_CLIENT_SECRET' },
} as const satisfies Record<
  string,
  { readonly id: SettingName; readonly secret: SettingName }
>;
export type PairedProviderId = keyof typeof PAIRED_PROVIDER_SETTINGS;

/**
 * `provider`'s two settings, trimmed. The names are written out (they match
 * `PAIRED_PROVIDER_SETTINGS`) so `web:env:check` sees each read.
 */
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

/** `provider`'s trimmed client ID and secret, or undefined unless both are set. */
export function pairedProviderCredentials(
  provider: PairedProviderId,
  env: EnvSource = process.env,
): PairedProviderCredentials | undefined {
  const { id, secret } = readPair(provider, env);
  return id !== undefined && secret !== undefined
    ? { clientId: id, clientSecret: secret }
    : undefined;
}

/** Both halves of `provider`'s pair are set and non-empty. */
export function isPairedProviderConfigured(
  provider: PairedProviderId,
  env: EnvSource = process.env,
): boolean {
  return pairedProviderCredentials(provider, env) !== undefined;
}

/** Exactly one half of `provider`'s pair is set: misconfigured, so off. */
export function isPairedProviderPartial(
  provider: PairedProviderId,
  env: EnvSource = process.env,
): boolean {
  const { id, secret } = readPair(provider, env);
  return (id !== undefined) !== (secret !== undefined);
}

/** Apple's client ID (also the iOS bundle identifier), or undefined when unset. */
export function appleSignInClientId(
  env: EnvSource = process.env,
): string | undefined {
  return readSetting('APPLE_CLIENT_ID', env);
}

export function isAppleSignInConfigured(env: EnvSource = process.env): boolean {
  return appleSignInClientId(env) !== undefined;
}

/** The providers that register, in display order. */
export function configuredSocialProviders(
  env: EnvSource = process.env,
): SocialProviderId[] {
  const providers: SocialProviderId[] = [];
  if (isPairedProviderConfigured('google', env)) providers.push('google');
  if (isPairedProviderConfigured('github', env)) providers.push('github');
  if (isAppleSignInConfigured(env)) providers.push('apple');
  return providers;
}
