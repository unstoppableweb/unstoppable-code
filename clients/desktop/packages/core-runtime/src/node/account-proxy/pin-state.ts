import { createHash, randomUUID } from 'node:crypto';
import { lstat, readFile, rename, writeFile, unlink } from 'node:fs/promises';
import { join } from 'node:path';
import {
  AccountProxyPinStateSchema,
  type AccountProxyPinState,
} from '@canopy/protocol/canopy-core';
import { assertStorageWriteAllowed, STORAGE_OWNERSHIP } from '../../storage';
import {
  canopyCancelledError,
  canopyCapabilityUnavailableError,
} from '../../runtime/errors';
import { renameReplacing } from '../rename-replacing';

type StoredPin = AccountProxyPinState['pins'][number]['value'];
type StoredNativeSignIn = AccountProxyPinState['direct'][number]['value'];
type StoredPending = AccountProxyPinState['pending'][number]['value'];
type StoredChoice = StoredPending['choice'];
type ChatIds = StoredPending['chat'];
function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
function isStoredPin(value: unknown): value is StoredPin {
  return (
    isRecord(value) &&
    (value.harness === 'claude' || value.harness === 'codex') &&
    typeof value.connectionId === 'string' &&
    typeof value.authIndex === 'string' &&
    typeof value.provider === 'string' &&
    (value.source === 'sign-in' || value.source === 'api-key') &&
    typeof value.label === 'string' &&
    typeof value.pinnedAt === 'number' &&
    typeof value.prefix === 'string' &&
    value.prefix.length > 0
  );
}

function isChatIds(value: unknown): value is ChatIds {
  return (
    isRecord(value) &&
    typeof value.projectId === 'string' &&
    typeof value.worktreeId === 'string' &&
    typeof value.chatId === 'string'
  );
}

function isStoredNativeSignIn(value: unknown): value is StoredNativeSignIn {
  return (
    isRecord(value) &&
    value.harness === 'claude' &&
    typeof value.chosenAt === 'number'
  );
}

function isStoredChoice(value: unknown): value is StoredChoice {
  if (!isRecord(value)) return false;
  if (value.kind === 'automatic' || value.kind === 'direct') return true;
  return value.kind === 'pin' && isStoredPin(value.pin);
}

function isStoredPending(value: unknown): value is StoredPending {
  return (
    isRecord(value) &&
    (value.harness === 'claude' || value.harness === 'codex') &&
    isChatIds(value.chat) &&
    isStoredChoice(value.choice) &&
    typeof value.requestedAt === 'number'
  );
}

function readEntries<T>(
  value: unknown,
  valid: (entry: unknown) => entry is T,
): Map<string, T> {
  const entries = new Map<string, T>();
  if (!isRecord(value)) return entries;
  for (const [key, entry] of Object.entries(value)) {
    if (valid(entry)) entries.set(key, entry);
  }
  return entries;
}

interface Snapshot {
  revision: string | null;
  state: AccountProxyPinState;
}
export interface AccountProxyPinStore {
  load(signal: AbortSignal): Promise<Snapshot>;
  save(snapshot: Snapshot, signal: AbortSignal): Promise<{ revision: string }>;
}
const LIMIT = 12 * 1024 * 1024;
function revisionOf(raw: string): string {
  return createHash('sha256').update(raw).digest('hex');
}
function entries<T>(
  value: unknown,
  valid: (entry: unknown) => entry is T,
): { key: string; value: T }[] {
  return Array.from(readEntries(value, valid), ([key, entry]) => ({
    key,
    value: entry,
  }));
}
function record<T>(
  entries: readonly { key: string; value: T }[],
): Record<string, T> {
  const map = new Map(entries.map(({ key, value }) => [key, value] as const));
  if (map.size !== entries.length) throw canopyCapabilityUnavailableError();
  return Object.fromEntries(map);
}

const PINS_FILE = 'account-proxy-chat-pins.json';

async function readPinFile(file: string): Promise<string | null> {
  try {
    const stat = await lstat(file);
    if (!stat.isFile() || stat.size > LIMIT)
      throw canopyCapabilityUnavailableError();
    return await readFile(file, 'utf8');
  } catch (error) {
    if (isRecord(error) && error.code === 'ENOENT') return null;
    throw error;
  }
}

function parseState(raw: string): AccountProxyPinState | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!isRecord(parsed) || parsed.version !== 1 || !isRecord(parsed.pins))
    return null;
  return AccountProxyPinStateSchema.parse({
    pins: entries(parsed.pins, isStoredPin),
    direct: entries(parsed.direct, isStoredNativeSignIn),
    pending: entries(parsed.pending, isStoredPending),
  });
}

export async function readChatUsesOwnClaudeLogin(
  root: string,
  chat: ChatIds,
): Promise<boolean> {
  const raw = await readPinFile(join(root, PINS_FILE));
  if (raw === null) return false;
  const state = parseState(raw);
  if (!state) throw canopyCapabilityUnavailableError();
  const key = `${chat.projectId}/${chat.worktreeId}/${chat.chatId}`;
  const waiting = state.pending.find((entry) => entry.key === key)?.value;
  return waiting?.harness === 'claude'
    ? waiting.choice.kind === 'direct'
    : state.direct.some((entry) => entry.key === key);
}

export function createAccountProxyPinStore(
  root: string,
  platform: string,
): AccountProxyPinStore {
  const file = join(root, PINS_FILE);
  let tail = Promise.resolve();
  function serial<T>(run: () => Promise<T>): Promise<T> {
    const next = tail.then(run);
    tail = next.then(
      () => undefined,
      () => undefined,
    );
    return next;
  }
  const read = (): Promise<string | null> => readPinFile(file);
  return {
    load: (signal) =>
      serial(async () => {
        const raw = await read();
        if (signal.aborted) throw canopyCancelledError();
        if (raw !== null) {
          const state = parseState(raw);
          if (state) return { revision: revisionOf(raw), state };
          assertStorageWriteAllowed(
            'account_proxy_chat_pins',
            'daemon',
            STORAGE_OWNERSHIP,
          );
          await rename(file, file + '.corrupt-' + String(Date.now()));
        }
        return { revision: null, state: { pins: [], direct: [], pending: [] } };
      }),
    save: ({ revision, state }, signal) =>
      serial(async () => {
        assertStorageWriteAllowed(
          'account_proxy_chat_pins',
          'daemon',
          STORAGE_OWNERSHIP,
        );
        const previous = await read();
        if ((previous === null ? null : revisionOf(previous)) !== revision)
          throw canopyCapabilityUnavailableError();
        const raw = JSON.stringify({
          version: 1,
          pins: record(state.pins),
          ...(state.direct.length ? { direct: record(state.direct) } : {}),
          ...(state.pending.length ? { pending: record(state.pending) } : {}),
        });
        if (Buffer.byteLength(raw) > LIMIT)
          throw canopyCapabilityUnavailableError();
        if (signal.aborted) throw canopyCancelledError();
        const temp = join(
          root,
          '.account-proxy-chat-pins.json.' + randomUUID() + '.tmp',
        );
        try {
          await writeFile(temp, raw, {
            encoding: 'utf8',
            mode: 0o600,
            flag: 'wx',
          });
          await renameReplacing(temp, file, {
            platform,
            rename: async (from, to) => {
              if (signal.aborted) throw canopyCancelledError();
              await rename(from, to);
            },
          });
        } finally {
          await unlink(temp).catch(() => undefined);
        }
        return { revision: revisionOf(raw) };
      }),
  };
}
