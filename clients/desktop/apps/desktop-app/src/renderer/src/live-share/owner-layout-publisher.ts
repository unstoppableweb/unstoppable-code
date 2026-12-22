import { reportClientAppError } from '@canopy/desktop-instrumentation/client';
import type {
  ISerializedPanelEntry,
  ISerializedPanelNode,
} from '@canopy/protocol';
import {
  LIVE_SHARE_FILE_VIEW_MODES,
  LiveShareEntryContextSchema,
  type LiveShareEntryContext,
  type LiveShareFileViewMode,
  type LiveShareOwnerLayout,
  type LiveShareOwnerLayoutNode,
  type LiveShareOwnerLayoutTab,
} from '@canopy/protocol/canopy-core';
import { isTabScopedOut } from '@canopy/ui-app/panel-layout-store';
import { deriveDesktopPrBadgeStatus } from '@/components/worktree/worktreePrBadge';
import { desktopFileSessionController } from '@/lib/file-viewer/desktop-file-session-controller';
import { selectBrowserSnapshot, useBrowserStore } from '@/stores/browserStore';
import { useChatStore } from '@/stores/chatStore';
import { useGitHubStore } from '@/stores/githubStore';
import {
  makeWorktreePanelKey,
  usePanelLayoutStore,
  type WorktreePanelLayout,
} from '@/stores/panelLayoutStore';
import { useProjectsStore } from '@/stores/projectsStore';

/*
 * The owner's side of following (CAN-10565, docs/live-share.md): while
 * someone views a shared entry, its main window layout goes to main, which
 * hands it to core for the entry's viewers. Only tabs live share may serve
 * are sent (chats, files, the file explorer and the browser), as the owner's
 * window holds them; core decides what of that a viewer may see. Only what
 * the owner sees goes: a collapsed group, and a tab hidden while another chat
 * is selected, stay home (CAN-10739). The entry's context row (its pull
 * request, CI and lines changed) goes with the layout.
 *
 * Nothing runs while nobody views a share: the store subscriptions return at
 * once. A change is sent 150 ms after the last one, or 250 ms after the
 * first of a burst, and only when it differs from what was sent.
 */

const PUBLISH_DEBOUNCE_MS = 150;
const PUBLISH_MAX_WAIT_MS = 250;

interface EntryRef {
  readonly projectId: string;
  readonly entryId: string;
}

const FILE_VIEW_MODES: ReadonlySet<string> = new Set(
  LIVE_SHARE_FILE_VIEW_MODES,
);

function isFileViewMode(value: unknown): value is LiveShareFileViewMode {
  return typeof value === 'string' && FILE_VIEW_MODES.has(value);
}

/** The owner's file tab, as its chat store keeps it. */
function fileTab(
  key: string,
  fileTabId: string,
): { path: string; viewMode?: LiveShareFileViewMode } | null {
  const tab = useChatStore
    .getState()
    .worktreeChats[key]?.tabs.find((candidate) => candidate.id === fileTabId);
  if (tab?.kind !== 'file' || typeof tab.filePath !== 'string') return null;
  return {
    path: tab.filePath,
    ...(isFileViewMode(tab.fileViewMode) && { viewMode: tab.fileViewMode }),
  };
}

function ownerTab(
  entry: EntryRef,
  key: string,
  panel: ISerializedPanelEntry,
  dirty: ReadonlySet<string>,
): LiveShareOwnerLayoutTab | null {
  const { panelId, instance } = panel;
  switch (panel.kind) {
    case 'chat': {
      const chatId = instance?.chatTabId;
      return chatId ? { panelId, kind: 'chat', chatId } : null;
    }
    case 'file-diff': {
      const fileTabId = instance?.fileTabId;
      const file = fileTabId ? fileTab(key, fileTabId) : null;
      if (!fileTabId || !file) return null;
      return {
        panelId,
        kind: 'file',
        path: file.path,
        ...(file.viewMode !== undefined && { viewMode: file.viewMode }),
        dirty: dirty.has(fileTabId),
      };
    }
    case 'file-explorer':
      return { panelId, kind: 'file-explorer' };
    case 'browser': {
      const browserId = instance?.browserId;
      const url = browserId
        ? selectBrowserSnapshot(
            useBrowserStore.getState(),
            entry.projectId,
            entry.entryId,
            browserId,
          )?.url
        : undefined;
      return url ? { panelId, kind: 'browser', url: url.slice(0, 4096) } : null;
    }
    default:
      // Terminals, mods, runs, plans and the rest aren't shared (v1).
      return null;
  }
}

function ownerNode(
  entry: EntryRef,
  key: string,
  node: ISerializedPanelNode,
  dirty: ReadonlySet<string>,
  layout: WorktreePanelLayout | undefined,
): LiveShareOwnerLayoutNode {
  if (node.type === 'branch')
    return {
      type: 'branch',
      children: node.children.map((child) =>
        ownerNode(entry, key, child, dirty, layout),
      ),
      size: node.size,
    };
  // A hidden or collapsed group isn't on the owner's screen; core drops it
  // once empty. In a group without chats, a tab another chat opened hides
  // while this one is selected, as the owner's tab strip hides it.
  const scope = layout?.chatScope ?? null;
  const holdsChats = node.panels.some((panel) => panel.kind === 'chat');
  const tabs =
    node.visible === false || node.collapsed !== undefined
      ? []
      : node.panels
          .filter((panel) => holdsChats || !isTabScopedOut(panel, scope))
          .map((panel) => ownerTab(entry, key, panel, dirty))
          .filter((tab): tab is LiveShareOwnerLayoutTab => tab !== null);
  return {
    type: 'leaf',
    groupId: node.groupId,
    tabs,
    activePanelId: node.activePanelId,
    size: node.size,
  };
}

/** The sidebar's key for an entry in the GitHub and projects stores. */
function rowKey(entry: EntryRef): string {
  return `${entry.projectId}/${entry.entryId}`;
}

/**
 * The entry's context row as its sidebar row shows it (CAN-10739): the PR
 * badge from the live GitHub store, else the row's last-known status, and
 * its lines changed. Only the row's facts go: no PR title, body or link.
 */
export function ownerLiveShareContext(entry: EntryRef): LiveShareEntryContext {
  const key = rowKey(entry);
  const github = useGitHubStore.getState();
  const projects = useProjectsStore.getState();
  const project = projects.projects.find((item) => item.id === entry.projectId);
  // A `null` the store wrote from a stale copy isn't a confirmed "no PR";
  // the row falls back to its last-known status then, and so does this.
  const live =
    github.prStatuses[key] === null && !github.livePrStatusWorktreeKeys.has(key)
      ? undefined
      : github.prStatuses[key];
  const worktree =
    project === undefined || project.type === 'cowork'
      ? undefined
      : project.worktrees.find((item) => item.uuid === entry.entryId);
  const badge = deriveDesktopPrBadgeStatus(
    live === undefined ? worktree?.lastKnownPrStatus : live,
    project?.type === 'multi-repo',
  );
  const diff = projects.diffStats[key];
  const context = LiveShareEntryContextSchema.safeParse({
    pullRequest:
      badge === undefined
        ? null
        : {
            ...(badge.label !== undefined && { label: badge.label }),
            state: badge.state,
            ...(badge.checkStatus !== undefined && {
              checkStatus: badge.checkStatus,
            }),
            ...(badge.ciStatus !== undefined && { ciStatus: badge.ciStatus }),
            ...(badge.reviewStatus !== undefined && {
              reviewStatus: badge.reviewStatus,
            }),
            ...(badge.isMergeReady !== undefined && {
              isMergeReady: badge.isMergeReady,
            }),
            ...(badge.hasConflicts !== undefined && {
              hasConflicts: badge.hasConflicts,
            }),
            ...(badge.inMergeQueue !== undefined && {
              inMergeQueue: badge.inMergeQueue,
            }),
            ...(badge.unresolvedCommentCount !== undefined && {
              unresolvedCommentCount: badge.unresolvedCommentCount,
            }),
          },
    diff:
      diff === undefined
        ? null
        : { insertions: diff.insertions, deletions: diff.deletions },
  });
  // A fact outside the row's own forms doesn't cross; the rest still does.
  return context.success
    ? context.data
    : {
        pullRequest: null,
        diff:
          diff === undefined
            ? null
            : { insertions: diff.insertions, deletions: diff.deletions },
      };
}

/** The entry's main window layout as the owner shows it, or null. */
export function ownerLiveShareLayout(
  entry: EntryRef,
): LiveShareOwnerLayout | null {
  const key = makeWorktreePanelKey(entry.projectId, entry.entryId);
  const store = usePanelLayoutStore.getState();
  const file = store.serializeLayout(key);
  if (file === null) return null;
  const dirty = new Set(desktopFileSessionController.dirtyTabIds());
  return {
    root: ownerNode(entry, key, file.grid.root, dirty, store.layouts[key]),
    orientation: file.grid.orientation,
    activeGroupId: file.activeGroupId,
    maximizedGroupId: store.layouts[key]?.maximizedGroupId ?? null,
    context: ownerLiveShareContext(entry),
  };
}

/** What of a chat store entry the layout reads: its file tabs. */
function fileTabsKey(
  tabs:
    | readonly {
        id: string;
        kind?: string;
        filePath?: string;
        fileViewMode?: unknown;
      }[]
    | undefined,
): string {
  if (!tabs) return '';
  let key = '';
  for (const tab of tabs)
    if (tab.kind === 'file') {
      const mode = isFileViewMode(tab.fileViewMode) ? tab.fileViewMode : '';
      key += `${tab.id}\0${tab.filePath ?? ''}\0${mode}\n`;
    }
  return key;
}

interface Pending {
  timer: ReturnType<typeof setTimeout>;
  firstAt: number;
}

/**
 * Publishes the layouts of shared entries someone views, from now until
 * the returned stop. One instance per window.
 */
export function startOwnerLayoutPublisher(): () => void {
  /** Entries someone views now, by layout key. */
  let wanted = new Map<string, EntryRef>();
  /** What was last sent, by layout key. */
  const sent = new Map<string, string>();
  const pending = new Map<string, Pending>();
  let stopped = false;
  let wantedRead = 0;

  /** Entries with a send in flight; a later change waits for it. */
  const sending = new Set<string>();
  /** Entries that changed while their send was in flight. */
  const again = new Set<string>();

  const publish = (key: string): void => {
    pending.delete(key);
    const entry = wanted.get(key);
    if (stopped || !entry) return;
    // One send per entry at a time, so main and core take them in order;
    // the newest layout goes once the one in flight is answered.
    if (sending.has(key)) {
      again.add(key);
      return;
    }
    const layout = ownerLiveShareLayout(entry);
    if (layout === null) return;
    const signature = JSON.stringify(layout);
    if (sent.get(key) === signature) return;
    sent.set(key, signature);
    sending.add(key);
    void window.api.liveShare
      .owner({ type: 'layout', ...entry, layout })
      .then((result) => {
        // Not taken: send it again with the next change.
        if (!result.ok && sent.get(key) === signature) sent.delete(key);
      })
      .catch((error: unknown) => {
        if (sent.get(key) === signature) sent.delete(key);
        reportClientAppError(error, { source: 'live-share-owner' });
      })
      .finally(() => {
        sending.delete(key);
        if (again.delete(key)) publish(key);
      });
  };

  const schedule = (key: string): void => {
    if (!wanted.has(key)) return;
    const now = Date.now();
    const current = pending.get(key);
    if (current) clearTimeout(current.timer);
    const firstAt = current?.firstAt ?? now;
    const delay = Math.max(
      0,
      Math.min(PUBLISH_DEBOUNCE_MS, firstAt + PUBLISH_MAX_WAIT_MS - now),
    );
    pending.set(key, { timer: setTimeout(() => publish(key), delay), firstAt });
  };

  const scheduleAll = (): void => {
    for (const key of wanted.keys()) schedule(key);
  };

  const readWanted = (): void => {
    const read = (wantedRead += 1);
    void window.api.liveShare
      .owner({ type: 'layoutWanted' })
      .then((result) => {
        if (stopped || read !== wantedRead) return;
        const next = new Map<string, EntryRef>();
        if (result.ok)
          for (const entry of result.entries)
            next.set(makeWorktreePanelKey(entry.projectId, entry.entryId), {
              projectId: entry.projectId,
              entryId: entry.entryId,
            });
        for (const key of wanted.keys())
          if (!next.has(key)) {
            sent.delete(key);
            const timer = pending.get(key)?.timer;
            if (timer) clearTimeout(timer);
            pending.delete(key);
          }
        const added = [...next.keys()].filter((key) => !wanted.has(key));
        wanted = next;
        // Presence changed: a viewer may have reconnected to a core that
        // restarted and kept no layout. Send each one again; core drops a
        // layout that didn't change.
        for (const key of next.keys())
          if (!added.includes(key)) {
            sent.delete(key);
            schedule(key);
          }
        // Someone new is here: they get the layout now. A viewer who
        // reconnected gets core's latest, which is still current.
        for (const key of added) publish(key);
      })
      .catch((error: unknown) => {
        reportClientAppError(error, { source: 'live-share-owner' });
      });
  };

  const unsubscribers = [
    window.api.liveShare.onEvent((event) => {
      if (event.type === 'ownerPresenceChanged') readWanted();
    }),
    usePanelLayoutStore.subscribe((state, previous) => {
      if (wanted.size === 0 || state.layouts === previous.layouts) return;
      for (const key of wanted.keys())
        if (state.layouts[key] !== previous.layouts[key]) schedule(key);
    }),
    // A file tab's view mode or path, a page's address, or unsaved edits.
    // Streaming chat changes the store many times a second; only the file
    // tabs and page addresses the layout reads schedule a publish.
    useChatStore.subscribe((state, previous) => {
      if (wanted.size === 0 || state.worktreeChats === previous.worktreeChats)
        return;
      for (const key of wanted.keys()) {
        const tabs = state.worktreeChats[key]?.tabs;
        if (tabs === previous.worktreeChats[key]?.tabs) continue;
        if (
          fileTabsKey(tabs) !== fileTabsKey(previous.worktreeChats[key]?.tabs)
        )
          schedule(key);
      }
    }),
    useBrowserStore.subscribe((state, previous) => {
      if (wanted.size === 0 || state.worktrees === previous.worktrees) return;
      for (const key of wanted.keys()) {
        const bucket = state.worktrees[key];
        const before = previous.worktrees[key];
        if (bucket === before) continue;
        const urls = (value: typeof bucket): string =>
          Object.values(value?.browsers ?? {})
            .map((browser) => `${browser.id}\0${browser.url}`)
            .join('\n');
        if (urls(bucket) !== urls(before)) schedule(key);
      }
    }),
    desktopFileSessionController.subscribe(() => {
      if (wanted.size > 0) scheduleAll();
    }),
    // The context row: a PR's state or checks, or the lines changed.
    useGitHubStore.subscribe((state, previous) => {
      if (wanted.size === 0 || state.prStatuses === previous.prStatuses) return;
      for (const [key, entry] of wanted)
        if (
          state.prStatuses[rowKey(entry)] !== previous.prStatuses[rowKey(entry)]
        )
          schedule(key);
    }),
    useProjectsStore.subscribe((state, previous) => {
      if (
        wanted.size === 0 ||
        (state.diffStats === previous.diffStats &&
          state.projects === previous.projects)
      )
        return;
      for (const [key, entry] of wanted)
        if (
          state.diffStats[rowKey(entry)] !==
            previous.diffStats[rowKey(entry)] ||
          state.projects !== previous.projects
        )
          schedule(key);
    }),
  ];
  readWanted();

  return (): void => {
    stopped = true;
    for (const unsubscribe of unsubscribers) unsubscribe();
    for (const entry of pending.values()) clearTimeout(entry.timer);
    pending.clear();
  };
}
