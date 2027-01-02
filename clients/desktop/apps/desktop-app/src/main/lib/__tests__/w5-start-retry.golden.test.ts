import { randomUUID } from 'node:crypto';
import {
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type * as Timers from 'node:timers/promises';
import type * as WorkerThreads from 'node:worker_threads';
import type {
  CanopyAuthorityConnection,
  CanopyLeaseClient,
} from '@canopy/core-client';
import type { CanopyDaemonHostLaunch } from '@canopy/core-client/node';
import {
  CANOPY_DAEMON_EXIT_APP_SETUP_REQUIRED,
  CANOPY_DAEMON_EXIT_STARTUP_TIMED_OUT,
} from '@canopy/core-transport/node';
import {
  W5CommitLogHost,
  W5CommitLogStartupTimeoutError,
} from '@canopy/core-runtime/node/w5/commit-log-host';
import { backgroundServiceDiagnostics } from '@canopy/ui-shared/lib/background-service-copy';
import {
  startW5DaemonRecordHarness,
  type W5DaemonRecordHarness,
} from '@canopy/desktop-shared/node/w5-routed-writes/__tests__/fixtures/w5-daemon-record-harness';
import { failureOutcome } from '../../../../../core-daemon/src/process-control';
import type * as DaemonAccess from '../../canopy-runtime/electron-daemon-access';
import type * as DaemonConnection from '../../canopy-runtime/electron-daemon-connection';
import type * as DaemonHost from '../../canopy-runtime/electron-daemon-host';
import type * as DaemonHealth from '../../canopy-runtime/electron-daemon-health';
import type * as FlipHandoff from '../../canopy-runtime/w5-flip-handoff';
import type * as FileStore from '../w5-commit-log-file-store';
import {
  buildW5SourceWorker,
  removeW5SourceWorker,
} from './fixtures/bundled-w5-source-worker';
import type * as BundledWorker from './fixtures/bundled-w5-source-worker';

type Client = CanopyLeaseClient & CanopyAuthorityConnection;

const TIMED_OUT = failureOutcome(
  new W5CommitLogStartupTimeoutError('open_log'),
).code;
const mockWaits: number[] = [];
let mockOnWait: ((ms: number) => unknown) | undefined;
jest.mock('node:timers/promises', () => {
  const actual = jest.requireActual<typeof Timers>('node:timers/promises');
  return {
    ...actual,
    setTimeout: (
      ms: number,
      value: unknown,
      options?: { signal?: AbortSignal },
    ): Promise<unknown> => {
      if (ms > 1_000) {
        mockWaits.push(ms);
        mockOnWait?.(ms);
      }
      return actual.setTimeout(ms / 50, value, options);
    },
  };
});

jest.mock('node:worker_threads', () =>
  jest
    .requireActual<typeof BundledWorker>('./fixtures/bundled-w5-source-worker')
    .withBundledW5SourceWorker(
      jest.requireActual<typeof WorkerThreads>('node:worker_threads'),
    ),
);

const mockAccess: Record<string, unknown> = {};
jest.mock('../../canopy-runtime/electron-daemon-access', () => {
  const actual = jest.requireActual<typeof DaemonAccess>(
    '../../canopy-runtime/electron-daemon-access',
  );
  return new Proxy(actual, {
    get: (target, key): unknown =>
      Reflect.has(mockAccess, key)
        ? Reflect.get(mockAccess, key)
        : Reflect.get(target, key),
  });
});

jest.mock('../../canopy-runtime/electron-daemon-host', () => ({
  ...jest.requireActual<typeof DaemonHost>(
    '../../canopy-runtime/electron-daemon-host',
  ),
  getDaemonStartDiagnostics: (): undefined => undefined,
}));

jest.setTimeout(30_000);

type Start = 'serves' | 'hangs' | number;

interface Service {
  readonly events: string[];
  readonly holds: string[];
  readonly children: { alive: boolean; end(code: number | null): void }[];
}

let dataRoot: string;
let host: W5CommitLogHost;
let harness: W5DaemonRecordHarness;
let previousDataDir: string | undefined;
let handoff: typeof FlipHandoff;
let health: ReturnType<typeof DaemonHealth.getElectronDaemonHealth>;
let store: typeof FileStore;
let connections:
  | DaemonConnection.ElectronDaemonConnectionService<Client>
  | undefined;

beforeAll(buildW5SourceWorker);
afterAll(removeW5SourceWorker);
beforeEach(async () => {
  dataRoot = realpathSync(mkdtempSync(join(tmpdir(), 'w5-retry-')));
  mkdirSync(join(dataRoot, 'workspaces', 'a'), { recursive: true });
  mkdirSync(join(dataRoot, 'runtime'));
  previousDataDir = process.env.CANOPY_DATA_DIR;
  process.env.CANOPY_DATA_DIR = dataRoot;
  host = new W5CommitLogHost({
    dbPath: join(dataRoot, 'w5', 'commit-log.sqlite'),
    root: join(dataRoot, 'workspaces'),
    workerEntry: join(__dirname, 'fixtures/w5-commit-log-source-worker.ts'),
  });
  harness = await startW5DaemonRecordHarness({ host });
  mockWaits.length = 0;
  mockOnWait = undefined;
  connections = undefined;
  jest.resetModules();
  handoff = await import('../../canopy-runtime/w5-flip-handoff');
  store = await import('../w5-commit-log-file-store');
  store.__setDesktopW5FileStoreForTests(undefined);
  health = (
    await import('../../canopy-runtime/electron-daemon-health')
  ).getElectronDaemonHealth();
});
afterEach(async () => {
  handoff.cancelPendingW5FlipHandoff();
  await connections?.dispose();
  health.stop();
  await harness.close();
  await host.shutdown();
  if (previousDataDir === undefined) delete process.env.CANOPY_DATA_DIR;
  else process.env.CANOPY_DATA_DIR = previousDataDir;
  rmSync(dataRoot, { recursive: true, force: true });
});

async function service(
  starts: readonly Start[],
  options: {
    readonly launchTimeoutMs?: number;
    readonly stopConfirmed?: boolean;
  } = {},
): Promise<Service> {
  const { attachOrStartCanopyDaemon, createCanopyDaemonHostLaunch } =
    await import('@canopy/core-client/node');
  const events: string[] = [];
  const holds: string[] = [];
  const children: Service['children'] = [];
  const runtime = join(dataRoot, 'runtime');
  const socket = join(runtime, 'core.sock');
  const publish = (pid: number): void => {
    const token = join(runtime, `core-${randomUUID()}.token`);
    writeFileSync(token, 'a'.repeat(64), { mode: 0o600 });
    writeFileSync(
      join(runtime, 'core.json'),
      JSON.stringify({
        version: 1,
        pid,
        startIdentity: `start-${pid}`,
        endpoint: { kind: 'socket', path: socket },
        protocolRange: { min: 1, max: 1 },
        buildVersion: 'test',
        tokenRef: token,
      }),
      { mode: 0o600 },
    );
  };
  let claim: object | undefined;
  const launch: CanopyDaemonHostLaunch = createCanopyDaemonHostLaunch({
    dataRoot,
    runtimeMode: 'dev',
    executable: '/app/daemon',
    platform: 'linux',
    environmentSource: {},
    expectedEndpoint: { kind: 'socket', path: socket },
    prepareRuntime: () => Promise.resolve(),
    verifyPrivateFile: () => Promise.resolve(),
    retainStartingDaemon: true,
    supervision: {
      childEnvironment: () => ({}),
      inspectProcess: ({ pid }) =>
        Promise.resolve(
          children[pid - 1]?.alive
            ? { state: 'running', startIdentity: `start-${pid}` }
            : { state: 'absent' },
        ),
    },
    claim: {
      tryAcquire: () => {
        if (claim) return Promise.resolve({ kind: 'held' });
        claim = {};
        return Promise.resolve({ kind: 'acquired', handle: claim });
      },
      release: (held) => {
        if (held === claim) claim = undefined;
        return Promise.resolve('released');
      },
    },
    ownedChildren: {
      spawn: () => {
        const pid = children.length + 1;
        const start = starts[pid - 1] ?? 'hangs';
        events.push(
          `start ${pid}, ${children.filter(({ alive }) => alive).length} alive`,
        );
        holds.push(health.getHold());
        let settle: (exit: { code: number | null; signal: null }) => void;
        const exited = new Promise<{ code: number | null; signal: null }>(
          (resolve) => {
            settle = resolve;
          },
        );
        const child = {
          alive: true,
          end: (code: number | null): void => {
            if (!child.alive) return;
            child.alive = false;
            settle({ code, signal: null });
          },
        };
        children.push(child);
        if (start === 'serves') publish(pid);
        else if (start !== 'hangs') setTimeout(() => child.end(start), 20);
        return Promise.resolve({
          pid,
          exited,
          commit: () => undefined,
          terminate: async () => {
            if (options.stopConfirmed === false)
              throw new Error('The process may still run.');
            child.end(null);
            await exited;
          },
        });
      },
    },
  });
  const { supervisor } = launch.ports;
  const connect = async (): Promise<Client> => {
    const client = await harness.connect(`app-${randomUUID()}`);
    const send: unknown = Reflect.get(client, 'instruction');
    if (typeof send !== 'function') throw new Error('No instruction call');
    const instruction: jest.Mock = jest.fn(
      (name: string, ...args: unknown[]): unknown =>
        name.startsWith('core.client.lease.')
          ? Promise.resolve({
              leaseId: 'lease',
              revision: 1,
              renewAfterMs: 15_000,
              expiresAt: new Date(Date.now() + 60_000).toISOString(),
            })
          : Reflect.apply(send, client, [name, ...args]),
    );
    return { ...client, instruction };
  };
  const { createElectronDaemonConnectionService } =
    await import('../../canopy-runtime/electron-daemon-connection');
  const real = createElectronDaemonConnectionService<Client>({
    enabled: true,
    authorityId: 'w6g',
    hold: () => health.getHold(),
    recovery: health.recovery,
    retrySequence: () => health.getRetrySequence(),
    onReachability: (event) => health.observe(event),
    attach: async (signal) => {
      const launched = await attachOrStartCanopyDaemon<Client>({
        ...launch,
        signal,
        probeIntervalMs: 5,
        ...(options.launchTimeoutMs !== undefined && {
          timeoutMs: options.launchTimeoutMs,
        }),
        attach: connect,
        dispose: (client) => client.close(),
      });
      return launched.value;
    },
  });
  connections = real;
  Object.assign(mockAccess, {
    probeElectronDaemonW5: () => Promise.resolve({ kind: 'absent' }),
    getElectronDaemonFilesContext: () =>
      Promise.resolve({ authorityId: 'w6g', canonicalDataRoot: dataRoot }),
    getElectronDaemonConnections: () => real,
    isElectronDaemonLaunchPending: () =>
      supervisor.retainedDaemon?.()?.expired === false,
  });
  return { events, holds, children };
}

const begin = (): Promise<void> =>
  handoff.startW5FlipHandoff({ admission: { kind: 'admitted' } });

async function until(done: () => boolean): Promise<void> {
  for (const end = Date.now() + 10_000; !done() && Date.now() < end;)
    await new Promise((resolve) => setTimeout(resolve, 5));
  expect(done()).toBe(true);
}

async function savesAndReads(): Promise<void> {
  const records = store.getW5IdentityStore();
  const saved = {
    reservationId: 'saved-later',
    operation: 'core.worktree.make',
  };
  await records?.reserve(saved);
  await expect(records?.readReservations()).resolves.toEqual([
    expect.objectContaining(saved),
  ]);
}

const reported = (): string[] =>
  backgroundServiceDiagnostics({
    status: health.getStatus(),
    place: 'this-computer',
  })
    .split('\n')
    .filter((line) => /^(Restart required|Startup reason):/.test(line));

describe('starting the background service when its start runs out of time', () => {
  it('tries again until it serves, and saves work without an app restart', async () => {
    const { events, holds } = await service([TIMED_OUT, TIMED_OUT, 'serves']);
    await begin();
    expect(handoff.getW5FlipHandoffStatus()).toEqual({ state: 'ready' });
    expect(events).toEqual([
      'start 1, 0 alive',
      'start 2, 0 alive',
      'start 3, 0 alive',
    ]);
    expect(holds).toEqual(['none', 'none', 'none']);
    expect(mockWaits).toEqual([2_000, 5_000]);
    expect(health.getStatus()).toMatchObject({ state: 'ok' });
    await savesAndReads();
  });

  it('gives the reason at every failed start, and asks for an app restart only once every retry has failed', async () => {
    const whileWaiting: string[][] = [];
    mockOnWait = (): unknown => whileWaiting.push(reported());
    const { events, holds } = await service(
      Array.from({ length: 9 }, () => TIMED_OUT),
    );
    await begin();
    expect(events).toHaveLength(4);
    expect(holds).toEqual(['none', 'none', 'none', 'none']);
    expect(mockWaits).toEqual([2_000, 5_000, 10_000]);
    const reason = 'Startup reason: commit_log_timeout';
    expect(whileWaiting).toEqual(
      mockWaits.map(() => ['Restart required: no', reason]),
    );
    expect(reported()).toEqual(['Restart required: yes', reason]);
    expect(health.getHold()).toBe('restart_required');
    expect(health.getStatus()).toMatchObject({
      recovery: 'restart_app',
      launch: {
        exitCode: CANOPY_DAEMON_EXIT_STARTUP_TIMED_OUT,
        refusal: 'exited_before_ready',
      },
    });
  });

  it.each([1, CANOPY_DAEMON_EXIT_APP_SETUP_REQUIRED])(
    'does not try again after any other exit (%d)',
    async (code) => {
      const { events } = await service([code, 'serves']);
      await begin();
      expect(events).toEqual(['start 1, 0 alive']);
      expect(health.getHold()).toBe('restart_required');
    },
  );

  it('keeps waiting for a slow process instead of starting a second one, and starts again only once it has gone', async () => {
    const { events, children } = await service(['hangs', 'serves'], {
      launchTimeoutMs: 300,
    });
    const settled = begin();
    await until(() => health.getStatus().reason === 'connect_timeout');
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(events).toEqual(['start 1, 0 alive']);
    children[0].end(TIMED_OUT);
    await settled;
    expect(events).toEqual(['start 1, 0 alive', 'start 2, 0 alive']);
    expect(handoff.getW5FlipHandoffStatus()).toEqual({ state: 'ready' });
    await savesAndReads();
  });

  it('starts no second process when it cannot confirm that the first has gone', async () => {
    const { events } = await service([TIMED_OUT, 'serves'], {
      stopConfirmed: false,
    });
    await begin();
    expect(events).toEqual(['start 1, 0 alive']);
    expect(health.getHold()).toBe('restart_required');
  });

  it.each(['before a retry', 'during a retry'])(
    'stops cleanly when the app quits %s',
    async (when) => {
      const { events, children } = await service([TIMED_OUT, 'hangs']);
      if (when === 'before a retry')
        mockOnWait = (): void => handoff.cancelPendingW5FlipHandoff();
      const settled = begin();
      if (when === 'during a retry') {
        await until(() => events.length === 2);
        handoff.cancelPendingW5FlipHandoff();
      }
      await settled;
      await until(() => children.every(({ alive }) => !alive));
      expect(events).toHaveLength(when === 'before a retry' ? 1 : 2);
      expect(handoff.getW5FlipHandoffStatus()).toMatchObject({
        reason: 'cancelled',
      });
      expect(health.getHold()).toBe('none');
    },
  );
});
