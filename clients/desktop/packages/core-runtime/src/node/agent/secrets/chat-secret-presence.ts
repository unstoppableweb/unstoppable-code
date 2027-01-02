import { constants } from 'node:fs';
import { lstat, open, readdir } from 'node:fs/promises';
import { isAbsolute, join } from 'node:path';
import { isUuid } from '@canopy/protocol/uuid';
import { isAmbientSecretName } from './ambient-secret-names';
import {
  isChatSecretScope,
  parseChatSecretStore,
  type ChatSecretStoreContent,
} from './chat-secret-store-format';
import { needsAppForCodexCommands } from './codex-command-secret-names';

export type SecretPresence = 'absent' | 'present' | 'unknown';

export interface ChatSecretPresenceScope {
  readonly projectId: string;
  readonly worktreeId: string;
  readonly chatId: string;
}

export interface ChatSecretPresence {
  readonly current: SecretPresence;
  readonly currentAmbient: SecretPresence;
  readonly allChats: SecretPresence;
  readonly files: SecretPresence;
  readonly ambient: SecretPresence;
}

export interface ChatSecretPresenceReaders {
  readonly readFile: (path: string) => Promise<Buffer>;
  readonly readdir: (path: string) => Promise<readonly string[]>;
}

export const CHAT_SECRET_PRESENCE_MAX_BYTES = 32 * 1024 * 1024;
export const CLAUDE_AMBIENT_ENV_STUB = 'claude-env.sh';

const NODE_READERS: ChatSecretPresenceReaders = {
  readFile: async (path) => {
    const flags = constants.O_RDONLY | (constants.O_NONBLOCK ?? 0);
    const file = await open(path, flags);
    try {
      if (!(await file.stat()).isFile()) throw new Error('Not a regular file.');
      return await file.readFile();
    } finally {
      await file.close();
    }
  },
  readdir: (path) => readdir(path),
};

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
  isRecord(error) && error.code === 'ENOENT';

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

const isLost = (store: Read, registrations: Read): boolean =>
  store.kind === 'missing' && registrations.kind !== 'missing';

async function readStore(
  readers: ChatSecretPresenceReaders,
  dir: string,
): Promise<{ readonly store: Read; readonly registrations: Read }> {
  const registrations = await readVersion1(
    readers,
    join(dir, 'secret-file-paths.json'),
  );
  const store = await readVersion1(readers, join(dir, 'chat-secrets.json'));
  return {
    store: isLost(store, registrations) ? { kind: 'unknown' } : store,
    registrations,
  };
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

function merge(...states: readonly SecretPresence[]): SecretPresence {
  if (states.includes('unknown')) return 'unknown';
  return states.includes('present') ? 'present' : 'absent';
}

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
    const record: Record<string, unknown> = isRecord(chat) ? chat : {};
    const { secrets, retired = [] } = record;
    const chatScope = scopeOf(record.scope);
    if (!chatScope || !isRecord(secrets) || !Array.isArray(retired)) {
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

function forgottenPresence(
  read: Read,
  scope: ChatSecretPresenceScope,
): SecretPresence {
  const records = listOf(read, 'records', false);
  if (records === 'unknown') return 'unknown';
  let current: SecretPresence = 'absent';
  for (const record of records) {
    const recordScope = isRecord(record) ? scopeOf(record.scope) : undefined;
    if (!recordScope) return 'unknown';
    if (sameScope(recordScope, scope)) current = 'present';
  }
  return current;
}

export async function readNamesForAppOnly(input: {
  readonly dataRoot: string;
  readonly scope: ChatSecretPresenceScope;
  readonly readers?: ChatSecretPresenceReaders;
}): Promise<SecretPresence> {
  const readers = input.readers ?? NODE_READERS;
  const dir = agentSecretsDirUnder(input.dataRoot);
  const { store } = await readStore(readers, dir);
  const forgotten = await readVersion1(
    readers,
    join(dir, 'chat-secrets-forgotten.json'),
  );
  const chats = listOf(store, 'chats', false);
  if (chats === 'unknown') return 'unknown';
  let unread = forgottenPresence(forgotten, input.scope) !== 'absent';
  for (const chat of chats) {
    const scope = isRecord(chat) ? scopeOf(chat.scope) : undefined;
    const secrets = isRecord(chat) ? chat.secrets : undefined;
    if (!scope || !isRecord(secrets)) unread = true;
    else if (
      sameScope(scope, input.scope) &&
      Object.keys(secrets).some(needsAppForCodexCommands)
    )
      return 'present';
  }
  return unread ? 'unknown' : 'absent';
}

export async function codexCommandsNeedApp(
  input: Parameters<typeof readNamesForAppOnly>[0],
  heldNames: () =>
    | readonly string[]
    | undefined
    | Promise<readonly string[] | undefined>,
): Promise<boolean> {
  const named = await readNamesForAppOnly(input);
  if (named !== 'unknown') return named === 'present';
  try {
    const held = await heldNames();
    return held === undefined || held.some(needsAppForCodexCommands);
  } catch {
    return true;
  }
}

const isGone = (path: string): Promise<boolean> =>
  lstat(path).then(() => false, isMissing);

export async function noChatSecretSaved(
  dataRoot: string,
  readers: ChatSecretPresenceReaders = NODE_READERS,
): Promise<boolean> {
  const [store, registrations, forgotten] = await Promise.all(
    [
      'chat-secrets.json',
      'secret-file-paths.json',
      'chat-secrets-forgotten.json',
    ].map(async (name): Promise<Read> => {
      const path = join(agentSecretsDirUnder(dataRoot), name);
      return (await isGone(path))
        ? { kind: 'missing' }
        : readVersion1(readers, path);
    }),
  );
  if (!store || !registrations || !forgotten) return false;
  if (isLost(store, registrations)) return false;
  const saved = [
    listOf(store, 'chats', false),
    listOf(store, 'files', true),
    listOf(registrations, 'files', false),
  ];
  const losses = listOf(forgotten, 'records', false);
  return (
    saved.every((list) => list !== 'unknown' && list.length === 0) &&
    losses !== 'unknown' &&
    losses.every((record) => isRecord(record) && record.memory !== true)
  );
}

async function ambientPresence(
  readers: ChatSecretPresenceReaders,
  dir: string,
): Promise<SecretPresence> {
  let launches: readonly string[];
  try {
    if (!(await lstat(dir)).isDirectory()) return 'unknown';
    launches = await readers.readdir(dir);
  } catch (error) {
    return isMissing(error) ? 'absent' : 'unknown';
  }
  try {
    for (const launch of launches) {
      if (!isUuid(launch)) return 'present';
      const folder = join(dir, launch);
      if (!(await lstat(folder)).isDirectory()) return 'unknown';
      const entries = await readers.readdir(folder);
      if (entries.length !== 1 || entries[0] !== CLAUDE_AMBIENT_ENV_STUB)
        return 'present';
      const stub = await lstat(join(folder, CLAUDE_AMBIENT_ENV_STUB));
      if (!stub.isFile() || stub.nlink !== 1) return 'unknown';
    }
    return 'absent';
  } catch {
    return 'unknown';
  }
}

export async function readChatSecretPresence(input: {
  readonly dataRoot: string;
  readonly scope: ChatSecretPresenceScope;
  readonly readers?: ChatSecretPresenceReaders;
}): Promise<ChatSecretPresence> {
  const readers = input.readers ?? NODE_READERS;
  const dir = agentSecretsDirUnder(input.dataRoot);
  const { store, registrations } = await readStore(readers, dir);
  const [forgotten, ambient] = await Promise.all([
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

export interface AgentSecretFolderPresence {
  readonly values: SecretPresence;
  readonly secretFiles: readonly string[] | 'unknown';
}

function pathsOf(
  records: readonly unknown[] | 'unknown',
): string[] | 'unknown' {
  if (records === 'unknown') return 'unknown';
  const paths: string[] = [];
  for (const record of records) {
    if (
      !isRecord(record) ||
      typeof record.path !== 'string' ||
      !isAbsolute(record.path) ||
      !scopeOf(record.scope)
    )
      return 'unknown';
    paths.push(record.path);
  }
  return paths;
}

function contentOf(store: Read): ChatSecretStoreContent | undefined {
  if (store.kind === 'missing') return { chats: [], files: [] };
  if (store.kind === 'unknown') return undefined;
  const content = parseChatSecretStore(store.value);
  return typeof content === 'string' ? undefined : content;
}

export async function readAgentSecretFolderPresence(input: {
  readonly dataRoot: string;
  readonly readers?: ChatSecretPresenceReaders;
}): Promise<AgentSecretFolderPresence> {
  const readers = input.readers ?? NODE_READERS;
  const dir = agentSecretsDirUnder(input.dataRoot);
  const store = await readVersion1(readers, join(dir, 'chat-secrets.json'));
  const [registrations, forgotten, ambient] = await Promise.all([
    readVersion1(readers, join(dir, 'secret-file-paths.json')),
    readVersion1(readers, join(dir, 'chat-secrets-forgotten.json')),
    ambientPresence(readers, join(dir, 'ambient')),
  ]);
  const content = contentOf(store);
  let stored: SecretPresence = 'absent';
  if (!content || isLost(store, registrations)) stored = 'unknown';
  else if (
    content.chats.some((chat) => chat.secrets.size || chat.retired.length) ||
    content.files.some((file) =>
      file.values.some((item) => item.ciphertext !== undefined),
    )
  )
    stored = 'present';
  const records = listOf(forgotten, 'records', false);
  let forgot: SecretPresence = 'absent';
  if (
    records === 'unknown' ||
    records.some(
      (record) =>
        !isRecord(record) ||
        !isChatSecretScope(record.scope) ||
        typeof record.at !== 'number',
    )
  )
    forgot = 'unknown';
  else if (records.length > 0) forgot = 'present';
  const written = content?.files
    .filter((file) => file.goneAt === undefined)
    .map((file) => file.path);
  const registered = pathsOf(listOf(registrations, 'files', false));
  return {
    values: merge(stored, forgot, ambient),
    secretFiles:
      !written || registered === 'unknown'
        ? 'unknown'
        : [...new Set([...written, ...registered])],
  };
}
