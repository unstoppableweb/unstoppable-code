'use client';

import { useRef, useState, type JSX } from 'react';
import type { BotsSnapshot, BotsWriteFailureReason } from '@canopy/app-core';
import {
  botsPinnedToProject,
  canArchiveBot,
  type BotsSidebarActions,
} from '@canopy/app-state/bots';
import type { BotRecord } from '@canopy/protocol/canopy-core/core';
import {
  ActionMenuItems,
  ActionMenuRowStyle,
  Menu,
  RailIconButton,
  type ActionMenuItem,
} from '@canopy/ui-shared/components';
import {
  ArchiveIcon,
  BulletListIcon,
  CheckIcon,
  EyeIcon,
  EyeOffIcon,
  FolderIcon,
  MoreHorizontalIcon,
  PinIcon,
  SearchIcon,
  SettingsIcon,
  ShareIcon,
  TaskIcon,
} from '@canopy/ui-shared/icons/AppIcons';
import { BOT_WORK_COPY } from './work/bot-work-copy';
import {
  BOT_SHARE_COPY,
  BOTS_COPY,
  BOTS_WRITE_FAILURE_COPY,
} from './bots-copy';

export interface BotsMenuProject {
  readonly id: string;
  readonly name: string;
}

type BotRowMenuKey =
  | 'settings'
  | 'open-work'
  | 'search-history'
  | 'share'
  | 'pin-to-top'
  | 'pin-to-project'
  | 'hide-from-sidebar'
  | 'archive'
  | 'unpin-from-project'
  | `project-${string}`
  | 'no-projects';

export interface BotRowMenuInput {
  readonly bot: BotRecord;
  readonly actions: BotsSidebarActions;
  readonly projects: readonly BotsMenuProject[];
  readonly pinnedProjectId?: string;
  readonly testIdFor: (suffix: string) => string;
  readonly onOpenSettings?: () => void;
  readonly onOpenWork?: () => void;
  readonly onSearchHistory?: () => void;
  readonly onShare?: () => void;
}

export function botRowMenuItems({
  bot,
  actions,
  projects,
  pinnedProjectId,
  testIdFor,
  onOpenSettings,
  onOpenWork,
  onSearchHistory,
  onShare,
}: BotRowMenuInput): ActionMenuItem<BotRowMenuKey>[] {
  const pending = actions.pendingBotIds.has(bot.botId);
  const disabled = pending || !actions.writable;
  const tooltip = pending ? BOTS_COPY.writePending : undefined;
  const pinned = new Set(bot.pins.map((pin) => pin.projectId));
  const { archive } = actions;
  const settingsItems: ActionMenuItem<BotRowMenuKey>[] =
    onOpenSettings === undefined
      ? []
      : [
          {
            key: 'settings',
            label: BOTS_COPY.openSettings,
            icon: <SettingsIcon />,
            testId: testIdFor('-settings'),
            onSelect: onOpenSettings,
          },
        ];
  if (onOpenWork !== undefined)
    settingsItems.unshift({
      key: 'open-work',
      label: BOT_WORK_COPY.openWork,
      icon: <TaskIcon />,
      testId: testIdFor('-open-work'),
      onSelect: onOpenWork,
    });
  if (onSearchHistory !== undefined)
    settingsItems.push({
      key: 'search-history',
      label: BOTS_COPY.searchHistory,
      icon: <SearchIcon />,
      testId: testIdFor('-search-history'),
      onSelect: onSearchHistory,
    });
  if (onShare !== undefined && bot.kind === 'custom')
    settingsItems.push({
      key: 'share',
      label: BOT_SHARE_COPY.share,
      icon: <ShareIcon />,
      testId: testIdFor('-share'),
      onSelect: onShare,
    });
  const archiveItems: ActionMenuItem<BotRowMenuKey>[] =
    archive !== null && actions.writable && canArchiveBot(bot)
      ? [
          {
            key: 'archive',
            label: BOTS_COPY.archive,
            icon: <ArchiveIcon />,
            disabled,
            tooltip,
            testId: testIdFor('-archive'),
            onSelect: (): void => archive(bot),
          },
        ]
      : [];
  if (!actions.placementWritable) return [...settingsItems, ...archiveItems];
  if (pinnedProjectId !== undefined) {
    return [
      ...settingsItems,
      {
        key: 'unpin-from-project',
        label: BOTS_COPY.unpinFromProject,
        icon: <PinIcon />,
        disabled,
        tooltip,
        testId: testIdFor('-unpin-project'),
        onSelect: (): void => actions.unpinFromProject(bot, pinnedProjectId),
      },
    ];
  }
  const projectItems: ActionMenuItem<BotRowMenuKey>[] =
    projects.length === 0
      ? [
          {
            key: 'no-projects',
            kind: 'label',
            label: BOTS_COPY.noProjects,
            icon: null,
          },
        ]
      : projects.map((project) => ({
          key: `project-${project.id}`,
          label: project.name,
          replayBlockLabel: true,
          icon: pinned.has(project.id) ? <CheckIcon /> : <FolderIcon />,
          disabled,
          tooltip,
          testId: testIdFor(`-pin-project-${project.id}`),
          onSelect: (): void => actions.togglePin(bot, project.id),
        }));
  return [
    ...settingsItems,
    {
      key: 'pin-to-top',
      label: bot.pinnedToTop ? BOTS_COPY.unpinFromTop : BOTS_COPY.pinToTop,
      icon: <PinIcon />,
      disabled,
      tooltip,
      testId: testIdFor('-pin-top'),
      onSelect: (): void => actions.setPinnedToTop(bot, !bot.pinnedToTop),
    },
    {
      key: 'pin-to-project',
      kind: 'submenu',
      label: BOTS_COPY.pinToProject,
      icon: <FolderIcon />,
      disabled,
      testId: testIdFor('-pin-project'),
      submenu: projectItems,
    },
    {
      key: 'hide-from-sidebar',
      label: BOTS_COPY.hideFromSidebar,
      icon: <EyeOffIcon />,
      separatorBefore: true,
      disabled,
      tooltip,
      testId: testIdFor('-hide'),
      onSelect: (): void => actions.hideFromSidebar(bot),
    },
    ...archiveItems,
  ];
}

export interface BotsProjectUnpinMenuInput {
  readonly snapshot: BotsSnapshot;
  readonly projectId: string;
  readonly actions: BotsSidebarActions;
}

export function botsProjectUnpinMenuItems({
  snapshot,
  projectId,
  actions,
}: BotsProjectUnpinMenuInput): ActionMenuItem<`unpin-bot-${string}`>[] {
  return botsPinnedToProject(snapshot, projectId).map((bot, index) => {
    const pending = actions.pendingBotIds.has(bot.botId);
    return {
      key: `unpin-bot-${bot.botId}`,
      label: BOTS_COPY.unpinBotFromProject(bot.name),
      userAuthoredLabel: true,
      icon: <PinIcon />,
      separatorBefore: index === 0,
      disabled: pending || !actions.placementWritable,
      tooltip: pending ? BOTS_COPY.writePending : undefined,
      testId: `workspace-unpin-bot-${bot.botId}-menu-item`,
      onSelect: (): void => actions.unpinFromProject(bot, projectId),
    };
  });
}

export function BotsSectionMenu({
  hidden,
  actions,
  touch,
  onOpenList,
}: {
  readonly hidden: readonly BotRecord[];
  readonly actions?: BotsSidebarActions;
  readonly touch: boolean;
  readonly onOpenList?: () => void;
}): JSX.Element {
  const [open, setOpen] = useState(false);
  const anchorRef = useRef<HTMLButtonElement>(null);
  const listItems: ActionMenuItem[] =
    onOpenList === undefined
      ? []
      : [
          {
            key: 'open-list',
            label: BOTS_COPY.openList,
            icon: <BulletListIcon />,
            testId: 'sidebar-bots-list',
            onSelect: (): void => {
              anchorRef.current?.focus();
              onOpenList();
            },
          },
        ];
  const afterList = listItems.length > 0;
  const hiddenItems: ActionMenuItem[] =
    actions === undefined
      ? []
      : hidden.length === 0
        ? [
            {
              key: 'no-hidden',
              kind: 'label',
              label: BOTS_COPY.noHiddenBots,
              icon: null,
              separatorBefore: afterList,
            },
          ]
        : hidden.map((bot, index) => ({
            key: bot.botId,
            label: bot.name,
            replayBlockLabel: true,
            icon: <EyeIcon />,
            ...(index === 0
              ? {
                  sectionLabel: BOTS_COPY.hiddenBotsSection,
                  separatorBefore: afterList,
                }
              : {}),
            disabled: actions.pendingBotIds.has(bot.botId),
            testId: `sidebar-bots-hidden-${bot.botId}`,
            onSelect: (): void => actions.showInSidebar(bot, true),
          }));
  const items = [...listItems, ...hiddenItems];
  return (
    <span className="relative inline-flex">
      <RailIconButton
        ref={anchorRef}
        icon={MoreHorizontalIcon}
        aria-label={BOTS_COPY.sectionMenuLabel}
        title="More actions"
        aria-haspopup="menu"
        aria-expanded={open}
        data-testid="sidebar-bots-menu"
        revealOnItemHover={!touch}
        coarsePointerTarget
        onClick={(): void => setOpen(!open)}
      />
      <Menu
        open={open}
        onOpenChange={setOpen}
        anchorRef={anchorRef}
        placement="bottom-left"
        className="w-56"
        aria-label={BOTS_COPY.sectionMenuLabel}
        data-testid="sidebar-bots-menu-content"
      >
        <ActionMenuRowStyle>
          <ActionMenuItems
            items={items}
            onSelect={(item): void => {
              setOpen(false);
              item.onSelect?.();
            }}
          />
        </ActionMenuRowStyle>
      </Menu>
    </span>
  );
}

export function botsWriteFailureCopy(reason: BotsWriteFailureReason): string {
  switch (reason) {
    case 'revision_conflict':
    case 'unknown_project':
    case 'unknown_bot':
    case 'experiment_off':
    case 'offline':
    case 'archive_in_progress':
      return BOTS_WRITE_FAILURE_COPY[reason];
    default:
      return BOTS_WRITE_FAILURE_COPY.fallback;
  }
}
