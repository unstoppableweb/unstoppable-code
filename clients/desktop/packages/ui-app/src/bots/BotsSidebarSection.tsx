'use client';

import {
  Fragment,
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
import { PlusIcon } from '@canopy/ui-shared/icons/AppIcons';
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
  BOT_SIGN_IN_COPY,
  BOTS_COPY,
  NEW_BOT_COPY,
} from './bots-copy';
import {
  SuggestedBotRow,
  type SuggestedBotHideState,
  type SuggestedBotRowItem,
} from './SuggestedBotRow';
import { SortableBotRow, SortableBotRows } from './SortableBotRows';
import { DECISIONS_COPY } from './decisions/decisions-copy';

const NO_PROJECTS: readonly BotsMenuProject[] = [];
const NO_ROWS: readonly BotRecord[] = [];
const NO_ORDER: readonly string[] = [];

function botGrid(trigger: HTMLElement): Element | null {
  return trigger.closest('[data-bot-grid]');
}

export interface BotsSidebarSuggestions {
  readonly organizationName: string | null;
  readonly bots: readonly SuggestedBotRowItem[];
  readonly hideStateFor?: (botId: string) => SuggestedBotHideState | undefined;
  readonly onTurnOn: (botId: string) => void;
  readonly onPreview?: (botId: string) => void;
  readonly onHide?: (botId: string) => void;
}

export interface BotRowStatus {
  readonly working?: boolean;
  readonly hasUnread?: boolean;
  readonly hasPendingQuestion?: boolean;
  readonly opening?: boolean;
  readonly updateAvailable?: boolean;
  readonly paused?: boolean;
  readonly needsLoginSites?: readonly string[];
  readonly waitingDecisions?: number;
}

export interface BotOpenOrigin {
  readonly pinnedProjectId: string;
}

export interface BotsSidebarSectionProps {
  readonly snapshot: BotsSnapshot;
  readonly collapsed: boolean;
  readonly onCollapsedChange: (collapsed: boolean) => void;
  readonly selectedBotId: string | null;
  readonly onOpenBot: (botId: string) => void;
  readonly onOpenBotsList?: () => void;
  readonly onNewBot?: () => void;
  readonly draftRow?: {
    readonly title: string;
    readonly glyph?: BotRecord['glyph'];
    readonly selected: boolean;
    readonly onOpen: () => void;
  };
  readonly firstBotId?: string;
  readonly onOpenBotSettings?: (botId: string) => void;
  readonly canOpenBotSettings?: (bot: BotRecord) => boolean;
  readonly onOpenBotWork?: (botId: string) => void;
  readonly onSearchBotHistory?: (botId: string) => void;
  readonly onShareBot?: (botId: string) => void;
  readonly statusFor?: (botId: string) => BotRowStatus | undefined;
  readonly renderBotNotices?: (botId: string) => ReactNode;
  readonly actions?: BotsSidebarActions;
  readonly projects?: readonly BotsMenuProject[];
  readonly projectsFor?: (bot: BotRecord) => readonly BotsMenuProject[];
  readonly scope?: BotsScopeFilter;
  readonly writeFailure?: BotsWriteFailureReason | null;
  readonly onDismissWriteFailure?: () => void;
  readonly touch?: boolean;
  readonly suggestions?: BotsSidebarSuggestions;
  readonly botOrder?: readonly string[];
  readonly onReorderBots?: (order: readonly string[]) => void;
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
  readonly tile?: boolean;
  readonly touch: boolean;
  readonly actions?: BotsSidebarActions;
  readonly projects?: readonly BotsMenuProject[];
  readonly unavailable?: boolean;
  readonly pinnedProjectId?: string;
  readonly onOpenBotSettings?: (botId: string) => void;
  readonly canOpenBotSettings?: (bot: BotRecord) => boolean;
  readonly onOpenBotWork?: (botId: string) => void;
  readonly onSearchBotHistory?: (botId: string) => void;
  readonly onShareBot?: (botId: string) => void;
  readonly drag?: WorkEntryRowDragBinding;
  readonly renderHoverPreview?: BotsSidebarSectionProps['renderHoverPreview'];
}

export const BotSidebarRow = memo(function BotSidebarRow({
  bot,
  selected,
  status,
  onOpenBot,
  testIdPrefix,
  tile = false,
  touch,
  actions,
  projects = NO_PROJECTS,
  unavailable = false,
  pinnedProjectId,
  onOpenBotSettings,
  canOpenBotSettings,
  onOpenBotWork,
  onSearchBotHistory,
  onShareBot,
  drag,
  renderHoverPreview,
}: BotSidebarRowProps): JSX.Element {
  const [pressed, setPressed] = useState(false);
  const open = useCallback(
    (): void =>
      pinnedProjectId === undefined
        ? onOpenBot(bot.botId)
        : onOpenBot(bot.botId, { pinnedProjectId }),
    [bot, onOpenBot, pinnedProjectId],
  );
  const writable = actions?.writable === true;
  const settingsShown =
    canOpenBotSettings === undefined ? writable : canOpenBotSettings(bot);
  const openSettings =
    settingsShown && onOpenBotSettings !== undefined
      ? (): void => onOpenBotSettings(bot.botId)
      : undefined;
  const openWork =
    onOpenBotWork === undefined
      ? undefined
      : (): void => onOpenBotWork(bot.botId);
  const searchHistory =
    onSearchBotHistory === undefined
      ? undefined
      : (): void => onSearchBotHistory(bot.botId);
  const share =
    writable && onShareBot !== undefined && bot.kind === 'custom'
      ? (): void => onShareBot(bot.botId)
      : undefined;
  const inlineActions = !tile && pinnedProjectId === undefined;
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
          ...(openWork === undefined ? {} : { onOpenWork: openWork }),
          ...(searchHistory === undefined
            ? {}
            : { onSearchHistory: searchHistory }),
          ...(share === undefined ? {} : { onShare: share }),
        });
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
  const working =
    status?.working === true &&
    !status.hasPendingQuestion &&
    !status.paused &&
    !unavailable &&
    !status.opening;
  const row = (
    <WorkEntryRow
      title={bot.name}
      botTile={tile}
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
          <BotGlyph
            value={bot.glyph}
            size={tile ? 'md' : 'xs'}
            emojiTile={false}
            sidebarBotId={tile ? bot.botId : undefined}
            working={tile && working}
          />
        )
      }
      {...(unavailable
        ? {
            creatorSlot: (
              <Tooltip
                label={BOTS_COPY.rowUnavailableTooltip}
                className={tile ? 'max-w-full' : undefined}
              >
                <span
                  className={
                    tile
                      ? 'truncate-fade text-left fg-tertiary'
                      : 'text-xs fg-tertiary'
                  }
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
                  className={
                    tile
                      ? 'max-w-full truncate-fade text-left fg-secondary'
                      : 'text-xs fg-secondary'
                  }
                  data-testid={`${testIdPrefix}${bot.botId}-paused`}
                >
                  {BOT_PAUSE_COPY.rowPaused}
                </span>
              ),
            }
          : status?.waitingDecisions !== undefined &&
              status.waitingDecisions > 0
            ? {
                creatorSlot: (
                  <Dot
                    tone="attention"
                    label={
                      status.needsLoginSites !== undefined &&
                      status.needsLoginSites.length > 0
                        ? DECISIONS_COPY.waitingAndSignIn(
                            DECISIONS_COPY.waitingCount(
                              status.waitingDecisions,
                            ),
                            BOT_SIGN_IN_COPY.dot(status.needsLoginSites),
                          )
                        : DECISIONS_COPY.waitingCount(status.waitingDecisions)
                    }
                    data-testid={`${testIdPrefix}${bot.botId}-decisions`}
                  />
                ),
              }
            : status?.needsLoginSites !== undefined &&
                status.needsLoginSites.length > 0
              ? {
                  creatorSlot: (
                    <Dot
                      tone="attention"
                      label={BOT_SIGN_IN_COPY.dot(status.needsLoginSites)}
                      data-testid={`${testIdPrefix}${bot.botId}-needs-login`}
                    />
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
      working={tile ? working : status?.working === true}
      hasUnread={!selected && status?.hasUnread === true}
      hasPendingQuestion={status?.hasPendingQuestion === true}
      pinnedToTop={bot.pinnedToTop}
      hoverActions="compact"
      onOpen={open}
      touchTarget={touch}
      {...(inlineActions && actions?.placementWritable === true
        ? {
            onTogglePin: (next: boolean): void =>
              actions.setPinnedToTop(bot, next),
          }
        : {})}
      {...(inlineActions && openSettings !== undefined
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
      {...(tile ? { getRightPlacementBoundary: botGrid } : {})}
      rightPlacementAlign="start"
      interactive
      containEvents
      openOnTriggerKey={false}
      {...PREVIEW_CARD_SURFACE}
      surfaceClassName={`max-h-[calc(100vh-2rem)] overflow-y-auto ${tile ? 'has-[[data-bot-name-only]]:hidden' : ''}`}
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
  onOpenBotWork,
  onSearchBotHistory,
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
  const placementWritable = actions?.placementWritable === true;
  const toggle = useCallback(
    (): void => onCollapsedChange(!collapsed),
    [collapsed, onCollapsedChange],
  );
  if (model === null) return null;
  const hasGridRows =
    shownRows.length > 0 || draftRow !== undefined || model.failed === true;
  const renderBotRow = (
    bot: BotRecord,
    drag?: WorkEntryRowDragBinding,
  ): ReactNode => (
    <BotSidebarRow
      bot={bot}
      selected={selectedBotId === bot.botId}
      status={statusFor?.(bot.botId)}
      onOpenBot={onOpenBot}
      testIdPrefix="sidebar-bot-"
      tile
      touch={touch}
      actions={actions}
      projects={projectsFor === undefined ? projects : projectsFor(bot)}
      unavailable={scope?.unavailable(bot) === true}
      onOpenBotSettings={onOpenBotSettings}
      {...(canOpenBotSettings === undefined ? {} : { canOpenBotSettings })}
      {...(onOpenBotWork === undefined ? {} : { onOpenBotWork })}
      {...(onSearchBotHistory === undefined ? {} : { onSearchBotHistory })}
      {...(onShareBot === undefined ? {} : { onShareBot })}
      {...(drag === undefined ? {} : { drag })}
      {...(renderHoverPreview === undefined ? {} : { renderHoverPreview })}
    />
  );
  return (
    <div
      className="contents"
      data-testid="sidebar-bots-section"
      data-sidebar-flow-section=""
    >
      <RailSectionHeader
        kind="projects"
        label={BOTS_COPY.sectionLabel}
        empty={!hasGridRows && !suggestions?.bots.length}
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
              {(onOpenBotsList || placementWritable) && (
                <BotsSectionMenu
                  hidden={
                    scope === undefined
                      ? deriveBotsHidden(snapshot)
                      : deriveBotsHidden(snapshot).filter(scope.shows)
                  }
                  {...(placementWritable && actions !== undefined
                    ? { actions }
                    : {})}
                  touch={touch}
                  {...(onOpenBotsList === undefined
                    ? {}
                    : { onOpenList: onOpenBotsList })}
                />
              )}
              {onNewBot && (
                <RailIconButton
                  icon={PlusIcon}
                  aria-label={NEW_BOT_COPY.newBot}
                  title={NEW_BOT_COPY.newBot}
                  data-testid="sidebar-bots-new"
                  coarsePointerTarget
                  onClick={onNewBot}
                />
              )}
            </span>
          ) : undefined
        }
      />
      {(writeFailure !== null || !collapsed) && (
        <div className="flex min-w-0 flex-col gap-px pt-px empty:hidden">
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
          {!collapsed && hasGridRows && (
            <div
              className="grid min-w-0 grid-cols-3 items-start gap-px py-1"
              data-bot-grid=""
              data-testid="sidebar-bots-rows"
            >
              {model.failed === true && (
                <div className="col-span-full">
                  <SidebarOfflineRow
                    label={BOTS_COPY.listFailed}
                    data-testid="sidebar-bots-failed"
                  />
                </div>
              )}
              {draftRow !== undefined && (
                <WorkEntryRow
                  title={draftRow.title}
                  botTile
                  testId="sidebar-bot-draft"
                  entryId="bot-draft"
                  stickySelection={false}
                  leadingGlyph={
                    draftRow.glyph === undefined ||
                    draftRow.glyph.kind === 'default' ? (
                      <BotDraftGlyph
                        size="md"
                        testId="sidebar-bot-draft-dashed-avatar"
                      />
                    ) : (
                      <BotGlyph
                        value={draftRow.glyph}
                        size="md"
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
                  <div key={bot.botId} className="flex min-w-0 flex-col gap-px">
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
                      <div
                        key={bot.botId}
                        className="flex min-w-0 flex-col gap-px"
                      >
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
            </div>
          )}
          {!collapsed &&
            renderBotNotices &&
            shownRows.map((bot) => (
              <Fragment key={bot.botId}>{renderBotNotices(bot.botId)}</Fragment>
            ))}
          {!collapsed &&
            suggestions?.bots.map((bot) => {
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
  );
}
