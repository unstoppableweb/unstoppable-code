import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import type { PersistedChatTab } from '@canopy/agent-transcript/chat-state/types';
import {
  buildChatChildSearchDoc,
  buildChatSearchDoc,
  ChatSearchIndexer,
  type ChatSearchDoc,
} from '@canopy/core-runtime/node/chat/search/indexer';
import { queryChatSearchDatabase } from '@canopy/core-runtime/node/chat/search/query';
import { openChatSearchDatabase } from '@canopy/core-runtime/node/chat/search/schema';

const PROJECT = 'project-1';
const OTHER_PROJECT = 'project-2';
const WORKTREE = 'worktree-1';
const CHAT = 'chat-1';
const CREATED_AT = '2026-12-14T10:00:00.000Z';
const ARCHIVED_AT = '2026-12-14T11:00:00.000Z';
const SAVED_AT = Date.parse(CREATED_AT);
const NOW = Date.parse('2026-12-14T12:00:00.000Z');
const WORDS = [
  'savedtext',
  'neighbortext',
  'runninganswer',
  'childresult',
  'newtext',
];

type Write = (indexer: ChatSearchIndexer) => void;

const chatTab = (id: string, text: string): PersistedChatTab => ({
  id,
  title: 'Savedchat',
  createdAt: CREATED_AT,
  messages: [
    {
      id: `${id}-m1`,
      role: 'user',
      timestamp: SAVED_AT,
      blocks: [{ type: 'text', text }],
    },
  ],
});

const liveDoc = (
  id: string,
  text: string,
  changes: Partial<ChatSearchDoc> = {},
  projectId = PROJECT,
): ChatSearchDoc => ({
  ...buildChatSearchDoc(projectId, WORKTREE, 'live', chatTab(id, text)),
  ...changes,
});

const RUNNING = {
  committedFingerprint: 'committed-1',
  activeBody: 'Assistant: runninganswer',
};
const SAVED = liveDoc(CHAT, 'savedtext', RUNNING);
const UPDATED = liveDoc(CHAT, 'savedtext', {
  ...RUNNING,
  updatedAt: SAVED_AT + 1_000,
  messageCount: 2,
});
const NEIGHBOR = liveDoc('chat-2', 'neighbortext');
const ARCHIVED = buildChatSearchDoc(
  PROJECT,
  WORKTREE,
  'worktree-archive',
  chatTab(CHAT, 'savedtext'),
  ARCHIVED_AT,
);
const MOVED = liveDoc(CHAT, 'savedtext', {}, OTHER_PROJECT);

const writeChild = (
  indexer: ChatSearchIndexer,
  parent: ChatSearchDoc,
): void => {
  const stage = indexer.beginChildDocumentStage(parent.docId);
  indexer.stageChildDocument(
    stage,
    buildChatChildSearchDoc(
      parent,
      {
        kind: 'delegation',
        chatId: parent.chatId,
        delegationId: 'delegation-1',
        runGeneration: 1,
      },
      'child-1',
      'Assistant: childresult',
    ),
  );
  if (!indexer.commitChildDocumentStage(stage))
    throw new Error('The sub-agent was not indexed');
};

const removeLive: Write = (indexer) =>
  indexer.deleteChatDoc(PROJECT, WORKTREE, CHAT, 'live');
const removeArchived: Write = (indexer) =>
  indexer.deleteChatDoc(PROJECT, WORKTREE, CHAT, 'worktree-archive');
const reindex =
  (...tabs: PersistedChatTab[]): Write =>
  (indexer) =>
    indexer.replaceLiveTabs(PROJECT, WORKTREE, {
      version: 1,
      activeTabId: CHAT,
      tabs,
    });

const found = (
  db: DatabaseSync,
  query: string,
): ReturnType<typeof queryChatSearchDatabase> =>
  queryChatSearchDatabase(db, { query }, NOW);

const contents = (db: DatabaseSync): unknown => {
  db.exec(`INSERT INTO chat_fts (chat_fts) VALUES ('integrity-check')`);
  return {
    chats: db
      .prepare('SELECT * FROM chat_docs ORDER BY doc_id')
      .all()
      .map((chat) =>
        Object.fromEntries(
          Object.entries(chat).filter(([name]) => !name.endsWith('_fts_rowid')),
        ),
      ),
    texts: db
      .prepare(
        `SELECT f.doc_id, f.title, f.body,
                f.rowid IS d.body_fts_rowid AS is_saved_text,
                f.rowid IS d.active_fts_rowid AS is_running_turn
         FROM chat_fts f LEFT JOIN chat_docs d ON d.doc_id = f.doc_id
         ORDER BY f.doc_id, is_running_turn, f.body`,
      )
      .all(),
    found: WORDS.map((word) => [
      found(db, word),
      queryChatSearchDatabase(db, { query: word, projectId: PROJECT }, NOW),
    ]),
  };
};

const newIndex = (...writes: Write[]): unknown => {
  const db = openChatSearchDatabase(':memory:');
  try {
    const indexer = new ChatSearchIndexer(db);
    for (const write of writes) write(indexer);
    return contents(db);
  } finally {
    db.close();
  }
};

const chat =
  (doc: ChatSearchDoc): Write =>
  (indexer) =>
    indexer.upsertDoc(doc);
const child =
  (parent: ChatSearchDoc): Write =>
  (indexer) =>
    writeChild(indexer, parent);

export function registerChatSearchKeptTextSuite(): void {
  describe('CAN-9913: a chat whose search text did not change', () => {
    let root: string;
    let db: DatabaseSync;
    let indexer: ChatSearchIndexer;

    const open = (): void => {
      db = openChatSearchDatabase(join(root, 'index.sqlite'));
      indexer = new ChatSearchIndexer(db);
    };

    const savedRow = (doc: ChatSearchDoc): unknown =>
      db
        .prepare('SELECT body_fts_rowid AS id FROM chat_docs WHERE doc_id = ?')
        .get(doc.docId)?.id;

    const keepsText = (doc: ChatSearchDoc): boolean => {
      const before = savedRow(doc);
      indexer.upsertDoc(doc);
      return savedRow(doc) === before;
    };

    const damage = (sql: string): void => {
      expect(db.prepare(sql).run(SAVED.docId).changes).toBe(1);
    };

    beforeEach(async () => {
      root = await mkdtemp(join(tmpdir(), 'kept-search-text-'));
      open();
      indexer.upsertDoc(SAVED);
      writeChild(indexer, SAVED);
      indexer.upsertDoc(NEIGHBOR);
    });

    afterEach(async () => {
      db.close();
      await rm(root, { recursive: true, force: true });
    });

    it('keeps the text and updates everything a result shows or filters on', () => {
      const changed = liveDoc(CHAT, 'savedtext', {
        description: 'Newdescription',
        providerType: 'codex',
        updatedAt: SAVED_AT + 2_000,
        archivedAt: SAVED_AT + 1_000,
        expiresAt: NOW + 1,
        messageCount: 9,
        reviewStatus: 'pending',
        transcriptFingerprint: 'transcript-2',
        committedFingerprint: 'committed-2',
        activeBody: 'Assistant: runninganswer newtext',
      });
      expect(keepsText(changed)).toBe(true);
      expect(contents(db)).toEqual(
        newIndex(chat(changed), child(changed), chat(NEIGHBOR)),
      );
      expect(found(db, 'childresult')).toMatchObject([
        { chatId: CHAT, updatedAt: SAVED_AT + 2_000, messageCount: 9 },
      ]);

      const ended = liveDoc(CHAT, 'savedtext');
      expect(keepsText(ended)).toBe(true);
      expect(found(db, 'runninganswer')).toEqual([]);
      expect(contents(db)).toEqual(
        newIndex(chat(ended), child(ended), chat(NEIGHBOR)),
      );

      const expired = liveDoc(CHAT, 'savedtext', { expiresAt: NOW });
      expect(keepsText(expired)).toBe(true);
      expect(found(db, 'savedtext')).toEqual([]);
      expect(found(db, 'childresult')).toEqual([]);
    });

    it.each<[name: string, change: Partial<ChatSearchDoc>]>([
      ['title', { title: 'Renamedchat' }],
      ['title in capitals', { title: 'SAVEDCHAT' }],
      ['text', { body: 'User: newtext' }],
      ['text in capitals', { body: 'User: SAVEDTEXT' }],
      ['text with one more space', { body: `${SAVED.body} ` }],
    ])('writes a chat again with a new %s', (_name, change) => {
      const changed = { ...UPDATED, ...change };

      expect(keepsText(changed)).toBe(false);
      expect(contents(db)).toEqual(
        newIndex(chat(changed), child(changed), chat(NEIGHBOR)),
      );
    });

    const savedText = `rowid = (
      SELECT body_fts_rowid FROM chat_docs WHERE doc_id = ?)`;
    const runningText = `rowid = (
      SELECT active_fts_rowid FROM chat_docs WHERE doc_id = ?)`;
    it.each<[name: string, damages: string[]]>([
      ['has no text', [`DELETE FROM chat_fts WHERE ${savedText}`]],
      [
        'has no text and no link to it',
        [
          `DELETE FROM chat_fts WHERE ${savedText}`,
          'UPDATE chat_docs SET body_fts_rowid = NULL WHERE doc_id = ?',
        ],
      ],
      [
        'has another text',
        [`UPDATE chat_fts SET body = 'User: oldtext' WHERE ${savedText}`],
      ],
      [
        'has another title beside its text',
        [`UPDATE chat_fts SET title = 'Oldtitle' WHERE ${savedText}`],
      ],
      [
        'names its text as the running turn',
        [
          `DELETE FROM chat_fts WHERE ${runningText}`,
          `UPDATE chat_docs SET active_fts_rowid = body_fts_rowid
           WHERE doc_id = ?`,
        ],
      ],
    ])('writes a chat again when the index %s', (_name, damages) => {
      damages.forEach(damage);

      expect(keepsText(UPDATED)).toBe(false);
      expect(contents(db)).toEqual(
        newIndex(chat(UPDATED), child(UPDATED), chat(NEIGHBOR)),
      );
    });

    it('gives a chat its own text when it was linked to the same text of another chat', () => {
      const twin = liveDoc('chat-3', 'savedtext');
      const last = liveDoc('chat-4', 'neighbortext');
      indexer.upsertDoc(twin);
      indexer.upsertDoc(last);
      damage(`DELETE FROM chat_fts WHERE ${savedText}`);
      db.prepare(
        'UPDATE chat_docs SET body_fts_rowid = ? WHERE doc_id = ?',
      ).run(Number(savedRow(twin)), SAVED.docId);

      expect(keepsText(UPDATED)).toBe(false);
      indexer.upsertDoc(twin);
      expect(contents(db)).toEqual(
        newIndex(...[UPDATED, twin, last, NEIGHBOR].map(chat), child(UPDATED)),
      );
    });

    it.each<[name: string, linkedTo: ChatSearchDoc | null]>([
      ['is gone', null],
      ['is the text of another chat', NEIGHBOR],
    ])('writes the running turn again when its text %s', (_name, linkedTo) => {
      damage(`DELETE FROM chat_fts WHERE ${runningText}`);
      if (linkedTo)
        db.prepare(
          'UPDATE chat_docs SET active_fts_rowid = ? WHERE doc_id = ?',
        ).run(Number(savedRow(linkedTo)), SAVED.docId);

      expect(keepsText(UPDATED)).toBe(true);
      expect(contents(db)).toEqual(
        newIndex(chat(UPDATED), child(UPDATED), chat(NEIGHBOR)),
      );
    });

    it('leaves the index as it was when an update fails part-way', () => {
      const before = contents(db);
      db.exec(`CREATE TRIGGER update_fails
        AFTER UPDATE OF active_fts_rowid ON chat_docs
        BEGIN SELECT RAISE(ABORT, 'update stopped'); END`);

      expect(() => indexer.upsertDoc(UPDATED)).toThrow('update stopped');
      db.exec('DROP TRIGGER update_fails');
      expect(contents(db)).toEqual(before);

      expect(keepsText(UPDATED)).toBe(true);
      expect(contents(db)).toEqual(
        newIndex(chat(UPDATED), child(UPDATED), chat(NEIGHBOR)),
      );
    });

    it('updates a file whose chats were stored without the newer columns', () => {
      indexer.deleteWorktreeDocs(PROJECT, WORKTREE);
      indexer.upsertDoc(liveDoc(CHAT, 'savedtext'));
      indexer.upsertDoc(NEIGHBOR);
      db.exec('DROP INDEX idx_chat_docs_parent');
      for (const column of [
        'committed_fingerprint',
        'active_fts_rowid',
        'parent_doc_id',
        'delegation_id',
        'run_generation',
      ])
        db.exec(`ALTER TABLE chat_docs DROP COLUMN ${column}`);
      db.close();
      open();

      expect(keepsText(UPDATED)).toBe(true);
      expect(contents(db)).toEqual(newIndex(chat(UPDATED), chat(NEIGHBOR)));
    });

    it.each<[name: string, change: Write[], left: Write[]]>([
      ['is deleted', [removeLive], [chat(NEIGHBOR)]],
      [
        'is archived',
        [chat(ARCHIVED), chat(ARCHIVED), removeLive],
        [chat(ARCHIVED), chat(NEIGHBOR)],
      ],
      [
        'is archived and restored',
        [
          chat(ARCHIVED),
          removeLive,
          chat(ARCHIVED),
          chat(UPDATED),
          removeArchived,
        ],
        [chat(UPDATED), chat(NEIGHBOR)],
      ],
      [
        'moves to another project',
        [chat(MOVED), removeLive],
        [chat(MOVED), chat(NEIGHBOR)],
      ],
      [
        'is indexed again with all chats',
        [reindex(chatTab(CHAT, 'newtext'), chatTab('chat-2', 'neighbortext'))],
        [
          chat(liveDoc(CHAT, 'newtext')),
          child(liveDoc(CHAT, 'newtext')),
          chat(NEIGHBOR),
        ],
      ],
      [
        'is missing when all chats are indexed again',
        [reindex(chatTab('chat-2', 'neighbortext'))],
        [chat(NEIGHBOR)],
      ],
      [
        'loses its worktree',
        [
          chat(MOVED),
          (index): void => index.deleteWorktreeDocs(PROJECT, WORKTREE),
        ],
        [chat(MOVED)],
      ],
      [
        'loses its project',
        [chat(MOVED), (index): void => index.deleteWorkspaceDocs(PROJECT)],
        [chat(MOVED)],
      ],
    ])('leaves no old text when the chat %s', (_name, change, left) => {
      expect(keepsText(UPDATED)).toBe(true);

      for (const write of change) write(indexer);

      expect(contents(db)).toEqual(newIndex(...left));
    });
  });
}
