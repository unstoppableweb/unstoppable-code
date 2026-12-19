import {
  lstat,
  mkdir,
  open,
  rename as fsRename,
  unlink,
} from 'node:fs/promises';
import { basename, dirname, join, relative, resolve, sep } from 'node:path';
import { randomUUID } from 'node:crypto';
import { watch, type FSWatcher } from 'node:fs';
import {
  isRecord,
  isScriptAction,
  isScriptActionsContext,
  isScriptActionsReviewRequest,
  isScriptActionsShortcutRequest,
  isScriptActionsPinRequest,
  type ScriptAction,
  type ScriptActionsContext,
  type ScriptActionsSnapshot,
  type ScriptActionsListRequest,
  type ScriptActionsReviewRequest,
  type ScriptActionsShortcutRequest,
  type ScriptActionsPinRequest,
  type ScriptActionsReceiptRequest,
  type ScriptActionsAddReceipt,
  type ScriptActionsErrorCode,
  type ScriptActionDiagnostic,
} from '@canopy/protocol/script-actions';
import {
  acceleratorSignature,
  normalizeAccelerator,
  parseAccelerator,
  validateGlobalShortcut,
  type ShortcutPlatform,
} from '@canopy/protocol/shortcuts';
import { CanopyOperationError } from '../../runtime/errors';
import {
  STORAGE_OWNERSHIP,
  StorageWriteRefusedError,
  assertAdmittedWriter,
  type StorageHostPlatform,
  type StorageOwnershipRow,
} from '../../storage';
import {
  ContainedPathRefusedError,
  isPathInside,
  resolveContainedRealPath,
  withContainedFile,
} from '../path-safety';
import {
  renameReplacing,
  waitForWindowsRenameRetry,
} from '../rename-replacing';

export interface ScriptActionsCallOptions {
  /** Request abort signal (lease expiry, disconnect, or caller cancel). */
  readonly signal?: AbortSignal;
  /** Optional ISO-8601 absolute deadline from request metadata. */
  readonly deadlineAt?: string;
  /** Validated terminal shell family resolved by the launching desktop host. */
  readonly shell?: ScriptTerminalShell;
}

function assertCallActive(callOptions?: ScriptActionsCallOptions): void {
  if (!callOptions) return;
  if (callOptions.signal?.aborted) {
    throw new CanopyOperationError(
      {
        kind: 'cancelled',
        message: 'Script action request was cancelled before committing.',
        details: { effects: 'none' },
        retry: { kind: 'never' },
      },
      callOptions.signal.reason,
    );
  }
  if (callOptions.deadlineAt !== undefined) {
    const deadlineMs = Date.parse(callOptions.deadlineAt);
    if (Number.isFinite(deadlineMs) && Date.now() >= deadlineMs) {
      throw new CanopyOperationError({
        kind: 'deadline_exceeded',
        message: 'Script action request expired before committing.',
        details: { effects: 'none' },
        retry: { kind: 'same_request' },
      });
    }
  }
}

function sleepAbortable(
  ms: number,
  callOptions?: ScriptActionsCallOptions,
): Promise<void> {
  assertCallActive(callOptions);
  const signal = callOptions?.signal;
  return new Promise<void>((resolve, reject) => {
    const toError = (error: unknown): Error =>
      error instanceof Error ? error : new Error(String(error));
    const onAbort = (): void => {
      clearTimeout(timer);
      try {
        assertCallActive(callOptions);
        resolve();
      } catch (error) {
        reject(toError(error));
      }
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      try {
        assertCallActive(callOptions);
        resolve();
      } catch (error) {
        reject(toError(error));
      }
    }, ms);
    timer.unref();
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

export type ScriptTerminalShell =
  | 'sh'
  | 'bash'
  | 'zsh'
  | 'fish'
  | 'powershell'
  | 'cmd';

export interface ScriptDetectionResult {
  readonly actions: ScriptAction[];
  readonly diagnostics: ScriptActionDiagnostic[];
  readonly complete: boolean;
  readonly watchedDirectories: string[];
}

export type DetectRepositoryScriptsFn = (input: {
  root: string;
  repoId: string;
  repoName: string;
  checkoutId: string;
  shell: ScriptTerminalShell;
  platform: 'posix' | 'win32';
}) => Promise<ScriptDetectionResult>;

export type DetectShellAliasesFn = (input: {
  home: string;
  shell: ScriptTerminalShell;
}) => Promise<ScriptDetectionResult>;

function isMissing(error: unknown): boolean {
  const code =
    typeof error === 'object' && error !== null && 'code' in error
      ? (error as { code?: unknown }).code
      : undefined;
  return code === 'ENOENT' || code === 'ENOTDIR';
}

export class ScriptActionsError extends Error {
  public constructor(
    public readonly code: ScriptActionsErrorCode,
    message: string,
  ) {
    super(message);
    this.name = 'ScriptActionsError';
  }
}

export interface ScriptActionCheckout {
  /** The configured member that runs this checkout's actions. */
  repoId: string;
  repoName: string;
  /** The physical checkout's identity, embedded in detected action ids. */
  checkoutId: string;
  root: string;
}

/**
 * Native handle-relative atomic writer (`confinedWriteAtomic`): creates the
 * temp file, writes, syncs and renames strictly relative to directory handles
 * opened under an identity-verified root, so a replaced parent directory can
 * never redirect a save. It never publishes after reporting cancellation or
 * deadline expiry.
 */
export type ScriptActionsConfinedAtomicWrite = (
  rootAnchor: string,
  rootIdentity: string,
  directorySegments: readonly string[],
  filename: string,
  tempName: string,
  content: Buffer,
  deadlineEpochMs: number,
  cancelFlag?: Uint8Array<SharedArrayBuffer>,
) => Promise<void>;

/** Largest store either writer accepts; the native writer's cap matches it. */
export const SCRIPT_ACTIONS_STORE_MAX_BYTES = 32 * 1024 * 1024;

/** The module the two script-actions storage rows admit as their one writer. */
const SCRIPT_ACTIONS_WRITER_MODULE =
  'packages/core-runtime/src/node/script-actions/service.ts';

type ScriptActionsStorageNamespace =
  | 'script_action_preferences'
  | 'personal_script_aliases';

const SCRIPT_ACTIONS_STORAGE_NAMESPACES: readonly ScriptActionsStorageNamespace[] =
  ['script_action_preferences', 'personal_script_aliases'];

function storageHostPlatformOf(
  platform: ShortcutPlatform,
): StorageHostPlatform | undefined {
  switch (platform) {
    case 'darwin':
    case 'linux':
    case 'win32':
      return platform;
    default:
      return undefined;
  }
}

function assertScriptActionsWriterAdmitted(
  namespace: ScriptActionsStorageNamespace,
  platform: ShortcutPlatform,
  storageOwnership?: readonly StorageOwnershipRow[],
): void {
  assertAdmittedWriter(
    namespace,
    'daemon',
    SCRIPT_ACTIONS_WRITER_MODULE,
    storageOwnership ?? STORAGE_OWNERSHIP,
    storageHostPlatformOf(platform),
  );
}

export interface ScriptActionsServicePorts {
  /** Canonical app data root confining state reads and atomic saves. */
  dataRoot?: string;
  /**
   * Native identity-bound atomic writer under `dataRoot`. When present every
   * save goes through it; the path-based writer is only for hosts without it.
   */
  confinedWriteAtomic?: ScriptActionsConfinedAtomicWrite;
  /** Optional diagnostic warning sink (e.g. once when falling back to path-based writes). */
  warn?: (message: string) => void;
  /** Optional storage-ownership rows override for runtime admission checks (defaults to STORAGE_OWNERSHIP). */
  storageOwnership?: readonly StorageOwnershipRow[];
  workspacePath(projectId: string): string;
  aliasPath(): string;
  home(): string;
  shell(): ScriptTerminalShell;
  platform: ShortcutPlatform;
  /** Optional directory sync after atomic rename. */
  flushDirectory?: (directory: string) => Promise<void>;
  /** Optional state read metering hook. */
  meterRead?: <T>(
    read: (recordBytes: (bytes: number) => void) => Promise<T>,
  ) => Promise<T>;
  /** Typed worker read ports for bounded repository and shell-alias scanning. */
  detectRepository: DetectRepositoryScriptsFn;
  detectAliases: DetectShellAliasesFn;
  /** Must authorize workspace/worktree membership before projecting host paths. */
  resolve(context: ScriptActionsContext): Promise<ScriptActionCheckout[]>;
  resolveRepositorySources?(projectId: string): Promise<ScriptActionCheckout[]>;
  tracked(context: ScriptActionsContext): Promise<ScriptAction[]>;
  reservedShortcuts(): Promise<ReadonlyMap<string, string>>;
  changed(context: ScriptActionsContext): void;
  found?(receipt: ScriptActionsAddReceipt): void;
  watch?: boolean;
}

interface Row {
  action: ScriptAction;
  active: boolean;
  reviewedRevision: string | null;
}

interface State {
  version: 1;
  enabled: boolean;
  targets: Record<string, Row[]>;
}

function emptyState(): State {
  return { version: 1, enabled: false, targets: {} };
}

function isRow(value: unknown): value is Row {
  return (
    isRecord(value) &&
    isScriptAction(value.action) &&
    typeof value.active === 'boolean' &&
    (value.reviewedRevision === null ||
      typeof value.reviewedRevision === 'string')
  );
}

async function ensureContainedDirectory(
  dataRoot: string,
  directory: string,
): Promise<void> {
  const resolvedRoot = resolve(dataRoot);
  const resolvedDir = resolve(directory);
  if (!isPathInside(resolvedRoot, resolvedDir)) {
    throw new ContainedPathRefusedError('outside-root');
  }
  try {
    const rootInfo = await lstat(resolvedRoot);
    if (rootInfo.isSymbolicLink() || !rootInfo.isDirectory()) {
      throw new ContainedPathRefusedError('root-not-directory');
    }
  } catch (error) {
    if (!isMissing(error)) throw error;
    await mkdir(resolvedRoot, { recursive: true, mode: 0o700 });
  }
  const suffix = relative(resolvedRoot, resolvedDir);
  let current = resolvedRoot;
  for (const component of suffix ? suffix.split(sep) : []) {
    current = join(current, component);
    try {
      const info = await lstat(current);
      if (info.isSymbolicLink() || !info.isDirectory()) {
        throw new ContainedPathRefusedError('symbolic-link');
      }
    } catch (error) {
      if (!isMissing(error)) throw error;
      await mkdir(current, { mode: 0o700 });
    }
  }
  await resolveContainedRealPath(resolvedRoot, resolvedDir);
}

async function readState(
  dataRoot: string,
  file: string,
  recordBytes?: (bytes: number) => void,
): Promise<State> {
  try {
    const raw = await withContainedFile(dataRoot, file, async (handle) => {
      const { size } = await handle.stat();
      if (size > 32 * 1024 * 1024)
        throw new Error('State exceeds storage limit.');
      const text = await handle.readFile('utf8');
      recordBytes?.(size);
      return text;
    });
    const value: unknown = JSON.parse(raw);
    if (
      !isRecord(value) ||
      value.version !== 1 ||
      typeof value.enabled !== 'boolean' ||
      !isRecord(value.targets) ||
      !Object.values(value.targets).every(
        (rows) => Array.isArray(rows) && rows.every(isRow),
      )
    )
      throw new Error('Invalid state.');
    const targets: Record<string, Row[]> = {};
    for (const [key, rows] of Object.entries(value.targets)) {
      if (
        !Array.isArray(rows) ||
        !rows.every(isRow) ||
        new Set(rows.map((row) => row.action.id)).size !== rows.length
      )
        throw new Error('Invalid state rows.');
      targets[key] = rows;
    }
    return { version: 1, enabled: value.enabled, targets };
  } catch (error) {
    if (isMissing(error)) return emptyState();
    throw new ScriptActionsError(
      'storage_error',
      'Script action preferences could not be read. Existing data was preserved.',
    );
  }
}

async function saveState(
  namespace: ScriptActionsStorageNamespace,
  dataRoot: string,
  file: string,
  state: State,
  platform: ShortcutPlatform,
  flushDirectory?: (directory: string) => Promise<void>,
  callOptions?: ScriptActionsCallOptions,
  options?: {
    readonly storageOwnership?: readonly StorageOwnershipRow[];
    readonly confinedWriteAtomic?: ScriptActionsConfinedAtomicWrite;
    readonly onPathBasedFallback?: () => void;
    readonly beforeCommit?: () => void;
    readonly trackCommit?: (promise: Promise<void>) => void;
    readonly registerCancelFlag?: (
      cancelFlag: Uint8Array<SharedArrayBuffer>,
    ) => () => void;
    readonly hasPinnedRoot?: (resolvedRoot: string) => boolean;
    readonly verifyRootIdentity?: (
      resolvedRoot: string,
      liveIdentity: string,
    ) => string;
  },
): Promise<void> {
  assertCallActive(callOptions);
  options?.beforeCommit?.();
  assertScriptActionsWriterAdmitted(
    namespace,
    platform,
    options?.storageOwnership,
  );
  if (
    Object.values(state.targets).some(
      (rows) =>
        !rows.every(isRow) ||
        new Set(rows.map((row) => row.action.id)).size !== rows.length,
    )
  ) {
    throw new ScriptActionsError(
      'invalid_payload',
      'Scan produced invalid or conflicting script definitions. Existing preferences were preserved.',
    );
  }
  const serialized = JSON.stringify(state);
  if (Buffer.byteLength(serialized, 'utf8') > SCRIPT_ACTIONS_STORE_MAX_BYTES) {
    throw new ScriptActionsError(
      'storage_error',
      'Script action preferences could not be saved.',
    );
  }

  if (options?.confinedWriteAtomic) {
    await saveStateConfined(
      dataRoot,
      file,
      serialized,
      platform,
      options.confinedWriteAtomic,
      callOptions,
      options,
    );
    if (flushDirectory) {
      await flushDirectory(dirname(file)).catch(() => undefined);
    }
    return;
  }

  options?.onPathBasedFallback?.();

  // Path-based fallback for hosts without the native writer: component-walked
  // `ensureContainedDirectory`, `lstat` link checks, exclusive 0600 temp files
  // and bounded `renameReplacing` retries.
  const directory = dirname(file);
  const temp = `${file}.${randomUUID()}.tmp`;
  // A failed rename never replaces the store, so until a rename resolves a
  // cancellation or deadline (including during Windows retry backoff) stays
  // typed instead of turning into a storage error.
  let published = false;
  try {
    await ensureContainedDirectory(dataRoot, directory);
    try {
      const existing = await lstat(file);
      if (existing.isSymbolicLink() || !existing.isFile()) {
        throw new ContainedPathRefusedError('symbolic-link');
      }
    } catch (error) {
      if (!isMissing(error)) throw error;
    }
    assertCallActive(callOptions);
    options?.beforeCommit?.();
    const handle = await open(temp, 'wx', 0o600);
    try {
      await handle.writeFile(serialized, 'utf8');
      await handle.sync();
    } finally {
      await handle.close();
    }
    await resolveContainedRealPath(dataRoot, directory);
    await renameReplacing(temp, file, {
      platform,
      rename: (from, to) => {
        assertCallActive(callOptions);
        options?.beforeCommit?.();
        const renamePromise = fsRename(from, to);
        options?.trackCommit?.(renamePromise);
        return renamePromise;
      },
      sleep: (ms) => sleepAbortable(ms, callOptions),
    });
    published = true;
    if (flushDirectory) {
      await flushDirectory(directory).catch(() => undefined);
    }
  } catch (error) {
    await unlink(temp).catch(() => undefined);
    if (error instanceof CanopyOperationError && !published) {
      throw error;
    }
    if (error instanceof ScriptActionsError) {
      throw error;
    }
    throw new ScriptActionsError(
      'storage_error',
      'Script action preferences could not be saved.',
    );
  }
}

function confinedWriteCode(error: unknown): string | undefined {
  if (typeof error !== 'object' || error === null || !('code' in error))
    return undefined;
  return typeof error.code === 'string' ? error.code : undefined;
}

/**
 * Saves through the native identity-bound writer. Windows sharing violations
 * (EBUSY/EPERM/EACCES) retry with the same bounded backoff as
 * `renameReplacing`, re-checking cancellation, deadline and the target fence
 * before every attempt. The native writer never publishes after reporting
 * cancellation or expiry, so those stay typed.
 */
async function saveStateConfined(
  dataRoot: string,
  file: string,
  serialized: string,
  platform: ShortcutPlatform,
  confinedWriteAtomic: ScriptActionsConfinedAtomicWrite,
  callOptions: ScriptActionsCallOptions | undefined,
  options: {
    readonly beforeCommit?: () => void;
    readonly trackCommit?: (promise: Promise<void>) => void;
    readonly registerCancelFlag?: (
      cancelFlag: Uint8Array<SharedArrayBuffer>,
    ) => () => void;
    readonly hasPinnedRoot?: (resolvedRoot: string) => boolean;
    readonly verifyRootIdentity?: (
      resolvedRoot: string,
      liveIdentity: string,
    ) => string;
  },
): Promise<void> {
  try {
    const resolvedRoot = resolve(dataRoot);
    const resolvedFile = resolve(file);
    if (!isPathInside(resolvedRoot, resolvedFile)) {
      throw new ContainedPathRefusedError('outside-root');
    }
    const relDir = relative(resolvedRoot, dirname(resolvedFile));
    const directorySegments = relDir
      ? relDir.split(sep).filter((segment) => segment.length > 0)
      : [];
    const filename = basename(resolvedFile);
    let rootStats: Awaited<ReturnType<typeof lstat>>;
    try {
      rootStats = await lstat(resolvedRoot, { bigint: true });
    } catch (error) {
      if (!isMissing(error)) throw error;
      if (options.hasPinnedRoot?.(resolvedRoot)) {
        throw new ContainedPathRefusedError('root-not-directory');
      }
      await mkdir(resolvedRoot, { recursive: true, mode: 0o700 });
      rootStats = await lstat(resolvedRoot, { bigint: true });
    }
    if (rootStats.isSymbolicLink() || !rootStats.isDirectory()) {
      throw new ContainedPathRefusedError('root-not-directory');
    }
    const liveIdentity = `${String(rootStats.dev)}:${String(rootStats.ino)}`;
    const rootIdentity = options.verifyRootIdentity
      ? options.verifyRootIdentity(resolvedRoot, liveIdentity)
      : liveIdentity;
    const parsedDeadline =
      callOptions?.deadlineAt !== undefined
        ? Date.parse(callOptions.deadlineAt)
        : Number.NaN;
    const deadlineEpochMs = Number.isFinite(parsedDeadline)
      ? parsedDeadline
      : 0;
    const content = Buffer.from(serialized, 'utf8');
    for (let attempt = 1; ; attempt += 1) {
      const cancelFlag = new Uint8Array(new SharedArrayBuffer(1));
      const onAbort = (): void => {
        Atomics.store(cancelFlag, 0, 1);
      };
      const signal = callOptions?.signal;
      signal?.addEventListener('abort', onAbort, { once: true });
      const unregisterCancelFlag = options.registerCancelFlag?.(cancelFlag);
      try {
        if (signal?.aborted) {
          onAbort();
        }
        // Final synchronous fence inside the commit boundary: register the
        // native cancel flag, verify call/target liveness, and dispatch the
        // native writer (which re-checks cancelFlag right before rename) with
        // no awaited work in between.
        assertCallActive(callOptions);
        options.beforeCommit?.();
        if (Atomics.load(cancelFlag, 0) !== 0) {
          throw new ScriptActionsError(
            'invalid_target',
            'Script action target was closed before committing.',
          );
        }
        const commitPromise = confinedWriteAtomic(
          resolvedRoot,
          rootIdentity,
          directorySegments,
          filename,
          `.${filename}.${randomUUID()}.tmp`,
          content,
          deadlineEpochMs,
          cancelFlag,
        );
        options.trackCommit?.(commitPromise);
        await commitPromise;
        return;
      } catch (error) {
        const code = confinedWriteCode(error);
        if (
          code === 'ERR_OPERATION_CANCELLED' ||
          code === 'ERR_DEADLINE_EXCEEDED'
        ) {
          // Not published: surface the typed cancellation, target closure, or expiry.
          assertCallActive(callOptions);
          options.beforeCommit?.();
          throw error;
        }
        options.beforeCommit?.();
        const retry = await waitForWindowsRenameRetry(error, attempt, {
          platform,
          sleep: (ms) => sleepAbortable(ms, callOptions),
        });
        if (!retry) throw error;
      } finally {
        unregisterCancelFlag?.();
        signal?.removeEventListener('abort', onAbort);
      }
    }
  } catch (error) {
    if (error instanceof CanopyOperationError) throw error;
    if (error instanceof ScriptActionsError) throw error;
    throw new ScriptActionsError(
      'storage_error',
      'Script action preferences could not be saved.',
    );
  }
}

function reconcile(
  previous: Row[],
  actions: ScriptAction[],
  complete: boolean,
): Row[] {
  const byId = new Map(previous.map((row) => [row.action.id, row]));
  const next: Row[] = [];
  for (const action of actions) {
    const old = byId.get(action.id);
    byId.delete(action.id);
    const unchanged =
      old?.active === true && old.action.revision === action.revision;
    next.push({
      action: {
        ...action,
        status:
          action.kind === 'tracked'
            ? 'approved'
            : unchanged
              ? old.action.status
              : 'pending',
        pinned: old?.action.pinned ?? false,
        shortcut: old?.action.shortcut ?? null,
      },
      active: true,
      reviewedRevision:
        action.kind === 'tracked'
          ? action.revision
          : unchanged
            ? old.reviewedRevision
            : null,
    });
  }
  for (const old of Array.from(byId.values()))
    next.push({
      ...old,
      active: complete ? false : old.active,
      reviewedRevision: null,
      action: {
        ...old.action,
        status: 'pending',
        ...(!complete && old.active
          ? {
              unavailableReason:
                'Source could not be verified. Rescan before reviewing or running.',
            }
          : {}),
      },
    });
  return next;
}

const contextKey = (context: ScriptActionsContext): string =>
  JSON.stringify([context.projectId, context.worktreeId]);

/**
 * Single writer for script review metadata (`script-actions.json` and
 * `script-aliases.json`). All cross-file operations use the same serialized
 * queue. Review batches must target one store; callers split alias/workspace
 * submissions explicitly.
 */
export class ScriptActionsService {
  private tail: Promise<unknown> = Promise.resolve();
  private readonly scans = new Map<string, Promise<ScriptActionsSnapshot>>();
  private readonly activeScans = new Set<string>();
  private readonly scanInfo = new Map<
    string,
    {
      scanStatus: ScriptActionsSnapshot['scanStatus'];
      scannedAt: string | null;
      diagnostics: ScriptActionDiagnostic[];
    }
  >();
  private readonly contexts = new Map<string, ScriptActionsContext>();
  private readonly receipts = new Map<string, ScriptActionsAddReceipt>();
  private readonly watchers = new Map<
    string,
    { watchers: FSWatcher[]; timer?: ReturnType<typeof setTimeout> }
  >();
  private readonly addJobs = new Map<
    string,
    Promise<ScriptActionsAddReceipt>
  >();
  private readonly generations = new Map<string, number>();
  private readonly inFlightCommits = new Map<string, Set<Promise<void>>>();
  private readonly activeCancelFlags = new Map<
    string,
    Set<Uint8Array<SharedArrayBuffer>>
  >();
  private pinnedRoot: {
    readonly root: string;
    readonly identity: string;
  } | null = null;
  // Writer admission is evaluated once at construction because STORAGE_OWNERSHIP
  // rows are static per build; re-evaluate on demand if rows ever become
  // live-reloadable.
  private readonly admissionError: StorageWriteRefusedError | null;
  private readonly initialRootPin: Promise<void>;
  private warnedPathBasedFallback = false;
  private preferredShell: ScriptTerminalShell | null = null;
  private disposed = false;

  public constructor(private readonly ports: ScriptActionsServicePorts) {
    this.admissionError = this.evaluateWriterAdmission();
    this.initialRootPin =
      this.admissionError === null
        ? this.tryPinExistingDataRoot()
        : Promise.resolve();
  }

  private evaluateWriterAdmission(): StorageWriteRefusedError | null {
    try {
      for (const namespace of SCRIPT_ACTIONS_STORAGE_NAMESPACES) {
        assertScriptActionsWriterAdmitted(
          namespace,
          this.ports.platform,
          this.ports.storageOwnership,
        );
      }
      return null;
    } catch (error) {
      if (error instanceof StorageWriteRefusedError) return error;
      throw error;
    }
  }

  public assertWriterAdmitted(): void {
    if (this.admissionError !== null) {
      throw this.admissionError;
    }
  }

  private async tryPinExistingDataRoot(): Promise<void> {
    const resolvedRoot = resolve(this.dataRoot());
    try {
      const info = await lstat(resolvedRoot, { bigint: true });
      if (!info.isSymbolicLink() && info.isDirectory()) {
        this.pinnedRoot = {
          root: resolvedRoot,
          identity: `${String(info.dev)}:${String(info.ino)}`,
        };
      }
    } catch {
      // Data root may not exist yet before the first save; pin it on first verified use.
    }
  }

  private hasPinnedRoot(resolvedRoot: string): boolean {
    return this.pinnedRoot !== null && this.pinnedRoot.root === resolvedRoot;
  }

  private verifyOrPinRootIdentity(
    resolvedRoot: string,
    liveIdentity: string,
  ): string {
    if (this.pinnedRoot !== null && this.pinnedRoot.root === resolvedRoot) {
      if (this.pinnedRoot.identity !== liveIdentity) {
        throw new ContainedPathRefusedError('root-not-directory');
      }
      return this.pinnedRoot.identity;
    }
    this.pinnedRoot = { root: resolvedRoot, identity: liveIdentity };
    return liveIdentity;
  }

  private registerTargetCancelFlag(
    key: string,
    cancelFlag: Uint8Array<SharedArrayBuffer>,
  ): () => void {
    let set = this.activeCancelFlags.get(key);
    if (!set) {
      set = new Set();
      this.activeCancelFlags.set(key, set);
    }
    set.add(cancelFlag);
    return () => {
      set.delete(cancelFlag);
      if (set.size === 0) {
        this.activeCancelFlags.delete(key);
      }
    };
  }

  private cancelTargetCommits(key: string): void {
    const flags = this.activeCancelFlags.get(key);
    if (!flags) return;
    for (const flag of flags) {
      Atomics.store(flag, 0, 1);
    }
  }

  private dataRoot(): string {
    return this.ports.dataRoot ?? dirname(this.ports.aliasPath());
  }

  private trackTargetCommit(key: string, promise: Promise<void>): void {
    let set = this.inFlightCommits.get(key);
    if (!set) {
      set = new Set();
      this.inFlightCommits.set(key, set);
    }
    const settled = promise.catch(() => undefined);
    set.add(settled);
    void settled.finally(() => {
      set.delete(settled);
      if (set.size === 0) {
        this.inFlightCommits.delete(key);
      }
    });
  }

  private loadState(file: string): Promise<State> {
    const root = this.dataRoot();
    if (this.ports.meterRead) {
      return this.ports.meterRead((recordBytes) =>
        readState(root, file, recordBytes),
      );
    }
    return readState(root, file);
  }

  private async saveState(
    namespace: ScriptActionsStorageNamespace,
    file: string,
    state: State,
    callOptions?: ScriptActionsCallOptions,
    commitFence?: {
      readonly targetKey: string;
      readonly beforeCommit?: () => void;
    },
  ): Promise<void> {
    await this.initialRootPin;
    return saveState(
      namespace,
      this.dataRoot(),
      file,
      state,
      this.ports.platform,
      this.ports.flushDirectory,
      callOptions,
      {
        ...(this.ports.storageOwnership
          ? { storageOwnership: this.ports.storageOwnership }
          : {}),
        ...(this.ports.confinedWriteAtomic
          ? { confinedWriteAtomic: this.ports.confinedWriteAtomic }
          : {
              onPathBasedFallback: (): void => {
                if (this.warnedPathBasedFallback) return;
                this.warnedPathBasedFallback = true;
                try {
                  this.ports.warn?.(
                    'Confined atomic writer unavailable; script-actions will use path-based atomic writes.',
                  );
                } catch {
                  // Best-effort diagnostic warning; never abort a state save.
                }
              },
            }),
        ...(commitFence?.beforeCommit
          ? { beforeCommit: commitFence.beforeCommit }
          : {}),
        ...(commitFence
          ? {
              trackCommit: (promise: Promise<void>): void =>
                this.trackTargetCommit(commitFence.targetKey, promise),
              registerCancelFlag: (
                cancelFlag: Uint8Array<SharedArrayBuffer>,
              ): (() => void) =>
                this.registerTargetCancelFlag(
                  commitFence.targetKey,
                  cancelFlag,
                ),
            }
          : {}),
        hasPinnedRoot: (resolvedRoot: string): boolean =>
          this.hasPinnedRoot(resolvedRoot),
        verifyRootIdentity: (
          resolvedRoot: string,
          liveIdentity: string,
        ): string => this.verifyOrPinRootIdentity(resolvedRoot, liveIdentity),
      },
    );
  }

  private resolveShell(
    callOptions?: ScriptActionsCallOptions,
  ): ScriptTerminalShell {
    if (callOptions?.shell) {
      this.preferredShell = callOptions.shell;
      return callOptions.shell;
    }
    return this.preferredShell ?? this.ports.shell();
  }

  private isTargetCurrent(key: string, generation: number): boolean {
    return (
      !this.disposed &&
      this.contexts.has(key) &&
      (this.generations.get(key) ?? 0) === generation
    );
  }

  private assertTargetCurrent(key: string, generation: number): void {
    if (!this.isTargetCurrent(key, generation)) {
      throw new ScriptActionsError(
        'invalid_target',
        'Script action target was closed.',
      );
    }
  }

  private serialize<T>(
    run: () => Promise<T>,
    callOptions?: ScriptActionsCallOptions,
  ): Promise<T> {
    const result = this.tail.then(() => {
      this.assertWriterAdmitted();
      if (this.disposed)
        throw new ScriptActionsError(
          'invalid_target',
          'Script action service is closed.',
        );
      assertCallActive(callOptions);
      return run();
    });
    this.tail = result.catch(() => undefined);
    return result;
  }

  private async authorize(
    context: ScriptActionsContext,
  ): Promise<ScriptActionCheckout[]> {
    if (!isScriptActionsContext(context))
      throw new ScriptActionsError(
        'invalid_payload',
        'Invalid script action context.',
      );
    const checkouts = await this.ports.resolve(context);
    this.contexts.set(contextKey(context), {
      projectId: context.projectId,
      worktreeId: context.worktreeId,
    });
    return checkouts;
  }

  private async snapshot(
    context: ScriptActionsListRequest,
  ): Promise<ScriptActionsSnapshot> {
    const workspace = await this.loadState(
      this.ports.workspacePath(context.projectId),
    );
    const aliases = await this.loadState(this.ports.aliasPath());
    const tracked = await this.ports.tracked(context);
    const stored = workspace.targets[context.worktreeId] ?? [];
    const trackedById = new Map(
      stored
        .filter((row) => row.action.kind === 'tracked')
        .map((row) => [row.action.id, row.action]),
    );
    const actions = [
      ...tracked.map((action) => ({
        ...action,
        shortcut: trackedById.get(action.id)?.shortcut ?? null,
        pinned: trackedById.get(action.id)?.pinned ?? false,
      })),
      ...stored
        .filter((row) => row.active && row.action.kind !== 'tracked')
        .map((row) => this.effective(row)),
      ...(aliases.enabled
        ? (aliases.targets.user ?? [])
            .filter((row) => row.active)
            .map((row) => this.effective(row))
        : []),
    ].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
    const reserved = await this.ports.reservedShortcuts();
    const bindings = new Map<string, ScriptAction[]>();
    for (const action of actions) {
      if (
        !action.shortcut ||
        action.status !== 'approved' ||
        action.unavailableReason
      )
        continue;
      const key = this.shortcutKey(action.shortcut);
      const list = bindings.get(key) ?? [];
      list.push(action);
      bindings.set(key, list);
    }
    for (const [key, members] of Array.from(bindings)) {
      const conflict = Array.from(reserved).find(
        ([chord]) => this.shortcutKey(chord) === key,
      )?.[1];
      if (conflict || members.length > 1)
        for (const member of members) {
          const other = members.find((action) => action.id !== member.id);
          const label =
            conflict ??
            (other?.kind === 'alias'
              ? 'a personal desktop shortcut'
              : (other?.name ?? 'another action'));
          member.shortcutConflict = `Already used by ${label}`;
        }
    }
    return {
      actions: actions.filter(
        (action) => context.includeDismissed || action.status !== 'dismissed',
      ),
      pendingCount: actions.filter((action) => action.status === 'pending')
        .length,
      shellAliasScanEnabled: aliases.enabled,
      shortcutContext: {
        platform: this.ports.platform,
        reserved: Array.from(reserved, ([accelerator, title]) => ({
          accelerator,
          title,
        })),
      },
      ...(this.scanInfo.get(contextKey(context)) ?? {
        scanStatus: 'idle',
        scannedAt: null,
        diagnostics: [],
      }),
    };
  }

  private effective(row: Row): ScriptAction {
    const action = { ...row.action };
    if (action.kind !== 'tracked' && row.reviewedRevision !== action.revision)
      action.status = 'pending';
    return action;
  }

  public list(
    context: ScriptActionsListRequest,
    callOptions?: ScriptActionsCallOptions,
  ): Promise<ScriptActionsSnapshot> {
    if (this.admissionError !== null) {
      return Promise.reject(this.admissionError);
    }
    if (!this.scanInfo.has(contextKey(context))) {
      return this.rescan(context, callOptions).then(() =>
        this.serialize(() => this.snapshot(context), callOptions),
      );
    }
    return this.serialize(async () => {
      await this.authorize(context);
      return this.snapshot(context);
    }, callOptions);
  }

  public rescan(
    context: ScriptActionsContext,
    callOptions?: ScriptActionsCallOptions,
  ): Promise<ScriptActionsSnapshot> {
    return this.rescanAt(context, callOptions);
  }

  /**
   * Rescans under `entryGeneration` when a multi-phase request (alias opt-in,
   * review) captured the target generation at its entry, so a close that lands
   * between phases fences every later phase instead of letting it run under
   * the next generation.
   */
  private rescanAt(
    context: ScriptActionsContext,
    callOptions?: ScriptActionsCallOptions,
    entryGeneration?: number,
  ): Promise<ScriptActionsSnapshot> {
    if (this.admissionError !== null) {
      return Promise.reject(this.admissionError);
    }
    const key = contextKey(context);
    if (
      entryGeneration !== undefined &&
      (this.disposed || (this.generations.get(key) ?? 0) !== entryGeneration)
    ) {
      return Promise.reject(
        new ScriptActionsError(
          'invalid_target',
          'Script action target was closed.',
        ),
      );
    }
    const existing = this.scans.get(key);
    if (existing && callOptions?.shell === undefined) {
      // A running scan may already have read sources that changed before this
      // request. Only requests queued before scanning starts can share it.
      return this.activeScans.has(key)
        ? existing.then(() =>
            this.rescanAt(context, callOptions, entryGeneration),
          )
        : existing;
    }
    const generation = entryGeneration ?? this.generations.get(key) ?? 0;
    const shell = this.resolveShell(callOptions);
    const result = this.serialize(async () => {
      this.activeScans.add(key);
      const checkouts = await this.authorize(context);
      assertCallActive(callOptions);
      const workspace = await this.loadState(
        this.ports.workspacePath(context.projectId),
      );
      const aliases = await this.loadState(this.ports.aliasPath());
      const detected: ScriptAction[] = [];
      const diagnostics: ScriptActionDiagnostic[] = [];
      const watchPaths: string[] = [];
      let complete = true;
      for (const checkout of checkouts) {
        assertCallActive(callOptions);
        const scan = await this.ports.detectRepository({
          ...checkout,
          shell,
          platform: this.ports.platform === 'win32' ? 'win32' : 'posix',
        });
        detected.push(...scan.actions);
        diagnostics.push(...scan.diagnostics);
        complete = complete && scan.complete;
        watchPaths.push(
          ...scan.watchedDirectories.map((directory) =>
            join(checkout.root, directory),
          ),
        );
      }
      await this.ports.resolve(context);
      this.assertTargetCurrent(key, generation);
      assertCallActive(callOptions);
      const tracked = await this.ports.tracked(context);
      this.assertTargetCurrent(key, generation);
      assertCallActive(callOptions);
      workspace.targets[context.worktreeId] = reconcile(
        workspace.targets[context.worktreeId] ?? [],
        [...tracked, ...detected],
        complete,
      );
      // Separate store commits: never report a mixed review as one atomic success.
      if (aliases.enabled) {
        const scan = await this.ports.detectAliases({
          home: this.ports.home(),
          shell,
        });
        this.assertTargetCurrent(key, generation);
        assertCallActive(callOptions);
        aliases.targets.user = reconcile(
          aliases.targets.user ?? [],
          scan.actions,
          scan.complete,
        );
        diagnostics.push(...scan.diagnostics);
        complete = complete && scan.complete;
        await this.saveState(
          'personal_script_aliases',
          this.ports.aliasPath(),
          aliases,
          callOptions,
          {
            targetKey: key,
            beforeCommit: () => this.assertTargetCurrent(key, generation),
          },
        );
        if (this.isTargetCurrent(key, generation)) {
          this.publishAll();
        }
        watchPaths.push(
          this.ports.home(),
          join(this.ports.home(), '.config'),
          join(this.ports.home(), '.config/fish'),
        );
      }
      this.assertTargetCurrent(key, generation);
      assertCallActive(callOptions);
      await this.saveState(
        'script_action_preferences',
        this.ports.workspacePath(context.projectId),
        workspace,
        callOptions,
        {
          targetKey: key,
          beforeCommit: () => this.assertTargetCurrent(key, generation),
        },
      );
      this.assertTargetCurrent(key, generation);
      this.scanInfo.set(key, {
        scanStatus: complete ? 'complete' : 'incomplete',
        scannedAt: new Date().toISOString(),
        diagnostics: diagnostics.slice(0, 10000),
      });
      this.installWatches(context, watchPaths, callOptions?.shell);
      this.ports.changed(context);
      return this.snapshot({ ...context, includeDismissed: true });
    }, callOptions).catch((error) => {
      if (
        this.isTargetCurrent(key, generation) &&
        !(error instanceof CanopyOperationError)
      ) {
        this.closeTargetWatches(context);
        this.scanInfo.set(key, {
          scanStatus: 'failed',
          scannedAt: this.scanInfo.get(key)?.scannedAt ?? null,
          diagnostics: [
            {
              source: '.',
              code: 'unreadable',
              message: 'Scan failed. Previous inventory is retained.',
            },
          ],
        });
      }
      throw error;
    });
    this.scans.set(key, result);
    void result.then(
      () => {
        this.activeScans.delete(key);
        this.scans.delete(key);
      },
      () => {
        this.activeScans.delete(key);
        this.scans.delete(key);
      },
    );
    return result;
  }

  public enableShellAliasScan(
    context: ScriptActionsContext,
    callOptions?: ScriptActionsCallOptions,
  ): Promise<ScriptActionsSnapshot> {
    if (this.admissionError !== null) {
      return Promise.reject(this.admissionError);
    }
    const key = contextKey(context);
    const generation = this.generations.get(key) ?? 0;
    return this.serialize(async () => {
      await this.authorize(context);
      this.assertTargetCurrent(key, generation);
      assertCallActive(callOptions);
      const state = await this.loadState(this.ports.aliasPath());
      this.assertTargetCurrent(key, generation);
      state.enabled = true;
      await this.saveState(
        'personal_script_aliases',
        this.ports.aliasPath(),
        state,
        callOptions,
        {
          targetKey: key,
          beforeCommit: () => this.assertTargetCurrent(key, generation),
        },
      );
      if (this.isTargetCurrent(key, generation)) {
        this.publishAll();
      }
    }, callOptions).then(() => this.rescanAt(context, callOptions, generation));
  }

  public review(
    request: ScriptActionsReviewRequest,
    callOptions?: ScriptActionsCallOptions,
  ): Promise<ScriptActionsSnapshot> {
    if (this.admissionError !== null) {
      return Promise.reject(this.admissionError);
    }
    if (!isScriptActionsReviewRequest(request))
      return Promise.reject(
        new ScriptActionsError(
          'invalid_payload',
          'Invalid script review request.',
        ),
      );
    const generation = this.generations.get(contextKey(request)) ?? 0;
    return this.rescanAt(request, callOptions, generation).then(() =>
      this.mutate(
        request,
        request.entries.map((entry) => entry.id),
        async (rows, snapshot) => {
          for (const entry of request.entries) {
            const row = rows.find(
              (candidate) =>
                candidate.active && candidate.action.id === entry.id,
            );
            if (!row)
              throw new ScriptActionsError(
                'not_found',
                'Script action was not found.',
              );
            if (row.action.kind === 'tracked')
              throw new ScriptActionsError(
                'invalid_payload',
                'Tracked scripts do not require review.',
              );
            if (row.action.revision !== entry.revision)
              throw new ScriptActionsError(
                'stale_revision',
                'Script definition changed. Refresh and select it again.',
              );
            if (request.decision === 'approve') {
              if (row.action.unavailableReason)
                throw new ScriptActionsError(
                  'invalid_target',
                  row.action.unavailableReason,
                );
              if (row.action.shortcut)
                await this.assertNoConflict(
                  row.action.shortcut,
                  row.action.id,
                  snapshot,
                );
            }
          }
          for (const entry of request.entries) {
            const row = rows.find(
              (candidate) => candidate.action.id === entry.id,
            );
            if (!row) continue;
            row.action.status =
              request.decision === 'approve'
                ? 'approved'
                : request.decision === 'dismiss'
                  ? 'dismissed'
                  : 'pending';
            row.reviewedRevision =
              request.decision === 'reset' ? null : row.action.revision;
          }
          // Reapproving multiple retained bindings must not reactivate a duplicate chord.
          const chords = new Set<string>();
          for (const row of rows)
            if (
              row.active &&
              row.action.status === 'approved' &&
              row.action.shortcut
            ) {
              const key = this.shortcutKey(row.action.shortcut);
              if (chords.has(key))
                throw new ScriptActionsError(
                  'shortcut_conflict',
                  'Selected actions have conflicting shortcuts.',
                );
              chords.add(key);
            }
        },
        callOptions,
        generation,
      ),
    );
  }

  public setShortcut(
    request: ScriptActionsShortcutRequest,
    callOptions?: ScriptActionsCallOptions,
  ): Promise<ScriptActionsSnapshot> {
    if (this.admissionError !== null) {
      return Promise.reject(this.admissionError);
    }
    if (!isScriptActionsShortcutRequest(request))
      return Promise.reject(
        new ScriptActionsError('invalid_payload', 'Invalid shortcut request.'),
      );
    return this.mutate(
      request,
      [request.id],
      async (rows, snapshot) => {
        const row = rows.find(
          (candidate) => candidate.active && candidate.action.id === request.id,
        );
        if (!row)
          throw new ScriptActionsError(
            'not_found',
            'Script action was not found.',
          );
        const accelerator =
          request.accelerator === null
            ? null
            : this.normalizeShortcut(request.accelerator);
        if (accelerator) {
          this.requireApproval(row);
          await this.assertNoConflict(accelerator, row.action.id, snapshot);
        }
        row.action.shortcut = accelerator;
      },
      callOptions,
    );
  }

  public setPinned(
    request: ScriptActionsPinRequest,
    callOptions?: ScriptActionsCallOptions,
  ): Promise<ScriptActionsSnapshot> {
    if (this.admissionError !== null) {
      return Promise.reject(this.admissionError);
    }
    if (!isScriptActionsPinRequest(request))
      return Promise.reject(
        new ScriptActionsError('invalid_payload', 'Invalid pin request.'),
      );
    return this.mutate(
      request,
      [request.id],
      (rows) => {
        const row = rows.find(
          (candidate) => candidate.active && candidate.action.id === request.id,
        );
        if (!row)
          throw new ScriptActionsError(
            'not_found',
            'Script action was not found.',
          );
        if (request.pinned) this.requireApproval(row);
        row.action.pinned = request.pinned;
      },
      callOptions,
    );
  }

  private requireApproval(row: Row): void {
    if (
      this.effective(row).status !== 'approved' ||
      row.action.unavailableReason
    )
      throw new ScriptActionsError(
        'approval_required',
        'Approve this script before assigning a shortcut or pin.',
      );
  }

  private shortcutKey(value: string): string {
    return acceleratorSignature(value, this.ports.platform) ?? value;
  }

  private normalizeShortcut(value: string): string {
    const parsed = parseAccelerator(value);
    const normalized = normalizeAccelerator(value);
    if (
      !parsed ||
      !normalized ||
      !parsed.modifiers.some((modifier) =>
        ['CommandOrControl', 'Command', 'Control', 'Alt'].includes(modifier),
      ) ||
      ((): boolean => {
        const validation = validateGlobalShortcut(
          normalized,
          this.ports.platform,
        );
        return (
          !validation.ok &&
          !(
            validation.reason === 'needs-modifier' &&
            parsed.modifiers.includes('Alt')
          )
        );
      })()
    )
      throw new ScriptActionsError(
        'invalid_payload',
        'Use a valid shortcut with Command, Control or Alt.',
      );
    return normalized;
  }

  private async assertNoConflict(
    value: string,
    id: string,
    snapshot: ScriptActionsSnapshot,
  ): Promise<void> {
    const key = this.shortcutKey(value);
    const conflict = snapshot.actions.find(
      (action) =>
        action.id !== id &&
        action.status === 'approved' &&
        !action.unavailableReason &&
        action.shortcut &&
        this.shortcutKey(action.shortcut) === key,
    );
    const reserved = Array.from(await this.ports.reservedShortcuts()).find(
      ([chord]) => this.shortcutKey(chord) === key,
    )?.[1];
    if (conflict || reserved)
      throw new ScriptActionsError(
        'shortcut_conflict',
        conflict
          ? `Already used by ${conflict.kind === 'alias' ? 'a personal desktop shortcut' : conflict.name}`
          : (reserved ?? 'Shortcut is already used.'),
      );
  }

  private mutate(
    context: ScriptActionsContext,
    ids: string[],
    update: (
      rows: Row[],
      snapshot: ScriptActionsSnapshot,
    ) => void | Promise<void>,
    callOptions?: ScriptActionsCallOptions,
    entryGeneration?: number,
  ): Promise<ScriptActionsSnapshot> {
    const targetKey = contextKey(context);
    const generation = entryGeneration ?? this.generations.get(targetKey) ?? 0;
    return this.serialize(async () => {
      await this.authorize(context);
      this.assertTargetCurrent(targetKey, generation);
      assertCallActive(callOptions);
      const snapshot = await this.snapshot({
        ...context,
        includeDismissed: true,
      });
      this.assertTargetCurrent(targetKey, generation);
      assertCallActive(callOptions);
      const actions = ids.map((id) =>
        snapshot.actions.find((action) => action.id === id),
      );
      if (actions.some((action) => !action))
        throw new ScriptActionsError(
          'not_found',
          'Script action was not found.',
        );
      const alias = actions.some((action) => action?.kind === 'alias');
      if (alias && actions.some((action) => action?.kind !== 'alias'))
        throw new ScriptActionsError(
          'mixed_stores',
          'Submit personal alias and repository reviews separately.',
        );
      const file = alias
        ? this.ports.aliasPath()
        : this.ports.workspacePath(context.projectId);
      const state = await this.loadState(file);
      const key = alias ? 'user' : context.worktreeId;
      const rows = state.targets[key] ?? [];
      for (const action of snapshot.actions.filter(
        (action) => action.kind === 'tracked',
      )) {
        if (!alias && !rows.some((row) => row.action.id === action.id))
          rows.push({
            action,
            active: true,
            reviewedRevision: action.revision,
          });
      }
      await update(rows, snapshot);
      this.assertTargetCurrent(targetKey, generation);
      assertCallActive(callOptions);
      state.targets[key] = rows;
      await this.saveState(
        alias ? 'personal_script_aliases' : 'script_action_preferences',
        file,
        state,
        callOptions,
        {
          targetKey,
          beforeCommit: () => this.assertTargetCurrent(targetKey, generation),
        },
      );
      if (this.isTargetCurrent(targetKey, generation)) {
        if (alias) this.publishAll();
        else this.ports.changed(context);
      }
      return this.snapshot({ ...context, includeDismissed: true });
    }, callOptions);
  }

  private publishAll(): void {
    for (const context of Array.from(this.contexts.values()))
      this.ports.changed(context);
  }

  public scanWorkspaceAfterAdd(
    projectId: string,
    repoIds: string[],
    operationId: string,
    shellOverride?: ScriptTerminalShell,
  ): Promise<ScriptActionsAddReceipt> {
    // core.scriptActions.repositoryAdded asserts admission synchronously before
    // scheduling this detached scan; keep this guard for direct service callers.
    if (this.admissionError !== null) {
      return Promise.reject(this.admissionError);
    }
    const key = JSON.stringify([projectId, null, operationId]);
    const existing = this.addJobs.get(key);
    if (existing) return existing;
    const prior = this.receipts.get(key);
    if (prior)
      return Promise.resolve({ ...prior, repoIds: [...prior.repoIds] });
    const shell = this.resolveShell(
      shellOverride ? { shell: shellOverride } : undefined,
    );
    // Register the initial 'scanning' receipt synchronously before yielding so
    // `core.scriptActions.repositoryAdded` never acknowledges prior to a
    // queryable receipt existing on the daemon.
    const receipt: ScriptActionsAddReceipt = {
      projectId,
      worktreeId: null,
      repoIds: [...repoIds],
      operationId,
      status: 'scanning',
      pendingCount: 0,
      completedAt: null,
    };
    this.receipts.set(key, receipt);
    while (this.receipts.size > 100) {
      const oldest = this.receipts.keys().next().value;
      if (oldest && oldest !== key) this.receipts.delete(oldest);
      else break;
    }
    const job = this.serialize(async () => {
      if (!this.ports.resolveRepositorySources) {
        receipt.status = 'failed';
        receipt.completedAt = new Date().toISOString();
        throw new ScriptActionsError(
          'unsupported',
          'Repository source scanning is unavailable.',
        );
      }
      try {
        const checkouts = await this.ports.resolveRepositorySources(projectId);
        for (const checkout of checkouts.filter((repo) =>
          repoIds.includes(repo.repoId),
        )) {
          const scan = await this.ports.detectRepository({
            ...checkout,
            shell,
            platform: this.ports.platform === 'win32' ? 'win32' : 'posix',
          });
          receipt.pendingCount += scan.actions.length;
        }
        await this.ports.resolveRepositorySources(projectId);
        receipt.status = 'complete';
        receipt.completedAt = new Date().toISOString();
        if (receipt.pendingCount > 0) this.ports.found?.({ ...receipt });
      } catch {
        receipt.status = 'failed';
        receipt.pendingCount = 0;
        receipt.completedAt = new Date().toISOString();
      }
      return { ...receipt, repoIds: [...receipt.repoIds] };
    });
    this.addJobs.set(key, job);
    void job.then(
      () => this.addJobs.delete(key),
      () => this.addJobs.delete(key),
    );
    return job;
  }

  public async receipt(
    request: ScriptActionsReceiptRequest,
  ): Promise<ScriptActionsAddReceipt | null> {
    this.assertWriterAdmitted();
    if (this.disposed)
      throw new ScriptActionsError(
        'invalid_target',
        'Script action service is closed.',
      );
    // Receipt reads must stay responsive while scans occupy the mutation queue.
    if (request.worktreeId !== undefined)
      await this.authorize({
        projectId: request.projectId,
        worktreeId: request.worktreeId,
      });
    else if (this.ports.resolveRepositorySources)
      await this.ports.resolveRepositorySources(request.projectId);
    else
      throw new ScriptActionsError(
        'invalid_target',
        'Select a worktree for this receipt.',
      );
    const receipt = this.receipts.get(
      JSON.stringify([
        request.projectId,
        request.worktreeId ?? null,
        request.operationId,
      ]),
    );
    return receipt ? { ...receipt, repoIds: [...receipt.repoIds] } : null;
  }

  private installWatches(
    context: ScriptActionsContext,
    paths: string[],
    shell?: ScriptTerminalShell,
  ): void {
    if (!this.ports.watch || this.disposed) return;
    this.closeTargetWatches(context);
    const key = contextKey(context);
    if (!this.contexts.has(key)) return;
    const slot: {
      watchers: FSWatcher[];
      timer?: ReturnType<typeof setTimeout>;
    } = { watchers: [] };
    this.watchers.set(key, slot);
    const used = Array.from(this.watchers)
      .filter(
        ([other]) => this.contexts.get(other)?.projectId === context.projectId,
      )
      .reduce((sum, [, value]) => sum + value.watchers.length, 0);
    for (const path of Array.from(new Set(paths))
      .sort()
      .slice(0, Math.max(0, 50 - used))) {
      try {
        const scheduleRescan = (): void => {
          if (this.disposed || this.watchers.get(key) !== slot) return;
          if (slot.timer) clearTimeout(slot.timer);
          slot.timer = setTimeout(() => {
            void this.rescan(context, shell ? { shell } : undefined).catch(
              () => undefined,
            );
          }, 1000);
          slot.timer.unref();
        };
        const watcher = watch(path, scheduleRescan);
        watcher.unref();
        watcher.on('error', () => {
          watcher.close();
          scheduleRescan();
        });
        slot.watchers.push(watcher);
      } catch {
        /* Missing directories recover on root rename events or explicit rescan. */
      }
    }
  }

  private closeTargetWatches(context: ScriptActionsContext): void {
    this.closeWatchesByKey(contextKey(context));
  }

  private closeWatchesByKey(key: string): void {
    const slot = this.watchers.get(key);
    if (slot?.timer) clearTimeout(slot.timer);
    for (const watcher of slot?.watchers ?? []) watcher.close();
    this.watchers.delete(key);
  }

  public closeTarget(context: ScriptActionsContext): void {
    this.closeTargetWatches(context);
    const key = contextKey(context);
    this.generations.set(key, (this.generations.get(key) ?? 0) + 1);
    this.contexts.delete(key);
    this.scanInfo.delete(key);
    this.cancelTargetCommits(key);
  }

  /**
   * Closes the target (fencing all queued/staged saves immediately) and drains
   * any atomic commit/rename that had already started before acknowledging.
   */
  public async closeTargetAndDrain(
    context: ScriptActionsContext,
  ): Promise<void> {
    this.closeTarget(context);
    const key = contextKey(context);
    const pending = this.inFlightCommits.get(key);
    if (pending && pending.size > 0) {
      await Promise.allSettled(Array.from(pending));
    }
  }

  public async dispose(): Promise<void> {
    this.disposed = true;
    for (const key of Array.from(this.activeCancelFlags.keys())) {
      this.cancelTargetCommits(key);
    }
    for (const key of Array.from(this.watchers.keys())) {
      this.closeWatchesByKey(key);
    }
    await this.tail;
    await Promise.allSettled(Array.from(this.addJobs.values()));
    for (const key of Array.from(this.watchers.keys())) {
      this.closeWatchesByKey(key);
    }
  }
}
