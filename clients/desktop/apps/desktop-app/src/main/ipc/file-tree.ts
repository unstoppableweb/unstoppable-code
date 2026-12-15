import { AppErrorErrnoSchema } from '@canopy/protocol/app-errors';
import { classifyError } from '@canopy/protocol/app-errors/classification';
import { safeErrorProperty } from '@canopy/desktop-shared/ipc/app-error-rejection';
import { IdentifierValidationError } from '../lib/identifier-validation-error';
import type { IpcMainInvokeEvent } from 'electron';
import { DESKTOP_FILE_IMAGE_SAVE_SUPPORT } from '@canopy/protocol/file-image-save';
import { posix, resolve, sep, win32 } from 'node:path';
import {
  WORKER_FILESYSTEM_GRANTS,
  type CanopyCallerDescriptor,
  type CanopyStreamCursor,
  type WorkerFilesystemRootsListResult,
} from '@canopy/protocol/canopy-core';
import { CanopyOperationError } from '@canopy/core-runtime/runtime/errors';
import { allocateAttachmentsRootId } from '@canopy/core-runtime/node';
import {
  IPC_CHANNELS,
  type FileTreeChangeEvent,
  type FileIndexRequest,
  type FileIndexResponse,
  type FileTreeDirectoryRequest,
  type FileTreeDirectoryResponse,
  type FileTreeMutationRequest,
  type FileTreeMutationResponse,
  type FileTreeRootsRequest,
  type FileTreeRootsResponse,
} from '@canopy/desktop-shared/types';
import type { DesktopCanopyDispatcher } from '../canopy-runtime/desktop-runtime';
import { toLegacyFileTreeMutationError } from '../canopy-runtime/worker-filesystem-mutation-adapter';
import { legacyOperationError } from '../canopy-runtime/daemon-error-carrier';
import { legacyFilesReadUnavailable } from '../canopy-runtime/daemon-files-route';
import {
  MAX_CHURN_REATTACHES,
  STABLE_REATTACH_MS,
} from '../canopy-runtime/daemon-watch-route';

import { RemoteControlServiceError } from '../services/remote-control-service-error';
import { registerIpcHandler } from './register';
import { sendToWebContents } from '../lib/web-contents-send';
import { validateId } from '../lib/validation';
import { isWritableScope } from '../lib/read-only-scope';
import { remoteBridgeCommitGuard } from '../remote-control/host/bridge-window';

/** Delay before reopening a daemon-routed root the route ended (CAN-3166). */
export const FILE_TREE_REOPEN_DELAY_MS = 300;

export type DesktopIpcCallerResolver = (
  event: IpcMainInvokeEvent,
) => CanopyCallerDescriptor;

export function rethrowLegacyFileTreeError(error: unknown): never {
  const outage = legacyFilesReadUnavailable(error);
  if (outage) throw outage;
  if (error instanceof CanopyOperationError) {
    if (error.runtimeCause instanceof Error) {
      throw error.runtimeCause;
    }
    // A daemon failure has no cause here; keep its allowlisted system code
    // (CAN-7114) so the reported error has it. Never a message or path.
    const errno = AppErrorErrnoSchema.safeParse(
      safeErrorProperty(error.payload.details, 'errno'),
    );
    throw Object.assign(
      legacyOperationError(error),
      errno.success ? { code: errno.data } : {},
    );
  }
  throw error;
}

/** file-index:get's legacy error: a root or search that changed while it ran. */
export function rethrowLegacyFileIndexError(error: unknown): never {
  if (error instanceof CanopyOperationError) {
    const { code } = error.payload;
    if (
      code === 'worker.filesystem.roots.notFound' ||
      code === 'worker.filesystem.roots.revisionConflict' ||
      code === 'worker.filesystem.search.notFound' ||
      code === 'worker.filesystem.search.revisionConflict'
    ) {
      const legacy =
        error.runtimeCause instanceof Error
          ? error.runtimeCause
          : legacyOperationError(error);
      throw classifyError(legacy, 'external.state_changed');
    }
  }
  return rethrowLegacyFileTreeError(error);
}

const FILE_TREE_CHANGE_DEBOUNCE_MS = 120;

type FileTreeWatchSender = IpcMainInvokeEvent['sender'];

type FileTreeWatchHandle = Awaited<
  ReturnType<DesktopCanopyDispatcher['openFileTreeWatchForLegacyIpc']>
>['handle'];

/** One renderer's watch of one worktree, across one stream per watched root. */
interface FileTreeWatchEntry {
  closed: boolean;
  handles: Set<FileTreeWatchHandle>;
  reopenTimers: Set<ReturnType<typeof setTimeout>>;
  timer: ReturnType<typeof setTimeout> | null;
  changeCount: number;
  /** Cursors already counted; a nested root repeats its outer root's items. */
  counted: Set<string>;
}

function closeFileTreeWatch(entry: FileTreeWatchEntry): void {
  entry.closed = true;
  for (const timer of entry.reopenTimers) clearTimeout(timer);
  entry.reopenTimers.clear();
  for (const handle of Array.from(entry.handles)) handle.close();
  entry.handles.clear();
  if (entry.timer !== null) {
    clearTimeout(entry.timer);
    entry.timer = null;
  }
}

function isPathInside(parent: string, candidate: string): boolean {
  return candidate.startsWith(
    parent.endsWith(sep) ? parent : `${parent}${sep}`,
  );
}

/**
 * Roots to stream: every listed root not nested inside another (one recursive
 * native watch covers them), plus the attachments root while it is hidden, so
 * its first file still reaches the explorer.
 */
function fileTreeWatchRootIds(
  canonical: WorkerFilesystemRootsListResult,
  legacy: FileTreeRootsResponse,
): { rootIds: string[]; hiddenAttachmentsRootId: string | null } {
  const rootPaths = resolveLegacyRootPaths(legacy);
  const roots = canonical.roots
    .map((root) => ({
      fileRootId: root.fileRootId,
      path: resolve(requireLegacyRootPath(rootPaths, root.fileRootId)),
    }))
    .sort((left, right) => left.path.length - right.path.length);
  const outermost = roots.filter(
    (root, index) =>
      !roots
        .slice(0, index)
        .some(
          (parent) =>
            parent.path === root.path || isPathInside(parent.path, root.path),
        ),
  );
  return {
    rootIds: outermost.map((root) => root.fileRootId),
    hiddenAttachmentsRootId: canonical.roots.some(
      (root) => root.kind === 'attachments',
    )
      ? null
      : allocateAttachmentsRootId(
          new Set(canonical.roots.map((root) => root.fileRootId)),
        ),
  };
}

function cursorKey(cursor: CanopyStreamCursor): string {
  return `${cursor.daemonEpoch}:${cursor.sequence}`;
}

function isNotFound(error: unknown): boolean {
  return (
    error instanceof CanopyOperationError && error.payload.kind === 'not_found'
  );
}

/** Counts each change once and sends one event per 120 ms window. */
function countFileTreeChange(
  entry: FileTreeWatchEntry,
  cursor: CanopyStreamCursor,
  eventCount: number,
  onChange: (changeCount: number) => void,
): void {
  const key = cursorKey(cursor);
  if (entry.closed || entry.counted.has(key)) return;
  entry.counted.add(key);
  entry.changeCount += eventCount;
  entry.timer ??= setTimeout(() => {
    entry.timer = null;
    const changeCount = entry.changeCount;
    entry.changeCount = 0;
    entry.counted.clear();
    if (!entry.closed) onChange(changeCount);
  }, FILE_TREE_CHANGE_DEBOUNCE_MS);
}

/**
 * Opens one watch stream per watched root (routed through the daemon on
 * selected hosts, or in process otherwise) and resolves once every stream is
 * attached. A failure closes the whole entry's streams.
 */
async function openFileTreeWatchStreams(
  dispatcher: DesktopCanopyDispatcher,
  entry: FileTreeWatchEntry,
  request: FileTreeRootsRequest,
  caller: CanopyCallerDescriptor,
  onChange: (changeCount: number) => void,
  sender: FileTreeWatchSender,
): Promise<void> {
  const scope = {
    workspaceId: request.projectId,
    worktreeId: request.worktreeId,
  };
  const route = { sender };
  // Reopens of each root that ended after attaching, by time (CAN-3166).
  const reopenedAt = new Map<string, number[]>();
  function reopenRoot(
    fileRootId: string,
    mayBeAbsent: boolean,
    delay: number,
  ): void {
    if (entry.closed) return;
    const timer = setTimeout(() => {
      entry.reopenTimers.delete(timer);
      if (entry.closed) return;
      void openRoot(fileRootId, mayBeAbsent).then(
        () => {
          if (!entry.closed) onChange(1);
        },
        () => reopenRoot(fileRootId, mayBeAbsent, STABLE_REATTACH_MS),
      );
    }, delay);
    entry.reopenTimers.add(timer);
    timer.unref?.();
  }
  /**
   * Recover a daemon root without requiring another renderer watch-start:
   * the mounted explorer holds one shared watch for its whole lifetime.
   * Churn and terminal ends slow fresh attempts to once per 30 seconds;
   * sibling roots stay attached. In-process roots keep their existing policy.
   */
  function rootEnded(
    fileRootId: string,
    mayBeAbsent: boolean,
    error: { readonly retry: { readonly kind: string } } | null | undefined,
  ): void {
    if (entry.closed) return;
    const now = Date.now();
    const recent = (reopenedAt.get(fileRootId) ?? []).filter(
      (at) => now - at < STABLE_REATTACH_MS,
    );
    recent.push(now);
    reopenedAt.set(fileRootId, recent);
    onChange(1);
    reopenRoot(
      fileRootId,
      mayBeAbsent,
      !error ||
        error.retry.kind === 'never' ||
        recent.length >= MAX_CHURN_REATTACHES
        ? STABLE_REATTACH_MS
        : FILE_TREE_REOPEN_DELAY_MS,
    );
  }
  async function openRoot(
    fileRootId: string,
    mayBeAbsent: boolean,
  ): Promise<void> {
    const state: {
      handle?: FileTreeWatchHandle;
      ended: boolean;
      attached: boolean;
      isDaemonRouted?: () => boolean;
      endError?: Parameters<typeof rootEnded>[2];
    } = {
      ended: false,
      attached: false,
    };
    let opened: Awaited<
      ReturnType<DesktopCanopyDispatcher['openFileTreeWatchForLegacyIpc']>
    >;
    try {
      opened = await dispatcher.openFileTreeWatchForLegacyIpc(
        { scope, fileRootId },
        {
          caller,
          onFrame: (frame): void => {
            if (frame.kind === 'item')
              countFileTreeChange(
                entry,
                frame.cursor,
                frame.item.eventCount ?? 1,
                onChange,
              );
            else {
              if (state.ended) return;
              state.ended = true;
              state.endError = frame.error;
              if (state.handle) entry.handles.delete(state.handle);
              // An end before attaching is the attach failure below; one
              // after it is a stream the route gave up on.
              if (
                state.attached &&
                state.isDaemonRouted?.() === true &&
                !entry.closed
              )
                rootEnded(fileRootId, mayBeAbsent, frame.error);
            }
          },
        },
        route,
      );
    } catch (error) {
      // Same tolerance as an attach failure: a refusal at open of a root
      // that may be absent (the hidden attachments root) is not an error.
      if (!entry.closed && mayBeAbsent && isNotFound(error)) return;
      throw error;
    }
    state.handle = opened.handle;
    state.isDaemonRouted = opened.isDaemonRouted;
    if (entry.closed) {
      opened.handle.close();
      return;
    }
    if (!state.ended) entry.handles.add(opened.handle);
    try {
      await opened.attached;
      state.attached = true;
      if (state.ended && state.isDaemonRouted?.() === true && !entry.closed)
        rootEnded(fileRootId, mayBeAbsent, state.endError);
    } catch (error) {
      entry.handles.delete(opened.handle);
      opened.handle.close();
      if (entry.closed) return;
      // A scope without an attachments directory has no attachments root.
      if (mayBeAbsent && isNotFound(error)) {
        return;
      }
      throw error;
    }
  }
  // Where the watch itself is daemon-routed (CAN-3166), its roots come from
  // the same Files route. Elsewhere (Windows today) the watch stays in
  // process, so its roots are read directly, as before: that stream has no
  // daemon registration (CAN-4730).
  const roots = await dispatcher.queryFileTreeRootsForLegacyIpc(
    { scope },
    { caller },
    dispatcher.isFileTreeWatchDaemonRouted?.() === true ? route : undefined,
  );
  if (entry.closed) return;
  const watched = fileTreeWatchRootIds(
    roots.canonicalResult,
    roots.legacyResult,
  );
  await Promise.all([
    ...watched.rootIds.map((fileRootId) => openRoot(fileRootId, false)),
    ...(watched.hiddenAttachmentsRootId === null
      ? []
      : [openRoot(watched.hiddenAttachmentsRootId, true)]),
  ]);
}

function resolveLegacyRootPaths(
  response: FileTreeRootsResponse,
): ReadonlyMap<string, string> {
  const { roots } = response;
  return new Map(roots.map((root) => [root.repoId, root.absolutePath]));
}

function requireLegacyRootPath(
  rootPaths: ReadonlyMap<string, string>,
  fileRootId: string,
): string {
  const rootPath = rootPaths.get(fileRootId);
  if (rootPath === undefined) {
    throw new Error(`Unable to resolve local file root: ${fileRootId}`);
  }
  return rootPath;
}

function requireLegacyEntryPath(
  legacyEntries: ReadonlyMap<string, string>,
  relativePath: string,
): string {
  const isWindows = process.platform === 'win32';
  const normalizedInput = isWindows
    ? relativePath.replace(/\\/g, '/')
    : relativePath;
  if (
    (isWindows && win32.isAbsolute(relativePath)) ||
    posix.isAbsolute(normalizedInput) ||
    normalizedInput.split('/').some((segment) => segment === '..')
  ) {
    throw new Error('Invalid canonical file-tree relative path.');
  }
  const absolutePath = legacyEntries.get(relativePath);
  if (absolutePath === undefined) {
    throw new Error(`Unable to resolve local file-tree entry: ${relativePath}`);
  }
  return absolutePath;
}

function isCreateRequest(
  request: FileTreeMutationRequest | null | undefined,
): request is Extract<
  FileTreeMutationRequest,
  { operation: 'create-file' | 'create-directory' }
> {
  return (
    request?.operation === 'create-file' ||
    request?.operation === 'create-directory'
  );
}

function isTransferRequest(
  request: FileTreeMutationRequest | null | undefined,
): request is Extract<FileTreeMutationRequest, { operation: 'copy' | 'move' }> {
  return request?.operation === 'copy' || request?.operation === 'move';
}

export function registerFileTreeHandlers(
  dispatcher: DesktopCanopyDispatcher,
  resolveCaller: DesktopIpcCallerResolver,
): void {
  registerIpcHandler<[FileIndexRequest], FileIndexResponse>(
    IPC_CHANNELS.fileIndexGet,
    async (event, request) => {
      if (!request || typeof request !== 'object')
        throw classifyError(
          new Error('Expected a file-index request.'),
          'input.not_accepted',
        );
      try {
        validateId(request.projectId, 'projectId');
        validateId(request.worktreeId, 'worktreeId');
      } catch (error) {
        if (error instanceof IdentifierValidationError)
          throw classifyError(error, 'input.not_accepted');
        throw error;
      }
      try {
        return await dispatcher.queryFileIndexForLegacyIpc(
          request,
          { caller: resolveCaller(event) },
          { sender: event.sender },
        );
      } catch (error) {
        return rethrowLegacyFileIndexError(error);
      }
    },
  );

  registerIpcHandler<[FileTreeRootsRequest], FileTreeRootsResponse>(
    IPC_CHANNELS.fileTreeRoots,
    async (event, request) => {
      try {
        const { canonicalResult, legacyResult } =
          await dispatcher.queryFileTreeRootsForLegacyIpc(
            {
              scope: {
                workspaceId: request.projectId,
                worktreeId: request.worktreeId,
              },
            },
            { caller: resolveCaller(event) },
            { sender: event.sender },
          );
        const rootPaths = resolveLegacyRootPaths(legacyResult);
        return {
          ...(isWritableScope(request.projectId)
            ? { imageSaveSupport: DESKTOP_FILE_IMAGE_SAVE_SUPPORT }
            : {}),
          roots: canonicalResult.roots.map((root) => ({
            repoId: root.fileRootId,
            repoName: root.name,
            absolutePath: requireLegacyRootPath(rootPaths, root.fileRootId),
            rootKind: root.kind,
          })),
        };
      } catch (error) {
        return rethrowLegacyFileTreeError(error);
      }
    },
  );

  registerIpcHandler<[FileTreeDirectoryRequest], FileTreeDirectoryResponse>(
    IPC_CHANNELS.fileTreeDirectory,
    async (event, request) => {
      try {
        const { canonicalResult, legacyResult } =
          await dispatcher.queryFileTreeDirectoryForLegacyIpc(
            {
              scope: {
                workspaceId: request.projectId,
                worktreeId: request.worktreeId,
              },
              fileRootId: request.repoId,
              relativePath: request.relativeDir,
            },
            { caller: resolveCaller(event) },
            { sender: event.sender },
          );
        const legacyEntryPaths = new Map(
          legacyResult.entries.map((entry) => [
            entry.relativePath,
            entry.absolutePath,
          ]),
        );
        return {
          entries: canonicalResult.entries.map((entry) => ({
            name: entry.name,
            relativePath: entry.relativePath,
            absolutePath: requireLegacyEntryPath(
              legacyEntryPaths,
              entry.relativePath,
            ),
            kind: entry.kind,
            isIgnored: entry.isIgnored,
            isIndexExcluded: entry.isIndexExcluded,
            isSymlink: entry.isSymlink,
            hasChildren: entry.hasChildren,
          })),
          ...(canonicalResult.ignoreStateUnknown === true && {
            ignoreStateUnknown: true,
          }),
        };
      } catch (error) {
        return rethrowLegacyFileTreeError(error);
      }
    },
  );

  registerIpcHandler<[FileTreeMutationRequest], FileTreeMutationResponse>(
    IPC_CHANNELS.fileTreeMutate,
    async (event, request) => {
      if (isTransferRequest(request)) {
        validateId(request.projectId, 'projectId');
        validateId(request.worktreeId, 'worktreeId');
        try {
          const caller = resolveCaller(event);
          return await dispatcher.transferFileTreeEntryForLegacyIpc(
            request,
            { caller: { ...caller, grants: [WORKER_FILESYSTEM_GRANTS.write] } },
            { sender: event.sender },
          );
        } catch (error) {
          throw toLegacyFileTreeMutationError(error);
        }
      }
      if (isCreateRequest(request)) {
        validateId(request.projectId, 'projectId');
        validateId(request.worktreeId, 'worktreeId');
        try {
          const caller = resolveCaller(event);
          return await dispatcher.createFileTreeEntryForLegacyIpc(
            request,
            { caller: { ...caller, grants: [WORKER_FILESYSTEM_GRANTS.write] } },
            // CAN-9912: a paired controller's create goes to the daemon only
            // while its session may still commit, or is refused.
            {
              sender: event.sender,
              mayCommit: remoteBridgeCommitGuard(event.sender),
            },
          );
        } catch (error) {
          throw toLegacyFileTreeMutationError(error);
        }
      }
      if (request?.operation !== 'delete')
        throw new RemoteControlServiceError(
          'invalid_payload',
          'Unsupported file-tree mutation operation.',
        );
      validateId(request.projectId, 'projectId');
      validateId(request.worktreeId, 'worktreeId');
      try {
        const caller = resolveCaller(event);
        return await dispatcher.deleteFileTreeEntryForLegacyIpc(
          request,
          { caller: { ...caller, grants: [WORKER_FILESYSTEM_GRANTS.write] } },
          { sender: event.sender },
        );
      } catch (error) {
        throw toLegacyFileTreeMutationError(error);
      }
    },
  );

  const fileTreeWatches = new Map<string, FileTreeWatchEntry>();
  const fileTreeTeardownSenders = new Set<number>();
  const watchKey = (ownerId: number, request: FileTreeRootsRequest): string =>
    `${ownerId}:${request.projectId}/${request.worktreeId}`;
  const stopWatch = (key: string): void => {
    const entry = fileTreeWatches.get(key);
    if (!entry) return;
    fileTreeWatches.delete(key);
    closeFileTreeWatch(entry);
  };
  const ensureSenderTeardown = (sender: FileTreeWatchSender): void => {
    const ownerId = sender.id;
    if (fileTreeTeardownSenders.has(ownerId)) return;
    fileTreeTeardownSenders.add(ownerId);
    sender.once('destroyed', () => {
      fileTreeTeardownSenders.delete(ownerId);
      const prefix = `${ownerId}:`;
      for (const key of Array.from(fileTreeWatches.keys()))
        if (key.startsWith(prefix)) stopWatch(key);
    });
  };

  registerIpcHandler<[FileTreeRootsRequest], void>(
    IPC_CHANNELS.fileTreeWatchStart,
    async (event, request) => {
      validateId(request.projectId, 'projectId');
      validateId(request.worktreeId, 'worktreeId');
      const caller = resolveCaller(event);
      const { sender } = event;
      const key = watchKey(sender.id, request);
      stopWatch(key);
      // Registered synchronously, so a stop that arrives mid-start closes it.
      const entry: FileTreeWatchEntry = {
        closed: false,
        handles: new Set(),
        reopenTimers: new Set(),
        timer: null,
        changeCount: 0,
        counted: new Set(),
      };
      fileTreeWatches.set(key, entry);
      ensureSenderTeardown(sender);
      try {
        await openFileTreeWatchStreams(
          dispatcher,
          entry,
          request,
          caller,
          (changeCount) => {
            if (sender.isDestroyed()) return;
            const changeEvent: FileTreeChangeEvent = {
              ...request,
              changeCount,
            };
            sendToWebContents(
              sender,
              IPC_CHANNELS.fileTreeChanged,
              changeEvent,
            );
          },
          sender,
        );
      } catch (error) {
        if (fileTreeWatches.get(key) === entry) fileTreeWatches.delete(key);
        closeFileTreeWatch(entry);
        return rethrowLegacyFileTreeError(error);
      }
    },
  );

  registerIpcHandler<[FileTreeRootsRequest], void>(
    IPC_CHANNELS.fileTreeWatchStop,
    (event, request) => {
      validateId(request.projectId, 'projectId');
      validateId(request.worktreeId, 'worktreeId');
      stopWatch(watchKey(event.sender.id, request));
    },
  );
}
