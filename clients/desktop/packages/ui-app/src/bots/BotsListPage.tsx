'use client';

import { useCallback, useMemo, useRef, useState, type JSX } from 'react';
import type { BotsSnapshot } from '@canopy/app-core';
import {
  deriveBotsArchived,
  deriveBotsList,
  type BotArchiveControls,
  type BotArchiveNote,
  type BotsScopeFilter,
} from '@canopy/app-state/bots';
import type {
  BotTemplate,
  BotTemplateId,
} from '@canopy/protocol/bots/bot-templates';
import {
  Button,
  Menu,
  MenuItem,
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
import { SplitButton } from '@canopy/ui-shared/primitives/SplitButton';
import {
  BotArchiveDialog,
  type BotArchiveStopSharing,
} from './BotArchiveDialog';
import { botsWriteFailureCopy } from './bot-sidebar-menus';
import {
  BOT_TEMPLATE_GALLERY_COPY,
  BotTemplatesView,
  BotsSubviewHeader,
} from './BotTemplateGallery';
import { NOTHING_STARTS_BOT } from './bot-starts-when';
import { BotsTable, type BotFactsSlot } from './BotsTable';
import { BOTS_COPY, NEW_BOT_COPY } from './bots-copy';

/** A project the Bots list can name where a Bot works and filter by. */
export interface BotsListProject {
  readonly id: string;
  readonly name: string;
}

export interface BotsListPageProps {
  readonly snapshot: BotsSnapshot;
  /**
   * The projects in the current context (decision D7): the project filter
   * offers them, and without the host's facts a row names only these.
   */
  readonly projects: readonly BotsListProject[];
  /** Opens a Bot. Omitted for a Bot `canOpenBot` refuses. */
  readonly onOpenBot: (botId: string) => void;
  /** Whether a Bot opens from this list yet; its row isn't a target if not. */
  readonly canOpenBot: (botId: string) => boolean;
  /** A Bot to scroll to and mark, as when its sidebar row opened the list. */
  readonly focusBotId?: string | null;
  /**
   * Changes with every request to show `focusBotId` (a sidebar row's focus
   * or Archive), a repeat for the same Bot included. Each one brings the
   * list back; without it, only a new `focusBotId` does.
   */
  readonly focusRequest?: number;
  /**
   * Unarchive in the Archived Bots view, and the confirm for an Archive a
   * sidebar row asked for (BOTS-56). Omitted, or not `available`, neither
   * shows; archived Bots still list in their view.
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
   * New Bot (BOTS-26): the header's primary action, which opens the host's
   * New Bot setup. Omitted where the host offers no New Bot.
   */
  readonly onNewBot?: () => void;
  /**
   * The templates this host offers and what picking one does (opens New
   * Bot with it chosen). Omitted, the page shows no templates.
   */
  readonly templates?: readonly BotTemplate[];
  readonly onPickTemplate?: (templateId: BotTemplateId) => void;
  /**
   * A Bot's setup facts from the host's reads of that Bot (how it starts,
   * where it works), handed to its table row. Omitted, a row shows what the
   * registry alone says, and the table has no Starts when column.
   */
  readonly withFacts?: BotFactsSlot;
  /**
   * False while the host keeps the page mounted but hidden (under another
   * page): the in-page views' Escape is off.
   */
  readonly active?: boolean;
  /**
   * CAN-10683: only the Bots listed in the selected Personal/organization
   * context, archived ones included, with an organization the person left
   * marked Unavailable. Omitted, every Bot is listed.
   */
  readonly scope?: BotsScopeFilter;
}

/** The New Bot split button: blank setup, plus its menu's other ways in. */
function NewBotButton({
  onNewBot,
  items,
}: {
  readonly onNewBot: () => void;
  readonly items: readonly {
    readonly id: string;
    readonly label: string;
    readonly onSelect: () => void;
  }[];
}): JSX.Element {
  const [open, setOpen] = useState(false);
  const menuRef = useRef<HTMLButtonElement>(null);
  if (items.length === 0)
    return (
      <Button
        variant="primary"
        size="compact"
        onClick={(): void => onNewBot()}
        data-testid="bots-list-new"
      >
        {NEW_BOT_COPY.newBot}
      </Button>
    );
  return (
    <>
      <SplitButton
        ref={menuRef}
        variant="primary"
        size="sm"
        onClick={(): void => onNewBot()}
        menuLabel={BOTS_COPY.newBotMore}
        menuOpen={open}
        onMenuToggle={(): void => setOpen((value) => !value)}
        data-testid="bots-list-new"
      >
        {NEW_BOT_COPY.newBot}
      </SplitButton>
      <Menu
        id="bots-list-new-menu"
        open={open}
        onOpenChange={setOpen}
        anchorRef={menuRef}
        placement="bottom-right"
        aria-label={BOTS_COPY.newBotMore}
        data-testid="bots-list-new-menu"
        className="min-w-44"
      >
        {items.map((item) => (
          <MenuItem
            key={item.id}
            data-testid={`bots-list-new-${item.id}`}
            onClick={(): void => {
              setOpen(false);
              item.onSelect();
            }}
          >
            {item.label}
          </MenuItem>
        ))}
      </Menu>
    </>
  );
}

/**
 * The Bots list page (BOTS-08): every active Bot in one table, a search on
 * name and description and a project filter. New Bot opens the host's New
 * Bot setup (BOTS-26); its menu opens the Templates and Archived Bots views
 * inside the page, each with "← Bots" and Escape back to the list.
 * Changing and deleting Bots come with Bot settings.
 */
export function BotsListPage({
  snapshot,
  projects,
  onOpenBot,
  canOpenBot,
  focusBotId = null,
  focusRequest,
  archive,
  archiveStopSharing,
  workflowCounts = null,
  onOpenBotWorkflows,
  onNewBot,
  templates,
  onPickTemplate,
  withFacts,
  active = true,
  scope,
}: BotsListPageProps): JSX.Element {
  const [query, setQuery] = useState('');
  // A view inside the page. The host keeps the page mounted under the New
  // Bot setup, so after a template pick the setup's Back returns to the
  // Templates view.
  const [view, setView] = useState<'list' | 'templates' | 'archived'>('list');
  const backToList = useCallback((): void => setView('list'), []);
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
    ...(scope === undefined ? {} : { inScope: scope.shows }),
  });
  // Each request to show a Bot (a sidebar row's focus or Archive) brings the
  // list back, without a filter that hides it.
  const request = `${String(focusRequest ?? 0)}:${focusBotId ?? ''}`;
  const [seenRequest, setSeenRequest] = useState(request);
  if (request !== seenRequest) {
    setSeenRequest(request);
    if (focusBotId !== null) {
      setView('list');
      const shown =
        model === null ||
        model.defaultBot?.botId === focusBotId ||
        model.global.some((bot) => bot.botId === focusBotId) ||
        model.pinned.some((bot) => bot.botId === focusBotId);
      if (!shown) {
        setQuery('');
        setProjectId(null);
      }
    }
  }
  // Every archived Bot, whatever the search: the Archived view has no
  // search of its own.
  const archived =
    scope === undefined
      ? deriveBotsArchived(snapshot)
      : deriveBotsArchived(snapshot).filter(scope.shows);
  const offerTemplates =
    templates !== undefined &&
    templates.length > 0 &&
    onPickTemplate !== undefined;
  const openArchived = (): void => setView('archived');
  const header = (
    <PageHeader
      title={BOTS_COPY.pageTitle}
      description={BOTS_COPY.pageDescription}
      inset="none"
      actions={
        model === null ? undefined : onNewBot !== undefined ? (
          <NewBotButton
            onNewBot={onNewBot}
            items={[
              ...(offerTemplates
                ? [
                    {
                      id: 'from-template',
                      label: BOTS_COPY.newFromTemplate,
                      onSelect: (): void => setView('templates'),
                    },
                  ]
                : []),
              ...(archived.length > 0
                ? [
                    {
                      id: 'archived',
                      label: BOTS_COPY.archivedBots,
                      onSelect: openArchived,
                    },
                  ]
                : []),
            ]}
          />
        ) : archived.length > 0 ? (
          // A host without New Bot (the web) still reaches archived Bots.
          <Button
            variant="secondary"
            size="compact"
            onClick={openArchived}
            data-testid="bots-list-archived-open"
          >
            {BOTS_COPY.archivedBots}
          </Button>
        ) : undefined
      }
    />
  );
  // A sidebar row's Archive asks here whatever the view shows.
  const archiveDialog =
    archive === undefined ? null : (
      <BotArchiveDialog
        archive={archive}
        {...(archiveStopSharing === undefined
          ? {}
          : { stopSharing: archiveStopSharing })}
      />
    );
  const archiveNote =
    archive?.note == null ? null : (
      <BotArchiveNoteNotice note={archive.note} archive={archive} />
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
  if (view === 'templates' && offerTemplates)
    return (
      <Stack gap="item" data-testid="bots-list-page">
        <BotTemplatesView
          templates={templates}
          onPick={onPickTemplate}
          onBack={backToList}
          backLabel={BOT_TEMPLATE_GALLERY_COPY.backToBots}
          active={active}
        />
        {archiveDialog}
      </Stack>
    );
  // What the registry alone says: where a Bot works, from its pins.
  const registryFacts: BotFactsSlot = (bot, isDefault, render) => {
    const names = bot.pins.flatMap((pin) => {
      const name = projectById.get(pin.projectId)?.name;
      return name === undefined ? [] : [name];
    });
    return render({
      isDefault,
      pinCount: bot.pins.length,
      pinNames: names.length === bot.pins.length ? names : null,
      startsWhen: NOTHING_STARTS_BOT,
      triggersTab: false,
    });
  };
  const table = {
    workflowCounts,
    onOpenBotWorkflows,
    canOpenBot,
    onOpenBot,
    focusBotId,
    focusRequest,
    archive,
    ...(scope === undefined ? {} : { unavailable: scope.unavailable }),
  };
  if (view === 'archived')
    return (
      <Stack gap="section" data-testid="bots-list-page">
        <BotsSubviewHeader
          title={BOTS_COPY.archivedBots}
          backLabel={BOT_TEMPLATE_GALLERY_COPY.backToBots}
          onBack={backToList}
          testId="bots-list-archived-back"
          active={active}
        />
        {archiveNote}
        {archived.length === 0 ? (
          <p
            className="text-s fg-tertiary"
            data-testid="bots-list-archived-none"
          >
            {BOTS_COPY.noArchivedBots}
          </p>
        ) : (
          // An archived Bot starts on nothing, so no Starts when.
          <BotsTable
            {...table}
            testId="bots-list-archived"
            bots={archived}
            defaultBotId={null}
            withFacts={registryFacts}
            showStartsWhen={false}
            archivedView
          />
        )}
        {archiveDialog}
      </Stack>
    );
  const narrowed = query.trim() !== '' || filterProjectId !== null;
  const count =
    (model.defaultBot === null ? 0 : 1) +
    model.global.length +
    model.pinned.length;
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
  return (
    <Stack gap="item" data-testid="bots-list-page">
      {header}
      {archiveNote}
      <Stack gap="section">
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
          <BotsTable
            {...table}
            testId="bots-list-bots"
            bots={[
              ...(model.defaultBot === null ? [] : [model.defaultBot]),
              ...model.global,
              ...model.pinned,
            ]}
            defaultBotId={model.defaultBot?.botId ?? null}
            withFacts={withFacts ?? registryFacts}
            showStartsWhen={withFacts !== undefined}
          />
        )}
      </Stack>
      {archiveDialog}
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
      {note.kind === 'archived' ? (
        BOTS_COPY.archivedNote
      ) : note.kind === 'unarchived' ? (
        BOTS_COPY.unarchivedNote
      ) : note.message !== null ? (
        // Main's sentence may name the Bot.
        <span className={REPLAY_MASK_CLASS}>{note.message}</span>
      ) : (
        botsWriteFailureCopy(note.reason)
      )}
    </Notice>
  );
}
