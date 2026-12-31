import { useState, type JSX } from 'react';
import {
  ChatEmptyState,
  SettingsButtonRow,
  SettingsLoadMoreRow,
  SettingsRowsGroup,
} from '@canopy/ui-shared/components';
import { ChatTranscriptSkeleton } from '@canopy/ui-app/chat-panel';
import {
  PanelTabBar,
  PanelTabLabelSkeleton,
  type PanelTabBarProps,
} from '@canopy/ui-shared/components/panels';
import { ChatIcon } from '@canopy/ui-shared/icons';
import { TaskIcon } from '@canopy/ui-shared/icons/AppIcons';
import {
  SpecimenCell,
  SpecimenGrid,
  SpecimenPanel,
} from './componentsLabParts';

export function ChatEmptyStateSpecimen(): JSX.Element {
  return (
    <SpecimenPanel
      title="Every state"
      hint="One state: a chat with no messages yet. The composer below it is the way on."
    >
      <SpecimenGrid min={360}>
        <SpecimenCell label="Empty chat">
          <div className="flex h-48 items-center justify-center">
            <ChatEmptyState />
          </div>
        </SpecimenCell>
      </SpecimenGrid>
    </SpecimenPanel>
  );
}

export function ChatTranscriptSkeletonSpecimen(): JSX.Element {
  return (
    <SpecimenPanel
      title="Every state"
      hint="One state: loading. It appears after the shared delay, and the slow note joins it once the load runs long."
    >
      <SpecimenGrid min={360}>
        <SpecimenCell label="Loading conversation">
          <div className="flex h-64 p-6">
            <ChatTranscriptSkeleton slowNote="Loading conversation…" />
          </div>
        </SpecimenCell>
      </SpecimenGrid>
    </SpecimenPanel>
  );
}

export function PanelTabLabelSkeletonSpecimen(): JSX.Element {
  return (
    <SpecimenPanel
      title="Every state"
      hint="One state: the tab's chat list is still loading. The chat's title replaces the bar."
    >
      <SpecimenGrid min={240}>
        <SpecimenCell label="Loading chats">
          <div className="flex items-center gap-2 text-s">
            <ChatIcon size="sm" aria-hidden="true" className="fg-secondary" />
            <PanelTabLabelSkeleton label="Loading chats" />
          </div>
        </SpecimenCell>
      </SpecimenGrid>
    </SpecimenPanel>
  );
}

const ACTION_TABS: PanelTabBarProps['tabs'] = [
  { panelId: 'lab-primary', kind: 'chat', title: 'Primary chat' },
  { panelId: 'lab-second', kind: 'chat', title: 'Release notes' },
];

const PINNED_ACTION_TABS: PanelTabBarProps['tabs'] = ACTION_TABS.map((tab) =>
  tab.panelId === 'lab-primary' ? { ...tab, pinned: true } : tab,
);

function TabsWithAction({
  active,
  attention,
  pinned = false,
}: {
  readonly active: string;
  readonly attention?: string;
  readonly pinned?: boolean;
}): JSX.Element {
  const [activePanelId, setActivePanelId] = useState(active);
  const [opened, setOpened] = useState(0);
  return (
    <div className="flex flex-col gap-2">
      <PanelTabBar
        groupId={`lab-tab-action-${active}-${attention ?? 'quiet'}-${pinned ? 'pinned' : 'open'}`}
        tabs={pinned ? PINNED_ACTION_TABS : ACTION_TABS}
        activePanelId={activePanelId}
        draggable={false}
        tabStyle="fill"
        onSelectTab={(_groupId, panelId): void => setActivePanelId(panelId)}
        onCloseTab={(): void => undefined}
        canCloseTab={(tab): boolean => tab.panelId !== 'lab-primary'}
        renderTabIcon={(): JSX.Element => (
          <ChatIcon size="sm" aria-hidden="true" />
        )}
        getTabAction={(tab) =>
          tab.panelId === 'lab-primary'
            ? {
                label: 'View Bot work',
                icon: <TaskIcon size={14} aria-hidden="true" />,
                ...(attention === undefined ? {} : { attention }),
                onSelect: (): void => setOpened((count) => count + 1),
                testId: 'lab-tab-action',
              }
            : null
        }
      />
      <span className="text-xs fg-tertiary">Opened {opened}</span>
    </div>
  );
}

export function PanelTabActionSpecimen(): JSX.Element {
  return (
    <SpecimenPanel
      title="Every state"
      hint="Hover for the tooltip. Pressing the icon never selects, drags or closes its tab."
    >
      <SpecimenGrid min={420}>
        <SpecimenCell label="Active tab">
          <TabsWithAction active="lab-primary" />
        </SpecimenCell>
        <SpecimenCell label="Needs attention">
          <TabsWithAction
            active="lab-primary"
            attention="Something needs you"
          />
        </SpecimenCell>
        <SpecimenCell label="Inactive tab">
          <TabsWithAction active="lab-second" attention="Something needs you" />
        </SpecimenCell>
        <SpecimenCell label="Pinned tab">
          <TabsWithAction
            active="lab-primary"
            attention="Something needs you"
            pinned
          />
        </SpecimenCell>
      </SpecimenGrid>
    </SpecimenPanel>
  );
}

const SAMPLE_ROWS = ['INV-20261101', 'INV-20261001', 'INV-20260901'];

function ListWithLoadMore({
  loading = false,
  disabled = false,
}: {
  readonly loading?: boolean;
  readonly disabled?: boolean;
}): JSX.Element {
  return (
    <SettingsRowsGroup>
      {SAMPLE_ROWS.map((label) => (
        <SettingsButtonRow
          key={label}
          trailing="open"
          label={label}
          onClick={() => undefined}
        />
      ))}
      <SettingsLoadMoreRow
        loading={loading}
        disabled={disabled}
        onClick={() => undefined}
      />
    </SettingsRowsGroup>
  );
}

export function SettingsLoadMoreRowSpecimen(): JSX.Element {
  return (
    <SpecimenPanel
      title="Every state"
      hint="The last row of a paged list. Hover and focus are the settings row's; while the next page loads a spinner takes the chevron's place and the row keeps its size."
    >
      <SpecimenGrid min={420}>
        <SpecimenCell label="Default">
          <ListWithLoadMore />
        </SpecimenCell>
        <SpecimenCell label="Loading the next page">
          <ListWithLoadMore loading />
        </SpecimenCell>
        <SpecimenCell label="Disabled (first page still loading)">
          <ListWithLoadMore disabled />
        </SpecimenCell>
      </SpecimenGrid>
    </SpecimenPanel>
  );
}
