import type { JSX } from 'react';
import {
  BulletListIcon,
  PlayCircleIcon,
  ScheduleIcon,
} from '../icons/AppIcons';
import {
  WORKFLOWS_TAB_LABELS,
  WORKFLOWS_TABS,
  type WorkflowsTabId,
} from '../lib/workflows-tabs';
import {
  TabBar,
  type TabBarChangeSource,
  type TabBarItem,
} from '../primitives/TabBar';

const TAB_ICONS: Readonly<Record<WorkflowsTabId, JSX.Element>> = {
  workflows: <PlayCircleIcon size="sm" />,
  'workflows-schedule': <ScheduleIcon size="sm" />,
  'workflows-library': <BulletListIcon size="sm" />,
};

export type WorkflowsTabChangeSource = TabBarChangeSource;

export interface WorkflowsTabBarProps {
  readonly value: WorkflowsTabId;
  readonly onChange: (
    tab: WorkflowsTabId,
    source: WorkflowsTabChangeSource,
  ) => void;
  readonly focusSelectedOnMount?: boolean;
  readonly counts?: Readonly<Partial<Record<WorkflowsTabId, number>>>;
  readonly countsLoading?: Readonly<Partial<Record<WorkflowsTabId, boolean>>>;
  readonly tabs?: readonly WorkflowsTabId[];
  readonly className?: string;
}

export function workflowsTabElementId(tab: WorkflowsTabId): string {
  return `workflows-tab-${tab}`;
}

export const WORKFLOWS_TAB_PANEL_ID = 'workflows-tab-panel';

export function WorkflowsTabBar({
  value,
  onChange,
  focusSelectedOnMount = false,
  counts,
  countsLoading,
  tabs = WORKFLOWS_TABS,
  className,
}: WorkflowsTabBarProps): JSX.Element {
  const items: readonly TabBarItem<WorkflowsTabId>[] = WORKFLOWS_TABS.filter(
    (tab) => tabs.includes(tab),
  ).map((tab) => ({
    id: tab,
    label: WORKFLOWS_TAB_LABELS[tab],
    icon: TAB_ICONS[tab],
    count: counts?.[tab],
    countLoading: countsLoading?.[tab] === true,
    dataTestId: `workflows-tab-${tab}`,
    countTestId: `workflows-tab-count-${tab}`,
    tabId: workflowsTabElementId(tab),
  }));
  return (
    <TabBar
      items={items}
      value={value}
      onChange={onChange}
      label="Workflows"
      panelId={WORKFLOWS_TAB_PANEL_ID}
      focusSelectedOnMount={focusSelectedOnMount}
      dataTestId="workflows-tabs"
      className={className}
    />
  );
}
