import { randomUUID } from 'node:crypto';
import { constants, type Stats } from 'node:fs';
import {
  lstat,
  open,
  readdir,
  realpath,
  rename,
  rmdir,
  unlink,
} from 'node:fs/promises';
import {
  basename,
  dirname,
  isAbsolute,
  join,
  relative,
  resolve,
  sep,
} from 'node:path';
import { hostOperatingSystem } from '@canopy/core-platform/host-platform';
import {
  CanopyOperationError,
  type CanopyHandlerContext,
  type RuntimeModule,
} from '@canopy/core-runtime';
import {
  archiveDeleteAbortError,
  assertArchiveDeleteRequestActive,
  createCoreArchiveDeleteModule,
  type CoreArchiveDeleteHost,
} from '@canopy/core-runtime/node/archive/daemon-archive-delete';
import { notServed } from '@canopy/core-runtime/node/archive/core-archive-list';
import {
  archiveDeletionAsideName,
  validateId,
} from '@canopy/core-runtime/node/identifiers';
import {
  isErrnoException,
  isRecord,
} from '@canopy/core-runtime/node/type-guards';
import {
  evaluateStorageWrite,
  STORAGE_OWNERSHIP,
  type StorageOwnershipRow,
} from '@canopy/core-runtime/storage';
import {
  CODE_REVIEW_CHAT_PROJECT_ID,
  isReservedProjectId,
  PIPELINE_EDITOR_PROJECT_ID,
  PLAN_EXPLORE_CHAT_PROJECT_ID,
  SHARED_CONTAINER_VIEWER_PROJECT_ID,
} from '@canopy/protocol/chat-targets';

const AFTER_REFRESH_ARCHIVE_LIST = {
  kind: 'after_refresh',
  resource: 'core.archive.container.list',
} as const;

const TRANSIENT_FS_RETRY_CODES = new Set([
  'EBUSY',
  'EMFILE',
  'ENFILE',
  'ENOTEMPTY',
  'EPERM',
]);

const RENAME_RETRY_DELAYS_MS = [
  50, 100, 150, 200, 250, 500, 750, 1_000, 1_000, 1_000, 1_000, 1_000, 1_000,
  1_000, 1_000, 1_000, 1_000, 1_000, 1_000, 1_000,
] as const;
const TREE_RETRY_BASE_MS = 100;
const STAGED_GIT_FILENAME = 'git-state.staged.json';
const MANIFEST_FILENAME = 'container.json';

interface StatIdentity {
  readonly dev: number;
  readonly ino: number;
  readonly birthtimeMs: number;
}

export interface DaemonArchiveContainerManifest {
  readonly version: 1 | 2 | 3;
  readonly id: string;
  readonly projectId: string;
  readonly kind: 'worktree' | 'work-entry';
  readonly createdAt: string;
  readonly lockedAt?: string;
  readonly restoredTo?: {
    readonly kind: 'worktree' | 'work-entry';
    readonly id: string;
  };
  readonly gitState?: {
    readonly repositories: readonly unknown[];
  };
  readonly recovery?: {
    readonly kind: 'files-only';
    readonly gitCleanupPending?: boolean;
  };
}

function parseDaemonArchiveContainerManifest(
  value: unknown,
): DaemonArchiveContainerManifest | null {
  if (!isRecord(value)) return null;
  const version = value.version;
  if (version !== 1 && version !== 2 && version !== 3) return null;
  if (
    typeof value.id !== 'string' ||
    value.id.length === 0 ||
    typeof value.projectId !== 'string' ||
    value.projectId.length === 0 ||
    typeof value.createdAt !== 'string' ||
    value.createdAt.length === 0
  ) {
    return null;
  }
  const kind = value.kind;
  if (kind !== 'worktree' && kind !== 'work-entry') return null;
  if ((version === 2 || version === 3) && kind !== 'worktree') return null;
  if (
    value.lockedAt !== undefined &&
    (typeof value.lockedAt !== 'string' || value.lockedAt.length === 0)
  ) {
    return null;
  }
  let restoredTo: DaemonArchiveContainerManifest['restoredTo'];
  if (value.restoredTo !== undefined) {
    if (
      !isRecord(value.restoredTo) ||
      (value.restoredTo.kind !== 'worktree' &&
        value.restoredTo.kind !== 'work-entry') ||
      typeof value.restoredTo.id !== 'string' ||
      value.restoredTo.id.length === 0
    ) {
      return null;
    }
    restoredTo = { kind: value.restoredTo.kind, id: value.restoredTo.id };
  }
  let gitState: DaemonArchiveContainerManifest['gitState'];
  if (version === 2) {
    if (
      !isRecord(value.gitState) ||
      !Array.isArray(value.gitState.repositories)
    ) {
      return null;
    }
    gitState = { repositories: value.gitState.repositories };
  }
  let recovery: DaemonArchiveContainerManifest['recovery'];
  if (version === 3) {
    if (
      !isRecord(value.recovery) ||
      value.recovery.kind !== 'files-only' ||
      (value.recovery.gitCleanupPending !== undefined &&
        typeof value.recovery.gitCleanupPending !== 'boolean')
    ) {
      return null;
    }
    recovery = {
      kind: 'files-only',
      ...(value.recovery.gitCleanupPending !== undefined
        ? { gitCleanupPending: value.recovery.gitCleanupPending }
        : {}),
    };
  }
  return {
    version,
    id: value.id,
    projectId: value.projectId,
    kind,
    createdAt: value.createdAt,
    ...(value.lockedAt !== undefined ? { lockedAt: value.lockedAt } : {}),
    ...(restoredTo !== undefined ? { restoredTo } : {}),
    ...(gitState !== undefined ? { gitState } : {}),
    ...(recovery !== undefined ? { recovery } : {}),
  };
}

export interface DaemonArchiveDeleteEffectPort {
  beforeDelete(args: {
    readonly workspaceId: string;
    readonly archiveId: string;
    readonly manifest: DaemonArchiveContainerManifest;
    readonly requiresGitCleanup: boolean;
  }): Promise<void>;
  rollbackGitState?(args: {
    readonly workspaceId: string;
    readonly archiveId: string;
    readonly manifest: DaemonArchiveContainerManifest;
  }): Promise<void>;
  afterDelete?(args: {
    readonly workspaceId: string;
    readonly archiveId: string;
    readonly manifest: DaemonArchiveContainerManifest;
  }): Promise<void>;
}

export interface DaemonArchiveDeleteOptions {
  readonly dataRoot: string;
  readonly authorityId?: string;
  readonly ownership?: readonly StorageOwnershipRow[];
  readonly deleteEffects?: DaemonArchiveDeleteEffectPort;
  readonly isRestoreInProgress?: (
    workspaceId: string,
    archiveId: string,
  ) => Promise<boolean> | boolean;
  readonly readContainerRevision?: (
    workspaceId: string,
    archiveId: string,
  ) => Promise<number | null>;
}

function isSupportedProjectFolderId(workspaceId: string): boolean {
  return (
    !isReservedProjectId(workspaceId) &&
    workspaceId !== PLAN_EXPLORE_CHAT_PROJECT_ID &&
    workspaceId !== CODE_REVIEW_CHAT_PROJECT_ID &&
    workspaceId !== PIPELINE_EDITOR_PROJECT_ID &&
    workspaceId !== SHARED_CONTAINER_VIEWER_PROJECT_ID
  );
}

function isStrictlyContained(root: string, target: string): boolean {
  if (!isAbsolute(root) || !isAbsolute(target)) return false;
  const rel = relative(resolve(root), resolve(target));
  return (
    rel.length > 0 &&
    rel !== '..' &&
    !rel.startsWith(`..${sep}`) &&
    !isAbsolute(rel)
  );
}

function isContainedOrEqual(root: string, target: string): boolean {
  if (!isAbsolute(root) || !isAbsolute(target)) return false;
  const rel = relative(resolve(root), resolve(target));
  return rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel);
}

function sameIdentity(info: Stats, expected: StatIdentity): boolean {
  return (
    !info.isSymbolicLink() &&
    info.dev === expected.dev &&
    info.ino === expected.ino &&
    info.birthtimeMs === expected.birthtimeMs
  );
}

function captureIdentity(info: Stats): StatIdentity {
  return {
    dev: info.dev,
    ino: info.ino,
    birthtimeMs: info.birthtimeMs,
  };
}

function containerNotFound(
  workspaceId: string,
  archiveId: string,
): CanopyOperationError {
  return new CanopyOperationError({
    kind: 'not_found',
    message: `Archived container ${archiveId} was not found in project ${workspaceId}.`,
    code: 'core.archive.container.notFound',
    retry: { kind: 'never' },
  });
}

function permissionDenied(message: string): CanopyOperationError {
  return new CanopyOperationError({
    kind: 'permission_denied',
    message,
    retry: { kind: 'never' },
  });
}

async function lstatOrNull(targetPath: string): Promise<Stats | null> {
  try {
    return await lstat(targetPath);
  } catch (error) {
    if (isErrnoException(error) && error.code === 'ENOENT') return null;
    throw error;
  }
}

async function sleep(ms: number): Promise<void> {
  await new Promise((resolveDelay) => setTimeout(resolveDelay, ms));
}

function isRetryableFsError(error: unknown): boolean {
  return (
    isErrnoException(error) &&
    error.code !== undefined &&
    (TRANSIENT_FS_RETRY_CODES.has(error.code) ||
      (hostOperatingSystem() === 'win32' && error.code === 'EACCES'))
  );
}

async function verifyApprovedRoot(
  archiveRootPath: string,
  expectedCanonicalRoot: string,
  expectedRootIdentity: StatIdentity,
): Promise<void> {
  const info = await lstatOrNull(archiveRootPath);
  if (!info || info.isSymbolicLink() || !info.isDirectory()) {
    throw permissionDenied('Archive root is missing or not a directory.');
  }
  if (!sameIdentity(info, expectedRootIdentity)) {
    throw permissionDenied('Archive root changed during deletion.');
  }
  const canonical = await realpath(archiveRootPath);
  if (canonical !== expectedCanonicalRoot) {
    throw permissionDenied(
      'Archive root canonical path changed during deletion.',
    );
  }
}

async function repairPosixDirectoryMode(
  directoryPath: string,
  canonicalAsideRoot: string,
  repaired: Set<string>,
): Promise<boolean> {
  const owner = process.getuid?.();
  if (owner === undefined) return false;
  if (repaired.has(directoryPath)) return false;

  const info = await lstatOrNull(directoryPath);
  if (!info || info.isSymbolicLink() || !info.isDirectory()) return false;
  if (info.uid !== owner || (info.mode & 0o700) === 0o700) return false;

  const canonicalDir = await realpath(directoryPath);
  if (!isContainedOrEqual(canonicalAsideRoot, canonicalDir)) {
    throw permissionDenied(
      'Archive permission repair target escaped quarantine root.',
    );
  }

  const noFollow = constants.O_NOFOLLOW ?? 0;
  const handle = await open(canonicalDir, constants.O_RDONLY | noFollow);
  try {
    const opened = await handle.stat();
    const current = await lstat(canonicalDir);
    if (
      !opened.isDirectory() ||
      !sameIdentity(opened, captureIdentity(info)) ||
      !sameIdentity(current, captureIdentity(opened)) ||
      opened.uid !== owner ||
      current.uid !== owner
    ) {
      return false;
    }
    await handle.chmod((current.mode & 0o7777) | 0o700);
    repaired.add(directoryPath);
    return true;
  } finally {
    await handle.close();
  }
}

async function unlinkSymlinkOrJunction(entryPath: string): Promise<void> {
  try {
    await unlink(entryPath);
  } catch (error) {
    if (isErrnoException(error) && error.code === 'ENOENT') return;
    if (
      hostOperatingSystem() === 'win32' &&
      isErrnoException(error) &&
      (error.code === 'EPERM' || error.code === 'EISDIR')
    ) {
      await rmdir(entryPath);
      return;
    }
    throw error;
  }
}

async function runWithFsRetries(
  operation: () => Promise<void>,
  verify: () => Promise<void>,
  maxRetries: number,
  onEacces?: () => Promise<boolean>,
): Promise<void> {
  let attempt = 0;
  for (;;) {
    try {
      await verify();
      await operation();
      return;
    } catch (error) {
      if (isErrnoException(error) && error.code === 'ENOENT') return;
      if (
        isErrnoException(error) &&
        error.code === 'EACCES' &&
        onEacces &&
        (await onEacces())
      ) {
        attempt = 0;
        continue;
      }
      if (isRetryableFsError(error) && attempt < maxRetries) {
        attempt += 1;
        await sleep(attempt * TREE_RETRY_BASE_MS);
        continue;
      }
      throw error;
    }
  }
}

async function removeConfinedTreeNoFollow(args: {
  readonly currentDir: string;
  readonly canonicalAsideRoot: string;
  readonly archiveRootPath: string;
  readonly canonicalArchiveRoot: string;
  readonly archiveRootIdentity: StatIdentity;
  readonly asidePath: string;
  readonly asideIdentity: StatIdentity;
  readonly repaired: Set<string>;
  readonly maxRetries: number;
  readonly signal?: AbortSignal;
}): Promise<void> {
  const verifyBounds = async (): Promise<void> => {
    args.signal?.throwIfAborted();
    await verifyApprovedRoot(
      args.archiveRootPath,
      args.canonicalArchiveRoot,
      args.archiveRootIdentity,
    );
    const asideInfo = await lstatOrNull(args.asidePath);
    if (
      !asideInfo ||
      asideInfo.isSymbolicLink() ||
      !asideInfo.isDirectory() ||
      !sameIdentity(asideInfo, args.asideIdentity)
    ) {
      throw permissionDenied('Archive quarantine directory changed identity.');
    }
    const dirInfo = await lstatOrNull(args.currentDir);
    if (!dirInfo) return;
    if (dirInfo.isSymbolicLink() || !dirInfo.isDirectory()) {
      throw permissionDenied(
        'Archive removal encountered a non-directory or symbolic link.',
      );
    }
    const canonicalDir = await realpath(args.currentDir);
    if (
      !isContainedOrEqual(args.canonicalAsideRoot, canonicalDir) ||
      !isStrictlyContained(args.canonicalArchiveRoot, canonicalDir)
    ) {
      throw permissionDenied('Archive removal directory escaped archive root.');
    }
  };

  await verifyBounds();
  let entries;
  try {
    entries = await readdir(args.currentDir, { withFileTypes: true });
  } catch (error) {
    if (isErrnoException(error) && error.code === 'ENOENT') return;
    if (
      isErrnoException(error) &&
      error.code === 'EACCES' &&
      (await repairPosixDirectoryMode(
        args.currentDir,
        args.canonicalAsideRoot,
        args.repaired,
      ))
    ) {
      entries = await readdir(args.currentDir, { withFileTypes: true });
    } else {
      throw error;
    }
  }

  for (const entry of entries) {
    if (
      entry.name === '.' ||
      entry.name === '..' ||
      entry.name.includes('/') ||
      entry.name.includes('\\') ||
      entry.name.includes('\0')
    ) {
      throw permissionDenied(
        'Archive directory contains an unsafe entry name.',
      );
    }
    const childPath = join(args.currentDir, entry.name);
    if (dirname(childPath) !== args.currentDir) {
      throw permissionDenied('Archive child path escaped parent directory.');
    }
    const childInfo = await lstatOrNull(childPath);
    if (!childInfo) continue;

    if (childInfo.isSymbolicLink()) {
      await runWithFsRetries(
        () => unlinkSymlinkOrJunction(childPath),
        verifyBounds,
        args.maxRetries,
        () =>
          repairPosixDirectoryMode(
            args.currentDir,
            args.canonicalAsideRoot,
            args.repaired,
          ),
      );
      continue;
    }

    if (childInfo.isDirectory()) {
      await removeConfinedTreeNoFollow({
        ...args,
        currentDir: childPath,
      });
      await runWithFsRetries(
        () => rmdir(childPath),
        verifyBounds,
        args.maxRetries,
        () =>
          repairPosixDirectoryMode(
            args.currentDir,
            args.canonicalAsideRoot,
            args.repaired,
          ),
      );
      continue;
    }

    await runWithFsRetries(
      () => unlink(childPath),
      verifyBounds,
      args.maxRetries,
      () =>
        repairPosixDirectoryMode(
          args.currentDir,
          args.canonicalAsideRoot,
          args.repaired,
        ),
    );
  }
}

export async function removeConfinedArchiveContainerDirectory(args: {
  readonly archiveRootPath: string;
  readonly canonicalArchiveRoot: string;
  readonly archiveRootIdentity: StatIdentity;
  readonly containerDirPath: string;
  readonly containerIdentity: StatIdentity;
  readonly archiveId: string;
  readonly onQuarantined?: (asidePath: string) => void;
  readonly renameRetryDelaysMs?: readonly number[];
  readonly signal?: AbortSignal;
}): Promise<void> {
  const {
    archiveRootPath,
    canonicalArchiveRoot,
    archiveRootIdentity,
    containerDirPath,
    containerIdentity,
    archiveId,
    onQuarantined,
    renameRetryDelaysMs = RENAME_RETRY_DELAYS_MS,
    signal,
  } = args;

  await verifyApprovedRoot(
    archiveRootPath,
    canonicalArchiveRoot,
    archiveRootIdentity,
  );
  if (
    dirname(containerDirPath) !== canonicalArchiveRoot ||
    basename(containerDirPath) !== archiveId ||
    containerDirPath === canonicalArchiveRoot
  ) {
    throw permissionDenied(
      'Archive removal target must be a direct child of archive root.',
    );
  }

  const asideName = archiveDeletionAsideName(archiveId, randomUUID());
  const asidePath = join(canonicalArchiveRoot, asideName);
  if (
    dirname(asidePath) !== canonicalArchiveRoot ||
    asidePath === containerDirPath ||
    asidePath === canonicalArchiveRoot
  ) {
    throw permissionDenied('Archive quarantine path escaped archive root.');
  }

  const isWindows = hostOperatingSystem() === 'win32';
  for (let attempt = 0; ; attempt += 1) {
    await verifyApprovedRoot(
      archiveRootPath,
      canonicalArchiveRoot,
      archiveRootIdentity,
    );
    const currentTarget = await lstatOrNull(containerDirPath);
    if (!currentTarget) return;
    if (
      currentTarget.isSymbolicLink() ||
      !currentTarget.isDirectory() ||
      !sameIdentity(currentTarget, containerIdentity)
    ) {
      throw permissionDenied(
        'Archive container changed identity before deletion.',
      );
    }
    if (await lstatOrNull(asidePath)) {
      throw permissionDenied('Archive quarantine path is already occupied.');
    }
    try {
      await rename(containerDirPath, asidePath);
      onQuarantined?.(asidePath);
      break;
    } catch (error) {
      const delay = isWindows ? renameRetryDelaysMs[attempt] : undefined;
      if (delay !== undefined && isRetryableFsError(error)) {
        await sleep(delay);
        continue;
      }
      throw error;
    }
  }

  const asideInfo = await lstatOrNull(asidePath);
  if (
    !asideInfo ||
    asideInfo.isSymbolicLink() ||
    !asideInfo.isDirectory() ||
    !sameIdentity(asideInfo, containerIdentity)
  ) {
    if (asideInfo && !(await lstatOrNull(containerDirPath))) {
      await rename(asidePath, containerDirPath).catch(() => undefined);
    }
    throw permissionDenied('Archive quarantine directory identity mismatch.');
  }

  await removeQuarantinedArchiveDirectory({
    archiveRootPath,
    canonicalArchiveRoot,
    archiveRootIdentity,
    asidePath,
    asideIdentity: containerIdentity,
    ...(signal && { signal }),
  });
}

export async function removeQuarantinedArchiveDirectory(args: {
  readonly archiveRootPath: string;
  readonly canonicalArchiveRoot: string;
  readonly archiveRootIdentity: StatIdentity;
  readonly asidePath: string;
  readonly asideIdentity: StatIdentity;
  readonly signal?: AbortSignal;
}): Promise<void> {
  const {
    archiveRootPath,
    canonicalArchiveRoot,
    archiveRootIdentity,
    asidePath,
    asideIdentity,
    signal,
  } = args;
  const canonicalAsideRoot = await realpath(asidePath);
  if (
    dirname(canonicalAsideRoot) !== canonicalArchiveRoot ||
    !isStrictlyContained(canonicalArchiveRoot, canonicalAsideRoot)
  ) {
    throw permissionDenied(
      'Archive quarantine path resolved outside archive root.',
    );
  }

  const maxRetries = hostOperatingSystem() === 'win32' ? 20 : 2;
  const repaired = new Set<string>();
  await removeConfinedTreeNoFollow({
    currentDir: canonicalAsideRoot,
    canonicalAsideRoot,
    archiveRootPath,
    canonicalArchiveRoot,
    archiveRootIdentity,
    asidePath: canonicalAsideRoot,
    asideIdentity,
    repaired,
    maxRetries,
    ...(signal && { signal }),
  });

  await runWithFsRetries(
    () => rmdir(canonicalAsideRoot),
    async () => {
      await verifyApprovedRoot(
        archiveRootPath,
        canonicalArchiveRoot,
        archiveRootIdentity,
      );
      const current = await lstatOrNull(canonicalAsideRoot);
      if (!current) return;
      if (
        current.isSymbolicLink() ||
        !current.isDirectory() ||
        !sameIdentity(current, asideIdentity)
      ) {
        throw permissionDenied(
          'Archive quarantine root changed before final rmdir.',
        );
      }
    },
    maxRetries,
  );
}

interface ResolvedConfinedContainer {
  readonly archiveRootPath: string;
  readonly canonicalArchiveRoot: string;
  readonly archiveRootIdentity: StatIdentity;
  readonly canonicalContainerDir: string;
  readonly containerIdentity: StatIdentity;
  readonly manifest: DaemonArchiveContainerManifest;
}

async function resolveConfinedContainerForDelete(
  canonicalDataRoot: string,
  workspaceId: string,
  archiveId: string,
): Promise<ResolvedConfinedContainer> {
  const segments = [
    'workspaces',
    workspaceId,
    'archived-containers',
    archiveId,
  ];
  let current = canonicalDataRoot;
  let archiveRootPath = '';
  let archiveRootIdentity: StatIdentity | null = null;
  let containerIdentity: StatIdentity | null = null;

  for (let index = 0; index < segments.length; index += 1) {
    const segment = segments[index];
    current = join(current, segment);
    const info = await lstatOrNull(current);
    if (!info) {
      throw containerNotFound(workspaceId, archiveId);
    }
    if (info.isSymbolicLink()) {
      throw permissionDenied(
        'Archived container path cannot traverse or target a symbolic link.',
      );
    }
    if (!info.isDirectory()) {
      throw permissionDenied(
        'Archived container path segment is not a directory.',
      );
    }
    if (index === 2) {
      archiveRootPath = current;
      archiveRootIdentity = captureIdentity(info);
    }
    if (index === 3) {
      containerIdentity = captureIdentity(info);
    }
  }

  if (!archiveRootIdentity || !containerIdentity) {
    throw containerNotFound(workspaceId, archiveId);
  }

  const canonicalArchiveRoot = await realpath(archiveRootPath);
  if (!isStrictlyContained(canonicalDataRoot, canonicalArchiveRoot)) {
    throw permissionDenied(
      'Archive root resolved outside canonical data root.',
    );
  }

  const canonicalContainerDir = await realpath(current);
  if (
    dirname(canonicalContainerDir) !== canonicalArchiveRoot ||
    basename(canonicalContainerDir) !== archiveId ||
    canonicalContainerDir === canonicalArchiveRoot
  ) {
    throw permissionDenied('Archive container resolved outside archive root.');
  }

  const manifestPath = join(canonicalContainerDir, MANIFEST_FILENAME);
  const manifestInfo = await lstatOrNull(manifestPath);
  if (!manifestInfo) {
    throw containerNotFound(workspaceId, archiveId);
  }
  if (manifestInfo.isSymbolicLink() || !manifestInfo.isFile()) {
    throw permissionDenied(
      'Archive container manifest must be a regular file.',
    );
  }

  const noFollow = constants.O_NOFOLLOW ?? 0;
  let rawManifest: string;
  const handle = await open(manifestPath, constants.O_RDONLY | noFollow);
  try {
    const opened = await handle.stat();
    if (
      !opened.isFile() ||
      !sameIdentity(opened, captureIdentity(manifestInfo))
    ) {
      throw permissionDenied(
        'Archive container manifest changed while reading.',
      );
    }
    rawManifest = await handle.readFile('utf8');
  } finally {
    await handle.close();
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(rawManifest);
  } catch {
    throw new CanopyOperationError({
      kind: 'failed_precondition',
      message: 'Archived container manifest is unreadable.',
      retry: { kind: 'never' },
    });
  }

  const manifest = parseDaemonArchiveContainerManifest(parsed);
  if (!manifest) {
    throw new CanopyOperationError({
      kind: 'failed_precondition',
      message: 'Archived container manifest is invalid.',
      retry: { kind: 'never' },
    });
  }
  if (manifest.id !== archiveId || manifest.projectId !== workspaceId) {
    throw permissionDenied(
      'Archived container manifest identity does not match target.',
    );
  }

  return {
    archiveRootPath,
    canonicalArchiveRoot,
    archiveRootIdentity,
    canonicalContainerDir,
    containerIdentity,
    manifest,
  };
}

async function containerRequiresGitStateCleanup(
  canonicalContainerDir: string,
  manifest: DaemonArchiveContainerManifest,
): Promise<boolean> {
  if (
    manifest.version === 2 &&
    manifest.gitState !== undefined &&
    manifest.gitState.repositories.length > 0
  ) {
    return true;
  }
  if (manifest.version === 3) {
    if (manifest.recovery?.gitCleanupPending) return true;
    const stagedPath = join(canonicalContainerDir, STAGED_GIT_FILENAME);
    const stagedInfo = await lstatOrNull(stagedPath);
    if (stagedInfo) {
      if (stagedInfo.isSymbolicLink()) {
        throw permissionDenied(
          'Archive staged Git descriptor cannot be a symbolic link.',
        );
      }
      return true;
    }
  }
  return false;
}

export function createDaemonArchiveDeleteHost(
  options: DaemonArchiveDeleteOptions,
): CoreArchiveDeleteHost {
  const ownership = options.ownership ?? STORAGE_OWNERSHIP;
  const locks = new Map<string, Promise<void>>();

  const withContainerLock = async <T>(
    key: string,
    context: CanopyHandlerContext,
    fn: () => Promise<T>,
  ): Promise<T> => {
    assertArchiveDeleteRequestActive(context);
    const previous = locks.get(key) ?? Promise.resolve();
    let release!: () => void;
    const next = new Promise<void>((resolveLock) => {
      release = resolveLock;
    });
    const tail = previous.then(() => next);
    locks.set(key, tail);
    void tail.finally(() => {
      if (locks.get(key) === tail) {
        locks.delete(key);
      }
    });

    let onAbort: (() => void) | undefined;
    try {
      await new Promise<void>((resolveWait, rejectWait) => {
        if (context.signal.aborted) {
          rejectWait(archiveDeleteAbortError(context));
          return;
        }
        let settled = false;
        onAbort = (): void => {
          if (settled) return;
          settled = true;
          rejectWait(archiveDeleteAbortError(context));
        };
        context.signal.addEventListener('abort', onAbort, { once: true });
        void previous.then(() => {
          if (settled) return;
          settled = true;
          resolveWait();
        });
      });
    } catch (error) {
      release();
      throw error;
    } finally {
      if (onAbort) {
        context.signal.removeEventListener('abort', onAbort);
      }
    }

    try {
      assertArchiveDeleteRequestActive(context);
      return await fn();
    } finally {
      release();
    }
  };

  return {
    deleteContainer: async (
      { workspaceId, archiveId, expectedRevision },
      context,
    ) => {
      const admission = evaluateStorageWrite(
        'archived_containers',
        'daemon',
        ownership,
      );
      if (!admission.allowed) {
        throw new CanopyOperationError({
          kind: 'failed_precondition',
          message:
            'Archived container deletion is not yet owned by the background service.',
          retry: AFTER_REFRESH_ARCHIVE_LIST,
        });
      }

      validateId(workspaceId, 'workspaceId');
      validateId(archiveId, 'archiveId');
      if (!isSupportedProjectFolderId(workspaceId)) {
        throw notServed(
          'workspaceId',
          'App-managed archive containers are not deleted by this daemon route.',
        );
      }

      const deleteEffects = options.deleteEffects;
      const isRestoreInProgress = options.isRestoreInProgress;
      if (!deleteEffects || !isRestoreInProgress) {
        const unsupported: string[] = [];
        if (!deleteEffects) unsupported.push('deleteEffects');
        if (!isRestoreInProgress) unsupported.push('isRestoreInProgress');
        throw new CanopyOperationError({
          kind: 'capability_unavailable',
          message:
            'Deleting an archived container requires both the deleteEffects cleanup/ledger port and the isRestoreInProgress exclusion port.',
          details: { unsupported },
          retry: { kind: 'never' },
        });
      }

      return withContainerLock(
        `${workspaceId}\0${archiveId}`,
        context,
        async () => {
          if (await isRestoreInProgress(workspaceId, archiveId)) {
            throw new CanopyOperationError({
              kind: 'failed_precondition',
              message:
                'Archived container cannot be deleted while restore is in progress.',
              code: 'core.archive.restoreInProgress',
              retry: AFTER_REFRESH_ARCHIVE_LIST,
            });
          }

          const canonicalDataRoot = await realpath(options.dataRoot);
          const resolved = await resolveConfinedContainerForDelete(
            canonicalDataRoot,
            workspaceId,
            archiveId,
          );

          if (resolved.manifest.lockedAt !== undefined) {
            throw new CanopyOperationError({
              kind: 'failed_precondition',
              message:
                'Archived container is locked; unlock it before deleting.',
              code: 'core.archive.locked',
              retry: AFTER_REFRESH_ARCHIVE_LIST,
            });
          }

          const verifyRevision = async (): Promise<number> => {
            if (options.readContainerRevision) {
              const actual = await options.readContainerRevision(
                workspaceId,
                archiveId,
              );
              if (actual === null) {
                throw notServed(
                  'expectedRevision',
                  'This desktop keeps no revision per archived container.',
                );
              }
              if (actual !== expectedRevision) {
                throw new CanopyOperationError({
                  kind: 'conflict',
                  message:
                    'Archived container revision changed; refresh and retry deletion.',
                  code: 'core.archive.revisionConflict',
                  retry: AFTER_REFRESH_ARCHIVE_LIST,
                });
              }
              return actual;
            }
            if (expectedRevision !== 0) {
              throw notServed(
                'expectedRevision',
                'This desktop keeps no revision per archived container.',
              );
            }
            return 0;
          };

          await verifyRevision();

          const requiresGitCleanup = await containerRequiresGitStateCleanup(
            resolved.canonicalContainerDir,
            resolved.manifest,
          );

          assertArchiveDeleteRequestActive(context);
          context.markDispatched?.();

          let beforeDeleteRan = false;
          await deleteEffects.beforeDelete({
            workspaceId,
            archiveId,
            manifest: resolved.manifest,
            requiresGitCleanup,
          });
          beforeDeleteRan = true;

          let quarantinedAsidePath: string | null = null;
          try {
            if (await isRestoreInProgress(workspaceId, archiveId)) {
              throw new CanopyOperationError({
                kind: 'failed_precondition',
                message:
                  'Archived container cannot be deleted while restore is in progress.',
                code: 'core.archive.restoreInProgress',
                retry: AFTER_REFRESH_ARCHIVE_LIST,
              });
            }
            const committedRevision = await verifyRevision();
            await removeConfinedArchiveContainerDirectory({
              archiveRootPath: resolved.archiveRootPath,
              canonicalArchiveRoot: resolved.canonicalArchiveRoot,
              archiveRootIdentity: resolved.archiveRootIdentity,
              containerDirPath: resolved.canonicalContainerDir,
              containerIdentity: resolved.containerIdentity,
              archiveId,
              onQuarantined: (asidePath) => {
                quarantinedAsidePath = asidePath;
              },
            });
            if (deleteEffects.afterDelete) {
              await deleteEffects
                .afterDelete({
                  workspaceId,
                  archiveId,
                  manifest: resolved.manifest,
                })
                .catch(() => undefined);
            }
            return {
              archiveId,
              deleted: true,
              revision: committedRevision,
            };
          } catch (error) {
            if (beforeDeleteRan && deleteEffects.rollbackGitState) {
              const stillPresent =
                (await lstatOrNull(resolved.canonicalContainerDir)) !== null ||
                (quarantinedAsidePath !== null &&
                  (await lstatOrNull(quarantinedAsidePath)) !== null);
              if (stillPresent) {
                await deleteEffects
                  .rollbackGitState({
                    workspaceId,
                    archiveId,
                    manifest: resolved.manifest,
                  })
                  .catch(() => undefined);
              }
            }
            if (error instanceof CanopyOperationError) throw error;
            throw new CanopyOperationError(
              {
                kind: 'internal',
                message: 'Failed to remove archived container directory.',
                retry: { kind: 'never' },
              },
              error,
            );
          }
        },
      );
    },
  };
}

export function createDaemonArchiveDeleteModule(
  options: DaemonArchiveDeleteOptions,
): RuntimeModule {
  const ownAuthority =
    options.authorityId !== undefined
      ? (context: CanopyHandlerContext): void => {
          if (context.caller.authorityId !== options.authorityId) {
            throw new CanopyOperationError({
              kind: 'permission_denied',
              message:
                'Archived container deletion belongs to another authority.',
              code: 'core.archive.foreignAuthority',
              retry: { kind: 'never' },
            });
          }
        }
      : undefined;
  return createCoreArchiveDeleteModule(
    createDaemonArchiveDeleteHost(options),
    ownAuthority,
  );
}
