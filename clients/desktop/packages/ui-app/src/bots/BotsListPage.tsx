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

export interface BotsListProject {
  readonly id: string;
  readonly name: string;
}

export interface BotsListPageProps {
  readonly snapshot: BotsSnapshot;
  readonly projects: readonly BotsListProject[];
  readonly onOpenBot: (botId: string) => void;
  readonly canOpenBot: (botId: string) => boolean;
  readonly focusBotId?: string | null;
  readonly focusRequest?: number;
  readonly archive?: BotArchiveControls;
  readonly archiveStopSharing?: BotArchiveStopSharing;
  readonly workflowCounts?: ReadonlyMap<string, number> | null;
  readonly onOpenBotWorkflows?: (botId: string) => void;
  readonly onNewBot?: () => void;
  readonly templates?: readonly BotTemplate[];
  readonly onPickTemplate?: (templateId: BotTemplateId) => void;
  readonly withFacts?: BotFactsSlot;
  readonly active?: boolean;
  readonly scope?: BotsScopeFilter;
  readonly headingInset?: 'page' | 'none';
}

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
  headingInset,
}: BotsListPageProps): JSX.Element {
  const [query, setQuery] = useState('');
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
      inset={headingInset}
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
          headingInset={headingInset}
        />
        {archiveDialog}
      </Stack>
    );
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
          headingInset={headingInset}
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
        <span className={REPLAY_MASK_CLASS}>{note.message}</span>
      ) : (
        botsWriteFailureCopy(note.reason)
      )}
    </Notice>
  );
}
