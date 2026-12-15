/**
 * The Orchestrator's chats under its row in the main sidebar, like a
 * project's chats under the project row. Rows are the shared
 * `WorkEntryRow`; status comes from the read-only chat mirrors this window
 * keeps for the row's spinner and unread marker, with persisted unread state
 * for chats the mirror hasn't reported yet. Choosing a row opens the
 * Orchestrator page docked in this window on that chat; its own page (the
 * single writer for its chats) selects it.
 *
 * Only chats with a message are listed: the Orchestrator page keeps one
 * empty draft entry for its new-chat state (reused, never duplicated), which
 * is not a chat yet. An Orchestrator chat row offers Archive, in its •••
 * menu and on right-click, with the same confirmation as other chat rows
 * (CAN-9018). The Orchestrator page's renderer owns its chats, so the
 * archive runs there (main forwards `archiveWorkEntryId` as an
 * `archive_entry` command): its open chat moves to the next chat or the
 * Primary, and the chat lands in its Archived and deleted list. Pin,
 * rename, delete and groups are not offered here. Under the Bots section a
 * row's hover shows Migrate into a Bot and an Archive button instead of •••
 * (CAN-9556), both disabled with the reason while the chat has live work;
 * the menu, with both, stays on right-click and touch.
 *
 * A custom Bot's row lists its Tasks the same way, from its own workspace,
 * and choosing one opens that Bot on it (CAN-8614).
 */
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
  projectIdForBotId,
  type BotId,
} from '@canopy/protocol/chat-targets';
import { reportClientAppError } from '@canopy/desktop-instrumentation/client';
import { CHAT_UNIT_LABEL_PLURAL } from '@canopy/protocol';
import {
  SidebarMoreRow,
  WorkEntryRow,
  WorkEntryRowMenuItems,
  type WorkEntryRowMenuContext,
} from '@canopy/ui-shared/components';
import { AgentIcon } from '@canopy/ui-shared/icons/AppIcons';
import { MIGRATE_TO_BOT_COPY } from '@canopy/ui-app/bots';
import {
  ARCHIVE_TOOLTIP,
  SidebarListMemoryContext,
} from '@canopy/ui-app/sidebar';
import { LegacyTaskMigrateMenuItem } from '@/components/bots/LegacyTaskMigrateMenuItem';
import { WorkEntryRemovalConfirmDialog } from '@/components/standalone-chat/WorkEntryRemovalConfirmDialog';
import { useWorkEntryRemovalConfirmation } from '@/components/sidebar/useWorkEntryRemovalConfirmation';
import type { LegacyTask } from '@/components/bots/useLegacyTaskMigration';
import { useAppAdvisorStore } from '@/stores/appAdvisorStore';
import { useChatStore } from '@/stores/chatStore';
import { workEntryAwaitsQuestion } from '@/lib/bots/question-waiting';
import {
  useChatSidebarStore,
  type ChatSidebarWorktree,
} from '@/stores/chatSidebarStore';
import { useCurrentUiStateStore } from '@/stores/currentUiStateStore';

const ENTRY_REFRESH_MS = 1500;
/** How often, and how long, an archive asked of the page is awaited. */
const ARCHIVE_SETTLE_POLL_MS = 500;
const ARCHIVE_SETTLE_LIMIT_MS = 20_000;

/**
 * Bumped when an archive asked from this window settled, so the listed
 * chats reload at once rather than on the next mirror change.
 */
const useEntryListRevision = create<{ readonly revision: number }>(() => ({
  revision: 0,
}));

/** The listed chats' reload count: it moves each time they reload. */
export function useAppAdvisorEntryListRevision(): number {
  return useEntryListRevision((state) => state.revision);
}

/** Reloads the listed chats now, as after a migration main archived. */
export function refreshAppAdvisorSidebarEntries(): void {
  useEntryListRevision.setState((state) => ({
    revision: state.revision + 1,
  }));
}

/**
 * Archives an Orchestrator chat in the Orchestrator page's renderer, the
 * single writer of its chats (CAN-9018). Main checks the chat is listed
 * and hands the page an `archive_entry` command, starting the page hidden
 * when it has not started. Settles once the chat left the list, or after
 * a bounded wait when the archive failed there (the page reports it);
 * failures are reported, never thrown, as the confirmation expects.
 */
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

/** The chat mirror key prefix of a Bot's entries. */
function entryKeyPrefix(botId: BotId): string {
  return `${projectIdForBotId(botId)}/`;
}

/** A chat: it has a message, or the person changed it (renamed, pinned). */
function isListedEntry(entry: CoworkWorkEntryMeta): boolean {
  return entry.lastMessageAt !== undefined || entry.hasUserChanges === true;
}

/** Pinned entries first, each group in registry order. */
function orderEntries(
  entries: readonly CoworkWorkEntryMeta[],
): CoworkWorkEntryMeta[] {
  return [
    ...entries.filter((entry) => entry.pinned === true),
    ...entries.filter((entry) => entry.pinned !== true),
  ];
}

/** The Orchestrator's active Work Entry, as its page last reported it. */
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

/**
 * A Bot's listed chats: the Orchestrator's by default, or a custom Bot's
 * Tasks from its own workspace (CAN-8614).
 */
export function useAppAdvisorSidebarEntries(
  docked: boolean,
  botId: BotId = APP_ADVISOR_BOT_ID,
): readonly CoworkWorkEntryMeta[] {
  const prefix = entryKeyPrefix(botId);
  const [entries, setEntries] = useState<CoworkWorkEntryMeta[]>([]);
  const listRevision = useEntryListRevision((s) => s.revision);
  // A read in the separate Orchestrator window can change the list summary
  // without changing any of this window's mirror tabs.
  const pollEntries = useChatSidebarStore(
    (s) =>
      docked ||
      entries.some((entry) =>
        hasUnmirroredUnread(entry, s.worktrees[`${prefix}${entry.id}`]),
      ),
  );
  // Changes when an Orchestrator chat is added, starts or stops, or turns
  // unread: the moments its list can change while its page is elsewhere.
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
    let cancelled = false;
    let loading = false;
    const load = (): void => {
      if (loading) return;
      loading = true;
      void window.api.workEntries
        .list({ projectId: projectIdForBotId(botId) })
        .then((response): void => {
          if (!cancelled) {
            setEntries(orderEntries(response.entries.filter(isListedEntry)));
          }
        })
        .catch((error: unknown) => {
          reportClientAppError(error);
        })
        .finally(() => {
          loading = false;
        });
    };
    load();
    const timer = pollEntries
      ? window.setInterval(load, ENTRY_REFRESH_MS)
      : undefined;
    return (): void => {
      cancelled = true;
      if (timer !== undefined) window.clearInterval(timer);
    };
  }, [docked, chatsSignature, pollEntries, botId, listRevision]);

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
  // A question asked from one of its chats (CAN-9517).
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
  // Archive is offered on the Orchestrator's chats only; a custom Bot's
  // Tasks keep their own page's actions.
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
  // Migrate is offered on the Orchestrator's chats under the Bots section.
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
          // Archive keeps the chat until it is deleted; no retention applies.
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
  /** This Bot's page shows in this window: its chat is selected. */
  docked: boolean;
  /** The Bot whose chats these are; the Orchestrator by default. */
  botId?: BotId;
  /**
   * Caps the list, the rest behind a More / Less row, as the Chats section
   * does (CAN-9031). The open chat past the cap keeps its row. Uncapped
   * when omitted.
   */
  maxEntries?: number;
  /**
   * Hover shows Archive instead of ••• on the Orchestrator's chats, as the
   * Bots section does (CAN-9556). Unset, rows keep their ••• on hover.
   */
  archiveOnHover?: boolean;
  /**
   * Offers Migrate into a Bot on the Orchestrator's chats, in the menu and,
   * with `archiveOnHover`, on hover (CAN-9556). Unset, it is not offered.
   */
  onMigrate?: (task: LegacyTask) => void;
}): JSX.Element | null {
  const activeWorkEntryId = useAppAdvisorActiveEntryId();
  const selectedId = useMemo(
    () => (docked ? activeWorkEntryId : null),
    [docked, activeWorkEntryId],
  );
  // Remembered for the session where the host keeps sidebar list memory,
  // like the Chats section's Show all.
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
          // The name starts with the visible label (Label in Name).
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
