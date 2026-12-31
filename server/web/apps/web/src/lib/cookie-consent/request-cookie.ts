import {
  cookiePreferencesName,
  parseCookiePreferences,
  type CookiePreferences,
} from '@/lib/cookie-consent/preferences';

export interface RequestCookieReader {
  get(name: string): { value: string } | undefined;
}

export function readRequestCookiePreferences(
  brandId: string,
  cookies: RequestCookieReader,
): CookiePreferences | null {
  try {
    const decoded = cookies.get(cookiePreferencesName(brandId))?.value;
    return parseCookiePreferences(
      decoded === undefined ? undefined : encodeURIComponent(decoded),
    );
  } catch {
    return null;
  }
}
