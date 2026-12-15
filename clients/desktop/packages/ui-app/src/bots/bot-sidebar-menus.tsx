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
  CheckIcon,
  EyeIcon,
  EyeOffIcon,
  FolderIcon,
  MoreHorizontalIcon,
  PinIcon,
  SettingsIcon,
  ShareIcon,
} from '@canopy/ui-shared/icons/AppIcons';
import {
  BOT_SHARE_COPY,
  BOTS_COPY,
  BOTS_WRITE_FAILURE_COPY,
} from './bots-copy';

/** A project a Bot can be pinned to: the host's projects in context. */
export interface BotsMenuProject {
  readonly id: string;
  readonly name: string;
}

type BotRowMenuKey =
  | 'settings'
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
  /** Set on a row pinned under this project: its menu unpins it there. */
  readonly pinnedProjectId?: string;
  /** The row's automation id for a menu suffix (`testIdFor`). */
  readonly testIdFor: (suffix: string) => string;
  /**
   * Opens this Bot's settings. Omitted, the menu has no Settings item. It
   * stays enabled while a placement write is in flight: it writes nothing.
   */
  readonly onOpenSettings?: () => void;
  /** CAN-9525: opens Share. Omitted, or for the default Bot, no Share item. */
  readonly onShare?: () => void;
}

/**
 * The placement menu of a Bot row (BOTS-08), led by Settings when the host
 * passes `onOpenSettings`. In the Bots section: Pin to
 * top, Pin to project and Hide from sidebar, which hides the section row
 * only: the Bot keeps running, and it never deletes the Bot or archives its
 * primary chat. Then Archive (BOTS-56) for a custom Bot when the host offers
 * it, which stops all the Bot's activity first; the default Bot has none.
 * Under a project: Unpin from this project. Pinning never changes
 * the Bots section row; Hide from sidebar and the header's Hidden Bots are
 * its only controls. No row offers Delete (BOTS-27), so the default Bot
 * never does. Every row is disabled while the Bot has a write in flight.
 * Where the host serves no placement writes (`placementWritable` false), the
 * placement items are left out rather than disabled, so the menu holds only
 * what the host can do; it may then be empty.
 */
export function botRowMenuItems({
  bot,
  actions,
  projects,
  pinnedProjectId,
  testIdFor,
  onOpenSettings,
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
  // Share opens the dialog only; it writes nothing, so it stays enabled.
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
          // A project name is the person's own text.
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

/**
 * A project's own menu rows for the Bots pinned to it (CAN-8938): "Unpin
 * <name> Bot" for each, in pin order, as their own group. Each removes only
 * that Bot's pin to this project and keeps its other pins. Empty when no Bot
 * is pinned here. Rows are disabled while their Bot has a write in flight or
 * the host offers no placement writes.
 */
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
      // A Bot's name is the person's own text.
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

/**
 * The Bots section header's ••• menu (BOTS-08): the hidden Bots, each of
 * which it lists in the section again.
 */
export function BotsSectionMenu({
  hidden,
  actions,
  touch,
}: {
  readonly hidden: readonly BotRecord[];
  readonly actions: BotsSidebarActions;
  readonly touch: boolean;
}): JSX.Element {
  const [open, setOpen] = useState(false);
  const anchorRef = useRef<HTMLButtonElement>(null);
  const items: ActionMenuItem[] =
    hidden.length === 0
      ? [
          {
            key: 'no-hidden',
            kind: 'label',
            label: BOTS_COPY.noHiddenBots,
            icon: null,
          },
        ]
      : hidden.map((bot, index) => ({
          key: bot.botId,
          label: bot.name,
          // A Bot name is the person's own text.
          replayBlockLabel: true,
          icon: <EyeIcon />,
          ...(index === 0 ? { sectionLabel: BOTS_COPY.hiddenBotsSection } : {}),
          disabled: actions.pendingBotIds.has(bot.botId),
          testId: `sidebar-bots-hidden-${bot.botId}`,
          onSelect: (): void => actions.showInSidebar(bot, true),
        }));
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
        tone="section"
        hoverSurface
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

/** One sentence for a failed placement write. */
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
