// CAN-8121: after an in-app update the new app finds the old build's daemon
// in its idle grace. Same-version operations can still differ in what they
// return or admit, so main never routes to another build's daemon: the flip
// handoff waits it out and spawns its own, and no consumer attach or
// reconnect leases it. Real daemons with the W5 host serve the real
// handoff, access module and connection service; only the launcher's spawn
// and the descriptor ports are scripted. CAN-8196 forces main's Windows
// attach-only path through its seam: a lease reconnect waits out a
// withdrawing daemon, then spawns and re-attaches. CAN-8314: at the bound an
// older build still published is stopped (the SIGTERM is scripted onto the
// in-test daemon's phased stop) and replaced by this build's daemon. CAN-8315:
// before an update installs, the old app stops its own build's daemon.
import { createHash } from 'node:crypto';
import { chmod, mkdtemp, readFile, realpath, rename } from 'node:fs/promises';
import { rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import type * as CoreClientNode from '@canopy/core-client/node';
import type * as DesktopInstrumentation from '@canopy/desktop-instrumentation';
import type { CanopyCallerDescriptor } from '@canopy/protocol/canopy-core';
import {
  startCanopyDaemon,
  type RunningCanopyDaemon,
} from '../../../../../core-daemon/src/daemon';
import { createDaemonW5Host } from '../../../../../core-daemon/src/w5-host';
import type * as TsxWorkerThreads from '../../ledger/__tests__/fixtures/tsx-worker-threads';
import type * as CorePlatform from '@canopy/core-platform';
import type * as ElectronDaemonAccess from '../electron-daemon-access';
import type * as ElectronDaemonConnection from '../electron-daemon-connection';
import type * as ElectronDaemonHealth from '../electron-daemon-health';
import type * as ElectronDaemonHost from '../electron-daemon-host';
import type * as W5FlipHandoffSequence from '../w5-flip-handoff-sequence';
import type { OwnDaemonUpdateStop } from '../own-daemon-update-stop';

jest.setTimeout(60_000);

jest.mock('node:worker_threads', () =>
  jest
    .requireActual<
      typeof TsxWorkerThreads
    >('../../ledger/__tests__/fixtures/tsx-worker-threads')
    .createTsxWorkerThreads(),
);
jest.mock('electron', () => ({
  app: { getVersion: (): string => '0.0.0', isPackaged: false },
}));

/** This app's build: the expression the daemon is stamped with. */
let mockAppVersion: string | undefined;
jest.mock('@canopy/desktop-instrumentation', () => {
  const actual = jest.requireActual<typeof DesktopInstrumentation>(
    '@canopy/desktop-instrumentation',
  );
  return {
    ...actual,
    getDesktopInstrumentationConfig: (): ReturnType<
      typeof actual.getDesktopInstrumentationConfig
    > => ({
      ...actual.getDesktopInstrumentationConfig(),
      appVersion: mockAppVersion,
    }),
  };
});

/**
 * CAN-8141's case: main's compiled rows make the daemon the preferences
 * writer, and the previous build's daemon lacks the preference document.
 */
let mockLacksPreferenceDocument = false;
/** The handoff probe's verdicts, when it awaited the preference document. */
const mockAwaitedVerdicts: unknown[] = [];
jest.mock('@canopy/core-runtime/node/preferences/daemon-writer-row', () => {
  const actual = jest.requireActual<{
    isDaemonPreferencesWriter: (rows?: readonly unknown[]) => boolean;
  }>('@canopy/core-runtime/node/preferences/daemon-writer-row');
  return {
    ...actual,
    // Main asks with no rows; a daemon passes its own.
    isDaemonPreferencesWriter: (rows?: readonly unknown[]): boolean =>
      rows === undefined && mockLacksPreferenceDocument
        ? true
        : actual.isDaemonPreferencesWriter(rows),
  };
});

/** CAN-8196: forces main's Windows attach-only path; the daemons keep their platform. */
let mockWindowsAttach = false;
jest.mock('../electron-daemon-withdrawal', () => ({
  ...jest.requireActual<object>('../electron-daemon-withdrawal'),
  isWindowsDaemonAttach: (): boolean => mockWindowsAttach,
}));

/**
 * CAN-8314: the bound's SIGTERM, scripted. The in-test daemons share this
 * process, so `sent` runs the published one's phased stop through
 * `mockWorld.onSignal`; `gone` runs it too, as a process that exited just
 * before the signal; `refused` signals nothing. `mockStopsOlderBuild`
 * is a packaged app on macOS or Linux, the only one that stops another build
 * or, before an update installs, its own (CAN-8315).
 */
let mockStopsOlderBuild = true;
let mockSignalOutcome: 'sent' | 'gone' | 'refused' = 'sent';
jest.mock('../daemon-stop-signal', () => ({
  stopsOlderBuildDaemons: (): boolean => mockStopsOlderBuild,
  stopsOwnDaemonBeforeUpdateInstall: (): boolean => mockStopsOlderBuild,
  sendDaemonStopSignal: (pid: number): 'sent' | 'gone' | 'refused' => {
    const entry = mockPublished();
    mockWorld.signals.push({ pid, buildVersion: entry?.buildVersion });
    mockWorld.events.push(`signal ${entry?.buildVersion ?? 'none'}`);
    if (mockSignalOutcome !== 'refused' && entry) mockWorld.onSignal?.(entry);
    return mockSignalOutcome;
  },
}));

/** The daemons on the data root; the last one publishes the descriptor. */
interface WorldDaemon {
  readonly daemon: RunningCanopyDaemon;
  readonly buildVersion: string;
  readonly startIdentity: string;
  running: boolean;
  /** Its stop, once asked; settled once it withdrew its endpoint. */
  stopped?: Promise<void>;
  /** A peer's daemon that won the bind over this app's spawn. */
  peer?: boolean;
  /**
   * Withdrawing (CAN-8196): stopped, so its endpoint and token are gone, but
   * its descriptor publishes until the test opens the gate.
   */
  held?: boolean;
  /** Published instead of its own: another protocol makes it incompatible. */
  protocolRange?: { readonly min: number; readonly max: number };
}
const mockWorld: {
  root: string;
  daemons: WorldDaemon[];
  /** What the scripted launcher's spawn starts: this app's bundled daemon. */
  spawn?: () => Promise<WorldDaemon>;
  /** The spawn in flight, which a concurrent launch attaches to. */
  starting?: Promise<WorldDaemon>;
  spawns: string[];
  /** Every connection main opened, with the build it reached. */
  connections: { buildVersion: string; leases: number; closed: boolean }[];
  /** Descriptor reads; a test may move time when one happens. */
  onRead?: (count: number) => void;
  reads: number;
  /** Descriptor reads that found a withdrawing daemon. */
  withdrawingReads: number;
  /** In order: connections, pre-spawn preparations, spawns and test gates. */
  events: string[];
  /** Every daemon refusal main raised, with its message. */
  refusals: [refusal: string, message: string][];
  /** Every SIGTERM main sent, with the build then published. */
  signals: { pid: number; buildVersion: string | undefined }[];
  /** What a sent SIGTERM does to the published daemon. */
  onSignal?: (entry: WorldDaemon) => void;
  /** Replaces a process inspection's answer; `undefined` keeps it. */
  onInspect?: () => 'throw' | 'reused' | 'hang' | undefined;
  /** Release waits that rejected, as at their bound. */
  outlivedWaits: number;
  /** Runs as a release wait rejects. */
  onWaitOutlived?: () => void;
} = {
  outlivedWaits: 0,
  root: '',
  daemons: [],
  spawns: [],
  connections: [],
  reads: 0,
  withdrawingReads: 0,
  events: [],
  refusals: [],
  signals: [],
};

const mockPublished = (): WorldDaemon | undefined => {
  const last = mockWorld.daemons.at(-1);
  return last?.running || last?.held ? last : undefined;
};

jest.mock('../electron-daemon-host', () => {
  const actual = jest.requireActual<typeof ElectronDaemonHost>(
    '../electron-daemon-host',
  );
  const node = jest.requireActual<typeof CoreClientNode>(
    '@canopy/core-client/node',
  );
  const { deriveLocalAuthorityIdentity } = jest.requireActual<
    typeof CorePlatform
  >('@canopy/core-platform');
  const descriptorOf = (
    entry: WorldDaemon,
  ): CoreClientNode.CanopyRuntimeDescriptor => ({
    ...entry.daemon.descriptor,
    startIdentity: entry.startIdentity,
    secureStorageLayout: 'nested-v1',
    ...(entry.protocolRange && { protocolRange: entry.protocolRange }),
  });
  const createElectronDaemonHost = async (): Promise<object> => {
    const root = mockWorld.root;
    const { authorityId } = await deriveLocalAuthorityIdentity({
      brandId: 'canopy',
      dataRoot: root,
    });
    return {
      authorityId,
      canonicalDataRoot: root,
      launch: {
        dataRootHash: createHash('sha256').update(root).digest('hex'),
        ports: {
          descriptor: {
            read: (): Promise<unknown> => {
              mockWorld.reads += 1;
              const entry = mockPublished();
              if (entry?.held) mockWorld.withdrawingReads += 1;
              mockWorld.onRead?.(mockWorld.reads);
              return Promise.resolve(entry ? descriptorOf(entry) : null);
            },
            // As the real host since CAN-8192: a withdrawn token reads null.
            // Not `instanceof Error`: fs errors come from outside Jest's realm.
            readToken: (tokenRef: string): Promise<string | null> =>
              readFile(tokenRef, 'utf8').catch((error: unknown) => {
                if (
                  typeof error === 'object' &&
                  error !== null &&
                  'code' in error &&
                  error.code === 'ENOENT'
                )
                  return null;
                throw error;
              }),
          },
          supervisor: {
            inspectProcess: (): Promise<{ startIdentity: string } | null> => {
              const entry = mockPublished();
              const inspected = mockWorld.onInspect?.();
              if (inspected === 'throw')
                return Promise.reject(new Error('Inspection failed.'));
              if (inspected === 'reused')
                return Promise.resolve({ startIdentity: 'another-process' });
              if (inspected === 'hang') return new Promise(() => undefined);
              return Promise.resolve(
                entry ? { startIdentity: entry.startIdentity } : null,
              );
            },
          },
        },
      },
      connect: async (
        options: Parameters<typeof node.connectCanopyClient>[0],
      ): Promise<unknown> => {
        const client = await node.connectCanopyClient(options);
        mockWorld.events.push(`connect ${client.identity.buildVersion}`);
        const record = {
          buildVersion: client.identity.buildVersion,
          leases: 0,
          closed: false,
        };
        mockWorld.connections.push(record);
        const instruction = client.instruction.bind(client);
        jest
          .spyOn(client, 'instruction')
          .mockImplementation((name, ...rest) => {
            if (name === 'core.client.lease.acquire') record.leases += 1;
            return instruction(name, ...rest);
          });
        const close = client.close.bind(client);
        jest.spyOn(client, 'close').mockImplementation(() => {
          record.closed = true;
          return close();
        });
        return client;
      },
    };
  };
  return { ...actual, createElectronDaemonHost };
});

/** The launcher, scripted: attach to the published daemon, else spawn one. */
jest.mock('@canopy/core-client/node', () => {
  const actual = jest.requireActual<typeof CoreClientNode>(
    '@canopy/core-client/node',
  );
  return {
    ...actual,
    canopyDaemonRefusalError: (
      ...args: Parameters<typeof actual.canopyDaemonRefusalError>
    ): ReturnType<typeof actual.canopyDaemonRefusalError> => {
      mockWorld.refusals.push([args[0], args[1]]);
      return actual.canopyDaemonRefusalError(...args);
    },
    classifyCanopyDaemonCapability: (
      input: CoreClientNode.CanopyDaemonCapabilityInput,
    ): CoreClientNode.CanopyDaemonCapability => {
      if (!input.awaited) return actual.classifyCanopyDaemonCapability(input);
      const verdict = actual.classifyCanopyDaemonCapability(
        mockLacksPreferenceDocument
          ? { ...input, awaited: { 'core.test.absent': { version: 1 } } }
          : input,
      );
      mockAwaitedVerdicts.push(verdict);
      return verdict;
    },
    waitForCanopyDaemonRelease: async (
      options: CoreClientNode.CanopyDaemonReleaseWaitOptions,
    ): ReturnType<typeof actual.waitForCanopyDaemonRelease> => {
      try {
        return await actual.waitForCanopyDaemonRelease(options);
      } catch (error) {
        mockWorld.outlivedWaits += 1;
        mockWorld.onWaitOutlived?.();
        throw error;
      }
    },
    attachOrStartCanopyDaemon: async <T>(
      options: CoreClientNode.CanopyDaemonLaunchOptions<T>,
    ): Promise<CoreClientNode.CanopyDaemonLaunchResult<T>> => {
      let entry = mockPublished();
      // Windows has no startup claim: the real launcher would attach to a
      // withdrawing daemon's descriptor, or spawn with no fresh preparation.
      if (entry?.held) {
        mockWorld.events.push('launch while withdrawing');
        throw new Error('A launch found a withdrawing daemon published.');
      }
      if (!entry) {
        // As the real launcher does, spawn only once stopping daemons closed
        // their endpoints (it sees their descriptor and startup claim until
        // then), and attach to a spawn in flight. Here a daemon unpublishes
        // as it starts stopping; a spawn into its live endpoint would fail.
        await Promise.allSettled(
          mockWorld.daemons.flatMap((d) => (d.stopped ? [d.stopped] : [])),
        );
        entry = mockPublished();
        while (!entry && mockWorld.starting) {
          await mockWorld.starting.catch(() => undefined);
          entry = mockPublished();
        }
      }
      let started = entry === undefined;
      if (!entry) {
        if (!mockWorld.spawn) throw new Error('This test spawns nothing.');
        mockWorld.events.push('spawn');
        const starting = (mockWorld.starting = mockWorld.spawn());
        try {
          entry = await starting;
        } finally {
          if (mockWorld.starting === starting) mockWorld.starting = undefined;
        }
        started = entry.peer !== true;
        if (started) mockWorld.spawns.push(entry.buildVersion);
      }
      const { descriptor } = entry.daemon;
      const value = await options.attach(
        {
          kind: 'socket',
          path: descriptor.endpoint.path,
          auth: {
            secret: await readFile(descriptor.tokenRef, 'utf8'),
            dataRootHash: options.dataRootHash,
          },
        },
        {
          timeoutMs: 5_000,
          signal: options.signal ?? new AbortController().signal,
        },
      );
      return { value, descriptor, started };
    },
  };
});

// CAN-8196: the Windows spawn's root check compares main's data dir with the
// host's canonical root, the world root.
jest.mock('../../lib/paths', () => ({
  ...jest.requireActual<object>('../../lib/paths'),
  getDataDir: (): string => mockWorld.root,
}));

// The pre-spawn backup and the in-process host are the flip's, not this lane's.
jest.mock('../../lib/w5-flip-backup', () => ({
  deferW5FlipBackup: jest.fn(() => Promise.resolve()),
  noteW5DaemonServed: jest.fn(() => Promise.resolve()),
  stopInProcessW5Host: jest.fn(() => Promise.resolve()),
  prepareW5FlipSpawn: jest.fn(() => {
    mockWorld.events.push('prepare');
    return Promise.resolve({ kind: 'prepared' });
  }),
  w5FlipStepFailure: jest.fn(() => null),
}));
const mockWarnings: { message: string; facts: unknown }[] = [];
const mockInfos: { message: string; facts: unknown }[] = [];
jest.mock('../../lib/main-process-logging', () => ({
  logMainProcessWarn: (message: string, facts: unknown): void => {
    mockWarnings.push({ message, facts });
  },
  logMainProcessInfo: (message: string, facts: unknown): void => {
    mockInfos.push({ message, facts });
  },
  logMainProcessError: (): void => undefined,
}));
// Session observers that would open their own daemon streams.
jest.mock('../workspace-commit-events', () => ({
  createWorkspaceCommitEventBinding: (): object => ({
    observe: (): void => undefined,
    close: (): Promise<void> => Promise.resolve(),
  }),
}));
jest.mock('../workspace-commit-event-handlers', () => ({
  createDesktopWorkspaceCommitEventHandlers: (): object => ({}),
}));
jest.mock('../w5-read-cache', () => ({
  isDesktopW5ReadCacheSelected: (): boolean => false,
  getDesktopW5ReadCache: (): undefined => undefined,
  applyDesktopW5ReadCachePlan: (): void => undefined,
  setDesktopW5ReadCacheStreamReady: (): void => undefined,
  revokeDesktopW5ReadCache: (): void => undefined,
}));
jest.mock('../../lib/worktrees-file-watcher', () => ({
  setWorktreesFileWatchersCommitEventsLive: (): void => undefined,
}));
jest.mock('../daemon-execution-status', () => ({
  getDaemonExecutionStatus: (): object => ({
    observe: (): void => undefined,
    close: (): void => undefined,
  }),
}));
jest.mock('../daemon-code-graph-queue', () => ({
  getDaemonCodeGraphQueue: (): object => ({ close: (): void => undefined }),
}));
jest.mock('../daemon-credential-route', () => ({
  daemonCredentialRoute: { observe: (): void => undefined },
}));
jest.mock('../../canopy-cloud/daemon-account-provisioning', () => ({
  daemonCloudAccountRoute: { observe: (): void => undefined },
}));
jest.mock('../daemon-setup-failure-report', () => ({
  reportDaemonSetupFailure: (): void => undefined,
}));

import { createW5BoundaryFixture } from '../../lib/__tests__/fixtures/w5-boundary-fixture';

const WORKER = join(
  __dirname,
  '../../lib/__tests__/fixtures/w5-commit-log-source-worker.ts',
);
const APP_VERSION = '1.2.0';
/** The previous release's stamp, as after an in-app update. */
const OLDER_BUILD = '1.1.0';

let fixtureDir: string | undefined;
let originalDataDir: string | undefined;
let identities = 0;

async function startDaemon(
  buildVersion: string,
  idleGraceMs?: number,
  protocolRange?: WorldDaemon['protocolRange'],
): Promise<WorldDaemon> {
  const root = mockWorld.root;
  const daemon = await startCanopyDaemon({
    dataRoot: root,
    secureDataRoot: join(root, 'secure'),
    runtimeMode: 'dev',
    buildVersion,
    brandId: 'canopy',
    coworkManagedDirName: '.canopy',
    environment: {},
    w5Host: true,
    ...(idleGraceMs !== undefined && { idleGraceMs }),
    createW5Host: (hostOptions) =>
      createDaemonW5Host({ ...hostOptions, workerEntry: WORKER }),
  });
  identities += 1;
  const entry: WorldDaemon = {
    daemon,
    buildVersion,
    startIdentity: `start-${identities}`,
    running: true,
    ...(protocolRange && { protocolRange }),
  };
  mockWorld.daemons.push(entry);
  // Unleased, it exits once its idle grace elapses, as a real daemon does.
  void daemon.idle.then(() => stopDaemon(entry));
  return entry;
}

function stopDaemon(entry: WorldDaemon): Promise<void> {
  entry.running = false;
  // A failed stop stays retryable, as the daemon's own is.
  return (entry.stopped ??= entry.daemon.stop('test').then(
    () => undefined,
    (error: unknown) => {
      entry.stopped = undefined;
      throw error;
    },
  ));
}

/**
 * Stops `entry` while its descriptor stays published (CAN-8196): its endpoint
 * is closed and its token gone. The returned gate unpublishes it.
 */
async function withdraw(entry: WorldDaemon): Promise<() => void> {
  entry.held = true;
  mockWorld.events.push('withdrawing');
  await stopDaemon(entry);
  return () => {
    mockWorld.events.push('released');
    entry.held = false;
  };
}

/** The events from `from` until `to`, or until now. */
function eventsBetween(from: string, to?: string): string[] {
  const start = mockWorld.events.indexOf(from);
  const end = to === undefined ? -1 : mockWorld.events.indexOf(to);
  return mockWorld.events.slice(start + 1, end === -1 ? undefined : end);
}

/** Main's modules, fresh for each launch: a quit leaves them stopped. */
async function launchMain(): Promise<{
  access: typeof ElectronDaemonAccess;
  sequence: typeof W5FlipHandoffSequence;
  connection: typeof ElectronDaemonConnection;
  health: typeof ElectronDaemonHealth;
  node: typeof CoreClientNode;
}> {
  return {
    access: await import('../electron-daemon-access'),
    sequence: await import('../w5-flip-handoff-sequence'),
    connection: await import('../electron-daemon-connection'),
    health: await import('../electron-daemon-health'),
    node: await import('@canopy/core-client/node'),
  };
}

async function until(
  condition: () => boolean,
  what: string,
  timeoutMs = 20_000,
): Promise<void> {
  const end = performance.now() + timeoutMs;
  while (!condition()) {
    if (performance.now() > end)
      throw new Error(`Timed out waiting for ${what}.`);
    await delay(10);
  }
}

/**
 * Moves the clock to the handoff's bound once its wait starts reading, so a
 * daemon that keeps publishing outlives it. Returns a way to move it on.
 */
function outliveTheBound(): (ms: number) => void {
  let offset = 0;
  const now = performance.now.bind(performance);
  jest.spyOn(performance, 'now').mockImplementation(() => now() + offset);
  mockWorld.onRead = (count): void => {
    if (count === 2) offset += 44_500;
  };
  return (ms) => {
    offset += ms;
  };
}

const reachedBuilds = (): string[] =>
  mockWorld.connections.map((c) => c.buildVersion);
const leasedBuilds = (): string[] =>
  mockWorld.connections.filter((c) => c.leases > 0).map((c) => c.buildVersion);

let launched: Awaited<ReturnType<typeof launchMain>> | undefined;
let handoff: AbortController;

beforeEach(async () => {
  jest.resetModules();
  mockAppVersion = APP_VERSION;
  mockLacksPreferenceDocument = false;
  mockAwaitedVerdicts.length = 0;
  mockWorld.daemons = [];
  mockWorld.spawns = [];
  mockWorld.starting = undefined;
  mockWorld.connections = [];
  mockWorld.reads = 0;
  mockWorld.withdrawingReads = 0;
  mockWorld.events = [];
  mockWorld.refusals = [];
  mockWorld.signals = [];
  mockWorld.outlivedWaits = 0;
  // As the daemon's SIGTERM handler does: its phased stop.
  mockWorld.onSignal = (entry): void =>
    void stopDaemon(entry).catch(() => undefined);
  mockWorld.onInspect = undefined;
  mockWorld.onWaitOutlived = undefined;
  mockStopsOlderBuild = true;
  mockSignalOutcome = 'sent';
  mockWindowsAttach = false;
  mockWorld.onRead = undefined;
  mockWorld.spawn = (): Promise<WorldDaemon> => startDaemon(APP_VERSION);
  mockWarnings.length = 0;
  mockInfos.length = 0;
  ({ dir: fixtureDir } = createW5BoundaryFixture());
  const root = await realpath(await mkdtemp(join(tmpdir(), 'w5bm-')));
  await rename(join(fixtureDir, 'data'), root);
  await chmod(root, 0o700);
  mockWorld.root = root;
  originalDataDir = process.env.CANOPY_DATA_DIR;
  process.env.CANOPY_DATA_DIR = root;
  handoff = new AbortController();
});

afterEach(async () => {
  handoff.abort();
  await launched?.access.disposeElectronDaemonConnections();
  launched = undefined;
  for (const entry of mockWorld.daemons) await stopDaemon(entry);
  jest.restoreAllMocks();
  if (originalDataDir === undefined) delete process.env.CANOPY_DATA_DIR;
  else process.env.CANOPY_DATA_DIR = originalDataDir;
  for (const path of [fixtureDir, mockWorld.root])
    if (path) rmSync(path, { recursive: true, force: true });
});

/** A consumer's session, as Files, Git or a terminal asks for one. */
async function consumerSession(
  main: Awaited<ReturnType<typeof launchMain>>,
  owner: AbortSignal,
): ReturnType<
  ReturnType<typeof main.access.getElectronDaemonConnections>['get']
> {
  const { authorityId } = await main.access.getElectronDaemonFilesContext();
  const caller: CanopyCallerDescriptor = {
    principalId: 'local-desktop-user',
    clientInstanceId: 'electron-web-contents:1',
    authorityId,
    interfaceKind: 'desktop',
    grants: [],
  };
  return main.access
    .getElectronDaemonConnections()
    .get(caller, owner, { reprobe: true });
}

/** Runs the flip launch's handoff as startW5FlipHandoff does, settling its phase. */
function startHandoff(
  main: Awaited<ReturnType<typeof launchMain>>,
): Promise<unknown> {
  main.access.noteElectronW5Handoff('pending');
  return main.sequence
    .runW5FlipHandoff({
      admission: { kind: 'admitted' },
      signal: handoff.signal,
    })
    .then(
      (store) => {
        main.access.noteElectronW5Handoff('ready');
        return store;
      },
      (error: unknown) => {
        main.access.noteElectronW5Handoff('degraded', 'daemon_unavailable');
        throw error;
      },
    );
}

describe('a daemon from another build (CAN-8121)', () => {
  it('after an in-app update, waits the old build out, then spawns and routes to its own', async () => {
    const main = (launched = await launchMain());
    // The previous release's daemon, unleased, serving the same W5 versions.
    const old = await startDaemon(OLDER_BUILD, 3_000);
    const ready = startHandoff(main);

    // The handoff probe reached the old build but leased nothing.
    await until(
      () => reachedBuilds().includes(OLDER_BUILD) && mockWorld.reads > 1,
      'the handoff to wait the old build out',
    );
    expect(mockWorld.spawns).toEqual([]);

    // A consumer attaching meanwhile is refused silently: a restart refusal.
    const owner = new AbortController();
    const refused = await consumerSession(main, owner.signal).then(
      () => null,
      (error: unknown) => error,
    );
    owner.abort();
    expect(main.node.canopyDaemonRefusal(refused)).toBe('version_skew');
    expect(main.connection.daemonUnreachableReason(refused)).toBeNull();
    expect(main.health.getElectronDaemonHealth().getStatus().state).not.toBe(
      'unavailable',
    );

    // Unleased, the old daemon idles out; then the app spawns its own.
    await ready;
    expect(old.running).toBe(false);
    expect(mockWorld.spawns).toEqual([APP_VERSION]);
    expect(leasedBuilds()).toEqual([APP_VERSION]);
    expect(
      mockWorld.connections
        .filter((c) => c.buildVersion === OLDER_BUILD)
        .every((c) => c.leases === 0 && c.closed),
    ).toBe(true);

    // Consumers now route to it.
    const session = await consumerSession(main, new AbortController().signal);
    expect(session.client.identity.buildVersion).toBe(APP_VERSION);
    expect(leasedBuilds()).toEqual([APP_VERSION, APP_VERSION]);
  });

  it('attaches at once to a same-build daemon on a quick relaunch', async () => {
    // The daemon the previous launch of this build left in its idle grace.
    await startDaemon(APP_VERSION, 30_000);
    const main = (launched = await launchMain());
    const began = performance.now();
    await startHandoff(main);
    expect(performance.now() - began).toBeLessThan(10_000);
    expect(mockWorld.spawns).toEqual([]);
    expect(leasedBuilds()).toEqual([APP_VERSION]);
  });

  it('never refuses the daemon it spawned, whatever its stamp', async () => {
    // An unstamped dev artifact: its stamp is not the app's.
    mockWorld.spawn = (): Promise<WorldDaemon> => startDaemon('0.0.0-dev');
    const main = (launched = await launchMain());
    await startHandoff(main);
    // A consumer attach and a reconnect reuse it: no wait-spawn-refuse loop.
    const session = await consumerSession(main, new AbortController().signal);
    expect(session.client.identity.buildVersion).toBe('0.0.0-dev');
    expect(mockWorld.spawns).toEqual(['0.0.0-dev']);
    expect(leasedBuilds()).toEqual(['0.0.0-dev', '0.0.0-dev']);
  });

  it('treats an unknown app build as this build', async () => {
    mockAppVersion = undefined;
    await startDaemon(OLDER_BUILD, 30_000);
    const main = (launched = await launchMain());
    await startHandoff(main);
    expect(mockWorld.spawns).toEqual([]);
    expect(leasedBuilds()).toEqual([OLDER_BUILD]);
  });

  it('stops an older build still published at the bound and routes to its own (CAN-8314)', async () => {
    // A peer keeps the old build busy: it outlives the wait.
    const old = await startDaemon(OLDER_BUILD, 600_000);
    outliveTheBound();
    const main = (launched = await launchMain());
    await startHandoff(main);
    // SIGTERM to the PID it published, once; its own spawn after.
    expect(mockWorld.signals).toEqual([
      { pid: old.daemon.descriptor.pid, buildVersion: OLDER_BUILD },
    ]);
    expect(old.running).toBe(false);
    expect(mockWorld.events.indexOf(`signal ${OLDER_BUILD}`)).toBeLessThan(
      mockWorld.events.indexOf('spawn'),
    );
    expect(mockWorld.spawns).toEqual([APP_VERSION]);
    expect(leasedBuilds()).toEqual([APP_VERSION]);
    expect(
      mockWorld.connections
        .filter((c) => c.buildVersion === OLDER_BUILD)
        .every((c) => c.leases === 0 && c.closed),
    ).toBe(true);
    expect(mockWarnings).toEqual([
      {
        message:
          "Stopping an older build's background service that outlived the wait",
        facts: {
          daemonBuildVersion: OLDER_BUILD,
          appBuildVersion: APP_VERSION,
          pid: old.daemon.descriptor.pid,
        },
      },
    ]);
    const session = await consumerSession(main, new AbortController().signal);
    expect(session.client.identity.buildVersion).toBe(APP_VERSION);
  });

  it('keeps the attach at the bound for a newer build', async () => {
    // A rollback's newer daemon is not one an update left behind.
    await startDaemon('1.3.0', 600_000);
    outliveTheBound();
    const main = (launched = await launchMain());
    await startHandoff(main);
    expect(mockWorld.signals).toEqual([]);
    expect(mockWorld.spawns).toEqual([]);
    expect(leasedBuilds()).toEqual(['1.3.0']);
    expect(mockWarnings).toEqual([
      expect.objectContaining({
        facts: { daemonBuildVersion: '1.3.0', appBuildVersion: APP_VERSION },
      }),
    ]);
  });

  // Windows' installer stops the daemon; an unpackaged app is no update.
  it('keeps the attach at the bound on Windows and in an unpackaged app', async () => {
    mockStopsOlderBuild = false;
    await startDaemon(OLDER_BUILD, 600_000);
    outliveTheBound();
    const main = (launched = await launchMain());
    await startHandoff(main);
    expect(mockWorld.signals).toEqual([]);
    expect(mockWorld.spawns).toEqual([]);
    expect(leasedBuilds()).toEqual([OLDER_BUILD]);
    expect(mockWarnings).toEqual([
      expect.objectContaining({
        facts: {
          daemonBuildVersion: OLDER_BUILD,
          appBuildVersion: APP_VERSION,
        },
      }),
    ]);
  });

  it.each<['throw' | 'reused', string]>([
    ['throw', 'an inspection that fails'],
    ['reused', 'a PID another process now has'],
  ])(
    'falls back to the attach when the identity check finds %s (%s)',
    async (inspected) => {
      await startDaemon(OLDER_BUILD, 600_000);
      outliveTheBound();
      // Only the check before the signal: the wait already ran out.
      mockWorld.onInspect = (): 'throw' | 'reused' | undefined =>
        mockWorld.outlivedWaits > 0 ? inspected : undefined;
      const main = (launched = await launchMain());
      await startHandoff(main);
      expect(mockWorld.signals).toEqual([]);
      expect(mockWorld.spawns).toEqual([]);
      expect(leasedBuilds()).toEqual([OLDER_BUILD]);
      expect(mockWarnings).toEqual([
        expect.objectContaining({
          facts: {
            daemonBuildVersion: OLDER_BUILD,
            appBuildVersion: APP_VERSION,
            reason: 'identity_unconfirmed',
          },
        }),
      ]);
    },
  );

  it('signals nothing when the older build leaves at the bound, and spawns its own', async () => {
    const old = await startDaemon(OLDER_BUILD, 600_000);
    outliveTheBound();
    // It exits on its own as the wait runs out, before the identity check.
    mockWorld.onWaitOutlived = (): void => {
      mockWorld.onWaitOutlived = undefined;
      void stopDaemon(old).catch(() => undefined);
    };
    const main = (launched = await launchMain());
    await startHandoff(main);
    expect(mockWorld.signals).toEqual([]);
    expect(mockWorld.spawns).toEqual([APP_VERSION]);
    expect(leasedBuilds()).toEqual([APP_VERSION]);
    expect(mockWarnings).toEqual([]);
  });

  it('falls back to the attach when the signal is refused', async () => {
    mockSignalOutcome = 'refused';
    await startDaemon(OLDER_BUILD, 600_000);
    outliveTheBound();
    const main = (launched = await launchMain());
    await startHandoff(main);
    expect(mockWorld.signals).toHaveLength(1);
    expect(mockWorld.spawns).toEqual([]);
    expect(leasedBuilds()).toEqual([OLDER_BUILD]);
    expect(mockWarnings).toEqual([
      expect.objectContaining({
        facts: {
          daemonBuildVersion: OLDER_BUILD,
          appBuildVersion: APP_VERSION,
          reason: 'signal_refused',
        },
      }),
    ]);
  });

  it('treats a PID already gone at the signal as stopped, and spawns its own', async () => {
    mockSignalOutcome = 'gone';
    const old = await startDaemon(OLDER_BUILD, 600_000);
    outliveTheBound();
    const main = (launched = await launchMain());
    await startHandoff(main);
    expect(mockWorld.signals).toHaveLength(1);
    expect(old.running).toBe(false);
    expect(mockWorld.spawns).toEqual([APP_VERSION]);
    expect(leasedBuilds()).toEqual([APP_VERSION]);
    // Nothing was stopped, so nothing is logged as stopping.
    expect(mockWarnings).toEqual([]);
  });

  it('degrades without attaching when the stopped build outlives its stop bound', async () => {
    await startDaemon(OLDER_BUILD, 600_000);
    const advance = outliveTheBound();
    // It ignores the signal; the stop's own bound runs out on its next read.
    let signalled = false;
    mockWorld.onSignal = (): void => {
      signalled = true;
    };
    mockWorld.onRead = (count): void => {
      if (count === 2) advance(44_500);
      else if (signalled) {
        signalled = false;
        advance(60_000);
      }
    };
    const main = (launched = await launchMain());
    await expect(startHandoff(main)).rejects.toMatchObject({
      reason: 'peer_held',
      stage: 'probe',
    });
    expect(mockWorld.signals).toHaveLength(1);
    expect(mockWorld.spawns).toEqual([]);
    expect(leasedBuilds()).toEqual([]);
    // Then the degraded handoff's own unavailable notice.
    expect(mockWarnings.map((w) => w.message).slice(0, 2)).toEqual([
      "Stopping an older build's background service that outlived the wait",
      "An older build's background service did not stop in time",
    ]);
  });

  it('never stops a busy daemon of this build at the bound', async () => {
    // A daemon of this build without the preference document outlives the
    // wait, and is attached after it (CAN-8141), as before.
    mockLacksPreferenceDocument = true;
    await startDaemon(APP_VERSION, 600_000);
    outliveTheBound();
    const main = (launched = await launchMain());
    await startHandoff(main);
    expect(mockWorld.signals).toEqual([]);
    expect(mockWorld.spawns).toEqual([]);
    expect(leasedBuilds()).toEqual([APP_VERSION]);
  });

  it('never stops an incompatible daemon of this build at the bound', async () => {
    await startDaemon(APP_VERSION, 600_000, { min: 999, max: 999 });
    outliveTheBound();
    const main = (launched = await launchMain());
    await expect(startHandoff(main)).rejects.toMatchObject({
      reason: 'version_skew',
    });
    expect(mockWorld.signals).toEqual([]);
    expect(mockWorld.spawns).toEqual([]);
    expect(leasedBuilds()).toEqual([]);
  });

  it('refuses another build on a reconnect and an attach after the handoff is ready', async () => {
    const main = (launched = await launchMain());
    await startHandoff(main);
    const session = await consumerSession(main, new AbortController().signal);
    expect(leasedBuilds()).toEqual([APP_VERSION, APP_VERSION]);
    // Its daemon exits, and a peer's daemon of another build wins the bind
    // over the respawn: this process did not spawn it.
    mockWorld.spawn = async (): Promise<WorldDaemon> => {
      mockWorld.spawn = undefined;
      const entry = await startDaemon(OLDER_BUILD, 30_000);
      entry.peer = true;
      return entry;
    };
    for (const entry of [...mockWorld.daemons]) await stopDaemon(entry);
    // The leases' reconnects reach it and lease nothing.
    await until(
      () => reachedBuilds().includes(OLDER_BUILD),
      'a lease reconnect to reach the other build',
    );
    await until(
      () => session.lease.state === 'failed',
      'the lease to stop reconnecting',
    );
    expect(leasedBuilds()).toEqual([APP_VERSION, APP_VERSION]);
    const refused = await consumerSession(
      main,
      new AbortController().signal,
    ).then(
      () => null,
      (error: unknown) => error,
    );
    expect(main.node.canopyDaemonRefusal(refused)).toBe('version_skew');
    // After the handoff a refusal is a failed start, not a silent restart.
    expect(main.connection.daemonUnreachableReason(refused)).toBe(
      'start_failed',
    );
    expect(leasedBuilds()).toEqual([APP_VERSION, APP_VERSION]);
    expect(
      mockWorld.connections
        .filter((c) => c.buildVersion === OLDER_BUILD)
        .every((c) => c.closed),
    ).toBe(true);
  });
});

// CAN-8141 waits out a W5 daemon without the preference document, then
// attaches to it. When that daemon is another build, it is never routed to
// while it publishes, and only the Q1 branch decides at the bound.
describe('another build without the preference document (CAN-8121 with CAN-8141)', () => {
  beforeEach(() => {
    mockLacksPreferenceDocument = true;
  });

  it('waits it out, then spawns and routes to its own', async () => {
    const main = (launched = await launchMain());
    const old = await startDaemon(OLDER_BUILD, 3_000);
    const ready = startHandoff(main);
    await until(
      () => reachedBuilds().includes(OLDER_BUILD) && mockWorld.reads > 1,
      'the handoff to wait the old build out',
    );
    expect(mockAwaitedVerdicts[0]).toEqual({
      kind: 'wait',
      afterWait: 'accept',
    });
    const owner = new AbortController();
    const refused = await consumerSession(main, owner.signal).then(
      () => null,
      (error: unknown) => error,
    );
    owner.abort();
    expect(main.node.canopyDaemonRefusal(refused)).toBe('version_skew');
    expect(main.connection.daemonUnreachableReason(refused)).toBeNull();

    await ready;
    expect(old.running).toBe(false);
    expect(mockWorld.spawns).toEqual([APP_VERSION]);
    expect(leasedBuilds()).toEqual([APP_VERSION]);
  });

  it('gets the bound branch: an older build is stopped and replaced (CAN-8314)', async () => {
    const old = await startDaemon(OLDER_BUILD, 600_000);
    outliveTheBound();
    const main = (launched = await launchMain());
    await startHandoff(main);
    expect(mockWorld.signals).toEqual([
      { pid: old.daemon.descriptor.pid, buildVersion: OLDER_BUILD },
    ]);
    expect(old.running).toBe(false);
    expect(mockWorld.spawns).toEqual([APP_VERSION]);
    expect(leasedBuilds()).toEqual([APP_VERSION]);
  });

  it('gets the bound branch: a newer build is attached, and passes the build check', async () => {
    await startDaemon('1.3.0', 600_000);
    outliveTheBound();
    const main = (launched = await launchMain());
    await startHandoff(main);
    expect(mockWorld.signals).toEqual([]);
    expect(mockWorld.spawns).toEqual([]);
    expect(leasedBuilds()).toEqual(['1.3.0']);
    expect(mockWarnings).toEqual([
      expect.objectContaining({
        facts: { daemonBuildVersion: '1.3.0', appBuildVersion: APP_VERSION },
      }),
    ]);
  });
});

// CAN-8315 (CAN-8121 Leg B1): before an update installs, once every daemon
// session closed, the old app sends SIGTERM to its own build's published
// daemon, so the updated app finds no older build to wait out. index.ts's
// install hook, which startUpdater runs, notes the quit before it begins quit
// cleanup, whose stage runs the stop; this suite starts from the closed
// sessions.
describe('the old app stops its own daemon before an update installs (CAN-8315)', () => {
  /** The stop, with this quit begun by the install hook (or not). */
  async function updateInstallStop(
    installing = true,
  ): Promise<() => Promise<OwnDaemonUpdateStop>> {
    const stop = await import('../own-daemon-update-stop');
    if (installing) stop.noteUpdateInstallQuit();
    return stop.stopOwnDaemonBeforeUpdateInstall;
  }

  /** As the install hook's cleanup does: every session closes, then the stop. */
  async function quitForUpdateInstall(
    main: Awaited<ReturnType<typeof launchMain>>,
    installing = true,
  ): Promise<OwnDaemonUpdateStop> {
    await main.access.disposeElectronDaemonConnections();
    // Closing the sessions, as every quit does, signals nothing.
    expect(mockWorld.signals).toEqual([]);
    return (await updateInstallStop(installing))();
  }

  it('never stops the daemon on an ordinary quit', async () => {
    const main = (launched = await launchMain());
    await startHandoff(main);
    const reads = mockWorld.reads;
    await expect(quitForUpdateInstall(main, false)).resolves.toBe(
      'not_installing',
    );
    expect(mockWorld.reads).toBe(reads);
    expect(mockWorld.signals).toEqual([]);
    expect(mockWorld.daemons[0]?.running).toBe(true);
  });

  it.each<[string, number | undefined]>([
    ['it spawned', undefined],
    ['a previous launch left running', 30_000],
  ])(
    'stops the daemon of this build %s, after its start identity is confirmed',
    async (_, leftRunning) => {
      if (leftRunning !== undefined)
        await startDaemon(APP_VERSION, leftRunning);
      const main = (launched = await launchMain());
      await startHandoff(main);
      expect(mockWorld.spawns).toEqual(
        leftRunning === undefined ? [APP_VERSION] : [],
      );
      const [own] = mockWorld.daemons;
      mockWorld.onInspect = (): undefined => {
        mockWorld.events.push('inspect');
        return undefined;
      };
      const connections = mockWorld.connections.length;

      await expect(quitForUpdateInstall(main)).resolves.toBe('sent');
      expect(mockWorld.signals).toEqual([
        { pid: own.daemon.descriptor.pid, buildVersion: APP_VERSION },
      ]);
      expect(eventsBetween('inspect')).toEqual([`signal ${APP_VERSION}`]);
      // Its phased stop runs; nothing reconnects to or respawns it.
      await own.stopped;
      expect(own.running).toBe(false);
      expect(mockWorld.connections).toHaveLength(connections);
      expect(mockWorld.spawns).toEqual(
        leftRunning === undefined ? [APP_VERSION] : [],
      );
      expect(mockInfos).toContainEqual({
        message: "Stopping this build's background service before the update",
        facts: { appBuildVersion: APP_VERSION, pid: own.daemon.descriptor.pid },
      });
      expect(mockWarnings).toEqual([]);
    },
  );

  it.each<['throw' | 'reused', string]>([
    ['throw', 'an inspection that fails'],
    ['reused', 'a PID another process now has'],
  ])(
    'leaves the daemon alone when the identity check finds %s (%s)',
    async (inspected) => {
      const main = (launched = await launchMain());
      await startHandoff(main);
      const [own] = mockWorld.daemons;
      mockWorld.onInspect = (): 'throw' | 'reused' => inspected;
      await expect(quitForUpdateInstall(main)).resolves.toBe('unconfirmed');
      expect(mockWorld.signals).toEqual([]);
      expect(own.running).toBe(true);
      expect(mockWarnings.map((w) => w.message)).toEqual([
        "Could not confirm this build's background service before the update; leaving it running",
      ]);
    },
  );

  it('leaves the daemon alone when it stops publishing before the identity check', async () => {
    const main = (launched = await launchMain());
    await startHandoff(main);
    const [own] = mockWorld.daemons;
    const reads = mockWorld.reads;
    // The stop's own read finds it; it exits before the identity re-read.
    mockWorld.onRead = (count): void => {
      if (count === reads + 1) void stopDaemon(own);
    };
    await expect(quitForUpdateInstall(main)).resolves.toBe('changed');
    expect(mockWorld.reads).toBe(reads + 2);
    expect(mockWorld.signals).toEqual([]);
    expect(mockWarnings).toEqual([]);
  });

  it('signals nothing once its budget runs out, and still resolves', async () => {
    const main = (launched = await launchMain());
    await startHandoff(main);
    const [own] = mockWorld.daemons;
    mockWorld.onInspect = (): 'hang' => 'hang';
    const startedAt = performance.now();
    await expect(quitForUpdateInstall(main)).resolves.toBe('failed');
    // Under the cleanup stage's 5 s bound.
    expect(performance.now() - startedAt).toBeLessThan(5_000);
    expect(mockWorld.signals).toEqual([]);
    expect(own.running).toBe(true);
    expect(mockWarnings).toEqual([
      {
        message:
          "Could not check this build's background service before the update",
        facts: { timedOut: true },
      },
    ]);
  });

  it("never stops another build's daemon", async () => {
    // A rollback's newer daemon, attached at the bound.
    await startDaemon('1.3.0', 600_000);
    outliveTheBound();
    const main = (launched = await launchMain());
    await startHandoff(main);
    expect(leasedBuilds()).toEqual(['1.3.0']);
    await expect(quitForUpdateInstall(main)).resolves.toBe('another_build');
    expect(mockWorld.signals).toEqual([]);
    expect(mockWorld.daemons[0]?.running).toBe(true);
  });

  it('never stops a daemon when the app build is unknown', async () => {
    mockAppVersion = undefined;
    await startDaemon(OLDER_BUILD, 30_000);
    const main = (launched = await launchMain());
    await startHandoff(main);
    expect(leasedBuilds()).toEqual([OLDER_BUILD]);
    await expect(quitForUpdateInstall(main)).resolves.toBe('another_build');
    expect(mockWorld.signals).toEqual([]);
  });

  // Windows' installer stops the daemon; an unpackaged app is no update.
  it('signals nothing on Windows and in an unpackaged app', async () => {
    mockStopsOlderBuild = false;
    const main = (launched = await launchMain());
    await startHandoff(main);
    const reads = mockWorld.reads;
    await expect(quitForUpdateInstall(main)).resolves.toBe('not_stoppable');
    expect(mockWorld.signals).toEqual([]);
    expect(mockWorld.reads).toBe(reads);
    expect(mockWorld.daemons[0]?.running).toBe(true);
  });

  it('resolves without signalling when no daemon is published or no host was set up', async () => {
    const fresh = await launchMain();
    // No host: this launch reached no daemon, so it stops none.
    await expect(quitForUpdateInstall(fresh)).resolves.toBe('not_published');
    jest.resetModules();
    const main = (launched = await launchMain());
    await startHandoff(main);
    // It exits after the sessions closed, before the stop.
    await main.access.disposeElectronDaemonConnections();
    const [own] = mockWorld.daemons;
    await stopDaemon(own);
    const stopOwnDaemonBeforeUpdateInstall = await updateInstallStop();
    await expect(stopOwnDaemonBeforeUpdateInstall()).resolves.toBe(
      'not_published',
    );
    expect(mockWorld.signals).toEqual([]);
    expect(mockWorld.spawns).toEqual([APP_VERSION]);
  });

  it('never rejects: a failed read or a refused signal leaves the install to go on', async () => {
    const main = (launched = await launchMain());
    await startHandoff(main);
    const [own] = mockWorld.daemons;
    await main.access.disposeElectronDaemonConnections();
    const stopOwnDaemonBeforeUpdateInstall = await updateInstallStop();

    mockWorld.onRead = (): void => {
      throw new Error('The descriptor cannot be read.');
    };
    await expect(stopOwnDaemonBeforeUpdateInstall()).resolves.toBe('failed');
    expect(mockWorld.signals).toEqual([]);

    mockWorld.onRead = undefined;
    mockSignalOutcome = 'refused';
    await expect(stopOwnDaemonBeforeUpdateInstall()).resolves.toBe('refused');
    expect(mockWorld.signals).toHaveLength(1);
    expect(own.running).toBe(true);
    expect(mockWarnings.map((w) => w.message)).toEqual([
      "Could not check this build's background service before the update",
      "Could not stop this build's background service before the update",
    ]);
    expect(mockInfos.map((i) => i.message)).not.toContain(
      "Stopping this build's background service before the update",
    );
  });
});

// CAN-8196: on Windows a lease reconnect can find a withdrawing daemon: its
// endpoint closed and its token gone, its descriptor still published. The
// attach waits for that descriptor to go and probes again, under one bound;
// it never spawns while a daemon's descriptor publishes.
describe('a withdrawing daemon on a Windows lease reconnect (CAN-8196)', () => {
  beforeEach(() => {
    mockWindowsAttach = true;
  });

  /** The handoff's and a consumer's sessions, on the daemon this app spawned. */
  async function attached(
    main: Awaited<ReturnType<typeof launchMain>>,
  ): ReturnType<typeof consumerSession> {
    await startHandoff(main);
    const session = await consumerSession(main, new AbortController().signal);
    expect(mockWorld.spawns).toEqual([APP_VERSION]);
    expect(leasedBuilds()).toEqual([APP_VERSION, APP_VERSION]);
    return session;
  }

  const instanceOf = (identity: {
    readonly runtimeId: string;
    readonly daemonEpoch: unknown;
  }): string => `${identity.runtimeId}/${String(identity.daemonEpoch)}`;

  it('waits until its descriptor goes, then spawns its own and re-attaches', async () => {
    const main = (launched = await launchMain());
    const session = await attached(main);
    const before = instanceOf(session.client.identity);
    const [old] = mockWorld.daemons;
    const release = await withdraw(old);

    // Both leases' reconnects re-read the descriptor and connect nowhere.
    await until(
      () => mockWorld.withdrawingReads >= 6 || session.lease.state === 'failed',
      'the reconnects to wait the withdrawal out',
    );
    expect(mockWorld.refusals).toEqual([]);
    expect(session.lease.state).toBe('reconnecting');
    expect(eventsBetween('withdrawing')).toEqual([]);
    expect(mockWorld.spawns).toEqual([APP_VERSION]);

    release();
    await until(
      () =>
        session.lease.state === 'active' &&
        instanceOf(session.client.identity) !== before,
      'the lease to re-attach to a new daemon',
    );
    // Nothing ran while the old descriptor published; a fresh probe found it
    // gone, then the spawn was prepared, made and connected, in that order.
    expect(eventsBetween('withdrawing', 'released')).toEqual([]);
    const after = eventsBetween('released');
    expect(after[0]).toBe('prepare');
    expect(after.indexOf('spawn')).toBeGreaterThan(0);
    expect(after.indexOf(`connect ${APP_VERSION}`)).toBeGreaterThan(
      after.indexOf('spawn'),
    );
    expect(after).not.toContain('launch while withdrawing');
    expect(mockWorld.spawns).toEqual([APP_VERSION, APP_VERSION]);
    expect(mockWorld.refusals).toEqual([]);
    expect(main.health.getElectronDaemonHealth().getStatus().state).not.toBe(
      'unavailable',
    );
  });

  it("holds a new session's setup attach the same way", async () => {
    const main = (launched = await launchMain());
    await startHandoff(main);
    expect(mockWorld.spawns).toEqual([APP_VERSION]);
    const [old] = mockWorld.daemons;
    const release = await withdraw(old);

    // The setup attaches directly, with no lease delivery to retry it.
    let settled = false;
    const pending = consumerSession(main, new AbortController().signal);
    void pending.then(
      () => (settled = true),
      () => (settled = true),
    );
    await until(
      () => mockWorld.withdrawingReads >= 6 || settled,
      'the setup to wait the withdrawal out',
    );
    expect(settled).toBe(false);
    expect(mockWorld.refusals).toEqual([]);

    release();
    const session = await pending;
    expect(session.lease.state).toBe('active');
    expect(eventsBetween('withdrawing', 'released')).toEqual([]);
    expect(eventsBetween('released')[0]).toBe('prepare');
    expect(mockWorld.spawns).toEqual([APP_VERSION, APP_VERSION]);
    expect(mockWorld.refusals).toEqual([]);
  });

  it('refuses peer_held at the bound when the descriptor stays, spawning nothing', async () => {
    const main = (launched = await launchMain());
    const { WITHDRAWING_DAEMON_BOUND_MS } =
      await import('../electron-daemon-withdrawal');
    const session = await attached(main);
    const [old] = mockWorld.daemons;
    // Move the clock past the bound once the waits are re-reading.
    let offset = 0;
    let stateAtBound: string | undefined;
    const now = performance.now.bind(performance);
    jest.spyOn(performance, 'now').mockImplementation(() => now() + offset);
    mockWorld.onRead = (): void => {
      if (mockWorld.withdrawingReads !== 6) return;
      stateAtBound = session.lease.state;
      offset += WITHDRAWING_DAEMON_BOUND_MS;
    };
    await withdraw(old);
    await until(
      () => session.lease.state === 'failed',
      'the lease to stop reconnecting',
    );
    // Short of the bound it was still waiting; at it, today's refusal.
    expect(stateAtBound).toBe('reconnecting');
    expect(mockWorld.refusals).toContainEqual([
      'peer_held',
      'The background service cannot serve this app.',
    ]);
    expect(
      mockWorld.refusals.every(([refusal]) => refusal === 'peer_held'),
    ).toBe(true);
    expect(eventsBetween('withdrawing')).toEqual([]);
    expect(mockWorld.spawns).toEqual([APP_VERSION]);
  });

  it('still refuses an incompatible daemon at once', async () => {
    const main = (launched = await launchMain());
    const session = await attached(main);
    const [old] = mockWorld.daemons;
    old.protocolRange = { min: 999, max: 999 };
    await withdraw(old);
    await until(
      () => session.lease.state === 'failed',
      'the lease to stop reconnecting',
    );
    expect(mockWorld.refusals).toContainEqual([
      'version_skew',
      'The background service cannot serve this app.',
    ]);
    // No wait: each reconnect read the descriptor once.
    expect(mockWorld.withdrawingReads).toBeLessThanOrEqual(2);
    expect(eventsBetween('withdrawing')).toEqual([]);
    expect(mockWorld.spawns).toEqual([APP_VERSION]);
  });

  it('refuses an incompatible daemon that replaced the withdrawing one without waiting on it', async () => {
    const main = (launched = await launchMain());
    const session = await attached(main);
    const [old] = mockWorld.daemons;
    await withdraw(old);
    await until(
      () => mockWorld.withdrawingReads >= 4 || session.lease.state === 'failed',
      'the reconnects to wait the withdrawal out',
    );
    expect(session.lease.state).toBe('reconnecting');
    // A peer's daemon of another protocol publishes in its place.
    await startDaemon(APP_VERSION, 30_000, { min: 999, max: 999 });
    mockWorld.events.push('replaced');
    await until(
      () => session.lease.state === 'failed',
      'the lease to stop reconnecting',
    );
    expect(mockWorld.refusals).toContainEqual([
      'version_skew',
      'The background service cannot serve this app.',
    ]);
    expect(mockWorld.refusals.map(([refusal]) => refusal)).not.toContain(
      'peer_held',
    );
    expect(eventsBetween('withdrawing')).toEqual(['replaced']);
    expect(mockWorld.spawns).toEqual([APP_VERSION]);
  });
});
