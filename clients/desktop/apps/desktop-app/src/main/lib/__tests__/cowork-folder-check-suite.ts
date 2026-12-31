import fs, { mkdir } from 'node:fs/promises';
import {
  CanopyClientError,
  type CanopyAuthorityConnection,
  type CanopyLeaseClient,
} from '@canopy/core-client';
import type {
  CanopyCallerDescriptor,
  CoworkFolderStatus,
} from '@canopy/protocol/canopy-core';
import { createCoworkFolderAdapter } from '../../canopy-runtime/cowork-folder-adapter';
import { LOCAL_DESKTOP_AUTHORITY_ID } from '../../canopy-runtime/desktop-runtime-identity';
import * as access from '../../canopy-runtime/electron-daemon-access';
import {
  createElectronDaemonConnectionService,
  type ElectronDaemonSession,
} from '../../canopy-runtime/electron-daemon-connection';
import * as healthModule from '../../canopy-runtime/electron-daemon-health';
import {
  readWorkspaceListInDaemon,
  resetDaemonWorkspaceCursorsForTests,
} from '../daemon-workspace-read-route';
import * as w5Gate from '../w5-flip-gate';
import { COWORK_PROJECT, withApp } from './background-service-idle-room-suite';

const AUTHORITY = 'daemon-auth';
const CHECK = 'core.workspace.cowork.folder.check';
const SHARED_READ = 'electron-main:session-snapshot';
const OTHER_WINDOWS = 20;
const LIMIT_MS = 5_000;
const TEMPORARY = {
  payload: { kind: 'unavailable', retry: { kind: 'same_request' } },
};
const PRESENT: CoworkFolderStatus = {
  kind: 'external',
  status: 'present',
  folderName: 'work-folder',
};

type Client = CanopyLeaseClient &
  CanopyAuthorityConnection & {
    readonly manifest: { has(section: string, name: string): boolean };
    readonly query: (
      name: string,
      params?: unknown,
      options?: { readonly signal?: AbortSignal },
    ) => Promise<unknown>;
  };

interface Service {
  readonly health: healthModule.ElectronDaemonHealth;
  readonly dials: () => number;
  readonly checks: () => number;
  readonly checkStarted: Promise<void>;
  readonly answer: () => void;
  readonly drop: () => void;
  readonly openShared: () => Promise<ElectronDaemonSession<Client>>;
  readonly untilFree: (session: object) => Promise<boolean>;
}

const windowCaller = (id: number): CanopyCallerDescriptor => ({
  principalId: 'local-desktop-user',
  clientInstanceId: `electron-web-contents:${id}`,
  authorityId: LOCAL_DESKTOP_AUTHORITY_ID,
  interfaceKind: 'desktop',
  grants: ['core.workspace.read'],
});
const pairedDevice: CanopyCallerDescriptor = {
  ...windowCaller(1),
  principalId: 'remote-device:laptop',
  clientInstanceId: 'remote-bridge:1',
};

const check = (caller: CanopyCallerDescriptor): Promise<CoworkFolderStatus> =>
  createCoworkFolderAdapter()[CHECK](
    { workspaceId: COWORK_PROJECT },
    { caller },
  );

const failed = (
  kind: 'unavailable' | 'cancelled',
  message: string,
): CanopyClientError =>
  new CanopyClientError({ kind, message, retry: { kind: 'never' } });
const refused = (): CanopyClientError =>
  failed('unavailable', 'The connection is closed.');

interface Watched {
  result: unknown;
}

function watch(promise: Promise<unknown>): Watched {
  const watched: Watched = { result: 'waiting' };
  const settle = (result: unknown): void => {
    watched.result = result;
  };
  void promise.then(settle, settle);
  return watched;
}

async function withFakeTimeouts(run: () => Promise<void>): Promise<void> {
  jest.useFakeTimers({
    doNotFake: [
      'Date',
      'hrtime',
      'nextTick',
      'performance',
      'queueMicrotask',
      'setImmediate',
      'clearImmediate',
      'setInterval',
      'clearInterval',
    ],
  });
  try {
    await run();
  } finally {
    jest.useRealTimers();
  }
}

async function withStuckFolder(
  folder: string,
  run: (stuck: {
    readonly asked: Promise<void>;
    readonly release: () => void;
  }) => Promise<void>,
): Promise<void> {
  const stat = fs.stat;
  const found = await stat(folder);
  let ask = (): void => undefined;
  const asked = new Promise<void>((resolve) => {
    ask = resolve;
  });
  let release = (): void => undefined;
  const released = new Promise<void>((resolve) => {
    release = resolve;
  });
  const spy = jest.spyOn(fs, 'stat').mockImplementation(
    new Proxy(stat, {
      apply(target, receiver, args): unknown {
        if (args[0] !== folder) return Reflect.apply(target, receiver, args);
        ask();
        return released.then(() => found);
      },
    }),
  );
  try {
    await run({ asked, release });
  } finally {
    release();
    spy.mockRestore();
  }
}

function quietHealth(): healthModule.ElectronDaemonHealth {
  const health = healthModule.createElectronDaemonHealth({
    warn: () => undefined,
    info: () => undefined,
  });
  health.setConsumerEnabled('workspace_reads', true);
  return health;
}

async function through<T>(
  service: unknown,
  authorityId: string,
  health: healthModule.ElectronDaemonHealth,
  run: () => Promise<T>,
): Promise<T> {
  const spies = [
    jest
      .spyOn(access, 'getElectronDaemonConnections')
      .mockReturnValue(
        service as ReturnType<typeof access.getElectronDaemonConnections>,
      ),
    jest
      .spyOn(access, 'getElectronDaemonFilesContext')
      .mockResolvedValue({ authorityId, canonicalDataRoot: '/data' }),
    jest.spyOn(healthModule, 'getElectronDaemonHealth').mockReturnValue(health),
    jest.spyOn(w5Gate, 'isW5DaemonFlipCompiled').mockReturnValue(true),
  ];
  try {
    return await run();
  } finally {
    for (const spy of spies) spy.mockRestore();
    resetDaemonWorkspaceCursorsForTests();
  }
}

async function withService(
  options: {
    readonly reachable?: boolean;
    readonly offered?: boolean;
    readonly held?: boolean;
  },
  run: (service: Service) => Promise<void>,
): Promise<void> {
  const health = quietHealth();
  const owner = new AbortController();
  const connections: AbortController[] = [];
  let dials = 0;
  let checks = 0;
  let started = (): void => undefined;
  const checkStarted = new Promise<void>((resolve) => {
    started = resolve;
  });
  let answer = (): void => undefined;
  const answered = new Promise<void>((resolve) => {
    answer = resolve;
  });
  const connect = (): Client => {
    const connection = new AbortController();
    connections.push(connection);
    let revision = 0;
    const instruction: jest.Mock = jest.fn(() => {
      revision += 1;
      return Promise.resolve({
        leaseId: `lease-${connections.length}`,
        revision,
        renewAfterMs: 15_000,
        expiresAt: new Date(Date.now() + 60_000).toISOString(),
      });
    });
    return {
      identity: { authorityId: AUTHORITY, profile: 'core' },
      signal: connection.signal,
      manifest: {
        has: (_section, name) => name !== CHECK || options.offered !== false,
      },
      instruction,
      query: async (name, _params, { signal } = {}) => {
        if (name !== CHECK) return { items: [], nextCursor: null };
        checks += 1;
        started();
        if (!options.held) return PRESENT;
        await new Promise<void>((resolve, reject) => {
          connection.signal.addEventListener('abort', () => reject(refused()), {
            once: true,
          });
          signal?.addEventListener(
            'abort',
            () => reject(failed('cancelled', 'The operation was cancelled.')),
            { once: true },
          );
          void answered.then(resolve);
        });
        return PRESENT;
      },
      close: () => {
        connection.abort();
        return Promise.resolve();
      },
    };
  };
  const service = createElectronDaemonConnectionService<Client>({
    enabled: true,
    authorityId: AUTHORITY,
    attach: () => {
      dials += 1;
      return options.reachable === false
        ? Promise.reject(refused())
        : Promise.resolve(connect());
    },
    onReachability: (event) => health.observe(event),
  });
  try {
    await through(service, AUTHORITY, health, () =>
      run({
        health,
        dials: () => dials,
        checks: () => checks,
        checkStarted,
        answer: () => answer(),
        drop: () => {
          for (const connection of connections.slice()) connection.abort();
        },
        openShared: () =>
          service.get(
            {
              ...windowCaller(1),
              clientInstanceId: SHARED_READ,
              authorityId: AUTHORITY,
            },
            owner.signal,
          ),
        untilFree: (session) =>
          service.idle?.(session, owner.signal) ?? Promise.resolve(false),
      }),
    );
  } finally {
    owner.abort();
    await service.dispose();
  }
}

export function registerCoworkFolderCheckSuite(): void {
  describe('checking the folder of a Cowork project before a send (CAN-9905)', () => {
    const posixIt = process.platform === 'win32' ? it.skip : it;
    posixIt(
      'reports a folder that is gone, and one that is back, over the connection the app already has open',
      () =>
        withApp(async (app) => {
          await app.open([SHARED_READ]);
          expect(app.connected()).toBe(1);
          await through(
            app.service,
            app.authorityId,
            quietHealth(),
            async () => {
              await expect(check(windowCaller(1))).resolves.toMatchObject({
                kind: 'external',
                status: 'missing',
                folderName: 'work-folder',
              });
              await mkdir(app.coworkFolder);
              await expect(check(windowCaller(1))).resolves.toEqual(PRESENT);
            },
          );
          expect(app.connected()).toBe(1);
        }),
    );

    it('opens one connection for two windows and a paired device that check at once, and the app goes on using it', () =>
      withService({}, async ({ dials, openShared }) => {
        await expect(
          Promise.all(
            [windowCaller(1), windowCaller(2), pairedDevice].map(check),
          ),
        ).resolves.toEqual([PRESENT, PRESENT, PRESENT]);
        await openShared();
        expect(dials()).toBe(1);
      }));

    it("answers one window's check however many other windows read their projects meanwhile", () =>
      withService({ held: true }, async ({ checkStarted, answer }) => {
        const first = check(windowCaller(1)).catch((error: unknown) => error);
        await checkStarted;
        for (let id = 2; id < 2 + OTHER_WINDOWS; id += 1)
          await readWorkspaceListInDaemon({}, windowCaller(id), false, () =>
            Promise.reject(new Error('Read in process')),
          );
        answer();
        await expect(first).resolves.toEqual(PRESENT);
      }));

    it.each([
      { state: 'is known to be down', down: true, sent: 0, latched: true },
      {
        state: "can't be reached",
        options: { reachable: false },
        sent: 0,
        latched: true,
      },
      {
        state: 'is too old for the check',
        options: { offered: false },
        sent: 0,
        latched: false,
      },
      {
        state: 'drops the connection during the check',
        options: { held: true },
        drops: true,
        sent: 1,
        latched: false,
      },
    ])(
      'refuses the check as a temporary error when the service $state',
      ({ options = {}, down, drops, sent, latched }) =>
        withService(options, async (service) => {
          if (down)
            service.health.observe({
              kind: 'unreachable',
              reason: 'start_failed',
            });
          const outcome = expect(check(windowCaller(1))).rejects.toMatchObject(
            TEMPORARY,
          );
          if (drops) {
            await service.checkStarted;
            service.drop();
          }
          await outcome;
          expect(service.checks()).toBe(sent);
          expect(service.health.isLatched()).toBe(latched);
        }),
    );

    it('gives up on a check that gets no answer in 5 seconds, and leaves the shared connection free for other calls', () =>
      withService({ held: true }, (service) =>
        withFakeTimeouts(async () => {
          const noted = jest.spyOn(service.health, 'noteFallback');
          const shared = await service.openShared();
          const first = watch(check(windowCaller(1)));
          await service.checkStarted;
          const free = watch(service.untilFree(shared));
          await jest.advanceTimersByTimeAsync(LIMIT_MS - 1);
          expect([first.result, free.result]).toEqual(['waiting', 'waiting']);

          await jest.advanceTimersByTimeAsync(1);
          expect(first.result).toMatchObject(TEMPORARY);
          expect(free.result).toBe(true);
          expect(noted).not.toHaveBeenCalled();
          expect(service.health.isLatched()).toBe(false);
          await expect(
            shared.client.query('core.workspace.list'),
          ).resolves.toEqual({ items: [], nextCursor: null });

          service.answer();
          await expect(check(windowCaller(1))).resolves.toEqual(PRESENT);
          expect(first.result).toMatchObject(TEMPORARY);
          expect(service.dials()).toBe(1);
        }),
      ));

    posixIt(
      'gives up on a folder that never answers a real service, and goes on over the same connection after the late answer',
      () =>
        withApp(async (app) => {
          await app.open([SHARED_READ]);
          await mkdir(app.coworkFolder);
          const health = quietHealth();
          await through(app.service, app.authorityId, health, () =>
            withStuckFolder(app.coworkFolder, async ({ asked, release }) => {
              await withFakeTimeouts(async () => {
                const first = watch(check(windowCaller(1)));
                await asked;
                await jest.advanceTimersByTimeAsync(LIMIT_MS);
                expect(first.result).toMatchObject(TEMPORARY);
              });
              expect(health.isLatched()).toBe(false);
              await expect(
                readWorkspaceListInDaemon({}, windowCaller(1), false, () =>
                  Promise.reject(new Error('Read in process')),
                ),
              ).resolves.toHaveProperty('items');

              const connected = app.connected();
              release();
              await expect(check(windowCaller(1))).resolves.toEqual(PRESENT);
              await expect(check(windowCaller(1))).resolves.toEqual(PRESENT);
              expect(app.connected()).toBe(connected);
            }),
          );
        }),
    );

    it('returns an answer that comes just before the limit, and leaves no timer behind', () =>
      withService({ held: true }, (service) =>
        withFakeTimeouts(async () => {
          await service.openShared();
          await jest.advanceTimersByTimeAsync(0);
          const timers = jest.getTimerCount();
          const first = watch(check(windowCaller(1)));
          await service.checkStarted;
          await jest.advanceTimersByTimeAsync(LIMIT_MS - 1);
          service.answer();
          await jest.advanceTimersByTimeAsync(0);
          expect(first.result).toEqual(PRESENT);
          expect(jest.getTimerCount()).toBe(timers);
        }),
      ));

    it('still reports a connection that is lost before the limit', () =>
      withService({ held: true }, (service) =>
        withFakeTimeouts(async () => {
          const noted = jest.spyOn(service.health, 'noteFallback');
          const first = watch(check(windowCaller(1)));
          await service.checkStarted;
          await jest.advanceTimersByTimeAsync(LIMIT_MS - 1);
          service.drop();
          await jest.advanceTimersByTimeAsync(0);
          expect(first.result).toMatchObject(TEMPORARY);
          expect(noted.mock.calls).toEqual([
            ['workspace_reads', 'connection_lost'],
          ]);
          expect(service.health.isLatched()).toBe(false);
        }),
      ));
  });
}
