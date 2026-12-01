import type { JSX, ReactNode } from 'react';
import { Surface } from '@canopy/ui-shared/primitives/Surface';

export function RemoteControlMobileTopBar({
  inset = 'tight',
  children,
}: {
  readonly inset?: 'tight' | 'compact';
  readonly children: ReactNode;
}): JSX.Element {
  return (
    <Surface
      variant="pane"
      boundary="bottom"
      extent="mobile-toolbar"
      padding={inset === 'compact' ? 'toolbar-compact' : 'toolbar-tight'}
      direction="row"
      gap="inline"
      className="shrink-0 items-center"
      data-testid="remote-control-mobile-topbar"
    >
      {children}
    </Surface>
  );
}
