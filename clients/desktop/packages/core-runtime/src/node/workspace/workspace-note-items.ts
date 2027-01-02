import { createHash } from 'node:crypto';
import {
  CoreWorkspaceItemTimestampSchema,
  type CoreWorkspaceItem,
} from '@canopy/protocol/canopy-core';
import {
  CanopyOperationError,
  canopyCancelledError,
} from '../../runtime/errors';
import {
  encodeStoredWorkspaceItemId,
  workspaceItemRefMatches,
  type CoreWorkspaceItemRef,
} from './workspace-item-ids';
import {
  workspaceItemNotFound,
  workspaceItemRevisionConflict,
  type CoreWorkspaceItemAdmittedScope,
  type CoreWorkspaceItemProvider,
} from './workspace-items';

export type CoreWorkspaceTextItemKind = 'note' | 'prompt';

export interface CoreWorkspaceTextItemOrigin {
  readonly worktreeId?: string;
  readonly branchName?: string;
  readonly worktreeExists?: boolean;
}

export interface CoreWorkspaceTextItemEntry {
  readonly name: string;
  readonly title: string;
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly fileCreatedAt: string;
  readonly fileUpdatedAt: string;
  readonly origin: CoreWorkspaceTextItemOrigin;
  readonly raw: Uint8Array;
}

export interface CoreWorkspaceTextItemDocument extends CoreWorkspaceTextItemEntry {
  readonly content: string;
}

export interface CoreWorkspaceTextItemSave {
  readonly name: string | null;
  readonly title: string;
  readonly content: string;
  readonly originWorktreeId: string | null;
}

export interface CoreWorkspaceTextItemsHost {
  storeKey(
    scope: CoreWorkspaceItemAdmittedScope,
    kind: CoreWorkspaceTextItemKind,
  ): string;
  list(
    scope: CoreWorkspaceItemAdmittedScope,
    kind: CoreWorkspaceTextItemKind,
  ): Promise<readonly CoreWorkspaceTextItemEntry[]>;
  read(
    scope: CoreWorkspaceItemAdmittedScope,
    kind: CoreWorkspaceTextItemKind,
    name: string,
  ): Promise<CoreWorkspaceTextItemDocument | null>;
  save(
    scope: CoreWorkspaceItemAdmittedScope,
    kind: CoreWorkspaceTextItemKind,
    input: CoreWorkspaceTextItemSave,
  ): Promise<string>;
  delete(
    scope: CoreWorkspaceItemAdmittedScope,
    kind: CoreWorkspaceTextItemKind,
    name: string,
  ): Promise<void>;
  admitWrite?(
    scope: CoreWorkspaceItemAdmittedScope,
    kind: CoreWorkspaceTextItemKind,
  ): void;
}

const TITLE_MAX = 512;
const CONTENT_MAX = 2_000_000;

export function workspaceTextItemRevision(
  kind: CoreWorkspaceTextItemKind,
  title: string,
  raw: Uint8Array,
): number {
  const digest = createHash('sha256')
    .update(kind, 'utf8')
    .update(Uint8Array.of(0))
    .update(title, 'utf8')
    .update(Uint8Array.of(0))
    .update(raw)
    .digest();
  return digest.readUIntBE(0, 6);
}

function cutTitle(title: string, name: string): string {
  const fallback = title === '' ? name.replace(/-/g, ' ') : title;
  if (fallback.length <= TITLE_MAX) return fallback;
  const cut = fallback.slice(0, TITLE_MAX);
  return /[\uD800-\uDBFF]$/.test(cut) ? cut.slice(0, -1) : cut;
}

function validTime(value: string, fallback: string): string {
  return CoreWorkspaceItemTimestampSchema.safeParse(value).success
    ? value
    : fallback;
}

function itemOrigin(
  origin: CoreWorkspaceTextItemOrigin,
): CoreWorkspaceItem['origin'] {
  return {
    ...(origin.worktreeId !== undefined
      ? { worktreeId: origin.worktreeId }
      : {}),
    ...(origin.branchName !== undefined
      ? { branchName: origin.branchName.slice(0, 512) }
      : {}),
    ...(origin.worktreeExists !== undefined
      ? { worktreeExists: origin.worktreeExists }
      : {}),
  };
}

export function workspaceTextItem(
  scope: CoreWorkspaceItemAdmittedScope,
  kind: CoreWorkspaceTextItemKind,
  entry: CoreWorkspaceTextItemEntry,
  content: string | null,
): CoreWorkspaceItem | null {
  const itemId = encodeStoredWorkspaceItemId({
    workspaceId: scope.workspaceId,
    worktreeId: scope.worktreeId,
    kind,
    name: entry.name,
  });
  if (itemId === null) return null;
  if (content !== null && content.length > CONTENT_MAX)
    throw new CanopyOperationError({
      kind: 'resource_exhausted',
      message: `The ${kind} is larger than an item's content allows.`,
      retry: { kind: 'never' },
    });
  return {
    itemId,
    workspaceId: scope.workspaceId,
    worktreeId: scope.worktreeId,
    kind,
    title: cutTitle(entry.title, entry.name),
    content,
    artifactId: null,
    mediaType: 'text/markdown',
    sizeBytes: null,
    origin: itemOrigin(entry.origin),
    revision: workspaceTextItemRevision(kind, entry.title, entry.raw),
    createdAt: validTime(entry.createdAt, entry.fileCreatedAt),
    updatedAt: validTime(entry.updatedAt, entry.fileUpdatedAt),
  };
}

export function createWorkspaceItemStoreLocks(): <Result>(
  key: string,
  operation: () => Promise<Result>,
) => Promise<Result> {
  const tails = new Map<string, Promise<void>>();
  return (key, operation) => {
    const previous = tails.get(key) ?? Promise.resolve();
    const result = previous.then(operation);
    const tail = result.then(
      () => undefined,
      () => undefined,
    );
    tails.set(key, tail);
    void tail.then(() => {
      if (tails.get(key) === tail) tails.delete(key);
    });
    return result;
  };
}

export type CoreWorkspaceTextItemProviders = Record<
  CoreWorkspaceTextItemKind,
  CoreWorkspaceItemProvider
>;

export function createWorkspaceTextItemProviders(
  host: CoreWorkspaceTextItemsHost,
): CoreWorkspaceTextItemProviders {
  const withStore = createWorkspaceItemStoreLocks();

  const forKind = (
    kind: CoreWorkspaceTextItemKind,
  ): CoreWorkspaceItemProvider => {
    const storeKey = (scope: CoreWorkspaceItemAdmittedScope): string | null =>
      scope.worktreeId === null
        ? JSON.stringify([kind, host.storeKey(scope, kind)])
        : null;
    const locked = <Result>(
      scope: CoreWorkspaceItemAdmittedScope,
      operation: () => Promise<Result>,
    ): Promise<Result> => {
      const key = storeKey(scope);
      if (key === null) return Promise.reject(workspaceItemNotFound());
      return withStore(key, operation);
    };
    const lockedWrite = <Result>(
      scope: CoreWorkspaceItemAdmittedScope,
      signal: AbortSignal,
      operation: (beginWrite: () => void) => Promise<Result>,
    ): Promise<Result> => {
      if (signal.aborted) return Promise.reject(canopyCancelledError());
      return new Promise<Result>((resolve, reject) => {
        let writing = false;
        const onAbort = (): void => {
          if (!writing) reject(canopyCancelledError());
        };
        signal.addEventListener('abort', onAbort, { once: true });
        void locked(scope, () =>
          operation(() => {
            if (signal.aborted) throw canopyCancelledError();
            writing = true;
          }),
        )
          .then(resolve, reject)
          .finally(() => signal.removeEventListener('abort', onAbort));
      });
    };

    const find = async (
      ref: CoreWorkspaceItemRef,
      scope: CoreWorkspaceItemAdmittedScope,
      listStore: () => Promise<readonly CoreWorkspaceTextItemEntry[]>,
    ): Promise<CoreWorkspaceTextItemDocument | null> => {
      if (ref.key.form === 'name') return host.read(scope, kind, ref.key.name);
      const entry = (await listStore()).find((candidate) =>
        workspaceItemRefMatches(ref, candidate.name),
      );
      return entry ? host.read(scope, kind, entry.name) : null;
    };

    const current = async (
      ref: CoreWorkspaceItemRef,
      scope: CoreWorkspaceItemAdmittedScope,
      expectedRevision: number,
    ): Promise<CoreWorkspaceTextItemDocument> => {
      const document = await find(ref, scope, () => host.list(scope, kind));
      if (!document) throw workspaceItemNotFound();
      const revision = workspaceTextItemRevision(
        kind,
        document.title,
        document.raw,
      );
      if (revision !== expectedRevision)
        throw workspaceItemRevisionConflict(revision);
      return document;
    };

    const readBack = async (
      scope: CoreWorkspaceItemAdmittedScope,
      name: string,
    ): Promise<CoreWorkspaceItem> => {
      let stored: CoreWorkspaceTextItemDocument | null;
      try {
        stored = await host.read(scope, kind, name);
      } catch (error) {
        throw new CanopyOperationError(
          {
            kind: 'internal',
            message: `The saved ${kind} could not be read back.`,
            retry: { kind: 'same_idempotency_key' },
          },
          error,
        );
      }
      const item = stored
        ? workspaceTextItem(scope, kind, stored, stored.content)
        : null;
      if (!item)
        throw new CanopyOperationError({
          kind: 'internal',
          message: `The saved ${kind} could not be read back.`,
          retry: { kind: 'never' },
        });
      return item;
    };

    return {
      storeKey,
      async list(scope) {
        if (storeKey(scope) === null) return [];
        const entries = await locked(scope, () => host.list(scope, kind));
        const items: CoreWorkspaceItem[] = [];
        for (const entry of entries) {
          const item = workspaceTextItem(scope, kind, entry, null);
          if (item) items.push(item);
        }
        return items;
      },
      async get(ref, scope) {
        if (storeKey(scope) === null) return null;
        const document = await find(ref, scope, () =>
          locked(scope, () => host.list(scope, kind)),
        );
        return document
          ? workspaceTextItem(scope, kind, document, document.content)
          : null;
      },
      upsert(scope, ref, expectedRevision, write, signal, commit) {
        return lockedWrite(scope, signal, async (beginWrite) => {
          host.admitWrite?.(scope, kind);
          const existing =
            ref === null || expectedRevision === null
              ? null
              : await current(ref, scope, expectedRevision);
          beginWrite();
          const name = await host.save(scope, kind, {
            name: existing?.name ?? null,
            title: write.title,
            content: write.content,
            originWorktreeId: write.originWorktreeId,
          });
          commit(() => locked(scope, () => readBack(scope, name)));
          return readBack(scope, name);
        });
      },
      delete(ref, scope, expectedRevision, signal) {
        return lockedWrite(scope, signal, async (beginWrite) => {
          host.admitWrite?.(scope, kind);
          const existing = await current(ref, scope, expectedRevision);
          beginWrite();
          await host.delete(scope, kind, existing.name);
        });
      },
    };
  };

  return { note: forKind('note'), prompt: forKind('prompt') };
}
