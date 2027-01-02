import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { mkdir, mkdtemp, readFile, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import type { CanopyClient } from '@canopy/core-client';
import { connectCanopyClient } from '@canopy/core-client/node';
import { createCanopyOwnerProof } from '@canopy/core-transport';
import {
  CANOPY_OWNER_LEASE_GRACE_MS,
  createCanopyOwnerHandover,
  type CanopyOwnerHandover,
  type CanopyOwnerProcess,
  type CanopyOwnerProcessState,
} from '@canopy/core-runtime/node';
import { createCanopyStartupClaimPort } from '@canopy/core-transport/node';
import { getDesktopInstrumentationConfig } from '@canopy/desktop-instrumentation';
import {
  CORE_QUERY_DEFINITIONS,
  CORE_RUNTIME_CLAIM_OWNER_CODES,
  CORE_RUNTIME_OWNER_INSTRUCTIONS,
  CORE_TRANSPORT_INSTRUCTION_DEFINITIONS,
  CORE_TRANSPORT_QUERY_DEFINITIONS,
} from '@canopy/protocol/canopy-core';
import type * as AgentHostHealthModule from '../../../../../core-daemon/src/agent-host-health';
import type * as DaemonModule from '../../../../../core-daemon/src/daemon';
import type {
  RunningCanopyDaemon,
  StartCanopyDaemonOptions,
} from '../../../../../core-daemon/src/daemon';
import type * as W5HostModule from '../../../../../core-daemon/src/w5-host';
import { daemonWorkerEntry } from '../../../../../core-daemon/src/__tests__/daemon-bundle-fixture';
import { socketPeerAddon } from '../../../../../core-daemon/src/__tests__/socket-peer-addon-fixture';
import { isRecord } from '../../lib/type-guards';
import type * as AccessModule from '../electron-daemon-access';
import type { ElectronDaemonSession } from '../electron-daemon-connection';
import type * as HealthModule from '../electron-daemon-health';
import type { ElectronDaemonClient } from '../electron-daemon-host';
import { OWNER_STILL_RUNNING_MESSAGE } from '../daemon-owner-refusal';
import type * as OwnerModule from '../electron-daemon-owner';
import type * as SessionClaimsModule from '../session-owner-claims';

const PROVEN_DESKTOP_ONLY = 'core.memory.snapshot.list';
const posix = process.platform === 'win32' ? describe.skip : describe;

const RELAY = `
const net = require('node:net');
const [own, service] = process.argv.slice(1);
net.createServer((app) => {
  const core = net.connect(service);
  for (const [from, to] of [[app, core], [core, app]]) {
    from.pipe(to);
    from.on('error', () => to.destroy());
    from.on('close', () => to.destroy());
  }
}).listen(own, () => process.stdout.write('ready'));`;

const DEFINITIONS = {
  queries: CORE_TRANSPORT_QUERY_DEFINITIONS,
  instructions: {
    ...CORE_TRANSPORT_INSTRUCTION_DEFINITIONS,
    ...CORE_RUNTIME_OWNER_INSTRUCTIONS,
  },
  streams: {},
};

type OtherClient = CanopyClient<
  typeof DEFINITIONS.queries,
  typeof DEFINITIONS.instructions,
  typeof DEFINITIONS.streams
>;

type Host = Awaited<ReturnType<typeof AccessModule.getElectronDaemonHost>>;

interface App {
  readonly health: HealthModule.ElectronDaemonHealth;
  readonly owner: typeof OwnerModule;
  host(): Promise<Host>;
  open(clientInstanceId: string): Promise<Session>;
  quit(): Promise<void>;
}
type Session = ElectronDaemonSession<ElectronDaemonClient>;

interface OtherCopy {
  readonly pid: number | undefined;
  claim(): Promise<unknown>;
  hold(): Promise<OtherClient>;
  exit(): Promise<void>;
}

async function eventually(
  check: () => boolean | Promise<boolean>,
  what: string,
  limitMs = 20_000,
): Promise<void> {
  const deadline = performance.now() + limitMs;
  while (!(await check())) {
    if (performance.now() > deadline)
      throw new Error(`Timed out waiting for ${what}.`);
    await delay(25);
  }
}

export function registerTakeOverRunningServiceSuite(): void {
  posix('taking over a background service that is already running', () => {
    const inherited = {
      data: process.env.CANOPY_DATA_DIR,
      secure: process.env.CANOPY_SECURE_DATA_DIR,
    };
    let root: string;
    let dataRoot: string;
    let daemon: RunningCanopyDaemon | undefined;
    let answerRunningCall = (): void => undefined;
    let runningCallStarted: Promise<void>;
    const apps: App[] = [];
    const children: ChildProcess[] = [];
    const clients: { close(): Promise<void> }[] = [];
    const processAnswers = new Map<
      number,
      () => Promise<{ startIdentity: string }>
    >();

    const start = async (
      options: Partial<StartCanopyDaemonOptions>,
    ): Promise<void> => {
      let started = (): void => undefined;
      runningCallStarted = new Promise((resolve) => {
        started = resolve;
      });
      const answered = new Promise<void>((resolve) => {
        answerRunningCall = resolve;
      });
      const { startCanopyDaemon }: typeof DaemonModule =
        await import('../../../../../core-daemon/src/daemon');
      const { createDaemonW5Host }: typeof W5HostModule =
        await import('../../../../../core-daemon/src/w5-host');
      const {
        unavailableDaemonAgentHostService,
      }: typeof AgentHostHealthModule =
        await import('../../../../../core-daemon/src/agent-host-health');
      daemon = await startCanopyDaemon({
        dataRoot,
        runtimeMode: 'dev',
        buildVersion: getDesktopInstrumentationConfig().appVersion ?? 'test',
        brandId: 'canopy',
        secureDataRoot: join(root, 'secure'),
        coworkManagedDirName: '.canopy',
        environment: { ...process.env, HOME: root },
        socketPeerAddon: socketPeerAddon(),
        platformFor: (platform) => ({
          ...platform,
          supervision: {
            ...platform.supervision,
            inspectProcess: (
              request,
            ): ReturnType<typeof platform.supervision.inspectProcess> => {
              const answer = processAnswers.get(request.pid);
              if (!answer) return platform.supervision.inspectProcess(request);
              return answer().then(
                ({ startIdentity }) => ({ state: 'running', startIdentity }),
                () => ({ state: 'unverifiable', reason: 'not readable' }),
              );
            },
          },
        }),
        w5Host: true,
        createW5Host: (host) =>
          createDaemonW5Host({ ...host, workerEntry: daemonWorkerEntry() }),
        createAgentHost: () => ({
          service: unavailableDaemonAgentHostService('not_composed'),
          modules: [
            {
              name: 'core.test.running-call',
              plane: 'core',
              definitions: {
                queries: {
                  'core.chat.locate':
                    CORE_QUERY_DEFINITIONS['core.chat.locate'],
                },
                instructions: {},
                streams: {},
              },
              handlers: {
                queries: {
                  'core.chat.locate': async (): Promise<object> => {
                    started();
                    await answered;
                    return { worktreeId: 'found', archivedInWorktreeId: null };
                  },
                },
                instructions: {},
                streams: {},
              },
            },
          ],
        }),
        ...options,
      });
    };

    const startedByCommandLine = async (): Promise<void> => {
      await mkdir(join(dataRoot, 'runtime'), { mode: 0o700 });
      const held = await createCanopyStartupClaimPort({
        dataRoot,
        owner: { pid: process.pid, startIdentity: 'command-line' },
        inspectProcess: () =>
          Promise.resolve({ kind: 'alive', startIdentity: 'command-line' }),
      }).tryAcquire();
      if (held.kind !== 'acquired') throw new Error(held.kind);
      await start({ claimHandle: held.handle });
    };

    const openApp = async ({ cloudAccount = true } = {}): Promise<App> => {
      if (cloudAccount) await import('../daemon-cloud-account-cutover');
      const access: typeof AccessModule =
        await import('../electron-daemon-access');
      const healthModule: typeof HealthModule =
        await import('../electron-daemon-health');
      const owner: typeof OwnerModule =
        await import('../electron-daemon-owner');
      const held = new AbortController();
      const app: App = {
        health: healthModule.getElectronDaemonHealth(),
        owner,
        host: () => access.getElectronDaemonHost(),
        open: async (clientInstanceId) => {
          const { authorityId } = await access.getElectronDaemonHost();
          return access.getElectronDaemonConnections().get(
            {
              principalId: 'local-desktop-user',
              clientInstanceId,
              authorityId,
              interfaceKind: 'desktop',
              grants: [],
            },
            held.signal,
          );
        },
        quit: async () => {
          held.abort();
          owner.beginDaemonOwnerQuit();
          await owner.disposeDaemonPipelineOwner().catch(() => undefined);
          await access.disposeElectronDaemonConnections();
        },
      };
      apps.push(app);
      return app;
    };

    const connectTo = async (
      path: string,
      ownerProof?: (connectionId: string) => string,
    ): Promise<OtherClient> => {
      if (!daemon) throw new Error('No service is running.');
      const client = await connectCanopyClient({
        endpoint: {
          kind: 'socket',
          path,
          auth: {
            secret: await readFile(daemon.descriptor.tokenRef, 'utf8'),
            dataRootHash: createHash('sha256').update(dataRoot).digest('hex'),
          },
        },
        clientName: 'another-copy',
        clientVersion: '0',
        definitions: DEFINITIONS,
        ...(ownerProof && { ownerProof }),
      });
      clients.push(client);
      return client;
    };

    const openOtherCopy = async (): Promise<OtherCopy> => {
      if (!daemon) throw new Error('No service is running.');
      const { endpoint } = daemon.descriptor;
      const path = join(root, 'other.sock');
      const child = spawn(
        process.execPath,
        ['-e', RELAY, path, endpoint.path],
        {
          stdio: ['ignore', 'pipe', 'ignore'],
        },
      );
      children.push(child);
      await once(child.stdout, 'data');
      const secret = randomBytes(32);
      const dataRootHash = createHash('sha256').update(dataRoot).digest('hex');
      return {
        pid: child.pid,
        claim: async () =>
          (await connectTo(path)).instruction('core.runtime.claimOwner', {
            secret: secret.toString('hex'),
          }),
        hold: () =>
          connectTo(path, (id) =>
            createCanopyOwnerProof(secret, id, dataRootHash),
          ),
        exit: async () => {
          const exited = once(child, 'exit');
          child.kill('SIGKILL');
          await exited;
        },
      };
    };

    const isProven = (session: Session): boolean => {
      try {
        return session.client.manifest.has('operations', PROVEN_DESKTOP_ONLY);
      } catch {
        return false;
      }
    };

    const ownership = async (session: Session): Promise<unknown> => {
      const { checks } = await session.client.query(
        'core.runtime.health.get',
        {},
      );
      return checks.find(({ name }) => name === 'core.daemon.lifetime')
        ?.details;
    };

    const watchOwner = async (): Promise<() => Promise<unknown>> => {
      if (!daemon) throw new Error('No service is running.');
      const client = await connectTo(daemon.descriptor.endpoint.path);
      return async () => {
        const { checks } = await client.query('core.runtime.health.get', {});
        return checks.find(({ name }) => name === 'core.daemon.lifetime')
          ?.details;
      };
    };

    const isOwner = async (
      read: () => Promise<unknown>,
      expected: { readonly owner: string; readonly ownerGeneration: number },
    ): Promise<boolean> => {
      const details = await read();
      return (
        isRecord(details) &&
        details.owner === expected.owner &&
        details.ownerGeneration === expected.ownerGeneration
      );
    };

    const refusedBy = async (app: App, other: OtherCopy): Promise<void> => {
      await other.claim();
      const theirs = await other.hold();
      await app.open('electron-main:memory-reads');
      await eventually(
        () => app.health.getStatus().ownerRefusal === 'another_app',
        'the reason to show',
      );
      await theirs.close();
    };

    const replaceFor = async (
      app: App,
      pid: number | undefined,
      answer: () => Promise<{ startIdentity: string }>,
    ): Promise<void> => {
      if (pid !== undefined) processAnswers.set(pid, answer);
      const { supervisor } = (await app.host()).launch.ports;
      const inspect = supervisor.inspectProcess.bind(supervisor);
      jest
        .spyOn(supervisor, 'inspectProcess')
        .mockImplementation((asked, signal) =>
          asked === pid ? answer() : inspect(asked, signal),
        );
    };

    beforeEach(async () => {
      jest.resetModules();
      root = await realpath(await mkdtemp(join(tmpdir(), 'tk-')));
      dataRoot = join(root, 'data');
      await mkdir(dataRoot, { mode: 0o700 });
      process.env.CANOPY_DATA_DIR = dataRoot;
      process.env.CANOPY_SECURE_DATA_DIR = join(root, 'secure');
    });

    afterEach(async () => {
      answerRunningCall();
      processAnswers.clear();
      for (const app of apps.splice(0)) await app.quit();
      for (const client of clients.splice(0))
        await client.close().catch(() => undefined);
      for (const child of children.splice(0)) child.kill('SIGKILL');
      await daemon?.stop('test');
      daemon = undefined;
      jest.restoreAllMocks();
      if (inherited.data === undefined) delete process.env.CANOPY_DATA_DIR;
      else process.env.CANOPY_DATA_DIR = inherited.data;
      if (inherited.secure === undefined)
        delete process.env.CANOPY_SECURE_DATA_DIR;
      else process.env.CANOPY_SECURE_DATA_DIR = inherited.secure;
      await rm(root, { recursive: true, force: true });
    }, 120_000);

    it.each([
      ['the command-line tool started', startedByCommandLine],
      [
        'an app that has since quit left running',
        (): Promise<void> =>
          start({
            ownerSecret: randomBytes(32),
            ownerProcess: {
              pid: spawnSync(process.execPath, ['-e', '']).pid,
              startIdentity: 'an-app-that-quit',
            },
          }),
      ],
      [
        'the system runs as an installed service',
        (): Promise<void> => start({ lifetime: 'service' }),
      ],
    ])(
      'opens its first connections as the owner of a service %s',
      async (_origin, startService) => {
        await startService();
        const app = await openApp();
        const sessions = await Promise.all([
          app.open('electron-main:memory-reads'),
          app.open('electron-main:bots'),
          app.open('electron-main:deferred-tools'),
        ]);
        expect(sessions.map(isProven)).toEqual([true, true, true]);
        await expect(ownership(sessions[0])).resolves.toMatchObject({
          owner: 'held',
          ownerGeneration: 1,
        });
        expect(app.health.getStatus()).not.toHaveProperty('ownerRefusal');
      },
      120_000,
    );

    it('leaves another open copy in charge and says so, then takes over once that copy is gone without cutting off a running call', async () => {
      await startedByCommandLine();
      const other = await openOtherCopy();
      await expect(other.claim()).resolves.toEqual({ ownerGeneration: 1 });
      const theirs = await other.hold();

      const app = await openApp();
      const session = await app.open('electron-main:memory-reads');
      expect(isProven(session)).toBe(false);
      await eventually(
        () => app.health.getStatus().ownerRefusal === 'another_app',
        'the reason to show',
      );
      expect(theirs.signal.aborted).toBe(false);
      await expect(ownership(session)).resolves.toMatchObject({
        owner: 'held',
        ownerGeneration: 1,
      });

      const running = session.client.query('core.chat.locate', {
        scope: { workspaceId: 'workspace' },
        chatId: 'chat',
      });
      await runningCallStarted;
      await other.exit();
      const watcher = await app.open('electron-main:bots');
      await eventually(() => isProven(watcher), 'the takeover');
      expect(app.health.getStatus()).not.toHaveProperty('ownerRefusal');
      await expect(ownership(watcher)).resolves.toMatchObject({
        owner: 'held',
        ownerGeneration: 2,
      });
      expect(isProven(session)).toBe(false);
      answerRunningCall();
      await expect(running).resolves.toEqual({
        worktreeId: 'found',
        archivedInWorktreeId: null,
      });
      await eventually(() => isProven(session), 'the proven connection');
      expect(session.signal.aborted).toBe(false);
    }, 120_000);

    it('takes nothing from another copy that still runs but has gone silent, however often the app reconnects, until that copy exits', async () => {
      await startedByCommandLine();
      const other = await openOtherCopy();
      await other.claim();
      const theirs = await other.hold();
      const app = await openApp({ cloudAccount: false });
      const session = await app.open('electron-main:memory-reads');
      await eventually(
        () => app.health.getStatus().ownerRefusal === 'another_app',
        'the reason to show',
      );

      await theirs.close();
      const lapsed = { owner: 'vacant', ownerGeneration: 1 };
      await eventually(
        async () =>
          JSON.stringify(await ownership(session)).includes('"vacant"'),
        'the lease to lapse',
      );
      await expect(ownership(session)).resolves.toMatchObject(lapsed);
      const now = performance.now.bind(performance);
      jest.spyOn(performance, 'now').mockImplementation(() => now() + 70_000);
      const reconnected = await app.open('electron-main:bots');
      expect(isProven(reconnected)).toBe(false);
      await delay(3_000);
      await expect(ownership(reconnected)).resolves.toMatchObject(lapsed);
      expect(app.health.getStatus().ownerRefusal).toBe('another_app');

      await other.exit();
      await eventually(
        () => isProven(session) && isProven(reconnected),
        'the takeover',
      );
      await expect(ownership(session)).resolves.toMatchObject({
        owner: 'held',
        ownerGeneration: 2,
      });
    }, 120_000);

    const askForOwnerSession = ({ owner }: App): Promise<unknown> =>
      owner.getDaemonOwnerSession({ reprobe: true });

    it.each([
      {
        claim: 'a route that asks for the owner session',
        cloudAccount: false,
        lose: refusedBy,
        ask: askForOwnerSession,
        generation: 1,
      },
      {
        claim: 'the cloud account of a new session',
        cloudAccount: true,
        lose: refusedBy,
        ask: (app: App): Promise<unknown> => app.open('electron-main:bots'),
        generation: 1,
      },
      {
        claim: 'an app that owned the service before that copy',
        cloudAccount: false,
        lose: async (app: App, other: OtherCopy): Promise<void> => {
          const mine = await app.owner.getDaemonOwnerSession({ reprobe: true });
          const owner = await watchOwner();
          let theirs: OtherClient | undefined;
          await app.owner.withDaemonOwnerLeaseReleased(
            mine.client.identity,
            async () => {
              await eventually(
                () => isOwner(owner, { owner: 'vacant', ownerGeneration: 1 }),
                'its own lease to lapse',
                40_000,
              );
              await other.claim();
              theirs = await other.hold();
            },
          );
          const asked = performance.now();
          await expect(askForOwnerSession(app)).rejects.toBeInstanceOf(Error);
          expect(app.owner.otherDaemonOwner(asked)).toMatchObject({
            pid: other.pid,
          });
          await theirs?.close();
        },
        ask: askForOwnerSession,
        generation: 2,
      },
    ])(
      'sends no claim for $claim while the copy that refused it runs, and claims once it has exited',
      async ({ cloudAccount, lose, ask, generation }) => {
        await startedByCommandLine();
        const other = await openOtherCopy();
        const owner = await watchOwner();
        const app = await openApp({ cloudAccount });
        await lose(app, other);
        const lapsed = { owner: 'vacant', ownerGeneration: generation };
        await eventually(
          () => isOwner(owner, lapsed),
          'the lease to lapse',
          40_000,
        );

        const answer = await ask(app).catch((error: unknown) => error);
        await delay(3_000);
        await expect(owner()).resolves.toMatchObject(lapsed);
        if (ask === askForOwnerSession)
          expect(answer).toMatchObject({
            payload: { message: OWNER_STILL_RUNNING_MESSAGE },
          });
        if (lose === refusedBy)
          expect(app.health.getStatus().ownerRefusal).toBe('another_app');

        await other.exit();
        if (lose !== refusedBy) await ask(app);
        await eventually(
          () =>
            isOwner(owner, { owner: 'held', ownerGeneration: generation + 1 }),
          'the takeover',
          10_000,
        );
      },
      180_000,
    );

    it('leaves the service to another copy that still runs but had gone silent before this app opened, until that copy exits', async () => {
      await startedByCommandLine();
      const other = await openOtherCopy();
      const owner = await watchOwner();
      await other.claim();
      await (await other.hold()).close();
      const lapsed = { owner: 'vacant', ownerGeneration: 1 };
      await eventually(() => isOwner(owner, lapsed), 'the lease to lapse');

      const app = await openApp({ cloudAccount: false });
      const session = await app.open('electron-main:memory-reads');
      await delay(3_000);
      expect(isProven(session)).toBe(false);
      await expect(owner()).resolves.toMatchObject({ ownerGeneration: 1 });
      expect(app.health.getStatus().ownerRefusal).toBe('another_app');

      await other.exit();
      await eventually(
        () => isOwner(owner, { owner: 'held', ownerGeneration: 2 }),
        'the takeover',
        10_000,
      );
    }, 120_000);

    it.each([
      {
        before: 'still runs',
        exitsFirst: false,
        vacant: { owner: 'vacant', ownerGeneration: 0 },
      },
      { before: 'has exited', exitsFirst: true, vacant: undefined },
    ])(
      'after a restart of the service, whose last owner $before, claims only once that copy is gone',
      async ({ exitsFirst, vacant }) => {
        await start({ lifetime: 'service' });
        const other = await openOtherCopy();
        await other.claim();
        await (await other.hold()).close();
        for (const client of clients.splice(0)) await client.close();
        await daemon?.stop('test');
        if (exitsFirst) await other.exit();
        await start({ lifetime: 'service' });
        const owner = await watchOwner();

        const app = await openApp({ cloudAccount: false });
        const session = await app.open('electron-main:memory-reads');
        if (vacant) {
          await delay(3_000);
          expect(isProven(session)).toBe(false);
          await expect(owner()).resolves.toMatchObject(vacant);
          expect(app.health.getStatus().ownerRefusal).toBe('another_app');
          await other.exit();
        } else expect(isProven(session)).toBe(true);
        await eventually(
          () => isOwner(owner, { owner: 'held', ownerGeneration: 1 }),
          'the takeover',
          10_000,
        );
        await eventually(() => isProven(session), 'the proven connection');
        expect(app.health.getStatus()).not.toHaveProperty('ownerRefusal');
      },
      120_000,
    );

    it('asks an older service for nothing new, and claims from it as before', async () => {
      await startedByCommandLine();
      const other = await openOtherCopy();
      const owner = await watchOwner();
      await other.claim();
      await (await other.hold()).close();
      const lapsed = { owner: 'vacant', ownerGeneration: 1 };
      await eventually(() => isOwner(owner, lapsed), 'the lease to lapse');

      const app = await openApp({ cloudAccount: false });
      const host = await app.host();
      const { connectClaim } = host.owner;
      if (!connectClaim) throw new Error('This app cannot claim.');
      const sent: string[][] = [];
      const connectToOlder = async (
        ...args: Parameters<typeof connectClaim>
      ): Promise<object> => {
        const client = await connectClaim(...args);
        const send = client.instruction.bind(client);
        const instruction = (
          ...call: Parameters<typeof send>
        ): Promise<unknown> => {
          sent.push(Object.keys(call[1]));
          return send(...call);
        };
        return {
          identity: client.identity,
          manifest: {
            has: (kind: 'operations', name: string): boolean =>
              client.manifest.has(kind, name),
            schemaRevisions: new Map<string, number>(),
          },
          signal: client.signal,
          close: (): Promise<void> => client.close(),
          instruction,
        };
      };
      Object.assign(host.owner, { connectClaim: connectToOlder });
      const session = await app.open('electron-main:memory-reads');
      expect(sent).toEqual([['secret']]);
      expect(isProven(session)).toBe(true);
      await expect(owner()).resolves.toMatchObject({
        owner: 'held',
        ownerGeneration: 2,
      });
    }, 120_000);

    it('takes no ownership of a service another build left running, and opens the owner session by itself once this build has its own', async () => {
      await start({ lifetime: 'service', buildVersion: '0.0.0-older' });
      const older = await watchOwner();
      const app = await openApp({ cloudAccount: false });
      await expect(
        app.owner.getDaemonOwnerSession({ reprobe: true }),
      ).rejects.toMatchObject({
        message: 'The running core is another build of this app.',
      });
      await expect(older()).resolves.toMatchObject({
        owner: 'vacant',
        ownerGeneration: 0,
      });

      const connect = jest.spyOn((await app.host()).owner, 'connect');
      await daemon?.stop('test');
      await start({ lifetime: 'service' });
      const owner = await watchOwner();
      expect(connect).not.toHaveBeenCalled();
      await app.open('electron-main:bots');
      await eventually(
        () => connect.mock.calls.length > 0,
        'the owner session to open',
      );
      await expect(connect.mock.results[0]?.value).resolves.toBeDefined();
      await expect(owner()).resolves.toMatchObject({
        owner: 'held',
        ownerGeneration: 1,
      });
    }, 120_000);

    it('claims once another program has the process id of the copy that refused it', async () => {
      await startedByCommandLine();
      const other = await openOtherCopy();
      const owner = await watchOwner();
      const app = await openApp({ cloudAccount: false });
      await refusedBy(app, other);
      const lapsed = { owner: 'vacant', ownerGeneration: 1 };
      await eventually(() => isOwner(owner, lapsed), 'the lease to lapse');
      await delay(6_000);
      await expect(owner()).resolves.toMatchObject(lapsed);

      await replaceFor(app, other.pid, () =>
        Promise.resolve({ startIdentity: 'another-program' }),
      );
      await eventually(
        () => isOwner(owner, { owner: 'held', ownerGeneration: 2 }),
        'the takeover',
        10_000,
      );
      expect(app.health.getStatus()).not.toHaveProperty('ownerRefusal');
    }, 120_000);

    it('asks the service again after a minute in which the other copy could not be checked, and no sooner', async () => {
      const now = performance.now.bind(performance);
      let ahead = 0;
      jest.spyOn(performance, 'now').mockImplementation(() => now() + ahead);
      await startedByCommandLine();
      const other = await openOtherCopy();
      const owner = await watchOwner();
      const app = await openApp({ cloudAccount: false });
      await other.claim();
      await replaceFor(app, other.pid, () =>
        Promise.reject(new Error('The process could not be checked.')),
      );
      const theirs = await other.hold();
      const session = await app.open('electron-main:memory-reads');
      await eventually(
        () => app.health.getStatus().ownerRefusal === 'another_app',
        'the reason to show',
      );

      ahead += 61_000;
      await expect(askForOwnerSession(app)).rejects.toMatchObject({
        payload: { message: OWNER_STILL_RUNNING_MESSAGE },
      });
      await expect(owner()).resolves.toMatchObject({
        owner: 'held',
        ownerGeneration: 1,
      });
      expect(theirs.signal.aborted).toBe(false);

      await theirs.close();
      const lapsed = { owner: 'vacant', ownerGeneration: 1 };
      await eventually(() => isOwner(owner, lapsed), 'the lease to lapse');
      await expect(askForOwnerSession(app)).rejects.toMatchObject({
        payload: { message: OWNER_STILL_RUNNING_MESSAGE },
      });
      await delay(6_000);
      await expect(owner()).resolves.toMatchObject(lapsed);

      ahead += 61_000;
      await eventually(
        () => isOwner(owner, { owner: 'held', ownerGeneration: 2 }),
        'the takeover',
        10_000,
      );
      await eventually(() => isProven(session), 'the proven connection');
    }, 180_000);

    it('claims its own service again after it lost the secret', async () => {
      await startedByCommandLine();
      const owner = await watchOwner();
      const before = await openApp({ cloudAccount: false });
      await askForOwnerSession(before);
      await expect(owner()).resolves.toMatchObject({ ownerGeneration: 1 });
      await before.quit();
      apps.splice(apps.indexOf(before), 1);

      jest.resetModules();
      const app = await openApp({ cloudAccount: false });
      await askForOwnerSession(app);
      await expect(owner()).resolves.toMatchObject({
        owner: 'held',
        ownerGeneration: 2,
      });
    }, 120_000);

    it('proves a connection that is still opening when the claim comes through after the wait', async () => {
      await startedByCommandLine();
      const app = await openApp({ cloudAccount: false });
      const host = await app.host();
      const { connect } = host;
      const { claim } = host.owner;
      if (!claim) throw new Error('This app cannot claim.');
      let allowClaim = (): void => undefined;
      const claimAllowed = new Promise<void>((resolve) => {
        allowClaim = resolve;
      });
      Object.assign(host.owner, {
        claim: async (...args: Parameters<typeof claim>): Promise<void> => {
          await claimAllowed;
          await claim(...args);
        },
      });
      const waited = await app.open('electron-main:terminals');
      expect(isProven(waited)).toBe(false);

      let finishOpening = (): void => undefined;
      const mayOpen = new Promise<void>((resolve) => {
        finishOpening = resolve;
      });
      let dialled = false;
      Object.assign(host, {
        connect: async (
          ...args: Parameters<typeof connect>
        ): Promise<ElectronDaemonClient> => {
          const client = await connect(...args);
          dialled = true;
          await mayOpen;
          return client;
        },
      });
      const opening = app.open('electron-main:memory-reads');
      await eventually(() => dialled, 'the second connection');
      await delay(1_000);
      allowClaim();
      await eventually(() => app.owner.daemonOwnerClaims() === 1, 'the claim');
      finishOpening();
      const session = await opening;
      await eventually(() => isProven(session), 'the proven connection', 8_000);
    }, 120_000);

    const claimsOfAnAppRefused = async (
      claimed: (listener: () => void) => void,
      ownerSession: () => Promise<never>,
      reconnectUnproven: () => void,
    ): Promise<{
      readonly client: ElectronDaemonClient;
      readonly open: (
        attach: () => Promise<ElectronDaemonClient>,
      ) => Promise<ElectronDaemonClient>;
      readonly stop: () => void;
    }> => {
      await startedByCommandLine();
      const other = await openOtherCopy();
      await other.claim();
      await other.hold();
      const app = await openApp({ cloudAccount: false });
      const { client } = await app.open('electron-main:memory-reads');
      const { createSessionOwnerClaims }: typeof SessionClaimsModule =
        await import('../session-owner-claims');
      const claims = createSessionOwnerClaims({
        owner: () =>
          Promise.resolve({
            ...app.owner,
            getDaemonOwnerSession: ownerSession,
            onDaemonOwnerClaimed: (listener: () => void) => {
              claimed(listener);
              return (): void => undefined;
            },
          }),
        claimedHere: () => Promise.resolve(false),
        reconnectUnproven,
        show: () => undefined,
      });
      return {
        client,
        open: (attach) =>
          claims.beforeSession(attach)(
            new AbortController().signal,
            () => undefined,
            () => undefined,
            () => Promise.resolve(),
            () => undefined,
          ),
        stop: () => claims.stop(),
      };
    };

    it('reconnects a connection that gave up waiting in the same moment the claim came through', async () => {
      let claimed = (): void => undefined;
      let hasLease = false;
      const leasedWhenReconnected: boolean[] = [];
      const { client, open, stop } = await claimsOfAnAppRefused(
        (listener) => {
          claimed = listener;
        },
        () => new Promise<never>(() => undefined),
        () => void leasedWhenReconnected.push(hasLease),
      );
      await expect(open(() => Promise.resolve(client))).resolves.toBe(client);
      claimed();
      await Promise.resolve();
      hasLease = true;
      await eventually(
        () => leasedWhenReconnected.length > 0,
        'the reconnect',
        2_000,
      );
      expect(leasedWhenReconnected).toEqual([true]);
      stop();
    }, 120_000);

    it('dials again for a connection that was opening when another part of the app claimed after the first claim was refused', async () => {
      let claimed = (): void => undefined;
      let dials = 0;
      const { client, open, stop } = await claimsOfAnAppRefused(
        (listener) => {
          claimed = listener;
        },
        () => Promise.reject(new Error(OWNER_STILL_RUNNING_MESSAGE)),
        () => undefined,
      );
      const dial = (): Promise<ElectronDaemonClient> => {
        dials += 1;
        if (dials === 2) claimed();
        return Promise.resolve(client);
      };
      await open(dial);
      expect(dials).toBe(1);
      await open(dial);
      expect(dials).toBe(3);
      stop();
    }, 120_000);

    it('gives the service to exactly one of two copies that claim it at once', async () => {
      await startedByCommandLine();
      const app = await openApp();
      const other = await openOtherCopy();
      const [session, theirs] = await Promise.all([
        app.open('electron-main:memory-reads'),
        other.claim().then(
          () => 'claimed',
          (error: unknown) => error,
        ),
      ]);
      if (theirs !== 'claimed')
        expect(theirs).toMatchObject({
          payload: { code: CORE_RUNTIME_CLAIM_OWNER_CODES.ownerAlive },
        });
      expect(isProven(session)).toBe(theirs !== 'claimed');
      await expect(ownership(session)).resolves.toMatchObject({
        ownerGeneration: 1,
      });
    }, 120_000);

    it('says why it cannot take over a service whose starter cannot be checked, and still reads from it', async () => {
      await start({ ownerSecret: randomBytes(32) });
      const app = await openApp();
      const session = await app.open('electron-main:memory-reads');
      expect(isProven(session)).toBe(false);
      expect(app.health.getStatus()).toMatchObject({
        state: 'ok',
        ownerRefusal: 'not_offered',
      });
      await expect(ownership(session)).resolves.toMatchObject({
        owner: 'none',
        ownerGeneration: 0,
      });
    }, 120_000);
  });

  describe('a claim that asks to wait for the owner to exit', () => {
    const OWNER = { pid: 4100, startIdentity: 'owner' };
    const CLAIMANT = 4200;
    const handovers: CanopyOwnerHandover[] = [];
    let ownerState: CanopyOwnerProcessState | Error;
    let at: number;

    const running = (startIdentity: string): CanopyOwnerProcessState => ({
      state: 'running',
      startIdentity,
    });
    const readOwner = (): Promise<CanopyOwnerProcessState> =>
      ownerState instanceof Error
        ? Promise.reject(ownerState)
        : Promise.resolve(ownerState);

    const create = (lastOwner?: CanopyOwnerProcess): CanopyOwnerHandover => {
      const handover = createCanopyOwnerHandover({
        vacant: true,
        ...(lastOwner && { lastOwner }),
        dataRootHash: 'e'.repeat(64),
        uid: 501,
        inspectProcess: (pid) =>
          pid === OWNER.pid
            ? readOwner()
            : Promise.resolve(running(`start-${pid}`)),
        now: () => at,
      });
      handovers.push(handover);
      return handover;
    };

    const claim = (
      handover: CanopyOwnerHandover,
      pid: number,
      refuseWhileOwnerRuns?: unknown,
    ): Promise<unknown> =>
      handover
        .claim({
          peer: { uid: 501, pid },
          secret: randomBytes(32).toString('hex'),
          ...(refuseWhileOwnerRuns !== undefined && { refuseWhileOwnerRuns }),
        })
        .then(
          ({ ownerGeneration }) => ownerGeneration,
          (error: unknown) => error,
        );

    const silent = async (): Promise<CanopyOwnerHandover> => {
      const handover = create();
      await expect(claim(handover, OWNER.pid)).resolves.toBe(1);
      handover.ownerConnected()();
      at += CANOPY_OWNER_LEASE_GRACE_MS * 2;
      expect(handover.state()).toEqual({ owner: 'vacant', ownerGeneration: 1 });
      return handover;
    };
    const restarted = (): Promise<CanopyOwnerHandover> =>
      Promise.resolve(create(OWNER));

    const refused = {
      payload: {
        code: CORE_RUNTIME_CLAIM_OWNER_CODES.ownerAlive,
        details: { ownerPid: OWNER.pid },
      },
    };

    beforeEach(() => {
      at = 0;
      ownerState = running(OWNER.startIdentity);
    });

    afterEach(() => {
      for (const handover of handovers.splice(0)) handover.dispose();
    });

    describe.each([
      ['whose lease has lapsed', silent, 2],
      ['from before a restart', restarted, 1],
    ] as const)('for an owner %s', (_owner, arrange, next) => {
      it('is refused while the owner runs, and changes nothing', async () => {
        const handover = await arrange();
        const before = handover.state();
        await expect(claim(handover, CLAIMANT, true)).resolves.toMatchObject(
          refused,
        );
        expect(handover.state()).toEqual(before);
        ownerState = { state: 'absent' };
        await expect(claim(handover, CLAIMANT, true)).resolves.toBe(next);
      });

      it.each([
        ['has exited', { state: 'absent' }],
        ['left its id to another program', running('another-program')],
        ['cannot be read', { state: 'unknown' }],
        ['fails to be read', new Error('No answer.')],
      ] as const)(
        'replaces an owner whose process %s',
        async (_state, state) => {
          const handover = await arrange();
          ownerState = state;
          await expect(claim(handover, CLAIMANT, true)).resolves.toBe(next);
        },
      );

      it('is granted to the process of the owner itself', async () => {
        await expect(claim(await arrange(), OWNER.pid, true)).resolves.toBe(
          next,
        );
      });

      it.each([[undefined], [false]])(
        'replaces a running owner when the claim asks %s',
        async (asks) => {
          await expect(claim(await arrange(), CLAIMANT, asks)).resolves.toBe(
            next,
          );
        },
      );
    });

    it('is granted when no owner is known', async () => {
      await expect(claim(create(), CLAIMANT, true)).resolves.toBe(1);
    });

    it('is refused as invalid when it asks with anything but true or false', async () => {
      const handover = await silent();
      await expect(claim(handover, CLAIMANT, 'yes')).resolves.toMatchObject({
        payload: { code: CORE_RUNTIME_CLAIM_OWNER_CODES.invalidState },
      });
      expect(handover.state()).toEqual({ owner: 'vacant', ownerGeneration: 1 });
    });
  });
}
