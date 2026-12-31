import { isAbsolute } from 'node:path';
import { AGENT_SECRET_NAME_PATTERN } from '@canopy/protocol/agent-secrets';
import { isRecord } from '../../type-guards';

export interface ChatSecretScope {
  readonly projectId: string;
  readonly worktreeId: string;
  readonly chatId: string;
}

interface StoredSecret {
  ciphertext: string;
  createdAt: number;
  expiresAt: number;
  lastUsedAt?: number;
}

interface StoredChat {
  scope: ChatSecretScope;
  secrets: Map<string, StoredSecret>;
  retired: Array<{ name: string; entry: StoredSecret }>;
  afterCloses?: string[];
}

interface StoredFileValue {
  name: string;
  ciphertext?: string;
  expiresAt?: number;
}

interface StoredFile {
  path: string;
  scope: ChatSecretScope;
  values: StoredFileValue[];
  goneAt?: number;
  lost?: boolean;
}

export interface ChatSecretStoreContent {
  readonly chats: readonly StoredChat[];
  readonly files: readonly StoredFile[];
}

export function isChatSecretScope(value: unknown): value is ChatSecretScope {
  return (
    isRecord(value) &&
    [value.projectId, value.worktreeId, value.chatId].every(
      (id) => typeof id === 'string' && id.length > 0,
    )
  );
}

const copyOf = (scope: ChatSecretScope): ChatSecretScope => ({
  projectId: scope.projectId,
  worktreeId: scope.worktreeId,
  chatId: scope.chatId,
});

const isSecretName = (name: unknown): name is string =>
  typeof name === 'string' && AGENT_SECRET_NAME_PATTERN.test(name);

function listOf<T>(
  value: unknown,
  parse: (item: unknown) => T | undefined,
): T[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const items: unknown[] = value;
  const parsed: T[] = [];
  for (const item of items) {
    const next = parse(item);
    if (next === undefined) return undefined;
    parsed.push(next);
  }
  return parsed;
}

function parseSecret(value: unknown): StoredSecret | undefined {
  if (!isRecord(value)) return undefined;
  const { ciphertext, createdAt, expiresAt } = value;
  return typeof ciphertext === 'string' &&
    typeof createdAt === 'number' &&
    typeof expiresAt === 'number'
    ? { ciphertext, createdAt, expiresAt }
    : undefined;
}

function parseChat(value: unknown): StoredChat | undefined {
  if (
    !isRecord(value) ||
    !isChatSecretScope(value.scope) ||
    !isRecord(value.secrets)
  )
    return undefined;
  const secrets = new Map<string, StoredSecret>();
  for (const [name, stored] of Object.entries(value.secrets)) {
    const entry = parseSecret(stored);
    if (!entry || !isSecretName(name)) return undefined;
    if (isRecord(stored) && typeof stored.lastUsedAt === 'number')
      entry.lastUsedAt = stored.lastUsedAt;
    secrets.set(name, entry);
  }
  const retired =
    value.retired === undefined
      ? []
      : listOf(value.retired, (item) => {
          const entry = parseSecret(item);
          return entry && isRecord(item) && isSecretName(item.name)
            ? { name: item.name, entry }
            : undefined;
        });
  const chat = retired && { scope: copyOf(value.scope), secrets, retired };
  if (value.afterCloses === undefined) return chat;
  const afterCloses = listOf(value.afterCloses, (id) =>
    typeof id === 'string' ? id : undefined,
  );
  return chat && afterCloses && { ...chat, afterCloses };
}

function parseFileValue(value: unknown): StoredFileValue | undefined {
  if (!isRecord(value) || !isSecretName(value.name)) return undefined;
  const { name, ciphertext, expiresAt } = value;
  if (ciphertext !== undefined && typeof ciphertext !== 'string')
    return undefined;
  return {
    name,
    ...(ciphertext === undefined ? {} : { ciphertext }),
    ...(typeof expiresAt === 'number' && Number.isFinite(expiresAt)
      ? { expiresAt }
      : {}),
  };
}

function parseFile(value: unknown): StoredFile | undefined {
  if (!isRecord(value) || !isChatSecretScope(value.scope)) return undefined;
  const { path, goneAt } = value;
  const values = listOf(value.values, parseFileValue);
  if (typeof path !== 'string' || !isAbsolute(path) || !values)
    return undefined;
  return {
    path,
    scope: copyOf(value.scope),
    values,
    ...(typeof goneAt === 'number' && Number.isFinite(goneAt)
      ? { goneAt }
      : {}),
    ...(value.lost === true ? { lost: true } : {}),
  };
}

export function parseChatSecretStore(
  value: unknown,
): ChatSecretStoreContent | 'unknown-format' | 'bad-record' {
  if (!isRecord(value) || value.version !== 1 || !Array.isArray(value.chats))
    return 'unknown-format';
  const chats = listOf(value.chats, parseChat);
  const files = value.files === undefined ? [] : listOf(value.files, parseFile);
  return chats && files ? { chats, files } : 'bad-record';
}
