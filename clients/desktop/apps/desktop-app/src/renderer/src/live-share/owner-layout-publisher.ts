import { reportClientAppError } from '@canopy/desktop-instrumentation/client';
import type {
  ISerializedPanelEntry,
  ISerializedPanelNode,
} from '@canopy/protocol';
import {
  LIVE_SHARE_FILE_VIEW_MODES,
  LIVE_SHARE_LAYOUT_MAX_TABS,
  LiveShareEntryContextSchema,
  type LiveShareEntryContext,
  type LiveShareFileViewMode,
  type LiveShareOwnerLayout,
  type LiveShareOwnerLayoutNode,
  type LiveShareOwnerLayoutTab,
} from '@canopy/protocol/canopy-core';
import { classifyLiveShareBrowserUrl } from '@canopy/protocol/live-share';
import { deriveDesktopPrBadgeStatus } from '@/components/worktree/worktreePrBadge';
import { BROWSER_NATIVE_VIEW_COVER_CHANGED_EVENT } from '@/lib/browserNativeOverlay';
import {
  isBrowserPanelShown,
  subscribeShownPanelLayouts,
  subscribeBoundBrowserPanelSelection,
  type BoundBrowserPanelSelection,
} from '@/lib/panels/browser-panel-activation';
import { desktopFileSessionController } from '@/lib/file-viewer/desktop-file-session-controller';
import { selectBrowserSnapshot, useBrowserStore } from '@/stores/browserStore';
import { useChatStore } from '@/stores/chatStore';
import { useGitHubStore } from '@/stores/githubStore';
import {
  isGroupFoldedForWidth,
  makeWorktreePanelKey,
  usePanelLayoutStore,
} from '@/stores/panelLayoutStore';
import {
  isMainContentCovered,
  subscribeMainContentCover,
} from '@/stores/mainContentCover';
import {
  isWorktreeSurfaceCovered,
  subscribeWorktreeSurfaceCover,
} from '@/lib/worktreeSurfaceCover';
import { useNavigationStore } from '@/stores/navigationStore';
import { useSidebarPageHandoffStore } from '@/stores/sidebarPageHandoffStore';
import { useProjectsStore } from '@/stores/projectsStore';

/*
 * The owner's side of following (CAN-10565, docs/live-share.md): while
 * someone views a shared entry, its main window layout goes to main, which
 * hands it to core for the entry's viewers. Only tabs live share may serve
 * are sent (chats, files, the file explorer and the browser), as the owner's
 * window holds them. Core decides which of those a viewer may see.
 * Hidden and collapsed groups are omitted (CAN-10739). The entry's context
 * row (its pull request, CI and lines changed) goes with the layout.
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

type BrowserBinding = BoundBrowserPanelSelection['instance'];
interface SelectedPage {
  readonly key: string;
  readonly destination: string;
}

// Local sharing grants a whole port. Public pages may navigate within the
// selected origin. A file page grants only the selected file.
function pageDestination(url: string | undefined): string | undefined {
  if (!url) return undefined;
  const target = classifyLiveShareBrowserUrl(url);
  if (!target) return undefined;
  if (target.kind === 'dev-server') return `port:${target.port}`;
  // The classifier's sanitized URL may have a redacted hostname. Only
  // compare the original origin locally, never send this key to viewers.
  if (target.kind === 'external') return URL.parse(url)?.origin;
  return `file:${target.path}`;
}

function ownerNode(
  entry: EntryRef,
  key: string,
  node: ISerializedPanelNode,
  dirty: ReadonlySet<string>,
  selectedPages: ReadonlyMap<BrowserBinding, SelectedPage>,
): LiveShareOwnerLayoutNode {
  // The protocol budget covers the whole tree. Reserve room for visible
  // selections before filling the remaining slots in display order.
  const selected: LiveShareOwnerLayoutTab[] = [];
  const background: LiveShareOwnerLayoutTab[] = [];
  function project(current: ISerializedPanelNode): LiveShareOwnerLayoutNode {
    if (current.type === 'branch')
      return {
        type: 'branch',
        children: current.children.map(project),
        size: current.size,
      };
    const tabs: LiveShareOwnerLayoutTab[] = [];
    if (current.visible !== false && current.collapsed === undefined) {
      for (const panel of current.panels) {
        const tab = ownerTab(entry, key, panel, dirty);
        if (!tab) continue;
        const active = tab.panelId === current.activePanelId;
        // Viewers load a published URL automatically, even in a background tab.
        if (
          tab.kind === 'browser' &&
          (!active ||
            document.visibilityState !== 'visible' ||
            !panel.instance?.browserId ||
            isMainContentCovered() ||
            isWorktreeSurfaceCovered() ||
            !selectedPages.has(panel.instance) ||
            selectedPages.get(panel.instance)?.destination !==
              pageDestination(tab.url) ||
            !isBrowserPanelShown(
              entry.projectId,
              entry.entryId,
              panel.instance.browserId,
            ))
        )
          continue;
        (active ? selected : background).push(tab);
        tabs.push(tab);
      }
    }
    return {
      type: 'leaf',
      groupId: current.groupId,
      tabs,
      activePanelId: current.activePanelId,
      size: current.size,
    };
  }
  const root = project(node);
  if (selected.length + background.length <= LIVE_SHARE_LAYOUT_MAX_TABS)
    return root;
  const allowed = new Set(
    [...selected, ...background].slice(0, LIVE_SHARE_LAYOUT_MAX_TABS),
  );
  function limit(current: LiveShareOwnerLayoutNode): LiveShareOwnerLayoutNode {
    return current.type === 'branch'
      ? { ...current, children: current.children.map(limit) }
      : { ...current, tabs: current.tabs.filter((tab) => allowed.has(tab)) };
  }
  return limit(root);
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
  selectedPages: ReadonlyMap<BrowserBinding, SelectedPage> = new Map(),
): LiveShareOwnerLayout | null {
  const key = makeWorktreePanelKey(entry.projectId, entry.entryId);
  const store = usePanelLayoutStore.getState();
  const file = store.serializeLayout(key);
  if (file === null) return null;
  const dirty = new Set(desktopFileSessionController.dirtyTabIds());
  // A Cowork Work Entry has no branch, pull request or lines changed: its
  // layouts carry no context row (CAN-10742).
  const cowork =
    useProjectsStore
      .getState()
      .projects.find((item) => item.id === entry.projectId)?.type === 'cowork';
  return {
    root: ownerNode(entry, key, file.grid.root, dirty, selectedPages),
    orientation: file.grid.orientation,
    activeGroupId: file.activeGroupId,
    maximizedGroupId: store.layouts[key]?.maximizedGroupId ?? null,
    ...(!cowork && { context: ownerLiveShareContext(entry) }),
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

// A disconnected viewer may resume from core's cached layout. Clear it
// before leaving an entry unwatched, even if its grid has been disposed.
const withdrawnLayout: LiveShareOwnerLayout = {
  root: {
    type: 'leaf',
    groupId: 'empty',
    size: 0,
    activePanelId: null,
    tabs: [],
  },
  orientation: 0,
  activeGroupId: null,
  maximizedGroupId: null,
};

interface Pending {
  timer: ReturnType<typeof setTimeout>;
  firstAt: number;
}

/**
 * Publishes the layouts of shared entries someone views, from now until
 * the returned stop. One instance per window.
 */
export function startOwnerLayoutPublisher(): () => void {
  const selectedPages = new Map<BrowserBinding, SelectedPage>();
  // Invalidate immediately, even if a switch away and an agent reveal are
  // coalesced into a single debounced publication.
  const forgetChangedPages = (): void => {
    for (const [binding, { key, destination }] of selectedPages) {
      const layout = usePanelLayoutStore.getState().layouts[key];
      const browser =
        useBrowserStore.getState().worktrees[key]?.browsers[binding.browserId];
      if (
        pageDestination(browser?.url) !== destination ||
        !layout ||
        !Object.entries(layout.groups).some(
          ([groupId, group]) =>
            (!group.collapsed || isGroupFoldedForWidth(key, groupId)) &&
            group.tabs.some(
              (tab) =>
                tab.panelId === group.activePanelId && tab.instance === binding,
            ),
        )
      ) {
        selectedPages.delete(binding);
      }
    }
  };
  /** Entries someone views now, by layout key. */
  let wanted = new Map<string, EntryRef>();
  /** What was last sent, by layout key. */
  const sent = new Map<string, string>();
  const pending = new Map<string, Pending>();
  let stopped = false;
  let wantedRead = 0;

  /** Entries with a send in flight; a later change waits for it. */
  const sending = new Set<string>();
  const withdrawing = new Map<string, EntryRef>();
  const retries = new Map<string, number>();
  /** Entries that changed while their send was in flight. */
  const again = new Set<string>();

  const publish = (key: string): void => {
    clearTimeout(pending.get(key)?.timer);
    pending.delete(key);
    const entry = wanted.get(key) ?? withdrawing.get(key);
    if (stopped || !entry) return;
    // One send per entry at a time, so main and core take them in order;
    // the newest layout goes once the one in flight is answered.
    if (sending.has(key)) {
      again.add(key);
      return;
    }
    const withdrawal = withdrawing.has(key);
    const layout = withdrawal
      ? withdrawnLayout
      : (ownerLiveShareLayout(entry, selectedPages) ?? withdrawnLayout);
    const signature = JSON.stringify(layout);
    if (!withdrawal && sent.get(key) === signature) return;
    if (withdrawal) sent.delete(key);
    else sent.set(key, signature);
    sending.add(key);
    let accepted = false;
    void window.api.liveShare
      .owner({ type: 'layout', ...entry, layout })
      .then((result) => {
        accepted = result.ok && (withdrawal || result.published);
        if (!accepted) return;
        retries.delete(key);
        if (withdrawal) {
          withdrawing.delete(key);
          if (wanted.has(key)) again.add(key);
        }
      })
      .catch((error: unknown) => {
        reportClientAppError(error, { source: 'live-share-owner' });
      })
      .finally(() => {
        sending.delete(key);
        if (stopped) return;
        if (!accepted) sent.delete(key);
        if (again.delete(key)) {
          publish(key);
          return;
        }
        // A failed withdrawal may be the last event for an idle entry.
        // Retry transient failures, then wait for the next presence change.
        if (!accepted && withdrawal) {
          const attempt = retries.get(key) ?? 0;
          if (attempt >= 3) return;
          retries.set(key, attempt + 1);
          pending.set(key, {
            timer: setTimeout(() => publish(key), 250 * 2 ** attempt),
            firstAt: Date.now(),
          });
        }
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
        for (const [key, entry] of wanted)
          if (!next.has(key)) {
            withdrawing.set(key, entry);
            const timer = pending.get(key)?.timer;
            if (timer) clearTimeout(timer);
            pending.delete(key);
          }
        const added = [...next.keys()].filter((key) => !wanted.has(key));
        wanted = next;
        // A reconnect must wait for revocation, even across a failed send.
        for (const key of withdrawing.keys()) {
          retries.delete(key);
          publish(key);
        }
        // Presence changed: a viewer may have reconnected to a core that
        // restarted and kept no layout. Send each one again; core drops a
        // layout that didn't change.
        for (const key of next.keys())
          if (!added.includes(key)) {
            sent.delete(key);
            schedule(key);
          }
        // Send the current layout immediately on a new connection.
        for (const key of added) if (!withdrawing.has(key)) publish(key);
      })
      .catch((error: unknown) => {
        reportClientAppError(error, { source: 'live-share-owner' });
      });
  };

  // The selected page may be covered or its worktree switched away from
  // without a layout edit. Republish so main can revoke the port.
  document.addEventListener('visibilitychange', scheduleAll);
  window.addEventListener(BROWSER_NATIVE_VIEW_COVER_CHANGED_EVENT, scheduleAll);
  const unsubscribers = [
    (): void => document.removeEventListener('visibilitychange', scheduleAll),
    (): void =>
      window.removeEventListener(
        BROWSER_NATIVE_VIEW_COVER_CHANGED_EVENT,
        scheduleAll,
      ),
    subscribeMainContentCover(scheduleAll),
    subscribeWorktreeSurfaceCover(scheduleAll),
    useNavigationStore.subscribe((state, previous) => {
      if (state.settingsOpen !== previous.settingsOpen) scheduleAll();
    }),
    useSidebarPageHandoffStore.subscribe((state, previous) => {
      if (state.coversMainShell !== previous.coversMainShell) scheduleAll();
    }),
    subscribeShownPanelLayouts(schedule),
    subscribeBoundBrowserPanelSelection(
      ({ projectId, worktreeId, browserId, instance }) => {
        const key = makeWorktreePanelKey(projectId, worktreeId);
        const destination = pageDestination(
          selectBrowserSnapshot(
            useBrowserStore.getState(),
            projectId,
            worktreeId,
            browserId,
          )?.url,
        );
        if (destination !== undefined)
          selectedPages.set(instance, { key, destination });
        else selectedPages.delete(instance);
        schedule(key);
      },
    ),
    window.api.liveShare.onEvent((event) => {
      if (event.type === 'ownerPresenceChanged') readWanted();
    }),
    usePanelLayoutStore.subscribe((state, previous) => {
      if (state.layouts === previous.layouts) return;
      if (selectedPages.size) forgetChangedPages();
      for (const key of wanted.keys())
        if (state.layouts[key] !== previous.layouts[key]) schedule(key);
    }),
    // A file tab's view mode or path, a page's address, or unsaved edits.
    // Streaming chat changes the store many times a second; only the file
    // tabs and page addresses the layout reads schedule a publish.
    useChatStore.subscribe((state, previous) => {
      // Settings may temporarily unregister a grid without leaving the
      // worktree. Only an actual worktree switch discards the selection.
      const prior = previous.selectedWorktree;
      if (
        prior &&
        (prior.projectId !== state.selectedWorktree?.projectId ||
          prior.worktreeId !== state.selectedWorktree?.worktreeId)
      ) {
        const key = makeWorktreePanelKey(prior.projectId, prior.worktreeId);
        for (const [binding, page] of selectedPages) {
          if (page.key === key) selectedPages.delete(binding);
        }
        schedule(key);
      }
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
      if (state.worktrees === previous.worktrees) return;
      if (selectedPages.size) forgetChangedPages();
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
