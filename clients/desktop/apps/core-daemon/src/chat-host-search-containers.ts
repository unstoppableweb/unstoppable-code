import { lstat, readFile, readdir } from 'node:fs/promises';
import { join } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { isArchivedContainerExpired } from '@canopy/protocol/archive-retention';
import { CoreWorktreeResidueArchiveManifestSchema } from '@canopy/protocol/canopy-core';
import {
  buildArchivedContainerEntityDoc,
  buildChatSearchDoc,
  type ChatSearchIndexer,
  type SourceFingerprint,
} from '@canopy/core-runtime/node/chat/search/indexer';
import { isSqliteRow } from '@canopy/core-runtime/node/chat/search/sqlite-rows';
import { readCommittedChatStateOfDirectory } from '@canopy/core-runtime/node/chat/state/services/chat-state-v2-repository';
import { isValidId } from '@canopy/core-runtime/node/identifiers';
import type { StorageOwnershipRow } from '@canopy/core-runtime/storage';

/** How often a query may re-check the archived containers on disk. */
export const ARCHIVED_CONTAINER_RECONCILE_MS = 5_000;

export interface ArchivedContainerSearchOptions {
  readonly dataRoot: string;
  readonly ownership: readonly StorageOwnershipRow[];
  readonly now: () => number;
  /**
   * Whether `segments` under the data root exist without a symlink or an
   * escape; throws on an escape (the engine's own confinement rule).
   */
  readonly confined: (
    segments: readonly string[],
    kind: 'directory' | 'file',
  ) => Promise<boolean>;
  /** Whether an error is a confinement escape, which aborts the pass. */
  readonly isEscape: (error: unknown) => boolean;
  /** A container that could not be read; it is retried once it changes. */
  readonly onError?: (error: unknown, context: string) => void;
}

export interface ArchivedContainerSearchSource {
  /** The index's source-file key for a container. */
  manifestPath(workspaceId: string, containerId: string): string;
  /**
   * Brings the index's archived-container rows in line with the containers
   * on disk for `workspaceIds`: a container whose manifest or chat storage
   * changed is re-read, one gone from disk loses its rows. Rows of a
   * workspace in `keepWorkspaceIds` (discovery incomplete) are never pruned.
   * Returns whether it wrote.
   */
  reconcile(
    indexer: ChatSearchIndexer,
    db: DatabaseSync,
    workspaceIds: readonly string[],
    keepWorkspaceIds: ReadonlySet<string>,
    isCurrent: () => boolean,
  ): Promise<boolean>;
}

/** The string-valued `keys` of a loosely parsed manifest record. */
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
  'workspaces',
  workspaceId,
  'archived-containers',
  ...(containerId === undefined ? [] : [containerId]),
];

/**
 * CAN-9199 B2: the daemon's reader of archived containers for chat search,
 * the source Electron main's `indexArchivedContainer` indexed. It only reads:
 * a container's chats come from its committed v2 storage through the
 * lease-free `committedState` view, so nothing is migrated, leased or
 * repaired. A container still in legacy (v1) storage has no committed v2
 * view; it is indexed once main's archive reader migrates it, which changes
 * its storage manifest and so its fingerprint.
 */
export function createArchivedContainerSearchSource(
  options: ArchivedContainerSearchOptions,
): ArchivedContainerSearchSource {
  const containerDir = (workspaceId: string, containerId: string): string =>
    join(options.dataRoot, ...segmentsOf(workspaceId, containerId));
  const manifestPath = (workspaceId: string, containerId: string): string =>
    join(containerDir(workspaceId, containerId), 'container.json');

  /** The container manifest and v2 storage manifest, as one fingerprint. */
  const fingerprintOf = async (
    workspaceId: string,
    containerId: string,
  ): Promise<SourceFingerprint | null> => {
    const segments = segmentsOf(workspaceId, containerId);
    if (!(await options.confined([...segments, 'container.json'], 'file')))
      return null;
    const manifest = await lstat(manifestPath(workspaceId, containerId));
    const storageSegments = [
      ...segments,
      'chat-storage-manifests',
      `${containerId}.json`,
    ];
    const storage = (await options.confined(storageSegments, 'file'))
      ? await lstat(join(options.dataRoot, ...storageSegments))
      : null;
    return {
      mtimeMs: Math.max(manifest.mtimeMs, storage?.mtimeMs ?? 0),
      sizeBytes: manifest.size + (storage?.size ?? 0),
    };
  };

  const indexContainer = async (
    indexer: ChatSearchIndexer,
    workspaceId: string,
    containerId: string,
    isCurrent: () => boolean,
  ): Promise<void> => {
    // The worktree residue reader's shape, plus what search shows.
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
    ) {
      indexer.deleteArchivedContainerDocs(workspaceId, containerId);
      return;
    }
    const dir = containerDir(workspaceId, containerId);
    const state = await readCommittedChatStateOfDirectory(
      dir,
      containerId,
      {
        tabs: join(dir, 'chats.json'),
        archives: join(dir, 'chat-archives.json'),
        journal: join(dir, 'chat-journal.jsonl'),
      },
      options.ownership,
    );
    if (!state) return;
    const expiresAt = manifest.lockedAt ? undefined : manifest.expiresAt;
    const entries = new Map(
      state.archivesFile.archived.map((entry) => [entry.tab.id, entry]),
    );
    for (const tab of state.tabsFile.tabs)
      if ((tab.kind ?? 'chat') === 'chat')
        entries.set(tab.id, {
          tab,
          archivedAt,
          turnCount: 0,
        });
    const chats = [...entries.values()];
    const count = chats.reduce(
      (total, entry) =>
        total +
        (entry.tab.transcript?.messageCount ??
          entry.tab.transcript?.committedMessageCount ??
          entry.tab.messages.length),
      0,
    );
    if (!isCurrent()) return;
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
    // One synchronous replacement: no read interleaves with these writes.
    indexer.deleteArchivedContainerDocs(workspaceId, containerId);
    indexer.upsertDoc(
      buildArchivedContainerEntityDoc(searchManifest, null, count, expiresAt),
    );
    for (const entry of chats)
      indexer.upsertDoc(
        buildChatSearchDoc(
          workspaceId,
          containerId,
          'archived-container',
          entry.tab,
          entry.archivedAt,
          expiresAt,
        ),
      );
  };

  return {
    manifestPath,
    async reconcile(indexer, db, workspaceIds, keepWorkspaceIds, isCurrent) {
      let wrote = false;
      const present = new Set<string>();
      const keep = new Set(keepWorkspaceIds);
      for (const workspaceId of workspaceIds) {
        if (!isCurrent()) return wrote;
        if (!(await options.confined(segmentsOf(workspaceId), 'directory')))
          continue;
        let names: string[];
        try {
          names = await readdir(
            join(options.dataRoot, ...segmentsOf(workspaceId)),
          );
        } catch {
          keep.add(workspaceId);
          continue;
        }
        for (const containerId of names.sort()) {
          if (!isCurrent()) return wrote;
          if (!isValidId(containerId)) continue;
          present.add(`${workspaceId}/${containerId}`);
          const key = manifestPath(workspaceId, containerId);
          const fingerprint = await fingerprintOf(workspaceId, containerId);
          if (fingerprint === null) continue;
          const indexed = indexer.getSourceFingerprint(key);
          if (
            indexed?.mtimeMs === fingerprint.mtimeMs &&
            indexed.sizeBytes === fingerprint.sizeBytes
          )
            continue;
          try {
            await indexContainer(indexer, workspaceId, containerId, isCurrent);
          } catch (error) {
            if (options.isEscape(error)) throw error;
            // Recorded anyway: an unreadable container is retried once its
            // files change, not on every read.
            options.onError?.(error, 'chat-host:search-archived-container');
          }
          if (!isCurrent()) return wrote;
          indexer.setSourceFingerprint(key, fingerprint);
          wrote = true;
        }
      }
      const served = new Set(workspaceIds);
      const rows: unknown[] = db
        .prepare(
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
          present.has(`${row.project_id}/${row.worktree_id}`)
        )
          continue;
        if (!isCurrent()) return wrote;
        indexer.deleteArchivedContainerDocs(row.project_id, row.worktree_id);
        indexer.deleteSourceFile(manifestPath(row.project_id, row.worktree_id));
        wrote = true;
      }
      return wrote;
    },
  };
}
