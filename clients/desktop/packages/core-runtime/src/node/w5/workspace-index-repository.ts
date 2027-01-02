import {
  readWorkspaceIndex,
  type WorkspaceIndexRead,
  type WorkspaceIndexReadEntry,
} from '../workspace/read-formats';
import type { W5Resource } from './commit-log';
import { afterW5Commit } from './commit-scope';
import {
  isJsonObject,
  W5AuthorityUnreachableError,
  w5NamedUnreadable,
  w5UnreadableMessage,
  withUnknownFields,
  type PersistedFileAuthority,
  type W5FileStore,
  type W5NamedUnreadableError,
} from './file-store';
import { withW5RepositoryLock } from './repository-locks';
import { diffW5Rows, equalW5Contents } from './revision-diff';
import type { W5StorageTarget } from './storage-target';

export type WorkspaceIndexAuthority = PersistedFileAuthority | 'partial';

export interface WorkspaceIndexSnapshot<
  Entry extends WorkspaceIndexReadEntry<string> =
    WorkspaceIndexReadEntry<string>,
> {
  entries: Entry[];
  authority: WorkspaceIndexAuthority;
  unserved?: W5NamedUnreadableError;
  unreadableRowIds?: string[];
}

export interface WorkspaceIndexChange<
  T,
  Entry extends WorkspaceIndexReadEntry<string> =
    WorkspaceIndexReadEntry<string>,
> {
  result: T;
  entries?: Entry[];
}

export interface WorkspaceIndexRepository<
  Entry extends WorkspaceIndexReadEntry<string> =
    WorkspaceIndexReadEntry<string>,
> {
  read(): Promise<WorkspaceIndexSnapshot<Entry>>;
  update<T>(
    change: (
      current: WorkspaceIndexSnapshot<Entry>,
    ) =>
      | WorkspaceIndexChange<T, Entry>
      | Promise<WorkspaceIndexChange<T, Entry>>,
  ): Promise<T>;
}

export type StoredWorkspaceIndexFields = Readonly<
  Partial<
    Record<'color' | 'collapsed' | 'pinned' | 'activitySectionOrder', unknown>
  >
>;

export interface WorkspaceIndexStoredSnapshot<
  Entry extends WorkspaceIndexReadEntry<string> =
    WorkspaceIndexReadEntry<string>,
> extends WorkspaceIndexSnapshot<Entry> {
  storedFields: readonly StoredWorkspaceIndexFields[];
}

export interface StoredWorkspaceIndexRepository<
  Entry extends WorkspaceIndexReadEntry<string> =
    WorkspaceIndexReadEntry<string>,
> extends WorkspaceIndexRepository<Entry> {
  readStored(): Promise<WorkspaceIndexStoredSnapshot<Entry>>;
}

export interface WorkspaceIndexRepositoryDeps<Section extends string> {
  store: W5FileStore;
  filePath: () => string;
  storage: W5StorageTarget;
  normalizeActivitySectionOrder: (value: unknown) => Section[] | undefined;
  onCommitted: () => void;
  onRefused: () => void;
}

export class WorkspaceIndexUnreadableError extends Error {
  declare readonly cause?: unknown;
  constructor(cause?: unknown) {
    super(
      w5UnreadableMessage(
        'The workspace index could not be read, so it was not rewritten',
        cause,
      ),
    );
    this.name = 'WorkspaceIndexUnreadableError';
    if (cause !== undefined)
      Object.defineProperty(this, 'cause', {
        value: cause,
        writable: true,
        configurable: true,
      });
  }
}

const INDEX_FILE_KEYS: ReadonlySet<string> = new Set(['version', 'workspaces']);
const INDEX_ENTRY_KEYS: ReadonlySet<string> = new Set([
  'id',
  'name',
  'type',
  'color',
  'collapsed',
  'order',
  'pinned',
  'activitySectionOrder',
]);

type LoadedWorkspaceIndex<Section extends string> =
  WorkspaceIndexRead<Section> & {
    readError?: Error;
  };

function encodeWorkspaceIndex<Section extends string>(
  entries: readonly WorkspaceIndexReadEntry<Section>[],
  current: LoadedWorkspaceIndex<Section>,
): string {
  const writtenIds = new Set(entries.map((entry) => entry.id));
  const workspaces = [
    ...entries.map((entry) =>
      withUnknownFields(
        entry,
        current.rawEntriesById.get(entry.id),
        INDEX_ENTRY_KEYS,
      ),
    ),
    ...current.unreadableEntries.filter(
      (rawEntry) =>
        typeof rawEntry.id !== 'string' || !writtenIds.has(rawEntry.id),
    ),
  ];
  return JSON.stringify(
    withUnknownFields(
      { version: 1, workspaces },
      current.document,
      INDEX_FILE_KEYS,
    ),
    null,
    2,
  );
}

export function createWorkspaceIndexRepository<Section extends string>(
  deps: WorkspaceIndexRepositoryDeps<Section>,
): StoredWorkspaceIndexRepository<WorkspaceIndexReadEntry<Section>> {
  type Entry = WorkspaceIndexReadEntry<Section>;

  async function load(): Promise<LoadedWorkspaceIndex<Section>> {
    const read = await deps.store.read(deps.filePath());
    return {
      ...readWorkspaceIndex(read, deps.normalizeActivitySectionOrder),
      ...(read.state === 'unreadable' && read.error
        ? { readError: read.error }
        : {}),
    };
  }

  function snapshotOf(
    current: LoadedWorkspaceIndex<Section>,
  ): WorkspaceIndexSnapshot<Entry> {
    const { entries, authority, readError } = current;
    const unreadableRowIds = current.unreadableEntries.flatMap((rawEntry) =>
      typeof rawEntry.id === 'string' ? [rawEntry.id] : [],
    );
    const unserved = w5NamedUnreadable(readError);
    return {
      entries,
      authority,
      ...(unserved && { unserved }),
      ...(unreadableRowIds.length > 0 && { unreadableRowIds }),
    };
  }

  return {
    async read(): Promise<WorkspaceIndexSnapshot<Entry>> {
      return snapshotOf(await load());
    },
    async readStored(): Promise<WorkspaceIndexStoredSnapshot<Entry>> {
      const current = await load();
      return { ...snapshotOf(current), storedFields: current.rawEntries };
    },
    update<T>(
      change: (
        current: WorkspaceIndexSnapshot<Entry>,
      ) =>
        | WorkspaceIndexChange<T, Entry>
        | Promise<WorkspaceIndexChange<T, Entry>>,
    ): Promise<T> {
      return withW5RepositoryLock(
        { kind: 'index', path: deps.filePath() },
        async (): Promise<T> => {
          const current = await load();
          const decided = await change(snapshotOf(current));
          if (decided.entries === undefined) return decided.result;
          if (current.authority === 'unreadable') {
            if (!(current.readError instanceof W5AuthorityUnreachableError))
              deps.onRefused();
            throw new WorkspaceIndexUnreadableError(current.readError);
          }
          const filePath = deps.filePath();
          const contents = encodeWorkspaceIndex(decided.entries, current);
          if (equalW5Contents(current.raw, contents)) return decided.result;
          const next: unknown = JSON.parse(contents);
          const diff = diffW5Rows(
            current.document?.workspaces,
            isJsonObject(next) ? next.workspaces : undefined,
            true,
          );
          const advance: W5Resource[] = [
            ...(diff.collectionChanged
              ? [{ kind: 'workspaces' } as const]
              : []),
            ...diff.changedIds.map((workspaceId): W5Resource => ({
              kind: 'workspace',
              workspaceId,
            })),
          ];
          let backup:
            | { path: string; contents: string; previousRaw: string | null }
            | undefined;
          if (current.authority === 'ok' && current.raw !== null) {
            const path = `${filePath}.bak`;
            const read = await deps.store.read(path);
            if (read.state === 'unreadable')
              throw new WorkspaceIndexUnreadableError(read.error);
            backup = {
              path,
              contents: current.raw,
              previousRaw: read.state === 'present' ? read.raw : null,
            };
          }
          await deps.store.replace(filePath, contents, deps.storage, {
            operation: 'w5.workspace_index.write',
            advance,
            previousRaw: current.raw,
            backup,
          });
          await afterW5Commit(deps.onCommitted);
          return decided.result;
        },
      );
    },
  };
}
