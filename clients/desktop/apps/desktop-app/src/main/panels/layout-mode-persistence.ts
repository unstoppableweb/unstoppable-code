import { mkdir, realpath, unlink } from 'node:fs/promises';
import { join } from 'node:path';
import { CanopyOperationError } from '@canopy/core-runtime';
import {
  ContainedPathRefusedError,
  resolveContainedRealPath,
  withContainedFile,
} from '@canopy/core-runtime/node/path-safety';
import {
  capturedWorktreeKeysFor,
  worktreeIdForSavedReference,
  worktreeRowFor,
  worktreeStorageKey,
} from '@canopy/core-runtime/node/w5/worktree-storage-keys';
import { readWorktreeList } from '@canopy/core-runtime/node/workspace/read-formats';
import { isWorkEntryWorkspace } from '@canopy/core-runtime/node/workspace/workspace-registry';
import { isBotProjectId } from '@canopy/protocol/chat-targets';
import {
  APP_ADVISOR_PROJECT_ID,
  type WorkspaceLayoutMode,
} from '@canopy/desktop-shared/types';
import {
  getDaemonMutationFenceReadyGeneration,
  onDaemonMutationFenceReady,
} from '../canopy-runtime/daemon-split-lock-fences';
import {
  onElectronDaemonConnectionsDisposed,
  onElectronDaemonLeaseActive,
} from '../canopy-runtime/electron-daemon-access';
import {
  writeFileAtomically,
  type AdmittedWriterTarget,
} from '../lib/atomic-file';
import { readExistingWorkEntryIdentityStrict } from '../lib/cowork-work-entries-file';
import { logMainProcessWarn } from '../lib/main-process-logging';
import { getDataDir } from '../lib/paths';
import { isErrnoException, isRecord } from '../lib/type-guards';
import {
  getDaemonPanelLayoutOwnerAdoptedGeneration,
  initializeWorktreeModeInDaemon,
  loadWorktreeModeInDaemon,
  onDaemonPanelLayoutOwnerAdopted,
  saveWorktreeModeInDaemon,
} from './daemon-panel-layout-route';

interface PendingModeInitialization {
  readonly projectId: string;
  readonly worktreeId: string;
  readonly mode: WorkspaceLayoutMode;
  createdAt?: string;
  /**
   * True when the registry was transiently unreadable at queue time: retained
   * in memory only (never written to the durable disk outbox), cancelled
   * synchronously on local cleanup, and verified against `queuedAt` before
   * replay so a later same-UUID restored row can never inherit it.
   */
  readonly ephemeralOnly?: boolean;
  readonly queuedAt?: number;
  cancelled?: boolean;
  lastLeaseFollowUpGen?: number;
  leaseFollowUpCount?: number;
}

interface ActiveInitializationAttempt {
  cancelled: boolean;
}

const MAX_PENDING_INITIALIZATIONS = 512;
const MAX_LEASE_FOLLOW_UPS_PER_DRAIN = 2;
const MODE_OUTBOX_FILENAME = 'panel-layout-mode-outbox.json';
const MODE_OUTBOX_WRITER: AdmittedWriterTarget = {
  namespace: 'panel_layout_mode_outbox',
  writer: 'electron_main',
  module: 'main/panels/layout-mode-persistence',
};

interface PersistedModeSeed {
  readonly projectId: string;
  readonly worktreeId: string;
  readonly mode: WorkspaceLayoutMode;
  readonly createdAt?: string;
}

function isRegistryFreeModeWorkspace(projectId: string): boolean {
  return projectId === APP_ADVISOR_PROJECT_ID || isBotProjectId(projectId);
}

function isPersistedModeSeed(value: unknown): value is PersistedModeSeed {
  if (
    !isRecord(value) ||
    typeof value.projectId !== 'string' ||
    value.projectId.length === 0 ||
    typeof value.worktreeId !== 'string' ||
    value.worktreeId.length === 0 ||
    (value.mode !== 'minimal' && value.mode !== 'advanced')
  ) {
    return false;
  }
  if (value.createdAt !== undefined) {
    return typeof value.createdAt === 'string' && value.createdAt.length > 0;
  }
  // Registry-backed workspaces (code worktrees and Cowork Work Entries) must
  // carry a verified creation timestamp so a surviving seed can never apply to
  // a later same-UUID restored incarnation.
  return isRegistryFreeModeWorkspace(value.projectId);
}

/** Copies only the durable seed fields (drops in-memory replay state). */
function persistedSeedFields({
  projectId,
  worktreeId,
  mode,
  createdAt,
}: PersistedModeSeed): PersistedModeSeed {
  return {
    projectId,
    worktreeId,
    mode,
    ...(createdAt !== undefined ? { createdAt } : {}),
  };
}

const MAX_MODE_OUTBOX_BYTES = 1024 * 1024;

type ReadModeOutboxResult =
  | { readonly status: 'ok'; readonly seeds: readonly PersistedModeSeed[] }
  | { readonly status: 'refused' }
  | { readonly status: 'io_error' };

type ReadModeOutboxRawFn = (dataDir: string) => Promise<string | null>;

const defaultReadModeOutboxRaw: ReadModeOutboxRawFn = async (
  dataDir: string,
): Promise<string | null> => {
  const canonicalRoot = await realpath(dataDir);
  const filePath = join(canonicalRoot, MODE_OUTBOX_FILENAME);
  return withContainedFile(canonicalRoot, filePath, async (fh) => {
    const stats = await fh.stat();
    if (stats.size > MAX_MODE_OUTBOX_BYTES) {
      return null;
    }
    return fh.readFile('utf8');
  });
};

let readModeOutboxRaw: ReadModeOutboxRawFn = defaultReadModeOutboxRaw;

/** Test-only override for injecting transient outbox read errors or pauses. */
export function setModeOutboxRawReaderForTests(
  reader: ReadModeOutboxRawFn | null,
): void {
  readModeOutboxRaw = reader ?? defaultReadModeOutboxRaw;
}

const EMPTY_OUTBOX: ReadModeOutboxResult = { status: 'ok', seeds: [] };

async function readModeOutboxFile(
  dataDir: string,
): Promise<ReadModeOutboxResult> {
  try {
    const raw = await readModeOutboxRaw(dataDir);
    if (raw === null) return EMPTY_OUTBOX;
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      return EMPTY_OUTBOX;
    }
    if (
      !isRecord(parsed) ||
      parsed.version !== 1 ||
      !Array.isArray(parsed.pending)
    ) {
      return EMPTY_OUTBOX;
    }
    const seeds: PersistedModeSeed[] = [];
    for (const item of parsed.pending) {
      if (isPersistedModeSeed(item)) {
        seeds.push(persistedSeedFields(item));
        if (seeds.length >= MAX_PENDING_INITIALIZATIONS) break;
      }
    }
    return { status: 'ok', seeds };
  } catch (error) {
    if (isErrnoException(error) && error.code === 'ENOENT') return EMPTY_OUTBOX;
    if (error instanceof ContainedPathRefusedError) {
      logMainProcessWarn(
        '[panel-layout-mode] refused non-contained mode outbox',
        error,
      );
      return { status: 'refused' };
    }
    logMainProcessWarn('[panel-layout-mode] failed to read mode outbox', error);
    return { status: 'io_error' };
  }
}

function modeKey(projectId: string, worktreeId: string): string {
  const canonicalWorktreeId = worktreeIdForSavedReference(
    projectId,
    worktreeId,
  );
  return `${projectId}\0${canonicalWorktreeId}`;
}

/**
 * Returns every key identity associated with `(projectId, worktreeId)` along
 * with whether the worktree's canonical identity was resolved from a readable
 * registry (or belongs to a Work Entry / Bot workspace with no legacy aliases).
 * Resolved siblings run on disjoint per-worktree queues; unresolved identities
 * enter a workspace-level queue barrier so two registry misses (for example a
 * legacy storageKey save followed by a UUID save) preserve arrival order once
 * the registry recovers.
 */
function resolveModeQueueTarget(
  projectId: string,
  worktreeId: string,
): { readonly keys: readonly string[]; readonly resolved: boolean } {
  const canonicalId = worktreeIdForSavedReference(projectId, worktreeId);
  const storageKey = worktreeStorageKey(projectId, canonicalId);
  const keys = Array.from(
    new Set([
      `${projectId}\0${canonicalId}`,
      `${projectId}\0${worktreeId}`,
      `${projectId}\0${storageKey}`,
    ]),
  );
  const resolved =
    isWorkEntryWorkspace(projectId) ||
    isBotProjectId(projectId) ||
    worktreeRowFor(projectId, canonicalId) !== undefined ||
    capturedWorktreeKeysFor(projectId, canonicalId) !== undefined;
  return { keys, resolved };
}

const MAX_WORKTREES_REGISTRY_BYTES = 16 * 1024 * 1024;

// Shared read-only lookup outcomes (callers only read `status`).
const ABSENT = { status: 'absent' } as const;
const UNREADABLE = { status: 'unreadable' } as const;

type WorkspaceAliasSnapshot = Map<
  string,
  Map<
    string,
    {
      readonly canonicalId: string;
      readonly storageKey: string;
      readonly createdAt?: string;
    }
  >
>;

async function readBoundedContainedRegistryUtf8(
  canonicalRoot: string,
  filePath: string,
): Promise<
  | { readonly status: 'ok'; readonly content: string }
  | { readonly status: 'absent' }
  | { readonly status: 'unreadable' }
> {
  try {
    return await withContainedFile(canonicalRoot, filePath, async (fh) => {
      const stats = await fh.stat();
      if (stats.size > MAX_WORKTREES_REGISTRY_BYTES) {
        return UNREADABLE;
      }
      const chunks: Buffer[] = [];
      let total = 0;
      const buf = Buffer.allocUnsafe(
        Math.min(64 * 1024, MAX_WORKTREES_REGISTRY_BYTES + 1),
      );
      for (;;) {
        const remaining = MAX_WORKTREES_REGISTRY_BYTES + 1 - total;
        const { bytesRead } = await fh.read(
          buf,
          0,
          Math.min(buf.length, remaining),
          null,
        );
        if (bytesRead === 0) break;
        total += bytesRead;
        if (total > MAX_WORKTREES_REGISTRY_BYTES) {
          return UNREADABLE;
        }
        chunks.push(Buffer.from(buf.subarray(0, bytesRead)));
      }
      return {
        status: 'ok' as const,
        content: Buffer.concat(chunks, total).toString('utf8'),
      };
    });
  } catch (error) {
    return isErrnoException(error) && error.code === 'ENOENT'
      ? ABSENT
      : UNREADABLE;
  }
}

/** `workspaces/<projectId>/worktrees.json` under `canonicalRoot`. */
function worktreeRegistryPath(
  canonicalRoot: string,
  projectId: string,
): string {
  return join(canonicalRoot, 'workspaces', projectId, 'worktrees.json');
}

type TargetCreatedAtLookup =
  | { readonly status: 'present'; readonly createdAt: string }
  | { readonly status: 'absent' }
  | { readonly status: 'unreadable' }
  | { readonly status: 'none' };

/**
 * Reads a worktree or Cowork Work Entry's registry `createdAt` asynchronously
 * so durable outbox seeds are bound to the originating row incarnation and
 * never initialize a later same-UUID restored incarnation.
 */
async function defaultReadTargetCreatedAt(
  dataDir: string,
  projectId: string,
  worktreeId: string,
): Promise<TargetCreatedAtLookup> {
  if (isRegistryFreeModeWorkspace(projectId)) {
    return { status: 'none' };
  }
  let canonicalRoot: string;
  try {
    canonicalRoot = await realpath(dataDir);
  } catch (error) {
    return isErrnoException(error) && error.code === 'ENOENT'
      ? ABSENT
      : UNREADABLE;
  }
  const lookupWorkEntry = async (): Promise<TargetCreatedAtLookup> => {
    try {
      const lookup = await readExistingWorkEntryIdentityStrict(
        projectId,
        worktreeId,
      );
      if (lookup.status === 'missing_file' || lookup.status === 'absent') {
        return ABSENT;
      }
      return lookup.createdAt.length > 0
        ? { status: 'present', createdAt: lookup.createdAt }
        : UNREADABLE;
    } catch {
      return UNREADABLE;
    }
  };
  if (isWorkEntryWorkspace(projectId)) {
    return lookupWorkEntry();
  }
  const read = await readBoundedContainedRegistryUtf8(
    canonicalRoot,
    worktreeRegistryPath(canonicalRoot, projectId),
  );
  if (read.status === 'absent') {
    // Startup outbox replay can run before Electron populates the in-memory
    // workspace type cache. When worktrees.json is absent, fall back to
    // work-entries.json so a live Cowork Work Entry seed is never pruned.
    return lookupWorkEntry();
  }
  if (read.status !== 'ok') return UNREADABLE;
  const list = readWorktreeList(
    { state: 'present', raw: read.content },
    projectId,
  );
  if (list.authority !== 'ok') return UNREADABLE;
  if (list.unreadableRowIds.includes(worktreeId)) {
    return UNREADABLE;
  }
  const matches = list.worktrees.filter(
    (row) => row.uuid === worktreeId || row.storageKey === worktreeId,
  );
  if (matches.length > 1) {
    return UNREADABLE;
  }
  if (matches.length === 1) {
    const row = matches[0];
    const storageKey = row.storageKey ?? row.uuid;
    const claimed = new Set([worktreeId, row.uuid, storageKey]);
    const hasDisputedClaimant =
      list.worktrees.some(
        (other) =>
          other !== row &&
          (claimed.has(other.uuid) ||
            claimed.has(other.storageKey ?? other.uuid)),
      ) || Array.from(claimed).some((id) => list.unreadableRowIds.includes(id));
    if (hasDisputedClaimant) {
      return UNREADABLE;
    }
    return typeof row.createdAt === 'string' && row.createdAt.length > 0
      ? { status: 'present', createdAt: row.createdAt }
      : UNREADABLE;
  }
  return list.complete ? ABSENT : UNREADABLE;
}

type TargetCreatedAtReaderFn = (
  dataDir: string,
  projectId: string,
  worktreeId: string,
) => Promise<TargetCreatedAtLookup>;

let readTargetCreatedAt: TargetCreatedAtReaderFn = defaultReadTargetCreatedAt;

/** Test-only seam to pause or inject target creation-identity lookups. */
export function setTargetCreatedAtReaderForTests(
  reader: TargetCreatedAtReaderFn | null,
): void {
  readTargetCreatedAt = reader ?? defaultReadTargetCreatedAt;
}

/**
 * Loads per-workspace worktree alias maps (`uuid` <-> `storageKey`) ONCE per
 * distinct code workspace asynchronously so outbox hydration and disk merges
 * never issue per-seed synchronous `statSync`/`readFileSync` calls on the
 * Electron main thread.
 */
async function loadAsyncWorkspaceAliasMap(
  dataDir: string,
  seeds: readonly PersistedModeSeed[],
): Promise<WorkspaceAliasSnapshot> {
  const result: WorkspaceAliasSnapshot = new Map();
  const projectIds = new Set<string>();
  for (const seed of seeds) {
    if (
      !isWorkEntryWorkspace(seed.projectId) &&
      !isRegistryFreeModeWorkspace(seed.projectId)
    ) {
      projectIds.add(seed.projectId);
    }
  }
  if (projectIds.size === 0) return result;
  let canonicalRoot: string;
  try {
    canonicalRoot = await realpath(dataDir);
  } catch {
    return result;
  }
  for (const projectId of projectIds) {
    const read = await readBoundedContainedRegistryUtf8(
      canonicalRoot,
      worktreeRegistryPath(canonicalRoot, projectId),
    );
    if (read.status !== 'ok') continue;
    const list = readWorktreeList(
      { state: 'present', raw: read.content },
      projectId,
    );
    if (list.authority !== 'ok' || !list.complete) continue;
    const map = new Map<
      string,
      {
        readonly canonicalId: string;
        readonly storageKey: string;
        readonly createdAt?: string;
      }
    >();
    const disputed = new Set<string>();
    for (const row of list.worktrees) {
      const canonicalId = row.uuid;
      const storageKey = row.storageKey ?? row.uuid;
      const entry = {
        canonicalId,
        storageKey,
        ...(typeof row.createdAt === 'string' && row.createdAt.length > 0
          ? { createdAt: row.createdAt }
          : {}),
      };
      for (const id of [canonicalId, storageKey]) {
        const existing = map.get(id);
        if (
          existing !== undefined &&
          (existing.canonicalId !== canonicalId ||
            existing.storageKey !== storageKey ||
            existing.createdAt !== entry.createdAt)
        ) {
          disputed.add(canonicalId);
          disputed.add(storageKey);
          disputed.add(existing.canonicalId);
          disputed.add(existing.storageKey);
        } else {
          map.set(id, entry);
        }
      }
    }
    for (const id of disputed) {
      map.delete(id);
    }
    result.set(projectId, map);
  }
  return result;
}

/** True when a seed's recorded creation time names another row incarnation. */
function seedIncarnationMismatch(
  seed: PersistedModeSeed,
  liveCreatedAt: string | undefined,
): boolean {
  return (
    seed.createdAt !== undefined &&
    liveCreatedAt !== undefined &&
    liveCreatedAt !== seed.createdAt
  );
}

function keysFromAliasSnapshot(
  aliases: WorkspaceAliasSnapshot,
  projectId: string,
  worktreeId: string,
): {
  readonly canonicalKey: string;
  readonly keys: readonly string[];
  readonly liveCreatedAt?: string;
} {
  const row = aliases.get(projectId)?.get(worktreeId);
  if (row === undefined) {
    const key = `${projectId}\0${worktreeId}`;
    return { canonicalKey: key, keys: [key] };
  }
  const canonicalKey = `${projectId}\0${row.canonicalId}`;
  const keys = Array.from(
    new Set([
      canonicalKey,
      `${projectId}\0${worktreeId}`,
      `${projectId}\0${row.storageKey}`,
    ]),
  );
  return {
    canonicalKey,
    keys,
    ...(row.createdAt !== undefined ? { liveCreatedAt: row.createdAt } : {}),
  };
}

function relatedModeKeys(
  projectId: string,
  worktreeId: string,
): readonly string[] {
  return resolveModeQueueTarget(projectId, worktreeId).keys;
}

/** Adds `value` to the set under each key. */
function addToKeyedSets<V>(
  map: Map<string, Set<V>>,
  keys: readonly string[],
  value: V,
): void {
  for (const key of keys) {
    let set = map.get(key);
    if (!set) {
      set = new Set();
      map.set(key, set);
    }
    set.add(value);
  }
}

/** Removes `value` from the set under each key, dropping emptied sets. */
function removeFromKeyedSets<V>(
  map: Map<string, Set<V>>,
  keys: readonly string[],
  value: V,
): void {
  for (const key of keys) {
    const set = map.get(key);
    if (!set) continue;
    set.delete(value);
    if (set.size === 0) {
      map.delete(key);
    }
  }
}

function isRetryableUnavailable(error: unknown): boolean {
  return (
    error instanceof CanopyOperationError &&
    error.payload.kind === 'unavailable'
  );
}

function modeCleanupHeldError(): CanopyOperationError {
  return new CanopyOperationError({
    kind: 'failed_precondition',
    message:
      'This worktree is being removed, so its layout mode cannot be written.',
    retry: { kind: 'never' },
  });
}

function modeUnavailableError(message: string): CanopyOperationError {
  return new CanopyOperationError({
    kind: 'unavailable',
    code: 'core.panelLayout.daemonUnavailable',
    message,
    retry: { kind: 'same_request' },
  });
}

function modeSuspensionHeldError(): CanopyOperationError {
  return modeUnavailableError(
    'Layout mode writes are temporarily paused while preparing this workspace. Try again in a moment.',
  );
}

export interface PanelLayoutModePersistenceStore {
  load(
    projectId: string,
    worktreeId: string,
  ): Promise<WorkspaceLayoutMode | null>;
  initialize(
    projectId: string,
    worktreeId: string,
    mode: WorkspaceLayoutMode,
  ): Promise<WorkspaceLayoutMode>;
  save(
    projectId: string,
    worktreeId: string,
    mode: WorkspaceLayoutMode,
  ): Promise<void>;
  holdForCleanup(
    projectId: string,
    worktreeId: string,
    options?: { readonly bestEffortOutboxPrune?: boolean },
  ): Promise<() => void>;
  /**
   * Suspends layout-mode writes and replays while draining in-flight writes,
   * WITHOUT discarding queued creation-time seeds until `commitDiscard()` is
   * called after archive/delete capture succeeds. Calling `release()` without
   * `commitDiscard()` (e.g. when archive capture fails and leaves the row live)
   * keeps the queued seed intact and resumes recovery drain.
   */
  suspendForCleanup(
    projectId: string,
    worktreeId: string,
  ): Promise<{
    readonly commitDiscard: () => Promise<void>;
    readonly release: () => void;
  }>;
  cancelPendingInitialization(
    projectId: string,
    worktreeId: string,
    options?: { readonly bestEffortOutboxPrune?: boolean },
  ): Promise<void>;
  onPendingReplaySucceeded(listener: () => void): () => void;
  resetForTests(options?: { readonly preserveDiskOutbox?: boolean }): void;
}

/**
 * Desktop persistence facade for per-worktree layout mode (`panel-layout-mode.json`).
 * Routes all reads and writes through `core-daemon` (`core.panelLayout.mode.*`,
 * CAN-9905) so Electron main holds no writer for `panel-layout-mode.json`.
 *
 * When a creation-time `initialize()` fails during a transient daemon outage or
 * pending owner handover, the requested mode is retained in memory and replayed
 * via daemon-owned initialize-if-absent semantics once the daemon recovers,
 * owner handover adopts the peer credential, or the entry is loaded. Explicit
 * `save()` clears the pending entry and wins; worktree/entry cleanup cancels
 * pending seeds and awaits all in-flight mode writes/replays before purging.
 */
function createPanelLayoutModePersistenceStore(): PanelLayoutModePersistenceStore {
  interface ActiveReplayEntry {
    readonly promise: Promise<WorkspaceLayoutMode | null>;
    readonly tail: Promise<void>;
    readonly keys: readonly string[];
  }

  const pendingInitializations = new Map<string, PendingModeInitialization>();
  const activeReplays = new Map<string, ActiveReplayEntry>();
  const inFlightWrites = new Map<string, Set<Promise<unknown>>>();
  const activeInitializations = new Map<
    string,
    Set<ActiveInitializationAttempt>
  >();
  const writeQueues = new Map<string, Promise<void>>();
  const unresolvedWorkspaceQueues = new Map<string, Promise<void>>();
  const workspaceActiveQueues = new Map<string, Set<Promise<void>>>();
  const cleanupHolds = new Map<string, number>();
  const suspendedHolds = new Map<string, number>();
  /** Unsubscribers for the recovery listeners, in registration order. */
  let stopRecoveryListeners: (() => void)[] | null = null;
  const replaySucceededListeners = new Set<() => void>();
  let suspendedNullReadSeen = false;
  const notifyReplaySucceeded = (): void => {
    for (const listener of Array.from(replaySucceededListeners)) {
      try {
        listener();
      } catch {
        // Recovery listeners must not fail the replay result.
      }
    }
  };
  let draining: Promise<void> | null = null;
  let recoveryTriggeredWhileDraining = false;
  let pendingAddedDuringDrain = false;
  let leaseActiveGeneration = 0;
  let diskQueue: Promise<unknown> = Promise.resolve();
  let outboxDataDir: string | null = null;
  let hydratedDataDir: string | null = null;
  let hydratingDataDir: string | null = null;
  let hydratePromise: Promise<boolean> | null = null;
  let disposalGeneration = 0;
  const retiredKeys = new Set<string>();

  const withDiskQueue = <T>(op: () => Promise<T>): Promise<T> => {
    const next = diskQueue.then(op, op);
    diskQueue = next.catch(() => undefined);
    return next;
  };

  const writeOutboxSnapshotOnDisk = async (
    dataDir: string,
    snapshot: readonly PersistedModeSeed[],
  ): Promise<void> => {
    try {
      if (snapshot.length === 0) {
        try {
          const canonicalRoot = await realpath(dataDir);
          const filePath = join(canonicalRoot, MODE_OUTBOX_FILENAME);
          await resolveContainedRealPath(canonicalRoot, filePath);
          await unlink(filePath);
        } catch (error) {
          if (!(isErrnoException(error) && error.code === 'ENOENT')) {
            logMainProcessWarn(
              '[panel-layout-mode] failed to remove empty mode outbox',
              error,
            );
          }
        }
        return;
      }
      await mkdir(dataDir, { recursive: true });
      const canonicalRoot = await realpath(dataDir);
      const filePath = join(canonicalRoot, MODE_OUTBOX_FILENAME);
      await writeFileAtomically(
        filePath,
        JSON.stringify({ version: 1, pending: snapshot }, null, 2),
        {
          encoding: 'utf8',
          mode: 0o600,
          admittedWriter: MODE_OUTBOX_WRITER,
        },
      );
    } catch (error) {
      logMainProcessWarn(
        '[panel-layout-mode] failed to persist creation-time mode outbox',
        error,
      );
    }
  };

  /**
   * Adopts a durable seed into memory unless one of its keys already has a
   * pending seed. Returns null when the in-memory queue is full.
   */
  const adoptDiskSeed = (
    canonicalKey: string,
    keys: readonly string[],
    seed: PersistedModeSeed,
  ): boolean | null => {
    if (keys.some((key) => pendingInitializations.has(key))) return false;
    if (pendingInitializations.size >= MAX_PENDING_INITIALIZATIONS) return null;
    pendingInitializations.set(canonicalKey, persistedSeedFields(seed));
    return true;
  };

  const currentOutboxSnapshot = (): PersistedModeSeed[] =>
    Array.from(pendingInitializations.values())
      .filter((entry) => !entry.ephemeralOnly)
      .map(persistedSeedFields);

  const persistOutbox = (): Promise<void> => {
    const dataDir = getDataDir();
    const snapshot = currentOutboxSnapshot();
    const retiredSnapshot = new Set(retiredKeys);
    return withDiskQueue(async () => {
      if (hydratedDataDir !== dataDir) {
        // Re-merge any durable seeds on disk before writing so teardown or a
        // transient read failure can never erase earlier persisted seeds.
        const readResult = await readModeOutboxFile(dataDir);
        if (readResult.status !== 'ok') {
          return;
        }
        const liveSnapshot = currentOutboxSnapshot();
        const aliasMap = await loadAsyncWorkspaceAliasMap(dataDir, [
          ...readResult.seeds,
          ...snapshot,
          ...liveSnapshot,
        ]);
        const merged: PersistedModeSeed[] = [];
        const seenKeys = new Set<string>();
        const appendIfActive = (seed: PersistedModeSeed): void => {
          if (merged.length >= MAX_PENDING_INITIALIZATIONS) return;
          const { keys } = keysFromAliasSnapshot(
            aliasMap,
            seed.projectId,
            seed.worktreeId,
          );
          if (
            hasCleanupHold(keys) ||
            keys.some(
              (key) => retiredSnapshot.has(key) || retiredKeys.has(key),
            ) ||
            keys.some((key) => seenKeys.has(key))
          ) {
            return;
          }
          for (const key of keys) {
            seenKeys.add(key);
          }
          merged.push(seed);
        };
        for (const seed of [
          ...readResult.seeds,
          ...snapshot,
          ...liveSnapshot,
          ...currentOutboxSnapshot(),
        ]) {
          appendIfActive(seed);
        }
        if (pendingInitializations.size > 0) {
          let added = false;
          for (const seed of merged) {
            const { canonicalKey, keys, liveCreatedAt } = keysFromAliasSnapshot(
              aliasMap,
              seed.projectId,
              seed.worktreeId,
            );
            if (seedIncarnationMismatch(seed, liveCreatedAt)) {
              continue;
            }
            const adopted = adoptDiskSeed(canonicalKey, keys, seed);
            if (adopted === null) break;
            added ||= adopted;
          }
          outboxDataDir = dataDir;
          hydratedDataDir = dataDir;
          hydratingDataDir = dataDir;
          hydratePromise = Promise.resolve(true);
          if (added) {
            ensureRecoveryListeners();
          }
        }
        await writeOutboxSnapshotOnDisk(dataDir, merged);
        return;
      }
      // Snapshot the live map inside `withDiskQueue` so a write queued behind
      // an in-progress hydration never overwrites newly merged disk seeds.
      await writeOutboxSnapshotOnDisk(dataDir, currentOutboxSnapshot());
    });
  };

  const ensureHydrated = (): Promise<boolean> => {
    const dataDir = getDataDir();
    if (
      (hydratedDataDir === dataDir || hydratingDataDir === dataDir) &&
      hydratePromise !== null
    ) {
      return hydratePromise;
    }
    if (outboxDataDir !== dataDir) {
      outboxDataDir = dataDir;
      retiredKeys.clear();
    }
    hydratingDataDir = dataDir;
    const startDisposalGen = disposalGeneration;
    const run = withDiskQueue(async (): Promise<boolean> => {
      const readResult = await readModeOutboxFile(dataDir);
      if (
        disposalGeneration !== startDisposalGen ||
        hydratingDataDir !== dataDir
      ) {
        return readResult.status !== 'io_error';
      }
      if (readResult.status !== 'ok') {
        // Leave hydration retryable so a transient read failure never caches
        // an empty outbox or lets a later write replace unread disk seeds.
        hydratedDataDir = null;
        if (hydratePromise === run) {
          hydratingDataDir = null;
          hydratePromise = null;
        }
        return readResult.status !== 'io_error';
      }
      const aliasMap = await loadAsyncWorkspaceAliasMap(
        dataDir,
        readResult.seeds,
      );
      if (
        disposalGeneration !== startDisposalGen ||
        hydratingDataDir !== dataDir
      ) {
        return true;
      }
      let added = false;
      let pruned = false;
      const diskKeys = new Set<string>();
      for (const seed of readResult.seeds) {
        const { canonicalKey, keys, liveCreatedAt } = keysFromAliasSnapshot(
          aliasMap,
          seed.projectId,
          seed.worktreeId,
        );
        if (
          hasCleanupHold(keys) ||
          keys.some((key) => retiredKeys.has(key)) ||
          seedIncarnationMismatch(seed, liveCreatedAt)
        ) {
          pruned = true;
          continue;
        }
        for (const key of keys) {
          diskKeys.add(key);
        }
        const adopted = adoptDiskSeed(canonicalKey, keys, seed);
        if (adopted === null) break;
        added ||= adopted;
      }
      hydratedDataDir = dataDir;
      let hasUnpersistedMemorySeed = false;
      for (const key of pendingInitializations.keys()) {
        if (!diskKeys.has(key)) {
          hasUnpersistedMemorySeed = true;
          break;
        }
      }
      if (pruned || hasUnpersistedMemorySeed) {
        await writeOutboxSnapshotOnDisk(dataDir, currentOutboxSnapshot());
      }
      if (added) {
        ensureRecoveryListeners();
      }
      return true;
    });
    hydratePromise = run;
    return run;
  };

  const hasCleanupHold = (keys: readonly string[]): boolean =>
    keys.some((key) => cleanupHolds.has(key));

  const hasSuspendedHold = (keys: readonly string[]): boolean =>
    keys.some((key) => suspendedHolds.has(key));

  const writeHoldError = (
    keys: readonly string[],
    cancelled = false,
  ): CanopyOperationError | null =>
    hasCleanupHold(keys) || cancelled
      ? modeCleanupHeldError()
      : hasSuspendedHold(keys)
        ? modeSuspensionHeldError()
        : null;

  const adjustHoldCounts = (
    map: Map<string, number>,
    keys: readonly string[],
    delta: 1 | -1,
  ): void => {
    for (const key of keys) {
      const next = (map.get(key) ?? (delta < 0 ? 1 : 0)) + delta;
      if (next <= 0) map.delete(key);
      else map.set(key, next);
    }
  };

  const deletePendingInitializations = (keys: readonly string[]): boolean => {
    let removed = false;
    for (const key of keys) {
      retiredKeys.add(key);
      if (pendingInitializations.delete(key)) {
        removed = true;
      }
    }
    return removed;
  };

  const enqueueModeQueue = <T>(
    projectId: string,
    keys: readonly string[],
    resolved: boolean,
    operation: () => Promise<T>,
  ): { readonly result: Promise<T>; readonly tail: Promise<void> } => {
    const predecessorSet = new Set<Promise<void>>();
    for (const key of keys) {
      const tail = writeQueues.get(key);
      if (tail) predecessorSet.add(tail);
    }
    const workspaceBarrier = unresolvedWorkspaceQueues.get(projectId);
    if (workspaceBarrier) predecessorSet.add(workspaceBarrier);
    if (!resolved) {
      const active = workspaceActiveQueues.get(projectId);
      if (active) {
        for (const tail of active) {
          predecessorSet.add(tail);
        }
      }
    }
    const previous =
      predecessorSet.size === 0
        ? Promise.resolve()
        : Promise.all(Array.from(predecessorSet)).then(() => undefined);
    let release: (() => void) | undefined;
    const current = new Promise<void>((resolve) => {
      release = resolve;
    });
    const queued = previous.then(() => current);
    for (const key of keys) {
      writeQueues.set(key, queued);
    }
    let activeSet = workspaceActiveQueues.get(projectId);
    if (!activeSet) {
      activeSet = new Set();
      workspaceActiveQueues.set(projectId, activeSet);
    }
    activeSet.add(queued);
    if (!resolved) {
      unresolvedWorkspaceQueues.set(projectId, queued);
    }
    const result = (async (): Promise<T> => {
      await previous;
      try {
        return await operation();
      } finally {
        release?.();
        for (const key of keys) {
          if (writeQueues.get(key) === queued) {
            writeQueues.delete(key);
          }
        }
        activeSet.delete(queued);
        if (
          activeSet.size === 0 &&
          workspaceActiveQueues.get(projectId) === activeSet
        ) {
          workspaceActiveQueues.delete(projectId);
        }
        if (unresolvedWorkspaceQueues.get(projectId) === queued) {
          unresolvedWorkspaceQueues.delete(projectId);
        }
      }
    })();
    return { result, tail: queued };
  };

  const withModeQueue = <T>(
    projectId: string,
    keys: readonly string[],
    resolved: boolean,
    operation: () => Promise<T>,
  ): Promise<T> =>
    enqueueModeQueue(projectId, keys, resolved, operation).result;

  const isReplayQueueTail = (
    activeReplay: ActiveReplayEntry,
    projectId: string,
    keys: readonly string[],
    resolved: boolean,
  ): boolean => {
    const workspaceBarrier = unresolvedWorkspaceQueues.get(projectId);
    if (
      workspaceBarrier !== undefined &&
      workspaceBarrier !== activeReplay.tail
    ) {
      return false;
    }
    if (!resolved) {
      const activeSet = workspaceActiveQueues.get(projectId);
      if (
        !activeSet ||
        activeSet.size !== 1 ||
        !activeSet.has(activeReplay.tail)
      ) {
        return false;
      }
    }
    for (const replayKey of activeReplay.keys) {
      if (writeQueues.get(replayKey) !== activeReplay.tail) {
        return false;
      }
    }
    for (const key of keys) {
      const tail = writeQueues.get(key);
      if (tail !== undefined && tail !== activeReplay.tail) {
        return false;
      }
    }
    return true;
  };

  /** Snapshot of the distinct in-flight writes and replays under `keys`. */
  const inFlightWritesUnder = (keys: readonly string[]): Promise<unknown>[] => {
    const targets = new Set<Promise<unknown>>();
    for (const key of keys) {
      for (const promise of inFlightWrites.get(key) ?? []) {
        targets.add(promise);
      }
    }
    return Array.from(targets);
  };

  const trackWrite = (
    keys: readonly string[],
    promise: Promise<unknown>,
  ): void => {
    addToKeyedSets(inFlightWrites, keys, promise);
    const cleanup = (): void => {
      removeFromKeyedSets(inFlightWrites, keys, promise);
    };
    void promise.then(cleanup, cleanup);
  };

  const detachListeners = (): void => {
    const stops = stopRecoveryListeners;
    stopRecoveryListeners = null;
    for (const stop of stops ?? []) {
      stop();
    }
  };

  const triggerRecoveryDrain = (): void => {
    if (draining !== null) {
      recoveryTriggeredWhileDraining = true;
      return;
    }
    void drainPendingInitializations();
  };

  const drainIfPending = (): void => {
    if (pendingInitializations.size > 0) {
      triggerRecoveryDrain();
    }
  };

  const ensureRecoveryListeners = (): void => {
    if (stopRecoveryListeners !== null) return;
    stopRecoveryListeners = [];
    stopRecoveryListeners.push(
      onElectronDaemonLeaseActive(() => {
        leaseActiveGeneration += 1;
        if (pendingInitializations.size === 0) return;
        if (draining !== null) {
          if (pendingAddedDuringDrain) {
            pendingAddedDuringDrain = false;
            recoveryTriggeredWhileDraining = true;
          }
          return;
        }
        void drainPendingInitializations();
      }),
    );
    stopRecoveryListeners.push(
      onDaemonPanelLayoutOwnerAdopted(drainIfPending),
      onDaemonMutationFenceReady(drainIfPending),
    );
    stopRecoveryListeners.push(
      onElectronDaemonConnectionsDisposed(() => {
        // Clear in-memory state on teardown while preserving the durable
        // creation-time outbox file on disk so a restart or fresh store replays
        // any uncommitted creation-time seeds.
        pendingInitializations.clear();
        retiredKeys.clear();
        disposalGeneration += 1;
        hydratedDataDir = null;
        hydratingDataDir = null;
        hydratePromise = null;
        detachListeners();
      }),
    );
  };

  const queuePendingInitialization = (
    key: string,
    entry: PendingModeInitialization,
  ): Promise<void> => {
    if (cleanupHolds.has(key)) return Promise.resolve();
    retiredKeys.delete(key);
    let mutated = false;
    if (!pendingInitializations.has(key)) {
      if (pendingInitializations.size >= MAX_PENDING_INITIALIZATIONS) {
        const oldestKey = pendingInitializations.keys().next().value;
        if (oldestKey !== undefined) {
          pendingInitializations.delete(oldestKey);
        }
      }
      pendingInitializations.set(key, entry);
      mutated = true;
      if (draining !== null) {
        pendingAddedDuringDrain = true;
      }
    }
    ensureRecoveryListeners();
    return mutated && !entry.ephemeralOnly
      ? persistOutbox()
      : Promise.resolve();
  };

  const replayPendingInQueue = (
    key: string,
    entry: PendingModeInitialization,
  ): Promise<WorkspaceLayoutMode | null> => {
    const { projectId, worktreeId, mode } = entry;
    const replayKeys = (): string[] => [
      ...new Set([key, ...relatedModeKeys(projectId, worktreeId)]),
    ];
    const isQueuedEntry = (): boolean =>
      pendingInitializations.get(key) === entry;
    const currentKeys = replayKeys();
    const run = (async (): Promise<WorkspaceLayoutMode | null> => {
      // One checkpoint, run at three stages with freshly resolved keys:
      // 0 = on entry, 1 = after the registry creation-identity lookup (code
      // and Cowork workspaces only), 2 = right before the daemon dispatch.
      let keys = currentKeys;
      let live!: TargetCreatedAtLookup;
      for (let stage = 0; ; ) {
        if (hasCleanupHold(keys) || entry.cancelled) {
          if (isQueuedEntry()) {
            deletePendingInitializations(keys);
            if (!entry.ephemeralOnly) {
              await persistOutbox();
            }
          }
          throw modeCleanupHeldError();
        }
        if (hasSuspendedHold(keys)) {
          throw modeSuspensionHeldError();
        }
        if (!isQueuedEntry()) {
          const persisted = await loadWorktreeModeInDaemon(
            projectId,
            worktreeId,
          );
          return persisted ?? mode;
        }
        if (stage === 2) break;
        if (stage === 0 && !isRegistryFreeModeWorkspace(projectId)) {
          if (
            entry.createdAt === undefined &&
            (!entry.ephemeralOnly || entry.queuedAt === undefined)
          ) {
            deletePendingInitializations(keys);
            await persistOutbox();
            return loadWorktreeModeInDaemon(projectId, worktreeId);
          }
          live = await readTargetCreatedAt(getDataDir(), projectId, worktreeId);
          stage = 1;
        } else {
          if (stage === 1) {
            if (live.status === 'unreadable') {
              throw modeUnavailableError(
                'Could not verify worktree creation identity before replaying layout mode.',
              );
            }
            const identityMismatch = ((): boolean => {
              if (live.status !== 'present') return true;
              if (entry.createdAt !== undefined) {
                return live.createdAt !== entry.createdAt;
              }
              if (!entry.ephemeralOnly || entry.queuedAt === undefined) {
                return true;
              }
              const createdMs = Date.parse(live.createdAt);
              return !Number.isFinite(createdMs) || createdMs > entry.queuedAt;
            })();
            if (identityMismatch) {
              deletePendingInitializations(keys);
              if (!entry.ephemeralOnly) {
                await persistOutbox();
              }
              return loadWorktreeModeInDaemon(projectId, worktreeId);
            }
            if (entry.createdAt === undefined && live.status === 'present') {
              entry.createdAt = live.createdAt;
            }
          }
          stage = 2;
        }
        keys = replayKeys();
      }
      const dispatchKeys = keys;
      const fenceGenAtStart = getDaemonMutationFenceReadyGeneration();
      const ownerGenAtStart = getDaemonPanelLayoutOwnerAdoptedGeneration();
      const leaseGenAtStart = leaseActiveGeneration;
      try {
        const rpc = initializeWorktreeModeInDaemon(projectId, worktreeId, mode);
        trackWrite(dispatchKeys, rpc);
        const result = await rpc;
        if (isQueuedEntry()) {
          deletePendingInitializations(dispatchKeys);
          await persistOutbox();
        }
        notifyReplaySucceeded();
        return result;
      } catch (error) {
        const errorKeys = replayKeys();
        if (
          (!isRetryableUnavailable(error) || hasCleanupHold(errorKeys)) &&
          isQueuedEntry()
        ) {
          deletePendingInitializations(errorKeys);
          await persistOutbox();
        } else if (isQueuedEntry()) {
          const leaseFollowUp =
            leaseActiveGeneration !== leaseGenAtStart &&
            entry.lastLeaseFollowUpGen !== leaseActiveGeneration &&
            (entry.leaseFollowUpCount ?? 0) < MAX_LEASE_FOLLOW_UPS_PER_DRAIN;
          if (leaseFollowUp) {
            entry.lastLeaseFollowUpGen = leaseActiveGeneration;
            entry.leaseFollowUpCount = (entry.leaseFollowUpCount ?? 0) + 1;
          }
          if (
            leaseFollowUp ||
            getDaemonMutationFenceReadyGeneration() !== fenceGenAtStart ||
            getDaemonPanelLayoutOwnerAdoptedGeneration() !== ownerGenAtStart
          ) {
            triggerRecoveryDrain();
          }
        }
        throw error;
      }
    })();
    trackWrite(currentKeys, run);
    return run;
  };

  const runSharedReplay = (
    key: string,
    entry: PendingModeInitialization,
  ): Promise<WorkspaceLayoutMode | null> => {
    const target = resolveModeQueueTarget(entry.projectId, entry.worktreeId);
    const keys = [...new Set([key, ...target.keys])];
    if (hasCleanupHold(keys)) {
      if (pendingInitializations.get(key) === entry) {
        deletePendingInitializations(keys);
        if (!entry.ephemeralOnly) {
          void persistOutbox();
        }
      }
      return Promise.reject(modeCleanupHeldError());
    }
    if (hasSuspendedHold(keys)) {
      return Promise.reject(modeSuspensionHeldError());
    }
    for (const candidateKey of keys) {
      const existing = activeReplays.get(candidateKey);
      if (existing) {
        return existing.promise;
      }
    }
    const { result: run, tail } = enqueueModeQueue(
      entry.projectId,
      keys,
      target.resolved,
      () => replayPendingInQueue(key, entry),
    );
    const activeEntry: ActiveReplayEntry = { promise: run, tail, keys };
    for (const candidateKey of keys) {
      activeReplays.set(candidateKey, activeEntry);
    }
    trackWrite(keys, run);
    const clearActive = (): void => {
      for (const candidateKey of keys) {
        if (activeReplays.get(candidateKey) === activeEntry) {
          activeReplays.delete(candidateKey);
        }
      }
    };
    void run.then(clearActive, clearActive);
    return run;
  };

  const drainPendingInitializations = (): Promise<void> => {
    if (draining !== null) return draining;
    for (const entry of pendingInitializations.values()) {
      entry.leaseFollowUpCount = 0;
    }
    const run = (async (): Promise<void> => {
      do {
        recoveryTriggeredWhileDraining = false;
        pendingAddedDuringDrain = false;
        for (const [key, entry] of Array.from(
          pendingInitializations.entries(),
        )) {
          if (pendingInitializations.get(key) !== entry) continue;
          try {
            await runSharedReplay(key, entry);
          } catch {
            // Retryable unavailable leaves the entry queued for the next
            // external lease activation, late owner adoption, fence readiness,
            // or load(); non-retryable refusals were removed in runSharedReplay.
          }
        }
      } while (
        recoveryTriggeredWhileDraining &&
        pendingInitializations.size > 0
      );
    })();
    draining = run;
    const clearDraining = (): void => {
      if (draining === run) {
        draining = null;
      }
    };
    void run.then(clearDraining, clearDraining);
    return run;
  };

  const cleanupUnverifiedError = (): Error =>
    new Error(
      'Could not verify or prune pending panel-layout mode outbox during cleanup.',
    );

  const cancelPendingInitialization = async (
    projectId: string,
    worktreeId: string,
    options?: { readonly bestEffortOutboxPrune?: boolean },
  ): Promise<void> => {
    const retireAndCancelAttempts = (keys: readonly string[]): void => {
      for (const key of keys) {
        retiredKeys.add(key);
        for (const attempt of activeInitializations.get(key) ?? []) {
          attempt.cancelled = true;
        }
      }
    };
    retireAndCancelAttempts(relatedModeKeys(projectId, worktreeId));
    const hydrated = await ensureHydrated();
    const keys = relatedModeKeys(projectId, worktreeId);
    retireAndCancelAttempts(keys);
    let removedPending = false;
    for (const key of keys) {
      const pending = pendingInitializations.get(key);
      if (pending) {
        pending.cancelled = true;
        pendingInitializations.delete(key);
        removedPending = true;
      }
    }
    const settledTargets = inFlightWritesUnder(keys);
    if (removedPending) {
      await persistOutbox();
    }
    if (settledTargets.length > 0) {
      await Promise.allSettled(settledTargets);
    }
    if (!hydrated && !options?.bestEffortOutboxPrune) {
      throw cleanupUnverifiedError();
    }
  };

  return {
    async load(
      projectId: string,
      worktreeId: string,
    ): Promise<WorkspaceLayoutMode | null> {
      // Default Bot only: its global panel has no per-worktree layout file and
      // must not block on daemon attachment or fail during a daemon outage.
      if (projectId === APP_ADVISOR_PROJECT_ID) {
        return null;
      }
      const { keys, resolved } = resolveModeQueueTarget(projectId, worktreeId);
      for (const candidateKey of keys) {
        const activeReplay = activeReplays.get(candidateKey);
        if (
          activeReplay &&
          isReplayQueueTail(activeReplay, projectId, keys, resolved)
        ) {
          return activeReplay.promise;
        }
      }
      const hasQueuedWork =
        unresolvedWorkspaceQueues.has(projectId) ||
        (!resolved && (workspaceActiveQueues.get(projectId)?.size ?? 0) > 0) ||
        keys.some((key) => writeQueues.has(key));
      if (!hasQueuedWork) {
        for (const candidateKey of keys) {
          const pending = pendingInitializations.get(candidateKey);
          if (pending) {
            return runSharedReplay(candidateKey, pending);
          }
        }
      }
      // Route ordinary reads through the alias-aware mode queue so a load
      // cannot overtake an earlier initialize/save still resolving its daemon
      // session, then hydrate and recheck any pending seed inside the queue.
      return withModeQueue(projectId, keys, resolved, async () => {
        const hydrated = await ensureHydrated();
        const currentKeys = relatedModeKeys(projectId, worktreeId);
        for (const candidateKey of currentKeys) {
          const pending = pendingInitializations.get(candidateKey);
          if (pending) {
            return replayPendingInQueue(candidateKey, pending);
          }
        }
        const persisted = await loadWorktreeModeInDaemon(projectId, worktreeId);
        if (persisted !== null) {
          return persisted;
        }
        if (hasSuspendedHold(relatedModeKeys(projectId, worktreeId))) {
          suspendedNullReadSeen = true;
          throw modeSuspensionHeldError();
        }
        if (!hydrated) {
          throw modeUnavailableError(
            'Could not read the pending layout mode outbox. Try again in a moment.',
          );
        }
        return null;
      });
    },
    async initialize(
      projectId: string,
      worktreeId: string,
      mode: WorkspaceLayoutMode,
    ): Promise<WorkspaceLayoutMode> {
      if (projectId === APP_ADVISOR_PROJECT_ID) {
        return 'advanced';
      }
      ensureRecoveryListeners();
      const { keys, resolved } = resolveModeQueueTarget(projectId, worktreeId);
      if (hasCleanupHold(keys)) {
        throw modeCleanupHeldError();
      }
      const attempt: ActiveInitializationAttempt = { cancelled: false };
      addToKeyedSets(activeInitializations, keys, attempt);

      const run = withModeQueue(projectId, keys, resolved, async () => {
        await ensureHydrated();
        const currentKeys = relatedModeKeys(projectId, worktreeId);
        if (hasCleanupHold(currentKeys) || attempt.cancelled) {
          throw modeCleanupHeldError();
        }
        const fenceGenAtStart = getDaemonMutationFenceReadyGeneration();
        const ownerGenAtStart = getDaemonPanelLayoutOwnerAdoptedGeneration();
        const leaseGenAtStart = leaseActiveGeneration;
        let suspendedAtStart = false;
        try {
          if (hasSuspendedHold(currentKeys)) {
            suspendedAtStart = true;
            throw modeSuspensionHeldError();
          }
          const result = await initializeWorktreeModeInDaemon(
            projectId,
            worktreeId,
            mode,
          );
          const removed = deletePendingInitializations(currentKeys);
          if (removed || hydratedDataDir !== getDataDir()) {
            await persistOutbox();
          }
          return result;
        } catch (error) {
          const errorKeys = relatedModeKeys(projectId, worktreeId);
          if (
            isRetryableUnavailable(error) &&
            !attempt.cancelled &&
            !hasCleanupHold(errorKeys)
          ) {
            const queuedAt = Date.now();
            const targetCreatedAt = await readTargetCreatedAt(
              getDataDir(),
              projectId,
              worktreeId,
            );
            const postLookupKeys = relatedModeKeys(projectId, worktreeId);
            const verifiedSeed: PendingModeInitialization | null =
              targetCreatedAt.status === 'present'
                ? {
                    projectId,
                    worktreeId,
                    mode,
                    createdAt: targetCreatedAt.createdAt,
                  }
                : targetCreatedAt.status === 'none' &&
                    isRegistryFreeModeWorkspace(projectId)
                  ? { projectId, worktreeId, mode }
                  : targetCreatedAt.status === 'unreadable'
                    ? {
                        projectId,
                        worktreeId,
                        mode,
                        ephemeralOnly: true,
                        queuedAt,
                      }
                    : null;
            if (
              verifiedSeed !== null &&
              !attempt.cancelled &&
              !hasCleanupHold(postLookupKeys)
            ) {
              const canonicalKey = modeKey(projectId, worktreeId);
              await queuePendingInitialization(canonicalKey, verifiedSeed);
              if (
                (suspendedAtStart && !hasSuspendedHold(postLookupKeys)) ||
                getDaemonMutationFenceReadyGeneration() !== fenceGenAtStart ||
                getDaemonPanelLayoutOwnerAdoptedGeneration() !==
                  ownerGenAtStart ||
                leaseActiveGeneration !== leaseGenAtStart
              ) {
                triggerRecoveryDrain();
              }
            }
          }
          throw error;
        }
      });
      trackWrite(keys, run);
      try {
        return await run;
      } finally {
        removeFromKeyedSets(activeInitializations, keys, attempt);
      }
    },
    async save(
      projectId: string,
      worktreeId: string,
      mode: WorkspaceLayoutMode,
    ): Promise<void> {
      if (projectId === APP_ADVISOR_PROJECT_ID) {
        return;
      }
      const { keys, resolved } = resolveModeQueueTarget(projectId, worktreeId);
      const initialHoldError = writeHoldError(keys);
      if (initialHoldError !== null) {
        throw initialHoldError;
      }
      const run = withModeQueue(projectId, keys, resolved, async () => {
        await ensureHydrated();
        const currentKeys = relatedModeKeys(projectId, worktreeId);
        const queuedHoldError = writeHoldError(currentKeys);
        if (queuedHoldError !== null) {
          throw queuedHoldError;
        }
        await saveWorktreeModeInDaemon(projectId, worktreeId, mode);
        const removed = deletePendingInitializations(currentKeys);
        if (removed || hydratedDataDir !== getDataDir()) {
          await persistOutbox();
        }
      });
      trackWrite(keys, run);
      await run;
    },
    async holdForCleanup(
      projectId: string,
      worktreeId: string,
      options?: { readonly bestEffortOutboxPrune?: boolean },
    ): Promise<() => void> {
      const keys = relatedModeKeys(projectId, worktreeId);
      adjustHoldCounts(cleanupHolds, keys, 1);
      let released = false;
      const release = (): void => {
        if (released) return;
        released = true;
        adjustHoldCounts(cleanupHolds, keys, -1);
      };
      try {
        await cancelPendingInitialization(projectId, worktreeId, options);
        return release;
      } catch (error) {
        release();
        throw error;
      }
    },
    async suspendForCleanup(
      projectId: string,
      worktreeId: string,
    ): Promise<{
      readonly commitDiscard: () => Promise<void>;
      readonly release: () => void;
    }> {
      const keys = relatedModeKeys(projectId, worktreeId);
      adjustHoldCounts(suspendedHolds, keys, 1);
      let state: 'suspended' | 'committed' | 'released' = 'suspended';
      const release = (): void => {
        if (state === 'released') return;
        const wasCommitted = state === 'committed';
        state = 'released';
        adjustHoldCounts(
          wasCommitted ? cleanupHolds : suspendedHolds,
          keys,
          -1,
        );
        if (!wasCommitted) {
          drainIfPending();
          if (suspendedNullReadSeen) {
            suspendedNullReadSeen = false;
            notifyReplaySucceeded();
          }
        }
      };
      try {
        const hydrated = await ensureHydrated();
        const drainKeys = Array.from(
          new Set([...keys, ...relatedModeKeys(projectId, worktreeId)]),
        );
        const settledTargets = inFlightWritesUnder(drainKeys);
        if (settledTargets.length > 0) {
          await Promise.allSettled(settledTargets);
        }
        if (!hydrated) {
          throw cleanupUnverifiedError();
        }
        return {
          commitDiscard: async (): Promise<void> => {
            if (state !== 'suspended') return;
            adjustHoldCounts(cleanupHolds, keys, 1);
            adjustHoldCounts(suspendedHolds, keys, -1);
            state = 'committed';
            await cancelPendingInitialization(projectId, worktreeId, {
              bestEffortOutboxPrune: true,
            });
          },
          release,
        };
      } catch (error) {
        release();
        throw error;
      }
    },
    cancelPendingInitialization,
    onPendingReplaySucceeded(listener: () => void): () => void {
      replaySucceededListeners.add(listener);
      void ensureHydrated()
        .then(drainIfPending)
        .catch(() => undefined);
      return (): void => {
        replaySucceededListeners.delete(listener);
      };
    },
    resetForTests(options?: { readonly preserveDiskOutbox?: boolean }): void {
      pendingInitializations.clear();
      activeReplays.clear();
      inFlightWrites.clear();
      // Cancel initialize() calls still waiting on the queue or hydration so
      // they stop before contacting the daemon instead of running into the
      // next test's session.
      for (const attempts of activeInitializations.values()) {
        for (const attempt of attempts) attempt.cancelled = true;
      }
      activeInitializations.clear();
      writeQueues.clear();
      unresolvedWorkspaceQueues.clear();
      workspaceActiveQueues.clear();
      cleanupHolds.clear();
      suspendedHolds.clear();
      replaySucceededListeners.clear();
      suspendedNullReadSeen = false;
      retiredKeys.clear();
      recoveryTriggeredWhileDraining = false;
      pendingAddedDuringDrain = false;
      const dataDir = getDataDir();
      outboxDataDir = null;
      hydratedDataDir = null;
      hydratingDataDir = null;
      hydratePromise = null;
      disposalGeneration += 1;
      readModeOutboxRaw = defaultReadModeOutboxRaw;
      readTargetCreatedAt = defaultReadTargetCreatedAt;
      detachListeners();
      if (!options?.preserveDiskOutbox) {
        void withDiskQueue(() => writeOutboxSnapshotOnDisk(dataDir, []));
      }
    },
  };
}

export const panelLayoutModePersistenceStore =
  createPanelLayoutModePersistenceStore();
