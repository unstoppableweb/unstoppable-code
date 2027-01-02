import { readFile, rm, stat } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import {
  createDirectoryDurably,
  writeFileAtomically,
  type AdmittedWriterTarget,
} from './atomic-file';
import { pruneDamagedCopies } from '@canopy/execution-engine/node/lib/damaged-copies';
import {
  createPreferencesRepository,
  type PreferencesDocument,
  type PreferencesDocumentSlot,
} from '@canopy/core-runtime/node/preferences';
import {
  CLIENT_LOCAL_PREFERENCES_CODEC,
  normalizeClientLocalPreferences,
  type ClientLocalPreferences,
} from '@canopy/desktop-shared/node/preferences/client-local-preferences';
import {
  PREFERENCES_ENVELOPE_WRITE_VERSION,
  readPreferencesEnvelopeRecord,
} from '@canopy/protocol/preferences';
import { isRecord } from './type-guards';
import { getClientPreferencesFilePath } from './paths';

export type LegacyClientLocalRead =
  | { kind: 'read'; values: Record<string, unknown> }
  | { kind: 'missing' }
  | { kind: 'pending'; served: Record<string, unknown> };

export interface LegacyClientLocalSource {
  read(): Promise<LegacyClientLocalRead>;
}

export interface ClientLocalPreferencesStore {
  ready(): Promise<void>;
  isReady(): boolean;
  current(): ClientLocalPreferences;
  write(
    patch: Partial<ClientLocalPreferences>,
  ): Promise<ClientLocalPreferences>;
  flush(): Promise<void>;
  resetForTests(): void;
}

const CLIENT_PREFERENCES_WRITER: AdmittedWriterTarget = {
  namespace: 'client_preferences',
  writer: 'electron_main',
  module: 'main/lib/client-preferences-store',
};

const BACKUP_PREFIX = 'client-preferences.backup-';

function slotFilePath(filePath: string, slot: PreferencesDocumentSlot): string {
  switch (slot) {
    case 'primary':
      return filePath;
    case 'lastGood':
      return join(dirname(filePath), 'client-preferences.last-good.json');
    case 'generation':
      return join(dirname(filePath), 'client-preferences.generation.json');
  }
}

function isMissingFileError(error: unknown): boolean {
  return isRecord(error) && error.code === 'ENOENT';
}

function createClientPreferencesFolderDurably(filePath: string): Promise<void> {
  const dataRoot = dirname(filePath);
  return createDirectoryDurably(dataRoot, { dataRoot });
}

async function writeTextFileAtomically(
  filePath: string,
  content: string,
): Promise<void> {
  await writeFileAtomically(filePath, content, {
    encoding: 'utf8',
    durable: true,
    admittedWriter: CLIENT_PREFERENCES_WRITER,
  });
}

function createClientPreferencesDocument(): PreferencesDocument {
  const filePath = getClientPreferencesFilePath();
  return {
    key: filePath,
    readText: (slot) => readFile(slotFilePath(filePath, slot), 'utf8'),
    exists: (slot) =>
      stat(slotFilePath(filePath, slot)).then(
        () => true,
        (error: unknown) => {
          if (isMissingFileError(error)) return false;
          throw error;
        },
      ),
    install: (slot, content) => {
      switch (slot) {
        case 'primary':
          return writeTextFileAtomically(filePath, content);
        case 'lastGood':
          return writeTextFileAtomically(
            join(dirname(filePath), 'client-preferences.last-good.json'),
            content,
          );
        case 'generation':
          return writeTextFileAtomically(
            join(dirname(filePath), 'client-preferences.generation.json'),
            content,
          );
      }
    },
    ensureFolder: () => createClientPreferencesFolderDurably(filePath),
    slotPath: (slot) => slotFilePath(filePath, slot),
    backupLocation: (stamp) =>
      join(
        dirname(filePath),
        `${BACKUP_PREFIX}${stamp.replace(/[:.]/g, '-')}.json`,
      ),
    installBackup: (location, content) =>
      writeTextFileAtomically(location, content),
    pruneBackups: async (): Promise<void> => {
      await pruneDamagedCopies({
        directory: dirname(filePath),
        prefix: BACKUP_PREFIX,
        suffix: '.json',
        uniqueTail: true,
      });
    },
  };
}

type SlotRead =
  | { kind: 'readable'; payload: Record<string, unknown> }
  | { kind: 'missing' }
  | { kind: 'unreadable'; text: string | null };

async function readSlot(
  document: PreferencesDocument,
  slot: 'primary' | 'lastGood',
): Promise<SlotRead> {
  let text: string;
  try {
    text = await document.readText(slot);
  } catch (error) {
    return isMissingFileError(error)
      ? { kind: 'missing' }
      : { kind: 'unreadable', text: null };
  }
  try {
    const payload = readPreferencesEnvelopeRecord(JSON.parse(text));
    if (payload) return { kind: 'readable', payload };
  } catch {}
  return { kind: 'unreadable', text };
}

function hasAnyValue(values: Record<string, unknown>): boolean {
  return Object.keys(values).length > 0;
}

export function createClientLocalPreferencesStore(options: {
  readonly legacy: LegacyClientLocalSource;
  readonly warn: (message: string, error?: unknown) => void;
}): ClientLocalPreferencesStore {
  const resolveDocument = (): PreferencesDocument =>
    createClientPreferencesDocument();
  const repository = createPreferencesRepository<ClientLocalPreferences>({
    document: resolveDocument,
    codec: CLIENT_LOCAL_PREFERENCES_CODEC,
    log: { error: (message, error) => options.warn(message, error) },
  });
  let currentValue: ClientLocalPreferences =
    CLIENT_LOCAL_PREFERENCES_CODEC.defaults;
  let persisting = false;
  let prepared = false;
  let preparation: Promise<void> | null = null;

  async function persist(value: ClientLocalPreferences): Promise<void> {
    try {
      await repository.update(() => value);
    } catch (error) {
      options.warn(
        'Client-local preferences could not be saved; this session keeps them in memory.',
        error,
      );
    }
  }

  async function legacyRead(): Promise<LegacyClientLocalRead> {
    try {
      return await options.legacy.read();
    } catch (error) {
      options.warn(
        'Preferences could not be read to seed client-local preferences.',
        error,
      );
      return { kind: 'pending', served: {} };
    }
  }

  async function seed(source: LegacyClientLocalRead): Promise<void> {
    if (source.kind === 'pending') {
      serveInMemory(source.served);
      return;
    }
    const values = source.kind === 'read' ? source.values : {};
    currentValue = normalizeClientLocalPreferences(values);
    persisting = true;
    if (hasAnyValue(values)) await persist(currentValue);
  }

  function serveInMemory(values: Record<string, unknown>): void {
    currentValue = normalizeClientLocalPreferences(values);
    persisting = false;
  }

  async function rebuild(
    document: PreferencesDocument,
    damaged: readonly SlotRead[],
    values: Record<string, unknown>,
  ): Promise<void> {
    const rebuilt = normalizeClientLocalPreferences(values);
    try {
      for (const slot of damaged) {
        if (slot.kind !== 'unreadable' || slot.text === null) continue;
        await document.installBackup(
          document.backupLocation(new Date().toISOString()),
          slot.text,
        );
      }
      await document.install(
        'primary',
        JSON.stringify(
          { version: PREFERENCES_ENVELOPE_WRITE_VERSION, preferences: rebuilt },
          null,
          2,
        ),
      );
    } catch (error) {
      options.warn(
        'Client-local preferences could not be rebuilt; this session keeps them in memory.',
        error,
      );
      serveInMemory(rebuilt);
      return;
    }
    currentValue = rebuilt;
    persisting = true;
    try {
      await document.pruneBackups();
      for (const slot of ['lastGood', 'generation'] as const)
        await rm(document.slotPath(slot), { force: true });
    } catch (error) {
      options.warn(
        'Stale client-local preference files could not be removed.',
        error,
      );
    }
    await persist(rebuilt);
  }

  async function prepare(): Promise<void> {
    const document = resolveDocument();
    const primary = await readSlot(document, 'primary');
    if (primary.kind === 'readable') {
      currentValue = await repository.read('persisted');
      persisting = true;
      return;
    }
    const lastGood = await readSlot(document, 'lastGood');
    if (primary.kind === 'missing' && lastGood.kind === 'missing') {
      await seed(await legacyRead());
      return;
    }
    const source: LegacyClientLocalRead =
      lastGood.kind === 'readable'
        ? { kind: 'read', values: lastGood.payload }
        : await legacyRead();
    if (source.kind === 'pending') {
      serveInMemory(source.served);
      return;
    }
    const values = source.kind === 'read' ? source.values : {};
    if (primary.kind === 'unreadable' && primary.text === null) {
      serveInMemory(values);
      return;
    }
    await rebuild(document, [primary, lastGood], values);
  }

  return {
    ready: (): Promise<void> => {
      preparation ??= prepare()
        .catch((error: unknown) => {
          options.warn(
            'Client-local preferences could not be prepared; this session keeps them in memory.',
            error,
          );
        })
        .finally(() => {
          prepared = true;
        });
      return preparation;
    },
    isReady: (): boolean => prepared,
    current: (): ClientLocalPreferences => currentValue,
    write: async (patch): Promise<ClientLocalPreferences> => {
      const next = normalizeClientLocalPreferences({
        ...currentValue,
        ...patch,
      });
      currentValue = next;
      if (persisting) await persist(next);
      return next;
    },
    flush: (): Promise<void> => repository.flush(),
    resetForTests: (): void => {
      repository.resetForTests();
      currentValue = CLIENT_LOCAL_PREFERENCES_CODEC.defaults;
      persisting = false;
      prepared = false;
      preparation = null;
    },
  };
}
