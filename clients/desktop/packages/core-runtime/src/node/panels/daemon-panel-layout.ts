import { lstatSync, realpathSync } from 'node:fs';
import { lstat } from 'node:fs/promises';
import { isAbsolute, join } from 'node:path';
import {
  CORE_PANEL_LAYOUT_GRANTS,
  CORE_PANEL_LAYOUT_INSTRUCTION_DEFINITIONS,
  CORE_PANEL_LAYOUT_QUERY_DEFINITIONS,
  CORE_PANEL_LAYOUT_WORKTREE_MAX_BYTES,
  CorePanelLayoutFileSchema,
  CorePanelLayoutWorktreeRawSchema,
  isWithinPanelLayoutTreeBounds,
  normalizePanelLayoutForWire,
  type CorePanelLayoutDefaultGetResult,
  type CorePanelLayoutDefaultSaveResult,
  type CorePanelLayoutModeGetResult,
  type CorePanelLayoutModeInitializeResult,
  type CorePanelLayoutModeSaveResult,
  type CorePanelLayoutSurface,
  type CorePanelLayoutWorktreeDeleteResult,
  type CorePanelLayoutWorktreeGetResult,
  type CorePanelLayoutWorktreeSaveResult,
  type CorePanelLayoutWorkspaceMode,
} from '@canopy/protocol/canopy-core';
import {
  APP_ADVISOR_PROJECT_ID,
  CODE_REVIEW_CHAT_PROJECT_ID,
  PIPELINE_EDITOR_PROJECT_ID,
  PLAN_EXPLORE_CHAT_PROJECT_ID,
  SHARED_CONTAINER_VIEWER_PROJECT_ID,
  isBotProjectId,
} from '@canopy/protocol/chat-targets';
import {
  PANEL_LAYOUT_FILE_VERSION,
  migratePanelLayout,
  sanitizeRawPlanPanelBindings,
  type SerializablePanelLayoutFile,
} from '@canopy/protocol/panels';
import { isWorkspaceLayoutMode } from '@canopy/protocol/preferences';
import { CanopyOperationError } from '../../runtime/errors';
import {
  defineRuntimeModule,
  type RuntimeModule,
} from '../../kernel/runtime-profile-graph';
import { isValidId } from '../identifiers';
import {
  ContainedPathRefusedError,
  resolveContainedRealPath,
  withContainedFile,
} from '../path-safety';
import { readWorkspaceIndex } from '../workspace/read-formats';
import {
  panelLayoutModeTargetExists,
  readBoundedContainedUtf8,
  verifyPanelLayoutCleanupStorageKey,
} from './panel-layout-target-exists';

const DEFAULT_PANEL_LAYOUT_CODE_FILENAME = 'default-panel-layout.json';
const DEFAULT_PANEL_LAYOUT_COWORK_FILENAME = 'default-panel-layout.cowork.json';
const PANEL_LAYOUT_MODE_FILENAME = 'panel-layout-mode.json';
const WORKTREE_PANEL_LAYOUT_FILENAME = 'panel-layout.json';
const MAX_DEFAULT_LAYOUT_FILE_BYTES = 4 * 1024 * 1024;
const MAX_WORKTREE_LAYOUT_FILE_BYTES = CORE_PANEL_LAYOUT_WORKTREE_MAX_BYTES;
const MAX_MODE_FILE_BYTES = 16 * 1024;
const WINDOWS_RENAME_RETRY_CODES = new Set(['EPERM', 'EACCES', 'EBUSY']);
const WINDOWS_RENAME_MAX_ATTEMPTS = 6;

/** Grants held by the launching desktop's proven peer for panel-layout storage. */
export const CORE_PANEL_LAYOUT_CALLER_GRANTS = [
  CORE_PANEL_LAYOUT_GRANTS.read,
  CORE_PANEL_LAYOUT_GRANTS.write,
] as const;

/** All core.panelLayout.* operations bound to the caller's client lease. */
export const CORE_PANEL_LAYOUT_OPERATIONS: readonly string[] = [
  ...Object.keys(CORE_PANEL_LAYOUT_QUERY_DEFINITIONS),
  ...Object.keys(CORE_PANEL_LAYOUT_INSTRUCTION_DEFINITIONS),
];

export type PanelLayoutFolderEntryUnlink = (
  anchor: string,
  entry: {
    readonly components: readonly string[];
    readonly folder: string;
    readonly entry: string;
  },
) => void;

export type PanelLayoutConfinedAtomicWrite = ((
  anchor: string,
  expectedRootIdentity: string,
  directorySegments: readonly string[],
  filename: string,
  tempName: string,
  content: Buffer,
  deadlineEpochMs: number,
  cancelFlag?: Uint8Array<SharedArrayBuffer>,
) => Promise<void>) & {
  readonly unlinkEntry?: PanelLayoutFolderEntryUnlink;
};

export interface DaemonPanelLayoutOptions {
  /** Canonical data root served by the core daemon. */
  readonly dataRoot: string;
  /**
   * Full-lifecycle handle-relative atomic file writer (wired by core-daemon
   * via the owned-child addon on Darwin, Linux, and Windows) covering missing
   * directory creation, exclusive temp file creation, write + flush, atomic
   * rename, and error-path identity-verified temp-file + empty-directory
   * rollback relative to opened
   * directory handles under `dataRoot`. When absent, writes fail closed with
   * `unavailable`.
   */
  readonly confinedWriteAtomic?: PanelLayoutConfinedAtomicWrite;
  /**
   * Optional handle-relative single-entry unlink helper. Defaults to
   * `confinedWriteAtomic?.unlinkEntry` when wired from `loadConfinedAtomicWrite`.
   * When absent, deletes fail closed with `unavailable`.
   */
  readonly confinedUnlink?: PanelLayoutFolderEntryUnlink;
  /**
   * Optional daemon-side worktree-data deletion hold admission
   * (`mutationFence.admit(worktreeDataFenceKey(workspaceId, worktreeId), scope, 'fence')`).
   * When provided, mode writes hold the fence through disk replacement and
   * refuse creating missing metadata for a deleted worktree or Work Entry.
   */
  readonly admitWorktreeDataKey?: (
    key: string,
    scope: { readonly workspaceId: string; readonly worktreeId: string },
  ) => () => void;
  /**
   * Optional daemon-side check asserting that desktop currently holds the
   * `dataCleanup` fence for `key` (and nothing else fences it) before daemon
   * cleanup unlinks `panel-layout.json` under a captured `storageKey`.
   */
  readonly assertDataCleanupHeld?: (key: string) => void;
  /**
   * Optional W5 / scope-backed worktree ID reader used alongside confined
   * workspace registry lookups before creating missing mode files.
   */
  readonly listRecordedWorktrees?: (
    workspaceId: string,
  ) => Promise<readonly string[] | null>;
}

interface DefaultPanelLayoutFileShape {
  readonly version: 1;
  readonly layout: SerializablePanelLayoutFile;
}

interface PanelLayoutModeFileV1 {
  readonly version: 1;
  readonly mode: CorePanelLayoutWorkspaceMode;
}

function isErrorWithCode(error: unknown, code: string): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    'code' in error &&
    error.code === code
  );
}

function errorCodeOf(error: unknown): string | undefined {
  if (
    typeof error === 'object' &&
    error !== null &&
    'code' in error &&
    typeof error.code === 'string'
  ) {
    return error.code;
  }
  return undefined;
}

function invalidTargetError(message: string): CanopyOperationError {
  return new CanopyOperationError({
    kind: 'invalid_argument',
    code: 'core.panelLayout.invalidTarget',
    message,
    retry: { kind: 'never' },
  });
}

function isPanelLayoutModeFileV1(
  value: unknown,
): value is PanelLayoutModeFileV1 {
  return (
    typeof value === 'object' &&
    value !== null &&
    'version' in value &&
    value.version === 1 &&
    'mode' in value &&
    isWorkspaceLayoutMode(value.mode)
  );
}

function defaultLayoutFilename(surface: CorePanelLayoutSurface): string {
  return surface === 'cowork'
    ? DEFAULT_PANEL_LAYOUT_COWORK_FILENAME
    : DEFAULT_PANEL_LAYOUT_CODE_FILENAME;
}

type IndexedWorkspaceMembership = 'indexed' | 'absent' | 'incomplete';

interface OperationCancellation {
  readonly signal?: AbortSignal;
  readonly deadlineAtMs?: number;
}

function cancellationOf(context: {
  readonly signal?: AbortSignal;
  readonly metadata?: { readonly deadlineAt?: string };
}): OperationCancellation {
  const rawDeadline = context.metadata?.deadlineAt;
  const parsed =
    rawDeadline === undefined ? Number.NaN : Date.parse(rawDeadline);
  return {
    ...(context.signal !== undefined ? { signal: context.signal } : {}),
    ...(Number.isFinite(parsed) ? { deadlineAtMs: parsed } : {}),
  };
}

function isOperationCancelled(
  cancellation: OperationCancellation | undefined,
): boolean {
  return Boolean(
    cancellation?.signal?.aborted ||
    (cancellation?.deadlineAtMs !== undefined &&
      Date.now() >= cancellation.deadlineAtMs),
  );
}

function throwIfAborted(cancellation: OperationCancellation | undefined): void {
  if (cancellation?.signal?.aborted) {
    throw new CanopyOperationError({
      kind: 'cancelled',
      message: 'Panel layout operation was cancelled.',
      retry: { kind: 'never' },
    });
  }
  if (
    cancellation?.deadlineAtMs !== undefined &&
    Date.now() >= cancellation.deadlineAtMs
  ) {
    throw new CanopyOperationError({
      kind: 'deadline_exceeded',
      message: 'Panel layout operation deadline expired.',
      retry: { kind: 'same_request' },
    });
  }
}

/**
 * Races a strictly read-only lookup or queue wait against caller cancellation
 * and wire `metadata.deadlineAt` so a stalled registry or index read cannot
 * keep holding a workspace mode queue after the RPC has already aborted or
 * expired. Never wrap in-flight disk writes with this helper: writes keep the
 * queue and mutation fence held until they finish or abort before `rename()`.
 */
async function awaitReadOnlyWithCancellation<T>(
  operation: Promise<T>,
  cancellation?: OperationCancellation,
): Promise<T> {
  // Observe the already-started promise BEFORE any early throw (such as
  // `throwIfAborted`) so a late rejection on `operation` can never escape as an
  // unhandled rejection and terminate the daemon process.
  void operation.catch(() => undefined);
  throwIfAborted(cancellation);
  if (!cancellation) {
    return operation;
  }
  const { signal, deadlineAtMs } = cancellation;
  if (!signal && deadlineAtMs === undefined) {
    return operation;
  }
  return new Promise<T>((resolve, reject) => {
    let settled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const cleanup = (): void => {
      if (timer !== undefined) {
        clearTimeout(timer);
        timer = undefined;
      }
      signal?.removeEventListener('abort', onAbort);
    };
    const finishResolve = (value: T): void => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(value);
    };
    const finishReject = (error: unknown): void => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(error instanceof Error ? error : new Error(String(error)));
    };
    const onAbort = (): void => {
      finishReject(
        new CanopyOperationError({
          kind: 'cancelled',
          message: 'Panel layout operation was cancelled.',
          retry: { kind: 'never' },
        }),
      );
    };
    const onDeadline = (): void => {
      finishReject(
        new CanopyOperationError({
          kind: 'deadline_exceeded',
          message: 'Panel layout operation deadline expired.',
          retry: { kind: 'same_request' },
        }),
      );
    };
    if (signal) {
      if (signal.aborted) {
        onAbort();
        return;
      }
      signal.addEventListener('abort', onAbort, { once: true });
    }
    if (deadlineAtMs !== undefined) {
      const MAX_TIMEOUT_MS = 2_147_483_647;
      const scheduleDeadline = (): void => {
        const remainingMs = deadlineAtMs - Date.now();
        if (remainingMs <= 0) {
          onDeadline();
          return;
        }
        timer = setTimeout(
          remainingMs > MAX_TIMEOUT_MS ? scheduleDeadline : onDeadline,
          Math.min(remainingMs, MAX_TIMEOUT_MS),
        );
        timer.unref?.();
      };
      scheduleDeadline();
    }
    operation.then(finishResolve, finishReject);
  });
}

function createIndexedWorkspaceLookup(
  dataRoot: string,
): (workspaceId: string) => Promise<IndexedWorkspaceMembership> {
  const indexPath = join(dataRoot, 'workspaces', 'index.json');

  return async (workspaceId: string): Promise<IndexedWorkspaceMembership> => {
    // Read via bounded withContainedFile (O_NOFOLLOW + realpath confinement +
    // regular-file verification + size limit) so symlinks, FIFOs, and oversized
    // index files cannot escape dataRoot or exhaust daemon memory.
    const read = await readBoundedContainedUtf8(dataRoot, indexPath);
    if (read.status === 'absent') {
      return 'absent';
    }
    if (read.status === 'unreadable') {
      return 'incomplete';
    }
    const index = readWorkspaceIndex(
      { state: 'present', raw: read.content },
      () => undefined,
    );
    if (index.authority !== 'ok' && index.authority !== 'partial') {
      return 'incomplete';
    }
    if (index.rawEntriesById.has(workspaceId)) {
      return 'indexed';
    }
    return index.authority === 'ok' ? 'absent' : 'incomplete';
  };
}

async function isAppManagedWorkspace(
  workspaceId: string,
  lookupIndexedWorkspace: (
    workspaceId: string,
  ) => Promise<IndexedWorkspaceMembership>,
): Promise<boolean> {
  if (
    isBotProjectId(workspaceId) ||
    workspaceId === SHARED_CONTAINER_VIEWER_PROJECT_ID
  ) {
    return true;
  }
  if (
    workspaceId !== PLAN_EXPLORE_CHAT_PROJECT_ID &&
    workspaceId !== CODE_REVIEW_CHAT_PROJECT_ID &&
    workspaceId !== PIPELINE_EDITOR_PROJECT_ID
  ) {
    return false;
  }
  const membership = await lookupIndexedWorkspace(workspaceId);
  if (membership === 'indexed') {
    return false;
  }
  if (membership === 'incomplete') {
    throw new CanopyOperationError({
      kind: 'unavailable',
      code: 'core.panelLayout.daemonUnavailable',
      message:
        'Workspace index is incomplete; cannot determine storage root for sentinel workspace.',
      retry: { kind: 'same_request' },
    });
  }
  return true;
}

async function runConfinedAtomicWrite(
  performWrite: () => Promise<void>,
  cancellation?: OperationCancellation,
): Promise<void> {
  for (let attempt = 1; attempt <= WINDOWS_RENAME_MAX_ATTEMPTS; attempt++) {
    throwIfAborted(cancellation);
    try {
      await performWrite();
      return;
    } catch (error) {
      const code = errorCodeOf(error);
      if (code === 'ERR_OPERATION_CANCELLED') {
        throw new CanopyOperationError({
          kind: 'cancelled',
          message: 'Panel layout operation was cancelled.',
          retry: { kind: 'never' },
        });
      }
      if (code === 'ERR_DEADLINE_EXCEEDED') {
        throw new CanopyOperationError({
          kind: 'deadline_exceeded',
          message: 'Panel layout operation deadline expired.',
          retry: { kind: 'same_request' },
        });
      }
      if (code === 'ERR_MEMORY_FOLDER_CHANGED') {
        throw invalidTargetError(
          'Panel layout directory or target must be confined inside the data root.',
        );
      }
      if (code !== undefined && WINDOWS_RENAME_RETRY_CODES.has(code)) {
        if (attempt < WINDOWS_RENAME_MAX_ATTEMPTS) {
          await new Promise((resolve) => {
            setTimeout(resolve, 15 * attempt);
          });
          continue;
        }
        throw new CanopyOperationError({
          kind: 'unavailable',
          code: 'core.panelLayout.daemonUnavailable',
          message:
            'Panel layout storage is temporarily busy. Try again in a moment.',
          retry: { kind: 'same_request' },
        });
      }
      throw error;
    }
  }
}

export function createDaemonPanelLayoutModule(
  options: DaemonPanelLayoutOptions,
): RuntimeModule {
  if (!isAbsolute(options.dataRoot)) {
    throw new Error('Daemon panel layout dataRoot must be an absolute path.');
  }
  const { dataRoot, confinedWriteAtomic } = options;
  const confinedUnlink =
    options.confinedUnlink ?? confinedWriteAtomic?.unlinkEntry;
  const resolveStartupRoot = (): {
    readonly anchor: string;
    readonly identity: string;
  } => {
    let info: ReturnType<typeof lstatSync>;
    try {
      info = lstatSync(dataRoot, { bigint: true });
    } catch {
      throw invalidTargetError(
        'Panel layout data root must be a non-symlink directory.',
      );
    }
    if (info.isSymbolicLink() || !info.isDirectory()) {
      throw invalidTargetError(
        'Panel layout data root must be a non-symlink directory.',
      );
    }
    const anchor = realpathSync(dataRoot);
    const anchorInfo = lstatSync(anchor, { bigint: true });
    if (
      anchorInfo.isSymbolicLink() ||
      !anchorInfo.isDirectory() ||
      anchorInfo.dev !== info.dev ||
      anchorInfo.ino !== info.ino
    ) {
      throw invalidTargetError('Panel layout data root could not be verified.');
    }
    return { anchor, identity: `${anchorInfo.dev}:${anchorInfo.ino}` };
  };
  let pinnedRoot: {
    readonly anchor: string;
    readonly identity: string;
  } | null = null;
  try {
    pinnedRoot = resolveStartupRoot();
  } catch {
    pinnedRoot = null;
  }
  const isIndexedWorkspace = createIndexedWorkspaceLookup(dataRoot);
  const fileQueues = new Map<string, Promise<void>>();
  let atomicWriteCounter = 0;

  async function withFileQueue<T>(
    filePath: string,
    operation: () => Promise<T>,
    cancellation?: OperationCancellation,
  ): Promise<T> {
    throwIfAborted(cancellation);
    const previous = fileQueues.get(filePath) ?? Promise.resolve();
    let release: (() => void) | undefined;
    const current = new Promise<void>((resolve) => {
      release = resolve;
    });
    const queued = previous.then(() => current);
    fileQueues.set(filePath, queued);
    // Clean up the queue slot only once BOTH `previous` and `current` settle so
    // cancelling the tail waiter while its predecessor is still running never
    // removes the predecessor from the queue.
    void queued.finally(() => {
      if (fileQueues.get(filePath) === queued) {
        fileQueues.delete(filePath);
      }
    });
    try {
      await awaitReadOnlyWithCancellation(previous, cancellation);
      throwIfAborted(cancellation);
      return await operation();
    } finally {
      release?.();
    }
  }

  async function verifyPinnedRoot(): Promise<{
    readonly anchor: string;
    readonly identity: string;
  }> {
    if (pinnedRoot === null) {
      pinnedRoot = resolveStartupRoot();
    }
    const root = pinnedRoot;
    let liveRootStats: Awaited<ReturnType<typeof lstat>>;
    try {
      liveRootStats = await lstat(dataRoot, { bigint: true });
    } catch {
      throw invalidTargetError(
        'Panel layout data root is missing or inaccessible.',
      );
    }
    if (
      liveRootStats.isSymbolicLink() ||
      !liveRootStats.isDirectory() ||
      `${liveRootStats.dev}:${liveRootStats.ino}` !== root.identity
    ) {
      throw invalidTargetError(
        'Panel layout data root changed after daemon startup.',
      );
    }
    return root;
  }

  async function readConfinedUtf8(
    filePath: string,
    maxBytes: number,
    onTooLarge: 'null' | 'incompatible' = 'null',
    tooLargeMessage = 'The saved default panel layout exceeds the supported size limit and cannot be transferred.',
  ): Promise<string | null> {
    await verifyPinnedRoot();
    const rejectTooLarge = (): null => {
      if (onTooLarge === 'incompatible') {
        throw new CanopyOperationError({
          kind: 'failed_precondition',
          message: tooLargeMessage,
          retry: { kind: 'never' },
        });
      }
      return null;
    };
    try {
      const content = await withContainedFile(
        dataRoot,
        filePath,
        async (handle) => {
          const stats = await handle.stat();
          if (stats.size > maxBytes) {
            return rejectTooLarge();
          }
          const chunks: Buffer[] = [];
          let total = 0;
          const buf = Buffer.allocUnsafe(Math.min(64 * 1024, maxBytes + 1));
          for (;;) {
            const remaining = maxBytes + 1 - total;
            const toRead = Math.min(buf.length, remaining);
            const { bytesRead } = await handle.read(buf, 0, toRead, null);
            if (bytesRead === 0) {
              break;
            }
            total += bytesRead;
            if (total > maxBytes) {
              return rejectTooLarge();
            }
            chunks.push(Buffer.from(buf.subarray(0, bytesRead)));
          }
          return Buffer.concat(chunks, total).toString('utf8');
        },
      );
      await verifyPinnedRoot();
      return content;
    } catch (error) {
      if (error instanceof CanopyOperationError) {
        throw error;
      }
      if (error instanceof ContainedPathRefusedError) {
        throw invalidTargetError(
          'Panel layout target must be a regular file inside the data root.',
        );
      }
      if (isErrorWithCode(error, 'ENOENT')) {
        await verifyPinnedRoot();
        return null;
      }
      throw new CanopyOperationError({
        kind: 'unavailable',
        code: 'core.panelLayout.daemonUnavailable',
        message: 'Panel layout file could not be read.',
        retry: { kind: 'same_request' },
      });
    }
  }

  async function writeFileAtomically(
    directorySegments: readonly string[],
    filename: string,
    content: string,
    cancellation?: OperationCancellation,
  ): Promise<void> {
    throwIfAborted(cancellation);
    if (confinedWriteAtomic === undefined) {
      throw new CanopyOperationError({
        kind: 'unavailable',
        code: 'core.panelLayout.daemonUnavailable',
        message:
          'Confined panel layout write helper is unavailable on this daemon.',
        retry: { kind: 'same_request' },
      });
    }
    const root = await verifyPinnedRoot();
    throwIfAborted(cancellation);
    const payload = Buffer.from(content, 'utf8');
    const deadlineEpochMs = cancellation?.deadlineAtMs ?? 0;
    const cancelFlag = new Uint8Array(new SharedArrayBuffer(1));
    const onAbort = (): void => {
      Atomics.store(cancelFlag, 0, 1);
    };
    const signal = cancellation?.signal;
    if (signal) {
      if (signal.aborted) {
        onAbort();
        throwIfAborted(cancellation);
      }
      signal.addEventListener('abort', onAbort, { once: true });
    }
    try {
      await runConfinedAtomicWrite(async () => {
        atomicWriteCounter =
          atomicWriteCounter >= Number.MAX_SAFE_INTEGER
            ? 1
            : atomicWriteCounter + 1;
        const tempName = `.${filename}.${String(process.pid)}.${String(Date.now())}-${String(atomicWriteCounter)}.tmp`;
        await confinedWriteAtomic(
          root.anchor,
          root.identity,
          directorySegments,
          filename,
          tempName,
          payload,
          deadlineEpochMs,
          cancelFlag,
        );
      }, cancellation);
    } finally {
      signal?.removeEventListener('abort', onAbort);
    }
  }

  async function unlinkFileConfined(
    directorySegments: readonly string[],
    filename: string,
    cancellation?: OperationCancellation,
    beforeUnlink?: () => void,
  ): Promise<void> {
    throwIfAborted(cancellation);
    if (confinedUnlink === undefined) {
      throw new CanopyOperationError({
        kind: 'unavailable',
        code: 'core.panelLayout.daemonUnavailable',
        message:
          'Confined panel layout delete helper is unavailable on this daemon.',
        retry: { kind: 'same_request' },
      });
    }
    const parentDir = join(dataRoot, ...directorySegments);
    const filePath = join(parentDir, filename);
    for (let attempt = 1; attempt <= WINDOWS_RENAME_MAX_ATTEMPTS; attempt++) {
      throwIfAborted(cancellation);
      const root = await verifyPinnedRoot();
      try {
        await resolveContainedRealPath(dataRoot, parentDir);
      } catch (error) {
        if (error instanceof ContainedPathRefusedError) {
          throw invalidTargetError(
            'Panel layout directory or target must be confined inside the data root.',
          );
        }
        if (
          isErrorWithCode(error, 'ENOENT') ||
          isErrorWithCode(error, 'ENOTDIR')
        ) {
          await verifyPinnedRoot();
          return;
        }
        throw new CanopyOperationError({
          kind: 'unavailable',
          code: 'core.panelLayout.daemonUnavailable',
          message: 'Panel layout directory could not be verified.',
          retry: { kind: 'same_request' },
        });
      }
      let parentInfo: Awaited<ReturnType<typeof lstat>>;
      try {
        parentInfo = await lstat(parentDir, { bigint: true });
      } catch (error) {
        if (
          isErrorWithCode(error, 'ENOENT') ||
          isErrorWithCode(error, 'ENOTDIR')
        ) {
          await verifyPinnedRoot();
          return;
        }
        throw new CanopyOperationError({
          kind: 'unavailable',
          code: 'core.panelLayout.daemonUnavailable',
          message: 'Panel layout directory could not be inspected.',
          retry: { kind: 'same_request' },
        });
      }
      if (parentInfo.isSymbolicLink() || !parentInfo.isDirectory()) {
        throw invalidTargetError(
          'Panel layout directory or target must be confined inside the data root.',
        );
      }
      let fileInfo: Awaited<ReturnType<typeof lstat>>;
      try {
        fileInfo = await lstat(filePath, { bigint: true });
      } catch (error) {
        if (
          isErrorWithCode(error, 'ENOENT') ||
          isErrorWithCode(error, 'ENOTDIR')
        ) {
          await verifyPinnedRoot();
          return;
        }
        throw new CanopyOperationError({
          kind: 'unavailable',
          code: 'core.panelLayout.daemonUnavailable',
          message: 'Panel layout file could not be inspected.',
          retry: { kind: 'same_request' },
        });
      }
      if (fileInfo.isSymbolicLink() || !fileInfo.isFile()) {
        throw invalidTargetError(
          'Panel layout target must be a regular file inside the data root.',
        );
      }
      try {
        await resolveContainedRealPath(dataRoot, filePath);
      } catch (error) {
        if (error instanceof ContainedPathRefusedError) {
          throw invalidTargetError(
            'Panel layout target must be a regular file inside the data root.',
          );
        }
        if (
          isErrorWithCode(error, 'ENOENT') ||
          isErrorWithCode(error, 'ENOTDIR')
        ) {
          await verifyPinnedRoot();
          return;
        }
        throw new CanopyOperationError({
          kind: 'unavailable',
          code: 'core.panelLayout.daemonUnavailable',
          message: 'Panel layout target could not be verified.',
          retry: { kind: 'same_request' },
        });
      }
      throwIfAborted(cancellation);
      beforeUnlink?.();
      try {
        confinedUnlink(root.anchor, {
          components: [...directorySegments, filename],
          folder: `${parentInfo.dev}:${parentInfo.ino}`,
          entry: `${fileInfo.dev}:${fileInfo.ino}`,
        });
        await verifyPinnedRoot();
        return;
      } catch (error) {
        const code = errorCodeOf(error);
        if (code === 'ENOENT') {
          await verifyPinnedRoot();
          return;
        }
        if (code === 'ERR_MEMORY_FOLDER_CHANGED') {
          throw invalidTargetError(
            'Panel layout directory or target must be confined inside the data root.',
          );
        }
        if (code !== undefined && WINDOWS_RENAME_RETRY_CODES.has(code)) {
          if (attempt < WINDOWS_RENAME_MAX_ATTEMPTS) {
            await new Promise((resolve) => {
              setTimeout(resolve, 15 * attempt);
            });
            continue;
          }
          throw new CanopyOperationError({
            kind: 'unavailable',
            code: 'core.panelLayout.daemonUnavailable',
            message:
              'Panel layout storage is temporarily busy. Try again in a moment.',
            retry: { kind: 'same_request' },
          });
        }
        throw new CanopyOperationError({
          kind: 'unavailable',
          code: 'core.panelLayout.daemonUnavailable',
          message: 'Panel layout file could not be deleted.',
          retry: { kind: 'same_request' },
        });
      }
    }
  }

  function buildWorktreeTarget(
    container: 'app-workspaces' | 'workspaces',
    workspaceId: string,
    storageKey: string,
    filename: string,
  ): {
    readonly container: 'app-workspaces' | 'workspaces';
    readonly directorySegments: readonly string[];
    readonly filePath: string;
  } {
    if (!isValidId(storageKey)) {
      throw invalidTargetError(
        'Invalid worktree storage key: must be lowercase alphanumeric with hyphens',
      );
    }
    const directorySegments = [
      container,
      workspaceId,
      'worktree-data',
      storageKey,
    ] as const;
    return {
      container,
      directorySegments,
      filePath: join(dataRoot, ...directorySegments, filename),
    };
  }

  function buildModeTarget(
    container: 'app-workspaces' | 'workspaces',
    workspaceId: string,
    storageKey: string,
  ): {
    readonly container: 'app-workspaces' | 'workspaces';
    readonly directorySegments: readonly string[];
    readonly filePath: string;
  } {
    return buildWorktreeTarget(
      container,
      workspaceId,
      storageKey,
      PANEL_LAYOUT_MODE_FILENAME,
    );
  }

  async function resolveModeContainer(
    workspaceId: string,
    worktreeId: string,
    cancellation?: OperationCancellation,
  ): Promise<'app-workspaces' | 'workspaces'> {
    if (!isValidId(workspaceId)) {
      throw invalidTargetError(
        'Invalid workspaceId: must be lowercase alphanumeric with hyphens',
      );
    }
    if (!isValidId(worktreeId)) {
      throw invalidTargetError(
        'Invalid worktreeId: must be lowercase alphanumeric with hyphens',
      );
    }
    return (await awaitReadOnlyWithCancellation(
      isAppManagedWorkspace(workspaceId, isIndexedWorkspace),
      cancellation,
    ))
      ? 'app-workspaces'
      : 'workspaces';
  }

  async function admitModeWrite(
    container: 'app-workspaces' | 'workspaces',
    workspaceId: string,
    worktreeId: string,
    cancellation?: OperationCancellation,
  ): Promise<{
    readonly release: (() => void) | undefined;
    readonly storageKey?: string;
    readonly targetAbsent: boolean;
  }> {
    throwIfAborted(cancellation);
    const isCancelled = (): boolean => isOperationCancelled(cancellation);
    const preState = await awaitReadOnlyWithCancellation(
      panelLayoutModeTargetExists({
        dataRoot,
        container,
        workspaceId,
        worktreeId,
        isCancelled,
        ...(options.listRecordedWorktrees && {
          listRecordedWorktrees: options.listRecordedWorktrees,
        }),
      }),
      cancellation,
    );
    throwIfAborted(cancellation);
    if (preState.state === 'uncertain') {
      throw new CanopyOperationError({
        kind: 'unavailable',
        code: 'core.panelLayout.daemonUnavailable',
        message:
          'Could not verify whether this worktree still exists; retry when its registry is readable.',
        retry: { kind: 'same_request' },
      });
    }
    if (!options.admitWorktreeDataKey) {
      return {
        release: undefined,
        ...(preState.state === 'present' && preState.storageKey !== undefined
          ? { storageKey: preState.storageKey }
          : {}),
        targetAbsent: preState.state === 'absent',
      };
    }
    const fenceWorktreeId =
      preState.state === 'present' && preState.canonicalId !== undefined
        ? preState.canonicalId
        : worktreeId;
    const admittedFenceKey = `data:${workspaceId}/${fenceWorktreeId}`;
    let release: () => void;
    try {
      release = options.admitWorktreeDataKey(admittedFenceKey, {
        workspaceId,
        worktreeId: fenceWorktreeId,
      });
    } catch (error) {
      if (error instanceof CanopyOperationError) {
        const fenceReason: unknown =
          typeof error.payload.details === 'object' &&
          error.payload.details !== null
            ? Object.getOwnPropertyDescriptor(error.payload.details, 'fence')
                ?.value
            : undefined;
        if (
          error.payload.kind === 'unavailable' ||
          fenceReason === 'awaitingOwner'
        ) {
          throw new CanopyOperationError({
            kind: 'unavailable',
            code: 'core.panelLayout.daemonUnavailable',
            message: error.payload.message,
            retry: { kind: 'same_request' },
          });
        }
        if (error.payload.kind === 'failed_precondition') {
          throw new CanopyOperationError({
            kind: 'failed_precondition',
            message: error.payload.message,
            retry: { kind: 'never' },
          });
        }
      }
      throw error;
    }
    try {
      throwIfAborted(cancellation);
      // Re-verify target existence and canonical identity under the admitted
      // fence so a concurrent registry change before admission cannot escape
      // cleanup fencing or redirect onto a wrong storageKey.
      const targetState = await awaitReadOnlyWithCancellation(
        panelLayoutModeTargetExists({
          dataRoot,
          container,
          workspaceId,
          worktreeId,
          isCancelled,
          ...(options.listRecordedWorktrees && {
            listRecordedWorktrees: options.listRecordedWorktrees,
          }),
        }),
        cancellation,
      );
      throwIfAborted(cancellation);
      if (targetState.state === 'uncertain') {
        throw new CanopyOperationError({
          kind: 'unavailable',
          code: 'core.panelLayout.daemonUnavailable',
          message:
            'Could not verify whether this worktree still exists; retry when its registry is readable.',
          retry: { kind: 'same_request' },
        });
      }
      if (
        targetState.state === 'present' &&
        targetState.canonicalId !== undefined &&
        admittedFenceKey !== `data:${workspaceId}/${targetState.canonicalId}`
      ) {
        throw new CanopyOperationError({
          kind: 'unavailable',
          code: 'core.panelLayout.daemonUnavailable',
          message:
            'Worktree identity changed during fence admission; retry against the canonical worktree.',
          retry: { kind: 'same_request' },
        });
      }
      return {
        release,
        ...(targetState.state === 'present' &&
        targetState.storageKey !== undefined
          ? { storageKey: targetState.storageKey }
          : {}),
        targetAbsent: targetState.state === 'absent',
      };
    } catch (error) {
      release();
      throw error;
    }
  }

  function assertWorktreeDataCleanupHeld(
    workspaceId: string,
    worktreeId: string,
  ): void {
    if (!options.assertDataCleanupHeld) {
      throw new CanopyOperationError({
        kind: 'unavailable',
        code: 'core.panelLayout.daemonUnavailable',
        message:
          'Worktree cleanup hold verification is unavailable on this daemon.',
        retry: { kind: 'same_request' },
      });
    }
    try {
      options.assertDataCleanupHeld(`data:${workspaceId}/${worktreeId}`);
    } catch (error) {
      if (error instanceof CanopyOperationError) {
        const fenceReason: unknown =
          typeof error.payload.details === 'object' &&
          error.payload.details !== null
            ? Object.getOwnPropertyDescriptor(error.payload.details, 'fence')
                ?.value
            : undefined;
        if (
          error.payload.kind === 'unavailable' ||
          fenceReason === 'awaitingOwner'
        ) {
          throw new CanopyOperationError({
            kind: 'unavailable',
            code: 'core.panelLayout.daemonUnavailable',
            message: error.payload.message,
            retry: { kind: 'same_request' },
          });
        }
        if (error.payload.kind === 'failed_precondition') {
          throw new CanopyOperationError({
            kind: 'failed_precondition',
            message: error.payload.message,
            retry: { kind: 'never' },
          });
        }
      }
      throw error;
    }
  }

  async function readModeUnlocked(
    directorySegments: readonly string[],
  ): Promise<CorePanelLayoutWorkspaceMode | null> {
    const filePath = join(
      dataRoot,
      ...directorySegments,
      PANEL_LAYOUT_MODE_FILENAME,
    );
    const raw = await readConfinedUtf8(filePath, MAX_MODE_FILE_BYTES);
    if (raw === null) {
      return null;
    }
    try {
      const parsed: unknown = JSON.parse(raw);
      return isPanelLayoutModeFileV1(parsed) ? parsed.mode : null;
    } catch {
      return null;
    }
  }

  async function writeModeUnlocked(
    directorySegments: readonly string[],
    mode: CorePanelLayoutWorkspaceMode,
    cancellation?: OperationCancellation,
  ): Promise<void> {
    const file: PanelLayoutModeFileV1 = { version: 1, mode };
    await writeFileAtomically(
      directorySegments,
      PANEL_LAYOUT_MODE_FILENAME,
      `${JSON.stringify(file, null, 2)}\n`,
      cancellation,
    );
  }

  return defineRuntimeModule({
    name: 'core.panelLayout',
    plane: 'core',
    definitions: {
      queries: CORE_PANEL_LAYOUT_QUERY_DEFINITIONS,
      instructions: CORE_PANEL_LAYOUT_INSTRUCTION_DEFINITIONS,
      streams: {},
    },
    handlers: {
      queries: {
        'core.panelLayout.default.get': async (
          params,
          context,
        ): Promise<CorePanelLayoutDefaultGetResult> => {
          const cancellation = cancellationOf(context);
          throwIfAborted(cancellation);
          const filename = defaultLayoutFilename(params.surface);
          const filePath = join(dataRoot, filename);
          return withFileQueue(
            filePath,
            async () => {
              throwIfAborted(cancellation);
              const raw = await awaitReadOnlyWithCancellation(
                readConfinedUtf8(
                  filePath,
                  MAX_DEFAULT_LAYOUT_FILE_BYTES,
                  'incompatible',
                ),
                cancellation,
              );
              throwIfAborted(cancellation);
              if (raw === null) {
                return { layout: null };
              }
              let parsed: unknown = null;
              try {
                parsed = JSON.parse(raw);
              } catch {
                return { layout: null };
              }
              if (
                typeof parsed !== 'object' ||
                parsed === null ||
                !('layout' in parsed)
              ) {
                return { layout: null };
              }
              if (!isWithinPanelLayoutTreeBounds(parsed.layout)) {
                // Return a typed incompatibility error instead of null so
                // destructive callers (such as Reset) stop before teardown and
                // leave a legacy-valid over-bound template intact on disk.
                throw new CanopyOperationError({
                  kind: 'failed_precondition',
                  message:
                    'The saved default panel layout exceeds the supported depth or size limits and cannot be transferred.',
                  retry: { kind: 'never' },
                });
              }
              const layout = migratePanelLayout(
                sanitizeRawPlanPanelBindings(parsed.layout),
              );
              if (layout === null) {
                return { layout: null };
              }
              const normalized = normalizePanelLayoutForWire(layout);
              const checked = CorePanelLayoutFileSchema.safeParse(normalized);
              if (!checked.success) {
                throw new CanopyOperationError({
                  kind: 'failed_precondition',
                  message:
                    'The saved default panel layout is incompatible with the wire schema limits and cannot be transferred.',
                  retry: { kind: 'never' },
                });
              }
              return { layout: checked.data };
            },
            cancellation,
          );
        },
        'core.panelLayout.mode.get': async (
          params,
          context,
        ): Promise<CorePanelLayoutModeGetResult> => {
          const cancellation = cancellationOf(context);
          throwIfAborted(cancellation);
          if (params.workspaceId === APP_ADVISOR_PROJECT_ID) {
            if (!isValidId(params.worktreeId)) {
              throw invalidTargetError(
                'Invalid worktreeId: must be lowercase alphanumeric with hyphens',
              );
            }
            return { mode: null };
          }
          const workspaceQueueKey = `mode-workspace:${params.workspaceId}`;
          return withFileQueue(
            workspaceQueueKey,
            async () => {
              throwIfAborted(cancellation);
              const container = await resolveModeContainer(
                params.workspaceId,
                params.worktreeId,
                cancellation,
              );
              throwIfAborted(cancellation);
              const isCancelled = (): boolean =>
                isOperationCancelled(cancellation);
              const targetState = await awaitReadOnlyWithCancellation(
                panelLayoutModeTargetExists({
                  dataRoot,
                  container,
                  workspaceId: params.workspaceId,
                  worktreeId: params.worktreeId,
                  isCancelled,
                  ...(options.listRecordedWorktrees && {
                    listRecordedWorktrees: options.listRecordedWorktrees,
                  }),
                }),
                cancellation,
              );
              throwIfAborted(cancellation);
              if (targetState.state === 'uncertain') {
                throw new CanopyOperationError({
                  kind: 'unavailable',
                  code: 'core.panelLayout.daemonUnavailable',
                  message:
                    'Could not verify canonical worktree storage key; retry when its registry is readable.',
                  retry: { kind: 'same_request' },
                });
              }
              const storageKey =
                targetState.state === 'present' &&
                targetState.storageKey !== undefined
                  ? targetState.storageKey
                  : params.worktreeId;
              const target = buildModeTarget(
                container,
                params.workspaceId,
                storageKey,
              );
              return withFileQueue(
                target.filePath,
                async () => {
                  throwIfAborted(cancellation);
                  const mode = await awaitReadOnlyWithCancellation(
                    readModeUnlocked(target.directorySegments),
                    cancellation,
                  );
                  return { mode };
                },
                cancellation,
              );
            },
            cancellation,
          );
        },
        'core.panelLayout.worktree.get': async (
          params,
          context,
        ): Promise<CorePanelLayoutWorktreeGetResult> => {
          const cancellation = cancellationOf(context);
          throwIfAborted(cancellation);
          const workspaceQueueKey = `worktree-layout-workspace:${params.workspaceId}`;
          return withFileQueue(
            workspaceQueueKey,
            async () => {
              throwIfAborted(cancellation);
              const container = await resolveModeContainer(
                params.workspaceId,
                params.worktreeId,
                cancellation,
              );
              throwIfAborted(cancellation);
              const isCancelled = (): boolean =>
                isOperationCancelled(cancellation);
              const targetState = await awaitReadOnlyWithCancellation(
                panelLayoutModeTargetExists({
                  dataRoot,
                  container,
                  workspaceId: params.workspaceId,
                  worktreeId: params.worktreeId,
                  isCancelled,
                  ...(options.listRecordedWorktrees && {
                    listRecordedWorktrees: options.listRecordedWorktrees,
                  }),
                }),
                cancellation,
              );
              throwIfAborted(cancellation);
              if (targetState.state === 'uncertain') {
                throw new CanopyOperationError({
                  kind: 'unavailable',
                  code: 'core.panelLayout.daemonUnavailable',
                  message:
                    'Could not verify canonical worktree storage key; retry when its registry is readable.',
                  retry: { kind: 'same_request' },
                });
              }
              const storageKey =
                targetState.state === 'present' &&
                targetState.storageKey !== undefined
                  ? targetState.storageKey
                  : params.worktreeId;
              const target = buildWorktreeTarget(
                container,
                params.workspaceId,
                storageKey,
                WORKTREE_PANEL_LAYOUT_FILENAME,
              );
              return withFileQueue(
                target.filePath,
                async () => {
                  throwIfAborted(cancellation);
                  const raw = await awaitReadOnlyWithCancellation(
                    readConfinedUtf8(
                      target.filePath,
                      MAX_WORKTREE_LAYOUT_FILE_BYTES,
                      'incompatible',
                      'The saved worktree panel layout exceeds the supported size limit and cannot be transferred.',
                    ),
                    cancellation,
                  );
                  throwIfAborted(cancellation);
                  if (raw === null) {
                    return { layout: null, fileState: 'absent' };
                  }
                  let parsed: unknown = null;
                  try {
                    parsed = JSON.parse(raw);
                  } catch {
                    return { layout: null, fileState: 'corrupt' };
                  }
                  const checked =
                    CorePanelLayoutWorktreeRawSchema.safeParse(parsed);
                  if (!checked.success) {
                    throw new CanopyOperationError({
                      kind: 'failed_precondition',
                      message:
                        'The saved worktree panel layout is incompatible with the wire schema limits and cannot be transferred.',
                      retry: { kind: 'never' },
                    });
                  }
                  return { layout: checked.data, fileState: 'present' };
                },
                cancellation,
              );
            },
            cancellation,
          );
        },
      },
      instructions: {
        'core.panelLayout.default.save': async (
          params,
          context,
        ): Promise<CorePanelLayoutDefaultSaveResult> => {
          const cancellation = cancellationOf(context);
          throwIfAborted(cancellation);
          if (!isWithinPanelLayoutTreeBounds(params.layout)) {
            return { saved: false };
          }
          const validated = migratePanelLayout(params.layout);
          if (validated === null) {
            return { saved: false };
          }
          const normalized = normalizePanelLayoutForWire(validated);
          const file: DefaultPanelLayoutFileShape = {
            version: PANEL_LAYOUT_FILE_VERSION,
            layout: normalized,
          };
          const serialized = JSON.stringify(file, null, 2);
          if (
            Buffer.byteLength(serialized, 'utf8') >
            MAX_DEFAULT_LAYOUT_FILE_BYTES
          ) {
            return { saved: false };
          }
          const filename = defaultLayoutFilename(params.surface);
          const filePath = join(dataRoot, filename);
          return withFileQueue(
            filePath,
            async () => {
              throwIfAborted(cancellation);
              await writeFileAtomically([], filename, serialized, cancellation);
              return { saved: true };
            },
            cancellation,
          );
        },
        'core.panelLayout.mode.initialize': async (
          params,
          context,
        ): Promise<CorePanelLayoutModeInitializeResult> => {
          const cancellation = cancellationOf(context);
          throwIfAborted(cancellation);
          if (params.workspaceId === APP_ADVISOR_PROJECT_ID) {
            if (!isValidId(params.worktreeId)) {
              throw invalidTargetError(
                'Invalid worktreeId: must be lowercase alphanumeric with hyphens',
              );
            }
            return { mode: 'advanced' };
          }
          // Serialize workspace mode mutations before the first async registry
          // lookup so arrival order holds across both UUID and legacy storageKey
          // aliases for the same physical file.
          const workspaceQueueKey = `mode-workspace:${params.workspaceId}`;
          return withFileQueue(
            workspaceQueueKey,
            async () => {
              throwIfAborted(cancellation);
              const container = await resolveModeContainer(
                params.workspaceId,
                params.worktreeId,
                cancellation,
              );
              const admission = await admitModeWrite(
                container,
                params.workspaceId,
                params.worktreeId,
                cancellation,
              );
              try {
                const target = buildModeTarget(
                  container,
                  params.workspaceId,
                  admission.storageKey ?? params.worktreeId,
                );
                return await withFileQueue(
                  target.filePath,
                  async () => {
                    throwIfAborted(cancellation);
                    const existing = await awaitReadOnlyWithCancellation(
                      readModeUnlocked(target.directorySegments),
                      cancellation,
                    );
                    if (existing !== null) {
                      return { mode: existing };
                    }
                    if (admission.targetAbsent) {
                      throw new CanopyOperationError({
                        kind: 'failed_precondition',
                        message:
                          'This worktree no longer exists, so its layout mode is not written again.',
                        retry: { kind: 'never' },
                      });
                    }
                    throwIfAborted(cancellation);
                    await writeModeUnlocked(
                      target.directorySegments,
                      params.mode,
                      cancellation,
                    );
                    return { mode: params.mode };
                  },
                  cancellation,
                );
              } finally {
                admission.release?.();
              }
            },
            cancellation,
          );
        },
        'core.panelLayout.mode.save': async (
          params,
          context,
        ): Promise<CorePanelLayoutModeSaveResult> => {
          const cancellation = cancellationOf(context);
          throwIfAborted(cancellation);
          if (params.workspaceId === APP_ADVISOR_PROJECT_ID) {
            if (!isValidId(params.worktreeId)) {
              throw invalidTargetError(
                'Invalid worktreeId: must be lowercase alphanumeric with hyphens',
              );
            }
            return {};
          }
          // Serialize workspace mode mutations before the first async registry
          // lookup so an earlier slow lookup (including across UUID vs legacy
          // storageKey aliases) can never overwrite a newer save.
          const workspaceQueueKey = `mode-workspace:${params.workspaceId}`;
          return withFileQueue(
            workspaceQueueKey,
            async () => {
              throwIfAborted(cancellation);
              const container = await resolveModeContainer(
                params.workspaceId,
                params.worktreeId,
                cancellation,
              );
              const admission = await admitModeWrite(
                container,
                params.workspaceId,
                params.worktreeId,
                cancellation,
              );
              try {
                const target = buildModeTarget(
                  container,
                  params.workspaceId,
                  admission.storageKey ?? params.worktreeId,
                );
                return await withFileQueue(
                  target.filePath,
                  async () => {
                    throwIfAborted(cancellation);
                    if (admission.targetAbsent) {
                      throw new CanopyOperationError({
                        kind: 'failed_precondition',
                        message:
                          'This worktree no longer exists, so its layout mode is not written again.',
                        retry: { kind: 'never' },
                      });
                    }
                    throwIfAborted(cancellation);
                    await writeModeUnlocked(
                      target.directorySegments,
                      params.mode,
                      cancellation,
                    );
                    return {};
                  },
                  cancellation,
                );
              } finally {
                admission.release?.();
              }
            },
            cancellation,
          );
        },
        'core.panelLayout.worktree.save': async (
          params,
          context,
        ): Promise<CorePanelLayoutWorktreeSaveResult> => {
          const cancellation = cancellationOf(context);
          throwIfAborted(cancellation);
          if (!isWithinPanelLayoutTreeBounds(params.layout)) {
            return { saved: false };
          }
          const validated = migratePanelLayout(params.layout);
          if (validated === null) {
            return { saved: false };
          }
          const normalized = normalizePanelLayoutForWire(validated);
          const persisted = {
            ...normalized,
            hasUserChanges: params.hasUserChanges !== false,
          };
          const serialized = JSON.stringify(persisted, null, 2);
          if (
            Buffer.byteLength(serialized, 'utf8') >
            MAX_WORKTREE_LAYOUT_FILE_BYTES
          ) {
            return { saved: false };
          }
          const workspaceQueueKey = `worktree-layout-workspace:${params.workspaceId}`;
          return withFileQueue(
            workspaceQueueKey,
            async () => {
              throwIfAborted(cancellation);
              const container = await resolveModeContainer(
                params.workspaceId,
                params.worktreeId,
                cancellation,
              );
              const admission = await admitModeWrite(
                container,
                params.workspaceId,
                params.worktreeId,
                cancellation,
              );
              try {
                const target = buildWorktreeTarget(
                  container,
                  params.workspaceId,
                  admission.storageKey ?? params.worktreeId,
                  WORKTREE_PANEL_LAYOUT_FILENAME,
                );
                return await withFileQueue(
                  target.filePath,
                  async () => {
                    throwIfAborted(cancellation);
                    if (admission.targetAbsent) {
                      throw new CanopyOperationError({
                        kind: 'failed_precondition',
                        message:
                          'This worktree no longer exists, so its panel layout is not written again.',
                        retry: { kind: 'never' },
                      });
                    }
                    throwIfAborted(cancellation);
                    await writeFileAtomically(
                      target.directorySegments,
                      WORKTREE_PANEL_LAYOUT_FILENAME,
                      serialized,
                      cancellation,
                    );
                    return { saved: true };
                  },
                  cancellation,
                );
              } finally {
                admission.release?.();
              }
            },
            cancellation,
          );
        },
        'core.panelLayout.worktree.delete': async (
          params,
          context,
        ): Promise<CorePanelLayoutWorktreeDeleteResult> => {
          const cancellation = cancellationOf(context);
          throwIfAborted(cancellation);
          if (
            params.cleanupStorageKey !== undefined &&
            !isValidId(params.cleanupStorageKey)
          ) {
            throw invalidTargetError(
              'Invalid worktree storage key: must be lowercase alphanumeric with hyphens',
            );
          }
          const workspaceQueueKey = `worktree-layout-workspace:${params.workspaceId}`;
          return withFileQueue(
            workspaceQueueKey,
            async () => {
              throwIfAborted(cancellation);
              const container = await resolveModeContainer(
                params.workspaceId,
                params.worktreeId,
                cancellation,
              );
              if (params.cleanupStorageKey !== undefined) {
                const cleanupKey = params.cleanupStorageKey;
                assertWorktreeDataCleanupHeld(
                  params.workspaceId,
                  params.worktreeId,
                );
                const keyCheck = await awaitReadOnlyWithCancellation(
                  verifyPanelLayoutCleanupStorageKey({
                    dataRoot,
                    container,
                    workspaceId: params.workspaceId,
                    worktreeId: params.worktreeId,
                    storageKey: cleanupKey,
                  }),
                  cancellation,
                );
                throwIfAborted(cancellation);
                if (keyCheck === 'conflict') {
                  throw invalidTargetError(
                    'This storage key belongs to another worktree, so its panel layout was left unchanged.',
                  );
                }
                if (keyCheck === 'uncertain') {
                  throw new CanopyOperationError({
                    kind: 'unavailable',
                    code: 'core.panelLayout.daemonUnavailable',
                    message:
                      'Could not verify canonical worktree storage key; retry when its registry is readable.',
                    retry: { kind: 'same_request' },
                  });
                }
                const target = buildWorktreeTarget(
                  container,
                  params.workspaceId,
                  cleanupKey,
                  WORKTREE_PANEL_LAYOUT_FILENAME,
                );
                return withFileQueue(
                  target.filePath,
                  async () => {
                    throwIfAborted(cancellation);
                    assertWorktreeDataCleanupHeld(
                      params.workspaceId,
                      params.worktreeId,
                    );
                    await unlinkFileConfined(
                      target.directorySegments,
                      WORKTREE_PANEL_LAYOUT_FILENAME,
                      cancellation,
                      () =>
                        assertWorktreeDataCleanupHeld(
                          params.workspaceId,
                          params.worktreeId,
                        ),
                    );
                    return {};
                  },
                  cancellation,
                );
              }
              const admission = await admitModeWrite(
                container,
                params.workspaceId,
                params.worktreeId,
                cancellation,
              );
              try {
                const target = buildWorktreeTarget(
                  container,
                  params.workspaceId,
                  admission.storageKey ?? params.worktreeId,
                  WORKTREE_PANEL_LAYOUT_FILENAME,
                );
                return await withFileQueue(
                  target.filePath,
                  async () => {
                    throwIfAborted(cancellation);
                    await unlinkFileConfined(
                      target.directorySegments,
                      WORKTREE_PANEL_LAYOUT_FILENAME,
                      cancellation,
                    );
                    return {};
                  },
                  cancellation,
                );
              } finally {
                admission.release?.();
              }
            },
            cancellation,
          );
        },
      },
      streams: {},
    },
  });
}
