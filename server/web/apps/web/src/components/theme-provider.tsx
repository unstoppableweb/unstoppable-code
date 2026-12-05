'use client';

import { usePathname } from 'next/navigation';
import { ThemeProvider as NextThemesProvider } from 'next-themes';
import { isDarkOnlyMarketingPath } from '@/lib/dark-only-marketing-paths';

export function ThemeProvider({
  children,
  darkOnlyMarketingPages = false,
  ...props
}: React.ComponentProps<typeof NextThemesProvider> & {
  /**
   * The brand has a marketing surface, so its redesigned landing pages render
   * dark only (see `isDarkOnlyMarketingPath`). The visitor's stored choice is
   * kept and applies again on every other route.
   */
  readonly darkOnlyMarketingPages?: boolean;
}) {
  const pathname = usePathname();
  const forcedTheme =
    darkOnlyMarketingPages && isDarkOnlyMarketingPath(pathname)
      ? 'dark'
      : props.forcedTheme;
  return (
    <NextThemesProvider {...props} forcedTheme={forcedTheme}>
      {children}
    </NextThemesProvider>
  );
}
