// ---------------------------------------------------------------------------
// The sign-in methods the mobile app may offer (CAN-8123).
//
// `GET /api/mobile/email-auth` answers these so the app shows only providers
// this server can sign in with. Built from the same predicates the mobile
// OAuth start and native Apple endpoints refuse unconfigured providers with,
// so a provider is listed exactly when those endpoints would not refuse it as
// unconfigured. None of them depend on the request host.
// ---------------------------------------------------------------------------

import { UD_PROVIDER_ID } from '@/lib/account-api-contracts';
import {
  browserSocialProviders,
  isAppleSignInConfigured,
} from '@/lib/auth/social-providers';
import { isSignUpClosed } from '@/lib/auth/sign-up-policy';
import { isEmailPasswordAuthEnabledForAnonymous } from '@/lib/feature-flags/email-password-auth';
import { resolveWebSignInUiConfig } from '@/lib/web-signin/config';

/** The provider ids the app sends to the mobile OAuth start endpoint. */
export type MobileSignInProviderId =
  | typeof UD_PROVIDER_ID
  | 'google'
  | 'github'
  | 'apple';

/** Whether Unstoppable Domains sign-in is on for the mobile OAuth start. */
export function isUdMobileSignInOffered(): boolean {
  const config = resolveWebSignInUiConfig();
  return config.signInEnabled && config.providerId === UD_PROVIDER_ID;
}

/**
 * The providers this server offers the app, in the app's display order:
 * Unstoppable Domains, Google, GitHub, then Apple (native, iOS only).
 */
export function mobileSignInProviders(): MobileSignInProviderId[] {
  const browser: ReadonlySet<string> = new Set(browserSocialProviders());
  const providers: MobileSignInProviderId[] = [];
  if (isUdMobileSignInOffered()) providers.push(UD_PROVIDER_ID);
  if (browser.has('google')) providers.push('google');
  if (browser.has('github')) providers.push('github');
  if (isAppleSignInConfigured()) providers.push('apple');
  return providers;
}

/** The body of `GET /api/mobile/email-auth`. */
export interface MobileSignInOptions {
  /** Whether email and password sign-in is on. Older apps read only this. */
  enabled: boolean;
  /** Offered provider wire ids; `[]` means none. */
  providers: MobileSignInProviderId[];
  /** Whether new accounts need an invite (`CANOPY_SIGN_UP=closed`). */
  signUpClosed: boolean;
}

export async function mobileSignInOptions(): Promise<MobileSignInOptions> {
  return {
    enabled: await isEmailPasswordAuthEnabledForAnonymous(),
    providers: mobileSignInProviders(),
    signUpClosed: isSignUpClosed(),
  };
}
