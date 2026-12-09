'use client';

import { useEffect, useId, useMemo, useRef, useState, type JSX } from 'react';
import type { BotsSnapshot } from '@canopy/app-core';
import {
  BOT_STARTER_TEMPLATES,
  type BotStarterTemplateId,
} from '@canopy/app-core/bots';
import {
  canArchiveBot,
  deriveBotsList,
  type BotArchiveControls,
  type BotArchiveNote,
} from '@canopy/app-state/bots';
import type { BotRecord } from '@canopy/protocol/canopy-core/core';
import {
  Badge,
  BotGlyph,
  Button,
  EmptyState,
  Heading,
  ListRowStatic,
  Notice,
  PageHeader,
  PageSearchControls,
  PageSearchField,
  PageSearchFilters,
  PageSearchRow,
  SearchEmptyState,
  Stack,
  pageFilter,
} from '@canopy/ui-shared/components';
import { REPLAY_MASK_CLASS } from '@canopy/ui-shared/lib/replay-privacy';
import {
  BotArchiveDialog,
  type BotArchiveStopSharing,
} from './BotArchiveDialog';
import { botsWriteFailureCopy } from './bot-sidebar-menus';
import { BOTS_COPY, NEW_BOT_COPY } from './bots-copy';

/** A project the Bots list can show as a pin chip and filter by. */
export interface BotsListProject {
  readonly id: string;
  readonly name: string;
}

export interface BotsListPageProps {
  readonly snapshot: BotsSnapshot;
  /**
   * The projects in the current context (decision D7): the project filter
   * offers them, and a Bot's pin chips name only these.
   */
  readonly projects: readonly BotsListProject[];
  /** Opens a Bot. Omitted for a Bot `canOpenBot` refuses. */
  readonly onOpenBot: (botId: string) => void;
  /** Whether a Bot opens from this list yet; the row's Open is absent if not. */
  readonly canOpenBot: (botId: string) => boolean;
  /** A Bot to scroll to and mark, as when its sidebar row opened the list. */
  readonly focusBotId?: string | null;
  /**
   * Archive and Unarchive (BOTS-56). Omitted, or not `available`, the list
   * offers neither; archived Bots still show in their own section.
   */
  readonly archive?: BotArchiveControls;
  /** CAN-9525: the archive's "stop sharing too" choice for a shared Bot. */
  readonly archiveStopSharing?: BotArchiveStopSharing;
  /**
   * How many workflows run in each Bot (BOTS-15), by Bot ID, from the
   * host's workflows-by-Bot feed. Omitted or `null`, no row shows a count.
   */
  readonly workflowCounts?: ReadonlyMap<string, number> | null;
  /**
   * Opens the Library filtered to a Bot. Given, a row's count is a button
   * that calls it; omitted, the count is plain text.
   */
  readonly onOpenBotWorkflows?: (botId: string) => void;
  /**
   * New Bot (BOTS-26): the header's primary action, and in the first-run
   * state New Bot plus the two starter templates (D8), which prefill the
   * form. Omitted where the host offers no New Bot.
   */
  readonly onNewBot?: (templateId: BotStarterTemplateId | null) => void;
}

/** Pin chips shown before "+N". */
const PIN_CHIP_CAP = 3;

function BotsListRow({
  bot,
  isDefault,
  projects,
  focused,
  canOpen,
  onOpenBot,
  archive,
  workflowCount,
  onOpenWorkflows,
}: {
  readonly bot: BotRecord;
  readonly isDefault: boolean;
  readonly projects: ReadonlyMap<string, BotsListProject>;
  readonly focused: boolean;
  readonly canOpen: boolean;
  readonly onOpenBot: (botId: string) => void;
  readonly archive: BotArchiveControls | undefined;
  readonly workflowCount: number;
  readonly onOpenWorkflows: ((botId: string) => void) | undefined;
}): JSX.Element {
  const ref = useRef<HTMLLIElement>(null);
  // Open's accessible name is "Open <name>", read from the masked name and
  // the button's own text, so no attribute carries the Bot name (replay and
  // click autocapture record attributes as is).
  const nameId = useId();
  const openId = useId();
  const archiveId = useId();
  const workflowsId = useId();
  const archived = bot.archive?.state === 'archived';
  const archiving = bot.archive?.state === 'archiving';
  const offerArchive = archive?.available === true && canArchiveBot(bot);
  const offerUnarchive = archive?.available === true && archived;
  useEffect(() => {
    if (focused) ref.current?.scrollIntoView?.({ block: 'nearest' });
  }, [focused]);
  const pinned = bot.pins.flatMap((pin) => {
    const project = projects.get(pin.projectId);
    return project === undefined ? [] : [project];
  });
  const extra = pinned.length - PIN_CHIP_CAP;
  // An archiving or archived Bot runs no workflows (BOTS-56).
  const workflows =
    workflowCount > 0 && bot.archive === undefined
      ? BOTS_COPY.workflowCount(workflowCount)
      : null;
  const workflowsLink = workflows !== null && onOpenWorkflows !== undefined;
  return (
    <li ref={ref} className="min-w-0">
      <ListRowStatic
        size="lg"
        selected={focused}
        aria-current={focused ? 'true' : undefined}
        data-testid={`bots-list-row-${bot.botId}`}
        data-focused={focused ? 'true' : undefined}
        icon={<BotGlyph value={bot.glyph} size="md" />}
        description={
          bot.description !== null ? (
            <span className={REPLAY_MASK_CLASS}>{bot.description}</span>
          ) : undefined
        }
        trailing={
          pinned.length > 0 ||
          isDefault ||
          archiving ||
          (workflows !== null && !workflowsLink) ? (
            <span
              className="flex min-w-0 items-center gap-1"
              data-testid={`bots-list-row-${bot.botId}-pins`}
            >
              {isDefault && (
                <Badge size="compact" data-testid="bots-list-default-badge">
                  {BOTS_COPY.defaultBadge}
                </Badge>
              )}
              {archiving && (
                <Badge
                  size="compact"
                  data-testid={`bots-list-row-${bot.botId}-archiving`}
                >
                  {BOTS_COPY.archivingBadge}
                </Badge>
              )}
              {pinned.slice(0, PIN_CHIP_CAP).map((project) => (
                <Badge key={project.id} size="compact">
                  <span className={REPLAY_MASK_CLASS}>{project.name}</span>
                </Badge>
              ))}
              {extra > 0 && (
                <Badge size="compact">{BOTS_COPY.morePins(extra)}</Badge>
              )}
              {workflows !== null && !workflowsLink && (
                <span
                  className="text-s fg-secondary"
                  data-testid={`bots-list-row-${bot.botId}-workflows`}
                >
                  {workflows}
                </span>
              )}
            </span>
          ) : undefined
        }
        actionsReveal={false}
        actions={
          canOpen || offerArchive || offerUnarchive || workflowsLink ? (
            <span className="flex items-center gap-1">
              {workflowsLink && (
                <Button
                  type="button"
                  variant="ghost"
                  size="compact"
                  id={workflowsId}
                  aria-labelledby={`${workflowsId} ${nameId}`}
                  onClick={(): void => onOpenWorkflows(bot.botId)}
                  data-testid={`bots-list-row-${bot.botId}-workflows`}
                >
                  {workflows}
                </Button>
              )}
              {offerArchive && (
                <Button
                  type="button"
                  variant="ghost"
                  size="compact"
                  id={archiveId}
                  aria-labelledby={`${archiveId} ${nameId}`}
                  disabled={archive.view?.phase === 'running'}
                  onClick={(): void => archive.request(bot)}
                  data-testid={`bots-list-row-${bot.botId}-archive`}
                >
                  {BOTS_COPY.archive}
                </Button>
              )}
              {offerUnarchive && (
                <Button
                  type="button"
                  variant="secondary"
                  size="compact"
                  id={archiveId}
                  aria-labelledby={`${archiveId} ${nameId}`}
                  disabled={archive.unarchivingBotIds.has(bot.botId)}
                  onClick={(): void => archive.unarchive(bot)}
                  data-testid={`bots-list-row-${bot.botId}-unarchive`}
                >
                  {BOTS_COPY.unarchive}
                </Button>
              )}
              {canOpen && !archived && (
                <Button
                  type="button"
                  variant="secondary"
                  size="compact"
                  id={openId}
                  aria-labelledby={`${openId} ${nameId}`}
                  onClick={(): void => onOpenBot(bot.botId)}
                  data-testid={`bots-list-row-${bot.botId}-open`}
                >
                  {BOTS_COPY.open}
                </Button>
              )}
            </span>
          ) : undefined
        }
      >
        <span id={nameId} className={REPLAY_MASK_CLASS}>
          {bot.name}
        </span>
      </ListRowStatic>
    </li>
  );
}

function BotsListSection({
  title,
  testId,
  bots,
  ...row
}: {
  readonly title: string;
  readonly testId: string;
  readonly bots: readonly BotRecord[];
  readonly isDefault: boolean;
  readonly projects: ReadonlyMap<string, BotsListProject>;
  readonly focusBotId: string | null;
  readonly canOpenBot: (botId: string) => boolean;
  readonly onOpenBot: (botId: string) => void;
  readonly archive: BotArchiveControls | undefined;
  readonly workflowCounts: ReadonlyMap<string, number> | null;
  readonly onOpenBotWorkflows: ((botId: string) => void) | undefined;
}): JSX.Element | null {
  if (bots.length === 0) return null;
  return (
    <section className="flex flex-col gap-1" data-testid={testId}>
      <Heading level={2} variant="label">
        {title}
      </Heading>
      <ul className="flex flex-col gap-px">
        {bots.map((bot) => (
          <BotsListRow
            key={bot.botId}
            bot={bot}
            isDefault={row.isDefault}
            projects={row.projects}
            focused={row.focusBotId === bot.botId}
            canOpen={row.canOpenBot(bot.botId)}
            onOpenBot={row.onOpenBot}
            archive={row.archive}
            workflowCount={row.workflowCounts?.get(bot.botId) ?? 0}
            onOpenWorkflows={row.onOpenBotWorkflows}
          />
        ))}
      </ul>
    </section>
  );
}

/**
 * The Bots list page (BOTS-08): Default, Global and Pinned to projects, a
 * search on name and description, a project filter, and a first-run state
 * while only the default Bot exists. New Bot opens the host's New Bot
 * dialog (BOTS-26); changing and deleting Bots come with Bot settings.
 */
export function BotsListPage({
  snapshot,
  projects,
  onOpenBot,
  canOpenBot,
  focusBotId = null,
  archive,
  archiveStopSharing,
  workflowCounts = null,
  onOpenBotWorkflows,
  onNewBot,
}: BotsListPageProps): JSX.Element {
  const [query, setQuery] = useState('');
  const [projectId, setProjectId] = useState<string | null>(null);
  const projectById = useMemo(
    () => new Map(projects.map((project) => [project.id, project])),
    [projects],
  );
  const filterProjectId =
    projectId !== null && projectById.has(projectId) ? projectId : null;
  const model = deriveBotsList(snapshot, {
    query,
    projectId: filterProjectId,
  });
  const header = (
    <PageHeader
      title={BOTS_COPY.pageTitle}
      description={BOTS_COPY.pageDescription}
      inset="none"
      actions={
        onNewBot !== undefined && model !== null ? (
          <Button
            variant="primary"
            size="compact"
            onClick={(): void => onNewBot(null)}
            data-testid="bots-list-new"
          >
            {NEW_BOT_COPY.newBot}
          </Button>
        ) : undefined
      }
    />
  );
  if (model === null) {
    return (
      <Stack gap="item" data-testid="bots-list-page">
        {header}
        <Notice data-testid="bots-list-unavailable">
          {BOTS_COPY.pageUnavailable}
        </Notice>
      </Stack>
    );
  }
  const narrowed = query.trim() !== '' || filterProjectId !== null;
  const count =
    (model.defaultBot === null ? 0 : 1) +
    model.global.length +
    model.pinned.length +
    model.archived.length;
  const projectFilter = pageFilter<string>({
    key: 'project',
    title: BOTS_COPY.projectFilterTitle,
    anyLabel: BOTS_COPY.projectFilterAny,
    options: projects.map((project) => ({
      value: project.id,
      label: project.name,
    })),
    selected: filterProjectId === null ? [] : [filterProjectId],
    onToggle: (value): void =>
      setProjectId(filterProjectId === value ? null : value),
    onClear: (): void => setProjectId(null),
    testId: 'bots-list-filter-project',
    // Project names are user-authored: mask the option labels and the
    // trigger, and key option test ids by position, as Workflows does.
    replayPrivacy: { maskClassName: REPLAY_MASK_CLASS },
  });
  const clearFilters = (): void => {
    setQuery('');
    setProjectId(null);
  };
  const shared = {
    projects: projectById,
    focusBotId,
    canOpenBot,
    onOpenBot,
    archive,
    workflowCounts,
    onOpenBotWorkflows,
  };
  return (
    <Stack gap="item" data-testid="bots-list-page">
      {header}
      {archive?.note != null && (
        <BotArchiveNoteNotice note={archive.note} archive={archive} />
      )}
      {model.firstRun && (
        <EmptyState
          testId="bots-list-first-run"
          title={BOTS_COPY.firstRunTitle}
          subtitle={BOTS_COPY.firstRunBody}
          action={
            onNewBot === undefined ? undefined : (
              <div className="flex flex-wrap items-center justify-center gap-2">
                {BOT_STARTER_TEMPLATES.map((template) => (
                  <Button
                    key={template.id}
                    variant="secondary"
                    size="compact"
                    onClick={(): void => onNewBot(template.id)}
                    data-testid={`bots-list-first-run-${template.id}`}
                  >
                    {template.name}
                  </Button>
                ))}
              </div>
            )
          }
        />
      )}
      {!model.firstRun && (
        <PageSearchRow>
          <PageSearchField
            value={query}
            onValueChange={setQuery}
            placeholder={BOTS_COPY.searchPlaceholder}
            aria-label={BOTS_COPY.searchPlaceholder}
            data-testid="bots-list-search"
            count={
              query.trim() === '' ? undefined : BOTS_COPY.resultCount(count)
            }
          />
          {projects.length > 0 && (
            <PageSearchControls>
              <PageSearchFilters
                filters={[projectFilter]}
                onClearAll={(): void => setProjectId(null)}
                testId="bots-list-filter"
              />
            </PageSearchControls>
          )}
        </PageSearchRow>
      )}
      {narrowed && count === 0 ? (
        <SearchEmptyState
          testId="bots-list-no-matches"
          title={BOTS_COPY.noMatches}
          actionLabel={BOTS_COPY.clearFilters}
          onAction={clearFilters}
        />
      ) : (
        <Stack gap="item">
          <BotsListSection
            title={BOTS_COPY.defaultSection}
            testId="bots-list-default"
            bots={model.defaultBot === null ? [] : [model.defaultBot]}
            isDefault
            {...shared}
          />
          <BotsListSection
            title={BOTS_COPY.globalSection}
            testId="bots-list-global"
            bots={model.global}
            isDefault={false}
            {...shared}
          />
          <BotsListSection
            title={BOTS_COPY.pinnedSection}
            testId="bots-list-pinned"
            bots={model.pinned}
            isDefault={false}
            {...shared}
          />
          <BotsListSection
            title={BOTS_COPY.archivedSection}
            testId="bots-list-archived"
            bots={model.archived}
            isDefault={false}
            {...shared}
          />
        </Stack>
      )}
      {archive !== undefined && (
        <BotArchiveDialog
          archive={archive}
          {...(archiveStopSharing === undefined
            ? {}
            : { stopSharing: archiveStopSharing })}
        />
      )}
    </Stack>
  );
}

/** The result of the last archive or unarchive, until dismissed. */
function BotArchiveNoteNotice({
  note,
  archive,
}: {
  readonly note: BotArchiveNote;
  readonly archive: BotArchiveControls;
}): JSX.Element {
  const failed = note.kind === 'unarchive_failed';
  return (
    <Notice
      {...(failed
        ? {
            intent: 'attention' as const,
            announcement: 'assertive' as const,
            title: BOTS_COPY.unarchiveFailedTitle,
          }
        : {})}
      onDismiss={archive.dismissNote}
      dismissLabel={BOTS_COPY.dismissNote}
      data-testid="bots-list-archive-note"
    >
      {note.kind === 'archived'
        ? BOTS_COPY.archivedNote
        : note.kind === 'unarchived'
          ? BOTS_COPY.unarchivedNote
          : (note.message ?? botsWriteFailureCopy(note.reason))}
    </Notice>
  );
}
