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
