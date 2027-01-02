import { randomUUID } from 'node:crypto';
import { lstat, open, readFile, unlink } from 'node:fs/promises';
import { join } from 'node:path';
import {
  assertStorageWriteAllowed,
  STORAGE_OWNERSHIP,
  type StorageOwnershipRow,
} from '../../../storage';
import { renameReplacing } from '../../rename-replacing';
import { isErrnoException, isRecord } from '../../type-guards';
import type { AgentSettingsWriter } from './closing';
import type {
  AgentSettingsNote,
  AgentSettingsState,
  AgreedAgentSettings,
  KnownAgentSettings,
  ReplacedAgentSettings,
  SeenAgentSettings,
} from './compare';
import type { AgentSettingsPlace, AgentSettingsRules } from './read-settings';

export const AGENT_SETTINGS_NOTES_FILE = 'agent-settings-notes.json';

const NAMESPACE = 'agent_settings_notes';
const VERSION = 1;
const MAX_BYTES = 64 * 1024 * 1024;

type Read<T> = (value: unknown) => T;

const damaged = (): never => {
  throw new Error('The saved notes are damaged.');
};

const text: Read<string> = (value) =>
  typeof value === 'string' ? value : damaged();

const flag: Read<boolean> = (value) =>
  typeof value === 'boolean' ? value : damaged();

const integer: Read<number> = (value) =>
  Number.isSafeInteger(value) ? Number(value) : damaged();

const record: Read<Record<string, unknown>> = (value) =>
  isRecord(value) ? value : damaged();

const listOf =
  <T>(read: Read<T>): Read<T[]> =>
  (value) =>
    Array.isArray(value) ? value.map((each: unknown) => read(each)) : damaged();

const recordOf =
  <T>(read: Read<T>): Read<Record<string, T>> =>
  (value) =>
    Object.fromEntries(
      Object.entries(record(value)).map(([key, each]) => [key, read(each)]),
    );

const rulesOf: Read<AgentSettingsRules> = (value) => {
  const { deny, ask } = record(value);
  return { deny: listOf(text)(deny), ask: listOf(text)(ask) };
};

const placeOf: Read<AgentSettingsPlace> = (value) => {
  const { repository, name, entries, rules } = record(value);
  return {
    repository: text(repository),
    name: text(name),
    entries: recordOf(text)(entries),
    rules: recordOf(rulesOf)(rules),
  };
};

const knownOf: Read<KnownAgentSettings> = (value) => {
  const { repository, name, fingerprint } = record(value);
  return {
    repository: text(repository),
    name: text(name),
    fingerprint: text(fingerprint),
  };
};

const agreedOf: Read<AgreedAgentSettings> = (value) => ({
  ...knownOf(value),
  path: text(record(value).path),
});

const seenOf: Read<SeenAgentSettings> = (value) => {
  const { path, fingerprint } = record(value);
  return { path: text(path), fingerprint: text(fingerprint) };
};

const replacedOf: Read<ReplacedAgentSettings> = (value) => ({
  ...seenOf(value),
  allowed: flag(record(value).allowed),
});

const processOf: Read<AgentSettingsWriter['process']> = (value) => {
  if (value === null) return null;
  const { pid, startIdentity } = record(value);
  return { pid: integer(pid), startIdentity: text(startIdentity) };
};

const writerOf: Read<AgentSettingsWriter> = (value) => {
  const { process, contained, boot, ended, followsOthers } = record(value);
  return {
    process: processOf(process),
    contained: flag(contained),
    boot: boot === null ? null : text(boot),
    ended: flag(ended),
    followsOthers: flag(followsOthers),
  };
};

const noteOf: Read<AgentSettingsNote> = (value) => {
  const { id, folder, writer, searched, unread, agreed, before, after } =
    record(value);
  return {
    id: text(id),
    folder: text(folder),
    writer: writerOf(writer),
    searched: flag(searched),
    unread: listOf(text)(unread),
    agreed: listOf(agreedOf)(agreed),
    before: recordOf(placeOf)(before),
    ...(after !== undefined && { after: recordOf(placeOf)(after) }),
  };
};

const stateOf: Read<AgentSettingsState> = (value) => {
  const { version, notes, known, notAgreed, seen, replaced } = record(value);
  if (version !== VERSION) return damaged();
  return {
    notes: listOf(noteOf)(notes),
    known: listOf(knownOf)(known),
    notAgreed: listOf(knownOf)(notAgreed),
    seen: listOf(seenOf)(seen),
    replaced: listOf(replacedOf)(replaced),
  };
};

export class AgentSettingsNotesUnreadableError extends Error {
  override readonly name = 'AgentSettingsNotesUnreadableError';
  declare readonly cause?: unknown;

  constructor(cause: unknown) {
    super("The saved notes on this computer's agent settings can't be read.");
    this.cause = cause;
  }
}

const EMPTY: AgentSettingsState = {
  notes: [],
  known: [],
  notAgreed: [],
  seen: [],
  replaced: [],
};

export interface AgentSettingsStore {
  readonly read: () => Promise<AgentSettingsState>;
  readonly write: (state: AgentSettingsState) => Promise<void>;
}

export function createAgentSettingsStore(
  dataRoot: string,
  platform: string | null,
  ownership: readonly StorageOwnershipRow[] = STORAGE_OWNERSHIP,
): AgentSettingsStore {
  const file = join(dataRoot, AGENT_SETTINGS_NOTES_FILE);
  return {
    read: async () => {
      try {
        const info = await lstat(file);
        if (!info.isFile() || info.size > MAX_BYTES)
          throw new Error('Not a file of the expected size.');
        return stateOf(JSON.parse(await readFile(file, 'utf8')));
      } catch (error) {
        if (isErrnoException(error) && error.code === 'ENOENT') return EMPTY;
        throw new AgentSettingsNotesUnreadableError(error);
      }
    },
    write: async (state) => {
      assertStorageWriteAllowed(NAMESPACE, 'daemon', ownership);
      const content = JSON.stringify({ version: VERSION, ...state });
      if (Buffer.byteLength(content) > MAX_BYTES)
        throw new Error('The notes on agent settings are too large to save.');
      const temporary = join(
        dataRoot,
        `.${AGENT_SETTINGS_NOTES_FILE}.${randomUUID()}.tmp`,
      );
      try {
        const handle = await open(temporary, 'wx', 0o600);
        try {
          await handle.writeFile(content, 'utf8');
          await handle.sync();
        } finally {
          await handle.close();
        }
        await renameReplacing(temporary, file, { platform });
      } catch (error) {
        await unlink(temporary).catch(() => undefined);
        throw error;
      }
    },
  };
}
