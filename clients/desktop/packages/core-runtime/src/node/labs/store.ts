import { randomUUID } from 'node:crypto';
import { lstatSync, readFileSync } from 'node:fs';
import { mkdir, open, rename, unlink } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import {
  LOCAL_SANDBOX_EXPERIMENT_ID,
  localLabsChoicesFileSchema,
} from '@canopy/protocol/experiments';
import {
  STORAGE_OWNERSHIP,
  StorageOutcomeUnknownError,
  assertAdmittedWriter,
  isStorageOutcomeUnknownError,
} from '../../storage';
import {
  LabsChoicesWriteUncertainError,
  type LabsDesktopChoices,
} from './errors';

/** The module the three Labs storage rows admit as their one writer. */
export const LABS_WRITER_MODULE =
  'packages/core-runtime/src/node/labs/store.ts';

type LabsNamespace =
  | 'labs_experiment_choices'
  | 'labs_experiment_pending_sync'
  | 'labs_experiment_availability_cache';
const CHOICES = ['labs-experiments', 'choices.json'] as const;
const MAX_BYTES = 512 * 1024;
const RENAME_RETRY_DELAYS_MS = [50, 100, 150, 200, 250] as const;

/**
 * Generic host primitives core-daemon supplies (core-platform adapters):
 * path safety, JSON reads, the folder flush and the in-process sandbox gate
 * cache. Every byte of the three Labs files is written here.
 */
export interface LabsStoragePorts {
  flushDirectory(dir: string): Promise<void>;
  sandbox: {
    /** Runs sandbox state work, wrapping unexpected errors. */
    operation<T>(work: () => Promise<T>): Promise<T>;
    /** A safe app-data path: no symlink, single link, regular file. */
    stateFile(
      dataRoot: string,
      parts: readonly string[],
      create?: boolean,
    ): Promise<string>;
    readJson(path: string, maxBytes: number): Promise<unknown>;
    invalid(message: string): Error;
    isInvalid(error: unknown): boolean;
  };
  /** The installed choices for this process's sandbox gate; undefined: unknown. */
  noteChoices(
    dataRoot: string,
    installed: { desktop: LabsDesktopChoices } | undefined,
  ): void;
}

async function renameWithRetry(source: string, target: string): Promise<void> {
  for (let attempt = 0; ; attempt += 1) {
    try {
      await rename(source, target);
      return;
    } catch (error) {
      const wait = RENAME_RETRY_DELAYS_MS[attempt];
      const code = (error as NodeJS.ErrnoException | null)?.code;
      if (
        wait === undefined ||
        !['EPERM', 'EACCES', 'EBUSY'].includes(`${code}`)
      )
        throw error;
      await delay(wait);
    }
  }
}

function readCache(path: string): unknown {
  try {
    const file = lstatSync(path);
    if (!file.isFile() || file.nlink !== 1 || file.size > 512 * 1024)
      return null;
    return JSON.parse(readFileSync(path, 'utf8'));
  } catch (error) {
    if (
      typeof error === 'object' &&
      error !== null &&
      'code' in error &&
      error.code === 'ENOENT'
    )
      return undefined;
    return null;
  }
}

export interface LabsStorage {
  readonly choicesPath: string;
  readonly pendingSyncPath: string;
  readonly availabilityPath: string;
  read(path: string): unknown;
  write(
    path: string,
    data: string,
    options?: { recoverByDisablingSandbox?: boolean },
  ): Promise<void>;
}

/** Core-daemon's Labs store (CAN-9905): the admitted writer of its 3 files. */
export function createLabsStorage(
  dataRoot: string,
  ports: LabsStoragePorts,
): LabsStorage {
  const choicesPath = join(dataRoot, ...CHOICES);
  const pendingSyncPath = join(
    dataRoot,
    'labs-experiments',
    'pending-sync.json',
  );
  const availabilityPath = join(
    dataRoot,
    'feature-flags',
    'labs-experiments-cache.json',
  );
  const namespaces = new Map<string, LabsNamespace>([
    [choicesPath, 'labs_experiment_choices'],
    [pendingSyncPath, 'labs_experiment_pending_sync'],
    [availabilityPath, 'labs_experiment_availability_cache'],
  ]);
  /** A synced sibling renamed over the target, then the folder flushed. */
  const install = async (
    namespace: LabsNamespace,
    path: string,
    data: string,
  ): Promise<void> => {
    const temp = join(
      dirname(path),
      `.${basename(path)}.${process.pid}.${randomUUID()}.tmp`,
    );
    let installed = false;
    try {
      const handle = await open(temp, 'wx', 0o600);
      try {
        await handle.writeFile(data, 'utf8');
        await handle.sync();
      } finally {
        await handle.close();
      }
      await renameWithRetry(temp, path);
      installed = true;
    } finally {
      if (!installed) await unlink(temp).catch(() => undefined);
    }
    try {
      await ports.flushDirectory(dirname(path));
    } catch (error) {
      throw new StorageOutcomeUnknownError('directory_flush', error, namespace);
    }
  };
  const readDesktop = (): Promise<LabsDesktopChoices> =>
    ports.sandbox.operation(async () => {
      const path = await ports.sandbox.stateFile(dataRoot, CHOICES);
      const value = await ports.sandbox.readJson(path, MAX_BYTES);
      if (value === undefined) return undefined;
      const parsed = localLabsChoicesFileSchema.safeParse(value);
      if (!parsed.success)
        throw ports.sandbox.invalid('Local Labs choices are invalid.');
      return parsed.data.desktop;
    });
  /** Merges into the installed file, keeping its other desktop keys. */
  const writeChoices = async (
    value: unknown,
    options: { recoverByDisablingSandbox?: boolean } = {},
  ): Promise<void> => {
    const unknownOutcome = await ports.sandbox.operation(async () => {
      const path = await ports.sandbox.stateFile(dataRoot, CHOICES, true);
      const next = localLabsChoicesFileSchema.parse(value);
      const recover =
        options.recoverByDisablingSandbox &&
        next.desktop?.[LOCAL_SANDBOX_EXPERIMENT_ID] === false;
      const raw = await ports.sandbox
        .readJson(path, MAX_BYTES)
        .catch((error: unknown) => {
          if (recover && ports.sandbox.isInvalid(error)) return undefined;
          throw error;
        });
      const installed = localLabsChoicesFileSchema.safeParse(raw);
      if (raw !== undefined && !installed.success && !recover)
        throw ports.sandbox.invalid('Local Labs choices are invalid.');
      const desktop = {
        ...installed.data?.desktop,
        [LOCAL_SANDBOX_EXPERIMENT_ID]: undefined,
        localSandboxAvailability: undefined,
        ...next.desktop,
      };
      const parsed = { ...installed.data, ...next, desktop };
      const data = JSON.stringify(parsed);
      if (Buffer.byteLength(data) > MAX_BYTES)
        throw ports.sandbox.invalid('Sandbox state exceeds its size limit.');
      try {
        await install('labs_experiment_choices', path, data);
      } catch (error) {
        if (!isStorageOutcomeUnknownError(error)) throw error;
        return error;
      }
      ports.noteChoices(dataRoot, { desktop: parsed.desktop });
      return undefined;
    });
    if (unknownOutcome === undefined) return;
    const installed = await readDesktop().then(
      (desktop) => ({ desktop }),
      () => undefined,
    );
    ports.noteChoices(dataRoot, installed);
    throw new LabsChoicesWriteUncertainError(installed, unknownOutcome);
  };
  return {
    choicesPath,
    pendingSyncPath,
    availabilityPath,
    read: readCache,
    write: async (
      path: string,
      data: string,
      options?: { recoverByDisablingSandbox?: boolean },
    ): Promise<void> => {
      const namespace = namespaces.get(path);
      if (namespace === undefined) throw new Error('Not a Labs store file.');
      // Admitted before anything is created or written.
      assertAdmittedWriter(
        namespace,
        'daemon',
        LABS_WRITER_MODULE,
        STORAGE_OWNERSHIP,
      );
      if (namespace === 'labs_experiment_choices')
        return writeChoices(JSON.parse(data), options);
      await mkdir(dirname(path), { recursive: true });
      await install(namespace, path, data);
    },
  };
}
