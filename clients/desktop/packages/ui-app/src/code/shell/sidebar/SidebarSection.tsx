'use client';

import { ControlButton } from '@canopy/ui-shared/components';
import { SidebarSectionHeaderFrame } from '@canopy/ui-shared/components';
import {
  type ButtonHTMLAttributes,
  type ComponentProps,
  useId,
  useState,
  type HTMLAttributes,
  type JSX,
  type ReactNode,
} from 'react';
import { SidebarFadePresence } from '@canopy/ui-shared/components';

export interface SidebarSectionProps extends Omit<
  HTMLAttributes<HTMLElement>,
  'children' | 'title'
> {
  readonly children: ReactNode;
  readonly title?: ReactNode;
  readonly icon?: ReactNode;
  readonly count?: ReactNode;
  readonly actions?: ReactNode;
  readonly header?: ReactNode;
  readonly collapsible?: boolean;
  readonly collapsed?: boolean;
  readonly defaultCollapsed?: boolean;
  readonly onCollapsedChange?: (collapsed: boolean) => void;
  readonly headerVariant?: ComponentProps<
    typeof SidebarSectionHeaderFrame
  >['variant'];
  readonly hideHeader?: boolean;
  readonly frame?: 'plain' | 'group';
  readonly selected?: boolean;
  readonly spacing?: 'none' | 'inset';
  readonly headerSurface?: 'transparent' | 'sidebar';
  readonly renderHeader?: (header: ReactNode) => ReactNode;
  readonly headerButtonProps?: ButtonHTMLAttributes<HTMLButtonElement> &
    Record<`data-${string}`, string | undefined>;
  readonly as?: 'section' | 'div';
}

export function SidebarSection({
  children,
  title,
  icon,
  count,
  actions,
  header,
  headerButtonProps,
  as: Container = 'section',
  collapsible = true,
  collapsed,
  defaultCollapsed = false,
  onCollapsedChange,
  className,
  headerVariant,
  hideHeader = false,
  frame = 'plain',
  selected = false,
  spacing = 'none',
  headerSurface = 'transparent',
  renderHeader,
  ...attributes
}: SidebarSectionProps): JSX.Element {
  const [internalCollapsed, setInternalCollapsed] = useState(defaultCollapsed);
  const isControlled = collapsed !== undefined;
  const isCollapsed = isControlled ? collapsed : internalCollapsed;
  const contentId = useId();
  const containerClassName =
    [
      className,
      frame === 'group' ? (isCollapsed ? 'rounded-lg' : 'rounded-lg pb-1') : '',
      selected ? 'bg-fg-primary/[0.03]' : '',
    ]
      .filter(Boolean)
      .join(' ') || undefined;
  const resolvedContentClassName = spacing === 'inset' ? 'pb-1' : undefined;

  const toggle = (): void => {
    if (!collapsible) return;
    const next = !isCollapsed;
    if (!isControlled) setInternalCollapsed(next);
    onCollapsedChange?.(next);
  };

  const headerContent = header ?? (
    <>
      {icon && <span className="shrink-0">{icon}</span>}
      {title && <span className="min-w-0 truncate-fade">{title}</span>}
      {count !== undefined && (
        <span className="shrink-0 fg-secondary">{count}</span>
      )}
    </>
  );

  const headerNode = (
    <SidebarSectionHeaderFrame
      painted={headerSurface === 'sidebar'}
      inset={spacing === 'inset'}
      variant={headerVariant}
    >
      {collapsible ? (
        <ControlButton
          {...headerButtonProps}
          presentation="workspace-header-primary"
          appearance={{}}
          aria-expanded={!isCollapsed}
          aria-controls={contentId}
          onClick={toggle}
        >
          {headerContent}
        </ControlButton>
      ) : (
        <div className="flex min-w-0 flex-1 items-center gap-2">
          {headerContent}
        </div>
      )}
      {actions && <div className="ml-auto shrink-0">{actions}</div>}
    </SidebarSectionHeaderFrame>
  );

  return (
    <Container
      {...attributes}
      className={containerClassName}
      data-collapsed={isCollapsed || undefined}
    >
      {!hideHeader && (renderHeader ? renderHeader(headerNode) : headerNode)}
      {collapsible ? (
        <SidebarFadePresence
          open={!isCollapsed}
          id={contentId}
          className={resolvedContentClassName}
          data-sidebar-section-content=""
        >
          {children}
        </SidebarFadePresence>
      ) : (
        <div
          id={contentId}
          className={resolvedContentClassName}
          data-sidebar-section-content=""
        >
          {children}
        </div>
      )}
    </Container>
  );
}
