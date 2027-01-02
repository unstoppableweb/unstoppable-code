import {
  createBoundedReadEvidence,
  type ReadEvidenceCursor,
  type ReadEvidenceSnapshot,
} from '@canopy/desktop-shared/lib/bounded-read-evidence';
import { useEffect } from 'react';
import { create } from 'zustand';
import { CoreCoworkRequestError } from '@canopy/app-state/core-cowork';
import {
  cloudSandboxNotAwakeFromDetails,
  type CloudSandboxNotAwakeCode,
} from '@canopy/protocol/cloud-session';
import type {
  FileIndexResponse,
  FileTreeEntry,
  FileTreeDirectoryResponse,
  FileTreeRoot,
  FileTreeRootsResponse,
} from '@canopy/desktop-shared/types';
import { workspaceFileSourceFor } from '@/lib/files/workspace-file-source';

interface CachedIndexEntry {
  data: FileIndexResponse;
  fetchedAt: number;
}

interface CachedRootsEntry {
  data: FileTreeRootsResponse;
  fetchedAt: number;
}

interface CachedDirectoryEntry {
  data: FileTreeDirectoryResponse;
  fetchedAt: number;
}

export interface FileTreeLoadError {
  readonly message: string;
  readonly reason?: 'sandbox_sleeping' | 'insufficient_credits';
  readonly cloudCode?: string;
}

export interface FileTreeSandboxNotAwake {
  readonly code: CloudSandboxNotAwakeCode;
  readonly wakeAllowed: boolean;
}

interface FileListState {
  indexCache: Record<string, CachedIndexEntry>;
  indexErrors: Record<string, string>;
  indexLoading: Set<string>;
  indexVersions: Record<string, number>;

  rootsCache: Record<string, CachedRootsEntry>;
  rootsErrors: Record<string, string>;
  rootsLoading: Set<string>;
  rootsVersions: Record<string, number>;

  directoryCache: Record<string, CachedDirectoryEntry>;
  directoryErrors: Record<string, FileTreeLoadError>;
  directoryLoading: Set<string>;
  directoryVersions: Record<string, number>;

  sandboxNotAwake: Record<string, FileTreeSandboxNotAwake>;

  fileTreeExpandedPaths: Record<string, Set<string>>;
  fileTreeScrollPositions: Record<string, number>;

  fetchFileIndex: (projectId: string, worktreeId: string) => Promise<void>;
  fetchFileTreeIndex: (projectId: string, worktreeId: string) => Promise<void>;
  fetchFileTreeRoots: (projectId: string, worktreeId: string) => Promise<void>;
  fetchFileTreeDirectory: (
    projectId: string,
    worktreeId: string,
    repoId: string,
    relativeDir: string,
  ) => Promise<void>;
  setFileTreeExpandedPaths: (
    projectId: string,
    worktreeId: string,
    paths: Set<string>,
    uiStateScope?: string,
  ) => void;
  toggleFileTreeExpandedPath: (
    projectId: string,
    worktreeId: string,
    path: string,
    uiStateScope?: string,
  ) => void;
  setFileTreeScrollPosition: (
    projectId: string,
    worktreeId: string,
    scrollTop: number,
    uiStateScope?: string,
  ) => void;
  removeFileTreeEntries: (
    projectId: string,
    worktreeId: string,
    repoId: string,
    relativePaths: readonly string[],
  ) => void;
  retireFileTreeTombstones: (
    projectId: string,
    worktreeId: string,
    which:
      | {
          readonly entries: readonly {
            readonly repoId: string;
            readonly relativePath: string;
          }[];
        }
      | { readonly deletedBefore: number },
  ) => void;
  clearSandboxNotAwake: (projectId: string, worktreeId: string) => void;
  markFileTreeStale: (projectId: string, worktreeId: string) => void;
  invalidate: (projectId: string, worktreeId: string) => void;
  invalidateAll: () => void;
}

export function getWorktreeCacheKey(
  projectId: string,
  worktreeId: string,
): string {
  return `${projectId}/${worktreeId}`;
}

export function getFileTreeUiStateKey(
  projectId: string,
  worktreeId: string,
  uiStateScope?: string,
): string {
  const worktreeKey = getWorktreeCacheKey(projectId, worktreeId);
  return uiStateScope
    ? `${worktreeKey}::file-tree-ui:${uiStateScope}`
    : worktreeKey;
}

export function getFileTreeIndexCacheKey(
  projectId: string,
  worktreeId: string,
): string {
  return `${getWorktreeCacheKey(projectId, worktreeId)}::file-explorer`;
}

export function getDirectoryCacheKey(
  projectId: string,
  worktreeId: string,
  repoId: string,
  relativeDir: string,
): string {
  return `${getWorktreeCacheKey(projectId, worktreeId)}::${repoId}::${relativeDir}`;
}

export const DELETED_ENTRY_TOMBSTONE_MS = 60_000;

interface DeletedEntryTombstone {
  readonly expiresAt: number;
  readonly deletedAt: number;
}

const deletedEntryTombstones = new Map<
  string,
  Map<string, DeletedEntryTombstone>
>();

let fileTreeSequence = 0;

export function fileTreeSequenceNow(): number {
  fileTreeSequence += 1;
  return fileTreeSequence;
}

function parentRelativePath(relativePath: string): string {
  const slash = relativePath.lastIndexOf('/');
  return slash === -1 ? '' : relativePath.slice(0, slash);
}

function withoutDeletedEntries(
  key: string,
  incoming: FileTreeDirectoryResponse,
  authoritativeAfter: number | null,
): FileTreeDirectoryResponse {
  const tombstones = deletedEntryTombstones.get(key);
  if (tombstones === undefined) return incoming;
  const now = Date.now();
  const listed = new Set(incoming.entries.map((entry) => entry.relativePath));
  for (const [path, tombstone] of tombstones) {
    if (
      tombstone.expiresAt <= now ||
      !listed.has(path) ||
      (authoritativeAfter !== null && tombstone.deletedAt < authoritativeAfter)
    )
      tombstones.delete(path);
  }
  if (tombstones.size === 0) {
    deletedEntryTombstones.delete(key);
    return incoming;
  }
  return {
    ...incoming,
    entries: incoming.entries.filter(
      (entry) => !tombstones.has(entry.relativePath),
    ),
  };
}

interface DirectoryListings {
  directoryCache: Record<string, CachedDirectoryEntry>;
  directoryErrors: Record<string, FileTreeLoadError>;
  directoryVersions: Record<string, number>;
  directoryLoading: Set<string>;
}

function dropFromParentListing(
  directoryCache: Record<string, CachedDirectoryEntry>,
  parentKey: string,
  relativePath: string,
): void {
  const parent = directoryCache[parentKey];
  if (!parent) return;
  const entries = parent.data.entries.filter(
    (entry) => entry.relativePath !== relativePath,
  );
  if (entries.length === parent.data.entries.length) return;
  directoryCache[parentKey] = { ...parent, data: { ...parent.data, entries } };
}

function forgetListingsUnder(
  listings: DirectoryListings,
  ownKey: string,
): void {
  const below = (key: string): boolean =>
    key === ownKey || key.startsWith(`${ownKey}/`);
  for (const key of Object.keys(listings.directoryCache).filter(below))
    delete listings.directoryCache[key];
  for (const key of Object.keys(listings.directoryErrors).filter(below))
    delete listings.directoryErrors[key];
  for (const key of Object.keys(listings.directoryVersions).filter(below))
    listings.directoryVersions[key] =
      (listings.directoryVersions[key] ?? 0) + 1;
  for (const key of [...listings.directoryLoading].filter(below))
    listings.directoryLoading.delete(key);
}

function withoutSleepingErrors(
  errors: Record<string, FileTreeLoadError>,
  worktreeKey: string,
): Record<string, FileTreeLoadError> {
  const prefix = `${worktreeKey}::`;
  const entries = Object.entries(errors);
  const kept = entries.filter(
    ([key, value]) =>
      !key.startsWith(prefix) || value.reason !== 'sandbox_sleeping',
  );
  return kept.length === entries.length ? errors : Object.fromEntries(kept);
}

function loadErrorOf(error: unknown, fallback: string): FileTreeLoadError {
  if (error instanceof CoreCoworkRequestError) {
    const details: unknown = error.payload.details;
    const reason =
      typeof details === 'object' && details !== null && 'reason' in details
        ? details.reason
        : undefined;
    const cloudCode =
      typeof details === 'object' && details !== null && 'cloudCode' in details
        ? details.cloudCode
        : undefined;
    return {
      message: error.message,
      ...(reason === 'sandbox_sleeping' || reason === 'insufficient_credits'
        ? { reason }
        : {}),
      ...(typeof cloudCode === 'string' ? { cloudCode } : {}),
    };
  }
  return { message: error instanceof Error ? error.message : fallback };
}

function sandboxNotAwakeOf(error: unknown): FileTreeSandboxNotAwake | null {
  return error instanceof CoreCoworkRequestError
    ? cloudSandboxNotAwakeFromDetails(error.payload.details)
    : null;
}

function withSandboxNotAwake(
  record: Record<string, FileTreeSandboxNotAwake>,
  key: string,
  error: unknown,
): Record<string, FileTreeSandboxNotAwake> {
  const notAwake = sandboxNotAwakeOf(error);
  return notAwake === null ? record : { ...record, [key]: notAwake };
}

function isStale(
  entry: { fetchedAt: number } | undefined,
  maxAgeMs = 60_000,
): boolean {
  if (!entry) return true;
  return Date.now() - entry.fetchedAt > maxAgeMs;
}

export function isFileIndexStale(
  entry: CachedIndexEntry | undefined,
  maxAgeMs = 60_000,
): boolean {
  return isStale(entry, maxAgeMs);
}

export function isFileTreeCacheStale(
  entry: { fetchedAt: number } | undefined,
  maxAgeMs = 60_000,
): boolean {
  return isStale(entry, maxAgeMs);
}

function omitKey<V>(record: Record<string, V>, key: string): Record<string, V> {
  if (!(key in record)) return record;
  const next = { ...record };
  delete next[key];
  return next;
}

function removeFromSet(set: Set<string>, key: string): Set<string> {
  if (!set.has(key)) return set;
  const next = new Set(set);
  next.delete(key);
  return next;
}

function sameFileTreeRoot(left: FileTreeRoot, right: FileTreeRoot): boolean {
  return (
    left.repoId === right.repoId &&
    left.repoName === right.repoName &&
    left.absolutePath === right.absolutePath &&
    left.rootKind === right.rootKind
  );
}

function sameFileTreeEntry(left: FileTreeEntry, right: FileTreeEntry): boolean {
  return (
    left.name === right.name &&
    left.relativePath === right.relativePath &&
    left.absolutePath === right.absolutePath &&
    left.kind === right.kind &&
    left.isIgnored === right.isIgnored &&
    left.isIndexExcluded === right.isIndexExcluded &&
    left.isSymlink === right.isSymlink &&
    left.hasChildren === right.hasChildren
  );
}

function reconcileItems<T>(
  previous: T[],
  incoming: T[],
  keyOf: (item: T) => string,
  equals: (left: T, right: T) => boolean,
): T[] {
  const previousByKey = new Map(previous.map((item) => [keyOf(item), item]));
  const reconciled = incoming.map((item) => {
    const existing = previousByKey.get(keyOf(item));
    return existing && equals(existing, item) ? existing : item;
  });
  return previous.length === reconciled.length &&
    reconciled.every((item, index) => item === previous[index])
    ? previous
    : reconciled;
}

function reconcileRootsResponse(
  previous: FileTreeRootsResponse | undefined,
  incoming: FileTreeRootsResponse,
): FileTreeRootsResponse {
  if (!previous) return incoming;
  const roots = reconcileItems(
    previous.roots,
    incoming.roots,
    (root) => root.repoId,
    sameFileTreeRoot,
  );
  return roots === previous.roots ? previous : { roots };
}

function reconcileDirectoryResponse(
  previous: FileTreeDirectoryResponse | undefined,
  incoming: FileTreeDirectoryResponse,
): FileTreeDirectoryResponse {
  if (!previous) return incoming;
  const entries = reconcileItems(
    previous.entries,
    incoming.entries,
    (entry) => `${entry.kind}:${entry.relativePath}`,
    sameFileTreeEntry,
  );
  return entries === previous.entries ? previous : { entries };
}

const inFlightRootsRequests = new Map<string, Promise<void>>();
const MAX_INVALIDATED_ROOTS_RETRIES = 2;

type FilesRendererEvidenceEvent = {
  key: string;
  operation: 'roots' | 'directory';
  version: number;
  request: number;
  phase: 'started' | 'success' | 'failed' | 'discarded';
};
const filesEvidence = createBoundedReadEvidence<FilesRendererEvidenceEvent>();
let filesRequestSequence = 0;

export const FILE_INDEX_RELEASED_ALLOWANCE = 2;

const fileIndexRetainCounts = new Map<string, number>();
const releasedFileIndexKeys: string[] = [];

function removeReleasedFileIndexKey(key: string): void {
  const index = releasedFileIndexKeys.indexOf(key);
  if (index !== -1) releasedFileIndexKeys.splice(index, 1);
}

function hasResidentFileIndexState(key: string): boolean {
  const state = useFileListStore.getState();
  return (
    key in state.indexCache ||
    key in state.indexErrors ||
    state.indexLoading.has(key)
  );
}

function enforceReleasedFileIndexAllowance(): void {
  const evicted: string[] = [];
  while (releasedFileIndexKeys.length > FILE_INDEX_RELEASED_ALLOWANCE) {
    const key = releasedFileIndexKeys.shift();
    if (key === undefined) break;
    if ((fileIndexRetainCounts.get(key) ?? 0) > 0) continue;
    evicted.push(key);
  }
  if (evicted.length === 0) return;
  useFileListStore.setState((state) => {
    const indexCache = { ...state.indexCache };
    const indexErrors = { ...state.indexErrors };
    const indexVersions = { ...state.indexVersions };
    const indexLoading = new Set(state.indexLoading);
    for (const key of evicted) {
      delete indexCache[key];
      delete indexErrors[key];
      indexLoading.delete(key);
      indexVersions[key] = (state.indexVersions[key] ?? 0) + 1;
    }
    return { indexCache, indexErrors, indexVersions, indexLoading };
  });
}

let releasedFileIndexEnforcementQueued = false;

function scheduleReleasedFileIndexEnforcement(): void {
  if (releasedFileIndexEnforcementQueued) return;
  releasedFileIndexEnforcementQueued = true;
  void Promise.resolve().then((): void => {
    releasedFileIndexEnforcementQueued = false;
    enforceReleasedFileIndexAllowance();
  });
}

function noteReleasedFileIndex(key: string): void {
  if ((fileIndexRetainCounts.get(key) ?? 0) > 0) return;
  removeReleasedFileIndexKey(key);
  if (!hasResidentFileIndexState(key)) return;
  releasedFileIndexKeys.push(key);
  scheduleReleasedFileIndexEnforcement();
}

export function retainFileIndex(key: string): () => void {
  fileIndexRetainCounts.set(key, (fileIndexRetainCounts.get(key) ?? 0) + 1);
  removeReleasedFileIndexKey(key);
  let released = false;
  return (): void => {
    if (released) return;
    released = true;
    const count = (fileIndexRetainCounts.get(key) ?? 0) - 1;
    if (count > 0) {
      fileIndexRetainCounts.set(key, count);
      return;
    }
    fileIndexRetainCounts.delete(key);
    noteReleasedFileIndex(key);
  };
}

export function useRetainFileIndex(key: string | null): void {
  useEffect((): (() => void) | undefined => {
    if (key === null) return undefined;
    return retainFileIndex(key);
  }, [key]);
}

export async function withRetainedFileIndex<T>(
  key: string,
  read: () => Promise<T>,
): Promise<T> {
  const release = retainFileIndex(key);
  try {
    return await read();
  } finally {
    release();
  }
}

async function loadFileIndex(
  key: string,
  worktreeKey: string,
  request: () => Promise<FileIndexResponse>,
): Promise<void> {
  const { getState, setState } = useFileListStore;
  const version = (getState().indexVersions[key] ?? 0) + 1;

  setState((state) => ({
    indexVersions: { ...state.indexVersions, [key]: version },
    indexErrors: omitKey(state.indexErrors, key),
    indexLoading: new Set(state.indexLoading).add(key),
  }));

  let committed = false;
  try {
    const data = await request();
    setState((state) => {
      if ((state.indexVersions[key] ?? 0) !== version) return state;
      committed = true;
      return {
        indexCache: {
          ...state.indexCache,
          [key]: { data, fetchedAt: Date.now() },
        },
        indexErrors: omitKey(state.indexErrors, key),
        indexLoading: removeFromSet(state.indexLoading, key),
        directoryErrors: withoutSleepingErrors(
          state.directoryErrors,
          worktreeKey,
        ),
        sandboxNotAwake: omitKey(state.sandboxNotAwake, worktreeKey),
      };
    });
  } catch (error: unknown) {
    setState((state) => {
      if ((state.indexVersions[key] ?? 0) !== version) return state;
      committed = true;
      return {
        indexErrors: {
          ...state.indexErrors,
          [key]:
            error instanceof Error ? error.message : 'Unable to load files.',
        },
        indexLoading: removeFromSet(state.indexLoading, key),
        sandboxNotAwake: withSandboxNotAwake(
          state.sandboxNotAwake,
          worktreeKey,
          error,
        ),
      };
    });
  }
  if (committed) noteReleasedFileIndex(key);
}

export const useFileListStore = create<FileListState>((set, get) => ({
  indexCache: {},
  indexErrors: {},
  indexLoading: new Set<string>(),
  indexVersions: {},

  rootsCache: {},
  rootsErrors: {},
  rootsLoading: new Set<string>(),
  rootsVersions: {},

  directoryCache: {},
  directoryErrors: {},
  directoryLoading: new Set<string>(),
  directoryVersions: {},

  sandboxNotAwake: {},

  fileTreeExpandedPaths: {},
  fileTreeScrollPositions: {},

  fetchFileIndex: (projectId, worktreeId): Promise<void> =>
    loadFileIndex(
      getWorktreeCacheKey(projectId, worktreeId),
      getWorktreeCacheKey(projectId, worktreeId),
      () =>
        workspaceFileSourceFor(worktreeId).getFileIndex({
          projectId,
          worktreeId,
        }),
    ),

  fetchFileTreeIndex: (projectId, worktreeId): Promise<void> =>
    loadFileIndex(
      getFileTreeIndexCacheKey(projectId, worktreeId),
      getWorktreeCacheKey(projectId, worktreeId),
      () =>
        workspaceFileSourceFor(worktreeId).getFileIndex({
          projectId,
          worktreeId,
          purpose: 'file-explorer',
        }),
    ),

  fetchFileTreeRoots: (projectId, worktreeId): Promise<void> => {
    const key = getWorktreeCacheKey(projectId, worktreeId);
    const existing = inFlightRootsRequests.get(key);
    if (existing) return existing;

    const loadRoots = async (): Promise<boolean> => {
      const version = (get().rootsVersions[key] ?? 0) + 1;
      let committed = false;
      const event = {
        key,
        operation: 'roots' as const,
        version,
        request: ++filesRequestSequence,
      };
      filesEvidence.record({ ...event, phase: 'started' });

      set((state) => ({
        rootsVersions: { ...state.rootsVersions, [key]: version },
        rootsErrors: omitKey(state.rootsErrors, key),
        rootsLoading: new Set(state.rootsLoading).add(key),
      }));

      try {
        const incoming = await workspaceFileSourceFor(
          worktreeId,
        ).getFileTreeRoots({
          projectId,
          worktreeId,
        });
        set((state) => {
          if ((state.rootsVersions[key] ?? 0) !== version) {
            filesEvidence.record({ ...event, phase: 'discarded' });
            return state;
          }
          filesEvidence.record({ ...event, phase: 'success' });
          committed = true;
          const data = reconcileRootsResponse(
            state.rootsCache[key]?.data,
            incoming,
          );
          return {
            rootsCache: {
              ...state.rootsCache,
              [key]: { data, fetchedAt: Date.now() },
            },
            rootsErrors: omitKey(state.rootsErrors, key),
            rootsLoading: removeFromSet(state.rootsLoading, key),
          };
        });
      } catch (error: unknown) {
        set((state) => {
          if ((state.rootsVersions[key] ?? 0) !== version) {
            filesEvidence.record({ ...event, phase: 'discarded' });
            return state;
          }
          filesEvidence.record({ ...event, phase: 'failed' });
          committed = true;
          return {
            rootsErrors: {
              ...state.rootsErrors,
              [key]:
                error instanceof Error
                  ? error.message
                  : 'Unable to load files.',
            },
            rootsLoading: removeFromSet(state.rootsLoading, key),
            sandboxNotAwake: withSandboxNotAwake(
              state.sandboxNotAwake,
              key,
              error,
            ),
          };
        });
      }
      return committed;
    };

    let settle: () => void = () => undefined;
    const request = new Promise<void>((resolve) => {
      settle = resolve;
    });
    inFlightRootsRequests.set(key, request);
    void (async (): Promise<void> => {
      try {
        for (let attempt = 0; attempt <= MAX_INVALIDATED_ROOTS_RETRIES;) {
          if (await loadRoots()) return;
          attempt += 1;
          const replacement = inFlightRootsRequests.get(key);
          if (replacement !== undefined && replacement !== request) {
            await replacement;
            return;
          }
          inFlightRootsRequests.set(key, request);
        }
      } finally {
        if (inFlightRootsRequests.get(key) === request) {
          inFlightRootsRequests.delete(key);
        }
        settle();
      }
    })();
    return request;
  },

  fetchFileTreeDirectory: async (
    projectId,
    worktreeId,
    repoId,
    relativeDir,
  ): Promise<void> => {
    const key = getDirectoryCacheKey(
      projectId,
      worktreeId,
      repoId,
      relativeDir,
    );
    const worktreeKey = getWorktreeCacheKey(projectId, worktreeId);
    const source = workspaceFileSourceFor(worktreeId);
    const requestedAt = fileTreeSequenceNow();
    const version = (get().directoryVersions[key] ?? 0) + 1;
    const event = {
      key,
      operation: 'directory' as const,
      version,
      request: ++filesRequestSequence,
    };
    filesEvidence.record({ ...event, phase: 'started' });

    set((state) => ({
      directoryVersions: { ...state.directoryVersions, [key]: version },
      directoryErrors: omitKey(state.directoryErrors, key),
      directoryLoading: new Set(state.directoryLoading).add(key),
    }));

    try {
      const incoming = await source.getFileTreeDirectory({
        projectId,
        worktreeId,
        repoId,
        relativeDir,
      });
      set((state) => {
        if ((state.directoryVersions[key] ?? 0) !== version) {
          filesEvidence.record({ ...event, phase: 'discarded' });
          return state;
        }
        filesEvidence.record({ ...event, phase: 'success' });
        const data = reconcileDirectoryResponse(
          state.directoryCache[key]?.data,
          withoutDeletedEntries(
            key,
            incoming,
            source.onThisComputer ? requestedAt : null,
          ),
        );
        return {
          directoryCache: {
            ...state.directoryCache,
            [key]: { data, fetchedAt: Date.now() },
          },
          directoryErrors: withoutSleepingErrors(
            omitKey(state.directoryErrors, key),
            worktreeKey,
          ),
          directoryLoading: removeFromSet(state.directoryLoading, key),
          sandboxNotAwake: omitKey(state.sandboxNotAwake, worktreeKey),
        };
      });
    } catch (error: unknown) {
      set((state) => {
        if ((state.directoryVersions[key] ?? 0) !== version) {
          filesEvidence.record({ ...event, phase: 'discarded' });
          return state;
        }
        filesEvidence.record({ ...event, phase: 'failed' });
        return {
          directoryErrors: {
            ...state.directoryErrors,
            [key]: loadErrorOf(error, "Couldn't load this folder."),
          },
          directoryLoading: removeFromSet(state.directoryLoading, key),
          sandboxNotAwake: withSandboxNotAwake(
            state.sandboxNotAwake,
            worktreeKey,
            error,
          ),
        };
      });
    }
  },

  setFileTreeExpandedPaths: (
    projectId,
    worktreeId,
    paths,
    uiStateScope,
  ): void => {
    const key = getFileTreeUiStateKey(projectId, worktreeId, uiStateScope);
    set((state) => ({
      fileTreeExpandedPaths: {
        ...state.fileTreeExpandedPaths,
        [key]: new Set(paths),
      },
    }));
  },

  toggleFileTreeExpandedPath: (
    projectId,
    worktreeId,
    path,
    uiStateScope,
  ): void => {
    const key = getFileTreeUiStateKey(projectId, worktreeId, uiStateScope);
    set((state) => {
      const nextPaths = new Set(state.fileTreeExpandedPaths[key] ?? []);
      if (nextPaths.has(path)) {
        nextPaths.delete(path);
      } else {
        nextPaths.add(path);
      }
      return {
        fileTreeExpandedPaths: {
          ...state.fileTreeExpandedPaths,
          [key]: nextPaths,
        },
      };
    });
  },

  setFileTreeScrollPosition: (
    projectId,
    worktreeId,
    scrollTop,
    uiStateScope,
  ): void => {
    const key = getFileTreeUiStateKey(projectId, worktreeId, uiStateScope);
    set((state) => ({
      fileTreeScrollPositions: {
        ...state.fileTreeScrollPositions,
        [key]: scrollTop,
      },
    }));
  },

  removeFileTreeEntries: (
    projectId,
    worktreeId,
    repoId,
    relativePaths,
  ): void => {
    const tombstone: DeletedEntryTombstone = {
      expiresAt: Date.now() + DELETED_ENTRY_TOMBSTONE_MS,
      deletedAt: fileTreeSequenceNow(),
    };
    for (const relativePath of relativePaths) {
      const parentKey = getDirectoryCacheKey(
        projectId,
        worktreeId,
        repoId,
        parentRelativePath(relativePath),
      );
      const tombstones =
        deletedEntryTombstones.get(parentKey) ??
        new Map<string, DeletedEntryTombstone>();
      tombstones.set(relativePath, tombstone);
      deletedEntryTombstones.set(parentKey, tombstones);
    }
    set((state) => {
      const next: DirectoryListings = {
        directoryCache: { ...state.directoryCache },
        directoryErrors: { ...state.directoryErrors },
        directoryVersions: { ...state.directoryVersions },
        directoryLoading: new Set(state.directoryLoading),
      };
      for (const relativePath of relativePaths) {
        const key = (dir: string): string =>
          getDirectoryCacheKey(projectId, worktreeId, repoId, dir);
        dropFromParentListing(
          next.directoryCache,
          key(parentRelativePath(relativePath)),
          relativePath,
        );
        forgetListingsUnder(next, key(relativePath));
      }
      return next;
    });
  },

  retireFileTreeTombstones: (projectId, worktreeId, which): void => {
    const directoryPrefix = `${getWorktreeCacheKey(projectId, worktreeId)}::`;
    if ('deletedBefore' in which) {
      for (const [key, tombstones] of deletedEntryTombstones) {
        if (!key.startsWith(directoryPrefix)) continue;
        for (const [path, tombstone] of tombstones)
          if (tombstone.deletedAt < which.deletedBefore)
            tombstones.delete(path);
        if (tombstones.size === 0) deletedEntryTombstones.delete(key);
      }
      return;
    }
    for (const { repoId, relativePath } of which.entries) {
      for (
        let path = relativePath;
        path !== '';
        path = parentRelativePath(path)
      ) {
        const key = getDirectoryCacheKey(
          projectId,
          worktreeId,
          repoId,
          parentRelativePath(path),
        );
        const tombstones = deletedEntryTombstones.get(key);
        tombstones?.delete(path);
        if (tombstones?.size === 0) deletedEntryTombstones.delete(key);
      }
    }
  },

  clearSandboxNotAwake: (projectId, worktreeId): void => {
    const worktreeKey = getWorktreeCacheKey(projectId, worktreeId);
    set((state) => ({
      directoryErrors: withoutSleepingErrors(
        state.directoryErrors,
        worktreeKey,
      ),
      sandboxNotAwake: omitKey(state.sandboxNotAwake, worktreeKey),
    }));
  },

  markFileTreeStale: (projectId, worktreeId): void => {
    const worktreeKey = getWorktreeCacheKey(projectId, worktreeId);
    const explorerIndexKey = getFileTreeIndexCacheKey(projectId, worktreeId);
    const directoryPrefix = `${worktreeKey}::`;
    set((state) => {
      const indexCache = { ...state.indexCache };
      for (const key of [worktreeKey, explorerIndexKey]) {
        const entry = indexCache[key];
        if (entry) indexCache[key] = { ...entry, fetchedAt: 0 };
      }
      const rootsCache = { ...state.rootsCache };
      const rootEntry = rootsCache[worktreeKey];
      if (rootEntry) {
        rootsCache[worktreeKey] = { ...rootEntry, fetchedAt: 0 };
      }
      const directoryCache = { ...state.directoryCache };
      for (const [key, entry] of Object.entries(directoryCache)) {
        if (key.startsWith(directoryPrefix)) {
          directoryCache[key] = { ...entry, fetchedAt: 0 };
        }
      }
      return { indexCache, rootsCache, directoryCache };
    });
  },

  invalidate: (projectId, worktreeId): void => {
    const worktreeKey = getWorktreeCacheKey(projectId, worktreeId);
    const explorerIndexKey = getFileTreeIndexCacheKey(projectId, worktreeId);
    const directoryPrefix = `${worktreeKey}::`;
    inFlightRootsRequests.delete(worktreeKey);
    removeReleasedFileIndexKey(worktreeKey);
    removeReleasedFileIndexKey(explorerIndexKey);

    set((state) => {
      const nextIndexCache = omitKey(state.indexCache, worktreeKey);
      delete nextIndexCache[explorerIndexKey];
      const nextIndexErrors = omitKey(state.indexErrors, worktreeKey);
      delete nextIndexErrors[explorerIndexKey];
      const nextIndexVersions = {
        ...state.indexVersions,
        [worktreeKey]: (state.indexVersions[worktreeKey] ?? 0) + 1,
        [explorerIndexKey]: (state.indexVersions[explorerIndexKey] ?? 0) + 1,
      };
      const nextIndexLoading = removeFromSet(
        removeFromSet(state.indexLoading, worktreeKey),
        explorerIndexKey,
      );

      const nextRootsCache = omitKey(state.rootsCache, worktreeKey);
      const nextRootsErrors = omitKey(state.rootsErrors, worktreeKey);
      const nextRootsVersions = {
        ...state.rootsVersions,
        [worktreeKey]: (state.rootsVersions[worktreeKey] ?? 0) + 1,
      };
      const nextRootsLoading = removeFromSet(state.rootsLoading, worktreeKey);

      const nextDirectoryCache: Record<string, CachedDirectoryEntry> = {};
      for (const [key, value] of Object.entries(state.directoryCache)) {
        if (!key.startsWith(directoryPrefix)) {
          nextDirectoryCache[key] = value;
        }
      }
      const nextDirectoryErrors: Record<string, FileTreeLoadError> = {};
      for (const [key, value] of Object.entries(state.directoryErrors)) {
        if (!key.startsWith(directoryPrefix)) {
          nextDirectoryErrors[key] = value;
        }
      }
      const nextDirectoryVersions: Record<string, number> = {};
      for (const [key, value] of Object.entries(state.directoryVersions)) {
        nextDirectoryVersions[key] = key.startsWith(directoryPrefix)
          ? value + 1
          : value;
      }
      const nextDirectoryLoading = new Set<string>();
      state.directoryLoading.forEach((key) => {
        if (!key.startsWith(directoryPrefix)) {
          nextDirectoryLoading.add(key);
        }
      });

      return {
        indexCache: nextIndexCache,
        indexErrors: nextIndexErrors,
        indexVersions: nextIndexVersions,
        indexLoading: nextIndexLoading,
        rootsCache: nextRootsCache,
        rootsErrors: nextRootsErrors,
        rootsVersions: nextRootsVersions,
        rootsLoading: nextRootsLoading,
        directoryCache: nextDirectoryCache,
        directoryErrors: nextDirectoryErrors,
        directoryVersions: nextDirectoryVersions,
        directoryLoading: nextDirectoryLoading,
        sandboxNotAwake: omitKey(state.sandboxNotAwake, worktreeKey),
      };
    });
  },

  invalidateAll: (): void => {
    inFlightRootsRequests.clear();
    releasedFileIndexKeys.length = 0;
    deletedEntryTombstones.clear();
    set((state) => {
      const bumpEvery = (
        versions: Record<string, number>,
      ): Record<string, number> => {
        const next: Record<string, number> = {};
        for (const [key, value] of Object.entries(versions)) {
          next[key] = value + 1;
        }
        return next;
      };
      return {
        indexCache: {},
        indexErrors: {},
        indexLoading: new Set<string>(),
        indexVersions: bumpEvery(state.indexVersions),
        rootsCache: {},
        rootsErrors: {},
        rootsLoading: new Set<string>(),
        rootsVersions: bumpEvery(state.rootsVersions),
        directoryCache: {},
        directoryErrors: {},
        directoryLoading: new Set<string>(),
        directoryVersions: bumpEvery(state.directoryVersions),
        sandboxNotAwake: {},
      };
    });
  },
}));

export type { CachedIndexEntry, CachedRootsEntry, CachedDirectoryEntry };

export type FilesRendererEvidenceTarget = {
  projectId: string;
  worktreeId: string;
} & (
  | { operation: 'roots' }
  | { operation: 'directory'; repoId: string; relativeDir: string }
);

export interface FilesRendererEvidenceSnapshot extends ReadEvidenceSnapshot<
  Omit<FilesRendererEvidenceEvent, 'key'> & { matchesTarget: boolean }
> {
  source: 'desktop-renderer-file-list-store-v1';
  version: number;
  settled: boolean;
  hasError: boolean;
  currentSuccess: boolean;
  itemCount: number;
}

export function snapshotFilesRendererEvidence(
  target: FilesRendererEvidenceTarget,
  after?: ReadEvidenceCursor,
): FilesRendererEvidenceSnapshot {
  const state = useFileListStore.getState();
  const roots = target.operation === 'roots';
  const key =
    target.operation === 'roots'
      ? getWorktreeCacheKey(target.projectId, target.worktreeId)
      : getDirectoryCacheKey(
          target.projectId,
          target.worktreeId,
          target.repoId,
          target.relativeDir,
        );
  const version =
    (roots ? state.rootsVersions : state.directoryVersions)[key] ?? 0;
  const cache = roots ? state.rootsCache[key] : state.directoryCache[key];
  const settled = !(roots ? state.rootsLoading : state.directoryLoading).has(
    key,
  );
  const hasError = key in (roots ? state.rootsErrors : state.directoryErrors);
  const snapshot = filesEvidence.snapshot(after);
  const entries = snapshot.entries.map(({ key: entryKey, ...entry }) => ({
    ...entry,
    matchesTarget: entryKey === key && entry.operation === target.operation,
  }));
  const targetEntries = entries.filter((entry) => entry.matchesTarget);
  const success = targetEntries.find(
    (entry) => entry.version === version && entry.phase === 'success',
  );
  const starts = targetEntries.filter((entry) => entry.phase === 'started');
  const finished = new Set(
    targetEntries
      .filter((entry) => entry.phase !== 'started')
      .map((entry) => entry.request),
  );
  return {
    source: 'desktop-renderer-file-list-store-v1',
    ...snapshot,
    entries,
    version,
    settled,
    hasError,
    currentSuccess:
      snapshot.complete &&
      success !== undefined &&
      starts.some((entry) => entry.request === success.request) &&
      starts.every((entry) => finished.has(entry.request)) &&
      settled &&
      !hasError &&
      !isFileTreeCacheStale(cache),
    itemCount: roots
      ? (state.rootsCache[key]?.data.roots.length ?? 0)
      : (state.directoryCache[key]?.data.entries.length ?? 0),
  };
}

const evidenceGlobal: PropertyDescriptorMap = {
  __CANOPY_FILES_RENDERER_EVIDENCE__: {
    value: Object.freeze({ snapshot: snapshotFilesRendererEvidence }),
  },
};
if (
  Object.keys(evidenceGlobal).every(
    (key) => !Object.getOwnPropertyDescriptor(globalThis, key),
  )
) {
  Object.defineProperties(globalThis, evidenceGlobal);
}
