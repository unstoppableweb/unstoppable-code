import {
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useState,
  type JSX,
  type ReactNode,
} from 'react';
import { create } from 'zustand';
import type { CoworkWorkEntryMeta } from '@canopy/desktop-shared/types';
import { resolveArchiveRetentionDays } from '@canopy/desktop-shared/lib/archive-retention';
import {
  APP_ADVISOR_BOT_ID,
  APP_ADVISOR_PROJECT_ID,
  BOT_PRIMARY_SCOPE_ID,
  projectIdForBotId,
  type BotId,
} from '@canopy/protocol/chat-targets';
import { reportClientAppError } from '@canopy/desktop-instrumentation/client';
import { CHAT_UNIT_LABEL_PLURAL } from '@canopy/protocol';
import {
  ActivityActionRow,
  SidebarMoreRow,
  WorkEntryRow,
  WorkEntryRowMenuItems,
  type WorkEntryRowMenuContext,
} from '@canopy/ui-shared/components';
import { AgentIcon, ArchiveIcon } from '@canopy/ui-shared/icons/AppIcons';
import { MIGRATE_TO_BOT_COPY } from '@canopy/ui-app/bots';
import {
  ARCHIVE_TOOLTIP,
  SidebarListMemoryContext,
} from '@canopy/ui-app/sidebar';
import { LegacyTaskMigrateMenuItem } from '@/components/bots/LegacyTaskMigrateMenuItem';
import { WorkEntryRemovalConfirmDialog } from '@/components/standalone-chat/WorkEntryRemovalConfirmDialog';
import { useWorkEntryRemovalConfirmation } from '@/components/sidebar/useWorkEntryRemovalConfirmation';
import type { LegacyTask } from '@/components/bots/useLegacyTaskMigration';
import { useStandaloneChatStore } from '@/stores/standaloneChatStore';
import { useAppAdvisorStore } from '@/stores/appAdvisorStore';
import { useChatStore } from '@/stores/chatStore';
import { workEntryAwaitsQuestion } from '@/lib/bots/question-waiting';
import { pollWhileDocumentVisible } from '@/lib/poll-while-document-visible';
import {
  useChatSidebarStore,
  type ChatSidebarWorktree,
} from '@/stores/chatSidebarStore';
import { useCurrentUiStateStore } from '@/stores/currentUiStateStore';

const ENTRY_REFRESH_MS = 1500;
const ARCHIVE_SETTLE_POLL_MS = 500;
const ARCHIVE_SETTLE_LIMIT_MS = 20_000;

const useEntryListRevision = create<{ readonly revision: number }>(() => ({
  revision: 0,
}));

export function useAppAdvisorEntryListRevision(): number {
  return useEntryListRevision((state) => state.revision);
}

export function refreshAppAdvisorSidebarEntries(): void {
  useEntryListRevision.setState((state) => ({
    revision: state.revision + 1,
  }));
}

async function archiveOrchestratorEntry(entryId: string): Promise<void> {
  const projectId = projectIdForBotId(APP_ADVISOR_BOT_ID);
  try {
    await window.api.appAdvisor.ensureWindow({ archiveWorkEntryId: entryId });
    const deadline = Date.now() + ARCHIVE_SETTLE_LIMIT_MS;
    while (Date.now() < deadline) {
      await new Promise<void>((resolve) => {
        window.setTimeout(resolve, ARCHIVE_SETTLE_POLL_MS);
      });
      const { entries } = await window.api.workEntries.list({ projectId });
      if (!entries.some((entry) => entry.id === entryId)) return;
    }
  } catch (error) {
    reportClientAppError(error);
  } finally {
    refreshAppAdvisorSidebarEntries();
  }
}

function entryKeyPrefix(botId: BotId): string {
  return `${projectIdForBotId(botId)}/`;
}

export function isListedAppAdvisorEntry(entry: CoworkWorkEntryMeta): boolean {
  return entry.lastMessageAt !== undefined || entry.hasUserChanges === true;
}

export function orderAppAdvisorEntries(
  entries: readonly CoworkWorkEntryMeta[],
): CoworkWorkEntryMeta[] {
  return [
    ...entries.filter((entry) => entry.pinned === true),
    ...entries.filter((entry) => entry.pinned !== true),
  ];
}

export function useAppAdvisorActiveEntryId(): string | null {
  return useCurrentUiStateStore((s) => {
    const slice = s.slices['appAdvisor.window'];
    if (typeof slice !== 'object' || slice === null || Array.isArray(slice)) {
      return null;
    }
    const id = slice.activeWorkEntryId;
    return typeof id === 'string' ? id : null;
  });
}

function hasUnmirroredUnread(
  entry: CoworkWorkEntryMeta,
  mirror: ChatSidebarWorktree | undefined,
): boolean {
  return (
    entry.unreadChats?.some(
      ({ chatId }) =>
        mirror?.tabs.find((tab) => tab.id === chatId)?.unread === undefined,
    ) === true
  );
}

export function useEntriesSavedUnread(
  entries: readonly CoworkWorkEntryMeta[],
  botId: BotId = APP_ADVISOR_BOT_ID,
): boolean {
  const prefix = entryKeyPrefix(botId);
  return useChatSidebarStore((s) =>
    entries.some((entry) =>
      hasUnmirroredUnread(entry, s.worktrees[`${prefix}${entry.id}`]),
    ),
  );
}

const NO_ENTRIES: readonly CoworkWorkEntryMeta[] = [];

export function useAppAdvisorSidebarEntries(
  docked: boolean,
  botId: BotId = APP_ADVISOR_BOT_ID,
  enabled = true,
  pollUnmirrored = true,
): readonly CoworkWorkEntryMeta[] {
  const prefix = entryKeyPrefix(botId);
  const [listed, setListed] = useState<{
    readonly botId: BotId;
    readonly entries: readonly CoworkWorkEntryMeta[];
    readonly snapshot: string;
  } | null>(null);
  const entries =
    enabled && listed !== null && listed.botId === botId
      ? listed.entries
      : NO_ENTRIES;
  const listRevision = useEntryListRevision((s) => s.revision);
  const pollEntries = useChatSidebarStore(
    (s) =>
      docked ||
      (pollUnmirrored &&
        entries.some((entry) =>
          hasUnmirroredUnread(entry, s.worktrees[`${prefix}${entry.id}`]),
        )),
  );
  const chatsSignature = useChatSidebarStore((s) =>
    Object.keys(s.worktrees)
      .filter((key) => key.startsWith(prefix))
      .sort()
      .map(
        (key) =>
          `${key}:${(s.worktrees[key]?.tabs ?? [])
            .map((tab) => `${tab.status}${tab.unread === true ? '!' : ''}`)
            .join(',')}`,
      )
      .join('|'),
  );

  useEffect(() => {
    if (!enabled) return undefined;
    let cancelled = false;
    let loading = false;
    const load = (): void => {
      if (loading) return;
      loading = true;
      void window.api.workEntries
        .list({ projectId: projectIdForBotId(botId) })
        .then((response): void => {
          if (cancelled) return;
          const next = orderAppAdvisorEntries(
            response.entries.filter(isListedAppAdvisorEntry),
          );
          const snapshot = JSON.stringify(next);
          setListed((previous) =>
            previous?.botId === botId && previous.snapshot === snapshot
              ? previous
              : { botId, entries: next, snapshot },
          );
        })
        .catch((error: unknown) => {
          reportClientAppError(error);
        })
        .finally(() => {
          loading = false;
        });
    };
    load();
    const stopPolling = pollEntries
      ? pollWhileDocumentVisible(load, ENTRY_REFRESH_MS)
      : undefined;
    return (): void => {
      cancelled = true;
      stopPolling?.();
    };
  }, [docked, chatsSignature, pollEntries, botId, listRevision, enabled]);

  return entries;
}

function useEntryStatus(
  botId: BotId,
  entry: CoworkWorkEntryMeta,
): {
  working: boolean;
  unread: boolean;
  questionWaiting: boolean;
} {
  const key = `${entryKeyPrefix(botId)}${entry.id}`;
  const questionWaiting = useChatStore((s) => workEntryAwaitsQuestion(s, key));
  const working = useChatSidebarStore(
    (s) =>
      s.worktrees[key]?.tabs.some((tab) => tab.status === 'streaming') === true,
  );
  const unread = useChatSidebarStore((s) => {
    const mirror = s.worktrees[key];
    return (
      mirror?.tabs.some((tab) => tab.unread === true) === true ||
      hasUnmirroredUnread(entry, mirror)
    );
  });
  return { working, unread, questionWaiting };
}

const MIGRATE_ACTION = {
  label: MIGRATE_TO_BOT_COPY.action,
  icon: AgentIcon,
  testIdSuffix: '-migrate-button',
} as const;

function AppAdvisorSidebarEntryRow({
  botId,
  entry,
  selected,
  archiveOnHover,
  onMigrate,
}: {
  botId: BotId;
  entry: CoworkWorkEntryMeta;
  selected: boolean;
  archiveOnHover: boolean;
  onMigrate?: (task: LegacyTask) => void;
}): JSX.Element {
  const { working, unread, questionWaiting } = useEntryStatus(botId, entry);
  const rowTestId = `sidebar-app-advisor-entry-${entry.id}`;
  const workspaceId = projectIdForBotId(botId);
  const archivable = botId === APP_ADVISOR_BOT_ID;
  const {
    removalDisabledReason,
    confirmingRemoval,
    begin,
    cancel,
    confirm,
    busy,
    blockedReason,
    confirmDisabled,
  } = useWorkEntryRemovalConfirmation({
    workspaceId,
    entryId: entry.id,
    onDelete: archiveOrchestratorEntry,
  });
  const migrate = useMemo(
    () =>
      archivable && onMigrate !== undefined
        ? (): void => onMigrate({ id: entry.id, title: entry.title })
        : undefined,
    [archivable, entry.id, entry.title, onMigrate],
  );
  const renderMenuItems = useCallback(
    (menu: WorkEntryRowMenuContext): ReactNode => (
      <WorkEntryRowMenuItems
        menu={menu}
        afterPin={
          migrate === undefined ? undefined : (
            <LegacyTaskMigrateMenuItem
              menu={menu}
              disabledReason={removalDisabledReason}
              onSelect={migrate}
            />
          )
        }
        onArchive={(): void => begin('archive')}
        archiveTitle={ARCHIVE_TOOLTIP}
        removalDisabledReason={removalDisabledReason}
      />
    ),
    [begin, migrate, removalDisabledReason],
  );
  return (
    <>
      <WorkEntryRow
        title={entry.title}
        testId={rowTestId}
        entryId={entry.id}
        status={entry.status === 'done' ? 'done' : 'active'}
        selected={selected}
        working={working}
        hasPendingQuestion={questionWaiting}
        hasUnread={!selected && unread}
        pinnedToTop={entry.pinned === true}
        removing={busy}
        onOpen={(): void =>
          useAppAdvisorStore
            .getState()
            .openDocked(
              botId === APP_ADVISOR_BOT_ID
                ? { workEntryId: entry.id }
                : { botId, workEntryId: entry.id },
            )
        }
        {...(archivable ? { renderMenuItems, menuLabel: entry.title } : {})}
        {...(archivable && archiveOnHover
          ? {
              hoverActions: 'compact' as const,
              onArchive: (): void => begin('archive'),
              ...(removalDisabledReason === undefined
                ? {}
                : { archiveDisabledReason: removalDisabledReason }),
              ...(migrate === undefined
                ? {}
                : {
                    leadingAction: {
                      ...MIGRATE_ACTION,
                      onSelect: migrate,
                      ...(removalDisabledReason === undefined
                        ? {}
                        : { disabledReason: removalDisabledReason }),
                    },
                  }),
            }
          : {})}
      />
      {archivable && confirmingRemoval !== null && (
        <WorkEntryRemovalConfirmDialog
          projectId={workspaceId}
          entryId={entry.id}
          mode={confirmingRemoval}
          entryTitle={entry.title}
          retentionDays={resolveArchiveRetentionDays('app-advisor', undefined)}
          rowTestId={rowTestId}
          busy={busy}
          blockedReason={blockedReason}
          confirmDisabled={confirmDisabled}
          onCancel={cancel}
          onConfirm={(): void => void confirm()}
        />
      )}
    </>
  );
}

const SHOW_ALL_TEST_ID = 'sidebar-app-advisor-entries-show-all';

export function AppAdvisorSidebarEntries({
  entries,
  docked,
  botId = APP_ADVISOR_BOT_ID,
  maxEntries,
  archiveOnHover = false,
  onMigrate,
}: {
  entries: readonly CoworkWorkEntryMeta[];
  docked: boolean;
  botId?: BotId;
  maxEntries?: number;
  archiveOnHover?: boolean;
  onMigrate?: (task: LegacyTask) => void;
}): JSX.Element | null {
  const activeWorkEntryId = useAppAdvisorActiveEntryId();
  const selectedId = useMemo(
    () => (docked ? activeWorkEntryId : null),
    [docked, activeWorkEntryId],
  );
  const listMemory = useContext(SidebarListMemoryContext);
  const showAllMemoryKey = `bot-chats:${botId}`;
  const [showAll, setShowAll] = useState(
    () => listMemory?.get(showAllMemoryKey) === 1,
  );
  if (entries.length === 0) return null;
  const capped = maxEntries !== undefined && !showAll;
  const shownEntries = capped
    ? entries.filter(
        (entry, index) => index < maxEntries || entry.id === selectedId,
      )
    : entries;
  const hiddenCount = entries.length - shownEntries.length;
  const chatsLabel = CHAT_UNIT_LABEL_PLURAL.toLowerCase();
  return (
    <div
      className="flex flex-col gap-px"
      data-testid="sidebar-app-advisor-entries"
    >
      {shownEntries.map((entry) => (
        <AppAdvisorSidebarEntryRow
          key={entry.id}
          botId={botId}
          entry={entry}
          selected={entry.id === selectedId}
          archiveOnHover={archiveOnHover}
          {...(onMigrate === undefined ? {} : { onMigrate })}
        />
      ))}
      {maxEntries !== undefined && (showAll || hiddenCount > 0) && (
        <SidebarMoreRow
          expanded={showAll}
          onToggle={(): void => {
            listMemory?.set(showAllMemoryKey, showAll ? 0 : 1);
            setShowAll(!showAll);
          }}
          ariaLabel={
            showAll
              ? `Less, show fewer ${chatsLabel}`
              : `More, show all ${entries.length} ${chatsLabel}`
          }
          count={hiddenCount}
          testId={SHOW_ALL_TEST_ID}
          countTestId={`${SHOW_ALL_TEST_ID}-count`}
        />
      )}
    </div>
  );
}

export function useOrchestratorArchive(
  workspaceId: string,
  entryId: string,
): { action: JSX.Element; dialog: JSX.Element | null } | null {
  const entry = useStandaloneChatStore((state) =>
    workspaceId === APP_ADVISOR_PROJECT_ID &&
    entryId !== BOT_PRIMARY_SCOPE_ID &&
    state.activeChatProjectId === workspaceId
      ? state.workEntries.find((item) => item.id === entryId)
      : undefined,
  );
  const removal = useWorkEntryRemovalConfirmation({
    workspaceId,
    entryId,
    onDelete: archiveOrchestratorEntry,
  });
  if (!entry || !isListedAppAdvisorEntry(entry)) return null;
  const testId = 'app-advisor-dock-archive-conversation';
  return {
    action: (
      <ActivityActionRow
        icon={<ArchiveIcon />}
        label="Archive conversation"
        disabled={removal.removalDisabledReason !== undefined || removal.busy}
        title={removal.removalDisabledReason ?? ARCHIVE_TOOLTIP}
        testId={testId}
        onClick={() => removal.begin('archive')}
      />
    ),
    dialog:
      removal.confirmingRemoval === null ? null : (
        <WorkEntryRemovalConfirmDialog
          projectId={workspaceId}
          entryId={entryId}
          mode={removal.confirmingRemoval}
          entryTitle={entry.title}
          retentionDays={resolveArchiveRetentionDays('app-advisor', undefined)}
          rowTestId={testId}
          busy={removal.busy}
          blockedReason={removal.blockedReason}
          confirmDisabled={removal.confirmDisabled}
          onCancel={removal.cancel}
          onConfirm={(): void => void removal.confirm()}
        />
      ),
  };
}
