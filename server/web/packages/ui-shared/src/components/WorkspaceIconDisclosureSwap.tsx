import type { ComponentPropsWithoutRef, JSX, ReactNode } from 'react';
import { ChevronDownMediumIcon } from '../icons/AppIcons';

export interface WorkspaceIconDisclosureSwapProps {
  collapsed: boolean;
  children: ReactNode;
  testIdSuffix?: string;
}

export function WorkspaceIconDisclosureSwap({
  collapsed,
  children,
  testIdSuffix = '',
}: WorkspaceIconDisclosureSwapProps): JSX.Element {
  return (
    <span
      data-testid={`workspace-icon-disclosure-swap${testIdSuffix}`}
      className="relative inline-flex h-4 w-4 shrink-0 items-center justify-center"
    >
      <span
        aria-hidden="true"
        className="inline-flex items-center justify-center transition-opacity group-hover/sidebar-item:opacity-0 group-focus-within/sidebar-item:opacity-0"
      >
        {children}
      </span>
      <ChevronDownMediumIcon
        size="sm"
        data-testid={`workspace-section-collapse-chevron${testIdSuffix}`}
        data-workspace-disclosure-chevron="true"
        className={`pointer-events-none absolute fg-secondary opacity-0 transition-[opacity,rotate] group-hover/sidebar-item:opacity-100 group-focus-within/sidebar-item:opacity-100 ${
          collapsed ? '-rotate-90' : 'rotate-0'
        }`}
      />
    </span>
  );
}

export function WorkspaceIconSlot(
  props: Omit<ComponentPropsWithoutRef<'span'>, 'className'>,
): JSX.Element {
  return (
    <span
      {...props}
      className="relative inline-flex h-5 w-5 shrink-0 items-center justify-center rounded-full"
    />
  );
}
