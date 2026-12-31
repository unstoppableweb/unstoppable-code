import { useSyncExternalStore } from 'react';
import type { FileWatchUnavailableReason } from '@canopy/desktop-shared/lib/file-watch-unavailable';
import { isWebCoreScope } from '@/lib/chat-authority';

interface SharedWatch {
  count: number;
  started: Promise<void>;
  unavailable: FileWatchUnavailableReason | null;
  unsubscribe: () => void;
}

const watches = new Map<string, SharedWatch>();
const listeners = new Set<() => void>();

function watchKey(projectId: string, worktreeId: string): string {
  return `${projectId}/${worktreeId}`;
}

function setUnavailable(
  shared: SharedWatch,
  unavailable: FileWatchUnavailableReason | null,
): void {
  if (shared.unavailable === unavailable) return;
  shared.unavailable = unavailable;
  for (const listener of Array.from(listeners)) listener();
}

function startWatch(
  shared: SharedWatch,
  projectId: string,
  worktreeId: string,
): Promise<void> {
  const started = window.api.startFileTreeWatch({ projectId, worktreeId });
  shared.started = started;
  void started.then(
    () => {
      if (shared.started === started && shared.unavailable === 'refused')
        setUnavailable(shared, null);
    },
    () => {
      if (shared.started === started) setUnavailable(shared, 'refused');
    },
  );
  return started;
}

export function acquireFileTreeWatch(
  projectId: string,
  worktreeId: string,
): Promise<void> {
  if (isWebCoreScope(projectId)) return Promise.resolve();
  const key = watchKey(projectId, worktreeId);
  const existing = watches.get(key);
  if (existing) {
    existing.count += 1;
    return existing.started;
  }
  const shared: SharedWatch = {
    count: 1,
    started: Promise.resolve(),
    unavailable: null,
    unsubscribe: () => undefined,
  };
  watches.set(key, shared);
  shared.unsubscribe = window.api.onFileTreeChanged((event) => {
    if (event.projectId === projectId && event.worktreeId === worktreeId)
      setUnavailable(shared, event.watchUnavailable ?? null);
  });
  return startWatch(shared, projectId, worktreeId);
}

export function restartFileTreeWatch(
  projectId: string,
  worktreeId: string,
): Promise<void> {
  const shared = watches.get(watchKey(projectId, worktreeId));
  return shared ? startWatch(shared, projectId, worktreeId) : Promise.resolve();
}

export function releaseFileTreeWatch(
  projectId: string,
  worktreeId: string,
): void {
  if (isWebCoreScope(projectId)) return;
  const key = watchKey(projectId, worktreeId);
  const shared = watches.get(key);
  if (!shared) return;
  shared.count -= 1;
  if (shared.count > 0) return;
  watches.delete(key);
  shared.unsubscribe();
  setUnavailable(shared, null);
  void window.api
    .stopFileTreeWatch({ projectId, worktreeId })
    .catch(() => undefined);
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return (): void => {
    listeners.delete(listener);
  };
}

export function useFileTreeWatchUnavailable(
  projectId: string | null,
  worktreeId: string | null,
): FileWatchUnavailableReason | null {
  const read = (): FileWatchUnavailableReason | null =>
    projectId === null || worktreeId === null
      ? null
      : (watches.get(watchKey(projectId, worktreeId))?.unavailable ?? null);
  return useSyncExternalStore(subscribe, read, read);
}
