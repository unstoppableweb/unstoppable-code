/**
 * CAN-9909 (Option A) golden: the seven `copilot-connection:*` channels on
 * core-daemon, with the Copilot vault pilot off.
 *
 * A real core-daemon and a real proven-peer socket; the production IPC
 * handlers (`ipc/copilot-connection.ts`), the production route
 * (`copilot/daemon-copilot-connection-route.ts`) and the production
 * credential proxy (`copilot/connection.ts`). Only Electron, the IPC
 * registry, main's shared session pool (replaced by the one peer client) and
 * the legacy backend's GitHub and runtime steps are stand-ins. No vault
 * selection is stored, so the proxy picks the legacy backend: the pilot is
 * off and `COPILOT_SEALED_IMPORT_SWITCH` is untouched.
 */
import type * as AccessModule from '../daemon-copilot-connection-access';
import type * as RouteModule from '../daemon-copilot-connection-route';
import type * as IpcModule from '../../ipc/copilot-connection';
import type { ElectronDaemonClient } from '../../canopy-runtime/electron-daemon-host';
import type { CopilotConnectionStatus } from '@canopy/desktop-shared/types';
import { EventEmitter } from 'node:events';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

type Handler = (event: unknown, ...args: unknown[]) => Promise<unknown>;
/** Sees each route call; `send` makes it on the real peer session. */
type Intercept = <T>(operation: string, send: () => Promise<T>) => Promise<T>;

const ADMIT = 'worker.agent.copilotConnection.admit';
const SETTLE = 'worker.agent.copilotConnection.settle';
const CANCEL = 'worker.agent.copilotConnection.cancel';

const CHANNELS = {
  status: 'copilot-connection:status',
  models: 'copilot-connection:models',
  account: 'copilot-connection:account',
  connect: 'copilot-connection:connect',
  changeAccount: 'copilot-connection:change-account',
  cancel: 'copilot-connection:cancel',
  disconnect: 'copilot-connection:disconnect',
} as const;

const ACCOUNT = { login: 'octo', name: 'Octo Cat' };
/** The refusal main's session pool answers for a lost or timed-out call. */
async function lostReply(): Promise<never> {
  const { CanopyClientError } = await import('@canopy/core-client');
  throw new CanopyClientError({
    kind: 'unavailable',
    message: 'The background service is unreachable.',
    retry: { kind: 'same_request', delayMs: 1_000 },
  });
}

/** Polls `check` until it passes or 5 s pass. */
async function eventually(check: () => Promise<void>): Promise<void> {
  const deadline = Date.now() + 5_000;
  for (;;) {
    try {
      await check();
      return;
    } catch (error) {
      if (Date.now() > deadline) throw error;
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
  }
}

const CONNECTED: CopilotConnectionStatus = {
  supported: true,
  installed: true,
  enabled: true,
  version: '1.0.0',
  phase: 'connected',
  account: ACCOUNT as never,
};

function deferred(): { promise: Promise<void>; resolve: () => void } {
  let resolve = (): void => undefined;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

class FakeSender extends EventEmitter {
  readonly mainFrame = {};
  destroyed = false;
  constructor(readonly id: number) {
    super();
  }
  isDestroyed(): boolean {
    return this.destroyed;
  }
}

export function registerDaemonCopilotConnectionGoldenSuite(): void {
  const posix = process.platform === 'win32' ? describe.skip : describe;
  posix(
    'copilot-connection:* on core-daemon, vault pilot off (CAN-9909)',
    () => {
      let root: string;
      let stopDaemon: () => Promise<unknown>;
      let peer: {
        instruction: (name: string, params: unknown) => Promise<unknown>;
        close: () => Promise<void>;
      };
      let route: RouteModule.CopilotConnectionDaemonRoute;
      let handlers: Map<string, Handler>;
      let ipc: typeof IpcModule;
      let routeModule: typeof RouteModule;
      /** Main's route sessions over the peer, with each call intercepted. */
      let sessionsWith: (
        intercept: Intercept,
      ) => RouteModule.CopilotConnectionRouteSessions;
      const admitted: { ticket: string; action: unknown }[] = [];
      const legacy = {
        connectGate: deferred(),
        connectStarted: deferred(),
        connectCalls: [] as boolean[],
        disconnects: 0,
        modelReads: 0,
      };

      beforeAll(async () => {
        const { createHash, randomBytes, randomUUID } =
          await import('node:crypto');
        const { mkdtemp, readFile, realpath } =
          await import('node:fs/promises');
        const { connectCanopyClient } =
          await import('@canopy/core-client/node');
        const { CANOPY_RUNTIME_QUERY_DEFINITIONS } =
          await import('@canopy/core-runtime');
        const { createCanopyDesktopPeerProof } =
          await import('@canopy/core-transport');
        const {
          CORE_TRANSPORT_INSTRUCTION_DEFINITIONS,
          WORKER_AGENT_COPILOT_CONNECTION_INSTRUCTION_DEFINITIONS,
        } = await import('@canopy/protocol/canopy-core');
        const { startCanopyDaemon } =
          await import('../../../../../core-daemon/src/daemon');
        root = await realpath(await mkdtemp(join(tmpdir(), 'copilot-conn-')));
        const ownerSecret = randomBytes(32);
        const daemon = await startCanopyDaemon({
          dataRoot: root,
          runtimeMode: 'dev',
          buildVersion: 'test',
          brandId: 'canopy',
          secureDataRoot: join(root, 'secure'),
          coworkManagedDirName: '.canopy',
          environment: process.env,
          ownerSecret,
        });
        stopDaemon = (): Promise<unknown> => daemon.stop('test');
        const hash = createHash('sha256').update(root).digest('hex');
        const client = await connectCanopyClient({
          endpoint: {
            kind: 'socket',
            path: daemon.descriptor.endpoint.path,
            auth: {
              secret: await readFile(daemon.descriptor.tokenRef, 'utf8'),
              dataRootHash: hash,
            },
          },
          desktopPeerProof: (connection: string): string =>
            createCanopyDesktopPeerProof(ownerSecret, connection, hash),
          clientName: 'electron-main-copilot-golden',
          clientVersion: '0',
          definitions: {
            queries: { ...CANOPY_RUNTIME_QUERY_DEFINITIONS },
            instructions: {
              ...CORE_TRANSPORT_INSTRUCTION_DEFINITIONS,
              ...WORKER_AGENT_COPILOT_CONNECTION_INSTRUCTION_DEFINITIONS,
            },
            streams: {},
          },
        });
        // Main's route sessions hold a client lease; so does this peer.
        await client.instruction('core.client.lease.acquire', {
          clientInstanceId: `test:desktop:${randomUUID()}`,
          interfaceKind: 'desktop',
          label: 'CAN-9909 Copilot connection test',
          interactive: false,
          foreground: false,
          renewalIntervalMs: 15_000,
          _meta: { idempotencyKey: randomUUID() },
        });
        peer = client as unknown as typeof peer;
        // The peer session, recording each admission the daemon answered
        // with the action it was asked for.
        const recording = new Proxy(client, {
          get: (target, key, receiver): unknown => {
            const value: unknown = Reflect.get(target, key, receiver);
            if (key !== 'instruction' || typeof value !== 'function')
              return value;
            return async (...args: unknown[]): Promise<unknown> => {
              const reply: unknown = await Reflect.apply(value, target, args);
              const [name, params] = args;
              if (
                name === ADMIT &&
                typeof params === 'object' &&
                params !== null &&
                typeof reply === 'object' &&
                reply !== null
              )
                admitted.push({
                  ticket: String(Reflect.get(reply, 'ticket')),
                  action: Reflect.get(params, 'action'),
                });
              return reply;
            };
          },
        });
        sessionsWith = (
          intercept,
        ): RouteModule.CopilotConnectionRouteSessions => ({
          run<T>(
            operation: string,
            call: (
              session: ElectronDaemonClient,
              options: {
                readonly metadata: { readonly deadlineAt: string };
                readonly signal: AbortSignal;
              },
            ) => Promise<T>,
          ): Promise<T> {
            return intercept(operation, () =>
              call(recording, {
                metadata: {
                  deadlineAt: new Date(Date.now() + 10_000).toISOString(),
                },
                signal: AbortSignal.timeout(10_000),
              }),
            );
          },
        });

        handlers = new Map();
        jest.doMock('electron', () => ({
          BrowserWindow: { fromWebContents: (): object => ({}) },
        }));
        jest.doMock('../../ipc/register', () => ({
          registerIpcHandler: (channel: string, handler: Handler): void => {
            handlers.set(channel, handler);
          },
        }));
        jest.doMock('../../lib/web-contents-send', () => ({
          sendToWebContents: jest.fn(),
        }));
        jest.doMock('../../lib/main-process-logging', () => ({
          logMainProcessWarn: jest.fn(),
        }));
        jest.doMock('../../models/model-registry', () => ({
          broadcastModelRegistryUpdated: jest.fn(),
        }));
        jest.doMock(
          '../../remote-projection/agent-catalog-compatibility',
          () => ({
            notifyModelCatalogChanged: jest.fn(() => Promise.resolve()),
          }),
        );
        // Pilot off: no durable vault selection, so the proxy keeps legacy.
        jest.doMock('../selection-receipt', () => ({
          readCopilotSelectionPreferences: (): Promise<object> =>
            Promise.resolve({}),
        }));
        // The legacy backend's GitHub device flow and managed runtime.
        jest.doMock('../legacy-connection', () => ({
          COPILOT_SETUP_TIMEOUT_MS: 30 * 60_000,
          COPILOT_INSTALL_TIMEOUT_MS: 10 * 60_000,
          copilotConnectionStatus: (): Promise<CopilotConnectionStatus> =>
            Promise.resolve(CONNECTED),
          openManagedCopilotRuntime: (): Promise<never> =>
            Promise.reject(new Error('not in this golden')),
          connectCopilot: async (
            signal: AbortSignal,
            progress: (status: CopilotConnectionStatus) => void,
            changeAccount = false,
          ): Promise<CopilotConnectionStatus> => {
            legacy.connectCalls.push(changeAccount);
            progress({ ...CONNECTED, phase: 'authorizing', userCode: 'ABCD' });
            legacy.connectStarted.resolve();
            await Promise.race([
              legacy.connectGate.promise,
              new Promise((_resolve, reject) => {
                signal.addEventListener(
                  'abort',
                  () =>
                    reject(
                      signal.reason instanceof Error
                        ? signal.reason
                        : new Error('aborted'),
                    ),
                  {
                    once: true,
                  },
                );
              }),
            ]);
            return CONNECTED;
          },
          disconnectCopilot: (): Promise<void> => {
            legacy.disconnects += 1;
            return Promise.resolve();
          },
          listCopilotModels: (): Promise<unknown[]> => {
            legacy.modelReads += 1;
            return Promise.resolve([{ id: 'gpt-5', name: 'GPT-5' }]);
          },
          readCopilotAccountUsage: (): Promise<never> =>
            Promise.reject(new Error('not in this golden')),
          revokeCopilotRuntimes: (): Promise<void> => Promise.resolve(),
          shutdownCopilotRuntimes: (): Promise<void> => Promise.resolve(),
          recoverCopilotAtStartup: (): Promise<void> => Promise.resolve(),
          resetCopilotShutdownForTests: (): void => undefined,
        }));
        await jest.isolateModulesAsync(async () => {
          routeModule = await import('../daemon-copilot-connection-route');
          const access: typeof AccessModule =
            await import('../daemon-copilot-connection-access');
          // Main's shared session pool, narrowed to the one proven peer.
          // Every admission reply is recorded as it passes.
          route = routeModule.createCopilotConnectionDaemonRoute({
            sessions: sessionsWith((_operation, send) => send()),
          });
          access.setCopilotConnectionDaemonRouteForTests(route);
          ipc = await import('../../ipc/copilot-connection');
          ipc.registerCopilotConnectionHandlers();
        });
      }, 120_000);

      afterAll(async () => {
        const { rm } = await import('node:fs/promises');
        // The host file's later suites see none of these stand-ins.
        for (const path of [
          'electron',
          '../../ipc/register',
          '../../lib/web-contents-send',
          '../../lib/main-process-logging',
          '../../models/model-registry',
          '../../remote-projection/agent-catalog-compatibility',
          '../selection-receipt',
          '../legacy-connection',
        ])
          jest.dontMock(path);
        try {
          await peer?.close();
          await stopDaemon?.();
        } finally {
          if (root) await rm(root, { recursive: true, force: true });
        }
      });

      const invoke = (
        channel: string,
        sender: FakeSender,
        ...args: unknown[]
      ): Promise<unknown> => {
        const handler = handlers.get(channel);
        if (!handler) throw new Error(`${channel} is not registered`);
        return handler({ sender, senderFrame: sender.mainFrame }, ...args);
      };

      it('registers all seven channels', () => {
        expect([...handlers.keys()].sort()).toEqual(
          Object.values(CHANNELS).sort(),
        );
      });

      it('connects end to end through daemon admission', async () => {
        const window = new FakeSender(1);
        // Status is main's own read: the daemon admits nothing for it, so it
        // answers whether or not the daemon is reachable.
        const before = admitted.length;
        await expect(invoke(CHANNELS.status, window)).resolves.toEqual(
          CONNECTED,
        );
        expect(admitted).toHaveLength(before);
        await expect(invoke(CHANNELS.account, window)).resolves.toEqual(
          ACCOUNT,
        );
        await expect(invoke(CHANNELS.models, window)).resolves.toEqual([
          { id: 'gpt-5', name: 'GPT-5' },
        ]);

        const connecting = invoke(CHANNELS.connect, window);
        try {
          await legacy.connectStarted.promise;
          // The daemon holds the setup: another setup, or a read, is refused by
          // the daemon itself, and status still answers.
          await expect(
            peer.instruction('worker.agent.copilotConnection.admit', {
              owner: 'window:9',
              action: 'disconnect',
            }),
          ).rejects.toMatchObject({
            payload: { code: 'worker.agent.copilotConnectionBusy' },
          });
          await expect(invoke(CHANNELS.models, window)).rejects.toThrow(
            'Copilot setup is already running.',
          );
          await expect(invoke(CHANNELS.status, window)).resolves.toEqual(
            CONNECTED,
          );
        } finally {
          legacy.connectGate.resolve();
        }
        await expect(connecting).resolves.toEqual(CONNECTED);
        expect(legacy.connectCalls).toEqual([false]);

        // Settled: the daemon admits the next setup.
        await expect(invoke(CHANNELS.changeAccount, window)).resolves.toEqual(
          CONNECTED,
        );
        expect(legacy.connectCalls).toEqual([false, true]);
        await expect(
          invoke(CHANNELS.disconnect, window),
        ).resolves.toBeUndefined();
        expect(legacy.disconnects).toBe(1);
        // Nothing is left live on the daemon.
        const probe = (await peer.instruction(
          'worker.agent.copilotConnection.admit',
          { owner: 'window:9', action: 'connect' },
        )) as { ticket: string };
        await peer.instruction('worker.agent.copilotConnection.settle', {
          ticket: probe.ticket,
          outcome: 'cancelled',
        });
      });

      it("cancels a window's setup through the daemon", async () => {
        legacy.connectGate = deferred();
        legacy.connectStarted = deferred();
        const window = new FakeSender(2);
        const connecting = invoke(CHANNELS.connect, window);
        const settled = connecting.then(
          () => 'resolved',
          () => 'rejected',
        );
        await legacy.connectStarted.promise;
        await invoke(CHANNELS.cancel, new FakeSender(3));
        await expect(
          Promise.race([settled, Promise.resolve('pending')]),
        ).resolves.toBe('pending');
        await expect(invoke(CHANNELS.cancel, window)).resolves.toBeUndefined();
        await expect(settled).resolves.toBe('rejected');
        // The daemon retired it: the next setup is admitted.
        legacy.connectGate.resolve();
        await expect(
          invoke(CHANNELS.disconnect, window),
        ).resolves.toBeUndefined();
      });

      it('fails closed: main refuses a credential step the daemon did not admit', async () => {
        const { randomUUID } = await import('node:crypto');
        const work = jest.fn(() => Promise.resolve('ran'));
        // A ticket the daemon never issued.
        await expect(
          route.runAdmitted(randomUUID(), 'connect', work),
        ).rejects.toBeInstanceOf(routeModule.CopilotAttemptNotAdmittedError);
        // A ticket the daemon did issue, but to another caller than main's route.
        const foreign = (await peer.instruction(
          'worker.agent.copilotConnection.admit',
          { owner: 'window:9', action: 'disconnect' },
        )) as { ticket: string };
        await expect(
          route.runAdmitted(foreign.ticket, 'disconnect', work),
        ).rejects.toBeInstanceOf(routeModule.CopilotAttemptNotAdmittedError);
        await peer.instruction('worker.agent.copilotConnection.settle', {
          ticket: foreign.ticket,
          outcome: 'cancelled',
        });
        // A ticket main's route was issued and already ran: never again.
        const window = new FakeSender(4);
        const before = admitted.length;
        await invoke(CHANNELS.models, window);
        expect(admitted).toHaveLength(before + 1);
        expect(admitted.at(-1)?.action).toBe('models');
        const used = admitted.at(-1)?.ticket ?? '';
        await expect(
          route.runAdmitted(used, 'models', work),
        ).rejects.toBeInstanceOf(routeModule.CopilotAttemptNotAdmittedError);
        expect(work).not.toHaveBeenCalled();
      });

      it('refuses typed and runs nothing when the daemon is unreachable', async () => {
        const { CanopyClientError } = await import('@canopy/core-client');
        const offline = routeModule.createCopilotConnectionDaemonRoute({
          sessions: {
            run: () =>
              Promise.reject(
                new CanopyClientError({
                  kind: 'unavailable',
                  message: 'The background service is unreachable.',
                  retry: { kind: 'same_request', delayMs: 1_000 },
                }),
              ),
          },
        });
        const work = jest.fn(() => Promise.resolve('ran'));
        await expect(
          offline.run('window:5', 'connect', work),
        ).rejects.toMatchObject({ payload: { kind: 'unavailable' } });
        expect(work).not.toHaveBeenCalled();
        await offline.abortAll();
      });

      it("keeps main's own setup guard and cancel when the daemon forgot the setup", async () => {
        const owner = 'window:20';
        const started = deferred();
        let aborted = false;
        const first = route.run(
          owner,
          'connect',
          (signal) =>
            new Promise<string>((_resolve, reject) => {
              signal.addEventListener(
                'abort',
                () => {
                  aborted = true;
                  reject(new Error('stopped'));
                },
                { once: true },
              );
              started.resolve();
            }),
        );
        const settled = first.then(
          () => 'resolved',
          () => 'rejected',
        );
        await started.promise;
        // A restarted or newly adopted daemon no longer holds the setup.
        const reply = await peer.instruction(CANCEL, { owner });
        const listed: unknown = Reflect.get(Object(reply), 'cancelled');
        const tickets = Array.isArray(listed) ? listed.map(String) : [];
        expect(tickets).toHaveLength(1);
        for (const ticket of tickets)
          await peer.instruction(SETTLE, { ticket, outcome: 'cancelled' });

        // Main still refuses a second setup it would otherwise run...
        const work = jest.fn(() => Promise.resolve('ran'));
        await expect(
          route.run('window:21', 'disconnect', work),
        ).rejects.toThrow('Copilot setup is already running.');
        expect(work).not.toHaveBeenCalled();
        // ...and the window's cancel still stops the setup main runs, though
        // the daemon lists nothing to cancel.
        await route.cancel(owner);
        expect(aborted).toBe(true);
        await expect(settled).resolves.toBe('rejected');
      });

      it('runs nothing for a window that went away while its admission was in flight', async () => {
        const gone = new AbortController();
        const settles: unknown[] = [];
        const racing = routeModule.createCopilotConnectionDaemonRoute({
          sessions: sessionsWith(async (operation, send) => {
            const reply = await send();
            // The window navigates away before the admission reply lands.
            if (operation === ADMIT) gone.abort();
            if (operation === SETTLE) settles.push(reply);
            return reply;
          }),
        });
        const work = jest.fn(() => Promise.resolve('ran'));
        await expect(
          racing.run('window:22', 'connect', work, { stop: gone.signal }),
        ).rejects.toThrow();
        expect(work).not.toHaveBeenCalled();
        // The admitted ticket is settled, so the setup slot is free again.
        expect(settles).toEqual([{ applied: true }]);
        await racing.abortAll();
      });

      it('settles again until the daemon takes it, so a lost settle never holds setup', async () => {
        let lost = 1;
        const settles: string[] = [];
        const flaky = routeModule.createCopilotConnectionDaemonRoute({
          sessions: sessionsWith((operation, send) => {
            if (operation !== SETTLE) return send();
            settles.push(lost > 0 ? 'lost' : 'sent');
            if (lost-- > 0) return lostReply();
            return send();
          }),
        });
        await expect(
          flaky.run('window:7', 'connect', () => Promise.resolve('ran')),
        ).resolves.toBe('ran');
        // The first settle was lost; the route sends it again, and then the
        // daemon admits the next setup.
        await eventually(async () => {
          const probe = await peer.instruction(ADMIT, {
            owner: 'window:9',
            action: 'connect',
          });
          await peer.instruction(SETTLE, {
            ticket: String(Reflect.get(Object(probe), 'ticket')),
            outcome: 'cancelled',
          });
        });
        expect(settles).toEqual(['lost', 'sent']);
        await flaky.abortAll();
      });

      it('cancels the window on the daemon when an admission reply is lost', async () => {
        const orphans: string[] = [];
        const cancels: unknown[] = [];
        const lossy = routeModule.createCopilotConnectionDaemonRoute({
          sessions: sessionsWith(async (operation, send) => {
            const reply = await send();
            if (operation === ADMIT) {
              // The daemon admitted it, but main never hears back.
              orphans.push(String(Reflect.get(Object(reply), 'ticket')));
              return lostReply();
            }
            if (operation === CANCEL) cancels.push(reply);
            return reply;
          }),
        });
        const work = jest.fn(() => Promise.resolve('ran'));
        await expect(
          lossy.run('window:8', 'connect', work),
        ).rejects.toMatchObject({ payload: { kind: 'unavailable' } });
        expect(work).not.toHaveBeenCalled();
        // The orphaned setup is cancelled at once rather than holding the
        // setup slot for the whole setup window.
        await eventually(() => {
          expect(cancels).toEqual([{ cancelled: orphans }]);
          return Promise.resolve();
        });
        // It stays stopping until settled; settle it so later tests start
        // clean.
        for (const ticket of orphans)
          await peer.instruction(SETTLE, { ticket, outcome: 'cancelled' });
        await lossy.abortAll();
      });
    },
  );
}
