import { readFile } from 'node:fs/promises';
import { z } from 'zod';
import {
  REACH_BACK_DECISIONS,
  type ReachBackActivityEntry,
} from '@canopy/core-runtime/node/mcp-host-requests';
import { writeFileAtomically } from '@canopy/execution-engine/node/lib/atomic-file';
import { isMissingFileError } from '../../lib/fs-utils';
import { logMainProcessWarn } from '../../lib/main-process-logging';

export const ACTIVITY_LIMIT = 200;

const id = z.string().min(1).max(512);

const entrySchema = z.object({
  at: z.iso.datetime({ offset: true }),
  chat: z.object({ id, title: z.string().max(120) }).nullable(),
  serverId: id,
  configId: id,
  toolName: z.string().min(1).max(256).nullable(),
  decision: z.enum(REACH_BACK_DECISIONS),
  status: z.number().int().min(100).max(599).nullable(),
});

const fileSchema = z.object({
  version: z.literal(1),
  accounts: z.record(id, z.array(z.unknown())),
});

export interface ReachBackActivityLogOptions {
  readonly filePath: () => string;
  readonly currentAccountId?: () => string | null;
  readonly read?: (path: string) => Promise<string | null>;
  readonly write?: (path: string, data: string) => Promise<void>;
}

export interface ReachBackActivityLog {
  list(accountId: string): Promise<readonly ReachBackActivityEntry[]>;
  record(accountId: string, entry: ReachBackActivityEntry): Promise<void>;
  forgetAccount(accountId: string): Promise<void>;
}

async function readText(path: string): Promise<string | null> {
  try {
    return await readFile(path, 'utf8');
  } catch (error) {
    if (isMissingFileError(error)) return null;
    throw error;
  }
}

type Accounts = Map<string, readonly ReachBackActivityEntry[]>;

function parse(text: string | null): Accounts {
  const accounts: Accounts = new Map();
  if (text === null) return accounts;
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch {
    logMainProcessWarn('[cloud-reach-back] The call log is unreadable.');
    return accounts;
  }
  const file = fileSchema.safeParse(json);
  if (!file.success) {
    logMainProcessWarn('[cloud-reach-back] The call log is unreadable.');
    return accounts;
  }
  for (const [accountId, rows] of Object.entries(file.data.accounts)) {
    const entries = rows.flatMap((row) => {
      const entry = entrySchema.safeParse(row);
      return entry.success ? [entry.data] : [];
    });
    if (entries.length > 0)
      accounts.set(accountId, entries.slice(0, ACTIVITY_LIMIT));
  }
  return accounts;
}

export function logTitle(title: string): string {
  const line = title.replace(/\s+/g, ' ').trim();
  return line.length <= 120 ? line : `${line.slice(0, 119)}…`;
}

export function createReachBackActivityLog(
  options: ReachBackActivityLogOptions,
): ReachBackActivityLog {
  const read = options.read ?? readText;
  const write =
    options.write ??
    ((path: string, data: string): Promise<void> =>
      writeFileAtomically(path, data, { durable: true, mode: 0o600 }));
  let loaded: Promise<Accounts> | null = null;
  let queue: Promise<unknown> = Promise.resolve();

  const accounts = (): Promise<Accounts> => {
    loaded ??= read(options.filePath()).then(parse);
    return loaded;
  };

  const mutate = (
    accountId: string,
    change: (
      entries: readonly ReachBackActivityEntry[],
    ) => readonly ReachBackActivityEntry[] | null,
  ): Promise<void> => {
    const run = queue.then(async () => {
      const current = await accounts();
      const next = change(current.get(accountId) ?? []);
      if (next === null) return;
      const updated: Accounts = new Map(current);
      if (next.length === 0) updated.delete(accountId);
      else updated.set(accountId, next);
      await write(
        options.filePath(),
        `${JSON.stringify({ version: 1, accounts: Object.fromEntries(updated) }, null, 2)}\n`,
      );
      loaded = Promise.resolve(updated);
    });
    queue = run.catch(() => undefined);
    return run;
  };

  return {
    async list(accountId) {
      await queue;
      return (await accounts()).get(accountId) ?? [];
    },
    record(accountId, entry) {
      const checked = entrySchema.safeParse({
        ...entry,
        chat:
          entry.chat === null
            ? null
            : { id: entry.chat.id, title: logTitle(entry.chat.title) },
      });
      if (!checked.success) return Promise.reject(checked.error);
      const parsed = checked.data;
      return mutate(accountId, (entries) =>
        options.currentAccountId !== undefined &&
        options.currentAccountId() !== accountId
          ? null
          : [parsed, ...entries].slice(0, ACTIVITY_LIMIT),
      );
    },
    forgetAccount(accountId) {
      return mutate(accountId, (entries) => (entries.length > 0 ? [] : null));
    },
  };
}
