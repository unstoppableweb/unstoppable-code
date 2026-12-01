/**
 * Migration golden cited by the behavior inventory
 * (2026-11-13-worktree-names-on-screen): `chat-search:query` finds an
 * archived worktree by its display name, existing installs refresh archived
 * entity rows once without rebuilding archived chats, and an unreadable
 * archive does not stop that refresh.
 */
import { mkdtemp, mkdir, rm, stat, writeFile } from 'node:fs/promises';
import { DatabaseSync } from 'node:sqlite';
import { dirname, join } from 'node:path';
import { tmpdir } from 'node:os';
import { resetResolvedCanopyDataDirForTests } from '@canopy/desktop-shared/canopy-paths';
import type {
  ArchivedContainerManifest,
  WorktreeData,
} from '@canopy/desktop-shared/types';
import { ChatSearchIndexer, type ChatSearchDoc } from '../chat-search/indexer';
import { ChatSearchService } from '../chat-search/service';
import {
  getArchivedContainerManifestPath,
  getChatSearchIndexPath,
  getWorkspaceDir,
} from '../lib/paths';
import { openChatSearchDatabase } from '../chat-search/schema';
import { requireSqliteRow } from '../chat-search/sqlite-rows';

jest.mock(
  'electron',
  (): {
    app: { isPackaged: boolean };
    BrowserWindow: { getAllWindows: () => never[] };
  } => ({
    // `@electron-toolkit/utils` reads `app.isPackaged` when it loads.
    app: { isPackaged: false },
    BrowserWindow: { getAllWindows: (): never[] => [] },
  }),
);

const PROJECT_ID = 'search-archive-project';
const ORIGINAL_WORKTREE_ID = '8b0b7b84-8435-4e2e-a438-2997521286a1';
const CONTAINER_ID = ORIGINAL_WORKTREE_ID;
const DISPLAY_NAME = 'narwhal';

let root: string | null = null;
let previousDataDir: string | undefined;
let manifest: ArchivedContainerManifest;
let service: ChatSearchService | null = null;

function createManifest(): ArchivedContainerManifest {
  const createdAt = new Date().toISOString();
  const worktree: WorktreeData = {
    uuid: ORIGINAL_WORKTREE_ID,
    displayName: DISPLAY_NAME,
    branchName: 'feature/without-animal-name',
    createdAt,
  };
  return {
    version: 1,
    kind: 'worktree',
    id: CONTAINER_ID,
    projectId: PROJECT_ID,
    name: 'archived-feature',
    createdAt,
    archivedAt: createdAt,
    retentionDays: 30,
    expiresAt: new Date(Date.now() + 30 * 24 * 60 * 60 * 1000).toISOString(),
    chatCount: 0,
    archivedChatCount: 0,
    executionCount: 0,
    branchName: 'feature/without-animal-name',
    originalWorktree: worktree,
  };
}

async function writeManifest(): Promise<string> {
  const path = getArchivedContainerManifestPath(PROJECT_ID, CONTAINER_ID);
  await mkdir(getWorkspaceDir(PROJECT_ID), { recursive: true });
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, JSON.stringify(manifest), 'utf8');
  return path;
}

function createService(): ChatSearchService {
  return new ChatSearchService({
    dbPath: getChatSearchIndexPath(),
    indexerFactory: (database) => new ChatSearchIndexer(database),
    broadcastUpdated: () => {},
  });
}

function oldContainerEntityDoc(): ChatSearchDoc {
  const archivedAt = Date.parse(manifest.archivedAt);
  return {
    docId: `${PROJECT_ID}/${CONTAINER_ID}/__container__/archived-container`,
    projectId: PROJECT_ID,
    worktreeId: CONTAINER_ID,
    chatId: '__container__',
    source: 'archived-container',
    documentKind: 'archived-container',
    title: manifest.name,
    description: null,
    providerType: null,
    updatedAt: archivedAt,
    archivedAt,
    expiresAt: Date.parse(manifest.expiresAt),
    messageCount: 257,
    body: `${manifest.name}\n${manifest.branchName}`,
  };
}

function unrelatedArchivedChatDoc(index: number): ChatSearchDoc {
  const chatId = `retained-chat-${index}`;
  return {
    docId: `${PROJECT_ID}/${CONTAINER_ID}/${chatId}/archived-container`,
    projectId: PROJECT_ID,
    worktreeId: CONTAINER_ID,
    chatId,
    source: 'archived-container',
    documentKind: 'chat',
    title: `Retained transcript ${index}`,
    description: null,
    providerType: null,
    updatedAt: Date.now() + index,
    archivedAt: Date.parse(manifest.archivedAt),
    expiresAt: Date.parse(manifest.expiresAt),
    messageCount: 1,
    body: `cached transcript ${index} should not be rebuilt`,
  };
}

function readBodyFtsRowid(
  database: DatabaseSync,
  docId: string,
): number | bigint | null {
  const result: unknown = database
    .prepare(
      'SELECT body_fts_rowid AS bodyFtsRowid FROM chat_docs WHERE doc_id = ?',
    )
    .get(docId);
  if (result === undefined) return null;
  const row = requireSqliteRow(result);
  return typeof row.bodyFtsRowid === 'number' ||
    typeof row.bodyFtsRowid === 'bigint'
    ? row.bodyFtsRowid
    : null;
}

function readMessageCount(
  database: DatabaseSync,
  docId: string,
): number | null {
  const result: unknown = database
    .prepare(
      'SELECT message_count AS messageCount FROM chat_docs WHERE doc_id = ?',
    )
    .get(docId);
  if (result === undefined) return null;
  const row = requireSqliteRow(result);
  return typeof row.messageCount === 'number' ? row.messageCount : null;
}

beforeEach(async () => {
  previousDataDir = process.env.CANOPY_DATA_DIR;
  root = await mkdtemp(join(tmpdir(), 'archive-search-'));
  process.env.CANOPY_DATA_DIR = root;
  resetResolvedCanopyDataDirForTests();
  manifest = createManifest();
  await writeManifest();
});

afterEach(async () => {
  if (service) await service.close();
  service = null;
  if (previousDataDir === undefined) delete process.env.CANOPY_DATA_DIR;
  else process.env.CANOPY_DATA_DIR = previousDataDir;
  resetResolvedCanopyDataDirForTests();
  if (root) await rm(root, { recursive: true, force: true });
  root = null;
});

test('searches an archived UUID worktree by its animal display name', async () => {
  service = createService();
  await service.scanAllSources();

  const matches = service.query({ query: DISPLAY_NAME });
  expect(
    matches.some(
      (entry) =>
        entry.documentKind === 'archived-container' &&
        entry.worktreeId === CONTAINER_ID,
    ),
  ).toBe(true);
});

test('refreshes a stale unchanged archive entity without rebuilding its chat docs', async () => {
  const database = openChatSearchDatabase(getChatSearchIndexPath());
  const indexer = new ChatSearchIndexer(database);
  const entityDoc = oldContainerEntityDoc();
  indexer.upsertDoc(entityDoc);
  const retainedDocIds: string[] = [];
  for (let index = 0; index < 250; index += 1) {
    const chatDoc = unrelatedArchivedChatDoc(index);
    indexer.upsertDoc(chatDoc);
    retainedDocIds.push(chatDoc.docId);
  }
  const manifestPath = getArchivedContainerManifestPath(
    PROJECT_ID,
    CONTAINER_ID,
  );
  const fileInfo = await stat(manifestPath);
  indexer.setSourceFingerprint(manifestPath, {
    mtimeMs: Math.trunc(fileInfo.mtimeMs),
    sizeBytes: fileInfo.size,
  });
  const retainedRowidsBefore = retainedDocIds.map((docId) =>
    readBodyFtsRowid(database, docId),
  );
  database.close();

  service = createService();
  await service.scanAllSources();

  expect(
    service
      .query({ query: DISPLAY_NAME })
      .some((entry) => entry.chatId === '__container__'),
  ).toBe(true);
  const entityDocId = entityDoc.docId;
  let entityRowidAfterRefresh: number | bigint | null = null;
  const verifiedDatabase = new DatabaseSync(getChatSearchIndexPath());
  try {
    entityRowidAfterRefresh = readBodyFtsRowid(verifiedDatabase, entityDocId);
    expect(readMessageCount(verifiedDatabase, entityDocId)).toBe(257);
    expect(
      retainedDocIds.map((docId) => readBodyFtsRowid(verifiedDatabase, docId)),
    ).toEqual(retainedRowidsBefore);
  } finally {
    verifiedDatabase.close();
  }

  await service.scanAllSources();
  const idempotenceDatabase = new DatabaseSync(getChatSearchIndexPath());
  try {
    expect(readBodyFtsRowid(idempotenceDatabase, entityDocId)).toBe(
      entityRowidAfterRefresh,
    );
    expect(readMessageCount(idempotenceDatabase, entityDocId)).toBe(257);
    expect(
      retainedDocIds.map((docId) =>
        readBodyFtsRowid(idempotenceDatabase, docId),
      ),
    ).toEqual(retainedRowidsBefore);
  } finally {
    idempotenceDatabase.close();
  }
});

test('an unreadable unchanged archive does not stop the one-time refresh of the others', async () => {
  const database = openChatSearchDatabase(getChatSearchIndexPath());
  const indexer = new ChatSearchIndexer(database);
  indexer.upsertDoc(oldContainerEntityDoc());
  const goodPath = getArchivedContainerManifestPath(PROJECT_ID, CONTAINER_ID);
  const goodInfo = await stat(goodPath);
  indexer.setSourceFingerprint(goodPath, {
    mtimeMs: Math.trunc(goodInfo.mtimeMs),
    sizeBytes: goodInfo.size,
  });
  // Unreadable archives sort before and after the good one.
  for (const corruptId of [
    '00000000-0000-4000-8000-000000000001',
    'ffffffff-ffff-4fff-bfff-ffffffffffff',
  ]) {
    const corruptPath = getArchivedContainerManifestPath(PROJECT_ID, corruptId);
    await mkdir(dirname(corruptPath), { recursive: true });
    await writeFile(corruptPath, '{ not json', 'utf8');
    const corruptInfo = await stat(corruptPath);
    indexer.setSourceFingerprint(corruptPath, {
      mtimeMs: Math.trunc(corruptInfo.mtimeMs),
      sizeBytes: corruptInfo.size,
    });
  }
  database.close();

  service = createService();
  await service.scanAllSources();
  expect(
    service
      .query({ query: DISPLAY_NAME })
      .some((entry) => entry.chatId === '__container__'),
  ).toBe(true);
});
