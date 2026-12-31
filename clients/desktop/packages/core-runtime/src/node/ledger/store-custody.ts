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

/*
 * The Agent Ledger store's custody (CAN-9905 LG-2a): the only writer of
 * `<data>/ledger/ledger.sqlite` and the intent journals beside it. core-daemon
 * holds one, and since LG-3b runs the whole Ledger engine over it in process;
 * Electron main only probes for the database.
 *
 * The database opens on the first valid store call, never before: a probe,
 * a refused call or a journal read creates nothing. Once open, the
 * connection holds the EXCLUSIVE lock until `close()`, so a second opener (a
 * stale Electron main, another daemon) fails WRITER_UNAVAILABLE having
 * written nothing. A failed open is tried again on the next call. Calls run
 * to completion one at a time on that connection, as in the storage worker.
 */

const UNSENDABLE_RESULT_MESSAGE = 'The Ledger storage result could not be sent';

const JOURNAL_FILES: Readonly<Record<LedgerJournal, string>> = {
  lifecycleIntents: 'lifecycle-intents.json',
  guestRebindIntents: 'guest-rebind-intents.json',
  sessionEndIntents: 'session-end-intents.json',
};

/** The host platform's durable file steps (`@canopy/core-platform`). */
export interface LedgerStoreCustodyFiles {
  /** Renames over the target, retrying transient sharing violations. */
  readonly renameWithRetry: (from: string, to: string) => Promise<void>;
  /** Persists a folder's entries; rejects when it cannot. */
  readonly flushDirectory: (directoryPath: string) => Promise<unknown>;
}

export interface LedgerStoreCustodyOptions {
  /** `<data>/ledger`: the database and its journals. */
  readonly ledgerDir: string;
  readonly files: LedgerStoreCustodyFiles;
}

export interface LedgerStoreCustody {
  /** False only once the database file is known not to exist. */
  databaseMayExist(): Promise<boolean>;
  /** One storage contract call; refuses anything else. Never rejects. */
  call(method: string, args: unknown): Promise<LedgerStoreCallOutcome>;
  /** The journal's file, as the intent journals read and replace it. */
  journal(name: LedgerJournal): LedgerLifecycleIntentFile;
  /** Releases the database and its lock. */
  close(): void;
}

function isMissingPath(error: unknown): boolean {
  if (typeof error !== 'object' || error === null || !('code' in error)) {
    return false;
  }
  return error.code === 'ENOENT';
}

/**
 * Writes a complete, synced sibling file, then renames it over `path`. The
 * directory is created first, as for every persisted file; a journal is only
 * written once the Ledger database exists, so this never brings the Ledger
 * directory into being on its own.
 */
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
  // Until the directory is flushed, a crash can undo the rename, so a
  // failure here fails the write.
  await files.flushDirectory(directory);
}

/** The journal file at `path`. */
const CLOSED_MESSAGE = 'The Ledger store is closed';

function journalFile(
  files: LedgerStoreCustodyFiles,
  path: string,
  isClosed: () => boolean,
): LedgerLifecycleIntentFile {
  // Checked per operation: a journal taken before close() is refused after.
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
    // Creates, migrates and exclusively locks the database. Another holder
    // fails the open with WRITER_UNAVAILABLE, having written nothing.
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
