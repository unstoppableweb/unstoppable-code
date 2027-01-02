import { LegacyChatInput } from '@canopy/core-runtime/node/chat/state/lib/legacy-chat-input';
import { rethrowConfinementError } from '@canopy/core-runtime/node/chat/storage/confined-fs';
import {
  isErrnoException,
  isRecord,
} from '@canopy/core-runtime/node/type-guards';

export interface LegacyArchivedChat {
  readonly id: string;
  readonly tab: Readonly<Record<string, unknown>>;
  readonly archivedAt: unknown;
  readonly messageCount: number;
  readonly lastMessageAt: unknown;
}

export interface LegacyArchivedChats {
  readonly chats: readonly LegacyArchivedChat[];
  readonly complete: boolean;
}

interface Snapshot {
  readonly revision: number;
  readonly rows: readonly unknown[];
}

type JournalRecord =
  ReturnType<LegacyChatInput['journal']> extends AsyncGenerator<infer Item>
    ? Item
    : never;

interface Change {
  readonly revision: number;
  readonly mutation: Extract<
    JournalRecord['mutations'][number],
    {
      type:
        | 'tab.created'
        | 'tab.removed'
        | 'archive.upserted'
        | 'archive.removed';
    }
  >;
}

interface MessageRows {
  readonly ids: Set<unknown>;
  lastId: unknown;
  lastAt: unknown;
}

async function readSnapshot(
  input: LegacyChatInput,
  path: string,
  field: 'tabs' | 'archived',
): Promise<Snapshot | 'missing' | 'unreadable'> {
  try {
    const value = await input.snapshot(path);
    if (!isRecord(value) || value.version !== 1) return 'unreadable';
    const rows = value[field];
    if (!Array.isArray(rows)) return 'unreadable';
    const { revision } = value;
    return { revision: typeof revision === 'number' ? revision : 0, rows };
  } catch (error) {
    rethrowConfinementError(error);
    return isErrnoException(error) && error.code === 'ENOENT'
      ? 'missing'
      : 'unreadable';
  }
}

async function readNewest(
  input: LegacyChatInput,
  path: string,
  field: 'tabs' | 'archived',
  journalRevision: number,
): Promise<Snapshot | 'missing' | 'unreadable'> {
  const primary = await readSnapshot(input, path, field);
  const backup = await readSnapshot(input, `${path}.bak`, field);
  if (typeof backup === 'string')
    return primary === 'missing' ? backup : primary;
  if (typeof primary === 'string') return backup;
  return backup.revision > primary.revision &&
    journalRevision >= backup.revision
    ? backup
    : primary;
}

export async function readLegacyArchivedChats(paths: {
  readonly tabs: string;
  readonly archives: string;
  readonly journal: string;
}): Promise<LegacyArchivedChats> {
  const messages = new WeakMap<object, MessageRows>();
  const input = LegacyChatInput.createMetadataOnly((list, message) => {
    const row = isRecord(message) ? message : undefined;
    const id = row?.id ?? {};
    const rows = messages.get(list) ?? {
      ids: new Set<unknown>(),
      lastId: undefined,
      lastAt: undefined,
    };
    messages.set(list, rows);
    if (!rows.ids.has(id) || rows.lastId === id) {
      rows.lastId = id;
      rows.lastAt = row?.timestamp;
    }
    rows.ids.add(id);
  });
  let complete = true;
  const stored = (entry: unknown): LegacyArchivedChat | null => {
    const tab = isRecord(entry) ? entry.tab : undefined;
    const id = isRecord(tab) ? tab.id : undefined;
    if (!isRecord(entry) || !isRecord(tab) || typeof id !== 'string' || !id) {
      complete = false;
      return null;
    }
    const rows = Array.isArray(tab.messages)
      ? messages.get(tab.messages)
      : undefined;
    return {
      id,
      tab,
      archivedAt: entry.archivedAt,
      messageCount: rows?.ids.size ?? 0,
      lastMessageAt: rows?.lastAt,
    };
  };

  const changes: Change[] = [];
  const fingerprints = new Map<number, string>();
  let journalRevision = 0;
  try {
    for await (const record of input.journal(paths.journal)) {
      const { revision, mutations } = record;
      const fingerprint = input.fingerprint(record);
      if ((fingerprints.get(revision) ?? fingerprint) !== fingerprint)
        complete = false;
      fingerprints.set(revision, fingerprint);
      journalRevision = Math.max(journalRevision, revision);
      for (const mutation of mutations)
        if (
          mutation.type === 'tab.created' ||
          mutation.type === 'tab.removed' ||
          mutation.type === 'archive.upserted' ||
          mutation.type === 'archive.removed'
        )
          changes.push({ revision, mutation });
    }
  } catch (error) {
    rethrowConfinementError(error);
    if (!(isErrnoException(error) && error.code === 'ENOENT')) complete = false;
  }
  changes.sort((a, b) => a.revision - b.revision);

  const archives = await readNewest(
    input,
    paths.archives,
    'archived',
    journalRevision,
  );
  const tabs = await readNewest(input, paths.tabs, 'tabs', journalRevision);
  if (archives === 'unreadable' || tabs === 'unreadable') complete = false;
  const archivesRevision = typeof archives === 'string' ? 0 : archives.revision;
  const tabsRevision = typeof tabs === 'string' ? 0 : tabs.revision;

  const chats = new Map<
    string,
    { readonly chat: LegacyArchivedChat; readonly revision: number }
  >();
  for (const entry of typeof archives === 'string' ? [] : archives.rows) {
    const chat = stored(entry);
    if (chat && !chats.has(chat.id))
      chats.set(chat.id, { chat, revision: archivesRevision });
  }
  const open = new Map<unknown, number>();
  for (const tab of typeof tabs === 'string' ? [] : tabs.rows)
    if (isRecord(tab)) open.set(tab.id, tabsRevision);
  for (const { revision, mutation } of changes) {
    if (
      revision <=
      (mutation.type.startsWith('archive.') ? archivesRevision : tabsRevision)
    )
      continue;
    if (mutation.type === 'tab.created') {
      if (isRecord(mutation.tab)) open.set(mutation.tab.id, revision);
    } else if (mutation.type === 'tab.removed') open.delete(mutation.tabId);
    else if (mutation.type === 'archive.removed') {
      chats.delete(mutation.chatId);
      chats.delete(mutation.archiveEntryId);
    } else {
      const chat = stored(mutation.entry);
      if (chat) chats.set(chat.id, { chat, revision });
    }
  }
  return {
    chats: [...chats.values()].flatMap(({ chat, revision }) =>
      (open.get(chat.id) ?? -1) >= revision ? [] : [chat],
    ),
    complete,
  };
}
