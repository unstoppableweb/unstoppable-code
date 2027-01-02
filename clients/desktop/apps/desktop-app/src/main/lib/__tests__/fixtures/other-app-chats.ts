import { createHash } from 'node:crypto';
import { mkdir, readdir, readFile, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { readOpenCodeSessions } from '@canopy/core-runtime/node/external-projects/opencode-store';
import {
  MAX_STORE_DB_BYTES,
  withSqliteSnapshot,
} from '@canopy/core-runtime/node/external-projects/sqlite-snapshot';
import { readT3CodeThreads } from '@canopy/core-runtime/node/external-projects/t3code-store';
import { StoreReadRunner } from '../../../external-projects/store-read-runner';
import type { DiscoveredSession } from '../../../external-projects/types';

const AT = '2026-12-01T10:00:00.000Z';

export interface OtherAppChats {
  readonly sessions: DiscoveredSession[];
  readonly claudeFile: string;
  readonly snapshot: () => Promise<Record<string, string>>;
}

async function writeLines(file: string, lines: unknown[]): Promise<void> {
  await mkdir(path.dirname(file), { recursive: true });
  await writeFile(
    file,
    lines.map((line) => `${JSON.stringify(line)}\n`).join(''),
  );
}

async function writeDatabase(
  file: string,
  fill: (db: DatabaseSync) => void,
): Promise<void> {
  await mkdir(path.dirname(file), { recursive: true });
  const db = new DatabaseSync(file);
  try {
    fill(db);
  } finally {
    db.close();
  }
}

export async function writeOtherAppChats(
  home: string,
  folder: string,
): Promise<OtherAppChats> {
  const claudeFile = path.join(
    home,
    '.claude',
    'projects',
    'original-folder',
    'claude-original.jsonl',
  );
  const codexFile = path.join(
    home,
    '.codex',
    'sessions',
    'rollout-codex-original.jsonl',
  );
  const openCodeFile = path.join(home, 'share', 'opencode', 'opencode.db');
  const t3File = path.join(home, '.t3', 'userdata', 'state.sqlite');
  await writeLines(claudeFile, [
    {
      type: 'user',
      uuid: '11111111-1111-4111-8111-111111111111',
      sessionId: 'claude-original',
      cwd: folder,
      timestamp: AT,
      message: { role: 'user', content: 'said in claude-original' },
    },
  ]);
  await writeLines(codexFile, [
    {
      type: 'session_meta',
      timestamp: AT,
      payload: {
        id: 'codex-original',
        cwd: folder,
        originator: 'codex_cli_rs',
        timestamp: AT,
      },
    },
    {
      type: 'response_item',
      timestamp: AT,
      payload: {
        type: 'message',
        role: 'user',
        content: [{ type: 'input_text', text: 'said in codex-original' }],
      },
    },
  ]);
  await writeDatabase(openCodeFile, (db) => {
    db.exec(
      'create table session_message (id, session_id, type, seq, time_created, data)',
    );
    db.prepare('insert into session_message values (?, ?, ?, ?, ?, ?)').run(
      'message-1',
      'opencode-original',
      'user',
      1,
      1,
      JSON.stringify({ text: 'said in opencode-original' }),
    );
  });
  await writeDatabase(t3File, (db) => {
    db.exec(`
      create table orchestration_v2_projection_messages
        (message_id, thread_id, role, created_at, payload_json);
      create table orchestration_v2_projection_turn_items
        (turn_item_id, thread_id, ordinal, type, payload_json);
    `);
    db.prepare(
      'insert into orchestration_v2_projection_messages values (?, ?, ?, ?, ?)',
    ).run(
      'message-1',
      't-three-original',
      'user',
      AT,
      JSON.stringify({ text: 'said in t-three-original' }),
    );
  });

  const session = async (
    fields: Pick<
      DiscoveredSession,
      'id' | 'provider' | 'surface' | 'kind' | 'sourcePath'
    >,
  ): Promise<DiscoveredSession> => ({
    ...fields,
    cwd: folder,
    title: fields.id,
    startedAt: AT,
    lastActivityAt: AT,
    sizeBytes: (await stat(fields.sourcePath)).size,
    native: true,
  });
  return {
    claudeFile,
    sessions: await Promise.all([
      session({
        id: 'claude-original',
        provider: 'claude',
        surface: 'claude-code',
        kind: 'claude-jsonl',
        sourcePath: claudeFile,
      }),
      session({
        id: 'codex-original',
        provider: 'codex',
        surface: 'codex-cli',
        kind: 'codex-rollout',
        sourcePath: codexFile,
      }),
      session({
        id: 'opencode-original',
        provider: 'opencode',
        surface: 'opencode',
        kind: 'opencode-session',
        sourcePath: openCodeFile,
      }),
      session({
        id: 't-three-original',
        provider: 't3code',
        surface: 't3-code',
        kind: 't3-thread',
        sourcePath: t3File,
      }),
    ]),
    snapshot: async () => {
      const files: Record<string, string> = {};
      for (const entry of await readdir(home, {
        recursive: true,
        withFileTypes: true,
      })) {
        if (!entry.isFile()) continue;
        const file = path.join(entry.parentPath, entry.name);
        files[file] = createHash('sha256')
          .update(await readFile(file))
          .digest('hex');
      }
      return files;
    },
  };
}

export function readStoresInThisProcess(): void {
  jest
    .spyOn(StoreReadRunner.prototype, 'read')
    .mockImplementation(async (request) => ({
      ok: true,
      data: await withSqliteSnapshot(
        request.dbPath,
        { maxBytes: MAX_STORE_DB_BYTES },
        (db) => {
          if (request.mode === 'threads')
            return readT3CodeThreads(db, request.threadIds);
          if (request.mode === 'sessions')
            return readOpenCodeSessions(db, request.sessionIds);
          throw new Error('Only the chats of a store are read here');
        },
      ),
    }));
}
