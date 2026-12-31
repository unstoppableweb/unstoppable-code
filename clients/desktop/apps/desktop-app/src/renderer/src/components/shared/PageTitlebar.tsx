import { PageTitlebarSurface } from '@canopy/ui-shared/components';
import { type JSX, type ReactNode, useEffect } from 'react';
import { useSidebarStore } from '@/stores/sidebarStore';
import { CollapsedTitlebarToggle } from '../sidebar/CollapsedTitlebarToggle';

export type PageTitlebarHeight = 'bar' | 'breadcrumb' | 'content';

export interface PageTitlebarProps {
  children?: ReactNode;
  className?: string;
  testId?: string;
  height?: PageTitlebarHeight;
  dragRegion?: boolean;
  divider?: boolean;
  pinned?: boolean;
  scrolled?: boolean;
}

export function PageTitlebar({
  children,
  className,
  testId,
  height = 'bar',
  dragRegion = true,
  divider = false,
  pinned = false,
  scrolled = false,
}: PageTitlebarProps): JSX.Element | null {
  const sidebarHidden = useSidebarStore((s) => s.hidden);
  const registerTitlebarHost = useSidebarStore((s) => s.registerTitlebarHost);
  const unregisterTitlebarHost = useSidebarStore(
    (s) => s.unregisterTitlebarHost,
  );

  useEffect(() => {
    registerTitlebarHost();
    return unregisterTitlebarHost;
  }, [registerTitlebarHost, unregisterTitlebarHost]);

  if (!children && !sidebarHidden) return null;

  return (
    <PageTitlebarSurface
      pinned={pinned}
      scrolled={scrolled}
      divider={divider}
      height={height}
      dragRegion={dragRegion}
      className={className}
      testId={testId}
    >
      <CollapsedTitlebarToggle />
      <div className="flex min-w-0 flex-1 flex-col">{children}</div>
    </PageTitlebarSurface>
  );
}
