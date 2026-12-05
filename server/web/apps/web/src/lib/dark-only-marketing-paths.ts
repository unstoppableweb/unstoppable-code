/**
 * The redesigned landing pages are designed in dark only (Daniil, 2026-12-02):
 * the home page, download, changelog, the log in and two-factor screens, and
 * the Terms and Privacy pages.
 * On a brand with a marketing surface they render dark whatever the visitor's
 * color mode; every other route keeps following it.
 *
 * Matched on the pathname so the root ThemeProvider can force the mode before
 * first paint and release it on a client-side navigation away.
 */
const DARK_ONLY_MARKETING_PATHS: readonly string[] = [
  '/download',
  '/changelog',
  '/login',
  '/two-factor',
  '/terms',
  '/privacy',
];

export function isDarkOnlyMarketingPath(pathname: string | null): boolean {
  if (pathname === null) return false;
  if (pathname === '/') return true;
  const path = pathname.endsWith('/') ? pathname.slice(0, -1) : pathname;
  return DARK_ONLY_MARKETING_PATHS.includes(path);
}
