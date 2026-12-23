'use client';

/**
 * Portal add-tab menu — the web catalog for the panel `+` button. Mirrors the
 * desktop `PanelAddTabMenu`'s zero-size anchor-marker pattern (the marker's
 * parent is the tab bar's `+` wrapper, giving the shared view its position
 * anchor and dismissal root) but offers only the web-addable catalog: the
 * `activity-section` and `file-explorer` singletons when they are not already
 * open in the layout family. Subagents is always offered and reveals the
 * worktree singleton wherever it lives. A capable paired desktop also offers
 * the all-provider Usage instance. Chat is bound to the portal's single
 * live chat selection, and file panes open from file/diff pickers, so file
 * panes are not addable here; the other desktop kinds are L3 exclusions (see
 * CAN-1703). Chat, the full activity rail, and the File Explorer remain
 * recovery entries, while each portal-backed activity section is independently
 * addable as an activity card.
 */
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
  /**
   * Classification of the workspace this grid belongs to. A repoless
   * (`'cowork'`) workspace must not offer the code-only activity cards the
   * rail already hides for it (CAN-2337).
   */
  readonly workspaceType?: ActivityWorkspaceType;
  /**
   * The activity sections the target's client implements
   * (`CanopyCapabilities.activitySectionIds`). A repository project is repo
   * backed, so its type keeps every card; this narrows the menu to the cards
   * its client has a reader for (REG-3022). Absent offers every card the
   * workspace type shows.
   */
  readonly activitySectionIds?: readonly string[];
  /** The target has a task summary; absent leaves the Summary card out. */
  readonly taskSummary?: boolean;
  /**
   * Creates a NEW worktree chat. Every bound chat pane hides the in-panel tab
   * bar, which carried the only `+` control, so without this the panel strip
   * offered no way to start a chat at all — and the generic "Chat" entry only
   * added an unbound `chatTabId: 'current'` pane that reconciliation discards
   * as a stray (CAN-2519).
   */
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

  // Open-time snapshot, matching the desktop catalog pattern: the menu is
  // ephemeral, so panel presence is read once when it opens.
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
    // "New chat" issues the real create-tab command. The old entry added an
    // unbound pane instead, which reconciliation immediately closed.
    ...(onCreateChat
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
      : chatOpen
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
    {
      testId: 'panel-add-menu-item-subagents',
      label: 'Subagents',
      icon: <AgentIcon />,
      onActivate: (): void => {
        openRemoteControlSubagentsPanel(worktreeKey, { groupId });
      },
    },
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
    ...(activityOpen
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
    // Worktree singleton, exactly like the activity rail: it carries no
    // `instance` binding, so a second entry would only re-open the same pane.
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
