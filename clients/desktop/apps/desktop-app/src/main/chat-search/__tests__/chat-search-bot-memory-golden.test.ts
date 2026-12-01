/**
 * Bot memory stays on this computer in paired chat search (CAN-8201, phase
 * 02 R5-D05). The real index keeps a Bot chat's memory tool output, so a
 * local query finds it and shows it; the paired filter drops a Bot hit that
 * only memory text matches and an excerpt that shows memory text. A non-Bot
 * chat's results reach a paired desktop unchanged.
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import type {
  PersistedChatMessage,
  PersistedChatTab,
} from '@canopy/desktop-shared/types';
import { buildChatSearchDoc, ChatSearchIndexer } from '../indexer';
import {
  queryChatSearchDatabase,
  withoutBotMemorySearchMatches,
} from '../query';
import { openChatSearchDatabase } from '../schema';
import { requireSqliteRow } from '../sqlite-rows';

const NOTE = 'notemarker8201search';
const VISIBLE = 'visibleword8201search';
const BOT_PROJECT_ID = 'app-advisor';
const OTHER_PROJECT_ID = 'project-search-1';

function messages(): PersistedChatMessage[] {
  return [
    {
      id: 'm-user',
      role: 'user',
      timestamp: 1,
      blocks: [
        {
          type: 'text',
          // Words enough that the excerpt around VISIBLE ends before memory.
          text: `Please remember ${VISIBLE} ${'filler '.repeat(60)}`,
        },
      ],
    },
    {
      id: 'm-call',
      role: 'assistant',
      timestamp: 2,
      blocks: [
        {
          type: 'tool_use',
          toolUseId: 'call-1',
          toolName: 'mcp__canopy__ReadMemory',
          input: '{"path":"notes.md"}',
        },
        {
          type: 'tool_result',
          toolUseId: 'call-1',
          toolName: 'mcp__canopy__ReadMemory',
          output: `The saved note says ${NOTE} and more`,
          isError: false,
        },
      ],
    },
  ];
}

function tab(id: string): PersistedChatTab {
  return {
    id,
    title: 'Memory chat',
    createdAt: '2026-11-28T10:00:00.000Z',
    messages: messages(),
  };
}

function pairedResults(value: unknown): unknown[] {
  const results: unknown =
    typeof value === 'object' && value !== null
      ? Reflect.get(value, 'results')
      : undefined;
  return Array.isArray(results) ? results : [];
}

describe('Bot memory in paired chat search (CAN-8201)', () => {
  let directory = '';
  let db: DatabaseSync;

  beforeEach(() => {
    directory = mkdtempSync(join(tmpdir(), 'chat-search-bot-memory-'));
    db = openChatSearchDatabase(join(directory, 'index.sqlite'));
    const indexer = new ChatSearchIndexer(db);
    indexer.upsertDoc(
      buildChatSearchDoc(BOT_PROJECT_ID, 'global', 'live', tab('bot-chat')),
    );
    indexer.upsertDoc(
      buildChatSearchDoc(OTHER_PROJECT_ID, 'wt-1', 'live', tab('other-chat')),
    );
  });

  afterEach(() => {
    db.close();
    rmSync(directory, { recursive: true, force: true });
  });

  const readBodies = (docId: string): string[] =>
    db
      .prepare('SELECT body FROM chat_fts WHERE doc_id = ?')
      .all(docId)
      .map((row) => String(requireSqliteRow(row).body));

  const local = (query: string): ReturnType<typeof queryChatSearchDatabase> =>
    queryChatSearchDatabase(db, { query });

  it('finds and shows Bot memory text in a local search', () => {
    const hits = local(NOTE);
    const bot = hits.find((hit) => hit.projectId === BOT_PROJECT_ID);
    expect(bot?.snippet).toContain(NOTE);
    // The index marks never reach a person's screen.
    expect(bot?.snippet).not.toMatch(/[]/);
  });

  it('drops a Bot hit that only memory text matches from paired results', () => {
    const response = { results: local(NOTE) };
    const paired = withoutBotMemorySearchMatches(readBodies, response, NOTE);
    const text = JSON.stringify(paired);
    expect(
      JSON.stringify(
        response.results.filter((hit) => hit.projectId === BOT_PROJECT_ID),
      ),
    ).toContain(NOTE);
    expect(text).not.toContain('bot-chat');
    // The non-Bot control keeps its hit and excerpt.
    expect(text).toContain('other-chat');
    expect(text).toContain(NOTE);
  });

  it('keeps a Bot hit outside memory text, without an excerpt that shows memory', () => {
    const response = { results: local(VISIBLE) };
    const paired = pairedResults(
      withoutBotMemorySearchMatches(readBodies, response, VISIBLE),
    );
    const pairedBot = JSON.stringify(
      paired.find((hit) => JSON.stringify(hit).includes('bot-chat')),
    );
    expect(pairedBot).toContain(VISIBLE);
    expect(pairedBot).not.toContain(NOTE);
  });

  it("returns a non-Bot chat's paired results unchanged", () => {
    const response = {
      results: local(NOTE).filter((hit) => hit.projectId === OTHER_PROJECT_ID),
    };
    expect(withoutBotMemorySearchMatches(readBodies, response, NOTE)).toBe(
      response,
    );
  });

  it('drops a Bot hit whose index body cannot be read', () => {
    const response = { results: local(VISIBLE) };
    const paired = withoutBotMemorySearchMatches(
      () => {
        throw new Error('unreadable');
      },
      response,
      VISIBLE,
    );
    expect(JSON.stringify(paired)).not.toContain('bot-chat');
    expect(JSON.stringify(paired)).toContain('other-chat');
  });
});
