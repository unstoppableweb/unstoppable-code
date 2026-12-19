import { randomUUID } from 'node:crypto';
import {
  lstat,
  mkdir,
  readFile,
  rename as fsRename,
  unlink,
  writeFile,
} from 'node:fs/promises';
import { join } from 'node:path';
import {
  CORE_PULL_REQUEST_WATCH_LEDGER_INSTRUCTION_DEFINITIONS,
  CORE_PULL_REQUEST_WATCH_LEDGER_QUERY_DEFINITIONS,
  type CorePullRequestWatchLedgerEntry,
  type CorePullRequestWatchLedgerOutcome,
} from '@canopy/protocol/canopy-core';
import {
  defineRuntimeModule,
  type RuntimeModule,
} from '../../kernel/runtime-profile-graph';
import {
  CanopyOperationError,
  canopyCancelledError,
} from '../../runtime/errors';
import { isDesktopPeerCaller } from '../../runtime/dispatch-tag-scope';
import {
  assertStorageWriteAllowed,
  STORAGE_OWNERSHIP,
  type StorageOwnershipRow,
} from '../../storage';
import {
  renameReplacing,
  type RenameReplacingOptions,
} from '../rename-replacing';
import {
  unlistedWorktreeIds,
  worktreeRowFor,
  worktreeSavedReferences,
} from '../w5/worktree-storage-keys';

/*
 * The pull request watcher's refresh ledger (`github_refresh_ledger`,
 * CAN-9912), owned by core-daemon: its only reader and writer. One entry per
 * worktree records when the poller last tried, last succeeded and should
 * next look at GitHub. The ledger is advisory: a missing or damaged file
 * reads as empty and the poller falls back to its steady interval.
 */

export const GITHUB_REFRESH_LEDGER_FILE_NAME = 'github-refresh-ledger.json';

const LEDGER_VERSION = 1;
const MAX_LEDGER_ENTRIES = 2_000;
const FAILURE_BACKOFF_BASE_MS = 2_000;
const FAILURE_BACKOFF_MAX_MS = 20_000;

type Entry = CorePullRequestWatchLedgerEntry;

export interface RefreshLedgerTarget {
  readonly projectId: string;
  readonly worktreeId: string;
  readonly createdAt?: string;
}

export interface RefreshLedgerStore {
  read(target: RefreshLedgerTarget): Promise<Entry | null>;
  /**
   * With `options.stands`, the write is decided when its turn comes and
   * rechecked before each rename attempt: once it falls nothing is written
   * and the stored entry answers unchanged. A guard that falls while an
   * admitted rename is in flight restores the prior entry before the next
   * read or write.
   */
  record(
    target: RefreshLedgerTarget,
    outcome: CorePullRequestWatchLedgerOutcome,
    options?: { readonly stands?: () => boolean },
  ): Promise<Entry>;
  remove(projectId: string, worktreeId: string): Promise<boolean>;
}

export interface RefreshLedgerStoreOptions {
  readonly dataRoot: string;
  /** The compiled rows by default; writes refuse unless they name the daemon. */
  readonly ownership?: readonly StorageOwnershipRow[];
  /** The host operating system, for Windows rename retries. */
  readonly platform: string | null;
  /** Rename and backoff seams for tests; default to `node:fs` and timers. */
  readonly rename?: RenameReplacingOptions['rename'];
  readonly sleep?: RenameReplacingOptions['sleep'];
}

/** A `beforeRename` recheck refused a rename attempt; nothing was replaced. */
class RemovalRecheckRefused extends Error {}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function timestamp(value: unknown): string | undefined {
  return typeof value === 'string' &&
    value.length <= 64 &&
    Number.isFinite(Date.parse(value))
    ? value
    : undefined;
}

function parseEntry(value: unknown): Entry | null {
  if (!isRecord(value)) return null;
  const failures = value.consecutiveFailures;
  const entry: Record<string, unknown> = {};
  if (
    typeof value.createdAt === 'string' &&
    value.createdAt.length > 0 &&
    value.createdAt.length <= 128
  )
    entry.createdAt = value.createdAt;
  for (const key of [
    'lastAttemptAt',
    'lastSuccessAt',
    'dataUpdatedAt',
    'nextDueAt',
    'lastFailureAt',
    'retryAfterAt',
  ] as const) {
    const at = timestamp(value[key]);
    if (at) entry[key] = at;
  }
  entry.consecutiveFailures =
    typeof failures === 'number' &&
    Number.isSafeInteger(failures) &&
    failures >= 0 &&
    failures <= 1_000_000
      ? failures
      : 0;
  return entry as unknown as Entry;
}

function parseLedger(text: string): Record<string, Entry> {
  const entries: Record<string, Entry> = {};
  const parsed: unknown = JSON.parse(text);
  if (!isRecord(parsed) || parsed.version !== LEDGER_VERSION) return entries;
  if (!isRecord(parsed.entries)) return entries;
  for (const [key, raw] of Object.entries(parsed.entries)) {
    const entry = parseEntry(raw);
    if (entry) entries[key] = entry;
  }
  return entries;
}

/** Keeps the newest entries by last attempt (or success). */
function pruneEntries(entries: Record<string, Entry>): void {
  const keys = Object.keys(entries);
  if (keys.length <= MAX_LEDGER_ENTRIES) return;
  const at = (key: string): number =>
    Date.parse(
      entries[key]?.lastAttemptAt ?? entries[key]?.lastSuccessAt ?? '',
    ) || 0;
  keys
    .sort((left, right) => at(left) - at(right))
    .slice(0, keys.length - MAX_LEDGER_ENTRIES)
    .forEach((key) => delete entries[key]);
}

function ledgerKey(projectId: string, worktreeId: string): string {
  return `${projectId}/${worktreeId}`;
}

/** The stored key for a worktree, in any saved form of its id. */
function findKey(
  entries: Record<string, Entry>,
  projectId: string,
  worktreeId: string,
): string | undefined {
  return savedKeys(entries, projectId, worktreeId)[0];
}

/**
 * Every stored key for a worktree, in the order of its saved forms, for read
 * and record. A legacy key that is another listed worktree's own ID names
 * that worktree's entry.
 */
function savedKeys(
  entries: Record<string, Entry>,
  projectId: string,
  worktreeId: string,
): string[] {
  return worktreeSavedReferences(projectId, worktreeId)
    .map((saved) => ({ saved, key: ledgerKey(projectId, saved) }))
    .filter(
      ({ saved, key }) =>
        entries[key] !== undefined &&
        (saved === worktreeId || !worktreeRowFor(projectId, saved)),
    )
    .map(({ key }) => key);
}

/**
 * Saved worktree references eligible for removal: checked together against a
 * single fresh, fully decoded `worktrees.json` snapshot. Any `/` segment is
 * refused so a removal can never cross the `${projectId}/${worktreeId}` key
 * boundary into another workspace.
 */
function removableSavedReferences(
  entries: Record<string, Entry>,
  projectId: string,
  worktreeId: string,
): readonly string[] {
  if (projectId.includes('/')) return [];
  const present = worktreeSavedReferences(projectId, worktreeId).filter(
    (saved) =>
      !saved.includes('/') &&
      entries[ledgerKey(projectId, saved)] !== undefined,
  );
  return present.length === 0 ? [] : unlistedWorktreeIds(projectId, present);
}

function iso(ms: number): string {
  return new Date(ms).toISOString();
}

/** The entry after one poll outcome; a failure backs off exponentially. */
export function applyRefreshOutcome(
  entry: Entry,
  outcome: CorePullRequestWatchLedgerOutcome,
): Entry {
  if (outcome.kind === 'attempt')
    return { ...entry, lastAttemptAt: iso(outcome.at) };
  if (outcome.kind === 'success') {
    const rest: Entry = { ...entry };
    delete rest.lastFailureAt;
    delete rest.retryAfterAt;
    return {
      ...rest,
      lastAttemptAt: entry.lastAttemptAt ?? iso(outcome.at),
      lastSuccessAt: iso(outcome.at),
      dataUpdatedAt:
        outcome.dataChanged || !entry.dataUpdatedAt
          ? iso(outcome.at)
          : entry.dataUpdatedAt,
      nextDueAt: iso(outcome.nextDueAt),
      consecutiveFailures: 0,
    };
  }
  const consecutiveFailures = entry.consecutiveFailures + 1;
  const backoffMs = Math.min(
    FAILURE_BACKOFF_BASE_MS * 2 ** (consecutiveFailures - 1),
    FAILURE_BACKOFF_MAX_MS,
  );
  return {
    ...entry,
    lastAttemptAt: entry.lastAttemptAt ?? iso(outcome.at),
    lastFailureAt: iso(outcome.at),
    retryAfterAt: iso(outcome.at + backoffMs),
    consecutiveFailures,
  };
}

export function createRefreshLedgerStore(
  options: RefreshLedgerStoreOptions,
): RefreshLedgerStore {
  const rows = options.ownership ?? STORAGE_OWNERSHIP;
  const file = join(options.dataRoot, GITHUB_REFRESH_LEDGER_FILE_NAME);
  let loaded: Record<string, Entry> | null = null;
  let queue: Promise<unknown> = Promise.resolve();

  // The daemon is the only writer, so the file is read once per process.
  const load = async (): Promise<Record<string, Entry>> => {
    if (loaded) return loaded;
    try {
      const info = await lstat(file);
      loaded = info.isFile() ? parseLedger(await readFile(file, 'utf8')) : {};
    } catch {
      // A missing or corrupt advisory ledger is a cold-cache miss.
      loaded = {};
    }
    return loaded;
  };

  // Reads and writes run one at a time, so retiring a worktree never loses
  // a neighbor's record.
  const serial = <T>(run: () => Promise<T>): Promise<T> => {
    const next = queue.then(run, run);
    queue = next.catch(() => undefined);
    return next;
  };

  const persist = async (
    entries: Record<string, Entry>,
    persistOptions: {
      readonly prune: boolean;
      readonly beforeRename?: () => boolean;
    },
  ): Promise<boolean> => {
    assertStorageWriteAllowed('github_refresh_ledger', 'daemon', rows);
    try {
      if (!(await lstat(file)).isFile())
        throw new Error('Refusing to replace a ledger that is not a file.');
    } catch (error) {
      if (!isRecord(error) || error.code !== 'ENOENT') throw error;
    }
    if (persistOptions.prune) pruneEntries(entries);
    await mkdir(options.dataRoot, { recursive: true });
    const temp = join(
      options.dataRoot,
      `.${GITHUB_REFRESH_LEDGER_FILE_NAME}.${randomUUID()}.tmp`,
    );
    try {
      await writeFile(
        temp,
        `${JSON.stringify({ version: LEDGER_VERSION, entries }, null, 2)}\n`,
        { encoding: 'utf8', mode: 0o600 },
      );
      const { beforeRename } = persistOptions;
      const rename = options.rename ?? fsRename;
      // The guard runs before every attempt, Windows sharing-violation
      // retries included, so a worktree restored during backoff still wins.
      await renameReplacing(temp, file, {
        platform: options.platform,
        ...(options.sleep && { sleep: options.sleep }),
        rename: async (from, to) => {
          if (beforeRename && !beforeRename())
            throw new RemovalRecheckRefused();
          await rename(from, to);
        },
      });
      return true;
    } catch (error) {
      await unlink(temp).catch(() => undefined);
      if (error instanceof RemovalRecheckRefused) return false;
      throw error;
    }
  };

  return {
    read: (target) =>
      serial(async () => {
        const entries = await load();
        const key = findKey(entries, target.projectId, target.worktreeId);
        const entry = key ? entries[key] : undefined;
        if (
          !entry ||
          (target.createdAt &&
            entry.createdAt &&
            entry.createdAt !== target.createdAt)
        )
          return null;
        return { ...entry };
      }),
    record: (target, outcome, recordOptions) =>
      serial(async () => {
        const stands = recordOptions?.stands;
        const entries = await load();
        const found = findKey(entries, target.projectId, target.worktreeId);
        // A found key keeps its saved form.
        const key = found ?? ledgerKey(target.projectId, target.worktreeId);
        const stored = found ? entries[found] : undefined;
        const current: Entry =
          stored &&
          (!target.createdAt ||
            !stored.createdAt ||
            stored.createdAt === target.createdAt)
            ? stored
            : { consecutiveFailures: 0 };
        const next = applyRefreshOutcome(
          {
            ...current,
            ...(target.createdAt ? { createdAt: target.createdAt } : {}),
          },
          outcome,
        );
        // A queued outcome whose read no longer stands is never written:
        // hydration would restore it under whatever identity is current.
        if (stands && !stands()) return { ...current };
        const updated = { ...entries, [key]: next };
        const committed = await persist(updated, {
          prune: true,
          ...(stands && { beforeRename: stands }),
        });
        if (!committed) return { ...current };
        if (stands && !stands()) {
          // The read fell while its admitted rename was in flight. Restore
          // the prior entry before any later read or write takes its turn:
          // in memory first, which every hydration in this process reads,
          // then on disk for the next process. The restore is best effort;
          // the ledger is advisory and a stale disk entry is only cadence.
          // The pre-write map, untouched by the candidate's pruning, so a
          // discarded insert into a full ledger evicts no other entry.
          const restored = { ...entries };
          loaded = restored;
          await persist({ ...restored }, { prune: false }).catch(
            () => undefined,
          );
          return { ...current };
        }
        loaded = updated;
        return { ...next };
      }),
    remove: (projectId, worktreeId) =>
      serial(async () => {
        const entries = await load();
        // Every saved form goes only when a fresh, complete W5 list confirms
        // no live worktree owns it; re-checked right before the atomic rename.
        const removable = removableSavedReferences(
          entries,
          projectId,
          worktreeId,
        );
        if (removable.length === 0) return false;
        const rest = { ...entries };
        for (const saved of removable) delete rest[ledgerKey(projectId, saved)];
        const committed = await persist(rest, {
          prune: false,
          beforeRename: () =>
            unlistedWorktreeIds(projectId, removable).length ===
            removable.length,
        });
        if (!committed) return false;
        loaded = rest;
        return true;
      }),
  };
}

/** The operations the module serves, for the daemon's composition. */
export const CORE_PULL_REQUEST_WATCH_LEDGER_OPERATIONS: readonly string[] = [
  ...Object.keys(CORE_PULL_REQUEST_WATCH_LEDGER_QUERY_DEFINITIONS),
  ...Object.keys(CORE_PULL_REQUEST_WATCH_LEDGER_INSTRUCTION_DEFINITIONS),
];

function refuseUnlessDesktopPeer(
  caller: Parameters<typeof isDesktopPeerCaller>[0],
): void {
  if (!isDesktopPeerCaller(caller))
    throw new CanopyOperationError({
      kind: 'permission_denied',
      message:
        'Only the launching desktop reads or records its PR watch ledger.',
      retry: { kind: 'never' },
    });
}

function unavailable(cause: unknown): CanopyOperationError {
  return new CanopyOperationError(
    {
      kind: 'unavailable',
      code: 'core.pullRequest.watchLedger.unavailable',
      message: 'The PR watch ledger could not be written.',
      retry: { kind: 'same_request' },
    },
    cause,
  );
}

/** `core.pullRequest.watchLedger.*` for the launching desktop's proven peer. */
export function createCorePullRequestWatchLedgerModule(
  store: RefreshLedgerStore,
): RuntimeModule {
  return defineRuntimeModule({
    name: 'core.pullRequest.watchLedger',
    plane: 'core',
    definitions: {
      queries: CORE_PULL_REQUEST_WATCH_LEDGER_QUERY_DEFINITIONS,
      instructions: CORE_PULL_REQUEST_WATCH_LEDGER_INSTRUCTION_DEFINITIONS,
      streams: {},
    },
    handlers: {
      queries: {
        'core.pullRequest.watchLedger.read': async (params, context) => {
          refuseUnlessDesktopPeer(context.caller);
          if (context.signal.aborted) throw canopyCancelledError();
          return { entry: await store.read(params) };
        },
      },
      instructions: {
        'core.pullRequest.watchLedger.record': async (params, context) => {
          refuseUnlessDesktopPeer(context.caller);
          // The write is one atomic rename: an ended call never starts it,
          // and a started one finishes whole.
          if (context.signal.aborted) throw canopyCancelledError();
          try {
            return { entry: await store.record(params, params.outcome) };
          } catch (error) {
            throw unavailable(error);
          }
        },
        'core.pullRequest.watchLedger.remove': async (params, context) => {
          refuseUnlessDesktopPeer(context.caller);
          if (context.signal.aborted) throw canopyCancelledError();
          try {
            return {
              removed: await store.remove(params.projectId, params.worktreeId),
            };
          } catch (error) {
            throw unavailable(error);
          }
        },
      },
      streams: {},
    },
  });
}
