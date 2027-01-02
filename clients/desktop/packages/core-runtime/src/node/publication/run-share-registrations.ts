import { randomUUID } from 'node:crypto';
import {
  lstat,
  mkdir,
  readFile,
  rename,
  unlink,
  writeFile,
} from 'node:fs/promises';
import { join } from 'node:path';
import { assertStorageWriteAllowed, STORAGE_OWNERSHIP } from '../../storage';
import { renameReplacing } from '../rename-replacing';
import { isErrnoException, isRecord } from '../type-guards';
import {
  normalizeCount,
  type SharedRunCommentTarget,
} from './run-comment-keys';

export const SHARED_RUN_REGISTRATIONS_FILE_NAME =
  'shared-run-registrations.json';

export interface RunShareRegistration extends SharedRunCommentTarget {
  readonly externalId: string;
  readonly accountId: string;
  readonly attempts: number;
}

function readRegistration(value: unknown): RunShareRegistration[] {
  if (!isRecord(value)) return [];
  const { projectId, worktreeId, chatId, externalId, accountId } = value;
  return typeof projectId === 'string' &&
    typeof worktreeId === 'string' &&
    typeof chatId === 'string' &&
    typeof externalId === 'string' &&
    externalId !== '' &&
    typeof accountId === 'string' &&
    accountId !== ''
    ? [
        {
          projectId,
          worktreeId,
          chatId,
          externalId,
          accountId,
          attempts: normalizeCount(value.attempts),
        },
      ]
    : [];
}

export interface RunShareRegistrationStore {
  load(): Promise<readonly RunShareRegistration[]>;
  save(pending: readonly RunShareRegistration[]): Promise<void>;
}

export function createRunShareRegistrationStore(options: {
  readonly dataRoot: string;
  readonly platform: string | null;
}): RunShareRegistrationStore {
  const file = join(options.dataRoot, SHARED_RUN_REGISTRATIONS_FILE_NAME);
  let last: Promise<unknown> = Promise.resolve();

  const write = async (
    pending: readonly RunShareRegistration[],
  ): Promise<void> => {
    assertStorageWriteAllowed(
      'shared_run_comments',
      'daemon',
      STORAGE_OWNERSHIP,
    );
    const existing = await lstat(file).catch((error: unknown) => {
      if (isErrnoException(error) && error.code === 'ENOENT') return null;
      throw error;
    });
    if (existing && !existing.isFile())
      throw new Error('Refusing to replace a list that is not a file.');
    if (!existing && pending.length === 0) return;
    await mkdir(options.dataRoot, { recursive: true });
    const staged = join(
      options.dataRoot,
      `.${SHARED_RUN_REGISTRATIONS_FILE_NAME}.${randomUUID()}.tmp`,
    );
    try {
      await writeFile(
        staged,
        `${JSON.stringify({ version: 1, pending }, null, 2)}\n`,
        { encoding: 'utf8', mode: 0o600 },
      );
      await renameReplacing(staged, file, {
        platform: options.platform,
        rename,
      });
    } catch (error) {
      await unlink(staged).catch(() => undefined);
      throw error;
    }
  };

  return {
    load: async () => {
      try {
        const saved: unknown = JSON.parse(await readFile(file, 'utf8'));
        return isRecord(saved) && Array.isArray(saved.pending)
          ? saved.pending.flatMap(readRegistration)
          : [];
      } catch {
        return [];
      }
    },
    save: (pending) => {
      const saved = last.then(() => write(pending));
      last = saved.catch(() => undefined);
      return saved;
    },
  };
}
