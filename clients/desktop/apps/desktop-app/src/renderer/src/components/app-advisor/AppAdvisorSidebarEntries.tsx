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
 * is not a chat yet. Pin, rename, archive and delete stay in the
 * Orchestrator's separate window for now (see
 * docs/planning/2026-11-09-orchestrator-normal-chat-layout).
 *
 * A custom Bot's row lists its Tasks the same way, from its own workspace,
 * and choosing one opens that Bot on it (CAN-8614).
 */
import { useEffect, useMemo, useState, type JSX } from 'react';
import type { CoworkWorkEntryMeta } from '@canopy/desktop-shared/types';
import {
  APP_ADVISOR_BOT_ID,
  projectIdForBotId,
  type BotId,
} from '@canopy/protocol/chat-targets';
import { reportClientAppError } from '@canopy/desktop-instrumentation/client';
import { WorkEntryRow } from '@canopy/ui-shared/components';
import { useAppAdvisorStore } from '@/stores/appAdvisorStore';
import {
  useChatSidebarStore,
  type ChatSidebarWorktree,
} from '@/stores/chatSidebarStore';
import { useCurrentUiStateStore } from '@/stores/currentUiStateStore';

const ENTRY_REFRESH_MS = 1500;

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
  enabled: boolean,
  docked: boolean,
  botId: BotId = APP_ADVISOR_BOT_ID,
): readonly CoworkWorkEntryMeta[] {
  const prefix = entryKeyPrefix(botId);
  const [entries, setEntries] = useState<CoworkWorkEntryMeta[]>([]);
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
    // Only the Orchestrator page experiment lists them.
    if (!enabled) {
      setEntries([]);
      return undefined;
    }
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
  }, [enabled, docked, chatsSignature, pollEntries, botId]);

  return entries;
}

function useEntryStatus(
  botId: BotId,
  entry: CoworkWorkEntryMeta,
): {
  working: boolean;
  unread: boolean;
} {
  const key = `${entryKeyPrefix(botId)}${entry.id}`;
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
  return { working, unread };
}

function AppAdvisorSidebarEntryRow({
  botId,
  entry,
  selected,
}: {
  botId: BotId;
  entry: CoworkWorkEntryMeta;
  selected: boolean;
}): JSX.Element {
  const { working, unread } = useEntryStatus(botId, entry);
  return (
    <WorkEntryRow
      title={entry.title}
      testId={`sidebar-app-advisor-entry-${entry.id}`}
      entryId={entry.id}
      status={entry.status === 'done' ? 'done' : 'active'}
      selected={selected}
      working={working}
      hasUnread={!selected && unread}
      pinnedToTop={entry.pinned === true}
      onOpen={(): void =>
        useAppAdvisorStore
          .getState()
          .openDocked(
            botId === APP_ADVISOR_BOT_ID
              ? { workEntryId: entry.id }
              : { botId, workEntryId: entry.id },
          )
      }
    />
  );
}

export function AppAdvisorSidebarEntries({
  entries,
  docked,
  botId = APP_ADVISOR_BOT_ID,
}: {
  entries: readonly CoworkWorkEntryMeta[];
  /** This Bot's page shows in this window: its chat is selected. */
  docked: boolean;
  /** The Bot whose chats these are; the Orchestrator by default. */
  botId?: BotId;
}): JSX.Element | null {
  const activeWorkEntryId = useAppAdvisorActiveEntryId();
  const selectedId = useMemo(
    () => (docked ? activeWorkEntryId : null),
    [docked, activeWorkEntryId],
  );
  if (entries.length === 0) return null;
  return (
    <div
      className="flex flex-col gap-px"
      data-testid="sidebar-app-advisor-entries"
    >
      {entries.map((entry) => (
        <AppAdvisorSidebarEntryRow
          key={entry.id}
          botId={botId}
          entry={entry}
          selected={entry.id === selectedId}
        />
      ))}
    </div>
  );
}

/**
 * A custom Bot's Tasks under its sidebar row, listed and opened the way the
 * Orchestrator's chats are (CAN-8614). `docked`: this Bot's page shows in
 * this window.
 */
export function BotSidebarEntries({
  botId,
  docked,
}: {
  botId: BotId;
  docked: boolean;
}): JSX.Element | null {
  const entries = useAppAdvisorSidebarEntries(true, docked, botId);
  return (
    <AppAdvisorSidebarEntries entries={entries} docked={docked} botId={botId} />
  );
}
