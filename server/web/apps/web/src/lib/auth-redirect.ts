import { sanitizeCallbackURL } from '@/lib/callback-url';

export const TWO_FACTOR_CALLBACK_STORAGE_KEY = 'canopy.two_factor_callback_url';

export function stashTwoFactorCallback(callbackURL: string): void {
  if (typeof window === 'undefined') return;
  try {
    window.sessionStorage.setItem(TWO_FACTOR_CALLBACK_STORAGE_KEY, callbackURL);
  } catch {}
}

export function readTwoFactorCallback(): string | null {
  if (typeof window === 'undefined') return null;
  try {
    return window.sessionStorage.getItem(TWO_FACTOR_CALLBACK_STORAGE_KEY);
  } catch {
    return null;
  }
}

export function clearTwoFactorCallback(): void {
  if (typeof window === 'undefined') return;
  try {
    window.sessionStorage.removeItem(TWO_FACTOR_CALLBACK_STORAGE_KEY);
  } catch {}
}

export function resolveTwoFactorCallback(
  rawQueryCallback: string | null,
): string {
  if (rawQueryCallback) return sanitizeCallbackURL(rawQueryCallback);
  return sanitizeCallbackURL(readTwoFactorCallback());
}
