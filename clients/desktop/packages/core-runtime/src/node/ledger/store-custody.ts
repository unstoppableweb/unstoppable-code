import { randomUUID } from 'node:crypto';
import { mkdir, open, readFile, stat, unlink } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import type {
  LedgerJournal,
  LedgerStoreCallOutcome,
} from '@canopy/protocol/canopy-core';
import { damagedCopiesOf, pruneDamagedCopies } from '../damaged-copies';
import type { LedgerLifecycleIntentFile } from './lifecycle-intents';
import { LedgerStorageHostError } from './storage-host';
import { LedgerRepository } from './store';
import {
  ledgerStorageInternalError,
  refuseLedgerStorageCall,
  runLedgerStorageCall,
  toLedgerStorageError,
} from './storage-dispatch';
import {
  ledgerStoreSizeError,
  toLedgerStorageJson,
} from './storage-worker-contract';

const UNSENDABLE_RESULT_MESSAGE = 'The Ledger storage result could not be sent';

const JOURNAL_FILES: Readonly<Record<LedgerJournal, string>> = {
  lifecycleIntents: 'lifecycle-intents.json',
  guestRebindIntents: 'guest-rebind-intents.json',
  sessionEndIntents: 'session-end-intents.json',
};

export interface LedgerStoreCustodyFiles {
  readonly renameWithRetry: (from: string, to: string) => Promise<void>;
  readonly flushDirectory: (directoryPath: string) => Promise<unknown>;
}

export interface LedgerStoreCustodyOptions {
  readonly ledgerDir: string;
  readonly files: LedgerStoreCustodyFiles;
}

export interface LedgerStoreCustody {
  databaseMayExist(): Promise<boolean>;
  call(method: string, args: unknown): Promise<LedgerStoreCallOutcome>;
  journal(name: LedgerJournal): LedgerLifecycleIntentFile;
  close(): void;
}

function isMissingPath(error: unknown): boolean {
  if (typeof error !== 'object' || error === null || !('code' in error)) {
    return false;
  }
  return error.code === 'ENOENT';
}

async function replaceDurably(
  files: LedgerStoreCustodyFiles,
  path: string,
  content: string,
): Promise<void> {
  const directory = dirname(path);
  await mkdir(directory, { recursive: true });
  const temporary = join(
    directory,
    `.${basename(path)}.${process.pid}.${randomUUID()}.tmp`,
  );
  let installed = false;
  try {
    const handle = await open(temporary, 'wx', 0o600);
    try {
      await handle.writeFile(content, 'utf8');
      await handle.sync();
    } finally {
      await handle.close();
    }
    await files.renameWithRetry(temporary, path);
    installed = true;
  } finally {
    if (!installed) await unlink(temporary).catch(() => undefined);
  }
  await files.flushDirectory(directory);
}

const CLOSED_MESSAGE = 'The Ledger store is closed';

function journalFile(
  files: LedgerStoreCustodyFiles,
  path: string,
  isClosed: () => boolean,
): LedgerLifecycleIntentFile {
  const assertOpen = (): void => {
    if (isClosed())
      throw new LedgerStorageHostError('STORAGE_UNAVAILABLE', CLOSED_MESSAGE);
  };
  return {
    read: async (): Promise<string | null> => {
      assertOpen();
      try {
        return await readFile(path, 'utf8');
      } catch (error) {
        if (isMissingPath(error)) return null;
        throw error;
      }
    },
    replace: async (content: string): Promise<void> => {
      assertOpen();
      await replaceDurably(files, path, content);
    },
    preserveDamaged: async (
      content: string,
      detectedAt: string,
    ): Promise<void> => {
      assertOpen();
      await replaceDurably(
        files,
        `${path}.corrupt-${detectedAt.replace(/[^0-9A-Za-z]/g, '-')}`,
        content,
      );
      await pruneDamagedCopies(damagedCopiesOf(path, '.corrupt-'));
    },
  };
}

export function openLedgerStoreCustody({
  ledgerDir,
  files,
}: LedgerStoreCustodyOptions): LedgerStoreCustody {
  const databasePath = join(ledgerDir, 'ledger.sqlite');
  let repository: LedgerRepository | undefined;
  let closed = false;

  function opened(): LedgerRepository {
    repository ??= LedgerRepository.open({ databasePath });
    return repository;
  }

  function call(method: string, args: unknown): LedgerStoreCallOutcome {
    const refused = refuseLedgerStorageCall(method, args);
    if (refused !== null) return { ok: false, error: refused };
    if (closed) {
      return {
        ok: false,
        error: {
          reason: 'STORAGE_UNAVAILABLE',
          message: CLOSED_MESSAGE,
        },
      };
    }
    let open: LedgerRepository;
    try {
      open = opened();
    } catch (error) {
      return { ok: false, error: toLedgerStorageError(error) };
    }
    const outcome = runLedgerStorageCall(open, method, args);
    if (!outcome.ok) {
      if (outcome.error.details === undefined) return outcome;
      const error = ledgerStoreSizeError('details', outcome.error.details);
      return error === null ? outcome : { ok: false, error };
    }
    const result =
      outcome.result === undefined ? null : toLedgerStorageJson(outcome.result);
    if (result === undefined) {
      return {
        ok: false,
        error: ledgerStorageInternalError(UNSENDABLE_RESULT_MESSAGE),
      };
    }
    const error = ledgerStoreSizeError('result', result);
    return error === null ? { ok: true, result } : { ok: false, error };
  }

  return {
    databaseMayExist: async (): Promise<boolean> => {
      if (repository !== undefined) return true;
      try {
        return (await stat(databasePath)).isFile();
      } catch (error) {
        return !isMissingPath(error);
      }
    },
    call: (method, args) => Promise.resolve(call(method, args)),
    journal: (name) =>
      journalFile(files, join(ledgerDir, JOURNAL_FILES[name]), () => closed),
    close: (): void => {
      closed = true;
      repository?.close();
      repository = undefined;
    },
  };
}
