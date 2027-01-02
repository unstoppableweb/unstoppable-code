import { ControlButton } from '../primitives/Button';
import type { JSX } from 'react';
import { ArrowUpRight } from '../icons/AppIcons';
import {
  SIDEBAR_ROW_LEADING_SLOT_CLASSNAME,
  SIDEBAR_ROW_TRAILING_CELL_CLASSNAME,
} from '../primitives/sidebar-item-classes';

export interface SidebarOverviewNavLinkProps {
  label: string;
  count?: number;
  selected: boolean;
  onOpen: () => void;
  testId: string;
  size?: 'compact' | 'row' | 'item';
}

const LABEL_COUNT_SEPARATOR = ' ';

export function SidebarOverviewNavLink({
  label,
  count,
  selected,
  onOpen,
  testId,
  size = 'compact',
}: SidebarOverviewNavLinkProps): JSX.Element | null {
  if (count !== undefined && count <= 0 && !selected) {
    return null;
  }
  const rowSized = size !== 'compact';
  return (
    <div
      className={rowSized ? 'pt-px' : 'pt-1'}
      data-testid={`${testId}-section`}
    >
      <ControlButton
        type="button"
        data-testid={testId}
        data-selected={selected ? 'true' : 'false'}
        aria-current={selected ? 'page' : undefined}
        onClick={onOpen}
        presentation="sidebar-nav"
        appearance={{ grid: 'list', selected: !!selected }}
      >
        <span className={SIDEBAR_ROW_LEADING_SLOT_CLASSNAME} aria-hidden="true">
          {size === 'item' ? null : <ArrowUpRight size={12} />}
        </span>
        <span className="min-w-0 truncate" data-testid={`${testId}-label`}>
          {label}
        </span>
        {LABEL_COUNT_SEPARATOR}
        {count !== undefined && (
          <span
            className={SIDEBAR_ROW_TRAILING_CELL_CLASSNAME}
            data-testid={`${testId}-count`}
          >
            {count}
          </span>
        )}
      </ControlButton>
    </div>
  );
}

export interface MoreRowProps extends Omit<
  SidebarOverviewNavLinkProps,
  'label' | 'size'
> {
  count?: number;
}

export function MoreRow(props: MoreRowProps): JSX.Element | null {
  return <SidebarOverviewNavLink label="More" size="item" {...props} />;
}
