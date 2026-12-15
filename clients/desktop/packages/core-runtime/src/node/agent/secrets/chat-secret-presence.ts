import { readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { isAmbientSecretName } from './ambient-secret-names';

/*
 * A read-only presence reader over Electron main's agent secret files
 * (CAN-9909 G0-1, M1): which chats hold secrets, whether secrets files or
 * Full-access ambient launches exist. Main is the files' single writer; the
 * daemon never writes, locks or decrypts them, and never returns a value:
 * only names and record shapes are looked at. Anything torn, unreadable, too
 * large or of a newer format reads `unknown`, so the turn-start gate fails
 * closed.
 */

export type SecretPresence = 'absent' | 'present' | 'unknown';

export interface ChatSecretPresenceScope {
  readonly projectId: string;
  readonly worktreeId: string;
  readonly chatId: string;
}

export interface ChatSecretPresence {
  /** This chat holds, held (retired) or may hold in memory only a value. */
  readonly current: SecretPresence;
  /** This chat holds a name main would also export ambiently in Full access. */
  readonly currentAmbient: SecretPresence;
  /** Another chat holds or held a stored value. */
  readonly allChats: SecretPresence;
  /** A WriteSecretsFile file is registered. */
  readonly files: SecretPresence;
  /** A Full-access ambient launch directory exists. */
  readonly ambient: SecretPresence;
}

export interface ChatSecretPresenceReaders {
  readonly readFile: (path: string) => Promise<Buffer>;
  readonly readdir: (path: string) => Promise<readonly string[]>;
}

/** Larger files are not parsed: they read `unknown`. */
export const CHAT_SECRET_PRESENCE_MAX_BYTES = 32 * 1024 * 1024;

const NODE_READERS: ChatSecretPresenceReaders = {
  readFile: (path) => readFile(path),
  readdir: (path) => readdir(path),
};

/** Main's agent secret folder under a data root (desktop lib/paths.ts). */
export function agentSecretsDirUnder(dataRoot: string): string {
  return join(dataRoot, 'agent-secrets');
}

type Read =
  | { readonly kind: 'missing' }
  | { readonly kind: 'unknown' }
  | { readonly kind: 'parsed'; readonly value: Record<string, unknown> };

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

const isMissing = (error: unknown): boolean =>
  isRecord(error) && (error.code === 'ENOENT' || error.code === 'ENOTDIR');

/** One version-1 JSON document, or why not. */
async function readVersion1(
  readers: ChatSecretPresenceReaders,
  path: string,
): Promise<Read> {
  let bytes: Buffer;
  try {
    bytes = await readers.readFile(path);
  } catch (error) {
    return isMissing(error) ? { kind: 'missing' } : { kind: 'unknown' };
  }
  if (bytes.byteLength > CHAT_SECRET_PRESENCE_MAX_BYTES)
    return { kind: 'unknown' };
  try {
    const value: unknown = JSON.parse(bytes.toString('utf8'));
    return isRecord(value) && value.version === 1
      ? { kind: 'parsed', value }
      : { kind: 'unknown' };
  } catch {
    return { kind: 'unknown' };
  }
}

function scopeOf(value: unknown): ChatSecretPresenceScope | undefined {
  if (!isRecord(value)) return undefined;
  const { projectId, worktreeId, chatId } = value;
  return typeof projectId === 'string' &&
    typeof worktreeId === 'string' &&
    typeof chatId === 'string'
    ? { projectId, worktreeId, chatId }
    : undefined;
}

const sameScope = (
  a: ChatSecretPresenceScope,
  b: ChatSecretPresenceScope,
): boolean =>
  a.projectId === b.projectId &&
  a.worktreeId === b.worktreeId &&
  a.chatId === b.chatId;

/** `unknown` wins over `present`, which wins over `absent`. */
function merge(...states: readonly SecretPresence[]): SecretPresence {
  if (states.includes('unknown')) return 'unknown';
  return states.includes('present') ? 'present' : 'absent';
}

/** A record list: absent when missing, `unknown` when not a list. */
function listOf(
  read: Read,
  key: string,
  optional: boolean,
): readonly unknown[] | 'unknown' {
  if (read.kind === 'missing') return [];
  if (read.kind === 'unknown') return 'unknown';
  const list = read.value[key];
  if (list === undefined && optional) return [];
  return Array.isArray(list) ? list : 'unknown';
}

/** chat-secrets.json: the stored chats, and the secrets files it records. */
function storePresence(
  read: Read,
  scope: ChatSecretPresenceScope,
): Pick<ChatSecretPresence, 'current' | 'currentAmbient' | 'allChats'> & {
  readonly files: SecretPresence;
} {
  const chats = listOf(read, 'chats', false);
  const files = listOf(read, 'files', true);
  if (chats === 'unknown')
    return {
      current: 'unknown',
      currentAmbient: 'unknown',
      allChats: 'unknown',
      files: 'unknown',
    };
  let current: SecretPresence = 'absent';
  let currentAmbient: SecretPresence = 'absent';
  let allChats: SecretPresence = 'absent';
  for (const chat of chats) {
    const chatScope = isRecord(chat) ? scopeOf(chat.scope) : undefined;
    const secrets = isRecord(chat) ? chat.secrets : undefined;
    const retired = isRecord(chat) ? (chat.retired ?? []) : undefined;
    if (!chatScope || !isRecord(secrets) || !Array.isArray(retired)) {
      // A record main can't read either: it could hold anyone's value.
      current = merge(current, 'unknown');
      currentAmbient = merge(currentAmbient, 'unknown');
      allChats = merge(allChats, 'unknown');
      continue;
    }
    const names = Object.keys(secrets);
    if (names.length === 0 && retired.length === 0) continue;
    if (sameScope(chatScope, scope)) {
      current = 'present';
      if (names.some(isAmbientSecretName)) currentAmbient = 'present';
    } else allChats = merge(allChats, 'present');
  }
  return {
    current,
    currentAmbient,
    allChats,
    files:
      files === 'unknown' ? 'unknown' : files.length ? 'present' : 'absent',
  };
}

/** chat-secrets-forgotten.json: chats whose values main forgot or keeps in memory only. */
function forgottenPresence(
  read: Read,
  scope: ChatSecretPresenceScope,
): SecretPresence {
  const records = listOf(read, 'records', false);
  if (records === 'unknown') return 'unknown';
  let current: SecretPresence = 'absent';
  for (const record of records) {
    const recordScope = isRecord(record) ? scopeOf(record.scope) : undefined;
    // Main forgets every chat's values on a record it can't read.
    if (!recordScope) return 'unknown';
    if (sameScope(recordScope, scope)) current = 'present';
  }
  return current;
}

/** The ambient folder: one directory per live Full-access launch. */
async function ambientPresence(
  readers: ChatSecretPresenceReaders,
  dir: string,
): Promise<SecretPresence> {
  try {
    return (await readers.readdir(dir)).length > 0 ? 'present' : 'absent';
  } catch (error) {
    return isMissing(error) ? 'absent' : 'unknown';
  }
}

/** Reads presence for `scope` under `dataRoot`. Never throws. */
export async function readChatSecretPresence(input: {
  readonly dataRoot: string;
  readonly scope: ChatSecretPresenceScope;
  readonly readers?: ChatSecretPresenceReaders;
}): Promise<ChatSecretPresence> {
  const readers = input.readers ?? NODE_READERS;
  const dir = agentSecretsDirUnder(input.dataRoot);
  const [store, registrations, forgotten, ambient] = await Promise.all([
    readVersion1(readers, join(dir, 'chat-secrets.json')),
    readVersion1(readers, join(dir, 'secret-file-paths.json')),
    readVersion1(readers, join(dir, 'chat-secrets-forgotten.json')),
    ambientPresence(readers, join(dir, 'ambient')),
  ]);
  const stored = storePresence(store, input.scope);
  const registered = listOf(registrations, 'files', false);
  return {
    current: merge(stored.current, forgottenPresence(forgotten, input.scope)),
    currentAmbient: stored.currentAmbient,
    allChats: stored.allChats,
    files: merge(
      stored.files,
      registered === 'unknown'
        ? 'unknown'
        : registered.length
          ? 'present'
          : 'absent',
    ),
    ambient,
  };
}
