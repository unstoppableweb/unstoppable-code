import { AsyncLocalStorage } from 'node:async_hooks';
import { randomUUID } from 'node:crypto';
import { mkdir, open, readFile, rm, stat } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import type { ConfigStoredUsageDataChoice } from '@canopy/protocol/canopy-core/core';
import { isRecord } from '../w5/commit-log/is-record';
import {
  STORAGE_OWNERSHIP,
  StorageOutcomeUnknownError,
  assertAdmittedWriter,
  type StorageOwnershipRow,
} from '../../storage';
import { pruneDamagedCopies } from '../damaged-copies';
import { createdFolderAsRequested } from '../created-folder';
import { renameReplacing } from '../rename-replacing';
import { assertRowWritable } from '../storage-records';
import {
  CLIENT_LOCAL_PREFERENCE_KEYS,
  type ClientLocalPreferenceKey,
} from './client-local-keys';
import type { PreferencesCodec } from './codec';
import {
  DAEMON_PREFERENCES_CLAIM,
  isDaemonPreferencesWriter,
} from './daemon-writer-row';
import {
  recordUsageDataRevocations,
  withUsageDataConsentJournal,
  type ConsentJournal,
} from './consent-journal';
import {
  isMissingDocumentError,
  logPreferencesWarning,
  type PreferencesDocument,
  type PreferencesDocumentSlot,
  type PreferencesLog,
} from './document';
import { readPreferencesGeneration } from './generation';
import {
  findFlipBackupRestore,
  type FlipBackupRestore,
} from './silent-restore';
import {
  preserveStoredKeys,
  type WithStoredKeys,
} from './preserve-stored-keys';
import {
  createPreferencesRepository,
  type PreferencesOwnerRepository,
  type PreferencesRepositoryHooks,
} from './repository';

export type DaemonPreferencesRecord = Record<string, unknown>;
export type DaemonStoredPreferences = WithStoredKeys<
  DaemonPreferencesRecord,
  ClientLocalPreferenceKey
>;

const CLAIM = DAEMON_PREFERENCES_CLAIM;

const SLOT_FILES: Record<PreferencesDocumentSlot, string> = {
  primary: 'preferences.json',
  lastGood: 'preferences.last-good.json',
  generation: 'preferences.generation.json',
};
const USAGE_DATA_DENIALS_FILE = 'preferences.json.usage-data-denied.json';
const BACKUP_PREFIX = 'preferences.backup-';

type SyncDirectory = (path: string) => Promise<'flushed' | 'unsupported'>;

export interface DaemonPreferencesOptions<K extends string> {
  readonly dataRoot: string;
  readonly codec: PreferencesCodec<DaemonPreferencesRecord>;
  readonly usageDataKeys: readonly K[];
  readonly syncDirectory: SyncDirectory;
  readonly onUsageDataDenied?: (denied: readonly K[]) => void;
  readonly ownership?: readonly StorageOwnershipRow[];
  readonly writeVersion?: number;
  readonly lastGoodWriteVersion?: number;
  readonly readMayRecover?: () => boolean;
  readonly hooks?: Omit<
    PreferencesRepositoryHooks<DaemonStoredPreferences>,
    'beforeSave'
  >;
  readonly log: PreferencesLog;
  readonly platform?: string | null;
}

export type StoredUsageDataChoices = Record<
  string,
  ConfigStoredUsageDataChoice
>;

export interface DaemonPreferences {
  readonly repository: PreferencesOwnerRepository<DaemonStoredPreferences>;
  readonly codec: PreferencesCodec<DaemonStoredPreferences>;
  readStoredUsageData(): Promise<StoredUsageDataChoices>;
}

async function installDurably(
  path: string,
  text: string,
  syncDirectory: SyncDirectory,
  platform: string | null,
): Promise<void> {
  const temporary = `${path}.${randomUUID()}.tmp`;
  const handle = await open(temporary, 'wx', 0o600);
  try {
    await handle.writeFile(text, 'utf8');
    await handle.sync();
  } catch (error) {
    await handle.close();
    await rm(temporary, { force: true });
    throw error;
  }
  await handle.close();
  try {
    await renameReplacing(temporary, path, { platform });
  } catch (error) {
    await rm(temporary, { force: true });
    throw error;
  }
  let flushed: 'flushed' | 'unsupported';
  try {
    flushed = await syncDirectory(dirname(path));
  } catch (error) {
    throw new StorageOutcomeUnknownError(
      'directory_flush',
      error,
      CLAIM.namespace,
    );
  }
  if (flushed !== 'flushed')
    throw new StorageOutcomeUnknownError(
      'directory_flush',
      new Error('The folder flush is unsupported.'),
      CLAIM.namespace,
    );
}

interface StoredChoiceObservation {
  journal: Array<'readable' | 'unreadable'>;
  primaryText: string | null;
}
const storedChoiceObservation =
  new AsyncLocalStorage<StoredChoiceObservation>();

export async function readWithStoredPreferenceSource<T>(
  read: () => Promise<T>,
): Promise<{ value: T; primaryText: string | null }> {
  const observation: StoredChoiceObservation = {
    journal: [],
    primaryText: null,
  };
  const value = await storedChoiceObservation.run(observation, read);
  return { value, primaryText: observation.primaryText };
}

function createConsentJournal<K extends string>(
  options: DaemonPreferencesOptions<K>,
  path: string,
  write: (text: string) => Promise<void>,
): ConsentJournal<K> {
  const { usageDataKeys } = options;
  const parse = (value: unknown): readonly K[] | null => {
    if (!Array.isArray(value)) return null;
    const stored: unknown[] = value;
    if (stored.some((key) => !usageDataKeys.some((known) => known === key)))
      return null;
    return usageDataKeys.filter((key) => stored.includes(key));
  };
  return {
    async read(): Promise<readonly K[]> {
      const value = await readFile(path, 'utf8').then(
        (text): unknown => {
          try {
            return JSON.parse(text);
          } catch {
            return null;
          }
        },
        (error: unknown) => (isMissingDocumentError(error) ? [] : null),
      );
      const denied = parse(value);
      storedChoiceObservation
        .getStore()
        ?.journal.push(denied === null ? 'unreadable' : 'readable');
      return denied ?? usageDataKeys;
    },
    write: (denied) => write(JSON.stringify(denied)),
    deny: (denied): void => options.onUsageDataDenied?.(denied),
  };
}

export function createDaemonPreferences<K extends string>(
  options: DaemonPreferencesOptions<K>,
): DaemonPreferences {
  const { syncDirectory, usageDataKeys } = options;
  const platform = options.platform ?? null;
  const dataRoot = resolve(options.dataRoot);
  const ownership = options.ownership ?? STORAGE_OWNERSHIP;
  const slotPath = (slot: PreferencesDocumentSlot): string =>
    join(dataRoot, SLOT_FILES[slot]);
  const admit = async (): Promise<void> => {
    assertAdmittedWriter(
      CLAIM.namespace,
      CLAIM.writer,
      CLAIM.module,
      ownership,
    );
    await assertRowWritable(dataRoot, CLAIM.namespace, CLAIM.writer);
  };
  const install = async (path: string, text: string): Promise<void> => {
    await admit();
    await installDurably(path, text, syncDirectory, platform);
  };
  const restoresFlipBackups = isDaemonPreferencesWriter(ownership);
  const loggedRestores = new Set<string>();
  let served: FlipBackupRestore | undefined;
  const servedPrimary = async (stored: string): Promise<string> => {
    if (!restoresFlipBackups) return stored;
    const restore = await findFlipBackupRestore({
      directory: dataRoot,
      backupPrefix: BACKUP_PREFIX,
      primaryText: stored,
      readGeneration: () => readPreferencesGeneration(files),
      served,
    });
    if (restore === null) return stored;
    served = restore;
    if (!loggedRestores.has(restore.backupPath)) {
      loggedRestores.add(restore.backupPath);
      logPreferencesWarning(
        options.log,
        'Preferences reset by an older version were restored from their backup.',
        { backupPath: restore.backupPath, generation: restore.generation },
      );
    }
    return restore.text;
  };
  const files: PreferencesDocument = {
    key: slotPath('primary'),
    readText: async (slot) => {
      const stored = await readFile(slotPath(slot), 'utf8');
      const text = slot === 'primary' ? await servedPrimary(stored) : stored;
      const observation = storedChoiceObservation.getStore();
      if (slot === 'primary' && observation !== undefined)
        observation.primaryText = text;
      return text;
    },
    readStoredText: (slot) => readFile(slotPath(slot), 'utf8'),
    exists: (slot) =>
      stat(slotPath(slot)).then(
        () => true,
        (error: unknown) => {
          if (isMissingDocumentError(error)) return false;
          throw error;
        },
      ),
    install: (slot, content) => install(slotPath(slot), content),
    ensureFolder: async (): Promise<void> => {
      await admit();
      const created = createdFolderAsRequested(
        dataRoot,
        await mkdir(dataRoot, { recursive: true }),
      );
      if (created === undefined) return;
      for (let folder = dataRoot; ; folder = dirname(folder)) {
        if ((await syncDirectory(dirname(folder))) !== 'flushed')
          throw new Error('The preferences folder could not be made durable.');
        if (folder === created || dirname(folder) === folder) return;
      }
    },
    slotPath,
    backupLocation: (stamp) =>
      join(dataRoot, `${BACKUP_PREFIX}${stamp.replace(/[:.]/g, '-')}.json`),
    installBackup: (location, content) => install(location, content),
    pruneBackups: async (): Promise<void> => {
      await admit();
      await pruneDamagedCopies({
        directory: dataRoot,
        prefix: BACKUP_PREFIX,
        suffix: '.json',
        uniqueTail: true,
      });
    },
  };
  const journalPath = join(dataRoot, USAGE_DATA_DENIALS_FILE);
  const journal = createConsentJournal(options, journalPath, async (text) => {
    await files.ensureFolder();
    await installDurably(journalPath, text, syncDirectory, platform);
  });
  const document = withUsageDataConsentJournal(files, journal, usageDataKeys);
  const codec = preserveStoredKeys(options.codec, CLIENT_LOCAL_PREFERENCE_KEYS);
  const repository = createPreferencesRepository<DaemonStoredPreferences>({
    document: () => document,
    codec,
    writeVersion: options.writeVersion,
    lastGoodWriteVersion: options.lastGoodWriteVersion,
    ...(options.readMayRecover && { readMayRecover: options.readMayRecover }),
    log: options.log,
    hooks: {
      ...options.hooks,
      beforeSave: async ({ next }): Promise<void> => {
        await admit();
        await recordUsageDataRevocations(
          journal,
          usageDataKeys,
          next.usageData,
        );
      },
    },
  });
  const readStoredUsageData = async (): Promise<StoredUsageDataChoices> => {
    const observation: StoredChoiceObservation = {
      journal: [],
      primaryText: null,
    };
    const read = await storedChoiceObservation.run(observation, () =>
      repository.readAuthority(),
    );
    const every = (
      choice: ConfigStoredUsageDataChoice,
    ): StoredUsageDataChoices =>
      Object.fromEntries(usageDataKeys.map((key) => [key, choice]));
    if (observation.journal.includes('unreadable'))
      return every('denial-journal-unreadable');
    if (read.authority === 'unreadable' || observation.journal.length === 0)
      return every('unconfirmed');
    const saved =
      read.authority === 'ok'
        ? savedUsageDataSection(observation.primaryText)
        : { kind: 'absent' as const };
    const overlaid = read.preferences.usageData;
    return Object.fromEntries(
      usageDataKeys.map((key): [string, ConfigStoredUsageDataChoice] => {
        if (saved.kind === 'malformed') return [key, 'unconfirmed'];
        const choice =
          saved.kind === 'present' ? saved.section[key] : undefined;
        if (choice !== undefined && typeof choice !== 'boolean')
          return [key, 'unconfirmed'];
        const value = isRecord(overlaid) ? overlaid[key] : undefined;
        if (value === true) return [key, 'allowed'];
        if (value === false) return [key, 'denied'];
        return [key, 'unconfirmed'];
      }),
    );
  };
  return { repository, codec, readStoredUsageData };
}

type SavedUsageDataSection =
  | { readonly kind: 'absent' }
  | { readonly kind: 'malformed' }
  | { readonly kind: 'present'; readonly section: Record<string, unknown> };

function savedUsageDataSection(text: string | null): SavedUsageDataSection {
  if (text === null) return { kind: 'malformed' };
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return { kind: 'malformed' };
  }
  if (!isRecord(parsed) || !isRecord(parsed.preferences))
    return { kind: 'malformed' };
  const section = parsed.preferences.usageData;
  if (section === undefined) return { kind: 'absent' };
  return isRecord(section)
    ? { kind: 'present', section }
    : { kind: 'malformed' };
}
