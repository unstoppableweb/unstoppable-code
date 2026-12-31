import { SidebarRowBox } from '@canopy/ui-shared/components';
import type {
  HTMLAttributes,
  JSX,
  KeyboardEvent,
  MouseEvent,
  ReactNode,
  Ref,
} from 'react';
import type { SidebarDensity } from './SidebarChrome';

export type SidebarRowFrameVariant = 'chrome' | 'bare';

export interface SidebarRowFrameProps extends Omit<
  HTMLAttributes<HTMLDivElement>,
  'children'
> {
  readonly children: ReactNode;
  readonly selected?: boolean;
  readonly density?: SidebarDensity;
  readonly variant?: SidebarRowFrameVariant;
  readonly leading?: ReactNode;
  readonly trailing?: ReactNode;
  readonly dragHandle?: ReactNode;
  readonly elementRef?: Ref<HTMLDivElement>;
}

export function SidebarRowFrame({
  children,
  selected = false,
  density = 'default',
  variant = 'chrome',
  leading,
  trailing,
  dragHandle,
  elementRef,
  className,
  onClick,
  onKeyDown,
  role = 'listitem',
  tabIndex,
  ...attributes
}: SidebarRowFrameProps): JSX.Element {
  const interactive = onClick !== undefined;
  const handleKeyDown = (event: KeyboardEvent<HTMLDivElement>): void => {
    onKeyDown?.(event);
    if (
      !event.defaultPrevented &&
      interactive &&
      event.target === event.currentTarget &&
      (event.key === 'Enter' || event.key === ' ')
    ) {
      event.preventDefault();
      event.currentTarget.click();
    }
  };

  const containSlotClick = (event: MouseEvent<HTMLElement>): void => {
    event.stopPropagation();
  };
  const containSlotKeyDown = (event: KeyboardEvent<HTMLElement>): void => {
    if (event.key === 'Enter' || event.key === ' ') event.stopPropagation();
  };

  return (
    <SidebarRowBox
      ref={elementRef}
      chrome={variant === 'chrome'}
      selected={selected}
      interactive={interactive}
      density={density}
      {...attributes}
      role={role}
      tabIndex={tabIndex ?? (interactive ? 0 : undefined)}
      aria-current={selected ? 'true' : undefined}
      data-selected={selected || undefined}
      data-sidebar-density={density}
      onClick={onClick}
      onKeyDown={handleKeyDown}
      data-sidebar-row-frame=""
      data-sidebar-variant={variant}
      className={className}
    >
      {dragHandle && (
        <span
          className="shrink-0"
          onClick={containSlotClick}
          onKeyDown={containSlotKeyDown}
        >
          {dragHandle}
        </span>
      )}
      {leading && (
        <span
          className="shrink-0"
          onClick={containSlotClick}
          onKeyDown={containSlotKeyDown}
        >
          {leading}
        </span>
      )}
      <div className="min-w-0 flex-1">{children}</div>
      {trailing && (
        <div
          className="ml-auto shrink-0"
          onClick={containSlotClick}
          onKeyDown={containSlotKeyDown}
        >
          {trailing}
        </div>
      )}
    </SidebarRowBox>
  );
}
