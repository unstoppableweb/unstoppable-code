import { randomUUID } from 'node:crypto';
import { renameSync, rmSync } from 'node:fs';
import { mkdir, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import {
  CHAT_CLOSE_PENDING_REVOCATIONS_FILE,
  readPendingRevocations,
  type DamagedRevocation,
  type PendingRevocation,
  type PendingRevocationsJournal,
} from './archive-effects';
import {
  renameWithRetry,
  WINDOWS_RENAME_ATTEMPTS,
} from './delegation/private-storage';

export interface PendingSecretRevocationsOptions {
  readonly dataRoot: string;
  readonly os: string | null;
  readonly flushDirectory: (directoryPath: string) => Promise<unknown>;
}

export interface PendingSecretRevocations {
  readonly read: (
    beforeLegacyAccess?: boolean,
  ) => Promise<PendingRevocationsJournal>;
  readonly write: (
    entries: readonly (PendingRevocation | DamagedRevocation)[],
  ) => Promise<void>;
  readonly close: () => void;
}

export class PendingSecretRevocationsClosedError extends Error {
  constructor() {
    super('The pending secret revocations are closed.');
    this.name = 'PendingSecretRevocationsClosedError';
  }
}

export function createPendingSecretRevocations(
  options: PendingSecretRevocationsOptions,
): PendingSecretRevocations {
  const { dataRoot, flushDirectory } = options;
  const renameAttempts = options.os === 'win32' ? WINDOWS_RENAME_ATTEMPTS : 1;
  const journalPath = join(dataRoot, CHAT_CLOSE_PENDING_REVOCATIONS_FILE);
  let closed = false;
  const assertOpen = (): void => {
    if (closed) throw new PendingSecretRevocationsClosedError();
  };
  const install = (from: string, to: string): void => {
    assertOpen();
    renameSync(from, to);
  };
  const remove = (path: string): void => {
    assertOpen();
    rmSync(path, { force: true });
  };

  const write: PendingSecretRevocations['write'] = async (entries) => {
    assertOpen();
    const folder = dirname(journalPath);
    if (entries.length === 0) {
      remove(journalPath);
      await flushDirectory(folder);
      return;
    }
    await mkdir(folder, { recursive: true });
    await flushDirectory(dataRoot);
    const temporary = `${journalPath}.${randomUUID()}.tmp`;
    try {
      await writeFile(
        temporary,
        `${JSON.stringify({ version: 1, pending: entries })}\n`,
        { encoding: 'utf8', mode: 0o600, flush: true },
      );
      await renameWithRetry(
        temporary,
        journalPath,
        renameAttempts,
        (from, to) =>
          new Promise<void>((resolve) => {
            install(from, to);
            resolve();
          }),
      );
    } catch (error) {
      await rm(temporary, { force: true }).catch(() => undefined);
      throw error;
    }
    await flushDirectory(folder);
  };

  const read: PendingSecretRevocations['read'] = async (
    beforeLegacyAccess = false,
  ) => {
    const journal = await readPendingRevocations(
      dataRoot,
      beforeLegacyAccess ? flushDirectory : undefined,
    );
    const { pending, damaged, legacyPath } = journal;
    if (legacyPath && !closed) {
      if (pending.length || damaged.length)
        await write([...pending, ...damaged]);
      remove(legacyPath);
      await flushDirectory(dirname(legacyPath));
    }
    return journal;
  };

  return {
    read,
    write,
    close: (): void => {
      closed = true;
    },
  };
}
