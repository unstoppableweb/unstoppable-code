import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

export interface CloudTurnNotice {
  kind: 'capability_copy_stale';
  name: string;
}

export const MAX_NOTED_TURNS_PER_CHAT = 20;
export const MAX_NOTICES_PER_TURN = 5;
export const MAX_NOTED_CHATS = 500;
const MAX_NAME_LENGTH = 256;

interface NotedChat {
  updatedAt: string;
  turns: { messageId: string; notices: CloudTurnNotice[] }[];
}

const FILE_NAME = 'cloud-turn-notices.json';

const FILE_VERSION = 1;

function readEntries(filePath: string): Record<string, unknown> | 'newer' {
  let parsed: unknown;
  try {
    parsed = JSON.parse(fs.readFileSync(filePath, 'utf8'));
  } catch {
    return {};
  }
  if (!isPlainRecord(parsed)) return {};
  if (!('version' in parsed)) return { ...parsed };
  if (parsed.version !== FILE_VERSION) return 'newer';
  return isPlainRecord(parsed.entries) ? { ...parsed.entries } : {};
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

const NEWER_FILE_MESSAGE =
  'A newer version of the app wrote this file, so it is left as it is.';

const chatKey = (accountId: string, chatId: string): string =>
  JSON.stringify([accountId, chatId]);

function parseNotice(value: unknown): CloudTurnNotice | null {
  if (typeof value !== 'object' || value === null) return null;
  const record: Record<string, unknown> = { ...value };
  return record.kind === 'capability_copy_stale' &&
    typeof record.name === 'string'
    ? { kind: 'capability_copy_stale', name: record.name }
    : null;
}

function parseChat(value: unknown): NotedChat | null {
  if (typeof value !== 'object' || value === null) return null;
  const record: Record<string, unknown> = { ...value };
  if (typeof record.updatedAt !== 'string' || !Array.isArray(record.turns))
    return null;
  const rawTurns: readonly unknown[] = record.turns;
  const turns: NotedChat['turns'] = [];
  for (const turn of rawTurns) {
    if (typeof turn !== 'object' || turn === null) continue;
    const entry: Record<string, unknown> = { ...turn };
    if (typeof entry.messageId !== 'string' || !Array.isArray(entry.notices))
      continue;
    const rawNotices: readonly unknown[] = entry.notices;
    const notices = rawNotices
      .map(parseNotice)
      .filter((notice): notice is CloudTurnNotice => notice !== null);
    turns.push({ messageId: entry.messageId, notices });
  }
  return { updatedAt: record.updatedAt, turns };
}

export class CloudTurnNoticeStore {
  constructor(private readonly filePath: string) {}

  static inDataDir(dataDir: string): CloudTurnNoticeStore {
    return new CloudTurnNoticeStore(path.join(dataDir, FILE_NAME));
  }

  private read(): Record<string, NotedChat> {
    const entries = readEntries(this.filePath);
    if (entries === 'newer') return {};
    const chats: Record<string, NotedChat> = {};
    for (const [key, value] of Object.entries(entries)) {
      const chat = parseChat(value);
      if (chat !== null) chats[key] = chat;
    }
    return chats;
  }

  list(accountId: string, chatId: string): Record<string, CloudTurnNotice[]> {
    const chat = this.read()[chatKey(accountId, chatId)];
    return Object.fromEntries(
      (chat?.turns ?? []).map((turn) => [turn.messageId, turn.notices]),
    );
  }

  record(
    accountId: string,
    chatId: string,
    messageId: string,
    notices: readonly CloudTurnNotice[],
  ): void {
    if (notices.length === 0) return;
    const chats = this.read();
    const key = chatKey(accountId, chatId);
    const turns = (chats[key]?.turns ?? []).filter(
      (turn) => turn.messageId !== messageId,
    );
    turns.push({
      messageId,
      notices: notices.slice(0, MAX_NOTICES_PER_TURN).map((notice) => ({
        kind: notice.kind,
        name: notice.name.slice(0, MAX_NAME_LENGTH),
      })),
    });
    chats[key] = {
      updatedAt: new Date().toISOString(),
      turns: turns.slice(-MAX_NOTED_TURNS_PER_CHAT),
    };
    const kept = Object.entries(chats)
      .sort(([, a], [, b]) => b.updatedAt.localeCompare(a.updatedAt))
      .slice(0, MAX_NOTED_CHATS);
    this.write(Object.fromEntries(kept));
  }

  prune(accountId: string, chatId: string): void {
    const chats = this.read();
    const key = chatKey(accountId, chatId);
    if (!(key in chats)) return;
    delete chats[key];
    this.write(chats);
  }

  private write(chats: Record<string, NotedChat>): void {
    if (readEntries(this.filePath) === 'newer')
      throw new Error(NEWER_FILE_MESSAGE);
    fs.mkdirSync(path.dirname(this.filePath), { recursive: true });
    const temporaryPath = `${this.filePath}.tmp-${process.pid}-${randomUUID()}`;
    fs.writeFileSync(
      temporaryPath,
      `${JSON.stringify({ version: FILE_VERSION, entries: chats })}\n`,
      'utf8',
    );
    try {
      fs.renameSync(temporaryPath, this.filePath);
    } catch (error) {
      fs.rmSync(temporaryPath, { force: true });
      throw error;
    }
  }
}
