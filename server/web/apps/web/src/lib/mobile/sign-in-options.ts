import { UD_PROVIDER_ID } from '@/lib/account-api-contracts';
import {
  browserSocialProviders,
  isAppleSignInConfigured,
} from '@/lib/auth/social-providers';
import { isSignUpClosed } from '@/lib/auth/sign-up-policy';
import { isEmailPasswordAuthEnabledForAnonymous } from '@/lib/feature-flags/email-password-auth';
import { resolveWebSignInUiConfig } from '@/lib/web-signin/config';

export type MobileSignInProviderId = 'google' | 'github' | 'apple';

export function isUdMobileSignInAccepted(): boolean {
  const config = resolveWebSignInUiConfig();
  return config.signInEnabled && config.providerId === UD_PROVIDER_ID;
}

export function mobileSignInProviders(): MobileSignInProviderId[] {
  const browser: ReadonlySet<string> = new Set(browserSocialProviders());
  const providers: MobileSignInProviderId[] = [];
  if (browser.has('google')) providers.push('google');
  if (browser.has('github')) providers.push('github');
  if (isAppleSignInConfigured()) providers.push('apple');
  return providers;
}

export interface MobileSignInOptions {
  enabled: boolean;
  providers: MobileSignInProviderId[];
  signUpClosed: boolean;
}

export async function mobileSignInOptions(): Promise<MobileSignInOptions> {
  return {
    enabled: await isEmailPasswordAuthEnabledForAnonymous(),
    providers: mobileSignInProviders(),
    signUpClosed: isSignUpClosed(),
  };
}
