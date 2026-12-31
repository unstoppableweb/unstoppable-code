import { AsyncLocalStorage } from 'node:async_hooks';
import { randomUUID } from 'node:crypto';
import { realpath, stat } from 'node:fs/promises';
import { join, posix, relative, sep } from 'node:path';
import { FileSaveConflictError } from '@canopy/protocol/file-save-conflict';
import {
  WORKER_FILESYSTEM_DIRECTORY_CREATE_ERROR_CODES,
  WORKER_FILESYSTEM_ENTRY_COPY_ERROR_CODES,
  WORKER_FILESYSTEM_ENTRY_ERROR_CODES,
  WORKER_FILESYSTEM_FILE_WRITE_ERROR_CODES,
  type CanopyCallerDescriptor,
  type CanopyWorkspaceScope,
  type WorkerFilesystemDirectoryCreateErrorCode,
  type WorkerFilesystemDirectoryCreateParams,
  type WorkerFilesystemDirectoryCreateResult,
  type WorkerFilesystemEntryCopyErrorCode,
  type WorkerFilesystemEntryCopyParams,
  type WorkerFilesystemEntryCopyResult,
  type WorkerFilesystemEntryDeleteParams,
  type WorkerFilesystemEntryDeleteResult,
  type WorkerFilesystemEntryErrorCode,
  type WorkerFilesystemEntryMoveParams,
  type WorkerFilesystemEntryMoveResult,
  type WorkerFilesystemFileWriteErrorCode,
  type WorkerFilesystemFileWriteParams,
  type WorkerFilesystemFileWriteResult,
} from '@canopy/protocol/canopy-core';
import { CanopyOperationError } from '@canopy/core-runtime/runtime/errors';
import {
  type CanopyDispatcherInstructionHandlerMap,
  type CanopyInstructionOptions,
  type PlatformServices,
} from '@canopy/core-runtime';
import {
  copyFilesystemEntry,
  createFilesystemDirectory,
  deleteFilesystemEntry,
  moveFilesystemEntry,
  normalizeEntryDeletePath,
  normalizeEntryTransferPaths,
  normalizeFileCreatePath,
  confirmFilesystemFileWrite,
  writeFilesystemFile,
  type FilesystemEntryMutationHost,
  type FilesystemEntryRoot,
} from '@canopy/core-runtime/node';
import type {
  FileTreeMutationRequest,
  FileTreeMutationResponse,
} from '@canopy/desktop-shared/types';
import {
  markIpcOperationPayload,
  readIpcOperationFailure,
} from '@canopy/desktop-shared/ipc/operation-failure';
import { getFileBrowserRoots } from '../lib/file-browser-roots';
import { assertWritableScope } from '../lib/read-only-scope';
import { resolveWorktreeTargetIds } from '../lib/resolve-worktree';
import { isRecord } from '../lib/type-guards';
import type { DesktopMutationInstructionDefinitions } from './desktop-instruction-definitions';
import { validateId, validateOptionalRepoId } from '../lib/validation';
import {
  RemoteControlServiceError,
  type RemoteControlServiceErrorCode,
} from '../services/remote-control-service-error';
import {
  SplitLockError,
  assertNotSplitLocked,
} from '../services/split-lock-service';
import {
  requireDesktopScope,
  translateFilesServiceError,
} from './worker-filesystem-adapter';

const DESKTOP_FILE_WRITE_LIMIT_BYTES = 5 * 1024 * 1024;

let heldTextSaveReservationStore: AsyncLocalStorage<string> | undefined;

function heldTextSaveReservation(): AsyncLocalStorage<string> {
  heldTextSaveReservationStore ??= new AsyncLocalStorage<string>();
  return heldTextSaveReservationStore;
}

function reservationKey(projectId: string, worktreeId: string): string {
  return `${projectId}\0${worktreeId}`;
}

export type DesktopEntryMutationPlatform = Pick<
  PlatformServices,
  'os' | 'trash'
> & {
  readonly fileWriteLockDirectory?: string;
};

type DeleteFileTreeRequest = Extract<
  FileTreeMutationRequest,
  { operation: 'delete' }
>;

type TransferFileTreeRequest = Extract<
  FileTreeMutationRequest,
  { operation: 'copy' | 'move' }
>;

type CreateFileTreeRequest = Extract<
  FileTreeMutationRequest,
  { operation: 'create-file' | 'create-directory' }
>;

function hostError(error: unknown): CanopyOperationError {
  if (error instanceof CanopyOperationError) return error;
  if (error instanceof SplitLockError)
    return new CanopyOperationError(
      {
        kind: 'failed_precondition',
        message: error.message,
        retry: { kind: 'never' },
      },
      error,
    );
  const translated = translateFilesServiceError(error);
  return new CanopyOperationError(translated.payload, translated.runtimeCause);
}

async function hostCall<Result>(
  call: () => Result | Promise<Result>,
): Promise<Result> {
  try {
    return await call();
  } catch (error) {
    throw hostError(error);
  }
}

export function createDesktopEntryMutationHost(
  platform: DesktopEntryMutationPlatform,
): FilesystemEntryMutationHost {
  return {
    os: platform.os,
    ...(platform.trash && { trash: platform.trash }),
    ...(platform.fileWriteLockDirectory !== undefined && {
      fileWriteLockDirectory: platform.fileWriteLockDirectory,
    }),
    assertMutable: (scope) =>
      hostCall(() => {
        const { projectId, worktreeId } = requireDesktopScope(scope);
        validateId(projectId, 'projectId');
        validateId(worktreeId, 'worktreeId');
        try {
          assertWritableScope(projectId);
        } catch (error) {
          throw new CanopyOperationError(
            {
              kind: 'permission_denied',
              message:
                error instanceof Error && error.message
                  ? error.message
                  : 'This scope is read-only.',
              retry: { kind: 'never' },
            },
            error,
          );
        }
        const target = resolveWorktreeTargetIds(projectId, worktreeId);
        if (!target) {
          throw new RemoteControlServiceError(
            'invalid_target',
            'Managed file-tree target could not be resolved.',
          );
        }
        assertNotSplitLocked(
          target.projectId,
          target.worktreeId,
          'updating files',
        );
      }),
    roots: (scope) =>
      hostCall(async () => {
        const { projectId, worktreeId } = requireDesktopScope(scope);
        validateId(projectId, 'workspaceLocalId');
        validateId(worktreeId, 'worktreeLocalId');
        const { roots } = await getFileBrowserRoots(projectId, worktreeId);
        return roots.map((root) => ({
          fileRootId: root.repoId,
          absolutePath: root.absolutePath,
          excludedDescendantRoots: root.excludedDescendantRoots,
        }));
      }),
    fileWriteLimitBytes: DESKTOP_FILE_WRITE_LIMIT_BYTES,
    admitWrite: async (scope, run) => {
      const release = await hostCall(async () => {
        const { projectId, worktreeId } = requireDesktopScope(scope);
        if (
          heldTextSaveReservation().getStore() ===
          reservationKey(projectId, worktreeId)
        )
          return (): void => undefined;
        const { reserveWorkspaceTargetRuntimeStart } =
          await import('../lib/workspace-target-exclusion');
        try {
          return reserveWorkspaceTargetRuntimeStart(projectId, worktreeId);
        } catch (error) {
          throw new CanopyOperationError(
            {
              kind: 'failed_precondition',
              message:
                error instanceof Error && error.message
                  ? error.message
                  : 'This worktree is being removed.',
              retry: { kind: 'never' },
            },
            error,
          );
        }
      });
      try {
        return await run();
      } finally {
        release();
      }
    },
    beforeReplace: (scope) =>
      hostCall(async () => {
        const { projectId, worktreeId } = requireDesktopScope(scope);
        const { touchWorkspaceTarget } =
          await import('../lib/workspace-activity');
        await touchWorkspaceTarget(projectId, worktreeId);
      }),
  };
}

export function createWorkerFilesystemMutationAdapter(
  host: FilesystemEntryMutationHost,
): CanopyDispatcherInstructionHandlerMap<DesktopMutationInstructionDefinitions> {
  return {
    'worker.filesystem.file.write': (params, context) =>
      writeFilesystemFile(params, {
        host,
        signal: context.signal,
      }),
    'worker.filesystem.directory.create': (params, context) =>
      createFilesystemDirectory(params, {
        host,
        signal: context.signal,
      }),
    'worker.filesystem.entry.delete': (params, context) =>
      deleteFilesystemEntry(params, {
        host,
        signal: context.signal,
      }),
    'worker.filesystem.entry.copy': (params, context) =>
      copyFilesystemEntry(params, {
        host,
        signal: context.signal,
      }),
    'worker.filesystem.entry.move': (params, context) =>
      moveFilesystemEntry(params, {
        host,
        signal: context.signal,
      }),
  };
}

type FileTreeMutationErrorCode =
  | WorkerFilesystemEntryErrorCode
  | WorkerFilesystemEntryCopyErrorCode
  | WorkerFilesystemFileWriteErrorCode
  | WorkerFilesystemDirectoryCreateErrorCode;

type InvalidTargetCode =
  | 'worker.filesystem.entry.invalidState'
  | 'worker.filesystem.entry.revisionConflict'
  | 'worker.filesystem.source.conflict'
  | 'worker.filesystem.split.locked'
  | 'worker.filesystem.file.invalidState'
  | 'worker.filesystem.file.revisionConflict'
  | 'worker.filesystem.entry.invalidPath'
  | 'worker.filesystem.entry.outsideRoot'
  | 'worker.filesystem.entry.changed'
  | 'worker.filesystem.entry.exists'
  | 'worker.filesystem.entry.nested'
  | 'worker.filesystem.entry.crossRootSymlink'
  | 'worker.filesystem.destination.exists'
  | 'worker.filesystem.path.escape'
  | 'worker.filesystem.destination.nested'
  | 'worker.filesystem.symlink.rejected'
  | 'worker.filesystem.root.excluded'
  | 'worker.filesystem.path.invalid';

function legacyErrorCode(
  code: FileTreeMutationErrorCode,
): RemoteControlServiceErrorCode {
  switch (code) {
    case 'worker.filesystem.entry.notFound':
    case 'worker.filesystem.source.notFound':
    case 'worker.filesystem.root.notFound':
    case 'worker.filesystem.file.notFound':
      return 'not_found';
    case 'worker.filesystem.trash.unavailable':
    case 'worker.filesystem.trash.failed':
      return 'execution_failed';
    case 'worker.filesystem.write.callerRefused':
      return 'execution_failed';
    default:
      code satisfies InvalidTargetCode;
      return 'invalid_target';
  }
}

export class EntryWriteUnavailable extends CanopyOperationError {
  constructor(parentCreated = false) {
    super({
      kind: 'unavailable',
      code: 'worker.filesystem.daemonUnavailable',
      message: 'The background service is unavailable. Try again.',
      ...(!parentCreated && { details: { effects: 'none' } }),
      retry: { kind: 'same_request' },
    });
  }
}

function ambiguousRoot(): RemoteControlServiceError {
  return new RemoteControlServiceError(
    'invalid_target',
    'File root is ambiguous; provide fileRootLocalId or repoId.',
  );
}

function isEntryErrorCode(
  code: string | undefined,
): code is FileTreeMutationErrorCode {
  return [
    ...WORKER_FILESYSTEM_ENTRY_ERROR_CODES,
    ...WORKER_FILESYSTEM_ENTRY_COPY_ERROR_CODES,
    ...WORKER_FILESYSTEM_FILE_WRITE_ERROR_CODES,
    ...WORKER_FILESYSTEM_DIRECTORY_CREATE_ERROR_CODES,
  ].some((candidate) => candidate === code);
}

function keepsOperationPayload(
  payload: CanopyOperationError['payload'],
): boolean {
  return (
    payload.retry.kind === 'same_idempotency_key' ||
    payload.code === 'worker.filesystem.write.callerRefused'
  );
}

export function toLegacyFileTreeMutationError(error: unknown): unknown {
  if (error instanceof EntryWriteUnavailable) return error;
  if (!(error instanceof CanopyOperationError)) return error;
  if (error.runtimeCause !== undefined) return error.runtimeCause;
  const { payload } = error;
  const legacy = isEntryErrorCode(payload.code)
    ? new RemoteControlServiceError(
        legacyErrorCode(payload.code),
        payload.message,
      )
    : new Error(payload.message);
  return keepsOperationPayload(payload)
    ? markIpcOperationPayload(legacy, payload)
    : legacy;
}

export interface LegacyEntryMutationHost extends Pick<
  FilesystemEntryMutationHost,
  'os' | 'assertMutable'
> {
  roots(
    scope: CanopyWorkspaceScope,
  ): Promise<readonly { fileRootId: string }[]>;
}

export interface EntryDeleteDispatch {
  (
    params: WorkerFilesystemEntryDeleteParams,
    options: CanopyInstructionOptions,
  ): Promise<WorkerFilesystemEntryDeleteResult>;
}

export async function deleteFileTreeEntryForLegacyIpc(
  dispatch: EntryDeleteDispatch,
  host: LegacyEntryMutationHost,
  request: DeleteFileTreeRequest,
  options: { caller: CanopyCallerDescriptor },
): Promise<FileTreeMutationResponse> {
  const scope = {
    workspaceId: request.projectId,
    worktreeId: request.worktreeId,
  };
  try {
    if (!isRecord(request.target)) {
      await host.assertMutable(scope);
      throw new RemoteControlServiceError(
        'invalid_payload',
        'Mutation target is missing.',
      );
    }
    validateOptionalRepoId(request.target.repoId, 'repoId');
    let fileRootId = request.target.repoId;
    if (fileRootId === undefined) {
      await host.assertMutable(scope);
      const roots = await host.roots(scope);
      const [only] = roots;
      if (roots.length !== 1 || !only) {
        throw ambiguousRoot();
      }
      fileRootId = only.fileRootId;
    }
    const idempotencyKey = randomUUID();
    await dispatch(
      {
        scope,
        fileRootId,
        relativePath: request.target.relativePath,
        expectedVersion: null,
        recursive: true,
        disposition: request.useTrash ? 'trash' : 'permanent',
        _meta: { idempotencyKey },
      },
      { caller: options.caller, metadata: { idempotencyKey } },
    );
    return {
      operation: 'delete',
      target: {
        repoId: fileRootId,
        relativePath: normalizeEntryDeletePath(
          request.target.relativePath,
          host.os,
        ),
      },
    };
  } catch (error) {
    throw toLegacyFileTreeMutationError(error);
  }
}

export interface EntryCopyDispatch {
  (
    params: WorkerFilesystemEntryCopyParams,
    options: CanopyInstructionOptions,
  ): Promise<WorkerFilesystemEntryCopyResult>;
}

export interface EntryMoveDispatch {
  (
    params: WorkerFilesystemEntryMoveParams,
    options: CanopyInstructionOptions,
  ): Promise<WorkerFilesystemEntryMoveResult>;
}

async function resolveTransferRootIds(
  host: LegacyEntryMutationHost,
  scope: CanopyWorkspaceScope,
  hints: readonly [string | undefined, string | undefined],
): Promise<[string, string]> {
  const [sourceHint, targetHint] = hints;
  if (sourceHint !== undefined && targetHint !== undefined)
    return [sourceHint, targetHint];
  await host.assertMutable(scope);
  const roots = await host.roots(scope);
  const resolve = (hint: string | undefined): string => {
    const [only] = roots;
    if (hint === undefined) {
      if (roots.length !== 1 || !only) {
        throw ambiguousRoot();
      }
      return only.fileRootId;
    }
    if (!roots.some((root) => root.fileRootId === hint)) {
      throw new RemoteControlServiceError(
        'not_found',
        `Unknown file root: ${hint}`,
      );
    }
    return hint;
  };
  return [resolve(sourceHint), resolve(targetHint)];
}

function missingTransferEndpoint(
  request: TransferFileTreeRequest,
): 'source' | 'target' | undefined {
  if (!('source' in request) || !isRecord(request.source)) return 'source';
  if (!isRecord(request.target)) return 'target';
  return undefined;
}

async function refuseEmptyCopyPath(
  host: LegacyEntryMutationHost,
  endpoints: {
    scope: CanopyWorkspaceScope;
    sourceFileRootId: string;
    sourceRelativePath: string;
    destinationFileRootId: string;
    destinationRelativePath: string;
  },
): Promise<void> {
  if (
    endpoints.sourceRelativePath !== '' &&
    endpoints.destinationRelativePath !== ''
  )
    return;
  await host.assertMutable(endpoints.scope);
  const roots = await host.roots(endpoints.scope);
  for (const fileRootId of [
    endpoints.sourceFileRootId,
    endpoints.destinationFileRootId,
  ])
    if (!roots.some((root) => root.fileRootId === fileRootId))
      throw new RemoteControlServiceError(
        'not_found',
        `Unknown file root: ${fileRootId}`,
      );
  normalizeEntryTransferPaths(
    endpoints.sourceRelativePath,
    endpoints.destinationRelativePath,
    host.os,
  );
}

export async function transferFileTreeEntryForLegacyIpc(
  dispatch: { copy: EntryCopyDispatch; move: EntryMoveDispatch },
  host: LegacyEntryMutationHost,
  request: TransferFileTreeRequest,
  options: { caller: CanopyCallerDescriptor },
): Promise<FileTreeMutationResponse> {
  const scope = {
    workspaceId: request.projectId,
    worktreeId: request.worktreeId,
  };
  try {
    const missing = missingTransferEndpoint(request);
    if (missing) {
      await host.assertMutable(scope);
      throw new RemoteControlServiceError(
        'invalid_payload',
        `Mutation ${missing} is missing.`,
      );
    }
    validateOptionalRepoId(request.source.repoId, 'fileRootLocalId');
    validateOptionalRepoId(request.target.repoId, 'fileRootLocalId');
    const [sourceFileRootId, destinationFileRootId] =
      await resolveTransferRootIds(host, scope, [
        request.source.repoId,
        request.target.repoId,
      ]);
    const idempotencyKey = randomUUID();
    const instructionOptions = {
      caller: options.caller,
      metadata: { idempotencyKey },
    };
    if (request.operation === 'copy') {
      const endpoints = {
        scope,
        sourceFileRootId,
        sourceRelativePath: request.source.relativePath,
        destinationFileRootId,
        destinationRelativePath: request.target.relativePath,
      };
      await refuseEmptyCopyPath(host, endpoints);
      const copied = await dispatch.copy(
        {
          ...endpoints,
          expectedSourceVersion: null,
          conflictPolicy:
            request.conflict === 'increment' ? 'increment' : 'error',
          _meta: { idempotencyKey },
        },
        instructionOptions,
      );
      return {
        operation: 'copy',
        source: {
          repoId: copied.sourceFileRootId,
          relativePath: copied.sourceRelativePath,
        },
        target: {
          repoId: copied.destinationFileRootId,
          relativePath: copied.destinationRelativePath,
        },
      };
    }
    const moved = await dispatch.move(
      {
        scope,
        sourceFileRootId,
        destinationFileRootId,
        fromRelativePath: request.source.relativePath,
        toRelativePath: request.target.relativePath,
        expectedSourceVersion: null,
        expectedDestinationAbsent: true,
        conflictPolicy: 'error',
        _meta: { idempotencyKey },
      },
      instructionOptions,
    );
    return {
      operation: 'move',
      source: {
        repoId: moved.sourceFileRootId,
        relativePath: moved.fromRelativePath,
      },
      target: {
        repoId: moved.destinationFileRootId,
        relativePath: moved.toRelativePath,
      },
    };
  } catch (error) {
    throw toLegacyFileTreeMutationError(error);
  }
}

export interface FileWriteDispatch {
  (
    params: WorkerFilesystemFileWriteParams,
    options: CanopyInstructionOptions,
  ): Promise<WorkerFilesystemFileWriteResult>;
}

export interface DirectoryCreateDispatch {
  (
    params: WorkerFilesystemDirectoryCreateParams,
    options: CanopyInstructionOptions,
  ): Promise<WorkerFilesystemDirectoryCreateResult>;
}

function errorCode(error: unknown): unknown {
  return isRecord(error) ? error.code : undefined;
}

async function missingParentFolder(
  host: FilesystemEntryMutationHost,
  scope: CanopyWorkspaceScope,
  fileRootId: string,
  relativePath: string,
): Promise<{ relativePath: string; absolutePath: string } | undefined> {
  const root = (await host.roots(scope)).find(
    (candidate) => candidate.fileRootId === fileRootId,
  );
  if (!root) return undefined;
  let normalized: string;
  try {
    normalized = normalizeFileCreatePath(relativePath, host.os);
  } catch {
    return undefined;
  }
  const parent = posix.dirname(normalized);
  if (parent === '.') return undefined;
  const absolutePath = join(root.absolutePath, ...parent.split('/'));
  try {
    await stat(absolutePath);
    return undefined;
  } catch (error) {
    return errorCode(error) === 'ENOENT'
      ? { relativePath: parent, absolutePath }
      : undefined;
  }
}

async function isFolder(pathValue: string): Promise<boolean> {
  try {
    return (await stat(pathValue)).isDirectory();
  } catch {
    return false;
  }
}

async function refuseEmptyCreatePath(
  host: FilesystemEntryMutationHost,
  scope: CanopyWorkspaceScope,
  fileRootId: string,
  relativePath: string,
): Promise<void> {
  if (relativePath !== '') return;
  if (!(await host.roots(scope)).some((root) => root.fileRootId === fileRootId))
    throw new RemoteControlServiceError(
      'not_found',
      `Unknown file root: ${fileRootId}`,
    );
  normalizeFileCreatePath(relativePath, host.os);
}

export async function createFileTreeEntryForLegacyIpc(
  dispatch: { file: FileWriteDispatch; directory: DirectoryCreateDispatch },
  host: FilesystemEntryMutationHost,
  request: CreateFileTreeRequest,
  options: { caller: CanopyCallerDescriptor },
  catalog: LegacyEntryMutationHost = host,
): Promise<FileTreeMutationResponse> {
  const scope = {
    workspaceId: request.projectId,
    worktreeId: request.worktreeId,
  };
  const keyed = (): {
    meta: { idempotencyKey: string };
    options: CanopyInstructionOptions;
  } => {
    const idempotencyKey = randomUUID();
    return {
      meta: { idempotencyKey },
      options: { caller: options.caller, metadata: { idempotencyKey } },
    };
  };
  let parentCreated = false;
  try {
    await host.assertMutable(scope);
    if (!isRecord(request.target)) {
      throw new RemoteControlServiceError(
        'invalid_payload',
        'Mutation target is missing.',
      );
    }
    validateOptionalRepoId(request.target.repoId, 'fileRootLocalId');
    let fileRootId = request.target.repoId;
    if (fileRootId === undefined) {
      const roots = await catalog.roots(scope);
      const [only] = roots;
      if (roots.length !== 1 || !only) {
        throw ambiguousRoot();
      }
      fileRootId = only.fileRootId;
    }
    const { relativePath } = request.target;
    if (request.operation === 'create-directory') {
      await refuseEmptyCreatePath(host, scope, fileRootId, relativePath);
      const call = keyed();
      const created = await dispatch.directory(
        {
          scope,
          fileRootId,
          relativePath,
          createParents: true,
          expectedAbsent: true,
          _meta: call.meta,
        },
        call.options,
      );
      return {
        operation: 'create-directory',
        target: {
          repoId: created.fileRootId,
          relativePath: created.relativePath,
        },
      };
    }
    const parent = await missingParentFolder(
      host,
      scope,
      fileRootId,
      relativePath,
    );
    if (parent !== undefined) {
      const call = keyed();
      try {
        await dispatch.directory(
          {
            scope,
            fileRootId,
            relativePath: parent.relativePath,
            createParents: true,
            expectedAbsent: true,
            _meta: call.meta,
          },
          call.options,
        );
        parentCreated = true;
      } catch (error) {
        if (
          !(error instanceof CanopyOperationError) ||
          error.payload.code !== 'worker.filesystem.entry.exists' ||
          !(await isFolder(parent.absolutePath))
        )
          throw error;
      }
    }
    const call = keyed();
    const written = await dispatch.file(
      {
        scope,
        fileRootId,
        relativePath,
        content: '',
        createOnly: true,
        _meta: call.meta,
      },
      call.options,
    );
    return {
      operation: 'create-file',
      target: { repoId: fileRootId, relativePath: written.relativePath },
    };
  } catch (error) {
    if (parentCreated && error instanceof EntryWriteUnavailable)
      throw new EntryWriteUnavailable(true);
    throw toLegacyFileTreeMutationError(error);
  }
}

export type LegacyTextFileSaveResult =
  | { readonly sizeBytes: number; readonly modifiedAtMs: number }
  | 'unrouted';

export interface LegacyTextFileSave {
  readonly projectId: string;
  readonly worktreeId: string;
  readonly realPath: string;
  readonly content: string;
  readonly expectedVersion: string;
}

async function realpathOrNull(
  pathValue: string,
  strict?: boolean,
): Promise<string | null> {
  try {
    return await realpath(pathValue);
  } catch (error) {
    if (strict && (error as NodeJS.ErrnoException).code !== 'ENOENT')
      throw error;
    return null;
  }
}

function isInside(pathValue: string, rootPath: string): boolean {
  return pathValue === rootPath || pathValue.startsWith(`${rootPath}${sep}`);
}

async function explorerRootForSave(
  roots: readonly FilesystemEntryRoot[],
  realPath: string,
  strict?: boolean,
): Promise<{ fileRootId: string; relativePath: string } | null> {
  let best: { fileRootId: string; rootReal: string } | null = null;
  for (const root of roots) {
    const rootReal = await realpathOrNull(root.absolutePath, strict);
    if (rootReal === null || !isInside(realPath, rootReal)) continue;
    const excluded = await Promise.all(
      root.excludedDescendantRoots.map((path) => realpathOrNull(path, strict)),
    );
    if (excluded.some((path) => path !== null && isInside(realPath, path)))
      continue;
    if (!best || rootReal.length > best.rootReal.length)
      best = { fileRootId: root.fileRootId, rootReal };
  }
  if (!best || best.rootReal === realPath) return null;
  return {
    fileRootId: best.fileRootId,
    relativePath: relative(best.rootReal, realPath).split(sep).join('/'),
  };
}

export async function textSaveTarget(
  host: FilesystemEntryMutationHost,
  save: Pick<LegacyTextFileSave, 'projectId' | 'worktreeId' | 'realPath'>,
  strict?: boolean,
): Promise<{
  scope: { workspaceId: string; worktreeId: string };
  fileRootId: string;
  relativePath: string;
} | null> {
  if (resolveWorktreeTargetIds(save.projectId, save.worktreeId) === null)
    return null;
  const scope = { workspaceId: save.projectId, worktreeId: save.worktreeId };
  let roots: readonly FilesystemEntryRoot[];
  try {
    roots = await host.roots(scope);
  } catch (error) {
    if (
      strict ||
      (error instanceof CanopyOperationError &&
        error.payload.kind === 'unavailable')
    )
      throw new EntryWriteUnavailable();
    return null;
  }
  const route = await explorerRootForSave(roots, save.realPath, strict);
  if (!route) return null;
  try {
    normalizeFileCreatePath(route.relativePath, host.os);
  } catch {
    return null;
  }
  return { scope, ...route };
}

export async function settleUncertainTextSave(
  pending: Promise<LegacyTextFileSaveResult>,
  save: Pick<
    LegacyTextFileSave,
    'projectId' | 'worktreeId' | 'realPath' | 'content'
  >,
  host: FilesystemEntryMutationHost,
): Promise<LegacyTextFileSaveResult> {
  try {
    return await pending;
  } catch (error) {
    if (readIpcOperationFailure(error)?.retry.kind !== 'same_idempotency_key')
      throw error;
    try {
      const target = await textSaveTarget(host, save);
      if (target) {
        const confirmed = await confirmFilesystemFileWrite(host, {
          ...target,
          content: save.content,
        });
        if (confirmed) return confirmed;
      }
    } catch {}
    throw new FileSaveConflictError();
  }
}

export function toLegacyFileSaveError(error: unknown): unknown {
  if (error instanceof EntryWriteUnavailable) return error;
  if (!(error instanceof CanopyOperationError)) return error;
  if (error.payload.code === 'worker.filesystem.file.revisionConflict')
    return new FileSaveConflictError();
  if (error.runtimeCause !== undefined) return error.runtimeCause;
  const legacy = new Error(error.payload.message);
  return keepsOperationPayload(error.payload)
    ? markIpcOperationPayload(legacy, error.payload)
    : legacy;
}

export async function saveTextFileForLegacyIpc(
  dispatch: FileWriteDispatch,
  host: FilesystemEntryMutationHost,
  save: LegacyTextFileSave,
  options: { caller: CanopyCallerDescriptor },
): Promise<LegacyTextFileSaveResult> {
  try {
    const target = await textSaveTarget(host, save);
    if (!target) return 'unrouted';
    const { scope, ...route } = target;
    const idempotencyKey = randomUUID();
    const written = await heldTextSaveReservation().run(
      reservationKey(save.projectId, save.worktreeId),
      () =>
        dispatch(
          {
            scope,
            fileRootId: route.fileRootId,
            relativePath: route.relativePath,
            content: save.content,
            createOnly: false,
            expectedVersion: save.expectedVersion,
            _meta: { idempotencyKey },
          },
          { caller: options.caller, metadata: { idempotencyKey } },
        ),
    );
    return {
      sizeBytes: written.sizeBytes,
      modifiedAtMs: Date.parse(written.modifiedAt),
    };
  } catch (error) {
    throw toLegacyFileSaveError(error);
  }
}
