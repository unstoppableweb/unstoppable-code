'use client';

/**
 * The Bots list as a table: Bot, Starts when, Works in and Workflows, one
 * row per Bot that opens it. Every value comes from the same setup facts as
 * the Bot's empty chat (`BotSetupFacts`), so the two never disagree.
 * Presentational, for desktop and the web Portal.
 */
import { Fragment, useEffect, useRef, type JSX, type ReactNode } from 'react';
import type { BotRecord } from '@canopy/protocol/canopy-core/core';
import {
  Badge,
  BotGlyph,
  Button,
  DataTableBody,
  DataTableCell,
  DataTableFrame,
  DataTableHead,
  DataTableHeaderCell,
  DataTableRow,
  Tooltip,
} from '@canopy/ui-shared/components';
import { ChatIcon, TimeFliesIcon } from '@canopy/ui-shared/icons/AppIcons';
import { REPLAY_MASK_CLASS } from '@canopy/ui-shared/lib/replay-privacy';
import type { BotArchiveControls } from '@canopy/app-state/bots';
import { OrchestratorGlyph } from '../orchestrator/OrchestratorGlyph';
import {
  BOT_EMPTY_STATE_COPY,
  botSetupNamesProjects,
  botSetupWorksIn,
  type BotSetupFacts,
} from './BotEmptyState';
import { BotStartsWhenList } from './bot-starts-when';
import { BOTS_COPY } from './bots-copy';
import {
  BOTS_TABLE_CELL_CLASS,
  BOTS_TABLE_MUTED_LINE_CLASS,
} from './bots-table-rhythm';

const BOTS_TABLE_COPY = {
  bot: 'Bot',
  startsWhen: 'Starts when',
  worksIn: 'Works in',
  workflows: 'Workflows',
  none: '—',
} as const;

/** Hands a Bot's setup facts, as the host read them, to `render`. */
export type BotFactsSlot = (
  bot: BotRecord,
  isDefault: boolean,
  render: (facts: BotSetupFacts) => ReactNode,
) => ReactNode;

/** Starts-when lines a row shows before "+N more". */
const STARTS_WHEN_LINES = 3;

function BotCell({
  bot,
  isDefault,
  unavailable,
}: {
  readonly bot: BotRecord;
  readonly isDefault: boolean;
  readonly unavailable: boolean;
}): JSX.Element {
  const job =
    bot.description !== null && bot.description.trim() !== ''
      ? bot.description
      : isDefault
        ? BOT_EMPTY_STATE_COPY.defaultJob
        : null;
  return (
    <div
      className={`flex min-w-0 items-start gap-2.5 ${BOTS_TABLE_CELL_CLASS}`}
    >
      <span className="shrink-0">
        {isDefault ? (
          <OrchestratorGlyph
            size="md"
            fallback={<BotGlyph value={bot.glyph} size="md" />}
          />
        ) : (
          <BotGlyph value={bot.glyph} size="md" />
        )}
      </span>
      <div className="flex min-w-0 flex-col">
        <span className="flex h-5 min-w-0 items-center gap-2">
          <span
            className={`min-w-0 truncate text-s font-medium fg-primary ${REPLAY_MASK_CLASS}`}
          >
            {bot.name}
          </span>
          {isDefault && (
            <Badge size="compact" data-testid="bots-table-default-badge">
              {BOTS_COPY.defaultBadge}
            </Badge>
          )}
          {bot.archive?.state === 'archiving' && (
            <Badge size="compact">{BOTS_COPY.archivingBadge}</Badge>
          )}
          {unavailable && (
            <Tooltip label={BOTS_COPY.rowUnavailableTooltip}>
              <Badge
                size="compact"
                data-testid={`bots-table-row-${bot.botId}-unavailable`}
              >
                {BOTS_COPY.rowUnavailable}
              </Badge>
            </Tooltip>
          )}
        </span>
        {job !== null && (
          <span
            className={`${BOTS_TABLE_MUTED_LINE_CLASS} ${REPLAY_MASK_CLASS}`}
          >
            {job}
          </span>
        )}
      </div>
    </div>
  );
}

function BotsTableRow({
  bot,
  isDefault,
  facts,
  workflows,
  onOpenWorkflows,
  canOpen,
  onOpen,
  focused,
  archive,
  archivedView,
  showStartsWhen,
  focusRequest,
  unavailable,
}: {
  readonly bot: BotRecord;
  readonly isDefault: boolean;
  readonly unavailable: boolean;
  readonly facts: BotSetupFacts;
  readonly workflows: number;
  readonly onOpenWorkflows: (() => void) | undefined;
  readonly canOpen: boolean;
  readonly onOpen: () => void;
  readonly focused: boolean;
  readonly archive: BotArchiveControls | undefined;
  readonly archivedView: boolean;
  readonly showStartsWhen: boolean;
  readonly focusRequest: number | undefined;
}): JSX.Element {
  const ref = useRef<HTMLTableRowElement>(null);
  // Each request to show the focused Bot scrolls to it, a repeat included.
  useEffect(() => {
    if (focused) ref.current?.scrollIntoView?.({ block: 'nearest' });
  }, [focused, focusRequest]);
  const worksIn = botSetupWorksIn(facts);
  const pinnedNowhere = !isDefault && facts.pinCount === 0;
  // Works in names the person's projects: masked in place, and its tooltip,
  // which portals to the body, kept out of session replay.
  const namesProjects = botSetupNamesProjects(facts);
  const archived = bot.archive?.state === 'archived';
  return (
    <DataTableRow
      ref={ref}
      verticalAlign="top"
      selected={focused}
      {...(canOpen && !archived ? { onActivate: onOpen } : {})}
      data-testid={`bots-table-row-${bot.botId}`}
      data-focused={focused ? 'true' : undefined}
    >
      <DataTableCell rowHeader overflow="wrap">
        <BotCell bot={bot} isDefault={isDefault} unavailable={unavailable} />
      </DataTableCell>
      {showStartsWhen ? (
        <DataTableCell overflow="wrap" tone="secondary">
          <span className={`block text-xs leading-5 ${BOTS_TABLE_CELL_CLASS}`}>
            <BotStartsWhenList
              startsWhen={facts.startsWhen}
              messageIcon={<ChatIcon size="sm" aria-hidden />}
              scheduleIcon={<TimeFliesIcon size="sm" aria-hidden />}
              max={STARTS_WHEN_LINES}
            />
          </span>
        </DataTableCell>
      ) : null}
      <DataTableCell overflow="truncate" tone="secondary">
        {pinnedNowhere ? (
          <span
            className={`block truncate text-xs leading-5 fg-tertiary ${BOTS_TABLE_CELL_CLASS}`}
          >
            {worksIn}
          </span>
        ) : (
          <Tooltip label={worksIn} replayBlock={namesProjects}>
            <span
              className={`block truncate text-xs leading-5 ${BOTS_TABLE_CELL_CLASS} ${namesProjects ? REPLAY_MASK_CLASS : ''}`}
            >
              {worksIn}
            </span>
          </Tooltip>
        )}
      </DataTableCell>
      <DataTableCell showFrom="md" tone="secondary" overflow="nowrap">
        <span
          className={`box-content flex h-5 items-center text-xs ${BOTS_TABLE_CELL_CLASS}`}
        >
          {workflows === 0 ? (
            <span className="fg-tertiary">{BOTS_TABLE_COPY.none}</span>
          ) : onOpenWorkflows === undefined ? (
            String(workflows)
          ) : (
            <Button
              variant="link"
              onClick={onOpenWorkflows}
              data-testid={`bots-table-row-${bot.botId}-workflows`}
            >
              {String(workflows)}
            </Button>
          )}
        </span>
      </DataTableCell>
      {archivedView ? (
        <DataTableCell align="right" overflow="nowrap">
          {archive?.available === true && archived ? (
            <Button
              type="button"
              variant="secondary"
              size="compact"
              disabled={archive.unarchivingBotIds.has(bot.botId)}
              onClick={(): void => archive.unarchive(bot)}
              data-testid={`bots-table-row-${bot.botId}-unarchive`}
            >
              {BOTS_COPY.unarchive}
            </Button>
          ) : null}
        </DataTableCell>
      ) : null}
    </DataTableRow>
  );
}

export function BotsTable({
  bots,
  defaultBotId,
  withFacts,
  workflowCounts,
  onOpenBotWorkflows,
  canOpenBot,
  onOpenBot,
  focusBotId,
  archive,
  archivedView = false,
  showStartsWhen,
  focusRequest,
  testId,
  unavailable,
}: {
  readonly bots: readonly BotRecord[];
  readonly defaultBotId: string | null;
  readonly withFacts: BotFactsSlot;
  readonly workflowCounts: ReadonlyMap<string, number> | null;
  readonly onOpenBotWorkflows: ((botId: string) => void) | undefined;
  readonly canOpenBot: (botId: string) => boolean;
  readonly onOpenBot: (botId: string) => void;
  readonly focusBotId: string | null;
  readonly archive: BotArchiveControls | undefined;
  /** The archived Bots: an Unarchive column, no Workflows counts. */
  readonly archivedView?: boolean;
  /** Whether the host read how each Bot starts; without it, no column. */
  readonly showStartsWhen: boolean;
  /** Changes with every request to show `focusBotId` (see `BotsListPage`). */
  readonly focusRequest?: number;
  readonly testId: string;
  /** CAN-10683: a Bot of an organization the person left. */
  readonly unavailable?: (bot: BotRecord) => boolean;
}): JSX.Element | null {
  if (bots.length === 0) return null;
  return (
    <DataTableFrame
      appearance="plain"
      layout="fixed"
      breakpoints="container"
      testId={testId}
    >
      <DataTableHead>
        <DataTableHeaderCell width="38%">
          {BOTS_TABLE_COPY.bot}
        </DataTableHeaderCell>
        {showStartsWhen ? (
          <DataTableHeaderCell width="26%">
            {BOTS_TABLE_COPY.startsWhen}
          </DataTableHeaderCell>
        ) : null}
        <DataTableHeaderCell>{BOTS_TABLE_COPY.worksIn}</DataTableHeaderCell>
        <DataTableHeaderCell width="6.5rem" showFrom="md">
          {BOTS_TABLE_COPY.workflows}
        </DataTableHeaderCell>
        {archivedView ? (
          <DataTableHeaderCell width="7.5rem" align="right" labelHidden>
            {BOTS_COPY.unarchive}
          </DataTableHeaderCell>
        ) : null}
      </DataTableHead>
      <DataTableBody>
        {bots.map((bot) => {
          const isDefault = bot.botId === defaultBotId;
          // An archiving or archived Bot runs no workflows (BOTS-56).
          const workflows =
            bot.archive === undefined
              ? (workflowCounts?.get(bot.botId) ?? 0)
              : 0;
          return (
            <Fragment key={bot.botId}>
              {withFacts(bot, isDefault, (facts) => (
                <BotsTableRow
                  bot={bot}
                  isDefault={isDefault}
                  unavailable={unavailable?.(bot) === true}
                  facts={facts}
                  workflows={workflows}
                  onOpenWorkflows={
                    onOpenBotWorkflows === undefined
                      ? undefined
                      : (): void => onOpenBotWorkflows(bot.botId)
                  }
                  canOpen={canOpenBot(bot.botId)}
                  onOpen={(): void => onOpenBot(bot.botId)}
                  focused={focusBotId === bot.botId}
                  archive={archive}
                  archivedView={archivedView}
                  showStartsWhen={showStartsWhen}
                  focusRequest={focusRequest}
                />
              ))}
            </Fragment>
          );
        })}
      </DataTableBody>
    </DataTableFrame>
  );
}
