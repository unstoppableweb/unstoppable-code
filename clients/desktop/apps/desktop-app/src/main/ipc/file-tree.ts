import { AppErrorErrnoSchema } from '@canopy/protocol/app-errors';
import { classifyError } from '@canopy/protocol/app-errors/classification';
import { safeErrorProperty } from '@canopy/desktop-shared/ipc/app-error-rejection';
import { hostOperatingSystem } from '@canopy/core-platform/host-platform';
import type { FileWatchUnavailableReason } from '@canopy/desktop-shared/lib/file-watch-unavailable';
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
import { RemoteControlServiceError } from '../services/remote-control-service-error';
import { registerIpcHandler } from './register';
import { logMainProcessWarn } from '../lib/main-process-logging';
import { sendToWebContents } from '../lib/web-contents-send';
import { validateId } from '../lib/validation';
import { isWritableScope } from '../lib/read-only-scope';
import { remoteBridgeCommitGuard } from '../remote-control/host/bridge-window';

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

interface FileTreeWatchEntry {
  readonly stop: AbortController;
  handles: Set<FileTreeWatchHandle>;
  timer: ReturnType<typeof setTimeout> | null;
  changeCount: number;
  counted: Set<string>;
  readonly unavailable: Map<string, string>;
}

function closeFileTreeWatch(entry: FileTreeWatchEntry): void {
  entry.stop.abort();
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

function fileTreeWatchUnavailable(
  entry: FileTreeWatchEntry,
): FileWatchUnavailableReason | undefined {
  const reasons = Array.from(entry.unavailable.values());
  if (reasons.length === 0) return undefined;
  if (reasons.every((reason) => reason === 'permission')) return 'permission';
  return hostOperatingSystem() === 'linux' ? 'linux-limit' : 'limit';
}

function isNotFound(error: unknown): boolean {
  return (
    error instanceof CanopyOperationError && error.payload.kind === 'not_found'
  );
}

function describeWatchError(error: unknown): string {
  if (error instanceof CanopyOperationError)
    return error.payload.code ?? error.payload.kind;
  const kind = safeErrorProperty(error, 'kind');
  return typeof kind === 'string' ? kind : 'unknown';
}

function countFileTreeChange(
  entry: FileTreeWatchEntry,
  key: string,
  eventCount: number,
  onChange: (changeCount: number) => void,
): void {
  if (entry.stop.signal.aborted || entry.counted.has(key)) return;
  entry.counted.add(key);
  entry.changeCount += eventCount;
  entry.timer ??= setTimeout(() => {
    entry.timer = null;
    const changeCount = entry.changeCount;
    entry.changeCount = 0;
    entry.counted.clear();
    if (!entry.stop.signal.aborted) onChange(changeCount);
  }, FILE_TREE_CHANGE_DEBOUNCE_MS);
}

const RECOVERED_CHANGE = 'recovered';

function mayReadRootsLater(error: unknown): boolean {
  return (
    legacyFilesReadUnavailable(error) !== undefined ||
    (error instanceof CanopyOperationError &&
      error.payload.kind === 'cancelled')
  );
}

interface FileTreeWatchListener {
  readonly onChange: (changeCount: number) => void;
  readonly onWaiting: () => void;
  readonly onRefused: (error: unknown) => void;
}

async function openFileTreeWatchStreams(
  dispatcher: DesktopCanopyDispatcher,
  entry: FileTreeWatchEntry,
  request: FileTreeRootsRequest,
  caller: CanopyCallerDescriptor,
  sender: FileTreeWatchSender,
  listener: FileTreeWatchListener,
): Promise<void> {
  const { onChange, onWaiting, onRefused } = listener;
  const stopped = entry.stop.signal;
  const scope = {
    workspaceId: request.projectId,
    worktreeId: request.worktreeId,
  };
  const recovered = (): void =>
    countFileTreeChange(entry, RECOVERED_CHANGE, 1, onChange);
  const readRoots = async (): Promise<{
    readonly watched: ReturnType<typeof fileTreeWatchRootIds>;
    readonly waited: boolean;
  }> => {
    for (let attempt = 0; ; attempt += 1) {
      try {
        const roots = await dispatcher.queryFileTreeRootsForLegacyIpc(
          { scope },
          { caller },
          { sender },
        );
        return {
          watched: fileTreeWatchRootIds(
            roots.canonicalResult,
            roots.legacyResult,
          ),
          waited: attempt > 0,
        };
      } catch (error) {
        if (stopped.aborted || !mayReadRootsLater(error)) throw error;
        onWaiting();
        await dispatcher.waitToReopenFileTreeWatch(stopped, attempt);
      }
    }
  };
  async function openRoot(
    fileRootId: string,
    mayBeAbsent: boolean,
  ): Promise<void> {
    const state: { ended: boolean; started: boolean } = {
      ended: false,
      started: false,
    };
    const reported: { reason: string | null } = { reason: null };
    const noteReported = (): void => {
      if (reported.reason === null) entry.unavailable.delete(fileRootId);
      else entry.unavailable.set(fileRootId, reported.reason);
    };
    const opened = await dispatcher.openFileTreeWatchForLegacyIpc(
      { scope, fileRootId },
      {
        caller,
        onFrame: (frame): void => {
          if (frame.kind === 'item') {
            const reason = frame.item.watchUnavailableReason;
            if (reason !== undefined) {
              reported.reason = reason;
              noteReported();
            }
            countFileTreeChange(
              entry,
              cursorKey(frame.cursor),
              frame.item.eventCount ?? 1,
              onChange,
            );
            return;
          }
          state.ended = true;
          if (
            state.started &&
            !stopped.aborted &&
            !(mayBeAbsent && frame.error?.kind === 'not_found') &&
            frame.error?.kind !== 'cancelled'
          )
            onRefused(frame.error);
        },
      },
      {
        sender,
        onReopening: () => {
          reported.reason = null;
        },
        onRecovered: () => {
          noteReported();
          recovered();
        },
      },
    );
    if (stopped.aborted) {
      opened.handle.close();
      return;
    }
    if (!state.ended) entry.handles.add(opened.handle);
    try {
      if ((await opened.started) === 'waiting') onWaiting();
      state.started = true;
    } catch (error) {
      entry.handles.delete(opened.handle);
      if (stopped.aborted || (mayBeAbsent && isNotFound(error))) return;
      throw error;
    }
  }
  const { watched, waited } = await readRoots();
  if (stopped.aborted) return;
  await Promise.all([
    ...watched.rootIds.map((fileRootId) => openRoot(fileRootId, false)),
    ...(watched.hiddenAttachmentsRootId === null
      ? []
      : [openRoot(watched.hiddenAttachmentsRootId, true)]),
  ]);
  if (waited) recovered();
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
    const stopAll = (): void => {
      const prefix = `${ownerId}:`;
      for (const key of Array.from(fileTreeWatches.keys()))
        if (key.startsWith(prefix)) stopWatch(key);
    };
    sender.on('did-navigate', stopAll);
    sender.on('render-process-gone', stopAll);
    sender.once('destroyed', () => {
      fileTreeTeardownSenders.delete(ownerId);
      stopAll();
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
      const entry: FileTreeWatchEntry = {
        stop: new AbortController(),
        handles: new Set(),
        timer: null,
        changeCount: 0,
        counted: new Set(),
        unavailable: new Map(),
      };
      fileTreeWatches.set(key, entry);
      ensureSenderTeardown(sender);
      const sendChange = (
        changeCount: number,
        watchUnavailable: FileWatchUnavailableReason | undefined,
      ): void => {
        if (sender.isDestroyed()) return;
        const changeEvent: FileTreeChangeEvent = {
          projectId: request.projectId,
          worktreeId: request.worktreeId,
          changeCount,
          ...(watchUnavailable !== undefined && { watchUnavailable }),
        };
        sendToWebContents(sender, IPC_CHANNELS.fileTreeChanged, changeEvent);
      };
      const onChange = (changeCount: number): void =>
        sendChange(changeCount, fileTreeWatchUnavailable(entry));
      const drop = (): boolean => {
        if (entry.stop.signal.aborted) return false;
        if (fileTreeWatches.get(key) === entry) fileTreeWatches.delete(key);
        closeFileTreeWatch(entry);
        return true;
      };
      const onRefused = (error: unknown): void => {
        if (!drop()) return;
        logMainProcessWarn('File explorer watch was refused', {
          error: describeWatchError(error),
        });
        sendChange(1, 'refused');
      };
      let accepted = false;
      await new Promise<void>((resolveStart, rejectStart) => {
        openFileTreeWatchStreams(dispatcher, entry, request, caller, sender, {
          onChange,
          onWaiting: () => {
            accepted = true;
            resolveStart();
          },
          onRefused,
        }).then(resolveStart, (error: unknown) => {
          if (accepted) onRefused(error);
          else if (drop())
            rejectStart(
              error instanceof Error ? error : new Error(String(error)),
            );
          resolveStart();
        });
      }).catch(rethrowLegacyFileTreeError);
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
