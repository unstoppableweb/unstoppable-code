import { mkdir } from 'node:fs/promises';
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
import { resetDaemonWorkspaceCursorsForTests } from '../daemon-workspace-read-route';
import * as w5Gate from '../w5-flip-gate';
import { COWORK_PROJECT, withApp } from './background-service-idle-room-suite';

const AUTHORITY = 'daemon-auth';
const CHECK = 'core.workspace.cowork.folder.check';
const SHARED_READ = 'electron-main:session-snapshot';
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
  describe('checking the folder of a Cowork project before a send', () => {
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

    it.each([
      { state: 'is known to be down', down: true },
      { state: "can't be reached", options: { reachable: false } },
      { state: 'is too old for the check', options: { offered: false } },
      {
        state: 'drops the connection during the check',
        options: { held: true },
        drops: true,
      },
    ])(
      'refuses the check as a temporary error when the service $state',
      ({ options = {}, down, drops }) =>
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
        }),
    );

    it('gives up on a check that gets no answer in 5 seconds, and leaves the shared connection free for other calls', () =>
      withService({ held: true }, (service) =>
        withFakeTimeouts(async () => {
          const shared = await service.openShared();
          const first = watch(check(windowCaller(1)));
          await service.checkStarted;
          const free = watch(service.untilFree(shared));
          await jest.advanceTimersByTimeAsync(LIMIT_MS - 1);
          expect([first.result, free.result]).toEqual(['waiting', 'waiting']);

          await jest.advanceTimersByTimeAsync(1);
          expect(first.result).toMatchObject(TEMPORARY);
          expect(free.result).toBe(true);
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
  });
}
