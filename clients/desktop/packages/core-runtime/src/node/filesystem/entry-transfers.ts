import { constants } from 'node:fs';
import {
  copyFile,
  cp,
  link,
  lstat,
  mkdir,
  mkdtemp,
  readdir,
  readlink,
  realpath,
  rename,
  rm,
  rmdir,
  stat,
  symlink,
  unlink,
} from 'node:fs/promises';
import {
  basename,
  dirname,
  join,
  posix,
  relative,
  sep,
  win32,
} from 'node:path';
import type {
  CanopyWorkspaceScope,
  WorkerFilesystemEntryCopyErrorCode,
  WorkerFilesystemEntryCopyParams,
  WorkerFilesystemEntryCopyResult,
  WorkerFilesystemEntryMoveParams,
  WorkerFilesystemEntryMoveResult,
} from '@canopy/protocol/canopy-core';
import type { PlatformOperatingSystem } from '../../platform/platform-services';
import {
  CanopyOperationError,
  canopyCancelledError,
} from '../../runtime/errors';
import {
  assertCreatableEntryInsideRoot,
  assertOutsideExcludedDescendantRoots,
  entryMutationError,
  requireMutableRelativePath,
  resolveExistingEntryInsideRoot,
  type FilesystemEntryRoot,
} from './entry-mutation-guards';
import type { FilesystemEntryMutationHost } from './entry-mutations';

type EntryPathPair = (sourcePath: string, targetPath: string) => Promise<void>;

export interface FilesystemEntryTransferIo {
  beforeMove?: () => Promise<void>;
  copyEntry?: EntryPathPair;
  renameEntry?: EntryPathPair;
  linkEntry?: EntryPathPair;
  publishRenameEntry?: EntryPathPair;
  publishLinkEntry?: EntryPathPair;
  unlinkEntry?: (pathValue: string) => Promise<void>;
  removeEntry?: (
    pathValue: string,
    options: { recursive: true; force: false },
  ) => Promise<void>;
}

export interface FilesystemEntryTransferContext {
  host: FilesystemEntryMutationHost;
  signal?: AbortSignal;
  io?: FilesystemEntryTransferIo;
}

interface TransferEndpoints {
  readonly scope: CanopyWorkspaceScope;
  readonly sourceFileRootId: string;
  readonly sourceRelativePath: string;
  readonly destinationFileRootId: string;
  readonly destinationRelativePath: string;
}

interface TransferRequest {
  readonly endpoints: TransferEndpoints;
  readonly operation: 'copy' | 'move';
  readonly conflictPolicy: 'error' | 'increment';
  readonly refuseUnsupportedOptions: () => void;
}

interface TransferPlan {
  readonly sourceRoot: FilesystemEntryRoot;
  readonly targetRoot: FilesystemEntryRoot;
  readonly sourceRelativePath: string;
  readonly requestedTargetRelativePath: string;
  readonly targetRelativePath: string;
  readonly sourcePath: string;
  readonly targetPath: string;
  readonly validatedSourcePath: string;
  readonly sourceIsDirectory: boolean;
  readonly sourceIsSymlink: boolean;
  readonly caseOnlyRename: boolean;
}

function errorCode(error: unknown): unknown {
  return typeof error === 'object' && error !== null && 'code' in error
    ? error.code
    : undefined;
}

function unsupportedOption(option: string, message: string): never {
  throw new CanopyOperationError({
    kind: 'capability_unavailable',
    message,
    details: { option },
    retry: { kind: 'never' },
  });
}

function throwIfAborted(signal: AbortSignal | undefined): void {
  if (signal?.aborted) throw canopyCancelledError();
}

function destinationExists(targetRelativePath: string): never {
  throw entryMutationError(
    'worker.filesystem.entry.exists',
    `A file or folder already exists at ${targetRelativePath}.`,
  );
}

async function pathExists(pathValue: string): Promise<boolean> {
  try {
    await lstat(pathValue);
    return true;
  } catch (error) {
    if (errorCode(error) === 'ENOENT') return false;
    throw error;
  }
}

async function isSameFilesystemEntry(
  firstPath: string,
  secondPath: string,
): Promise<boolean> {
  const [first, second] = await Promise.all([
    lstat(firstPath, { bigint: true }),
    lstat(secondPath, { bigint: true }),
  ]);
  return first.dev === second.dev && first.ino === second.ino;
}

async function isSymlinkTo(
  pathValue: string,
  linkTarget: Buffer,
): Promise<boolean> {
  return (await readlink(pathValue, { encoding: 'buffer' })).equals(linkTarget);
}

function isNestedPath(
  sourcePath: string,
  targetPath: string,
  os: PlatformOperatingSystem,
): boolean {
  const normalizeCase = (value: string): string =>
    os === 'win32' ? value.toLowerCase() : value;
  const relativePath = relative(
    normalizeCase(sourcePath),
    normalizeCase(targetPath),
  );
  return (
    relativePath !== '' &&
    relativePath !== '..' &&
    !relativePath.startsWith(`..${sep}`) &&
    !win32.isAbsolute(relativePath) &&
    !posix.isAbsolute(relativePath)
  );
}

async function isCaseOnlyRename(
  sourcePath: string,
  targetPath: string,
): Promise<boolean> {
  if (
    sourcePath === targetPath ||
    sourcePath.toLowerCase() !== targetPath.toLowerCase()
  ) {
    return false;
  }
  const [sourceStats, targetStats] = await Promise.all([
    lstat(sourcePath),
    lstat(targetPath),
  ]);
  const targetHasDistinctDirectoryEntry = (
    await readdir(dirname(targetPath))
  ).includes(basename(targetPath));
  return (
    !sourceStats.isSymbolicLink() &&
    !targetStats.isSymbolicLink() &&
    !targetHasDistinctDirectoryEntry &&
    sourceStats.dev === targetStats.dev &&
    sourceStats.ino === targetStats.ino
  );
}

async function assertTreeHasNoSymlinks(pathValue: string): Promise<void> {
  const stats = await lstat(pathValue);
  if (stats.isSymbolicLink()) {
    throw entryMutationError(
      'worker.filesystem.entry.crossRootSymlink',
      'Cross-root transfers cannot contain symlinks.',
    );
  }
  if (!stats.isDirectory()) return;
  for (const entry of await readdir(pathValue)) {
    await assertTreeHasNoSymlinks(join(pathValue, entry));
  }
}

function incrementalCopyPath(
  relativePath: string,
  copyNumber: number,
  isDirectory: boolean,
): string {
  const directory = posix.dirname(relativePath);
  const filename = posix.basename(relativePath);
  const extension = isDirectory ? '' : posix.extname(filename);
  const stem = extension ? filename.slice(0, -extension.length) : filename;
  const suffix = copyNumber === 1 ? ' copy' : ` copy ${copyNumber}`;
  const nextName = `${stem}${suffix}${extension}`;
  return directory === '.' ? nextName : posix.join(directory, nextName);
}

async function resolveAvailableCopyTarget(
  root: FilesystemEntryRoot,
  requestedRelativePath: string,
  isDirectory: boolean,
): Promise<{ relativePath: string; absolutePath: string }> {
  let relativePath = requestedRelativePath;
  let copyNumber = 0;
  for (;;) {
    const absolutePath = join(root.absolutePath, ...relativePath.split('/'));
    if (!(await pathExists(absolutePath))) {
      return { relativePath, absolutePath };
    }
    copyNumber += 1;
    relativePath = incrementalCopyPath(
      requestedRelativePath,
      copyNumber,
      isDirectory,
    );
  }
}

async function copyForTransfer(
  sourcePath: string,
  targetPath: string,
): Promise<void> {
  await cp(sourcePath, targetPath, {
    recursive: true,
    errorOnExist: true,
    force: false,
    preserveTimestamps: true,
    verbatimSymlinks: true,
  });
}

export function normalizeEntryTransferPaths(
  sourceRelativePath: string,
  destinationRelativePath: string,
  os: PlatformOperatingSystem,
): [string, string] {
  return [
    requireMutableRelativePath(sourceRelativePath, 'Source', os),
    requireMutableRelativePath(destinationRelativePath, 'Target', os),
  ];
}

function findRoot(
  roots: readonly FilesystemEntryRoot[],
  fileRootId: string,
): FilesystemEntryRoot {
  const root = roots.find((candidate) => candidate.fileRootId === fileRootId);
  if (!root) {
    throw entryMutationError(
      'worker.filesystem.root.notFound',
      `Unknown file root: ${fileRootId}`,
    );
  }
  return root;
}

async function prepareTransfer(
  {
    endpoints: params,
    operation,
    conflictPolicy,
    refuseUnsupportedOptions,
  }: TransferRequest,
  { host, signal, io }: FilesystemEntryTransferContext,
): Promise<TransferPlan> {
  await host.assertMutable(params.scope);
  refuseUnsupportedOptions();
  const roots = await host.roots(params.scope);
  const sourceRoot = findRoot(roots, params.sourceFileRootId);
  const targetRoot = findRoot(roots, params.destinationFileRootId);
  const [sourceRelativePath, requestedTargetRelativePath] =
    normalizeEntryTransferPaths(
      params.sourceRelativePath,
      params.destinationRelativePath,
      host.os,
    );
  let targetRelativePath = requestedTargetRelativePath;
  const [sourceRootReal, targetRootReal] = await Promise.all([
    realpath(sourceRoot.absolutePath),
    realpath(targetRoot.absolutePath),
  ]);
  const sourcePath = join(
    sourceRoot.absolutePath,
    ...sourceRelativePath.split('/'),
  );
  const sourceReal = await resolveExistingEntryInsideRoot(
    sourcePath,
    sourceRootReal,
  );
  const sourceStats = await lstat(sourcePath);
  let targetPath = join(
    targetRoot.absolutePath,
    ...targetRelativePath.split('/'),
  );
  if (conflictPolicy === 'increment') {
    const available = await resolveAvailableCopyTarget(
      targetRoot,
      targetRelativePath,
      sourceStats.isDirectory(),
    );
    targetRelativePath = available.relativePath;
    targetPath = available.absolutePath;
  }
  await assertCreatableEntryInsideRoot(targetPath, targetRootReal);
  const assertEndpointsOutsideExcludedRoots = async (
    resolvedSourcePath: string,
  ): Promise<void> => {
    await Promise.all([
      operation === 'copy'
        ? assertOutsideExcludedDescendantRoots(
            sourceRoot,
            [sourcePath, resolvedSourcePath],
            { mayContainExcludedRoot: true },
          )
        : assertOutsideExcludedDescendantRoots(sourceRoot, [sourcePath], {
            mayContainExcludedRoot: false,
          }),
      assertOutsideExcludedDescendantRoots(targetRoot, [targetPath], {
        mayContainExcludedRoot: false,
      }),
    ]);
  };
  await assertEndpointsOutsideExcludedRoots(sourceReal);
  const sameRoot = sourceRoot.fileRootId === targetRoot.fileRootId;
  if (sameRoot && isNestedPath(sourcePath, targetPath, host.os)) {
    throw entryMutationError(
      'worker.filesystem.entry.nested',
      'A folder cannot be moved or copied into itself.',
    );
  }
  if (!sameRoot) {
    await assertTreeHasNoSymlinks(sourcePath);
  }
  let caseOnlyRename = false;
  if (await pathExists(targetPath)) {
    caseOnlyRename =
      operation === 'move' && (await isCaseOnlyRename(sourcePath, targetPath));
    if (!caseOnlyRename) destinationExists(targetRelativePath);
  }
  if (operation === 'move') {
    await io?.beforeMove?.();
  }
  const [revalidatedSourcePath] = await Promise.all([
    resolveExistingEntryInsideRoot(sourcePath, sourceRootReal),
    assertCreatableEntryInsideRoot(targetPath, targetRootReal),
  ]);
  await assertEndpointsOutsideExcludedRoots(revalidatedSourcePath);
  throwIfAborted(signal);
  await mkdir(dirname(targetPath), { recursive: true });
  const [validatedSourcePath] = await Promise.all([
    resolveExistingEntryInsideRoot(sourcePath, sourceRootReal),
    assertCreatableEntryInsideRoot(targetPath, targetRootReal),
  ]);
  await assertEndpointsOutsideExcludedRoots(validatedSourcePath);
  return {
    sourceRoot,
    targetRoot,
    sourceRelativePath,
    requestedTargetRelativePath,
    targetRelativePath,
    sourcePath,
    targetPath,
    validatedSourcePath,
    sourceIsDirectory: sourceStats.isDirectory(),
    sourceIsSymlink: sourceStats.isSymbolicLink(),
    caseOnlyRename,
  };
}

async function copyIntoStaging(
  plan: TransferPlan,
  { host, signal, io }: FilesystemEntryTransferContext,
): Promise<void> {
  const { targetPath, targetRelativePath } = plan;
  const copyEntry = io?.copyEntry ?? copyForTransfer;
  const publishRenameEntry = io?.publishRenameEntry ?? rename;
  const publishLinkEntry = io?.publishLinkEntry ?? link;
  const publishStagedEntry = async (stagingPath: string): Promise<void> => {
    if (!plan.sourceIsDirectory) {
      try {
        await publishLinkEntry(stagingPath, targetPath);
      } catch (error) {
        const code = errorCode(error);
        if (
          code !== 'EPERM' &&
          code !== 'ENOTSUP' &&
          code !== 'EOPNOTSUPP' &&
          code !== 'ENOSYS' &&
          code !== 'EISDIR'
        ) {
          throw error;
        }
        if (await pathExists(targetPath)) destinationExists(targetRelativePath);
        await copyFile(stagingPath, targetPath, constants.COPYFILE_EXCL);
      }
      await unlink(stagingPath);
      return;
    }

    if (host.os === 'win32') {
      try {
        await publishRenameEntry(stagingPath, targetPath);
      } catch (error) {
        const code = errorCode(error);
        if (
          (code === 'EPERM' || code === 'EACCES') &&
          (await pathExists(targetPath))
        )
          destinationExists(targetRelativePath);
        throw error;
      }
      return;
    }

    try {
      await mkdir(targetPath, { recursive: false });
    } catch (error) {
      if (errorCode(error) === 'EEXIST') destinationExists(targetRelativePath);
      throw error;
    }
    try {
      await publishRenameEntry(stagingPath, targetPath);
    } catch (error) {
      try {
        await rmdir(targetPath);
      } catch {}
      throw error;
    }
  };
  const stagingDirectory = await mkdtemp(
    join(dirname(targetPath), '.canopy-copy-'),
  );
  const stagingPath = join(stagingDirectory, basename(targetPath));
  try {
    await copyEntry(plan.validatedSourcePath, stagingPath);
    throwIfAborted(signal);
    await publishStagedEntry(stagingPath);
  } catch (error) {
    try {
      await rm(stagingDirectory, { recursive: true, force: true });
    } catch {}
    const code = errorCode(error);
    if (
      code === 'EEXIST' ||
      code === 'ENOTEMPTY' ||
      code === 'ERR_FS_CP_EEXIST'
    ) {
      destinationExists(targetRelativePath);
    }
    throw error;
  }
  try {
    await rm(stagingDirectory, { recursive: true, force: true });
  } catch {}
}

async function entryVersion(pathValue: string): Promise<string> {
  const stats = await lstat(pathValue);
  return `${stats.size}:${Math.round(stats.mtimeMs)}`;
}

function copyErrorCode(
  code: string | undefined,
): WorkerFilesystemEntryCopyErrorCode | undefined {
  switch (code) {
    case 'worker.filesystem.entry.notFound':
      return 'worker.filesystem.source.notFound';
    case 'worker.filesystem.entry.outsideRoot':
      return 'worker.filesystem.path.escape';
    case 'worker.filesystem.entry.exists':
      return 'worker.filesystem.destination.exists';
    case 'worker.filesystem.entry.nested':
      return 'worker.filesystem.destination.nested';
    case 'worker.filesystem.entry.crossRootSymlink':
      return 'worker.filesystem.symlink.rejected';
    default:
      return undefined;
  }
}

function asCopyError(error: unknown): unknown {
  if (!(error instanceof CanopyOperationError)) return error;
  const code = copyErrorCode(error.payload.code);
  return code
    ? new CanopyOperationError({ ...error.payload, code }, error.runtimeCause)
    : error;
}

export async function copyFilesystemEntry(
  params: WorkerFilesystemEntryCopyParams,
  context: FilesystemEntryTransferContext,
): Promise<WorkerFilesystemEntryCopyResult> {
  try {
    const plan = await prepareTransfer(
      {
        endpoints: params,
        operation: 'copy',
        conflictPolicy: params.conflictPolicy,
        refuseUnsupportedOptions: () => {
          if (params.expectedSourceVersion !== null)
            unsupportedOption(
              'expectedSourceVersion',
              "This host can't compare expectedSourceVersion; send null. Nothing was copied.",
            );
        },
      },
      context,
    );
    await copyIntoStaging(plan, context);
    return {
      sourceFileRootId: plan.sourceRoot.fileRootId,
      sourceRelativePath: plan.sourceRelativePath,
      destinationFileRootId: plan.targetRoot.fileRootId,
      requestedDestinationRelativePath: plan.requestedTargetRelativePath,
      destinationRelativePath: plan.targetRelativePath,
      copiedEntryCount: 1,
      version: await entryVersion(plan.targetPath),
    };
  } catch (error) {
    throw asCopyError(error);
  }
}

interface MoveSteps {
  readonly plan: TransferPlan;
  readonly signal: AbortSignal | undefined;
  readonly renameEntry: EntryPathPair;
  readonly linkEntry: EntryPathPair;
  readonly unlinkEntry: (pathValue: string) => Promise<void>;
  readonly copyAcrossDevices: () => Promise<void>;
}

async function moveSymlink(
  { plan, signal, unlinkEntry }: MoveSteps,
  type?: 'file',
): Promise<void> {
  const { sourcePath, targetPath, targetRelativePath } = plan;
  const linkTarget = await readlink(sourcePath, { encoding: 'buffer' });
  try {
    await symlink(linkTarget, targetPath, type);
  } catch (error) {
    const code = errorCode(error);
    if (
      code === 'EEXIST' ||
      ((code === 'EPERM' || code === 'EACCES') &&
        (await pathExists(targetPath)))
    )
      destinationExists(targetRelativePath);
    throw error;
  }
  try {
    throwIfAborted(signal);
    await unlinkEntry(sourcePath);
  } catch (error) {
    try {
      const [sourceRemains, targetRemains] = await Promise.all([
        isSymlinkTo(sourcePath, linkTarget),
        isSymlinkTo(targetPath, linkTarget),
      ]);
      if (sourceRemains && targetRemains) {
        await unlinkEntry(targetPath);
      }
    } catch {}
    throw error;
  }
}

async function moveWindowsDirectory({
  plan,
  renameEntry,
  copyAcrossDevices,
}: MoveSteps): Promise<void> {
  const { sourcePath, targetPath, targetRelativePath } = plan;
  if (await pathExists(targetPath)) destinationExists(targetRelativePath);
  try {
    await renameEntry(sourcePath, targetPath);
  } catch (error) {
    const code = errorCode(error);
    if (code === 'EXDEV') {
      await copyAcrossDevices();
    } else if (
      code === 'EEXIST' ||
      code === 'ENOTEMPTY' ||
      ((code === 'EPERM' || code === 'EACCES') &&
        (await pathExists(targetPath)))
    ) {
      destinationExists(targetRelativePath);
    } else {
      throw error;
    }
  }
}

async function movePosixDirectory({
  plan,
  renameEntry,
  copyAcrossDevices,
}: MoveSteps): Promise<void> {
  const { sourcePath, targetPath, targetRelativePath } = plan;
  try {
    await mkdir(targetPath, { recursive: false });
  } catch (error) {
    if (errorCode(error) === 'EEXIST') destinationExists(targetRelativePath);
    throw error;
  }
  try {
    await renameEntry(sourcePath, targetPath);
  } catch (error) {
    try {
      await rmdir(targetPath);
    } catch {}
    const moveCode = errorCode(error);
    if (moveCode === 'EEXIST' || moveCode === 'ENOTEMPTY') {
      destinationExists(targetRelativePath);
    }
    if (moveCode !== 'EXDEV') throw error;
    await copyAcrossDevices();
  }
}

async function moveFile({
  plan,
  signal,
  linkEntry,
  unlinkEntry,
  copyAcrossDevices,
}: MoveSteps): Promise<void> {
  const { sourcePath, targetPath, targetRelativePath } = plan;
  try {
    await linkEntry(sourcePath, targetPath);
  } catch (error) {
    const code = errorCode(error);
    if (code === 'EEXIST' || code === 'ERR_FS_CP_EEXIST') {
      destinationExists(targetRelativePath);
    }
    if (
      code !== 'EXDEV' &&
      code !== 'EPERM' &&
      code !== 'ENOTSUP' &&
      code !== 'EOPNOTSUPP' &&
      code !== 'ENOSYS' &&
      code !== 'EISDIR'
    ) {
      throw error;
    }
    await copyAcrossDevices();
    return;
  }
  try {
    throwIfAborted(signal);
    await unlinkEntry(sourcePath);
  } catch (error) {
    try {
      if (await isSameFilesystemEntry(sourcePath, targetPath)) {
        await unlinkEntry(targetPath);
      }
    } catch {}
    throw error;
  }
}

export async function moveFilesystemEntry(
  params: WorkerFilesystemEntryMoveParams,
  context: FilesystemEntryTransferContext,
): Promise<WorkerFilesystemEntryMoveResult> {
  const plan = await prepareTransfer(
    {
      endpoints: {
        scope: params.scope,
        sourceFileRootId: params.sourceFileRootId,
        sourceRelativePath: params.fromRelativePath,
        destinationFileRootId: params.destinationFileRootId,
        destinationRelativePath: params.toRelativePath,
      },
      operation: 'move',
      conflictPolicy: 'error',
      refuseUnsupportedOptions: () => {
        if (params.expectedSourceVersion !== null)
          unsupportedOption(
            'expectedSourceVersion',
            "This host can't compare expectedSourceVersion; send null. Nothing was moved.",
          );
        if (!params.expectedDestinationAbsent)
          unsupportedOption(
            'expectedDestinationAbsent',
            'This host never replaces a destination; send expectedDestinationAbsent: true. Nothing was moved.',
          );
        if (params.conflictPolicy !== 'error')
          unsupportedOption(
            'conflictPolicy',
            'This host moves only onto a free name; send conflictPolicy: error. Nothing was moved.',
          );
      },
    },
    context,
  );
  const { host, signal, io } = context;
  const removeEntry = io?.removeEntry ?? rm;
  const steps: MoveSteps = {
    plan,
    signal,
    renameEntry: io?.renameEntry ?? rename,
    linkEntry: io?.linkEntry ?? link,
    unlinkEntry: io?.unlinkEntry ?? unlink,
    copyAcrossDevices: async () => {
      await copyIntoStaging(plan, context);
      throwIfAborted(signal);
      await removeEntry(plan.sourcePath, { recursive: true, force: false });
    },
  };
  if (plan.caseOnlyRename) {
    await steps.renameEntry(plan.sourcePath, plan.targetPath);
  } else if (plan.sourceIsSymlink && host.os === 'darwin') {
    await moveSymlink(steps);
  } else if (plan.sourceIsSymlink && host.os === 'win32') {
    let targetIsDirectory: boolean;
    try {
      targetIsDirectory = (await stat(plan.validatedSourcePath)).isDirectory();
    } catch (error) {
      const code = errorCode(error);
      if (code === 'ENOENT' || code === 'ENOTDIR')
        throw entryMutationError(
          'worker.filesystem.entry.notFound',
          'The file or folder does not exist.',
          error,
        );
      throw error;
    }
    if (targetIsDirectory) {
      await moveWindowsDirectory(steps);
    } else {
      await moveFile({
        ...steps,
        copyAcrossDevices: () => moveSymlink(steps, 'file'),
      });
    }
  } else if (plan.sourceIsDirectory) {
    await (host.os === 'win32' ? moveWindowsDirectory : movePosixDirectory)(
      steps,
    );
  } else {
    await moveFile(steps);
  }
  return {
    fromRelativePath: plan.sourceRelativePath,
    toRelativePath: plan.targetRelativePath,
    version: await entryVersion(plan.targetPath),
    sourceFileRootId: plan.sourceRoot.fileRootId,
    destinationFileRootId: plan.targetRoot.fileRootId,
    requestedToRelativePath: plan.requestedTargetRelativePath,
    conflictPolicy: 'error',
  };
}
