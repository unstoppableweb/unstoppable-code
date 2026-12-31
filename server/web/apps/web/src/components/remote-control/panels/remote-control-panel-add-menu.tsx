'use client';

import {
  AUTOMATIONS_PANEL_VARIANTS,
  AUTOMATIONS_PANEL_VARIANT_LABELS,
} from '@canopy/ui-app/workflows';
import { useLayoutEffect, useRef, useState, type JSX } from 'react';
import {
  isActivitySectionVisibleForTarget,
  type ActivityWorkspaceType,
} from '@canopy/app-state';
import { PanelAddTabMenuView } from '@canopy/ui-shared/components/panels';
import {
  AgentIcon,
  ChatIcon,
  FolderIcon,
  TerminalIcon,
} from '@canopy/ui-shared/icons';
import {
  DataUsageIcon,
  LineChart1Icon,
  WorkflowsIcon,
} from '@canopy/ui-shared/icons/AppIcons';
import type { PanelAddTabMenuRenderProps } from '@canopy/ui-app/panel-grid-surface';
import { getActivitySectionDescriptor } from '@canopy/ui-app/activity-section-body';
import {
  findPanelByInstanceKey,
  getPanelInstanceKey,
} from '@canopy/ui-app/panel-layout-store';
import {
  isRemoteControlActivityCardSectionId,
  REMOTE_CONTROL_ACTIVITY_CARD_SECTION_IDS,
} from './remote-control-activity-card-sections';
import { openRemoteControlSubagentsPanel } from './subagent-panel-open';

export interface RemoteControlPanelAddTabMenuProps extends PanelAddTabMenuRenderProps {
  readonly workspaceLocalId?: string;
  readonly workspaceType?: ActivityWorkspaceType;
  readonly activitySectionIds?: readonly string[];
  readonly taskSummary?: boolean;
  readonly onCreateChat?: () => void;
  readonly onCreateTerminal?: () => void;
  readonly providerQuotasEnabled?: boolean;
}

export function RemoteControlPanelAddTabMenu({
  groupId,
  worktreeKey,
  workspaceLocalId,
  workspaceType,
  activitySectionIds,
  taskSummary,
  onSelect,
  onClose,
  onCreateChat,
  opensChatPanel,
  onCreateTerminal,
  providerQuotasEnabled,
  excludeKinds,
}: RemoteControlPanelAddTabMenuProps): JSX.Element | null {
  const anchorRef = useRef<HTMLSpanElement | null>(null);
  const [anchor, setAnchor] = useState<HTMLElement | null>(null);

  useLayoutEffect(() => {
    setAnchor(anchorRef.current?.parentElement ?? null);
  }, []);

  const chatInstance = { chatTabId: 'current' } as const;
  const chatOpen =
    findPanelByInstanceKey(
      worktreeKey,
      getPanelInstanceKey({ kind: 'chat', instance: chatInstance }),
    ) !== null;
  const activityOpen =
    findPanelByInstanceKey(
      worktreeKey,
      getPanelInstanceKey({ kind: 'activity-section' }),
    ) !== null;
  const fileExplorerOpen =
    findPanelByInstanceKey(
      worktreeKey,
      getPanelInstanceKey({ kind: 'file-explorer' }),
    ) !== null;

  const usageOpen =
    findPanelByInstanceKey(
      worktreeKey,
      getPanelInstanceKey({ kind: 'usage', instance: { variant: 'all' } }),
    ) !== null;

  const recoveryEntries = [
    ...(onCreateChat && !excludeKinds?.includes('chat')
      ? [
          {
            testId: 'panel-add-menu-item-new-chat',
            label: opensChatPanel ? 'Open chat panel' : 'New chat',
            icon: <ChatIcon />,
            onActivate: (): void => {
              onCreateChat();
            },
          },
        ]
      : chatOpen || excludeKinds?.includes('chat')
        ? []
        : [
            {
              testId: 'panel-add-menu-item-chat',
              label: 'Chat',
              icon: <ChatIcon />,
              onActivate: (): void => {
                onSelect('chat', { instance: chatInstance });
              },
            },
          ]),
    ...(providerQuotasEnabled === true &&
    !usageOpen &&
    !excludeKinds?.includes('usage')
      ? [
          {
            testId: 'panel-add-menu-item-usage',
            label: 'Usage',
            icon: <DataUsageIcon />,
            onActivate: (): void => {
              onSelect('usage', { instance: { variant: 'all' } });
            },
          },
        ]
      : []),
    ...(excludeKinds?.includes('subagents')
      ? []
      : [
          {
            testId: 'panel-add-menu-item-subagents',
            label: 'Subagents',
            icon: <AgentIcon />,
            onActivate: (): void => {
              openRemoteControlSubagentsPanel(worktreeKey, { groupId });
            },
          },
        ]),
    ...(excludeKinds?.includes('terminal')
      ? []
      : [
          {
            testId: 'panel-add-menu-item-terminal',
            label: 'Terminal',
            icon: <TerminalIcon />,
            onActivate: (): void => {
              if (onCreateTerminal) onCreateTerminal();
              else onSelect('terminal');
            },
          },
        ]),
    ...(activityOpen || excludeKinds?.includes('activity-section')
      ? []
      : [
          {
            testId: 'panel-add-menu-item-activity-section',
            label: 'Activity',
            icon: <LineChart1Icon />,
            onActivate: (): void => {
              onSelect('activity-section');
            },
          },
        ]),
    ...(fileExplorerOpen
      ? []
      : [
          {
            testId: 'panel-add-menu-item-file-explorer',
            label: 'File explorer',
            icon: <FolderIcon />,
            onActivate: (): void => {
              onSelect('file-explorer');
            },
          },
        ]),
  ];

  const activityEntries = REMOTE_CONTROL_ACTIVITY_CARD_SECTION_IDS.filter(
    (sectionId) =>
      isRemoteControlActivityCardSectionId(sectionId, workspaceLocalId) &&
      isActivitySectionVisibleForTarget(sectionId, workspaceType, {
        activitySectionIds,
        taskSummary,
      }),
  ).flatMap((sectionId) => {
    const instance = { sectionId } as const;
    const open =
      findPanelByInstanceKey(
        worktreeKey,
        getPanelInstanceKey({ kind: 'activity-card', instance }),
      ) !== null;
    const descriptor = getActivitySectionDescriptor(sectionId);
    if (open || descriptor === undefined) return [];
    return [
      {
        testId: `panel-add-menu-item-activity-card-${sectionId}`,
        label: descriptor.title,
        icon: descriptor.icon,
        onActivate: (): void => {
          onSelect('activity-card', {
            instance,
            title: descriptor.title,
          });
        },
      },
    ];
  });

  const workflowEntries = excludeKinds?.includes('automations')
    ? []
    : AUTOMATIONS_PANEL_VARIANTS.filter(
        (variant) =>
          findPanelByInstanceKey(
            worktreeKey,
            getPanelInstanceKey({ kind: 'automations', instance: { variant } }),
          ) === null,
      ).map((variant) => ({
        testId: `panel-add-menu-item-automations-${variant}`,
        label: AUTOMATIONS_PANEL_VARIANT_LABELS[variant],
        icon: <WorkflowsIcon />,
        onActivate: (): void =>
          onSelect('automations', {
            instance: { variant },
            title: AUTOMATIONS_PANEL_VARIANT_LABELS[variant],
          }),
      }));

  const nothingAddable =
    recoveryEntries.length === 0 &&
    activityEntries.length === 0 &&
    workflowEntries.length === 0;
  const entries = nothingAddable
    ? [
        {
          testId: 'panel-add-menu-item-none',
          label: 'All panels are open',
          icon: null,
          onActivate: (): void => undefined,
          disabled: true,
        },
      ]
    : recoveryEntries;

  return (
    <span ref={anchorRef} className="hidden" aria-hidden="true">
      {anchor !== null && (
        <PanelAddTabMenuView
          anchor={anchor}
          groupId={groupId}
          entries={entries}
          sections={[
            {
              id: 'automations',
              label: 'Workflows',
              presentation: 'submenu',
              icon: <WorkflowsIcon />,
              entries: workflowEntries,
            },
            ...(activityEntries.length > 0
              ? [
                  {
                    id: 'activity',
                    label: 'Activity',
                    entries: activityEntries,
                  },
                ]
              : []),
          ]}
          onClose={onClose}
        />
      )}
    </span>
  );
}
