import { readFile } from 'node:fs/promises';
import { z } from 'zod';
import type { ReachBackServer } from '@canopy/core-runtime/node/mcp-host-requests';
import { writeFileAtomically } from '@canopy/execution-engine/node/lib/atomic-file';
import { isMissingFileError } from '../../lib/fs-utils';
import { logMainProcessWarn } from '../../lib/main-process-logging';

const id = z.string().min(1).max(512);

const serverSchema = z.object({
  serverId: id,
  configId: id,
  connectionId: id,
  displayName: z.string().min(1).max(200),
  enabledTools: z.array(z.string().min(1).max(256)).max(500).nullable(),
  allowWithoutAsking: z.array(z.string().min(1).max(256)).max(500),
  allowedAt: z.iso.datetime({ offset: true }),
});

const fileSchema = z.object({
  version: z.literal(1),
  accounts: z.record(id, z.array(z.unknown())),
});

type Accounts = Map<string, readonly ReachBackServer[]>;

export interface ReachBackAllowListOptions {
  readonly filePath: () => string;
  readonly read?: (path: string) => Promise<string | null>;
  readonly write?: (path: string, data: string) => Promise<void>;
}

export interface ReachBackAllowList {
  list(accountId: string): Promise<readonly ReachBackServer[]>;
  find(
    accountId: string,
    target: {
      readonly connectionId: string;
      readonly serverId: string;
      readonly configId: string;
    },
  ): Promise<ReachBackServer | null>;
  allow(accountId: string, server: ReachBackServer): Promise<void>;
  disallow(
    accountId: string,
    serverId: string,
    configId: string,
  ): Promise<boolean>;
  forgetAccount(accountId: string): Promise<void>;
  onChange(listener: (accountId: string) => void): () => void;
}

async function readText(path: string): Promise<string | null> {
  try {
    return await readFile(path, 'utf8');
  } catch (error) {
    if (isMissingFileError(error)) return null;
    throw error;
  }
}

function parse(text: string | null): Accounts {
  const accounts: Accounts = new Map();
  if (text === null) return accounts;
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch {
    logMainProcessWarn('[cloud-reach-back] The allow list is unreadable.');
    return accounts;
  }
  const file = fileSchema.safeParse(json);
  if (!file.success) {
    logMainProcessWarn('[cloud-reach-back] The allow list is unreadable.');
    return accounts;
  }
  for (const [accountId, rows] of Object.entries(file.data.accounts)) {
    const servers = rows.flatMap((row) => {
      const server = serverSchema.safeParse(row);
      return server.success ? [server.data] : [];
    });
    if (servers.length > 0) accounts.set(accountId, servers);
  }
  return accounts;
}

export function createReachBackAllowList(
  options: ReachBackAllowListOptions,
): ReachBackAllowList {
  const read = options.read ?? readText;
  const write =
    options.write ??
    ((path: string, data: string): Promise<void> =>
      writeFileAtomically(path, data, { durable: true, mode: 0o600 }));
  const listeners = new Set<(accountId: string) => void>();
  let loaded: Promise<Accounts> | null = null;
  let queue: Promise<unknown> = Promise.resolve();

  const accounts = (): Promise<Accounts> => {
    loaded ??= read(options.filePath()).then(parse);
    return loaded;
  };

  const mutate = <T>(
    accountId: string,
    change: (servers: readonly ReachBackServer[]) => {
      readonly servers: readonly ReachBackServer[];
      readonly result: T;
      readonly changed: boolean;
    },
  ): Promise<T> => {
    const run = queue.then(async () => {
      const current = await accounts();
      const next = change(current.get(accountId) ?? []);
      if (!next.changed) return next.result;
      const updated: Accounts = new Map(current);
      if (next.servers.length === 0) updated.delete(accountId);
      else updated.set(accountId, next.servers);
      await write(
        options.filePath(),
        `${JSON.stringify({ version: 1, accounts: Object.fromEntries(updated) }, null, 2)}\n`,
      );
      loaded = Promise.resolve(updated);
      for (const listener of listeners) {
        try {
          listener(accountId);
        } catch (error) {
          logMainProcessWarn(
            '[cloud-reach-back] An allow list listener failed.',
            error,
          );
        }
      }
      return next.result;
    });
    queue = run.catch(() => undefined);
    return run;
  };

  const same = (
    server: ReachBackServer,
    serverId: string,
    configId: string,
  ): boolean => server.serverId === serverId && server.configId === configId;

  return {
    async list(accountId) {
      await queue;
      return (await accounts()).get(accountId) ?? [];
    },
    async find(accountId, target) {
      await queue;
      const servers = (await accounts()).get(accountId) ?? [];
      return (
        servers.find(
          (server) =>
            server.connectionId === target.connectionId &&
            same(server, target.serverId, target.configId),
        ) ?? null
      );
    },
    allow(accountId, server) {
      const parsed = serverSchema.parse(server);
      return mutate(accountId, (servers) => ({
        servers: [
          ...servers.filter(
            (row) => !same(row, parsed.serverId, parsed.configId),
          ),
          parsed,
        ],
        result: undefined,
        changed: true,
      }));
    },
    disallow(accountId, serverId, configId) {
      return mutate(accountId, (servers) => {
        const kept = servers.filter((row) => !same(row, serverId, configId));
        const changed = kept.length !== servers.length;
        return { servers: kept, result: changed, changed };
      });
    },
    forgetAccount(accountId) {
      return mutate(accountId, (servers) => ({
        servers: [],
        result: undefined,
        changed: servers.length > 0,
      }));
    },
    onChange(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
  };
}

export function forgetSignedOutAccounts(
  stores: readonly {
    forgetAccount(accountId: string): Promise<void>;
  }[],
  options: {
    readonly currentAccountId: () => string | null;
    readonly onAccountChange: (
      listener: (accountId: string | null) => void,
    ) => () => void;
  },
): () => void {
  let current = options.currentAccountId();
  return options.onAccountChange((accountId) => {
    const previous = current;
    current = accountId;
    if (previous === null || previous === accountId) return;
    for (const store of stores)
      void store
        .forgetAccount(previous)
        .catch((error: unknown) =>
          logMainProcessWarn(
            '[cloud-reach-back] Could not drop a signed-out account.',
            error,
          ),
        );
  });
}
