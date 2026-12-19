import {
  readWorktreeList,
  type WorkspaceWorktreeReadRowWithIdentity,
  type WorktreeListVersion,
} from '../workspace/read-formats';
import type { WorktreeReplicaState } from '@canopy/protocol/worktree-replica';
import type { W5Resource } from './commit-log';
import {
  isJsonObject,
  w5UnreadableMessage,
  withUnknownFields,
  type W5FileStore,
} from './file-store';
import { withW5RepositoryLock } from './repository-locks';
import { diffW5Rows, equalW5Contents } from './revision-diff';
import type { W5StorageTarget } from './storage-target';
import {
  readWorktreeRowIdentity,
  worktreeRowUuid,
  type WorktreeRowIdentity,
} from './worktree-identity';
import { worktreeSavedReferencesOfRow } from './worktree-storage-keys';
import {
  parseWorktreeReplica,
  serializeWorktreeReplica,
} from './worktree-replica-codec';
import {
  recordLocalWorktreeReplica,
  type LocalReplicaContext,
} from './worktree-replica-record';

/** The list row fields the repository itself reads and writes. */
export interface W5WorktreeListRow {
  uuid: string;
  displayName: string;
  storageKey?: string;
  branchName: string;
  createdAt: string;
  restoredFromFilesOnlyArchiveId?: string;
  includedRepoIds?: readonly string[];
  /** Authority-owned local replicas; absent input is a legacy never-recorded row. */
  replica?: WorktreeReplicaState;
}

/** A row this version reads, with its replica decoded. */
export type W5WorktreeListReadRow = WorkspaceWorktreeReadRowWithIdentity & {
  replica: WorktreeReplicaState;
};

/** One read of a workspace's `worktrees.json`. */
export type WorktreeListRead<
  Row extends W5WorktreeListRow = W5WorktreeListRow,
> =
  | { authority: 'absent' }
  | { authority: 'unreadable'; error?: Error }
  | {
      authority: 'ok';
      /** The rows this version can read, in file order. */
      worktrees: Row[];
      /**
       * False when rows it cannot read were left out, so the rows read do
       * not prove that a worktree is absent.
       */
      complete: boolean;
      /** IDs of the rows left out that name one. */
      unreadableRowIds: string[];
      document: Record<string, unknown>;
      version: WorktreeListVersion;
      raw: string;
    };

/**
 * The single reader and writer of `<data>/workspaces/{id}/worktrees.json`
 * (CAN-3803). It owns the file, not its policy: the host writer keeps the
 * per-workspace lock, stale-snapshot filtering, sidebar-group reconciliation
 * and post-commit invalidation around it.
 *
 * It reads list files of version 1 and 2 and writes version 2.
 * {@link replace} keeps what this version cannot read: unknown fields of the
 * file and of each row it keeps (matched by UUID; a version 1 row by its
 * normalized UUID), and unreadable rows, which stay after the rows written. A
 * known field a row leaves out is cleared, except a committed `storageKey`,
 * which never changes. It never replaces an unreadable list.
 */
export interface WorktreeListRepository<
  Row extends W5WorktreeListRow = W5WorktreeListRow,
> {
  read(
    workspaceId: string,
    signal?: AbortSignal,
  ): Promise<WorktreeListRead<Row>>;
  remove(workspaceId: string): Promise<void>;
  /**
   * Replaces the list with `worktrees`, given the read made under the same
   * host lock, and returns the contents written.
   */
  replace(
    workspaceId: string,
    worktrees: readonly Row[],
    previous: WorktreeListRead<Row>,
  ): Promise<string>;
}

/** Projects a row this version reads into the host's row type. */
export type W5WorktreeListRowProjection<Row extends W5WorktreeListRow> = (
  row: W5WorktreeListReadRow,
) => Row;

export interface WorktreeListRepositoryDeps<Row extends W5WorktreeListRow> {
  store: W5FileStore;
  filePath: (workspaceId: string) => string;
  storage: W5StorageTarget;
  /** Row fields this version reads. */
  knownRowFields: ReadonlySet<string>;
  readRow: W5WorktreeListRowProjection<Row>;
  /** Trusted host context, resolved only on a write that needs initial identity. */
  localReplicaContext?: (
    workspaceId: string,
  ) => Promise<LocalReplicaContext | undefined>;
}

export class WorktreeRegistryUnreadableError extends Error {
  // `declare`: only some programs' libs (via type-fest) give Error a `cause`.
  declare readonly cause?: unknown;
  constructor(cause?: unknown) {
    super(w5UnreadableMessage('Worktree registry is unreadable', cause));
    this.name = 'WorktreeRegistryUnreadableError';
    if (cause !== undefined)
      Object.defineProperty(this, 'cause', {
        value: cause,
        writable: true,
        configurable: true,
      });
  }
}

const LIST_FILE_KEYS: ReadonlySet<string> = new Set(['version', 'worktrees']);

/** A worktree list row's revision key: the UUID it names. */
function worktreeRevisionKey(
  workspaceId: string,
): (row: Record<string, unknown>) => unknown {
  return (row) => worktreeRowUuid(workspaceId, row) ?? row.id;
}

export function parseWorktreeList<Row extends W5WorktreeListRow>(
  raw: string,
  workspaceId: string,
  readRow: W5WorktreeListRowProjection<Row>,
): WorktreeListRead<Row> {
  const read = readWorktreeList({ state: 'present', raw }, workspaceId);
  if (read.authority !== 'ok') return read;
  return {
    ...read,
    worktrees: read.worktrees.map((row) =>
      readRow({
        ...row,
        replica: parseWorktreeReplica(
          row.replica,
          workspaceId,
          row.uuid,
          worktreeSavedReferencesOfRow(row),
        ),
      }),
    ),
    raw,
  };
}

export function createWorktreeListRepository<Row extends W5WorktreeListRow>(
  deps: WorktreeListRepositoryDeps<Row>,
): WorktreeListRepository<Row> {
  // A version 1 row's `id` is its name; rewritten rows never carry it.
  const knownRowFields = new Set([
    ...deps.knownRowFields,
    'id',
    'uuid',
    'displayName',
    'storageKey',
  ]);
  return {
    async remove(workspaceId): Promise<void> {
      await withW5RepositoryLock(
        { kind: 'list', path: deps.filePath(workspaceId) },
        async () => {
          const path = deps.filePath(workspaceId);
          const read = await deps.store.read(path);
          if (read.state === 'unreadable')
            throw new WorktreeRegistryUnreadableError(read.error);
          if (read.state === 'absent') return;
          let old: unknown;
          let parsed = true;
          try {
            old = JSON.parse(read.raw);
          } catch {
            parsed = false;
          }
          const diff = diffW5Rows(
            isJsonObject(old) ? old.worktrees : undefined,
            undefined,
            false,
            worktreeRevisionKey(workspaceId),
          );
          await deps.store.remove(path, deps.storage, {
            operation: 'w5.worktree_list.remove',
            advance: [
              ...(!parsed || diff.collectionChanged
                ? [{ kind: 'worktrees', workspaceId } as const]
                : []),
              ...diff.changedIds.map(
                (worktreeId): W5Resource => ({
                  kind: 'worktree',
                  workspaceId,
                  worktreeId,
                }),
              ),
            ],
            previousRaw: read.raw,
          });
        },
        { join: true },
      );
    },
    async read(
      workspaceId: string,
      signal?: AbortSignal,
    ): Promise<WorktreeListRead<Row>> {
      const read = await deps.store.read(deps.filePath(workspaceId), signal);
      if (read.state === 'present')
        return parseWorktreeList(read.raw, workspaceId, deps.readRow);
      return read.state === 'unreadable'
        ? {
            authority: read.state,
            ...(read.error ? { error: read.error } : {}),
          }
        : { authority: read.state };
    },
    async replace(
      workspaceId: string,
      worktrees: readonly Row[],
      previous: WorktreeListRead<Row>,
    ): Promise<string> {
      return withW5RepositoryLock(
        { kind: 'list', path: deps.filePath(workspaceId) },
        async (): Promise<string> => {
          // Rewriting from a list that could not be read would drop every row.
          if (previous.authority === 'unreadable') {
            throw new WorktreeRegistryUnreadableError(previous.error);
          }
          const document =
            previous.authority === 'ok' ? previous.document : undefined;
          const previousRows: unknown[] = Array.isArray(document?.worktrees)
            ? document.worktrees
            : [];
          const previousVersion: WorktreeListVersion =
            previous.authority === 'ok' ? previous.version : 2;
          // Every previous row whose identity reads, readable or not, keeps
          // that identity in version 2; a row whose identity cannot be read
          // stays raw and fences the UUID it names.
          const previousIdentities = previousRows.map(
            (row): WorktreeRowIdentity | null =>
              isJsonObject(row)
                ? readWorktreeRowIdentity(workspaceId, previousVersion, row)
                : null,
          );
          const uuidCounts = new Map<string, number>();
          for (const identity of previousIdentities)
            if (identity)
              uuidCounts.set(
                identity.uuid,
                (uuidCounts.get(identity.uuid) ?? 0) + 1,
              );
          const committed = new Map<
            string,
            { raw: Record<string, unknown>; identity: WorktreeRowIdentity }
          >();
          const fencedUuids = new Set<string>();
          previousRows.forEach((row, index) => {
            const identity = previousIdentities[index];
            if (!isJsonObject(row)) return;
            if (!identity) {
              const uuid = worktreeRowUuid(workspaceId, row);
              if (uuid !== undefined) fencedUuids.add(uuid);
              return;
            }
            // Rows sharing one UUID cannot be addressed, so none is replaced.
            if (uuidCounts.get(identity.uuid) !== 1)
              fencedUuids.add(identity.uuid);
            else committed.set(identity.uuid, { raw: row, identity });
          });
          // A fenced UUID has no committed row: its rows are kept, not replaced.
          for (const uuid of fencedUuids) committed.delete(uuid);
          const writableWorktrees = worktrees.filter(
            (worktree) => !fencedUuids.has(worktree.uuid),
          );
          const writtenUuids = new Set(
            writableWorktrees.map((worktree) => worktree.uuid),
          );
          const needsIdentity = writableWorktrees.some(
            (worktree) =>
              committed.get(worktree.uuid)?.raw.replica === undefined &&
              (worktree.replica === undefined ||
                worktree.replica.state === 'never-recorded'),
          );
          const context = needsIdentity
            ? await deps.localReplicaContext?.(workspaceId)
            : undefined;
          /** A previous row kept as is, in version 2 form when its identity reads. */
          const retained = (
            row: Record<string, unknown>,
            identity: WorktreeRowIdentity | null,
          ): Record<string, unknown> => {
            if (!identity) return row;
            const kept: Record<string, unknown> = { ...row, ...identity };
            delete kept.id;
            return kept;
          };
          const contents = JSON.stringify(
            withUnknownFields(
              {
                version: 2,
                worktrees: [
                  ...writableWorktrees.map((worktree) => {
                    const previousRow = committed.get(worktree.uuid);
                    const old = previousRow?.raw;
                    // A committed row's name and storage key never change,
                    // including an absent storage key.
                    const written = {
                      ...worktree,
                      ...(previousRow
                        ? { displayName: previousRow.identity.displayName }
                        : {}),
                    };
                    delete written.storageKey;
                    const storageKey = previousRow
                      ? previousRow.identity.storageKey
                      : worktree.storageKey;
                    if (storageKey !== undefined)
                      written.storageKey = storageKey;
                    if (
                      readWorktreeRowIdentity(workspaceId, 2, {
                        uuid: written.uuid,
                        displayName: written.displayName,
                        storageKey: written.storageKey,
                        createdAt: written.createdAt,
                      }) === null
                    )
                      throw new Error('Invalid worktree identity write');
                    const previousReplica = parseWorktreeReplica(
                      old?.replica,
                      workspaceId,
                      worktree.uuid,
                      worktreeSavedReferencesOfRow(written),
                    );
                    const next =
                      old?.replica === undefined &&
                      context &&
                      (worktree.replica === undefined ||
                        worktree.replica.state === 'never-recorded')
                        ? recordLocalWorktreeReplica(
                            workspaceId,
                            worktree,
                            context,
                          )
                        : worktree.replica;
                    const row = withUnknownFields(written, old, knownRowFields);
                    delete row.replica;
                    delete row.id;
                    // Replica identity is authority-owned. Omitted fields and malformed
                    // state survive every compatibility save, including stale ones.
                    const unchanged =
                      previousReplica.state === 'unreadable' ||
                      next === undefined ||
                      next.state !== 'recorded' ||
                      JSON.stringify(next) === JSON.stringify(previousReplica);
                    if (unchanged) {
                      if (old?.replica !== undefined) row.replica = old.replica;
                    } else {
                      if (
                        parseWorktreeReplica(
                          next,
                          workspaceId,
                          worktree.uuid,
                          worktreeSavedReferencesOfRow(written),
                        ).state !== 'recorded'
                      )
                        throw new Error('Invalid worktree replica write');
                      row.replica = serializeWorktreeReplica(
                        next,
                        old?.replica,
                      );
                    }
                    return row;
                  }),
                  // Unreadable previous rows stay after the rows written,
                  // unless a written row with their UUID replaces them.
                  ...previousRows.flatMap((row, index) => {
                    if (!isJsonObject(row)) return [row];
                    const identity = previousIdentities[index];
                    if (
                      identity &&
                      committed.has(identity.uuid) &&
                      typeof row.branchName === 'string'
                    )
                      return [];
                    if (
                      identity &&
                      committed.has(identity.uuid) &&
                      writtenUuids.has(identity.uuid)
                    )
                      return [];
                    return [retained(row, identity)];
                  }),
                ],
              },
              document,
              LIST_FILE_KEYS,
            ),
            null,
            2,
          );
          const previousRaw = previous.authority === 'ok' ? previous.raw : null;
          if (equalW5Contents(previousRaw, contents)) return contents;
          const oldDocument: unknown =
            previousRaw === null ? undefined : JSON.parse(previousRaw);
          const next: unknown = JSON.parse(contents);
          const diff = diffW5Rows(
            isJsonObject(oldDocument) ? oldDocument.worktrees : undefined,
            isJsonObject(next) ? next.worktrees : undefined,
            false,
            worktreeRevisionKey(workspaceId),
          );
          const advance: W5Resource[] = [
            ...(diff.collectionChanged
              ? [{ kind: 'worktrees', workspaceId } as const]
              : []),
            ...diff.changedIds.map(
              (worktreeId): W5Resource => ({
                kind: 'worktree',
                workspaceId,
                worktreeId,
              }),
            ),
          ];
          await deps.store.replace(
            deps.filePath(workspaceId),
            contents,
            deps.storage,
            { operation: 'w5.worktree_list.write', advance, previousRaw },
          );
          return contents;
        },
        { join: true },
      );
    },
  };
}
