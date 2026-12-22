'use client';

import {
  memo,
  useCallback,
  useMemo,
  useState,
  type JSX,
  type ReactNode,
} from 'react';
import type { BotsSnapshot, BotsWriteFailureReason } from '@canopy/app-core';
import {
  deriveBotsHidden,
  deriveBotsSection,
  type BotsScopeFilter,
  type BotsSidebarActions,
} from '@canopy/app-state/bots';
import type { BotRecord } from '@canopy/protocol/canopy-core/core';
import {
  orderBotsSectionRows,
  reorderBotsSection,
} from '@canopy/protocol/bots-section';
import { BotDraftGlyph } from './BotDraftGlyph';
import {
  ActionMenuItems,
  BotGlyph,
  CometSpinner,
  HoverCard,
  ITEM_PREVIEW_OPEN_DELAY_MS,
  Notice,
  PREVIEW_CARD_SURFACE,
  RailIconButton,
  RailSectionHeader,
  Tooltip,
  WorkEntryRow,
  type WorkEntryRowDragBinding,
  type WorkEntryRowMenuContext,
} from '@canopy/ui-shared/components';
import { BulletListIcon, PlusIcon } from '@canopy/ui-shared/icons/AppIcons';
import {
  BotsSectionMenu,
  botRowMenuItems,
  botsWriteFailureCopy,
  type BotsMenuProject,
} from './bot-sidebar-menus';
import { Dot } from '@canopy/ui-shared/primitives/Badge';
import { SidebarOfflineRow } from '../code/shell/sidebar/SidebarOfflineRow';
import {
  BOT_PAUSE_COPY,
  BOT_SHARE_COPY,
  BOTS_COPY,
  NEW_BOT_COPY,
} from './bots-copy';
import {
  SuggestedBotRow,
  type SuggestedBotHideState,
  type SuggestedBotRowItem,
} from './SuggestedBotRow';
import { SortableBotRow, SortableBotRows } from './SortableBotRows';

const NO_PROJECTS: readonly BotsMenuProject[] = [];
const NO_ROWS: readonly BotRecord[] = [];
const NO_ORDER: readonly string[] = [];

/**
 * The selected organization's suggested Bots the member has not added
 * (CAN-9818), listed after the member's own Bots. The host decides which show.
 */
export interface BotsSidebarSuggestions {
  readonly organizationName: string | null;
  readonly bots: readonly SuggestedBotRowItem[];
  /** Each row's Hide in flight or failed, by Bot id. */
  readonly hideStateFor?: (botId: string) => SuggestedBotHideState | undefined;
  /** Opens the normal Add dialog for the suggested Bot. */
  readonly onTurnOn: (botId: string) => void;
  /**
   * Opens the suggested Bot's preview (CAN-10751); omitted, the name is
   * plain text.
   */
  readonly onPreview?: (botId: string) => void;
  /** Hides the suggestion for this member; omitted, rows offer no Hide. */
  readonly onHide?: (botId: string) => void;
}

/** A Bot row's live state, as on a Work Entry row. */
export interface BotRowStatus {
  readonly working?: boolean;
  readonly hasUnread?: boolean;
  readonly hasPendingQuestion?: boolean;
  /**
   * The Bot's chat is opening after a click on its row: a spinner stands in
   * for its glyph until the chat shows (CAN-8917).
   */
  readonly opening?: boolean;
  /** A newer version of the share this Bot was added from (CAN-9529). */
  readonly updateAvailable?: boolean;
  /** CAN-10682: its routines and triggers are paused (Hide and pause). */
  readonly paused?: boolean;
}

/**
 * Where a Bot was opened from: a pinned row passes its project, so the
 * composer can offer it as context (02-product-and-ux.md › Bot workspace).
 */
export interface BotOpenOrigin {
  readonly pinnedProjectId: string;
}

export interface BotsSidebarSectionProps {
  /** The window's Bot registry snapshot (`useSharedBotsSnapshot`). */
  readonly snapshot: BotsSnapshot;
  readonly collapsed: boolean;
  readonly onCollapsedChange: (collapsed: boolean) => void;
  /** The Bot whose row is the current destination. */
  readonly selectedBotId: string | null;
  readonly onOpenBot: (botId: string) => void;
  /** The header's list icon; omitted, the icon is absent. */
  readonly onOpenBotsList?: () => void;
  /**
   * The header's **+**, New Bot (BOTS-26). Omitted where the host offers no
   * New Bot; like the Projects **+**, it shows without hover.
   */
  readonly onNewBot?: () => void;
  /**
   * A New Bot draft not yet created, listed first ("New Bot" until it is
   * named). Omitted, no draft row shows and the list is unchanged.
   */
  readonly draftRow?: {
    readonly title: string;
    /** The named draft's avatar; a dashed circle until then. */
    readonly glyph?: BotRecord['glyph'];
    readonly selected: boolean;
    readonly onOpen: () => void;
  };
  /**
   * A Bot listed first, ahead of its usual place (a Bot still on its New Bot
   * setup). Omitted, the list keeps its order.
   */
  readonly firstBotId?: string;
  /**
   * Opens a Bot's settings, as the Bot page header's gear does. A row the
   * person can edit (`actions` writable) then shows a Settings cog on hover
   * and a Settings item first in its menu.
   */
  readonly onOpenBotSettings?: (botId: string) => void;
  /**
   * Which Bots have a settings view here. Passed, it alone decides the
   * Settings cog and item (a host may show settings read-only, without
   * placement writes); omitted, every writable row offers them.
   */
  readonly canOpenBotSettings?: (bot: BotRecord) => boolean;
  /**
   * CAN-9525: opens Share for a custom Bot. Omitted where the host can't
   * share Bots; the default Bot never offers it.
   */
  readonly onShareBot?: (botId: string) => void;
  /** Live status for a Bot row (working, unread, question). */
  readonly statusFor?: (botId: string) => BotRowStatus | undefined;
  /**
   * A notice the host shows under one Bot's row while the section is
   * expanded, such as a migration into it that still waits to finish. A
   * Bot's conversations are never listed here (CAN-10248): its row is the one
   * way into the Bot, which opens its Primary chat, and the Bot page lists
   * the rest under Conversations.
   */
  readonly renderBotNotices?: (botId: string) => ReactNode;
  /**
   * The person's placement writes (BOTS-08). Omitted or not writable, every
   * row and the header render read-only, without menus.
   */
  readonly actions?: BotsSidebarActions;
  /** Projects a Bot can be pinned to, for Pin to project. */
  readonly projects?: readonly BotsMenuProject[];
  /**
   * CAN-10683: the projects one Bot can be pinned to, those in its own
   * scope (rule D). Omitted, every row offers `projects`.
   */
  readonly projectsFor?: (bot: BotRecord) => readonly BotsMenuProject[];
  /**
   * CAN-10683: the rows and Hidden Bots listed in the selected
   * Personal/organization context, and which Bots belong to an organization
   * the person left (marked Unavailable). Omitted, every Bot is listed.
   */
  readonly scope?: BotsScopeFilter;
  /** The last placement write's failure, until dismissed. */
  readonly writeFailure?: BotsWriteFailureReason | null;
  readonly onDismissWriteFailure?: () => void;
  readonly touch?: boolean;
  /** CAN-9818: the organization's suggestions, after the member's Bots. */
  readonly suggestions?: BotsSidebarSuggestions;
  /**
   * The Bot ids in the order the person dragged them into (CAN-10632), from
   * the sidebar sections store. Omitted or empty, the usual order.
   */
  readonly botOrder?: readonly string[];
  /**
   * Saves the order after the person drags a Bot. Omitted, rows stay put
   * (still shown in `botOrder`).
   */
  readonly onReorderBots?: (order: readonly string[]) => void;
  /**
   * CAN-10633: a Bot row's hover card content. The card mounts it only while
   * open, so a component element defers its reads to hover; omitted, rows
   * show no card.
   */
  readonly renderHoverPreview?: (
    bot: BotRecord,
    status: BotRowStatus | undefined,
  ) => ReactNode;
}

export interface BotSidebarRowProps {
  readonly bot: BotRecord;
  readonly selected: boolean;
  readonly status: BotRowStatus | undefined;
  readonly onOpenBot: (botId: string, origin?: BotOpenOrigin) => void;
  readonly testIdPrefix: string;
  readonly touch: boolean;
  readonly actions?: BotsSidebarActions;
  readonly projects?: readonly BotsMenuProject[];
  /**
   * Its organization is one the person left: the row reads Unavailable, so
   * the Bot can still be found and deleted (CAN-10683).
   */
  readonly unavailable?: boolean;
  /** Set on a row pinned under this project (its menu unpins it there). */
  readonly pinnedProjectId?: string;
  /** Opens this Bot's settings (`BotsSidebarSectionProps.onOpenBotSettings`). */
  readonly onOpenBotSettings?: (botId: string) => void;
  /** `BotsSidebarSectionProps.canOpenBotSettings`. */
  readonly canOpenBotSettings?: (bot: BotRecord) => boolean;
  /** Opens Share for this Bot (`BotsSidebarSectionProps.onShareBot`). */
  readonly onShareBot?: (botId: string) => void;
  /** Makes the row a drag source in the Bots section (CAN-10632). */
  readonly drag?: WorkEntryRowDragBinding;
  /** `BotsSidebarSectionProps.renderHoverPreview`. */
  readonly renderHoverPreview?: BotsSidebarSectionProps['renderHoverPreview'];
}

/**
 * One Bot row: the shared Work Entry row with the Bot's glyph in its leading
 * slot. It is not the sticky selected-item pin's row, so the active chat
 * keeps its pin.
 */
export const BotSidebarRow = memo(function BotSidebarRow({
  bot,
  selected,
  status,
  onOpenBot,
  testIdPrefix,
  touch,
  actions,
  projects = NO_PROJECTS,
  unavailable = false,
  pinnedProjectId,
  onOpenBotSettings,
  canOpenBotSettings,
  onShareBot,
  drag,
  renderHoverPreview,
}: BotSidebarRowProps): JSX.Element {
  // As on a worktree row: pressing the row (a click, a drag, its menu) hides
  // the card until the pointer leaves, so it never sits over a menu or rides
  // along with a drag.
  const [pressed, setPressed] = useState(false);
  const open = useCallback(
    (): void =>
      pinnedProjectId === undefined
        ? onOpenBot(bot.botId)
        : onOpenBot(bot.botId, { pinnedProjectId }),
    [bot, onOpenBot, pinnedProjectId],
  );
  const writable = actions?.writable === true;
  // A row the person can edit opens its Bot's settings from its hover cog
  // and the top of its menu, as the Bot page header's gear does. A host
  // that names which Bots have a settings view decides alone.
  const settingsShown =
    canOpenBotSettings === undefined ? writable : canOpenBotSettings(bot);
  const openSettings =
    settingsShown && onOpenBotSettings !== undefined
      ? (): void => onOpenBotSettings(bot.botId)
      : undefined;
  const share =
    writable && onShareBot !== undefined && bot.kind === 'custom'
      ? (): void => onShareBot(bot.botId)
      : undefined;
  // A section row's hover shows the Settings cog and Pin to top; Hide from
  // sidebar (hides the row only; the Bot keeps running) and Archive are in
  // its menu. A pinned copy under a project keeps only its menu. Pin to top
  // needs the host's placement writes.
  const sectionRow = pinnedProjectId === undefined;
  const menuItemsFor = (
    testIdFor: (suffix: string) => string,
  ): ReturnType<typeof botRowMenuItems> =>
    actions === undefined
      ? []
      : botRowMenuItems({
          bot,
          actions,
          projects,
          pinnedProjectId,
          testIdFor,
          ...(openSettings === undefined
            ? {}
            : { onOpenSettings: openSettings }),
          ...(share === undefined ? {} : { onShare: share }),
        });
  // The same items the menu renders, so a row never shows an empty ••• .
  const hasMenuItems = menuItemsFor(() => '').length > 0;
  const renderMenuItems = hasMenuItems
    ? (menu: WorkEntryRowMenuContext): ReactNode => (
        <ActionMenuItems
          items={menuItemsFor(menu.testIdFor)}
          onSelect={(item): void => {
            menu.close();
            item.onSelect?.();
          }}
        />
      )
    : undefined;
  const card = renderHoverPreview !== undefined && !touch;
  const row = (
    <WorkEntryRow
      title={bot.name}
      titleTooltip={!card}
      testId={`${testIdPrefix}${bot.botId}`}
      entryId={bot.botId}
      stickySelection={false}
      {...(drag === undefined ? {} : { drag })}
      leadingGlyph={
        status?.opening === true ? (
          <CometSpinner
            tone="secondary"
            ariaLabel={BOTS_COPY.rowOpening}
            dataTestId={`${testIdPrefix}${bot.botId}-opening`}
          />
        ) : (
          <BotGlyph value={bot.glyph} size="xs" emojiTile={false} />
        )
      }
      // Unavailable wins over paused and an update: the Bot can't be used here.
      {...(unavailable
        ? {
            creatorSlot: (
              <Tooltip label={BOTS_COPY.rowUnavailableTooltip}>
                <span
                  className="text-xs fg-tertiary"
                  data-testid={`${testIdPrefix}${bot.botId}-unavailable`}
                >
                  {BOTS_COPY.rowUnavailable}
                </span>
              </Tooltip>
            ),
          }
        : status?.paused === true
          ? {
              creatorSlot: (
                <span
                  className="text-xs fg-secondary"
                  data-testid={`${testIdPrefix}${bot.botId}-paused`}
                >
                  {BOT_PAUSE_COPY.rowPaused}
                </span>
              ),
            }
          : status?.updateAvailable === true
            ? {
                creatorSlot: (
                  <Dot
                    tone="unread"
                    label={BOT_SHARE_COPY.updateAvailable}
                    data-testid={`${testIdPrefix}${bot.botId}-update`}
                  />
                ),
              }
            : {})}
      selected={selected}
      working={status?.working === true}
      hasUnread={!selected && status?.hasUnread === true}
      hasPendingQuestion={status?.hasPendingQuestion === true}
      pinnedToTop={bot.pinnedToTop}
      hoverActions="compact"
      onOpen={open}
      touchTarget={touch}
      {...(sectionRow && actions?.placementWritable === true
        ? {
            onTogglePin: (next: boolean): void =>
              actions.setPinnedToTop(bot, next),
          }
        : {})}
      {...(sectionRow && openSettings !== undefined
        ? {
            onOpenSettings: openSettings,
            openSettingsLabel: BOTS_COPY.openSettings,
          }
        : {})}
      {...(renderMenuItems === undefined
        ? {}
        : {
            renderMenuItems,
            menuLabel: BOTS_COPY.rowMenuLabel,
            menuButtonOnHover: true,
          })}
    />
  );
  if (!card) return row;
  return (
    <HoverCard
      content={<>{renderHoverPreview(bot, status)}</>}
      dataTestId={`${testIdPrefix}${bot.botId}-hover-card`}
      openDelay={ITEM_PREVIEW_OPEN_DELAY_MS}
      dismissOnEscape
      suppressed={pressed}
      preferRightPlacement
      rightPlacementAlign="start"
      interactive
      containEvents
      openOnTriggerKey={false}
      {...PREVIEW_CARD_SURFACE}
      surfaceClassName="max-h-[calc(100vh-2rem)] overflow-y-auto"
      triggerWrapperClassName="w-full min-w-0 align-top"
    >
      <div
        className="w-full min-w-0"
        onMouseLeave={(): void => setPressed(false)}
        onPointerDownCapture={(): void => setPressed(true)}
        onContextMenuCapture={(): void => setPressed(true)}
      >
        {row}
      </div>
    </HoverCard>
  );
});

/**
 * The Bots section above Projects (BOTS-08, decision D1): the shared rail
 * section header and one shared Work Entry row per listed Bot, in the order
 * `deriveBotsSection` gives (decision N8). Renders nothing while the
 * snapshot is unavailable, so a host without Bots shows today's sidebar.
 */
export function BotsSidebarSection({
  snapshot,
  collapsed,
  onCollapsedChange,
  selectedBotId,
  onOpenBot,
  onOpenBotsList,
  onNewBot,
  draftRow,
  firstBotId,
  onOpenBotSettings,
  canOpenBotSettings,
  onShareBot,
  statusFor,
  renderBotNotices,
  actions,
  projects = NO_PROJECTS,
  projectsFor,
  scope,
  writeFailure = null,
  onDismissWriteFailure,
  touch = false,
  suggestions,
  botOrder = NO_ORDER,
  onReorderBots,
  renderHoverPreview,
}: BotsSidebarSectionProps): JSX.Element | null {
  const model = deriveBotsSection(snapshot);
  // The person's dragged order (CAN-10632), then a Bot still on its New Bot
  // setup first: the one order shown.
  const orderedRows = useMemo(
    () =>
      model === null
        ? NO_ROWS
        : orderBotsSectionRows(
            scope === undefined ? model.rows : model.rows.filter(scope.shows),
            botOrder,
          ),
    [model, botOrder, scope],
  );
  const shownRows =
    firstBotId === undefined
      ? orderedRows
      : [
          ...orderedRows.filter((bot) => bot.botId === firstBotId),
          ...orderedRows.filter((bot) => bot.botId !== firstBotId),
        ];
  // The Bot on its setup stays where it is shown, so it is not sortable.
  const sortableIds = shownRows
    .filter((bot) => bot.botId !== firstBotId)
    .map((bot) => bot.botId);
  const groupOf = useMemo(
    () =>
      new Map(
        orderedRows.map((bot) => [bot.botId, bot.pinnedToTop ? 'top' : 'rest']),
      ),
    [orderedRows],
  );
  const moveBot = useCallback(
    (activeId: string, overId: string): void => {
      const next = reorderBotsSection(orderedRows, botOrder, activeId, overId);
      if (next !== null) onReorderBots?.(next);
    },
    [orderedRows, botOrder, onReorderBots],
  );
  // Hidden Bots shows a Bot again: a placement write.
  const placementWritable = actions?.placementWritable === true;
  const toggle = useCallback(
    (): void => onCollapsedChange(!collapsed),
    [collapsed, onCollapsedChange],
  );
  if (model === null) return null;
  const renderBotRow = (
    bot: BotRecord,
    drag?: WorkEntryRowDragBinding,
  ): ReactNode => (
    <>
      <BotSidebarRow
        bot={bot}
        selected={selectedBotId === bot.botId}
        status={statusFor?.(bot.botId)}
        onOpenBot={onOpenBot}
        testIdPrefix="sidebar-bot-"
        touch={touch}
        actions={actions}
        projects={projectsFor === undefined ? projects : projectsFor(bot)}
        unavailable={scope?.unavailable(bot) === true}
        onOpenBotSettings={onOpenBotSettings}
        {...(canOpenBotSettings === undefined ? {} : { canOpenBotSettings })}
        {...(onShareBot === undefined ? {} : { onShareBot })}
        {...(drag === undefined ? {} : { drag })}
        {...(renderHoverPreview === undefined ? {} : { renderHoverPreview })}
      />
      {renderBotNotices?.(bot.botId)}
    </>
  );
  return (
    // Boxless, as the Chats section is (CAN-10098): a sticky header only
    // sticks inside its parent box, so a wrapper ending with the Bots rows
    // carried the header away as soon as the last row passed. As a flat
    // sibling it stays seated until the next section's header covers it.
    <div
      className="contents"
      data-testid="sidebar-bots-section"
      data-sidebar-flow-section=""
    >
      <RailSectionHeader
        kind="projects"
        label={BOTS_COPY.sectionLabel}
        expanded={!collapsed}
        touchTargets={touch}
        data-testid="sidebar-bots-header"
        data-sidebar-bots-header=""
        toggleProps={{
          'aria-label': collapsed
            ? BOTS_COPY.expandSection
            : BOTS_COPY.collapseSection,
          'data-testid': 'sidebar-bots-toggle',
          onClick: toggle,
        }}
        actions={
          onOpenBotsList || placementWritable || onNewBot ? (
            <span className="-mr-0.5 ml-auto flex shrink-0 items-center">
              {placementWritable && actions !== undefined && (
                <BotsSectionMenu
                  hidden={
                    scope === undefined
                      ? deriveBotsHidden(snapshot)
                      : deriveBotsHidden(snapshot).filter(scope.shows)
                  }
                  actions={actions}
                  touch={touch}
                />
              )}
              {onOpenBotsList && (
                <RailIconButton
                  icon={BulletListIcon}
                  aria-label={BOTS_COPY.openList}
                  title={BOTS_COPY.openList}
                  data-testid="sidebar-bots-list"
                  tone="section"
                  hoverSurface
                  revealOnItemHover={!touch}
                  coarsePointerTarget
                  onClick={onOpenBotsList}
                />
              )}
              {onNewBot && (
                <RailIconButton
                  icon={PlusIcon}
                  aria-label={NEW_BOT_COPY.newBot}
                  title={NEW_BOT_COPY.newBot}
                  data-testid="sidebar-bots-new"
                  tone="section"
                  hoverSurface
                  coarsePointerTarget
                  onClick={onNewBot}
                />
              )}
            </span>
          ) : undefined
        }
      />
      {(writeFailure !== null || !collapsed) && (
        // The 1px gaps the old wrapper's `gap-px` gave, header included.
        <div className="flex min-w-0 flex-col gap-px pt-px">
          {writeFailure !== null && (
            <Notice
              intent="attention"
              announcement="assertive"
              title={BOTS_COPY.writeFailedTitle}
              data-testid="sidebar-bots-write-failure"
              {...(onDismissWriteFailure
                ? {
                    onDismiss: onDismissWriteFailure,
                    dismissLabel: BOTS_COPY.dismissWriteFailure,
                    dismissTestId: 'sidebar-bots-write-failure-dismiss',
                  }
                : {})}
            >
              {botsWriteFailureCopy(writeFailure)}
            </Notice>
          )}
          {!collapsed && (
            <div
              className="flex flex-col gap-px"
              data-testid="sidebar-bots-rows"
            >
              {model.failed === true && (
                <SidebarOfflineRow
                  label={BOTS_COPY.listFailed}
                  data-testid="sidebar-bots-failed"
                />
              )}
              {draftRow !== undefined && (
                <WorkEntryRow
                  title={draftRow.title}
                  testId="sidebar-bot-draft"
                  entryId="bot-draft"
                  stickySelection={false}
                  leadingGlyph={
                    draftRow.glyph === undefined ||
                    draftRow.glyph.kind === 'default' ? (
                      <BotDraftGlyph testId="sidebar-bot-draft-dashed-avatar" />
                    ) : (
                      <BotGlyph
                        value={draftRow.glyph}
                        size="xs"
                        emojiTile={false}
                      />
                    )
                  }
                  selected={draftRow.selected}
                  hoverActions="compact"
                  onOpen={draftRow.onOpen}
                  touchTarget={touch}
                />
              )}
              {onReorderBots === undefined ? (
                shownRows.map((bot) => (
                  <div key={bot.botId} className="flex flex-col gap-px">
                    {renderBotRow(bot)}
                  </div>
                ))
              ) : (
                <SortableBotRows
                  rows={shownRows}
                  sortableIds={sortableIds}
                  groupOf={groupOf}
                  onMove={moveBot}
                >
                  {shownRows.map((bot) =>
                    bot.botId === firstBotId ? (
                      <div key={bot.botId} className="flex flex-col gap-px">
                        {renderBotRow(bot)}
                      </div>
                    ) : (
                      <SortableBotRow key={bot.botId} botId={bot.botId}>
                        {(drag) => renderBotRow(bot, drag)}
                      </SortableBotRow>
                    ),
                  )}
                </SortableBotRows>
              )}
              {suggestions?.bots.map((bot) => {
                const hideState = suggestions.hideStateFor?.(bot.botId);
                return (
                  <SuggestedBotRow
                    key={`suggested-${bot.botId}`}
                    bot={bot}
                    organizationName={suggestions.organizationName}
                    onTurnOn={suggestions.onTurnOn}
                    touch={touch}
                    {...(suggestions.onPreview === undefined
                      ? {}
                      : { onPreview: suggestions.onPreview })}
                    {...(suggestions.onHide === undefined
                      ? {}
                      : { onHide: suggestions.onHide })}
                    {...(hideState === undefined ? {} : { hideState })}
                  />
                );
              })}
            </div>
          )}
        </div>
      )}
    </div>
  );
}
