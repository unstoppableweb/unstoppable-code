import type { BrowserWindow } from 'electron';
import {
  createWorktreeWatch,
  type WorktreeWatch,
} from './worktree-watch-recovery';
import { readFile } from 'node:fs/promises';
import { basename, dirname } from 'node:path';
import {
  IPC_CHANNELS,
  type SidebarItem,
  type WorktreeData,
  type WorktreesFileChangedEvent,
} from '@canopy/desktop-shared/types';
import { w5RecordReadPaths } from './paths';
import {
  parseWorktreesFileReconciliationSnapshot,
  worktreesContentHoldsRows,
} from './workspace-persistence';
import { publishWorktreeLifecycleChange } from './worktree-lifecycle-signals';
import { sendToWindow } from './window-send';
import { markDesktopW5ReadCacheDirty } from '../canopy-runtime/w5-read-cache-server';

type ExternalSnapshotHandler = (
  workspaceId: string,
  worktrees: readonly WorktreeData[],
) => void;

interface WorktreesFileWatcherEntry {
  watcher: WorktreeWatch | null;
  lastContent: string | null | undefined;
  debounceTimer: ReturnType<typeof setTimeout> | null;
  queue: Promise<void>;
  closed: boolean;
  draining: boolean;
}

const WORKTREES_FILE_DEBOUNCE_MS = 500;
const worktreesFileWatchers = new Map<string, WorktreesFileWatcherEntry>();
const retiredWatchers = new Map<string, WorktreesFileWatcherEntry>();
const wantedWorkspaceIds = new Set<string>();
let getTargetWindow: () => BrowserWindow | null = () => null;
let externalSnapshotHandler: ExternalSnapshotHandler | undefined;
let commitEventsLive = false;

function running(entry: WorktreesFileWatcherEntry): boolean {
  return !entry.closed || entry.draining;
}

export function readWorktreesFileContent(
  workspaceId: string,
): Promise<string | null> {
  return readFile(w5RecordReadPaths.worktrees(workspaceId), 'utf8').catch(
    () => null,
  );
}

function enqueue(
  entry: WorktreesFileWatcherEntry,
  step: () => Promise<void>,
): Promise<void> {
  const run = entry.queue.then(step);
  entry.queue = run.catch(() => undefined);
  return entry.queue;
}

function announce(workspaceId: string, content: string | null): void {
  markDesktopW5ReadCacheDirty([{ kind: 'worktrees', workspaceId }]);
  if (content !== null) {
    const worktrees = parseWorktreesFileReconciliationSnapshot(
      content,
      workspaceId,
    );
    if (worktrees !== null) externalSnapshotHandler?.(workspaceId, worktrees);
  }
  publishWorktreeLifecycleChange('worktree-list-membership');
  const event: WorktreesFileChangedEvent = { workspaceId };
  sendToWindow(getTargetWindow(), IPC_CHANNELS.worktreesFileChanged, event);
}

function enqueueCheck(
  workspaceId: string,
  entry: WorktreesFileWatcherEntry,
): Promise<void> {
  return enqueue(entry, async () => {
    if (!running(entry)) return;
    const content = await readWorktreesFileContent(workspaceId);
    if (!running(entry) || content === entry.lastContent) return;
    entry.lastContent = content;
    announce(workspaceId, content);
  });
}

function scheduleChange(
  workspaceId: string,
  entry: WorktreesFileWatcherEntry,
): void {
  if (entry.closed) return;
  if (entry.debounceTimer !== null) clearTimeout(entry.debounceTimer);
  entry.debounceTimer = setTimeout(() => {
    entry.debounceTimer = null;
    void enqueueCheck(workspaceId, entry);
  }, WORKTREES_FILE_DEBOUNCE_MS);
}

function closeEntry(
  workspaceId: string,
  entry: WorktreesFileWatcherEntry,
  drain: boolean,
): void {
  entry.closed = true;
  entry.draining = drain;
  entry.watcher?.close();
  if (worktreesFileWatchers.get(workspaceId) === entry)
    worktreesFileWatchers.delete(workspaceId);
  if (entry.debounceTimer !== null) {
    clearTimeout(entry.debounceTimer);
    entry.debounceTimer = null;
  }
  if (!drain) return;
  retiredWatchers.set(workspaceId, entry);
  void enqueueCheck(workspaceId, entry);
}

function forgetRetired(workspaceId: string): void {
  const retired = retiredWatchers.get(workspaceId);
  if (!retired) return;
  retired.draining = false;
  retiredWatchers.delete(workspaceId);
}

function startWatcher(
  workspaceId: string,
  deliveredWorktrees?: readonly WorktreeData[],
): void {
  const filePath = w5RecordReadPaths.worktrees(workspaceId);
  const filenameToWatch = basename(filePath);
  const entry: WorktreesFileWatcherEntry = {
    watcher: null,
    lastContent: undefined,
    debounceTimer: null,
    queue: Promise.resolve(),
    closed: false,
    draining: false,
  };
  const delivered =
    deliveredWorktrees === undefined
      ? undefined
      : structuredClone(Array.from(deliveredWorktrees));
  worktreesFileWatchers.set(workspaceId, entry);
  try {
    entry.watcher = createWorktreeWatch({
      path: dirname(filePath),
      label: `worktrees:${workspaceId}`,
      onChange: (_event, filename) => {
        if (filename && filename.toString() !== filenameToWatch) return;
        scheduleChange(workspaceId, entry);
      },
      poll: () =>
        enqueue(entry, async () => {
          if (entry.closed) return;
          const content = await readWorktreesFileContent(workspaceId);
          if (!entry.closed && content !== entry.lastContent)
            scheduleChange(workspaceId, entry);
        }),
      onFatal: () => closeEntry(workspaceId, entry, false),
    });
  } catch (error) {
    worktreesFileWatchers.delete(workspaceId);
    throw error;
  }
  const retired = retiredWatchers.get(workspaceId);
  retiredWatchers.delete(workspaceId);
  const retiredDone = retired?.queue;
  void enqueue(entry, async () => {
    if (retired) {
      await retiredDone;
      retired.draining = false;
    }
    const content = await readWorktreesFileContent(workspaceId);
    entry.lastContent = content;
    if (!running(entry)) return;
    const unannounced =
      delivered !== undefined
        ? !worktreesContentHoldsRows(workspaceId, content, delivered)
        : retired?.lastContent !== undefined && content !== retired.lastContent;
    if (unannounced) announce(workspaceId, content);
  });
}

function startWanted(
  delivered?: ReadonlyMap<string, readonly WorktreeData[]>,
): void {
  for (const workspaceId of Array.from(wantedWorkspaceIds)) {
    if (worktreesFileWatchers.has(workspaceId)) continue;
    try {
      startWatcher(workspaceId, delivered?.get(workspaceId));
    } catch {}
  }
}

export function syncWorktreesFileWatchers(
  items: SidebarItem[],
  getWindow: () => BrowserWindow | null,
  preserveWorkspaceIds: ReadonlySet<string> = new Set(),
  onExternalSnapshot?: ExternalSnapshotHandler,
  itemsDelivered = false,
): void {
  getTargetWindow = getWindow;
  externalSnapshotHandler = onExternalSnapshot;
  const watchedItems = new Map<string, readonly WorktreeData[]>(
    items.flatMap((item) =>
      item.type === 'cowork' ? [] : [[item.id, item.worktrees]],
    ),
  );
  for (const workspaceId of Array.from(wantedWorkspaceIds)) {
    if (watchedItems.has(workspaceId) || preserveWorkspaceIds.has(workspaceId))
      continue;
    wantedWorkspaceIds.delete(workspaceId);
    forgetRetired(workspaceId);
    const entry = worktreesFileWatchers.get(workspaceId);
    if (entry) closeEntry(workspaceId, entry, false);
  }
  for (const workspaceId of Array.from(watchedItems.keys()))
    wantedWorkspaceIds.add(workspaceId);
  if (!commitEventsLive) startWanted(itemsDelivered ? watchedItems : undefined);
}

export function setWorktreesFileWatchersCommitEventsLive(live: boolean): void {
  if (live === commitEventsLive) return;
  commitEventsLive = live;
  if (!live) {
    startWanted();
    return;
  }
  for (const [workspaceId, entry] of Array.from(
    worktreesFileWatchers.entries(),
  ))
    closeEntry(workspaceId, entry, true);
}

export function stopWorktreesFileWatchers(): void {
  for (const [workspaceId, entry] of Array.from(
    worktreesFileWatchers.entries(),
  ))
    closeEntry(workspaceId, entry, false);
  for (const workspaceId of Array.from(retiredWatchers.keys()))
    forgetRetired(workspaceId);
  wantedWorkspaceIds.clear();
}
