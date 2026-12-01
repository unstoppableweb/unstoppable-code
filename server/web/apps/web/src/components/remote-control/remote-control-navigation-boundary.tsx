'use client';

import { useMemo, type JSX, type ReactNode } from 'react';
import { usePathname, useRouter } from 'next/navigation';
import { NavigationProvider } from '@canopy/app-state';
import { createWebNavigationController } from '@/lib/canopy-client/web-navigation-controller';

export function RemoteControlNavigationBoundary({
  children,
}: {
  readonly children: ReactNode;
}): JSX.Element {
  const pathname = usePathname();
  const router = useRouter();
  const controller = useMemo(
    () =>
      createWebNavigationController({
        pathname,
        push: (href): void => router.push(href),
      }),
    [pathname, router],
  );

  return (
    <NavigationProvider controller={controller}>{children}</NavigationProvider>
  );
}
