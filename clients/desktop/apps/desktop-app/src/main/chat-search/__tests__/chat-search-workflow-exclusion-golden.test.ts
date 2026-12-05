/**
 * Workflow assistant chats never stay in the on-disk chat search index
 * (CAN-8244, workflow assistant history phase 01c). Through the real schema
 * opener and search service:
 * - an index another schema version wrote is deleted with its sidecars, so
 *   no earlier text survives in freed pages or WAL frames
 * - a file that can't be deleted is never rebuilt in place; search serves
 *   memory instead
 * - the startup purge (`const chatSearch = getChatSearchService()`, then
 *   `chatSearch.purgeStaleStorage()` once startup work unlocks) deletes the
 *   index builds before schema 12 wrote at its old path, every sidecar
 *   included, again after a downgrade, and leaves the live index alone
 * - the index worker's opener fails closed instead of moving the index to a
 *   temporary file when the old file can't be deleted
 * - live indexing writes an ordinary chat but never a workflow chat
 */
import type * as NodeFs from 'node:fs';

const mockRmFailures = new Set<string>();
jest.mock('node:fs', () => {
  const actual: typeof NodeFs = jest.requireActual('node:fs');
  return {
    ...actual,
    rmSync: (path: string, options?: object): void => {
      if (mockRmFailures.has(path))
        throw Object.assign(new Error('EBUSY'), { code: 'EBUSY' });
      actual.rmSync(path, options);
    },
  };
});
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type { ChatTabsFile } from '@canopy/desktop-shared/types';
import {
  CHAT_SEARCH_SCHEMA_VERSION,
  ChatSearchIndexPurgeError,
  openChatSearchDatabase,
} from '../schema';
import { ChatSearchService } from '../service';
import { ChatSearchIndexer } from '../indexer';

const SECRET = 'orgsecretworkflowphrase';

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'chat-search-v11-'));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

function rawBytes(dbPath: string): string {
  return ['', '-wal', '-shm', '-journal']
    .map((suffix) => dbPath + suffix)
    .filter((path) => existsSync(path))
    .map((path) => readFileSync(path).toString('latin1'))
    .join('');
}

function tabs(text: string): ChatTabsFile {
  return {
    version: 1,
    activeTabId: 'c1',
    tabs: [
      {
        id: 'c1',
        title: 'Workflow chat',
        createdAt: '2026-11-28T10:00:00.000Z',
        messages: [
          {
            id: 'm1',
            role: 'user',
            timestamp: 1,
            blocks: [{ type: 'text', text }],
          },
        ],
      },
    ],
  };
}

describe('chat search schema 12', () => {
  it('is version 12', () => {
    expect(CHAT_SEARCH_SCHEMA_VERSION).toBe(12);
  });

  it('deletes a version 11 file and its sidecars instead of rebuilding inside it', () => {
    const dbPath = join(dir, 'derived', 'chat-search.sqlite');
    const old = openChatSearchDatabase(dbPath);
    old.exec(
      `UPDATE search_meta SET value = '11' WHERE key = 'schema_version'`,
    );
    for (let i = 0; i < 200; i += 1)
      old
        .prepare('INSERT INTO chat_fts (doc_id, title, body) VALUES (?, ?, ?)')
        .run(`d${i}`, 't', `${SECRET} ${'pad '.repeat(200)}`);
    old.exec('DELETE FROM chat_fts');
    old.close();
    expect(rawBytes(dbPath)).toContain(SECRET);

    const db = openChatSearchDatabase(dbPath);
    const row: unknown = db
      .prepare(`SELECT value FROM search_meta WHERE key = 'schema_version'`)
      .get();
    expect(row).toEqual({ value: '12' });
    db.close();
    expect(rawBytes(dbPath)).not.toContain(SECRET);
  });

  it('keeps a current version 12 file', () => {
    const dbPath = join(dir, 'chat-search.sqlite');
    const first = openChatSearchDatabase(dbPath);
    first
      .prepare('INSERT INTO chat_fts (doc_id, title, body) VALUES (?, ?, ?)')
      .run('keep', 't', 'keptbody');
    first.close();
    const second = openChatSearchDatabase(dbPath);
    expect(
      second.prepare(`SELECT doc_id FROM chat_fts WHERE doc_id = 'keep'`).get(),
    ).toEqual({ doc_id: 'keep' });
    second.close();
  });

  it('never writes workflow assistant chats to the index', async () => {
    const dbPath = join(dir, 'chat-search.sqlite');
    const service = new ChatSearchService({
      dbPath,
      debounceMs: 0,
      indexerFactory: (db: DatabaseSync): ChatSearchIndexer =>
        new ChatSearchIndexer(db),
      broadcastUpdated: (): void => undefined,
    });
    await service.projectLiveTabs(
      'pipeline-editor',
      'wf-00000000-0000-4000-8000-000000000000',
      tabs(SECRET),
      undefined,
    );
    service.indexLiveTabs('pipeline-editor', 'pipeline-editor', tabs(SECRET));
    await service.projectLiveTabs(
      'project-1',
      'wt-1',
      tabs('ordinaryvisibleword'),
      undefined,
    );
    await service.flushPendingUpdates();
    await service.close();
    const bytes = rawBytes(dbPath);
    expect(bytes).not.toContain(SECRET);
    expect(bytes).toContain('ordinaryvisibleword');
  });

  it('serves an in-memory index instead of rebuilding a file it cannot delete', () => {
    const dbPath = join(dir, 'chat-search.sqlite');
    const old = openChatSearchDatabase(dbPath);
    old.exec(
      `UPDATE search_meta SET value = '11' WHERE key = 'schema_version'`,
    );
    old
      .prepare('INSERT INTO chat_fts (doc_id, title, body) VALUES (?, ?, ?)')
      .run('d', 't', SECRET);
    old.close();
    mockRmFailures.add(dbPath);
    try {
      const db = openChatSearchDatabase(dbPath);
      const files: unknown[] = db.prepare('PRAGMA database_list').all();
      expect(files).toEqual([
        expect.objectContaining({ name: 'main', file: '' }),
      ]);
      db.close();
    } finally {
      mockRmFailures.clear();
    }
    const reopened = new DatabaseSync(dbPath, { readOnly: true });
    expect(
      reopened
        .prepare(`SELECT value FROM search_meta WHERE key = 'schema_version'`)
        .get(),
    ).toEqual({ value: '11' });
    reopened.close();
  });

  function serviceAt(dbPath: string, legacyDbPath: string): ChatSearchService {
    return new ChatSearchService({
      dbPath,
      legacyDbPath,
      indexerFactory: (db: DatabaseSync): ChatSearchIndexer =>
        new ChatSearchIndexer(db),
      broadcastUpdated: (): void => undefined,
    });
  }

  it('deletes the legacy index and every sidecar at startup', async () => {
    const legacyDbPath = join(dir, 'derived', 'chat-search.sqlite');
    const old = openChatSearchDatabase(legacyDbPath);
    old
      .prepare('INSERT INTO chat_fts (doc_id, title, body) VALUES (?, ?, ?)')
      .run('d', 't', SECRET);
    old.close();
    writeFileSync(`${legacyDbPath}-wal`, SECRET);
    writeFileSync(`${legacyDbPath}-shm`, SECRET);
    writeFileSync(`${legacyDbPath}-journal`, SECRET);
    for (const suffix of ['', '-wal', '-shm', '-journal'])
      expect(existsSync(legacyDbPath + suffix)).toBe(true);
    const service = serviceAt(
      join(dir, 'derived', 'chat-search-v11.sqlite'),
      legacyDbPath,
    );
    await service.purgeStaleStorage();
    await service.close();
    for (const suffix of ['', '-wal', '-shm', '-journal'])
      expect(existsSync(legacyDbPath + suffix)).toBe(false);
  });

  it('deletes a leftover sidecar when the old main file is already gone', async () => {
    const legacyDbPath = join(dir, 'chat-search.sqlite');
    writeFileSync(`${legacyDbPath}-wal`, SECRET);
    const service = serviceAt(
      join(dir, 'chat-search-v11.sqlite'),
      legacyDbPath,
    );
    await service.purgeStaleStorage();
    await service.close();
    expect(existsSync(`${legacyDbPath}-wal`)).toBe(false);
  });

  it('cleans up again after a downgrade rewrites the old index', async () => {
    const dbPath = join(dir, 'chat-search-v11.sqlite');
    const legacyDbPath = join(dir, 'chat-search.sqlite');
    await serviceAt(dbPath, legacyDbPath).purgeStaleStorage();
    // An earlier build runs again and indexes workflow chats at its own path.
    const downgraded = new DatabaseSync(legacyDbPath);
    downgraded.exec('CREATE TABLE notes (body TEXT)');
    downgraded.prepare('INSERT INTO notes (body) VALUES (?)').run(SECRET);
    downgraded.close();
    const service = serviceAt(dbPath, legacyDbPath);
    await service.purgeStaleStorage();
    await service.close();
    expect(existsSync(legacyDbPath)).toBe(false);
  });

  it('leaves the live index alone at startup', async () => {
    const dbPath = join(dir, 'chat-search-v11.sqlite');
    const current = openChatSearchDatabase(dbPath);
    current
      .prepare('INSERT INTO chat_fts (doc_id, title, body) VALUES (?, ?, ?)')
      .run('keep', 't', 'keptbody');
    current.close();
    const service = serviceAt(dbPath, join(dir, 'chat-search.sqlite'));
    await service.purgeStaleStorage();
    await service.close();
    expect(rawBytes(dbPath)).toContain('keptbody');
  });

  it('fails the worker open instead of serving another file when the old index survives', () => {
    const dbPath = join(dir, 'chat-search.sqlite');
    const old = openChatSearchDatabase(dbPath);
    old.exec(
      `UPDATE search_meta SET value = '11' WHERE key = 'schema_version'`,
    );
    old.close();
    mockRmFailures.add(dbPath);
    try {
      expect(() =>
        openChatSearchDatabase(dbPath, { failIfUnpurgeable: true }),
      ).toThrow(ChatSearchIndexPurgeError);
    } finally {
      mockRmFailures.clear();
    }
  });

  it('still falls back when the index folder is a regular file', () => {
    const blocker = join(dir, 'derived');
    writeFileSync(blocker, 'not a folder');
    const db = openChatSearchDatabase(join(blocker, 'chat-search-v11.sqlite'), {
      failIfUnpurgeable: true,
    });
    const files: unknown[] = db.prepare('PRAGMA database_list').all();
    expect(files).toEqual([
      expect.objectContaining({ name: 'main', file: '' }),
    ]);
    db.close();
  });
});
