import type { JSX } from 'react';
import { TitlebarIconButton } from '@canopy/ui-shared';
import { SidebarHiddenLeftWideIcon } from '@canopy/ui-shared/icons/AppIcons';

export interface SidebarToggleButtonProps {
  hidden: boolean;
  onToggle: () => void;
}

export function SidebarToggleButton({
  hidden,
  onToggle,
}: SidebarToggleButtonProps): JSX.Element {
  const label = hidden ? 'Show sidebar' : 'Hide sidebar';

  return (
    <TitlebarIconButton
      onClick={onToggle}
      icon={SidebarHiddenLeftWideIcon}
      foreground="titlebar"
      aria-label={label}
      tooltipLabel=""
      data-testid="sidebar-toggle"
    />
  );
}
