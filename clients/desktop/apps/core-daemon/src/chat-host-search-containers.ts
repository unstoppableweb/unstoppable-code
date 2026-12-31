import { lstat, readFile, readdir } from 'node:fs/promises';
import { basename, join } from 'node:path';
import { setImmediate as nextTurn } from 'node:timers/promises';
import type { DatabaseSync } from 'node:sqlite';
import { isArchivedContainerExpired } from '@canopy/protocol/archive-retention';
import { isBotProjectId } from '@canopy/protocol/chat-targets';
import { CoreWorktreeResidueArchiveManifestSchema } from '@canopy/protocol/canopy-core';
import {
  buildArchivedContainerEntityDoc,
  buildChatSearchDoc,
  type ChatSearchDoc,
  type ChatSearchIndexer,
  type SourceFingerprint,
} from '@canopy/core-runtime/node/chat/search/indexer';
import { isSqliteRow } from '@canopy/core-runtime/node/chat/search/sqlite-rows';
import {
  readLegacyChats,
  type LegacyChatScopePaths,
} from '@canopy/core-runtime/node/chat/state/lib/legacy-chat-migration';
import { readCommittedChatStateOfDirectory } from '@canopy/core-runtime/node/chat/state/services/chat-state-v2-repository';
import { isConfinementError } from '@canopy/core-runtime/node/chat/storage/confined-fs';
import { isValidId } from '@canopy/core-runtime/node/identifiers';
import type { StorageOwnershipRow } from '@canopy/core-runtime/storage';

export const ARCHIVED_CONTAINER_RECONCILE_MS = 5_000;
export const ARCHIVED_CONTAINER_RETRY_MS = 30_000;
const ARCHIVED_CONTAINER_RETRY_MAX_MS = 30 * 60_000;
const WRITE_BATCH_CHARS = 1024 * 1024;
const WRITE_BATCH_DOCS = 50;

export interface ArchivedContainerSearchOptions {
  readonly dataRoot: string;
  readonly ownership: readonly StorageOwnershipRow[];
  readonly now: () => number;
  readonly confined: (
    segments: readonly string[],
    kind: 'directory' | 'file',
  ) => Promise<boolean>;
  readonly isEscape: (error: unknown) => boolean;
  readonly onError?: (error: unknown, context: string) => void;
}

export interface ArchivedContainerSearchSource {
  manifestPath(workspaceId: string, containerId: string): string;
  isRetained(workspaceId: string, containerId: string): Promise<boolean>;
  reconcile(pass: ArchivedContainerPass): Promise<void>;
  retryNow(workspaceId: string, containerId: string): void;
  isUnread(workspaceId: string, containerId: string): boolean;
  isComplete(): boolean;
}

export interface ArchivedContainerPass {
  readonly workspaceIds: readonly string[];
  readonly keepWorkspaceIds: ReadonlySet<string>;
  readonly index: () => { indexer: ChatSearchIndexer; db: DatabaseSync };
  readonly write: (
    change: (indexer: ChatSearchIndexer) => boolean | Promise<boolean>,
  ) => Promise<boolean>;
  readonly isCurrent: () => boolean;
}

type AddChat = (
  tab: Parameters<typeof buildChatSearchDoc>[3],
  archivedAt?: string,
) => void;

interface UnreadContainer {
  readonly workspaceId: string;
  readonly fingerprint: SourceFingerprint | null;
  readonly delayMs: number;
  readonly at: number;
  readonly failed: boolean;
  readonly settled: boolean;
}

class LinkedArchiveError extends Error {
  override readonly name = 'LinkedArchiveError';
}

function isContentError(error: unknown): boolean {
  if (isConfinementError(error)) return false;
  let at = error;
  while (typeof at === 'object' && at !== null) {
    const code: unknown = Reflect.get(at, 'code');
    if (
      typeof code === 'string' &&
      code !== 'ERR_ENCODING_INVALID_ENCODED_DATA'
    )
      return false;
    at = Reflect.get(at, 'cause');
  }
  return true;
}

const strings = (
  record: Readonly<Record<string, unknown>>,
  keys: readonly string[],
): Record<string, string> =>
  Object.fromEntries(
    keys.flatMap((key) =>
      typeof record[key] === 'string' ? [[key, record[key]]] : [],
    ),
  );

const segmentsOf = (workspaceId: string, containerId?: string): string[] => [
  isBotProjectId(workspaceId) ? 'app-workspaces' : 'workspaces',
  workspaceId,
  'archived-containers',
  ...(containerId === undefined ? [] : [containerId]),
];

export function createArchivedContainerSearchSource(
  options: ArchivedContainerSearchOptions,
): ArchivedContainerSearchSource {
  const confined: ArchivedContainerSearchOptions['confined'] = async (
    segments,
    kind,
  ) => {
    try {
      return await options.confined(segments, kind);
    } catch (error) {
      if (!options.isEscape(error)) throw error;
      throw Object.assign(
        new LinkedArchiveError('An archive is behind a link.'),
        { cause: error },
      );
    }
  };
  const containerDir = (workspaceId: string, containerId: string): string =>
    join(options.dataRoot, ...segmentsOf(workspaceId, containerId));
  const manifestPath = (workspaceId: string, containerId: string): string =>
    join(containerDir(workspaceId, containerId), 'container.json');

  const legacyPaths = (dir: string): LegacyChatScopePaths => ({
    tabs: join(dir, 'chats.json'),
    archives: join(dir, 'chat-archives.json'),
    journal: join(dir, 'chat-journal.jsonl'),
  });

  const fingerprintOf = async (
    workspaceId: string,
    containerId: string,
  ): Promise<(SourceFingerprint & { readonly legacy: boolean }) | null> => {
    const segments = segmentsOf(workspaceId, containerId);
    if (!(await confined([...segments, 'container.json'], 'file'))) return null;
    const manifest = await lstat(manifestPath(workspaceId, containerId));
    const storageSegments = [
      ...segments,
      'chat-storage-manifests',
      `${containerId}.json`,
    ];
    const storage = (await confined(storageSegments, 'file'))
      ? await lstat(join(options.dataRoot, ...storageSegments))
      : null;
    const files = storage ? [storage] : [];
    if (!storage) {
      const paths = legacyPaths(containerDir(workspaceId, containerId));
      for (const path of [paths.tabs, paths.archives, paths.journal])
        for (const file of [path, `${path}.bak`])
          try {
            files.push(await lstat(file));
          } catch (error) {
            if (Reflect.get(Object(error), 'code') !== 'ENOENT') throw error;
          }
    }
    return {
      mtimeMs: Math.max(manifest.mtimeMs, ...files.map((file) => file.mtimeMs)),
      sizeBytes: files.reduce(
        (total, file) => total + file.size,
        manifest.size,
      ),
      legacy: storage === null,
    };
  };

  const same = (
    left: SourceFingerprint | null,
    right: SourceFingerprint | null,
  ): boolean =>
    left?.mtimeMs === right?.mtimeMs && left?.sizeBytes === right?.sizeBytes;

  const unread = new Map<string, UnreadContainer>();
  const unreadKey = (workspaceId: string, containerId: string): string =>
    `${workspaceId}/${containerId}`;
  let listed = false;
  const linked = new Set<string>();

  const readLegacyContainer = async (
    workspaceId: string,
    containerId: string,
    isCurrent: () => boolean,
    add: AddChat,
  ): Promise<void> => {
    const paths = legacyPaths(containerDir(workspaceId, containerId));
    for (const path of [paths.tabs, paths.archives, paths.journal])
      for (const suffix of ['', '.bak']) {
        const segments = [
          ...segmentsOf(workspaceId, containerId),
          basename(path) + suffix,
        ];
        try {
          await options.confined(segments, 'file');
        } catch (error) {
          throw Object.assign(
            new Error('An archived chat file is not a plain file.'),
            { cause: error },
          );
        }
      }
    for await (const { tab, archivedAt } of readLegacyChats(paths)) {
      if (!isCurrent()) throw new Error('The search index was closed.');
      add(tab, archivedAt);
      await nextTurn();
    }
  };

  const readCommittedContainer = async (
    workspaceId: string,
    containerId: string,
    isCurrent: () => boolean,
    add: AddChat,
  ): Promise<boolean> => {
    const dir = containerDir(workspaceId, containerId);
    const read = (
      chatIds: readonly string[],
    ): ReturnType<typeof readCommittedChatStateOfDirectory> =>
      readCommittedChatStateOfDirectory(
        dir,
        containerId,
        legacyPaths(dir),
        options.ownership,
        { chatIds, fullTranscript: true },
      );
    const listing = await read([]);
    if (!listing) return false;
    const ids = new Set([
      ...listing.archivesFile.archived.map((entry) => entry.tab.id),
      ...listing.tabsFile.tabs
        .filter((tab) => (tab.kind ?? 'chat') === 'chat')
        .map((tab) => tab.id),
    ]);
    for (const id of ids) {
      if (!isCurrent()) throw new Error('The search index was closed.');
      const state = await read([id]);
      if (!state || state.tabsFile.revision !== listing.tabsFile.revision)
        throw Object.assign(
          new Error('An archive changed while it was read.'),
          { code: 'ARCHIVE_CHANGED' },
        );
      for (const entry of state.archivesFile.archived)
        if (entry.tab.id === id) add(entry.tab, entry.archivedAt);
      for (const tab of state.tabsFile.tabs) if (tab.id === id) add(tab);
      await nextTurn();
    }
    return true;
  };

  const readContainer = async (
    workspaceId: string,
    containerId: string,
    isCurrent: () => boolean,
  ): Promise<readonly ChatSearchDoc[]> => {
    const manifest = CoreWorktreeResidueArchiveManifestSchema.parse(
      JSON.parse(
        await readFile(manifestPath(workspaceId, containerId), 'utf8'),
      ),
    );
    const { name, archivedAt } = manifest;
    if (
      manifest.id !== containerId ||
      manifest.projectId !== workspaceId ||
      typeof name !== 'string' ||
      typeof archivedAt !== 'string'
    )
      throw new Error('Unreadable archived container manifest.');
    if (
      manifest.restoredTo ||
      isArchivedContainerExpired(manifest, options.now())
    )
      return [];
    const expiresAt = manifest.lockedAt ? undefined : manifest.expiresAt;
    const chats = new Map<string, ChatSearchDoc>();
    const openIds = new Set<string>();
    const add: AddChat = (tab, chatArchivedAt) => {
      if (chatArchivedAt === undefined) {
        if ((tab.kind ?? 'chat') !== 'chat') return;
        openIds.add(tab.id);
      } else if (openIds.has(tab.id)) return;
      chats.set(
        tab.id,
        buildChatSearchDoc(
          workspaceId,
          containerId,
          'archived-container',
          tab,
          chatArchivedAt ?? archivedAt,
          expiresAt,
        ),
      );
    };
    if (
      !(await readCommittedContainer(workspaceId, containerId, isCurrent, add))
    )
      await readLegacyContainer(workspaceId, containerId, isCurrent, add);
    const docs = [...chats.values()];
    const count = docs.reduce((total, doc) => total + doc.messageCount, 0);
    const searchManifest = {
      ...strings(manifest, ['label', 'branchName', 'createdAt']),
      projectId: workspaceId,
      id: containerId,
      kind: manifest.kind,
      name,
      archivedAt,
      ...(manifest.originalWorktree && {
        originalWorktree: strings(manifest.originalWorktree, [
          'label',
          'displayName',
          'branchName',
        ]),
      }),
    };
    return [
      buildArchivedContainerEntityDoc(searchManifest, null, count, expiresAt),
      ...docs,
    ];
  };

  const writeContainer = async (
    workspaceId: string,
    containerId: string,
    docs: readonly ChatSearchDoc[],
    read: SourceFingerprint,
    pass: ArchivedContainerPass,
  ): Promise<boolean> => {
    const key = manifestPath(workspaceId, containerId);
    let next = 0;
    let started = false;
    const writeBatch = async (): Promise<'more' | 'done' | 'stopped'> => {
      let outcome: 'more' | 'done' | 'stopped' = 'stopped';
      await pass.write(async (indexer) => {
        const unchanged = same(
          await fingerprintOf(workspaceId, containerId).catch(() => null),
          read,
        );
        if (!pass.isCurrent()) return false;
        const kept =
          !started ||
          pass
            .index()
            .db.prepare('SELECT 1 FROM chat_docs WHERE doc_id = ?')
            .get(docs[0]?.docId ?? '') !== undefined;
        if (!unchanged || !kept) {
          if (!started) return false;
          indexer.deleteArchivedContainerDocs(workspaceId, containerId);
          return true;
        }
        if (!started) {
          indexer.deleteSourceFile(key);
          indexer.deleteArchivedContainerDocs(workspaceId, containerId);
          started = true;
        }
        let chars = 0;
        for (const doc of docs.slice(next, next + WRITE_BATCH_DOCS)) {
          indexer.upsertDoc(doc);
          next += 1;
          chars += doc.body.length;
          if (chars >= WRITE_BATCH_CHARS) break;
        }
        outcome = 'more';
        if (next === docs.length) {
          indexer.setSourceFingerprint(key, read);
          outcome = 'done';
        }
        return true;
      });
      return outcome;
    };
    let outcome = await writeBatch();
    while (outcome === 'more') outcome = await writeBatch();
    return outcome === 'done';
  };

  const indexContainer = async (
    workspaceId: string,
    containerId: string,
    pass: ArchivedContainerPass,
  ): Promise<void> => {
    const id = unreadKey(workspaceId, containerId);
    const known = unread.get(id);
    let before: SourceFingerprint | null = null;
    let reading = false;
    try {
      before = await fingerprintOf(workspaceId, containerId);
      if (!pass.isCurrent()) return;
      if (known && options.now() < known.at && same(known.fingerprint, before))
        return;
      const indexed = pass
        .index()
        .indexer.getSourceFingerprint(manifestPath(workspaceId, containerId));
      if (before === null || same(indexed, before)) {
        unread.delete(id);
        return;
      }
      const trying: UnreadContainer = {
        workspaceId,
        fingerprint: before,
        delayMs: known?.delayMs ?? 0,
        at: 0,
        failed: false,
        settled: false,
      };
      unread.set(
        id,
        known && same(known.fingerprint, before) ? { ...known, at: 0 } : trying,
      );
      reading = true;
      const docs = await readContainer(
        workspaceId,
        containerId,
        pass.isCurrent,
      );
      reading = false;
      unread.set(id, trying);
      if (await writeContainer(workspaceId, containerId, docs, before, pass))
        unread.delete(id);
    } catch (error) {
      if (options.isEscape(error)) throw error;
      const broken =
        reading &&
        isContentError(error) &&
        same(
          before,
          await fingerprintOf(workspaceId, containerId).catch(() => null),
        );
      if (!pass.isCurrent()) return;
      const delayMs = Math.min(
        Math.max((known?.delayMs ?? 0) * 2, ARCHIVED_CONTAINER_RETRY_MS),
        ARCHIVED_CONTAINER_RETRY_MAX_MS,
      );
      unread.set(id, {
        workspaceId,
        fingerprint: before,
        delayMs,
        at: options.now() + delayMs,
        failed: true,
        settled:
          broken ||
          error instanceof LinkedArchiveError ||
          (known?.failed === true && same(known.fingerprint, before)),
      });
      options.onError?.(error, 'chat-host:search-archived-container');
    }
  };

  return {
    manifestPath,
    async isRetained(workspaceId, containerId) {
      if (!isValidId(containerId)) return false;
      const file = [...segmentsOf(workspaceId, containerId), 'container.json'];
      if (!(await confined(file, 'file'))) return false;
      const manifest = CoreWorktreeResidueArchiveManifestSchema.safeParse(
        JSON.parse(
          await readFile(manifestPath(workspaceId, containerId), 'utf8'),
        ),
      );
      return (
        manifest.success &&
        manifest.data.id === containerId &&
        manifest.data.projectId === workspaceId &&
        !manifest.data.restoredTo &&
        !isArchivedContainerExpired(manifest.data, options.now())
      );
    },
    retryNow(workspaceId, containerId) {
      const id = unreadKey(workspaceId, containerId);
      const known = unread.get(id);
      if (known)
        unread.set(id, { ...known, delayMs: 0, at: 0, settled: false });
    },
    isUnread: (workspaceId, containerId) =>
      unread.has(unreadKey(workspaceId, containerId)),
    isComplete: () =>
      listed && [...unread.values()].every(({ settled }) => settled),
    async reconcile(pass) {
      const { workspaceIds, keepWorkspaceIds, isCurrent } = pass;
      const last: Array<readonly [workspaceId: string, containerId: string]> =
        [];
      const present = new Set<string>();
      let allListed = true;
      const keep = new Set(keepWorkspaceIds);
      for (const workspaceId of workspaceIds) {
        if (!isCurrent()) return;
        let exists: boolean;
        try {
          exists = await confined(segmentsOf(workspaceId), 'directory');
        } catch (error) {
          if (!(error instanceof LinkedArchiveError)) throw error;
          if (!isCurrent()) return;
          keep.add(workspaceId);
          for (const [id, entry] of unread)
            if (entry.workspaceId === workspaceId)
              unread.set(id, { ...entry, settled: true });
          if (!linked.has(workspaceId))
            options.onError?.(error, 'chat-host:search-archived-container');
          linked.add(workspaceId);
          continue;
        }
        linked.delete(workspaceId);
        if (!exists) continue;
        let names: string[];
        try {
          names = await readdir(
            join(options.dataRoot, ...segmentsOf(workspaceId)),
          );
        } catch {
          keep.add(workspaceId);
          allListed = false;
          continue;
        }
        for (const containerId of names.sort()) {
          if (!isCurrent()) return;
          if (!isValidId(containerId)) continue;
          const id = unreadKey(workspaceId, containerId);
          present.add(id);
          const known = unread.get(id);
          if (known?.fingerprint === null && options.now() < known.at) continue;
          const storage = await fingerprintOf(workspaceId, containerId).catch(
            () => null,
          );
          if (storage?.legacy) last.push([workspaceId, containerId]);
          else await indexContainer(workspaceId, containerId, pass);
        }
      }
      for (const [workspaceId, containerId] of last) {
        if (!isCurrent()) return;
        await indexContainer(workspaceId, containerId, pass);
      }
      if (!isCurrent()) return;
      for (const [id, { workspaceId }] of unread)
        if (!present.has(id) && !keep.has(workspaceId)) unread.delete(id);
      const served = new Set(workspaceIds);
      const rows: unknown[] = pass
        .index()
        .db.prepare(
          `SELECT DISTINCT project_id, worktree_id FROM chat_docs
           WHERE source = 'archived-container'`,
        )
        .all();
      for (const row of rows) {
        if (
          !isSqliteRow(row) ||
          typeof row.project_id !== 'string' ||
          typeof row.worktree_id !== 'string' ||
          !served.has(row.project_id) ||
          keep.has(row.project_id) ||
          present.has(unreadKey(row.project_id, row.worktree_id))
        )
          continue;
        const { project_id: workspaceId, worktree_id: containerId } = row;
        await pass.write(async (indexer) => {
          const gone = await fingerprintOf(workspaceId, containerId).then(
            (fingerprint) => fingerprint === null,
            (error: unknown) => {
              if (error instanceof LinkedArchiveError) return false;
              throw error;
            },
          );
          if (!gone) return false;
          if (!isCurrent()) return false;
          indexer.deleteArchivedContainerDocs(workspaceId, containerId);
          indexer.deleteSourceFile(manifestPath(workspaceId, containerId));
          return true;
        });
      }
      listed = allListed;
    },
  };
}
