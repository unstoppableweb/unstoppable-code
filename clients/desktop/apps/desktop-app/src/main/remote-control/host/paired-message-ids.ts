import { createHash } from 'node:crypto';
import { IPC_CHANNELS } from '@canopy/desktop-shared/types';
import { PairedChatRefusedError } from './paired-chat-access';

const SESSION_IN_ID =
  /(?<=(?:^|:)(?:postcompact|codex-context-compaction|codex):)[^:]+(?=:)|(?<=^|:)[^:]+(?=:capabilities:\d+:\d+)/gu;
export const ID_FIELD = /^(?:id|ids|\w*(?:Ids?|_ids?))$/u;
const TOKEN = /^ps-[0-9a-f]{27}$/u;
const MAX_SESSIONS = 10_000;
const sessions = new Map<string, string>();

function remember(token: string, session: string): void {
  sessions.delete(token);
  sessions.set(token, session);
  if (sessions.size <= MAX_SESSIONS) return;
  for (const oldest of sessions.keys()) {
    sessions.delete(oldest);
    return;
  }
}

export function sessionStandIn(session: string): string {
  if (TOKEN.test(session)) return session;
  const hash = createHash('sha256')
    .update(`canopy.paired.session\0${session}`)
    .digest('hex');
  return `ps-${hash.slice(0, 27)}`;
}

export function pairedMessageId(id: string): string {
  return id.replace(SESSION_IN_ID, (session) => {
    const token = sessionStandIn(session);
    if (token !== session) remember(token, session);
    return token;
  });
}

export function storedMessageId(
  id: string,
  refusal?: string,
  restored?: Map<string, string>,
): string {
  return id.replace(SESSION_IN_ID, (part) => {
    if (!TOKEN.test(part)) return part;
    const session = sessions.get(part);
    if (session === undefined) throw new PairedChatRefusedError(refusal);
    remember(part, session);
    restored?.set(session, part);
    return session;
  });
}

const RESTORES_ITS_IDS: ReadonlySet<string> = new Set([
  IPC_CHANNELS.chatGetTranscriptPage,
  IPC_CHANNELS.chatReadToolOutput,
  IPC_CHANNELS.chatReadVisual,
  IPC_CHANNELS.chatReadImageBlock,
  IPC_CHANNELS.chatReadDelegationContent,
  IPC_CHANNELS.chatReadDelegationBlocks,
]);

const MESSAGE_ID_FIELDS: ReadonlySet<string> = new Set([
  'messageId',
  'userMessageId',
  'clientUserMessageId',
  'expectedUserMessageId',
  'steerTurnId',
  'consolidatedWatcherUserMessageIds',
  'throughMessageId',
  'atMessageId',
  'blockId',
  'queuedMessageId',
  'beforeQueuedMessageId',
  'rowId',
  'toolCallId',
]);
const MESSAGE_KEYED_RECORDS: ReadonlySet<string> = new Set([
  'turnEnds',
  'turnDiffs',
  'agentArtifactCarryByTurn',
]);
const QUEUE_ENTRY_CHANNELS: ReadonlySet<string> = new Set([
  IPC_CHANNELS.chatQueueCancel,
  IPC_CHANNELS.chatQueueEdit,
  IPC_CHANNELS.chatQueueForce,
  IPC_CHANNELS.chatQueueSetEditLock,
]);

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null) return false;
  const prototype: unknown = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

function mapStrings(
  value: unknown,
  field: string | null,
  text: (value: string, field: string | null) => string,
  key: (key: string, field: string | null) => string,
): unknown {
  if (typeof value === 'string') return text(value, field);
  if (Array.isArray(value)) {
    const items = value.map((item: unknown) =>
      mapStrings(item, field, text, key),
    );
    return items.some((item, index) => item !== value[index]) ? items : value;
  }
  if (!isPlainRecord(value)) return value;
  let changed = false;
  const entries = Object.entries(value).map(([name, item]) => {
    const nextName = key(name, field);
    const next = mapStrings(item, name, text, key);
    changed ||= nextName !== name || next !== item;
    return [nextName, next] as const;
  });
  return changed ? Object.fromEntries(entries) : value;
}

function noteTokens(value: unknown, restored: Map<string, string>): void {
  const note = (text: string): string => {
    for (const [part] of text.matchAll(SESSION_IN_ID)) {
      const session = TOKEN.test(part) ? sessions.get(part) : undefined;
      if (session !== undefined) restored.set(session, part);
    }
    return text;
  };
  mapStrings(value, null, note, note);
}

export interface StoredRequest {
  readonly args: readonly unknown[];
  readonly hide: (value: unknown) => unknown;
  readonly hideError: (error: unknown) => unknown;
}

function madeAtCommit(channel: string, arg: unknown): unknown {
  if (channel !== IPC_CHANNELS.chatCommand || !isPlainRecord(arg)) return arg;
  const { expectedRevision } = arg;
  return typeof expectedRevision === 'number' &&
    expectedRevision > 0 &&
    !Number.isInteger(expectedRevision)
    ? { ...arg, expectedRevision: Math.floor(expectedRevision) }
    : arg;
}

export function withStoredMessageIds(
  channel: string,
  args: readonly unknown[],
): StoredRequest {
  const restored = new Map<string, string>();
  const namesMessage = (field: string | null): boolean =>
    field !== null &&
    (MESSAGE_ID_FIELDS.has(field) ||
      (field === 'entryId' && QUEUE_ENTRY_CHANNELS.has(channel)));
  const stored = RESTORES_ITS_IDS.has(channel)
    ? args
    : args.map((arg) =>
        mapStrings(
          madeAtCommit(channel, arg),
          null,
          (value, field) =>
            namesMessage(field)
              ? storedMessageId(value, undefined, restored)
              : value,
          (name, field) =>
            field !== null && MESSAGE_KEYED_RECORDS.has(field)
              ? storedMessageId(name, undefined, restored)
              : name,
        ),
      );
  const hidden = (value: string): string => {
    let text = value;
    for (const [session, token] of restored)
      text = text.split(session).join(token);
    return text;
  };
  return {
    args: stored,
    hide: (value) =>
      restored.size === 0 ? value : mapStrings(value, null, hidden, hidden),
    hideError: (error) => {
      if (RESTORES_ITS_IDS.has(channel)) noteTokens(args, restored);
      if (error instanceof Error && restored.size > 0)
        error.message = hidden(error.message);
      return error;
    },
  };
}
