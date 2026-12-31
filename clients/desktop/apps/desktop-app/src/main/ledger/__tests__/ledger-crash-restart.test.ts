import { spawn, type ChildProcess } from 'node:child_process';
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import {
  LEDGER_COMMAND_OPERATIONS,
  type LedgerStorageCounts,
} from '@canopy/core-runtime/node/ledger/store';
import {
  addInput,
  setUpLedger,
  updateInput,
  type LedgerTestContext,
} from '@canopy/core-runtime/node/ledger/store/__tests__/ledger-test-harness';
import type { LedgerAddEntryParams } from '@canopy/protocol/canopy-core';
import { z } from 'zod';
import type * as TsxWorkerThreads from './fixtures/tsx-worker-threads';

jest.mock('node:worker_threads', () =>
  jest
    .requireActual<typeof TsxWorkerThreads>('./fixtures/tsx-worker-threads')
    .createTsxWorkerThreads({ observeSqliteCalls: true }),
);

import type { LedgerStorageClient } from '@canopy/core-runtime/node/ledger/ledger-store-client';
import { createWorkerLedgerStoreClient } from '@canopy/core-runtime/node/ledger/storage-client';
import { LedgerStorageHost } from '@canopy/core-runtime/node/ledger/storage-host';
import { TSX_EXEC_ARGV, startedWorkers } from './fixtures/tsx-worker-threads';
import { registerLedgerDaemonWriterSuite } from './ledger-daemon-writer-suite';
import type * as LifecycleRouteModule from '../daemon-ledger-lifecycle-route';
import type * as RouteModule from '../daemon-ledger-route';
import type * as SyncHostModule from '../sync-host';

jest.setTimeout(60_000);

const WORKER_ENTRY = join(
  __dirname,
  'fixtures',
  'ledger-storage-worker-entry.ts',
);
const OPEN_PROBE = join(__dirname, 'fixtures', 'ledger-open-probe.ts');
const CRASH_WRITER = join(__dirname, 'fixtures', 'ledger-crash-writer.ts');
const REPO_ROOT = resolve(__dirname, '..', '..', '..', '..', '..', '..');
const REQUEST_TIMEOUT_MS = 30_000;
const WORKER_EXIT_WAIT_MS = 30_000;
const SLOW_TITLE = 'Overrun the request timeout';
const TASK: LedgerAddEntryParams = {
  type: 'TASK',
  title: 'Acknowledged before the crash',
  content: 'Must survive the restart.',
};
const COMMANDS = ['addEntry', 'updateEntry'] as const;
const WRITER_COMMANDS = [...COMMANDS, ...COMMANDS, ...COMMANDS];

const WriterLineSchema = z.discriminatedUnion('type', [
  z.object({
    type: z.literal('ack'),
    method: z.enum(COMMANDS),
    args: z.array(z.unknown()),
    receipt: z.looseObject({ entry: z.looseObject({ entryId: z.string() }) }),
  }),
  z.object({
    type: z.literal('state'),
    authorityId: z.string(),
    ledgerId: z.string(),
    counts: z.record(z.string(), z.number()),
    outbox: z.array(z.unknown()),
  }),
  z.object({ type: z.enum(['paused', 'unpaused']) }),
]);

let tempDir: string;
const hosts: LedgerStorageHost[] = [];
const children: ChildProcess[] = [];
const contexts: LedgerTestContext[] = [];

beforeEach(() => {
  tempDir = mkdtempSync(join(tmpdir(), 'ledger-crash-restart-'));
  startedWorkers.length = 0;
});

afterEach(async () => {
  jest.useRealTimers();
  // Stops a fixture a failed test left paused; it exits within 60 s anyway.
  for (const child of children.splice(0)) child.kill('SIGKILL');
  await Promise.all(hosts.splice(0).map((host) => host.shutdown()));
  for (const context of contexts.splice(0)) context.dispose();
  rmSync(tempDir, { recursive: true, force: true });
});

function createHost(
  dbPath: string,
  requestTimeoutMs?: number,
  workerExitWaitMs?: number,
): { host: LedgerStorageHost; client: LedgerStorageClient } {
  const host = new LedgerStorageHost({
    dbPath,
    workerEntry: WORKER_ENTRY,
    requestTimeoutMs,
    workerExitWaitMs,
  });
  hosts.push(host);
  return { host, client: createWorkerLedgerStoreClient(host) };
}

/** Runs `use` on a database no connection holds, locked as the store does. */
function withRaw<Result>(
  dbPath: string,
  use: (raw: DatabaseSync) => Result,
): Result {
  const raw = new DatabaseSync(dbPath);
  try {
    raw.exec('PRAGMA locking_mode = EXCLUSIVE');
    return use(raw);
  } finally {
    raw.close();
  }
}

/** Counts after `adds` more adds: one row more of each but scopes and actors. */
function withAdds(
  { scopes, actors, ...perAdd }: LedgerStorageCounts,
  adds: number,
): Record<string, number> {
  const grown = Object.entries(perAdd).map(([kind, rows]): [string, number] => [
    kind,
    rows + adds,
  ]);
  return { scopes, actors, ...Object.fromEntries(grown) };
}

interface ChildRun {
  readonly stdout: string;
  readonly stderr: string;
  readonly code: number | null;
  readonly signal: NodeJS.Signals | null;
}

/** Runs a fixture through tsx, killing it with SIGKILL once it pauses. */
function runFixture(
  script: string,
  args: readonly string[],
): Promise<ChildRun> {
  return new Promise<ChildRun>((resolveRun, reject) => {
    const child = spawn(process.execPath, [...TSX_EXEC_ARGV, script, ...args], {
      cwd: REPO_ROOT,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    children.push(child);
    let stdout = '';
    let stderr = '';
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (chunk: string): void => {
      stdout += chunk;
      if (stdout.includes('{"type":"paused"}')) child.kill('SIGKILL');
    });
    child.stderr.on('data', (chunk: string): void => {
      stderr += chunk;
    });
    child.once('error', reject);
    child.once('close', (code: number | null, signal: NodeJS.Signals | null) =>
      resolveRun({ stdout, stderr, code, signal }),
    );
  });
}

/** The lines a crash writer printed before the parent killed it. */
function killedWriterLines(run: ChildRun): z.infer<typeof WriterLineSchema>[] {
  // Windows may report the forced termination as an exit code.
  if (process.platform !== 'win32') {
    expect(run).toMatchObject({ code: null, signal: 'SIGKILL' });
  }
  expect(run.code).not.toBe(0);
  const lines = run.stdout.trim().split('\n');
  return lines.map((line) => WriterLineSchema.parse(JSON.parse(line)));
}

async function probeOpen(dbPath: string): Promise<unknown> {
  const run = await runFixture(OPEN_PROBE, [dbPath]);
  expect(run).toMatchObject({ code: 0 });
  return JSON.parse(run.stdout);
}

describe('Ledger crash and restart', () => {
  it('restarts a worker that timed out while writing its entry row, with the command applied whole or not at all', async () => {
    const context = setUpLedger();
    contexts.push(context);
    context.repository.close();
    const dbPath = context.databasePath;
    const { client } = createHost(
      dbPath,
      REQUEST_TIMEOUT_MS,
      WORKER_EXIT_WAIT_MS,
    );
    const addAcknowledged = addInput(context, context.user, TASK, 'add');
    const added = await client.addEntry(addAcknowledged);
    const updateAcknowledged = updateInput(
      context,
      context.user,
      {
        entryId: added.entry.entryId,
        expectedRevision: 1,
        status: 'IN_PROGRESS',
      },
      'update',
    );
    const updated = await client.updateEntry(updateAcknowledged);
    const before = await client.getStorageCounts();
    const slowAdd = addInput(
      context,
      context.user,
      { ...TASK, title: SLOW_TITLE },
      'timed-out-add',
    );

    const oldWorker = startedWorkers[0];
    if (!oldWorker) throw new Error('No storage worker started');
    const paused = oldWorker.pauseNextEntryInsert();
    // Only the deliberately blocked request runs on the fake clock.
    jest.useFakeTimers({ doNotFake: ['nextTick', 'setImmediate'] });
    try {
      const rejected = expect(client.addEntry(slowAdd)).rejects.toMatchObject({
        reason: 'STORAGE_UNAVAILABLE',
        message: 'Ledger storage did not answer',
      });
      await Promise.race([
        paused,
        rejected.then(() => {
          throw new Error(
            'Storage request rejected before its entry INSERT barrier',
          );
        }),
      ]);
      jest.advanceTimersByTime(REQUEST_TIMEOUT_MS);
      await rejected;
      // The INSERT returned, but the transaction has not reached COMMIT.
      expect(oldWorker.termination).toEqual({ active: true, sqliteCall: 1 });
    } finally {
      jest.useRealTimers();
    }

    const after = await client.getStorageCounts();
    // The host started the fresh worker only after the original exit event.
    await oldWorker.exited;
    expect(oldWorker.workersStartedAtExit).toBe(1);
    expect(startedWorkers).toHaveLength(2);
    // The fresh worker holds the lock the terminated one released.
    await expect(probeOpen(dbPath)).resolves.toEqual({
      opened: false,
      reason: 'WRITER_UNAVAILABLE',
    });

    const slowKeys = await client.listReceiptKeys({
      ledgerId: context.ledgerId,
      operation: LEDGER_COMMAND_OPERATIONS.addEntry,
      idempotencyKeys: ['timed-out-add'],
    });
    expect(slowKeys).toEqual([]);
    expect(after).toEqual(before);
    // The paused transaction rolled back whole; the same command can retry.
    const replay = await client.addEntry(slowAdd);
    expect(replay.entry.title).toBe(SLOW_TITLE);
    const afterRetry = withAdds(before, 1);
    await expect(client.getStorageCounts()).resolves.toEqual(afterRetry);
    await expect(client.addEntry(slowAdd)).resolves.toEqual(replay);
    await expect(client.getStorageCounts()).resolves.toEqual(afterRetry);
    await expect(client.addEntry(addAcknowledged)).resolves.toEqual(added);
    await expect(client.updateEntry(updateAcknowledged)).resolves.toEqual(
      updated,
    );
    await expect(
      client.getEntry({
        ledgerId: context.ledgerId,
        entryId: added.entry.entryId,
      }),
    ).resolves.toMatchObject({ entry: updated.entry });
  });

  it('recovers every acknowledged write of a process killed with SIGKILL', async () => {
    const dbPath = join(tempDir, 'ledger', 'ledger.sqlite');

    const run = await runFixture(CRASH_WRITER, [
      'write',
      dbPath,
      String(WRITER_COMMANDS.length),
    ]);

    const lines = killedWriterLines(run);
    const acks = lines.flatMap((line) => (line.type === 'ack' ? [line] : []));
    const state = lines.find((line) => line.type === 'state');
    if (state?.type !== 'state') throw new Error(`No state: ${run.stderr}`);
    expect(acks.map((ack) => ack.method)).toEqual(WRITER_COMMANDS);
    expect(lines.at(-1)).toEqual({ type: 'paused' });
    // The killed writer left its WAL; exclusive locking never made a -shm.
    expect(statSync(`${dbPath}-wal`).size).toBeGreaterThan(0);
    expect(existsSync(`${dbPath}-shm`)).toBe(false);

    const { host, client } = createHost(dbPath);
    const { ledgerId } = state;
    await expect(client.getAuthorityId()).resolves.toBe(state.authorityId);
    // The add killed just before its COMMIT left nothing behind.
    await expect(client.getStorageCounts()).resolves.toEqual(state.counts);
    await expect(
      client.listReceiptKeys({
        ledgerId,
        operation: LEDGER_COMMAND_OPERATIONS.addEntry,
        idempotencyKeys: ['add-0', 'unacknowledged-add'],
      }),
    ).resolves.toEqual(['add-0']);
    await expect(
      client.readOutbox({ ledgerId, afterSequence: '0', limit: 100 }),
    ).resolves.toEqual(state.outbox);
    for (const ack of acks) {
      await expect(host.call(ack.method, ack.args)).resolves.toEqual(
        ack.receipt,
      );
    }
    // Each entry's update came last, so its receipt holds the current entry.
    for (const { method, receipt } of acks) {
      if (method !== 'updateEntry') continue;
      await expect(
        client.getEntry({ ledgerId, entryId: receipt.entry.entryId }),
      ).resolves.toMatchObject({ entry: receipt.entry });
    }

    await host.shutdown();
    // A clean close checkpoints the recovered WAL into the database.
    expect(existsSync(`${dbPath}-wal`)).toBe(false);
  });

  it.each([
    { point: 'inside', when: 'inside its transaction', version: '4' },
    { point: 'committed', when: 'just after it commits', version: '5' },
  ])(
    'leaves a version 4 database at version $version with its data when killed $when of the 4→5 migration',
    async ({ point, version }) => {
      const context = setUpLedger();
      contexts.push(context);
      const dbPath = context.databasePath;
      const input = addInput(context, context.chat, TASK, 'before-migration');
      const receipt = context.repository.addEntry(input);
      const counts = context.repository.getStorageCounts();
      context.repository.close();
      // A version 4 database has neither global bindings nor entry parents.
      withRaw(dbPath, (raw) =>
        raw.exec(`DROP TABLE ledger_global_bindings;
          DROP INDEX ledger_entries_by_parent;
          DROP TABLE ledger_entry_roots;
          ALTER TABLE ledger_entry_versions DROP COLUMN parent_entry_id;
          ALTER TABLE ledger_entries DROP COLUMN parent_entry_id;
          UPDATE ledger_meta SET value = '4' WHERE key = 'schema_version';`),
      );

      const run = await runFixture(CRASH_WRITER, ['migrate', dbPath, point]);

      expect(killedWriterLines(run)).toEqual([{ type: 'paused' }]);
      expect(
        withRaw(dbPath, (raw) =>
          raw
            .prepare(
              `SELECT (SELECT value FROM ledger_meta WHERE key = 'schema_version') AS version,
                (SELECT count(*) FROM sqlite_master WHERE name = 'ledger_global_bindings') AS tables`,
            )
            .get(),
        ),
      ).toEqual({ version, tables: version === '5' ? 1 : 0 });
      const reopened = context.reopen();
      // Reopening finishes the remaining migrations.
      expect(reopened.schema).toEqual({ version: 6, readOnly: false });
      expect(reopened.getStorageCounts()).toEqual(counts);
      expect(reopened.addEntry(input)).toEqual(receipt);
    },
  );
});

describe('Agent Ledger engine lift (CAN-9905)', () => {
  const ENGINE = join(REPO_ROOT, 'packages/core-runtime/src/node/ledger');
  const MAIN_LEDGER = join(__dirname, '..');

  it('runs the store, its worker and the lifecycle engine from @canopy/core-runtime, with no copy left in main', () => {
    for (const file of [
      'store/repository.ts',
      'storage-worker.ts',
      'storage-host.ts',
      'service.ts',
      'lifecycle.ts',
      'sync-service.ts',
      'host-ports.ts',
    ]) {
      expect(existsSync(join(ENGINE, file))).toBe(true);
    }
    for (const file of [
      'storage-worker.ts',
      'storage-worker-contract.ts',
      'ledger-store-client.ts',
      'session-end-sweep.ts',
      'lifecycle-intents.ts',
      'guest-rebind-intents.ts',
      'service-errors.ts',
      'sync-policy.ts',
    ]) {
      expect(existsSync(join(MAIN_LEDGER, file))).toBe(false);
    }
  });

  it('keeps every main/ledger module path the co-writers outside it import', () => {
    for (const module of [
      'actor-directory',
      'caller-bindings',
      'change-events',
      'core-ledger-adapter',
      'delegate-owners',
      'lifecycle',
      'lifecycle-containers',
      'pending-titles',
      'pipeline-agent-owners',
      'scope-bindings',
      'service',
      'session-end-sweep-ports',
      'source-resolver',
      'storage-host',
      'summary-publication',
      'summary-reconciliation',
      'sync-host',
      'view-scope',
    ]) {
      expect(existsSync(join(MAIN_LEDGER, `${module}.ts`))).toBe(true);
    }
  });
});

describe('Agent Ledger quit order (CAN-9905)', () => {
  it('unbinds the Ledger tools dispatcher before the Ledger storage it calls stops', () => {
    const index = readFileSync(join(__dirname, '..', '..', 'index.ts'), 'utf8');
    const start = index.indexOf('async function cleanupRuntimeResources(');
    expect(start).toBeGreaterThan(-1);
    // The function body ends at its first closing brace in column 0.
    const end = index.indexOf('\n}\n', start);
    expect(end).toBeGreaterThan(start);
    const quit = index.slice(start, end);
    const unbind = quit.indexOf('bindLedgerToolsDispatcher(null)');
    expect(unbind).toBeGreaterThan(-1);
    // One unbind only, so a leftover later call cannot hide behind this one.
    expect(quit.indexOf('bindLedgerToolsDispatcher(null)', unbind + 1)).toBe(
      -1,
    );
    // The Ledger stages, then the stage that closes the daemon session.
    for (const stage of [
      'ledger-sync',
      'ledger-lifecycle',
      'ledger-storage',
      'electron-daemon-connections',
    ]) {
      const at = quit.search(
        new RegExp(`\\.(?:run|bestEffort)\\(\\s*'${stage}'`),
      );
      expect(at).toBeGreaterThan(-1);
      expect(unbind).toBeLessThan(at);
    }
  });
});

describe("Agent Ledger sync after a core-daemon restart: main turns the daemon's sync back on (CAN-9905)", () => {
  const MOCKED = [
    '../../canopy-runtime/electron-daemon-access',
    '../../canopy-runtime/electron-daemon-health',
    '../../lib/install-identity',
    '../../lib/installation-generation',
    '../../lib/canopy-cloud-account-store',
    '../../services/telemetry-sync-service',
  ];
  /** One daemon process as main's connection sees it. */
  type FakeDaemon = {
    readonly controls: unknown[];
    readonly connection: AbortController;
  };
  let mockDaemon: FakeDaemon | null = null;
  let mockDeviceId = 'device-a';
  /** Facts reads: each enable or facts send main attempts starts with one. */
  let factsReads = 0;
  let route: typeof RouteModule;
  let lifecycleRoute: typeof LifecycleRouteModule;
  let sync: typeof SyncHostModule;
  /** How often main's Ledger host channel has attached. */
  let attaches = 0;
  let stopChannel: () => void = () => undefined;

  /** A daemon starts with sync off; main's next calls reach it. */
  const startDaemon = (): FakeDaemon => {
    const daemon = { controls: [], connection: new AbortController() };
    mockDaemon = daemon;
    return daemon;
  };
  /** The daemon exits: main's connection to it drops. */
  const crashDaemon = (): void => {
    mockDaemon?.connection.abort();
    mockDaemon = null;
  };
  const enablesOn = (daemon: FakeDaemon): unknown[] =>
    daemon.controls.filter(
      (control) =>
        (control as { action: string }).action === 'enable' &&
        (control as { enabled: boolean }).enabled,
    );
  const settle = async (): Promise<void> => {
    for (let turn = 0; turn < 5; turn += 1)
      await new Promise((done) => setImmediate(done));
  };
  /** Polls past the channel's re-attach delay (500 ms, then backoff). */
  const until = async (done: () => boolean): Promise<void> => {
    for (let waited = 0; waited < 5_000 && !done(); waited += 25)
      await new Promise((resume) => setTimeout(resume, 25));
    await settle();
  };
  /** Main follows the daemon's Ledger channel, as its startup does. */
  const followChannel = (): void => {
    stopChannel = route.followLedgerDaemonChannel({
      respond: () => Promise.resolve(null),
      onChange: () => undefined,
      onAttached: () => {
        attaches += 1;
      },
    });
  };

  beforeAll(() => {
    jest.doMock('../../canopy-runtime/electron-daemon-access', () => ({
      getElectronDaemonConnections: (): unknown => ({
        get: (): Promise<unknown> => {
          const daemon = mockDaemon;
          if (daemon === null)
            return Promise.reject(new Error('daemon not running'));
          const client = {
            manifest: { has: (): boolean => true },
            signal: daemon.connection.signal,
            openStream: (): Promise<unknown> =>
              Promise.resolve({
                onFrame: (): (() => void) => () => undefined,
                close: (): void => undefined,
              }),
            instruction: (
              operation: string,
              params: { control?: unknown },
            ): Promise<unknown> => {
              if (daemon.connection.signal.aborted)
                return Promise.reject(new Error('connection lost'));
              if (operation === 'core.ledger.sync.control')
                daemon.controls.push(params.control);
              return Promise.resolve({ accepted: true });
            },
          };
          return Promise.resolve({ client });
        },
      }),
      getElectronDaemonFilesContext: (): Promise<unknown> =>
        Promise.resolve({ authorityId: 'local' }),
      onElectronDaemonConnectionsDisposed: (): (() => void) => () => undefined,
    }));
    jest.doMock('../../canopy-runtime/electron-daemon-health', () => ({
      getElectronDaemonHealth: (): unknown => ({
        setConsumerEnabled: (): void => undefined,
        isLatched: (): boolean => false,
        noteFallback: (): void => undefined,
      }),
    }));
    jest.doMock('../../lib/install-identity', () => ({
      getInstallId: (): Promise<string> => {
        factsReads += 1;
        return Promise.resolve(mockDeviceId);
      },
    }));
    jest.doMock('../../lib/installation-generation', () => ({
      readInstallationGeneration: (): Promise<number> => Promise.resolve(1),
    }));
    jest.doMock('../../lib/canopy-cloud-account-store', () => ({
      readCanopyCloudAccountWithStatus: (): Promise<null> =>
        Promise.resolve(null),
      subscribeCanopyCloudAccountChanges: (): (() => void) => () => undefined,
    }));
    jest.doMock('../../services/telemetry-sync-service', () => ({
      getTelemetrySyncService: (): unknown => ({
        getSummariesSharing: () => ({ visibility: 'off', prohibited: false }),
        subscribeSummariesSharing: (): (() => void) => () => undefined,
      }),
    }));
  });

  afterAll(() => {
    for (const name of MOCKED) jest.dontMock(name);
  });

  beforeEach(async () => {
    mockDaemon = null;
    mockDeviceId = 'device-a';
    factsReads = 0;
    attaches = 0;
    await jest.isolateModulesAsync(async () => {
      route = await import('../daemon-ledger-route');
      lifecycleRoute = await import('../daemon-ledger-lifecycle-route');
      sync = await import('../sync-host');
    });
  });

  afterEach(async () => {
    stopChannel();
    stopChannel = (): void => undefined;
    await sync.stopLedgerSync();
  });

  it('a restarted daemon gets the enable again, with the facts main reads now, once main re-attaches', async () => {
    const first = startDaemon();
    followChannel();
    await until(() => attaches === 1);
    sync.setLedgerSyncEnabled(true);
    await until(() => enablesOn(first).length > 0);
    expect(enablesOn(first)).toHaveLength(1);

    crashDaemon();
    mockDeviceId = 'device-b';
    const second = startDaemon();
    await until(() => attaches === 2);
    expect(attaches).toBe(2);
    await until(() => enablesOn(second).length > 0);
    expect(enablesOn(second)).toHaveLength(1);
    expect(enablesOn(second)[0]).toMatchObject({
      action: 'enable',
      enabled: true,
      facts: { deviceId: 'device-b' },
    });
    // The first daemon heard nothing more.
    expect(enablesOn(first)).toHaveLength(1);
  });

  it('an enable the daemon could not take before it was up goes out once main attaches to it', async () => {
    const control = jest.spyOn(lifecycleRoute, 'controlLedgerSyncOnDaemon');
    followChannel();
    sync.setLedgerSyncEnabled(true);
    await settle();
    expect(attaches).toBe(0);
    // Main tried the enable once, and the route refused it: no daemon yet.
    expect(factsReads).toBe(1);
    expect(control).toHaveBeenCalledTimes(1);
    expect(control.mock.calls[0]?.[0]).toMatchObject({
      action: 'enable',
      enabled: true,
    });
    await expect(control.mock.results[0]?.value).rejects.toThrow();
    const daemon = startDaemon();
    await until(() => attaches === 1);
    expect(attaches).toBe(1);
    await until(() => enablesOn(daemon).length > 0);
    expect(enablesOn(daemon)).toHaveLength(1);
    expect(enablesOn(daemon)[0]).toMatchObject({
      action: 'enable',
      enabled: true,
      facts: { deviceId: 'device-a', installationGeneration: 1 },
    });
  });

  it('a restarted daemon gets no enable while sync is off, nor after it stopped', async () => {
    const first = startDaemon();
    followChannel();
    await until(() => attaches === 1);
    sync.setLedgerSyncEnabled(true);
    await until(() => enablesOn(first).length > 0);
    sync.setLedgerSyncEnabled(false);
    await settle();
    expect(first.controls.at(-1)).toEqual({ action: 'enable', enabled: false });

    crashDaemon();
    const second = startDaemon();
    await until(() => attaches === 2);
    expect(attaches).toBe(2);
    expect(second.controls).toEqual([]);

    sync.setLedgerSyncEnabled(true);
    await until(() => enablesOn(second).length > 0);
    expect(enablesOn(second)).toHaveLength(1);
    await sync.stopLedgerSync();
    crashDaemon();
    const third = startDaemon();
    await until(() => attaches === 3);
    expect(attaches).toBe(3);
    expect(third.controls).toEqual([]);
  });
});

// CAN-9905 LG-2a: main keeps the ledger façades; its store client and
// journals go to the daemon, which alone opens the store.
registerLedgerDaemonWriterSuite();
