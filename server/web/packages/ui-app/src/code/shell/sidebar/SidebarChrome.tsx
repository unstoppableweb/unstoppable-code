import { SidebarChromeFrame } from '@canopy/ui-shared/components';
import type { HTMLAttributes, JSX, ReactNode } from 'react';

export type SidebarChromeVariant = 'rail' | 'drawer';
export type SidebarChromeWidth = 'compact' | 'default' | 'wide' | 'full';
export type SidebarDensity = 'compact' | 'default' | 'touch';
export type SidebarChromeScroll = 'frame' | 'host' | 'none';

export interface SidebarChromeProps extends Omit<
  HTMLAttributes<HTMLDivElement>,
  'children'
> {
  readonly children: ReactNode;
  readonly variant?: SidebarChromeVariant;
  readonly width?: SidebarChromeWidth;
  readonly density?: SidebarDensity;
  readonly scroll?: SidebarChromeScroll;
  readonly fullHeight?: boolean;
  readonly surface?: 'transparent' | 'sidebar';
  readonly split?: boolean;
}

export function SidebarChrome({
  children,
  variant = 'rail',
  width = variant === 'drawer' ? 'full' : 'default',
  density = 'default',
  scroll = 'frame',
  fullHeight = true,
  surface = 'transparent',
  split = false,
  ...attributes
}: SidebarChromeProps): JSX.Element {
  return (
    <SidebarChromeFrame
      {...attributes}
      split={split}
      painted={surface === 'sidebar'}
      compact={density === 'compact'}
      fullHeight={fullHeight}
      scroll={scroll}
      width={width}
      data-sidebar-density={density}
      data-sidebar-variant={variant}
    >
      {children}
    </SidebarChromeFrame>
  );
}
