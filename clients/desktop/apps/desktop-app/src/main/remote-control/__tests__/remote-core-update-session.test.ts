/**
 * @jest-environment-options {"releaseFinishedTests": true}
 */
import type * as ChildProcess from 'node:child_process';
import { EventEmitter, once } from 'node:events';
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import type * as Fs from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type * as Electron from 'electron';
import { z } from 'zod';
import type * as CurrentBrand from '@canopy/brand/current';
import type * as CorePlatform from '@canopy/core-platform';
import { createCanopyDispatcher } from '@canopy/core-runtime';
import type * as AgentSessionModule from '@canopy/core-runtime/node/agent/session';
import {
  createCoreUpdateHandlers,
  type CoreUpdateHost,
  type DesktopUpdateSnapshot,
} from '@canopy/core-runtime/update';
import type * as LinuxUpdateCopy from '@canopy/desktop-shared/lib/linux-update-copy';
import { encodeRemoteWindowArgument } from '@canopy/desktop-shared/remote-control/window-context';
import {
  IPC_CHANNELS,
  type CanopyApi,
  type RemoteHostUpdateStatus,
} from '@canopy/desktop-shared/types';
import {
  BOT_APPROVAL_INSTRUCTION_DEFINITIONS,
  BOT_APPROVAL_QUERY_DEFINITIONS,
  CanopyErrorPayloadSchema,
  UPDATE_INSTRUCTION_DEFINITIONS,
  UPDATE_QUERY_DEFINITIONS,
  UPDATE_STREAM_DEFINITIONS,
  WORKER_FILESYSTEM_QUERY_DEFINITIONS,
} from '@canopy/protocol/canopy-core';
import type { DeviceKind } from '@canopy/protocol/device-relay';
import { oneWindowControllerProfile } from '@canopy/protocol/remote-control/channels';

jest.mock('../../observability', () => ({
  getObservabilityService: (): { recordAppDiagnostic: () => void } => ({
    recordAppDiagnostic: (): void => undefined,
  }),
}));

import { createRemoteControlApi } from '../../../preload/api/remote-control-api';
import { toIpcRejection } from '../../ipc/app-error-rejection';
import type * as UpdateIpc from '../../ipc/update';
import type * as AppIdentity from '../../lib/app-identity';
import { getSecretStoragePolicy } from '../../lib/secure-storage-policy';
import type * as Updater from '../../updater';
import type * as BrandProvider from '../../updater/brand-github-provider';
import type * as UpdateHost from '../../updater/core-update-host';
import type * as InstalledNotification from '../../updater/installed-update-notification';
import type * as InstalledPackage from '../../updater/linux-installed-package';
import type * as LinuxManualUpdate from '../../updater/linux-manual-update';
import { RemoteHostConnection } from '../client/host-connection';
import { createOneWindowSessionPolicy } from '../client/one-window-session-policy';
import {
  PairedComputerConnections,
  type PairedComputerEvent,
} from '../client/paired-computer-connections';
import type { HostBridge } from '../host/bridge-window';
import { RemoteHostSession } from '../host/host-session';
import {
  createRemoteCoreAccess,
  type RemoteCoreAccess,
} from '../host/remote-core-access';
import { RemoteUploadStore } from '../host/uploads';
import { RemoteAccessStore } from '../remote-access-store';
import { RemoteControlService } from '../remote-control-service';
import {
  CoreCallResultSchema,
  DESKTOP_ONE_WINDOW_MIN_PROTOCOL_VERSION,
  HelloResultSchema,
  REMOTE_CORE_OPERATIONS,
  REMOTE_EVENTS,
  REMOTE_METHODS,
  REMOTE_PROTOCOL_VERSION,
} from '../remote-protocol';
import { RpcPeer, RpcRemoteError } from '../transport/rpc-peer';
import type { SecureSession } from '../transport/session-manager';
import { flushRelay, InMemoryRelayHub } from './in-memory-relay';
import { registerRestartWhenIdleDaemonTurnSuite } from './restart-when-idle-daemon-turn-suite';
import { createTestDevice, openControlSession } from './session-pair';
import type { RemoteCoreSubscription } from '../host/remote-core-access';
import type { Stats } from 'fs';

const HOST_VERSION = {
  protocolVersion: REMOTE_PROTOCOL_VERSION,
  appVersion: '1.4.0',
};
const OLD_CONTROLLER = { protocolVersion: 3, appVersion: '1.1.0' };
const NEW_CONTROLLER = {
  protocolVersion: REMOTE_PROTOCOL_VERSION + 1,
  appVersion: '1.4.0',
};
const BELOW_FLOOR = {
  protocolVersion: DESKTOP_ONE_WINDOW_MIN_PROTOCOL_VERSION - 1,
  appVersion: '1.3.0',
};

const cleanups: Array<() => unknown> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
  jest.restoreAllMocks();
  jest.useRealTimers();
});

const ignore = (): void => undefined;
const refuse = (): Promise<never> => Promise.reject(new Error('unused'));
const callable = <T>(): z.ZodType<T> =>
  z.custom<T>((value) => typeof value === 'function');

function temporaryDirectory(): string {
  const directory = mkdtempSync(join(tmpdir(), 'remote-updates-'));
  cleanups.push(() => rmSync(directory, { recursive: true, force: true }));
  return directory;
}

async function waitUntil(
  check: () => boolean | undefined,
  what: string,
): Promise<void> {
  for (let attempt = 0; attempt < 300; attempt += 1) {
    if (check()) return;
    await flushRelay(5);
    await new Promise((resolve) => setTimeout(resolve, 2));
  }
  throw new Error(`Timed out waiting until ${what}.`);
}

interface HostTime {
  wall: number;
  monotonic: number;
  resumes: number;
}

interface HostOptions {
  ready?: boolean;
  kind?: DeviceKind;
  core?: (core: RemoteCoreAccess) => RemoteCoreAccess | undefined;
  allowed?: () => boolean;
  time?: HostTime;
  updateHost?: CoreUpdateHost;
  minIntervalMs?: number;
  controller?: typeof HOST_VERSION;
  hostVersion?: typeof HOST_VERSION;
  platform?: 'darwin' | 'win32';
  helloDelayMs?: number;
  invoke?: HostBridge['invoke'];
}

interface PairedWindow {
  connections: PairedComputerConnections;
  deviceId: string;
  pairedEvents: PairedComputerEvent[];
  phases: Array<RemoteHostUpdateStatus['phase'] | null>;
  status: () => string | undefined;
  update: () => RemoteHostUpdateStatus | null;
}

interface Computers {
  deviceId: string;
  connection: RemoteHostConnection;
  sessions: RemoteHostSession[];
  reconnects: { count: number };
  steps: string[];
  attempts: Array<string | null>;
  events: unknown[];
  setSnapshot: (next: Partial<DesktopUpdateSnapshot>) => void;
  setAllowed: (next: boolean, quietly?: boolean) => void;
  setHostVersion: (version: typeof HOST_VERSION) => void;
  controller: () => Promise<RpcPeer>;
  mainWindow: () => PairedWindow;
  drop: (stayOffline?: boolean) => () => void;
  restart: (version: typeof HOST_VERSION) => () => void;
  relay: { hold: () => void; held: () => number; outage: () => () => void };
}

async function computers(options: HostOptions = {}): Promise<Computers> {
  let snapshot: DesktopUpdateSnapshot = {
    phase: options.ready ? 'downloaded' : 'idle',
    currentVersion: '1.3.0',
    displayVersion: '1.3.0',
    availableVersion: options.ready ? '1.4.0' : null,
    availableDisplayVersion: options.ready ? '1.4.0' : null,
    progressPercent: null,
    message: null,
    restartPending: false,
    targeted: false,
  };
  const listeners = new Set<() => void>();
  const policyListeners = new Set<() => void>();
  const steps: string[] = [];
  const attempts: Array<string | null> = [];
  const events: unknown[] = [];
  let allowed = true;
  let offline = false;
  let hostVersion = options.hostVersion ?? HOST_VERSION;
  const setSnapshot = (next: Partial<DesktopUpdateSnapshot>): void => {
    snapshot = { ...snapshot, ...next };
    for (const listener of [...listeners]) listener();
  };
  const updateHost: CoreUpdateHost = options.updateHost ?? {
    releaseFlavor: 'stable',
    support: () => ({ supported: true }),
    snapshot: () => snapshot,
    blockers: () => ({ activeChatWork: true, windowBusy: false }),
    subscribe: (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    check: () => {
      steps.push('check');
      setSnapshot({
        phase: 'available',
        availableVersion: '1.4.0',
        availableDisplayVersion: '1.4.0',
      });
      return Promise.resolve();
    },
    startDownload: () => {
      steps.push('download');
      setSnapshot({ phase: 'downloading', progressPercent: 40 });
      setTimeout(() => setSnapshot({ phase: 'downloaded' }), 5);
      return Promise.resolve();
    },
    installNow: () => {
      steps.push('now');
      return Promise.resolve();
    },
    scheduleRestart: () => {
      steps.push('when_idle');
      setSnapshot({ restartPending: true });
    },
    cancelScheduledRestart: () => setSnapshot({ restartPending: false }),
    recordAttempt: (attempt) => attempts.push(attempt?.targetVersion ?? null),
  };
  const runs: Array<ReturnType<typeof createCanopyDispatcher>> = [];
  const startRun = (): ReturnType<typeof createCanopyDispatcher> => {
    const run = createCanopyDispatcher({
      profile: 'core',
      definitions: {
        queries: UPDATE_QUERY_DEFINITIONS,
        instructions: UPDATE_INSTRUCTION_DEFINITIONS,
        streams: UPDATE_STREAM_DEFINITIONS,
      },
      handlers: createCoreUpdateHandlers(updateHost, {
        epoch: `host-epoch-${runs.length + 1}`,
        remote: {
          allowed: options.allowed ?? ((): boolean => allowed),
          nameOf: () => 'Laptop',
          minIntervalMs: options.minIntervalMs ?? 0,
          subscribe: (listener) => {
            policyListeners.add(listener);
            return (): boolean => policyListeners.delete(listener);
          },
        },
      }),
    });
    runs.push(run);
    return run;
  };
  let dispatcher = startRun();
  const access = createRemoteCoreAccess(() => dispatcher);
  const core = options.core ? options.core(access) : access;
  const { time } = options;

  const hub = new InMemoryRelayHub();
  const laptop = createTestDevice(hub, 'Laptop');
  const studio = createTestDevice(hub, 'Studio');
  await flushRelay();
  const sessions: RemoteHostSession[] = [];
  const connect = async (): Promise<SecureSession> => {
    if (offline) throw new Error('Studio is offline.');
    const { initiator, responder } = await openControlSession(laptop, studio);
    sessions.push(
      new RemoteHostSession({
        session: responder,
        kind: options.kind ?? 'desktop',
        attributedDeviceId: responder.peerDeviceId,
        createBridge: (): Promise<HostBridge> =>
          Promise.resolve({
            getChatInterest: () => undefined,
            window: null,
            invoke:
              options.invoke ?? ((): Promise<null> => Promise.resolve(null)),
            post: ignore,
            onPush: () => ignore,
            onClosed: () => ignore,
            destroy: ignore,
          }),
        mainWindowPushes: { subscribe: (): (() => void) => ignore },
        uploads: new RemoteUploadStore(
          join(tmpdir(), 'remote-updates-uploads'),
        ),
        readFile: refuse,
        disposition: (): 'tunnel' => 'tunnel',
        isAuthorized: (): true => true,
        version: hostVersion,
        hello: (): { name: string; platform: 'darwin' | 'win32' } => {
          const until = performance.now() + (options.helloDelayMs ?? 0);
          while (performance.now() < until);
          return { name: 'Studio', platform: options.platform ?? 'darwin' };
        },
        onClose: ignore,
        ...(core ? { core } : {}),
        ...(time
          ? {
              clock: {
                wall: (): number => time.wall,
                monotonic: (): number => time.monotonic,
                resumes: (): number => time.resumes,
              },
            }
          : {}),
      }),
    );
    return initiator;
  };
  const reconnects = { count: 0 };
  const client = {
    version: options.controller ?? NEW_CONTROLLER,
    release: { flavor: 'stable' as const, displayVersion: '1.4.0' },
    connect,
    minRetryDelayMs: 1,
    maxRetryDelayMs: 5,
  };
  const connection = new RemoteHostConnection({
    ...client,
    onPush: ignore,
    onDialogOpen: refuse,
    onAppAdvisorWindow: refuse,
    onStatusChange: ignore,
    onReconnected: (): number => (reconnects.count += 1),
  });
  cleanups.push(async () => {
    connection.release();
    for (const session of sessions) session.rpc.close('closed');
    for (const run of runs) await run.shutdown();
  });

  return {
    deviceId: studio.identity.deviceId,
    connection,
    sessions,
    reconnects,
    steps,
    attempts,
    events,
    setSnapshot,
    setAllowed: (next, quietly = false) => {
      allowed = next;
      if (!quietly) for (const listener of [...policyListeners]) listener();
    },
    setHostVersion: (version) => {
      hostVersion = version;
    },
    controller: async () => {
      const peer = new RpcPeer(await connect(), {
        onRequest: refuse,
        onEvent: (name, payload): void => {
          if (name === REMOTE_EVENTS.coreEvent) events.push(payload);
        },
      });
      cleanups.push(() => peer.close('closed'));
      return peer;
    },
    mainWindow: () => {
      const connections = new PairedComputerConnections({
        ...client,
        policy: createOneWindowSessionPolicy(client.version),
      });
      cleanups.push(() => connections.closeAll());
      const { deviceId, publicKey } = studio.identity;
      const pairedEvents: PairedComputerEvent[] = [];
      const phases: Array<RemoteHostUpdateStatus['phase'] | null> = [];
      const status = (): string | undefined =>
        connections.connectionState(deviceId)?.status;
      const update = (): RemoteHostUpdateStatus | null => {
        const state = connections.connectionState(deviceId);
        return state?.status === 'needs-update' ? state.update : null;
      };
      connections.addListener((event) => {
        pairedEvents.push(event);
        if (event.type === 'state') phases.push(update()?.phase ?? null);
      });
      connections.hold({ deviceId, publicKey });
      return { connections, deviceId, pairedEvents, phases, status, update };
    },
    drop: (stayOffline = false) => {
      offline = stayOffline;
      sessions.at(-1)?.rpc.close('closed');
      return () => {
        offline = false;
      };
    },
    restart: (version) => {
      offline = true;
      sessions.at(-1)?.rpc.close('closed');
      dispatcher = startRun();
      setSnapshot({
        phase: 'idle',
        availableVersion: null,
        availableDisplayVersion: null,
        progressPercent: null,
        restartPending: false,
      });
      return () => {
        hostVersion = version;
        offline = false;
      };
    },
    relay: {
      hold: () => hub.hold(laptop.identity.deviceId),
      held: () => hub.heldCount(laptop.identity.deviceId),
      outage: () => {
        laptop.endpoint.dropConnection();
        hub.release(laptop.identity.deviceId);
        return () => laptop.endpoint.restoreConnection([studio.endpoint]);
      },
    },
  };
}

type CallResult = z.infer<typeof CoreCallResultSchema>;
const Clock = z.object({ reading: z.number(), generation: z.number().int() });
const COMPATIBLE = { version: HOST_VERSION, expiries: true };

const greet = async (
  controller: RpcPeer,
  params: object = { version: OLD_CONTROLLER },
): Promise<z.infer<typeof HelloResultSchema>> =>
  HelloResultSchema.parse(
    await controller.request(REMOTE_METHODS.hello, params),
  );

const call = async (
  controller: RpcPeer,
  operation: string,
  params: object = {},
  extra: object = {},
  method: string = REMOTE_METHODS.coreCall,
): Promise<CallResult> =>
  CoreCallResultSchema.parse(
    await controller.request(method, {
      operation,
      version: 1,
      params,
      ...extra,
    }),
  );

const subscribe = (
  controller: RpcPeer,
  params: object = {},
): Promise<CallResult> =>
  call(
    controller,
    'core.update.events',
    params,
    { subscriptionKey: 'updates' },
    REMOTE_METHODS.coreSubscribe,
  );

const keyed = (idempotencyKey: string): object => ({
  _meta: { idempotencyKey },
});
const APPLY = {
  component: 'desktop',
  version: '1.4.0',
  restartPolicy: 'when_idle',
};
const CHECK = {
  components: ['desktop'],
  channel: 'stable',
  requestedVersion: null,
  force: false,
};
const failure = (error: object): object => ({ ok: false, error });
const INCOMPATIBLE = failure({
  kind: 'failed_precondition',
  code: 'controller_incompatible',
});

describe('updates another computer asks this one for', () => {
  it('serves an older controller its updates and nothing else, and streams who asked', async () => {
    const host = await computers({ ready: true });
    const controller = await host.controller();
    await expect(
      call(controller, 'core.update.status.get'),
    ).rejects.toBeInstanceOf(RpcRemoteError);
    const hello = await greet(controller, {
      version: OLD_CONTROLLER,
      controller: oneWindowControllerProfile(),
    });
    expect(hello.version).toEqual(HOST_VERSION);
    expect(hello.features?.oneWindow).toBeUndefined();
    const listed = Object.keys(hello.coreOperations ?? {}).sort();
    expect(listed).toEqual(Object.keys(REMOTE_CORE_OPERATIONS).sort());
    expect(listed.every((name) => name.startsWith('core.update.'))).toBe(true);
    for (const channel of ['chat:get-state', 'update:get-state'])
      await expect(
        controller.request(REMOTE_METHODS.invoke, { channel, args: [] }),
      ).rejects.toMatchObject({ code: 'remote_protocol_mismatch' });
    expect(await call(controller, 'core.chat.list')).toMatchObject(
      INCOMPATIBLE,
    );
    expect(await call(controller, 'core.update.status.get')).toMatchObject({
      ok: true,
      result: {
        components: [
          { component: 'desktop', state: 'ready', availableVersion: '1.4.0' },
        ],
      },
    });

    await subscribe(controller);
    expect(
      await call(controller, 'core.update.apply', {
        ...APPLY,
        ...keyed('apply'),
      }),
    ).toMatchObject({ ok: true, result: { status: 'queued' } });
    expect(host.steps).toEqual(['when_idle']);
    await flushRelay();
    expect(host.events.at(-1)).toMatchObject({
      subscriptionKey: 'updates',
      frame: {
        kind: 'item',
        item: {
          restartPending: {
            policy: 'when_idle',
            requestedBy: { name: 'Laptop' },
          },
        },
      },
    });
    expect(host.attempts).toEqual(['1.4.0']);
    host.setSnapshot({ restartPending: false });
    expect(host.attempts).toEqual(['1.4.0', null]);
    host.setAllowed(false);
    await flushRelay();
    expect(host.events.at(-1)).toMatchObject({
      frame: { kind: 'item', item: { remoteUpdatesAllowed: false } },
    });
  });

  it('turns updates off for paired computers at once, and on only once that is saved', async () => {
    const dir = temporaryDirectory();
    const settingsPath = join(dir, 'remote-control.json');
    writeFileSync(
      settingsPath,
      JSON.stringify({
        version: 1,
        allowIncoming: true,
        pairedHosts: [],
        pairedControllers: [],
      }),
    );
    const changed = jest.fn();
    const store = new RemoteAccessStore({
      settingsPath,
      identityPath: join(dir, 'identity.key'),
      secretStorage: getSecretStoragePolicy(),
    });
    const service = new RemoteControlService({
      store,
      createRelay: (): never => {
        throw new Error('no relay in this test');
      },
      fetchToken: refuse,
      signedInAccount: (): null => null,
      deviceName: (): string => 'Studio',
      platform: 'darwin',
      onRemoteUpdatesAllowedChange: changed,
      version: HOST_VERSION,
      createBridge: refuse,
      mainWindowPushes: { subscribe: (): (() => void) => ignore },
      uploads: new RemoteUploadStore(join(dir, 'uploads')),
      readHostFile: refuse,
      openedFiles: new RemoteUploadStore(join(dir, 'opened')),
      markDownloaded: (): Promise<void> => Promise.resolve(),
      openLocalFile: (): Promise<void> => Promise.resolve(),
      windows: {
        open: ignore,
        close: ignore,
        focusLocal: ignore,
        deliverPush: ignore,
        reload: ignore,
        appAdvisorWindow: refuse,
        showDialog: refuse,
      },
      broadcastState: ignore,
      readLegacyPortalOptIn: (): Promise<{ reliable: false }> =>
        Promise.resolve({ reliable: false }),
      webOrigin: (): string => 'https://app.example.test',
    });
    const api = createRemoteControlApi(
      {
        invoke: (channel: string, ...args: unknown[]) =>
          channel === IPC_CHANNELS.remoteControlSetAllowRemoteUpdates
            ? service.setAllowRemoteUpdates(z.boolean().parse(args[0]))
            : channel === IPC_CHANNELS.remoteControlGetState
              ? service.getState()
              : refuse(),
        send: ignore,
        sendSync: ignore,
        on: ignore,
        once: ignore,
        removeListener: ignore,
        removeAllListeners: ignore,
      },
      null,
    );
    const { controller: open, steps } = await computers({
      ready: true,
      allowed: () => service.remoteUpdatesAllowed(),
    });
    const controller = await open();
    await greet(controller);
    expect((await api.getState()).allowRemoteUpdates).toBe(true);
    const off = await api.setAllowRemoteUpdates(false);
    expect(off.allowRemoteUpdates).toBe(false);
    expect(JSON.parse(readFileSync(settingsPath, 'utf8'))).toMatchObject({
      allowRemoteUpdates: false,
    });
    for (const [operation, params] of [
      ['core.update.check', CHECK],
      ['core.update.apply', { ...APPLY, restartPolicy: 'immediate' }],
    ] as const)
      expect(
        await call(controller, operation, { ...params, ...keyed(operation) }),
      ).toMatchObject(
        failure({ kind: 'failed_precondition', code: 'core.update.disabled' }),
      );
    expect(steps).toEqual([]);

    await api.setAllowRemoteUpdates(true);
    expect(
      await call(controller, 'core.update.download', {
        component: 'desktop',
        version: '1.4.0',
        ...keyed('download'),
      }),
    ).toMatchObject({ ok: true, result: { status: 'completed' } });
    expect(changed.mock.calls.length).toBeGreaterThanOrEqual(2);

    const turnedOn = api.setAllowRemoteUpdates(true);
    const turnedOff = api.setAllowRemoteUpdates(false);
    await api.getState();
    expect(service.remoteUpdatesAllowed()).toBe(false);
    await Promise.all([turnedOn, turnedOff]);
    expect(service.remoteUpdatesAllowed()).toBe(false);

    jest
      .spyOn(store, 'update')
      .mockRejectedValueOnce(new Error('The disk is full.'));
    await expect(api.setAllowRemoteUpdates(true)).rejects.toThrow(
      'The disk is full.',
    );
    expect(service.remoteUpdatesAllowed()).toBe(false);
    chmodSync(dir, 0o500);
    try {
      await expect(api.setAllowRemoteUpdates(true)).rejects.toThrow();
    } finally {
      chmodSync(dir, 0o700);
    }
    expect(service.remoteUpdatesAllowed()).toBe(false);
    expect((await api.getState()).allowRemoteUpdates).toBe(false);
  });

  it('leaves alone a restart this computer scheduled and a request that came too late', async () => {
    const host = await computers({ ready: true });
    const controller = await host.controller();
    await greet(controller);
    expect(
      await call(controller, 'core.update.apply', {
        ...APPLY,
        restartPolicy: 'immediate',
        _meta: {
          idempotencyKey: 'late',
          deadlineAt: new Date(Date.now() - 1_000).toISOString(),
        },
      }),
    ).toMatchObject(failure({ kind: 'deadline_exceeded' }));
    host.setSnapshot({ restartPending: true });
    expect(
      await call(controller, 'core.update.apply', {
        ...APPLY,
        ...keyed('join'),
      }),
    ).toMatchObject({ ok: true, result: { status: 'queued' } });
    expect(
      await call(controller, 'core.update.apply.cancel', {
        component: 'desktop',
      }),
    ).toMatchObject({ ok: true, result: { cancelled: false } });
    expect(host.steps).toEqual([]);
  });

  it('says how to retry a request refused for coming too soon', async () => {
    const host = await computers({ minIntervalMs: 60_000 });
    const controller = await host.controller();
    await greet(controller);
    await call(controller, 'core.update.check', { ...CHECK, ...keyed('one') });
    const limited = await call(controller, 'core.update.check', {
      ...CHECK,
      ...keyed('two'),
    });
    expect(limited).toMatchObject(
      failure({
        code: 'core.update.rateLimited',
        retry: { kind: 'same_idempotency_key' },
      }),
    );
    expect(
      !limited.ok && CanopyErrorPayloadSchema.safeParse(limited.error).success,
    ).toBe(true);
  });

  it('reopens an update stream under the same name after it ends, without the old one’s events', async () => {
    const ends: Array<() => void> = [];
    let gate: Promise<void> | undefined;
    const host = await computers({
      ready: true,
      core: (core) => ({
        operations: core.operations,
        call: (...args): ReturnType<RemoteCoreAccess['call']> =>
          core.call(...args),
        subscribe: async (
          deviceId,
          operation,
          version,
          params,
          onFrame,
        ): Promise<RemoteCoreSubscription> => {
          const held = gate;
          gate = undefined;
          await held;
          const opened = await core.subscribe(
            deviceId,
            operation,
            version,
            params,
            onFrame,
          );
          ends.push(() => {
            if (opened.ok) opened.close();
            onFrame({ kind: 'end', reason: 'closed' });
          });
          return opened;
        },
      }),
    });
    const controller = await host.controller();
    await greet(controller);
    const unsubscribe = (): Promise<unknown> =>
      controller.request(REMOTE_METHODS.coreUnsubscribe, {
        subscriptionKey: 'updates',
      });
    await subscribe(controller, {
      cursor: { daemonEpoch: 'another-host', sequence: 1 },
    });
    expect(await subscribe(controller)).toMatchObject({ ok: true });
    for (const end of ends) end();
    expect(await subscribe(controller)).toMatchObject({ ok: true });
    await unsubscribe();
    const error: unknown = expect.objectContaining({ kind: 'already_exists' });
    expect(
      await Promise.all([subscribe(controller), subscribe(controller)]),
    ).toContainEqual(expect.objectContaining({ error }));
    await unsubscribe();

    let release = ignore;
    gate = new Promise((resolve) => (release = resolve));
    const cancelled = subscribe(controller);
    await flushRelay();
    await unsubscribe();
    host.events.length = 0;
    expect(await subscribe(controller)).toMatchObject({ ok: true });
    release();
    await cancelled;
    await flushRelay();
    expect(JSON.stringify(host.events)).not.toContain('"end"');
  });

  it.each(['mobile', 'browser', 'hosted'] as const)(
    'gives a %s controller no updates',
    async (kind) => {
      const host = await computers({ ready: true, kind });
      const controller = await host.controller();
      expect((await greet(controller)).coreOperations).toBeUndefined();
      for (const method of [
        REMOTE_METHODS.coreCall,
        REMOTE_METHODS.coreSubscribe,
        REMOTE_METHODS.coreUnsubscribe,
      ])
        await expect(controller.request(method, {})).rejects.toMatchObject({
          code: 'remote_controller_refused',
        });
      expect(host.steps).toEqual([]);
    },
  );

  it('serves nothing to a controller that claims to be another kind', async () => {
    const controller = await (await computers()).controller();
    await expect(
      greet(controller, {
        version: OLD_CONTROLLER,
        controller: { kind: 'hosted', minVersion: 1 },
      }),
    ).rejects.toMatchObject({ code: 'remote_controller_refused' });
    await expect(
      call(controller, 'core.update.status.get'),
    ).rejects.toMatchObject({ code: 'remote_protocol_mismatch' });
  });
});

describe('what each background service call from another computer must carry', () => {
  const newTime = (): HostTime => ({
    wall: 1_000_000,
    monotonic: 5_000,
    resumes: 0,
  });
  const PASSED_THE_GATE = failure({ kind: 'capability_unavailable' });
  const STALE = failure({ kind: 'failed_precondition', code: 'stale_clock' });

  it('needs an expiry in this computer’s current time, not yet passed', async () => {
    const time = newTime();
    const controller = await (await computers({ time })).controller();
    const list = (
      expiry?: object,
      method?: typeof REMOTE_METHODS.coreSubscribe,
    ): Promise<CallResult> =>
      call(
        controller,
        'core.chat.list',
        {},
        {
          ...(expiry ? { expiry } : {}),
          ...(method ? { subscriptionKey: 'chats' } : {}),
        },
        method,
      );
    await greet(controller, { version: HOST_VERSION });
    expect(await list()).toMatchObject(INCOMPATIBLE);
    expect(await list(undefined, REMOTE_METHODS.coreSubscribe)).toMatchObject(
      INCOMPATIBLE,
    );
    expect(await call(controller, 'core.update.status.get')).toMatchObject({
      ok: true,
    });

    const { reading, generation } = Clock.parse(
      (await greet(controller, COMPATIBLE)).clock,
    );
    expect(await list()).toMatchObject(
      failure({ kind: 'invalid_argument', code: 'expiry_required' }),
    );
    await expect(list({ at: reading + 60_000 })).rejects.toBeInstanceOf(
      RpcRemoteError,
    );
    expect(
      await list({ at: reading + 5_000, generation: generation + 1 }),
    ).toMatchObject(STALE);
    time.wall += 1_500;
    time.monotonic += 1_500;
    for (const method of [undefined, REMOTE_METHODS.coreSubscribe])
      expect(
        await list({ at: reading + 1_000, generation }, method),
      ).toMatchObject(
        failure({ kind: 'deadline_exceeded', code: 'delivery_expired' }),
      );
    const valid = { at: reading + 60_000, generation };
    expect(await list(valid)).toMatchObject(PASSED_THE_GATE);
    await greet(controller);
    expect(await list(valid)).toMatchObject(INCOMPATIBLE);
  });

  it.each<[string, (time: HostTime) => void]>([
    ['its clocks show', (time): number => (time.wall += 60_000)],
    [
      'its clocks do not show',
      (time): void => {
        time.wall += 60_000;
        time.monotonic += 60_000;
        time.resumes += 1;
      },
    ],
  ])(
    'refuses calls stamped before this computer slept, a sleep %s',
    async (_name, sleep) => {
      const time = newTime();
      const controller = await (await computers({ time })).controller();
      const before = Clock.parse((await greet(controller, COMPATIBLE)).clock);
      sleep(time);
      const after = Clock.parse(
        await controller.request(REMOTE_METHODS.sessionClock, {}),
      );
      expect(after.generation).toBe(before.generation + 1);
      expect((await greet(controller, COMPATIBLE)).clock?.generation).toBe(
        after.generation,
      );
      for (const [clock, answer] of [
        [before, STALE],
        [after, PASSED_THE_GATE],
      ] as const)
        expect(
          await call(
            controller,
            'core.chat.list',
            {},
            {
              expiry: {
                at: clock.reading + 120_000,
                generation: clock.generation,
              },
            },
          ),
        ).toMatchObject(answer);
      sleep(time);
      expect(await call(controller, 'core.update.status.get')).toMatchObject({
        ok: true,
      });
    },
  );

  const chat = { projectId: 'app-advisor', worktreeId: 'w', chatId: 'c' };
  const approvalId = `bot_approval_${'0'.repeat(36)}`;
  const contextKey = 'b'.repeat(64);
  const APPROVALS: Readonly<Record<string, object>> = {
    'core.bots.approvals.list': {},
    'core.bots.approvals.checkTool': {
      chat,
      toolName: 'Bash',
      toolInput: { command: 'ls' },
      toolUseId: 't',
    },
    'core.bots.approvals.resolve': {
      request: {
        botId: 'app-advisor',
        chat,
        surface: 'native',
        toolKey: 'Bash',
        actionKey: 'native:Bash',
        actionClass: 'shell',
        fingerprint: 'a'.repeat(64),
        contextKey,
        context: { kind: 'personal' },
        requestedMode: 'asks-first',
        call: { command: 'ls' },
      },
      toolUseId: 't',
    },
    'core.bots.approvals.claim': {
      approvalId,
      botId: 'app-advisor',
      chat,
      contextKey,
      toolUseId: 't',
      replayable: false,
    },
    'core.bots.approvals.answer': {
      approvalId,
      expectedRevision: 1,
      decision: 'approved',
    },
    'core.bots.approvals.removeRule': {
      rule: {
        kind: 'upload',
        ruleId: `bot_upload_rule_${'0'.repeat(36)}`,
        scope: { kind: 'personal' },
      },
    },
  };
  const CLOUD_ACCOUNT: Readonly<Record<string, object>> = {
    'core.integration.cloudAccount.connectWithKey': {
      apiKey: 'csk-paired-0123456789',
      replace: true,
      ...keyed('login'),
    },
    'core.integration.cloudAccount.status.get': {},
    'core.integration.cloudAccount.disconnect': {
      expectedCredentialGeneration: 0,
      ...keyed('logout'),
    },
  };
  it.each(['desktop', 'browser'] as const)(
    'keeps Bot approvals and the Cloud account key from a paired %s',
    async (kind) => {
      const dispatched = jest.fn();
      const host = await computers({
        kind,
        core: () =>
          createRemoteCoreAccess(
            () => {
              dispatched();
              throw new Error('A refused call reached the dispatcher.');
            },
            () => null,
          ),
      });
      const controller = await host.controller();
      const hello = await greet(controller, COMPATIBLE);
      const { reading, generation } = Clock.parse(hello.clock);
      const definitions = {
        ...BOT_APPROVAL_QUERY_DEFINITIONS,
        ...BOT_APPROVAL_INSTRUCTION_DEFINITIONS,
      };
      expect(Object.keys(APPROVALS).sort()).toEqual(
        Object.keys(definitions).sort(),
      );
      for (const [operation, { params }] of Object.entries(definitions))
        expect(params.safeParse(APPROVALS[operation]).success).toBe(true);
      for (const [operation, params] of Object.entries({
        ...APPROVALS,
        ...CLOUD_ACCOUNT,
      })) {
        expect(hello.coreOperations ?? {}).not.toHaveProperty([operation]);
        expect(
          await call(controller, operation, params, {
            expiry: { at: reading + 60_000, generation },
          }),
        ).toMatchObject(
          failure({
            kind: 'capability_unavailable',
            message: `This computer does not serve ${operation} version 1.`,
          }),
        );
      }
      expect(dispatched).not.toHaveBeenCalled();
    },
  );

  it('searches files with bounded patterns from a browser, refuses any other before searching, and never says where in the program a search failed', async () => {
    const searches: unknown[] = [];
    const files = createCanopyDispatcher({
      profile: 'worker',
      definitions: {
        queries: {
          'worker.filesystem.search':
            WORKER_FILESYSTEM_QUERY_DEFINITIONS['worker.filesystem.search'],
        },
        instructions: {},
        streams: {},
      },
      handlers: {
        queries: {
          'worker.filesystem.search': (params) => {
            searches.push(params);
            if (params.query === 'fail') throw new TypeError('Unexpected.');
            return { matches: [], nextCursor: null, truncated: false };
          },
        },
        instructions: {},
        streams: {},
      },
    });
    cleanups.push(() => files.shutdown());
    const host = await computers({
      kind: 'browser',
      core: () => createRemoteCoreAccess(() => files),
    });
    const controller = await host.controller();
    const { reading, generation } = Clock.parse(
      (await greet(controller, COMPATIBLE)).clock,
    );
    const search = (globs: object): Promise<CallResult> =>
      call(
        controller,
        'worker.filesystem.search',
        {
          scope: { chatId: 'chat-1' },
          fileRootId: 'project',
          query: '',
          mode: 'name',
          ...globs,
        },
        { expiry: { at: reading + 60_000, generation } },
      );
    const many = (count: number, pattern: string): string[] =>
      Array.from({ length: count }, () => pattern);
    const x = many(16, 'x'.repeat(32));
    const served = [
      {},
      { include: [], exclude: [] },
      {
        include: ['src/**/*.ts', '!**/*.d.ts', 'docs/[a-c]?.md', 'b[^0-9].ts'],
        exclude: ['**/node_modules/**', '*'],
      },
      { include: x, exclude: x },
      { include: ['a'.repeat(256)] },
    ];
    for (const globs of served)
      expect([globs, await search(globs)]).toMatchObject([globs, { ok: true }]);
    expect(searches).toMatchObject(served);
    expect(await search({ query: 'fail' })).toEqual({
      ok: false,
      error: {
        kind: 'internal',
        message: 'The operation failed.',
        retry: { kind: 'never' },
      },
    });
    searches.length = 0;
    const patterns = [
      '',
      'src/"my file.ts"',
      'docs[ -~]README.md',
      ...'**/(a+)+b **/([^/]+)+x (a|aa)(a|aa)b {a,aa}{a,aa}b **/*.{ts,tsx} @(a)'.split(
        ' ',
      ),
      ...'[a-z]+ a|b a\\* [[:alpha:]] [!a] [!a-c]x [id] [ab] app/[id]/page.tsx'.split(
        ' ',
      ),
      ...'*.* **/*.* !*.* !**/*.* [^.-0]x C++*.md a+b a$$b? ^^* [] [a a]'.split(
        ' ',
      ),
      ...'[z-a] a**b *** !!a a!b /src a//b a/ ../x ./x'.split(' '),
    ];
    for (const globs of [
      ...patterns.flatMap((pattern) => [
        { include: [pattern] },
        { exclude: [pattern] },
      ]),
      { include: many(17, '*.ts') },
      { exclude: many(17, '*.ts') },
      { include: ['a'.repeat(257)] },
      { include: x, exclude: [...x.slice(1), 'y'.repeat(33)] },
    ])
      expect([globs, await search(globs)]).toMatchObject([
        globs,
        failure({ kind: 'invalid_argument' }),
      ]);
    expect(searches).toEqual([]);
  });
});

describe('updating an older computer from this one', () => {
  type Host = Awaited<ReturnType<typeof computers>>;
  const phase = (
    { connection }: Host,
    expected: RemoteHostUpdateStatus['phase'],
  ): Promise<void> =>
    waitUntil(() => connection.update?.phase === expected, expected);
  async function outdated(options: HostOptions = {}): Promise<Host> {
    const host = await computers(options);
    host.connection.keepConnected();
    await phase(host, 'ready');
    return host;
  }
  const ALL_STEPS = ['check', 'download', 'when_idle'];

  it('updates it, notices a restart that changed nothing, and reconnects once it is new', async () => {
    const host = await outdated({ minIntervalMs: 20 });
    const { connection } = host;
    expect(connection.update).toMatchObject({
      target: 'host',
      hostVersion: '1.3.0',
      localVersion: '1.4.0',
      hostFlavor: 'stable',
    });
    await expect(connection.invoke('update:get-state', [])).rejects.toThrow(
      'Update Studio to connect.',
    );
    expect(host.sessions).toHaveLength(1);
    await connection.updateHost('update');
    await phase(host, 'waiting');
    expect(host.steps).toEqual(ALL_STEPS);
    expect(connection.update).toMatchObject({
      waitingForChats: true,
      canCancel: true,
      requestedBy: null,
    });

    host.drop();
    await waitUntil(() => host.sessions.length === 2, 'reconnected');
    await phase(host, 'waiting');
    expect(connection.update).toMatchObject({ reason: null, canCancel: true });
    expect(host.steps).toEqual(ALL_STEPS);

    const comeBackOld = host.restart(HOST_VERSION);
    await phase(host, 'restarting');
    comeBackOld();
    await phase(host, 'ready');
    expect(connection.update?.reason).toBe('restarted-without-updating');
    await connection.updateHost('update');
    await phase(host, 'waiting');
    host.reconnects.count = 0;
    const comeBackNew = host.restart(NEW_CONTROLLER);
    await phase(host, 'restarting');
    comeBackNew();
    await waitUntil(() => connection.status === 'connected', 'connected');
    expect(connection.update).toBeNull();
    expect(host.reconnects.count).toBe(1);
  });

  it('shows the main window every step, then connects', async () => {
    const host = await computers({ hostVersion: BELOW_FLOOR });
    const { connections, deviceId, pairedEvents, phases, status, update } =
      host.mainWindow();
    await waitUntil(() => update()?.phase === 'ready', 'ready');
    expect(update()).toMatchObject({
      target: 'host',
      hostVersion: '1.3.0',
      localVersion: '1.4.0',
    });
    await expect(
      connections.invoke(deviceId, 'chat:get-state', []),
    ).rejects.toThrow();
    phases.length = 0;
    await connections.updateComputer(deviceId, 'update');
    await waitUntil(() => update()?.phase === 'waiting', 'waiting');
    expect(host.steps).toEqual(ALL_STEPS);
    const comeBack = host.restart(NEW_CONTROLLER);
    await waitUntil(() => update()?.phase === 'restarting', 'restarting');
    comeBack();
    await waitUntil(() => status() === 'connected', 'connected');
    const seen = phases.filter((step) => step !== 'ready');
    expect(seen.filter((step, index) => seen[index - 1] !== step)).toEqual([
      'checking',
      'downloading',
      'waiting',
      'restarting',
      null,
    ]);
    expect(pairedEvents).toContainEqual({ type: 'reconnected', deviceId });
  });

  it('stops between steps once the window that asked has let go', async () => {
    const host = await computers({ hostVersion: BELOW_FLOOR });
    const { connections, deviceId, update } = host.mainWindow();
    await waitUntil(() => update()?.phase === 'ready', 'ready');
    let holds = 1;
    await connections.updateComputer(deviceId, 'update', () => holds-- > 0);
    await waitUntil(
      () => host.steps.length === 1 && update()?.phase === 'ready',
      'the step stopped',
    );
    expect(update()?.detail).toBeNull();
    await expect(
      connections.updateComputer(deviceId, 'restart-now', () => false),
    ).rejects.toThrow();
    expect(host.steps).toEqual(['check']);
  });

  it('leaves a Windows computer to be updated there, and reads its version again on Reconnect', async () => {
    const host = await computers({
      platform: 'win32',
      hostVersion: BELOW_FLOOR,
    });
    const { connections, deviceId, update } = host.mainWindow();
    await waitUntil(() => update() !== null, 'needs an update');
    const manual = {
      target: 'host',
      phase: 'unavailable',
      reason: 'windows-host',
    };
    expect(update()).toMatchObject(manual);
    await expect(
      connections.updateComputer(deviceId, 'update'),
    ).rejects.toThrow("The other computer isn't waiting for an update.");
    host.setHostVersion({ ...BELOW_FLOOR, appVersion: '1.3.1' });
    await connections.updateComputer(deviceId, 'reconnect');
    expect(update()).toMatchObject({ ...manual, hostVersion: '1.3.0' });
    await waitUntil(() => update()?.hostVersion === '1.3.1', 'its new hello');
    expect(update()).toMatchObject(manual);
    expect(host.steps).toEqual([]);
    connections.closeAll();
    await expect(
      connections.updateComputer(deviceId, 'update'),
    ).rejects.toThrow('This computer is not connected to that computer.');

    const windows = await computers({ platform: 'win32' });
    windows.connection.keepConnected();
    await waitUntil(() => windows.connection.ended, 'ended');
    expect(windows.connection.update).toMatchObject(manual);
  });

  it('asks for a manual update when the other computer is too old to take one', async () => {
    const { connection } = await computers({ core: () => undefined });
    connection.keepConnected();
    await waitUntil(() => connection.ended, 'ended');
    expect(connection.update).toBeNull();
    expect(connection.error).toContain('Update Studio to connect.');
  });

  it('withdraws its own restart, and never re-sends one the other computer cancelled', async () => {
    const host = await computers({ ready: true, minIntervalMs: 300 });
    const { connection, setSnapshot } = host;
    connection.keepConnected();
    await phase(host, 'ready');
    await connection.updateHost('update');
    await phase(host, 'waiting');
    await connection.updateHost('cancel');
    await phase(host, 'ready');
    expect(connection.update?.reason).toBeNull();
    await connection.updateHost('update');
    await new Promise((resolve) => setTimeout(resolve, 50));
    setSnapshot({ restartPending: true });
    await phase(host, 'waiting');
    setSnapshot({ restartPending: false });
    await waitUntil(
      () => connection.update?.reason === 'cancelled-at-host',
      'withdrawn',
    );
    await new Promise((resolve) => setTimeout(resolve, 400));
    expect(host.steps).toEqual(['when_idle']);
    expect(connection.update?.phase).toBe('ready');
  });

  it('never claims a restart someone else asked for', async () => {
    const host = await computers({ ready: true });
    const { connection } = host;
    host.setSnapshot({ restartPending: true });
    connection.keepConnected();
    await phase(host, 'waiting');
    await connection.updateHost('update');
    expect(host.steps).toEqual([]);
    expect(connection.update).toMatchObject({
      phase: 'waiting',
      canCancel: false,
    });
    await expect(connection.updateHost('cancel')).rejects.toThrow(
      "This computer didn't ask for the other computer's restart",
    );
  });

  it('leaves alone a version someone picked on the other computer', async () => {
    const host = await computers();
    host.setSnapshot({ targeted: true });
    host.connection.keepConnected();
    await phase(host, 'ready');
    await host.connection.updateHost('update');
    await phase(host, 'failed');
    expect(host.connection.update?.reason).toBe('targeted-update-pending');
    expect(host.steps).toEqual([]);
  });

  it('shows a lost connection coming back, and restarts now when asked', async () => {
    const host = await outdated();
    const { connection } = host;
    const comeBack = host.drop(true);
    await phase(host, 'reconnecting');
    comeBack();
    await phase(host, 'ready');
    expect(connection.update?.reason).toBeNull();
    await connection.updateHost('update');
    await phase(host, 'waiting');
    await connection.updateHost('restart-now');
    expect(host.steps.at(-1)).toBe('now');
    await phase(host, 'restarting');
  });

  it('says when the other computer does not allow updates, and follows a change', async () => {
    const host = await computers();
    const { connection, setAllowed } = host;
    setAllowed(false);
    connection.keepConnected();
    await phase(host, 'unavailable');
    expect(connection.update?.reason).toBe('remote-updates-off');
    setAllowed(true);
    await phase(host, 'ready');
    setAllowed(false, true);
    await connection.updateHost('update');
    await waitUntil(
      () => connection.update?.reason === 'remote-updates-off',
      'refused',
    );
    setAllowed(true);
    await phase(host, 'ready');
    expect(host.steps).toEqual([]);
  });

  it('offers this computer’s own update when this one is older', async () => {
    const { connection, sessions } = await computers({
      controller: OLD_CONTROLLER,
    });
    connection.keepConnected();
    await waitUntil(() => connection.ended, 'ended');
    expect(connection.update).toMatchObject({
      target: 'this-computer',
      phase: 'ready',
      hostVersion: '1.4.0',
    });
    await waitUntil(() => sessions[0]?.rpc.isClosed, 'the session closed');
  });
});

describe('deadlines on calls to a paired computer', () => {
  const scope = { projectId: 'proj-1', worktreeId: 'wt-1' };
  const command = (value: object): object => ({
    schemaVersion: 1,
    commandId: 'command-1',
    ...scope,
    command: value,
  });
  async function paired(options: HostOptions = {}): Promise<
    Pick<Computers, 'relay'> &
      Pick<PairedWindow, 'status'> & {
        invoke: (channel: string, args: unknown) => Promise<unknown>;
        spawn: () => Promise<string>;
      }
  > {
    const host = await computers(options);
    const { connections, deviceId, status } = host.mainWindow();
    await waitUntil(() => status() === 'connected', 'connected');
    const invoke = (channel: string, args: unknown): Promise<unknown> =>
      connections.invoke(deviceId, channel, [args]);
    return {
      relay: host.relay,
      status,
      invoke,
      spawn: (): Promise<string> =>
        invoke('terminal:task-spawn', { ...scope, cols: 80, rows: 24 }).then(
          () => 'ran',
          String,
        ),
    };
  }
  async function sent(act: () => Promise<unknown>): Promise<{
    expiry: { at: number; generation: number } | undefined;
    timeoutMs: number | null | undefined;
    clock: () => Promise<z.infer<typeof Clock>>;
  }> {
    const request = jest.spyOn(RpcPeer.prototype, 'request');
    try {
      await act();
      const index = request.mock.calls.findIndex(
        ([method]) => method === REMOTE_METHODS.invoke,
      );
      const [, params, options] = request.mock.calls[index] ?? [];
      const rpc = z.instanceof(RpcPeer).parse(request.mock.contexts[index]);
      return {
        expiry: z
          .object({
            expiry: z
              .object({ at: z.number(), generation: z.number() })
              .optional(),
          })
          .parse(params).expiry,
        timeoutMs: options?.timeoutMs,
        clock: async () =>
          Clock.parse(await rpc.request(REMOTE_METHODS.sessionClock, {})),
      };
    } finally {
      request.mockRestore();
    }
  }

  it('waits 30 s for a change, 60 s for a read and as long as it takes for a message', async () => {
    const { invoke } = await paired();
    for (const [timeoutMs, channel, args] of [
      [
        30_000,
        'chat:command',
        command({
          type: 'chat.mark_read',
          chatId: 'chat-1',
          attentionVersion: 1,
          transcriptRevision: 1,
        }),
      ],
      [
        30_000,
        'chat:cancel',
        { ...scope, chatId: 'chat-1', expectedUserMessageId: 'user-1' },
      ],
      [60_000, 'chat:get-state', scope],
      [
        null,
        'chat:command',
        command({
          type: 'chat.send_message',
          chatId: 'chat-1',
          userMessageId: 'user-2',
          text: 'hello',
        }),
      ],
    ] as const)
      expect(await sent(() => invoke(channel, args))).toMatchObject({
        timeoutMs,
        expiry: undefined,
      });
  });

  it('tells a computer when a new terminal is no longer wanted, never too late', async () => {
    const { spawn } = await paired({ helloDelayMs: 300 });
    const before = performance.now();
    const { expiry, clock } = await sent(spawn);
    const elapsed = performance.now() - before;
    expect(expiry?.generation).toBe(1);
    expect(expiry?.at).toBeLessThanOrEqual(
      (await clock()).reading - elapsed + 60_050,
    );
    const slept = jest.spyOn(Date, 'now').mockReturnValue(Date.now() + 10_000);
    expect((await sent(spawn)).expiry).toBeUndefined();
    slept.mockRestore();
    const older = await paired({ core: () => undefined });
    expect((await sent(older.spawn)).expiry).toBeUndefined();
  });

  it('checks suspension before and after the clock wait and never waits on reads', async (): Promise<void> => {
    const { spawn, invoke } = await paired();
    const clock = jest.spyOn(RemoteHostConnection.prototype, 'clockSettled');
    const request = jest.spyOn(RpcPeer.prototype, 'request');
    await invoke('chat:get-state', scope);
    expect(clock).not.toHaveBeenCalled();
    request.mockClear();
    const pending = Promise.withResolvers<void>();
    const status = jest
      .spyOn(RemoteHostConnection.prototype, 'status', 'get')
      .mockReturnValue('connecting');
    try {
      await expect(spawn()).resolves.toContain('is resuming');
      expect(clock).not.toHaveBeenCalled();
      status.mockRestore();
      clock.mockReturnValue(pending.promise);
      const waiting = spawn();
      await waitUntil(
        (): boolean => clock.mock.calls.length > 0,
        'waiting for the clock',
      );
      jest
        .spyOn(RemoteHostConnection.prototype, 'status', 'get')
        .mockReturnValue('connecting');
      pending.resolve();
      await expect(waiting).resolves.toContain('is resuming');
      expect(
        request.mock.calls.some(
          ([method]): boolean => method === REMOTE_METHODS.invoke,
        ),
      ).toBe(false);
    } finally {
      pending.resolve();
      jest.restoreAllMocks();
    }
  });

  it('refuses a new terminal the connection was lost under, and opens one once it is back', async () => {
    const time = { wall: 1_000_000, monotonic: 5_000, resumes: 0 };
    const { spawn, relay, status } = await paired({ time });
    relay.hold();
    const request = jest.spyOn(RpcPeer.prototype, 'request');
    const slept = jest.spyOn(Date, 'now').mockReturnValue(Date.now() + 10_000);
    void spawn();
    await waitUntil(
      () =>
        request.mock.calls.some(
          ([method]) => method === REMOTE_METHODS.sessionClock,
        ),
      'the clock read went out',
    );
    slept.mockRestore();
    request.mockRestore();
    const waited = spawn();
    await waitUntil(() => relay.held() >= 2, 'the host answered');
    const restore = relay.outage();
    await waitUntil(() => status() !== 'connected', 'suspended');
    expect(await spawn()).not.toBe('ran');
    time.wall += 70_000;
    time.monotonic += 70_000;
    restore();
    await waitUntil(() => status() === 'connected', 'resumed');
    expect(await waited).toContain('is resuming');
    expect(await spawn()).toBe('ran');
  });

  it('names a paired call that took too long, and only a paired call', () => {
    const timedOut = new RpcRemoteError('It took too long.', 'timeout');
    const shown = (channel: string): string =>
      toIpcRejection(channel, timedOut).message;
    const code = 'external.remote_request_timed_out';
    expect(shown(IPC_CHANNELS.remoteControlComputerInvoke)).toContain(code);
    expect(shown(IPC_CHANNELS.chatGetState)).not.toContain(code);
  });
});

registerRestartWhenIdleDaemonTurnSuite();

const preferencesStore = jest.requireActual<object>(
  '../../lib/preferences-store',
);
const mainLogger = jest.requireActual<{
  default: {
    error: (...data: unknown[]) => void;
    warn: (...data: unknown[]) => void;
  };
}>('electron-log/main.js');

function mockModules(mocks: Record<string, () => object>): void {
  for (const [name, factory] of Object.entries(mocks))
    jest.doMock(name, factory);
  cleanups.push(() => {
    for (const name of Object.keys(mocks)) {
      jest.doMock(name, () => ({}));
      jest.dontMock(name);
    }
  });
}

function replaceGlobal(target: object, key: string, value: unknown): void {
  const previous = Object.getOwnPropertyDescriptor(target, key);
  Object.defineProperty(target, key, {
    configurable: true,
    writable: true,
    value,
  });
  cleanups.push(() =>
    previous
      ? Object.defineProperty(target, key, previous)
      : Reflect.deleteProperty(target, key),
  );
}

const platformMock = (platform: 'darwin' | 'linux') => (): object => ({
  ...jest.requireActual<typeof CorePlatform>('@canopy/core-platform'),
  hostPlatformOperatingSystem: () => platform,
});
const brandMock = (): object => {
  const brand = jest.requireActual<typeof CurrentBrand>(
    '@canopy/brand/current',
  );
  return {
    ...brand,
    BRAND: {
      ...brand.BRAND,
      id: 'unstoppable-code',
      cliName: 'unstoppable-code',
    },
  };
};
const idleAgentsMock = (): object => ({
  ...jest.requireActual<typeof AgentSessionModule>(
    '@canopy/core-runtime/node/agent/session',
  ),
  hasActiveChatWork: () => false,
  subscribeChatSessionActivity: () => ignore,
});

function localWindow(
  electronParts: { app: object; autoUpdater?: EventEmitter },
  route: (
    channel: string,
    args: unknown[],
    local: () => Promise<unknown>,
  ) => Promise<unknown>,
): {
  exposed: Map<string, unknown>;
  load: (before?: () => void) => void;
} {
  type Handler = (event: object, ...args: unknown[]) => unknown;
  const handlers = new Map<string, Handler>();
  const exposed = new Map<string, unknown>();
  const transport = {
    invoke: (channel: string, ...args: unknown[]): Promise<unknown> =>
      channel === '__ELECTRON_LOG__'
        ? Promise.resolve()
        : route(channel, args, async () => {
            const handler = handlers.get(channel);
            if (!handler) throw new Error(`No handler for ${channel}`);
            return await handler({ sender: { id: 1 } }, ...args);
          }),
    send: ignore,
    sendSync: ignore,
    on: ignore,
    once: ignore,
    removeListener: ignore,
    removeAllListeners: ignore,
  };
  replaceGlobal(process, 'contextIsolated', true);
  mockModules({
    electron: () => {
      const electron = jest.requireActual<typeof Electron>('electron');
      return {
        ...electron,
        ...electronParts,
        app: { ...electron.app, ...electronParts.app, isPackaged: true },
        ipcMain: {
          ...electron.ipcMain,
          removeHandler: (channel: string): boolean => handlers.delete(channel),
          handle: (
            channel: string,
            handler: Handler,
          ): Map<string, (event: object, ...args: unknown[]) => unknown> =>
            handlers.set(channel, handler),
        },
        ipcRenderer: transport,
        contextBridge: {
          exposeInMainWorld: (
            name: string,
            value: unknown,
          ): Map<string, unknown> => exposed.set(name, value),
        },
      };
    },
    '@electron-toolkit/preload': () => ({
      electronAPI: { ipcRenderer: transport },
    }),
    '../../lib/preferences-store': () => preferencesStore,
    'electron-log/main.js': () => mainLogger,
  });
  return {
    exposed,
    load: (before) =>
      jest.isolateModules(() => {
        before?.();
        jest
          .requireActual<typeof UpdateIpc>('../../ipc/update')
          .registerUpdateHandlers(
            { query: refuse, instruction: refuse },
            () => ({
              principalId: 'local-user',
              clientInstanceId: 'local-window',
              authorityId: 'local-desktop',
              interfaceKind: 'desktop',
              grants: [],
            }),
          );
        jest.requireActual('../../../preload/index');
      }),
  };
}

describe('an update the Linux package manager installed', () => {
  it.each([
    ['notifies once', 'enabled', false, 1],
    ['stays quiet when notifications are off', 'disabled', false, 0],
    ['stays quiet when the setting cannot be read', 'unreadable', false, 0],
    ['stays quiet while the app is focused', 'enabled', true, 0],
  ] as const)(
    '%s, and offers the relaunch here and to a paired computer',
    async (_name, preference, focused, notices) => {
      jest.useFakeTimers({ doNotFake: ['nextTick', 'setImmediate'] });
      const root = temporaryDirectory();
      const execPath = join(root, 'installed-app');
      const env = { ...process.env };
      delete env.APPIMAGE;
      delete env.APPDIR;
      replaceGlobal(process, 'env', env);
      replaceGlobal(globalThis, '__CANOPY_RELEASE_FLAVOR__', 'stable');
      let modified = 1_800_000_000;
      const install = (version: string): void => {
        const next = join(root, 'status-new');
        writeFileSync(
          next,
          `Package: unstoppable-code-desktop\nStatus: install ok installed\nVersion: ${version}\n\n`,
        );
        modified += 1;
        utimesSync(next, modified, modified);
        renameSync(next, join(root, 'status'));
      };
      mkdirSync(join(root, 'info'));
      writeFileSync(
        join(root, 'info', 'unstoppable-code-desktop.list'),
        `${execPath}\n`,
      );
      install('1.22.0');
      mockModules({
        electron: () => {
          const electron = jest.requireActual<typeof Electron>('electron');
          return {
            ...electron,
            app: {
              ...electron.app,
              getVersion: (): string => '1.22.0',
              isPackaged: true,
            },
          };
        },
        '@canopy/brand/current': brandMock,
        '@canopy/core-platform': platformMock('linux'),
        '@canopy/core-runtime/node/agent/session': idleAgentsMock,
        '../../lib/github-auth': () => ({ resolveGitHubToken: jest.fn() }),
        '../../lib/preferences-store': () => ({
          readPreferencesFile: (): Promise<{
            automaticUpdateChecks: boolean;
            autoDownloadUpdates: boolean;
          }> =>
            Promise.resolve({
              automaticUpdateChecks: false,
              autoDownloadUpdates: false,
            }),
        }),
      });
      const show = jest.fn(() => ({ shown: true }));
      const close = jest.fn();
      const loaded: {
        updater?: typeof Updater;
        host?: CoreUpdateHost;
        watch?: InstalledPackage.InstalledPackageWatch;
      } = {};
      const packageWatch = new EventEmitter();
      const baseline = once(packageWatch, 'baseline');
      jest.isolateModules(() => {
        const { BRAND } = jest.requireMock<typeof CurrentBrand>(
          '@canopy/brand/current',
        );
        const { getCanopyReleaseFlavor } = jest.requireActual<
          typeof AppIdentity
        >('../../lib/app-identity');
        const { linuxUpdateCopy } = jest.requireActual<typeof LinuxUpdateCopy>(
          '@canopy/desktop-shared/lib/linux-update-copy',
        );
        const installedUpdateNotifier = jest
          .requireActual<typeof InstalledNotification>(
            '../../updater/installed-update-notification',
          )
          .createInstalledUpdateNotifier({
            isAppFocused: () => focused,
            isRelaunchReady: () =>
              loaded.updater?.isInstalledUpdateRelaunchReady() === true,
            readOsNotificationsEnabled: () =>
              preference === 'unreadable'
                ? Promise.reject(new Error('preference authority unreadable'))
                : Promise.resolve(preference === 'enabled'),
            show,
            close,
            log: ignore,
            copy: linuxUpdateCopy(BRAND, getCanopyReleaseFlavor()).installed,
          });
        const backend = jest.requireActual<typeof InstalledPackage>(
          '../../updater/linux-installed-package',
        );
        const watch = backend.watchInstalledPackage;
        jest
          .spyOn(backend, 'watchInstalledPackage')
          .mockImplementation((options) => {
            loaded.watch = watch({
              ...options,
              onReadinessChange: (result) => {
                options.onReadinessChange?.(result);
                packageWatch.emit(String(result));
              },
              onPoll: () => {
                options.onPoll?.();
                packageWatch.emit('polled');
              },
            });
            return loaded.watch;
          });
        loaded.updater = jest.requireActual<typeof Updater>('../../updater');
        loaded.updater.startUpdater(() => null, undefined, {
          isWorkflowDirty: () => false,
          linuxRoots: { dpkgDir: root, execPath },
          installedUpdateNotifier,
        });
        loaded.host = jest
          .requireActual<typeof UpdateHost>('../../updater/core-update-host')
          .createDesktopCoreUpdateHost();
      });
      const { updater, host: updateHost } = loaded;
      if (!updater || !updateHost)
        throw new Error('The updater did not start.');
      cleanups.push(async () => {
        updater.stopUpdater();
        await loaded.watch?.readNow();
      });
      await baseline;
      await loaded.watch?.readNow();
      const host = await computers({ updateHost });
      const controller = await host.controller();
      await greet(controller);
      await subscribe(controller);
      const polled = once(packageWatch, 'polled');
      const changed = once(packageWatch, 'installed-changed');
      install('1.23.0');
      await jest.advanceTimersByTimeAsync(62_000);
      await polled;
      await jest.advanceTimersByTimeAsync(62_000);
      await changed;
      await loaded.watch?.readNow();
      expect(updater.isInstalledUpdateRelaunchReady()).toBe(true);
      expect(updater.getUpdateState()).toMatchObject({
        phase: 'downloaded',
        info: { version: '1.23.0', installedByPackageManager: true },
      });
      const installed = { component: 'desktop', availableVersion: '1.23.0' };
      expect(await call(controller, 'core.update.status.get')).toMatchObject({
        ok: true,
        result: { components: [installed] },
      });
      await flushRelay();
      expect(host.events.at(-1)).toMatchObject({
        frame: { kind: 'item', item: installed },
      });
      await jest.advanceTimersByTimeAsync(62_000);
      await loaded.watch?.readNow();
      expect(show).toHaveBeenCalledTimes(notices);
      updater.stopUpdater();
      expect(close).toHaveBeenCalledTimes(notices);
    },
  );
});

describe('choosing a version to install', () => {
  const FLOOR_REFUSAL =
    "Couldn't switch to internal-513. Versions before internal-514 can lose your file comments, so choose internal-514 or newer.";
  const Versions = z.object({
    items: z.array(z.object({ tag: z.string() })),
    nextCursor: z.string().nullable(),
  });

  function internalUpdater(
    platform: 'darwin' | 'linux' = 'darwin',
    pages: Array<string[] | null> = [
      ['internal-513', 'internal-514', 'internal-600'],
    ],
  ): {
    update: Required<
      Pick<CanopyApi['update'], 'checkForVersion' | 'listVersions'>
    >;
    updater: typeof Updater;
    autoUpdater: EventEmitter &
      Record<
        'setFeedURL' | 'checkForUpdates' | 'downloadUpdate' | 'quitAndInstall',
        jest.Mock
      > & {
        allowDowngrade: boolean;
        logger?: { error: (message: string) => void };
      };
    macUpdater: EventEmitter;
    requested: string[];
  } {
    replaceGlobal(globalThis, '__CANOPY_RELEASE_FLAVOR__', 'internal');
    const macUpdater = new EventEmitter();
    const autoUpdater = Object.assign(new EventEmitter(), {
      allowDowngrade: false,
      allowPrerelease: false,
      setFeedURL: jest.fn(),
      checkForUpdates: jest.fn(() => Promise.resolve(null)),
      downloadUpdate: jest.fn(() => Promise.resolve([])),
      quitAndInstall: jest.fn(),
    });
    const requested: string[] = [];
    const window = localWindow(
      {
        app: { getVersion: () => '9999.0.0-internal.600' },
        autoUpdater: macUpdater,
      },
      (_channel, _args, local) => local(),
    );
    mockModules({
      '@canopy/core-platform': platformMock(platform),
      'electron-updater': () => ({
        __esModule: true,
        default: { autoUpdater },
        autoUpdater,
      }),
      '../../updater/linux-manual-update': () => ({
        ...jest.requireActual<typeof LinuxManualUpdate>(
          '../../updater/linux-manual-update',
        ),
        detectLinuxInstallSource: (): Promise<{
          kind: string;
          packageName: string;
        }> =>
          Promise.resolve({
            kind: 'deb',
            packageName: 'unstoppable-code-desktop',
          }),
        installedLinuxPackageArchitecture: (): Promise<string> =>
          Promise.resolve('x64'),
      }),
      '@canopy/core-runtime/node/agent/session': idleAgentsMock,
      '../../lib/github-auth': () => ({
        resolveGitHubToken: (): Promise<string> =>
          Promise.resolve('test-token'),
      }),
    });
    const loaded: { updater?: typeof Updater } = {};
    window.load(() => {
      loaded.updater = jest.requireActual<typeof Updater>('../../updater');
    });
    const { updater } = loaded;
    if (!updater) throw new Error('The updater did not load.');
    cleanups.push(() => updater.stopUpdater());
    const { BRAND } = jest.requireActual<typeof CurrentBrand>(
      '@canopy/brand/current',
    );
    const { getBrandUpdateChannelFilename, getBrandUpdateChannelName } =
      jest.requireActual<typeof BrandProvider>(
        '../../updater/brand-github-provider',
      );
    const assets = (['darwin', 'win32', 'linux'] as const).map((feed) => ({
      name: getBrandUpdateChannelFilename(
        getBrandUpdateChannelName(BRAND),
        feed,
      ),
    }));
    const release = (tag: string): object => ({
      tag_name: tag,
      draft: false,
      prerelease: true,
      assets,
    });
    jest.spyOn(globalThis, 'fetch').mockImplementation((input) => {
      const url = input instanceof Request ? input.url : String(input);
      requested.push(url);
      const answer = (body: unknown, headers = {}): Promise<Response> =>
        Promise.resolve(new Response(JSON.stringify(body), { headers }));
      const tag = /\/releases\/tags\/([^/?]+)/.exec(url)?.[1];
      if (tag) return answer(release(decodeURIComponent(tag)));
      const page = Number(/[?&]page=(\d+)/.exec(url)?.[1] ?? '1');
      const tags = pages[page - 1];
      if (!tags) return Promise.resolve(new Response('', { status: 503 }));
      return answer(
        tags.map(release),
        page < pages.length
          ? {
              link: `<https://api.github.com/repositories/1/releases?per_page=100&page=${page + 1}>; rel="next"`,
            }
          : {},
      );
    });
    const { update } = z
      .object({
        update: z.object({
          checkForVersion:
            callable<NonNullable<CanopyApi['update']['checkForVersion']>>(),
          listVersions:
            callable<NonNullable<CanopyApi['update']['listVersions']>>(),
        }),
      })
      .parse(window.exposed.get('api'));
    return { update, updater, autoUpdater, macUpdater, requested };
  }

  it.each(['darwin', 'linux'] as const)(
    'refuses a version that would lose file comments before asking for it, on %s',
    async (platform) => {
      const { update, autoUpdater, requested } = internalUpdater(platform);
      await expect(
        update.checkForVersion({ tag: 'internal-513' }),
      ).rejects.toThrow(FLOOR_REFUSAL);
      expect(requested).toEqual([]);
      expect(autoUpdater.allowDowngrade).toBe(false);
      expect(autoUpdater.setFeedURL).not.toHaveBeenCalled();
      if (platform === 'linux') return;
      await update.checkForVersion({ tag: 'internal-514' });
      expect(autoUpdater.allowDowngrade).toBe(true);
      expect(autoUpdater.setFeedURL).toHaveBeenCalledTimes(1);
    },
  );

  const OLD_LINE = ['internal-513', 'internal-512'];
  it.each<
    [
      string,
      {
        pages: Array<string[] | null>;
        query?: string;
        shown: string[][];
        cursor: string | null;
        read: number[];
      },
    ]
  >([
    [
      'without unsupported ones',
      {
        pages: [['internal-513', 'internal-514', 'internal-600']],
        shown: [['internal-514', 'internal-600']],
        cursor: null,
        read: [1],
      },
    ],
    [
      'found before a page failed, ready to retry it',
      {
        pages: [['internal-600', 'internal-599', 'internal-513'], null],
        shown: [['internal-600', 'internal-599']],
        cursor: '2',
        read: [1, 2],
      },
    ],
    [
      'up to a page of old ones, and more on request',
      {
        pages: [['internal-600'], OLD_LINE, ['internal-550']],
        shown: [['internal-600'], ['internal-550']],
        cursor: null,
        read: [1, 2, 3],
      },
    ],
    [
      'matching a search past a page of old ones',
      {
        pages: [['internal-600'], OLD_LINE, ['internal-550']],
        query: '550',
        shown: [['internal-550']],
        cursor: null,
        read: [1, 2, 3],
      },
    ],
    [
      'past a page of other releases',
      {
        pages: [
          ['internal-600'],
          ['v1.30.0-rc.2', 'v1.30.0-rc.1'],
          ['internal-550'],
        ],
        shown: [['internal-600', 'internal-550']],
        cursor: null,
        read: [1, 2, 3],
      },
    ],
  ])(
    'lists versions %s',
    async (_name, { pages, query, shown, cursor, read }) => {
      const { update, requested } = internalUpdater('darwin', pages);
      let next: string | null = null;
      for (const tags of shown) {
        const listed = Versions.parse(
          await update.listVersions({
            ...(query ? { query } : {}),
            ...(next ? { cursor: next } : {}),
          }),
        );
        expect(listed.items.map((item) => item.tag)).toEqual(tags);
        next = listed.nextCursor;
      }
      expect(next).toBe(cursor);
      expect(
        requested.flatMap((url) =>
          [...url.matchAll(/\/releases\?.*[?&]page=(\d+)/g)].map((match) =>
            Number(match[1]),
          ),
        ),
      ).toEqual(read);
    },
  );

  it.each([true, false])(
    'offers the restart on macOS only once macOS took the update (%s)',
    async (accepted) => {
      const { update, updater, autoUpdater, macUpdater } = internalUpdater();
      const info = { version: '9999.0.0-internal.514' };
      const beforeInstall = jest.fn(() => Promise.resolve());
      autoUpdater.checkForUpdates.mockImplementation(() => {
        autoUpdater.emit('update-available', info);
        return Promise.resolve(null);
      });
      const downloading = new Promise<void>((resolve) => {
        autoUpdater.downloadUpdate.mockImplementation(() => {
          autoUpdater.emit('update-downloaded', info);
          resolve();
          return Promise.resolve([]);
        });
      });
      updater.startUpdater(() => null, beforeInstall);
      await update.checkForVersion({ tag: 'internal-514' });
      const download = updater.downloadUpdate().then(
        () => null,
        (error: unknown) => error,
      );
      await downloading;
      await new Promise((resolve) => setImmediate(resolve));
      expect(updater.getUpdateState().phase).not.toBe('downloaded');
      await expect(updater.installUpdate()).rejects.toThrow(
        'No downloaded update is ready to install.',
      );
      expect(beforeInstall).not.toHaveBeenCalled();
      expect(updater.installsUpdateOnQuit()).toBe(false);
      if (accepted) {
        macUpdater.emit('update-downloaded');
        expect(await download).toBeNull();
        expect(updater.getUpdateState()).toMatchObject({
          phase: 'downloaded',
          info: { version: 'internal-514' },
        });
        await updater.installUpdate();
        expect(beforeInstall).toHaveBeenCalledTimes(1);
        expect(autoUpdater.quitAndInstall).toHaveBeenCalledTimes(1);
        autoUpdater.emit('update-not-available');
        expect(updater.installsUpdateOnQuit()).toBe(true);
        autoUpdater.emit('error', new Error('The next download failed'));
        expect(updater.getUpdateState().phase).toBe('error');
        expect(updater.installsUpdateOnQuit()).toBe(true);
      } else {
        const message = 'The update could not be read';
        const warn = jest.spyOn(mainLogger.default, 'warn');
        macUpdater.emit('error', new Error(message));
        expect(await download).toEqual(new Error(message));
        expect(warn).toHaveBeenCalledWith(`Update failed: ${message}`);
        warn.mockRestore();
        expect(updater.getUpdateState()).toMatchObject({
          phase: 'error',
          message,
        });
        expect(updater.installsUpdateOnQuit()).toBe(false);
        expect(autoUpdater.quitAndInstall).not.toHaveBeenCalled();
      }
    },
  );

  it.each([
    [
      'a signed download URL and response headers',
      '403 "method: GET url: https://cdn.example/app.zip?sig=made-up-sig&jwt=made-up-jwt"\nset-cookie: made-up-cookie',
      '403 "method: GET url: https://cdn.example/app.zip"',
    ],
    [
      'a GitHub token',
      `Refused for ghp_${'a1B2'.repeat(9)}`,
      'Refused for <redacted-token>',
    ],
    [
      'a home folder',
      "ENOENT: open '/Users/someone/Library/Caches/update.zip'",
      "ENOENT: open '<user-home>/Library/Caches/update.zip'",
    ],
  ])('keeps %s out of the log', (_name, message, logged) => {
    const { updater, autoUpdater } = internalUpdater();
    updater.startUpdater(
      () => null,
      () => Promise.resolve(),
    );
    const warn = jest.spyOn(mainLogger.default, 'warn').mockImplementation();
    const error = jest.spyOn(mainLogger.default, 'error').mockImplementation();
    cleanups.push(() => {
      warn.mockRestore();
      error.mockRestore();
    });
    autoUpdater.emit('error', new Error(message));
    autoUpdater.logger?.error(message);
    expect(warn).toHaveBeenCalledWith(`Update failed: ${logged}`);
    expect(error).toHaveBeenLastCalledWith('Updater error', logged);
    expect(updater.getUpdateState()).toMatchObject({ phase: 'error', message });
  });
});

it('opens this computer’s own system updater from a paired computer’s window', async () => {
  const pairedRequests: string[] = [];
  const localRequests: string[] = [];
  const { connection, deviceId } = await computers({
    controller: HOST_VERSION,
    invoke: (channel) => {
      pairedRequests.push(channel);
      return channel === IPC_CHANNELS.preferencesLoad
        ? Promise.resolve({ theme: 'dark' })
        : refuse();
    },
  });
  connection.keepConnected();
  await waitUntil(() => connection.status === 'connected', 'connected');
  replaceGlobal(process, 'argv', [
    ...process.argv,
    encodeRemoteWindowArgument({
      deviceId,
      name: 'Studio',
      platform: 'darwin',
    }),
  ]);
  const window = localWindow({ app: {} }, (channel, args, local) => {
    if (channel === IPC_CHANNELS.remoteControlInvoke) {
      const [remoteChannel, remoteArgs] = z
        .tuple([z.string(), z.array(z.unknown())])
        .parse(args);
      return connection.invoke(remoteChannel, remoteArgs);
    }
    localRequests.push(channel);
    return local();
  });
  const PAMAC = '/usr/bin/pamac-manager';
  const child = Object.assign(new EventEmitter(), { unref: jest.fn() });
  const spawn = jest.fn(() => {
    queueMicrotask(() => child.emit('spawn'));
    return child;
  });
  const source = {
    kind: 'pacman',
    packageName: 'unstoppable-code-desktop',
    version: '1.2.5-1',
  };
  mockModules({
    '@canopy/brand/current': brandMock,
    '@canopy/core-platform': platformMock('linux'),
    'node:fs/promises': () => {
      const fs = jest.requireActual<typeof Fs>('node:fs/promises');
      return {
        ...fs,
        stat: (
          path: string,
        ): Promise<{ isFile: () => true }> | Promise<Stats> =>
          path === PAMAC
            ? Promise.resolve({ isFile: () => true })
            : fs.stat(path),
        access: (path: string, mode?: number): Promise<void> =>
          path === PAMAC ? Promise.resolve() : fs.access(path, mode),
      };
    },
    'node:child_process': () => ({
      ...jest.requireActual<typeof ChildProcess>('node:child_process'),
      spawn,
    }),
    '../../updater': () => ({
      getUpdateState: (): { phase: string } => ({ phase: 'idle' }),
      checkForVersion: jest.fn(),
      listTargetUpdateVersions: jest.fn(),
      reportRendererBusyState: jest.fn(),
    }),
    '../../updater/linux-manual-update': () => ({
      ...jest.requireActual<typeof LinuxManualUpdate>(
        '../../updater/linux-manual-update',
      ),
      probeLinuxInstallSource: (): Promise<{
        ownedPath: string;
        kind: string;
        packageName: string;
        version: string;
      }> => Promise.resolve({ ...source, ownedPath: process.execPath }),
      detectLinuxInstallSource: (): Promise<{
        kind: string;
        packageName: string;
        version: string;
      }> => Promise.resolve(source),
    }),
  });
  window.load();
  const api = z
    .object({
      loadPreferences: callable<CanopyApi['loadPreferences']>(),
      update: z.object({
        getLinuxPackageStatus:
          callable<CanopyApi['update']['getLinuxPackageStatus']>(),
        openSystemUpdater: callable<CanopyApi['update']['openSystemUpdater']>(),
      }),
    })
    .parse(window.exposed.get('api'));
  expect(window.exposed.get('platform')).toBe('darwin');
  expect(await api.loadPreferences()).toMatchObject({ theme: 'dark' });
  expect(await api.update.getLinuxPackageStatus()).toMatchObject({
    state: 'pacman',
    status: { manager: 'pacman', systemUpdater: 'pamac-manager' },
  });
  expect(await api.update.openSystemUpdater()).toEqual({ opened: true });
  expect(localRequests).toEqual([
    IPC_CHANNELS.updateGetLinuxPackageStatus,
    IPC_CHANNELS.updateOpenSystemUpdater,
  ]);
  expect(pairedRequests).toEqual([IPC_CHANNELS.preferencesLoad]);
  expect(spawn).toHaveBeenCalledTimes(1);
  expect(spawn).toHaveBeenCalledWith(
    PAMAC,
    ['--updates'],
    expect.objectContaining({ detached: true, stdio: 'ignore' }),
  );
});
