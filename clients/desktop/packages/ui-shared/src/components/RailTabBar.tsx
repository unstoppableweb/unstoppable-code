import type { JSX, ReactNode } from 'react';
import { SegmentedControl } from '../primitives/SegmentedControl';

export interface RailTabBarTab<TId extends string> {
  id: TId;
  label: string;
  dataTestId?: string;
}

export interface RailTabBarProps<TId extends string> {
  tabs: readonly RailTabBarTab<TId>[];
  activeTab: TId;
  onTabChange: (tab: TId) => void;
  actions?: ReactNode;
  electronDrag?: boolean;
  touchTarget?: boolean;
}

export function RailTabBar<TId extends string>({
  tabs,
  activeTab,
  onTabChange,
  actions,
  electronDrag = false,
  touchTarget = false,
}: RailTabBarProps<TId>): JSX.Element {
  const rowClass = `${electronDrag ? 'electron-drag ' : ''}flex items-center justify-between border-b px-3 py-1.5`;
  return (
    <div className={rowClass}>
      {tabs.length < 2 ? (
        <span
          aria-hidden="true"
          data-testid="rail-tab-bar-spacer"
          className={`h-7${touchTarget ? ' pointer-coarse:h-11' : ''}`}
        />
      ) : (
        <div className={electronDrag ? 'electron-no-drag' : undefined}>
          <SegmentedControl
            value={activeTab}
            options={tabs.map((tab) => ({
              value: tab.id,
              label: tab.label,
              dataTestId: tab.dataTestId,
            }))}
            onChange={onTabChange}
            label="Panel views"
            semantics="tabs"
            width="content"
            touchTarget={touchTarget}
          />
        </div>
      )}
      {actions != null && (
        <div className="flex items-center gap-1.5">{actions}</div>
      )}
    </div>
  );
}
