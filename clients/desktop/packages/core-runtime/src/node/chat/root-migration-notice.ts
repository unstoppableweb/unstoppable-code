import { createHash } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { isErrnoException } from '../type-guards';

export const ROOT_MIGRATION_CHAT_NOTICES_DIR = 'migration-chat-notices';

export interface RootMigration {
  readonly source: string;
  readonly destination: string;
  readonly transactionId: string;
  readonly completedAtMs: number;
}

export interface RootMigrationNotice {
  readonly text: string;
  readonly delivered: () => Promise<void>;
}

export interface RootMigrationNoticeRequest {
  readonly projectId: string;
  readonly worktreeId: string;
  readonly chatId: string;
  readonly provider: string | undefined;
  readonly userText: string;
  readonly createdAt: () => Promise<string | undefined>;
}

export interface RootMigrationNoticePorts {
  readonly migration: () => Promise<RootMigration | undefined>;
  readonly directory: () => string;
  readonly warn: (message: string, error: unknown) => void;
}

const RUNS_A_COMMAND = /^\s*[/$][A-Za-z0-9][A-Za-z0-9._:-]*(?=\s|$)/;

const settled = new Set<string>();

export async function prepareRootMigrationNotice(
  request: RootMigrationNoticeRequest,
  ports: RootMigrationNoticePorts,
): Promise<RootMigrationNotice | undefined> {
  try {
    return await prepare(request, ports);
  } catch (error) {
    ports.warn('Could not prepare migration notice', error);
    return undefined;
  }
}

async function prepare(
  request: RootMigrationNoticeRequest,
  ports: RootMigrationNoticePorts,
): Promise<RootMigrationNotice | undefined> {
  const { projectId, worktreeId, chatId, provider, userText } = request;
  if (provider !== 'claude' && provider !== 'codex') return undefined;
  if (RUNS_A_COMMAND.test(userText)) return undefined;
  const migration = await ports.migration();
  if (!migration) return undefined;
  const key = createHash('sha256')
    .update(
      JSON.stringify([migration.transactionId, projectId, worktreeId, chatId]),
    )
    .digest('hex');
  const directory = ports.directory();
  const receipt = join(directory, `${key}.json`);
  if (settled.has(receipt)) return undefined;
  try {
    await readFile(receipt, 'utf8');
    settled.add(receipt);
    return undefined;
  } catch (error) {
    if (!isErrnoException(error) || error.code !== 'ENOENT') throw error;
  }
  const value = await request.createdAt();
  const createdAt = value ? Date.parse(value) : NaN;
  if (!Number.isFinite(createdAt)) return undefined;
  if (createdAt >= migration.completedAtMs) {
    settled.add(receipt);
    return undefined;
  }
  return {
    text: `This work moved from ${migration.source} to ${migration.destination}. The old folder is a backup: do not read, edit, or run Git there. Map paths from earlier turns to the current root.`,
    delivered: async () => {
      if (settled.has(receipt)) return;
      settled.add(receipt);
      try {
        await mkdir(directory, { recursive: true, mode: 0o700 });
        await writeFile(
          receipt,
          JSON.stringify({ version: 1, delivered: true }),
          { mode: 0o600, flag: 'wx' },
        );
      } catch (error) {
        if (isErrnoException(error) && error.code === 'EEXIST') return;
        ports.warn('Could not persist delivery receipt', error);
      }
    },
  };
}
