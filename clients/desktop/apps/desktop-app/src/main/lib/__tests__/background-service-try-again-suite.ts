import {
  attachOrStartCanopyDaemon,
  type CanopyDaemonSupervisor,
  type CanopySpawnedDaemon,
} from '@canopy/core-client/node';
import type {
  CanopyAuthorityConnection,
  CanopyLeaseClient,
} from '@canopy/core-client';
import type { CanopyCallerDescriptor } from '@canopy/protocol/canopy-core';
import {
  createElectronDaemonConnectionService,
  type ElectronDaemonConnectionService,
  markUnreachable,
} from '../../canopy-runtime/electron-daemon-connection';
import {
  createElectronDaemonHealth,
  type ElectronDaemonHealth,
} from '../../canopy-runtime/electron-daemon-health';
import {
  retryPastEndedElectronDaemonLease,
  waitForElectronDaemonRetryLease,
} from '../../canopy-runtime/electron-daemon-retry-lease';

type Client = CanopyLeaseClient & CanopyAuthorityConnection;

const AUTHORITY = 'daemon-auth';
const CALLER: CanopyCallerDescriptor = {
  principalId: 'local-desktop-user',
  clientInstanceId: 'electron-web-contents:7',
  authorityId: AUTHORITY,
  interfaceKind: 'desktop',
  grants: [],
};
const DAEMON_PID = 4242;
const RECONNECT_BUDGET_MS = 30_000;

function quietHealth(): ElectronDaemonHealth {
  const health = createElectronDaemonHealth({
    warn: () => undefined,
    info: () => undefined,
  });
  health.setConsumerEnabled('files_reads', true);
  return health;
}

function connectedClient(leaseId: string): {
  readonly client: Client;
  drop(): void;
} {
  const connection = new AbortController();
  let revision = 0;
  const instruction: jest.Mock = jest.fn(() => {
    revision += 1;
    return Promise.resolve({
      leaseId,
      revision,
      renewAfterMs: 15_000,
      expiresAt: new Date(Date.now() + 60_000).toISOString(),
    });
  });
  const client: Client = {
    identity: { authorityId: AUTHORITY, profile: 'core' },
    signal: connection.signal,
    instruction,
    close: () => {
      connection.abort();
      return Promise.resolve();
    },
  };
  return { client, drop: () => connection.abort() };
}

function startingDaemon(): {
  readonly supervisor: CanopyDaemonSupervisor;
  readonly events: string[];
} {
  const events: string[] = [];
  let retained: CanopySpawnedDaemon | undefined;
  let exit: (result: { code: null; signal: string }) => void = () => undefined;
  return {
    events,
    supervisor: {
      inspectProcess: () => Promise.resolve({ startIdentity: 'daemon-start' }),
      spawnDaemon: () => {
        events.push('spawned');
        return Promise.resolve({
          pid: DAEMON_PID,
          exited: new Promise<{ code: null; signal: string }>((resolve) => {
            exit = resolve;
          }),
        });
      },
      commitDaemon: () => {
        events.push('connected');
        retained = undefined;
      },
      retainDaemon: (daemon) => {
        retained = daemon;
      },
      retainedDaemon: () =>
        retained ? { daemon: retained, expired: false } : undefined,
      terminateDaemon: () => {
        events.push('stopped');
        exit({ code: null, signal: 'SIGTERM' });
        return Promise.resolve();
      },
    },
  };
}

const PUBLISHED = {
  version: 1,
  pid: DAEMON_PID,
  startIdentity: 'daemon-start',
  endpoint: { kind: 'socket', path: '/data/core.sock' },
  protocolRange: { min: 1, max: 1 },
  buildVersion: 'test',
  tokenRef: '/data/core.token',
};
const FAILED_START_MS = 800;

function failingService(): {
  readonly service: ElectronDaemonConnectionService<Client>;
  readonly starts: () => number;
} {
  let starts = 0;
  return {
    starts: () => starts,
    service: createElectronDaemonConnectionService<Client>({
      enabled: true,
      authorityId: AUTHORITY,
      attach: async () => {
        starts += 1;
        await new Promise((resolve) => setTimeout(resolve, FAILED_START_MS));
        throw markUnreachable(new Error('spawn ENOENT'), 'start_failed');
      },
    }),
  };
}

function missingService(): {
  readonly service: ElectronDaemonConnectionService<Client>;
  readonly starts: () => number;
  readonly install: () => void;
} {
  let starts = 0;
  let installed = false;
  let published = false;
  let holder: object | undefined;
  const supervisor: CanopyDaemonSupervisor = {
    inspectProcess: () => Promise.resolve({ startIdentity: 'daemon-start' }),
    spawnDaemon: async () => {
      starts += 1;
      const found = installed;
      await new Promise((resolve) => setTimeout(resolve, FAILED_START_MS));
      if (!found) throw new Error('spawn ENOENT');
      published = true;
      return { pid: DAEMON_PID, exited: new Promise(() => undefined) };
    },
    terminateDaemon: () => Promise.resolve(),
  };
  return {
    starts: () => starts,
    install: () => {
      installed = true;
    },
    service: createElectronDaemonConnectionService<Client>({
      enabled: true,
      authorityId: AUTHORITY,
      attach: async (signal) => {
        const launched = await attachOrStartCanopyDaemon<Client>({
          dataRoot: '/data',
          dataRootHash: 'c'.repeat(64),
          runtimeMode: 'dev',
          daemon: { executable: '/app/daemon' },
          platform: 'darwin',
          protocolVersions: [1],
          signal,
          ports: {
            supervisor,
            claim: {
              tryAcquire: () => {
                if (holder) return Promise.resolve({ kind: 'held' });
                holder = {};
                return Promise.resolve({ kind: 'acquired', handle: holder });
              },
              release: (handle) => {
                if (handle === holder) holder = undefined;
                return Promise.resolve('released');
              },
            },
            descriptor: {
              read: () => Promise.resolve(published ? PUBLISHED : null),
              readToken: () => Promise.resolve('b'.repeat(64)),
            },
          },
          attach: () => Promise.resolve(connectedClient('lease').client),
          dispose: (client) => client.close(),
        });
        return launched.value;
      },
    }),
  };
}

const appCaller = (clientInstanceId: string): CanopyCallerDescriptor => ({
  ...CALLER,
  clientInstanceId,
});

export function registerBackgroundServiceTryAgainSuite(): void {
  describe('Try again while the app is already reconnecting (CAN-9913)', () => {
    beforeEach(() => {
      jest.useFakeTimers({
        doNotFake: ['nextTick', 'queueMicrotask', 'setImmediate'],
      });
    });
    afterEach(() => {
      jest.useRealTimers();
    });

    it('makes its own attempt after the automatic one it joined fails', async () => {
      const health = quietHealth();
      const attempts: string[] = [];
      let endAutomatic: (live: boolean) => void = () => undefined;
      health.setAutomaticRetry(() => {
        attempts.push('automatic');
        return new Promise((resolve) => {
          endAutomatic = resolve;
        });
      });
      health.observe({
        kind: 'unreachable',
        reason: 'reconnect_failed',
        mayPass: true,
      });
      await jest.advanceTimersByTimeAsync(15_000);
      expect(attempts).toEqual(['automatic']);

      const clicked = health.retry(() => {
        attempts.push('click');
        return Promise.resolve(true);
      });
      expect(health.getStatus()).toMatchObject({
        state: 'unavailable',
        retry: 'running',
      });
      endAutomatic(false);

      await expect(clicked).resolves.toMatchObject({
        state: 'ok',
        retry: 'idle',
      });
      expect(attempts).toEqual(['automatic', 'click']);
      health.stop();
    });

    it('reaches the service an older reconnect started, instead of that reconnect stopping it halfway', async () => {
      const health = quietHealth();
      const owner = new AbortController();
      const first = connectedClient('lease-first');
      const second = connectedClient('lease-second');
      const { supervisor, events } = startingDaemon();
      let started = false;
      let claimHeld = true;
      let published = false;
      const service = createElectronDaemonConnectionService<Client>({
        enabled: true,
        authorityId: AUTHORITY,
        hold: () => health.getHold(),
        recovery: health.recovery,
        retrySequence: () => health.getRetrySequence(),
        onReachability: (event) => health.observe(event),
        attach: async (signal) => {
          if (!started) {
            started = true;
            return first.client;
          }
          const launched = await attachOrStartCanopyDaemon<Client>({
            dataRoot: '/data',
            dataRootHash: 'a'.repeat(64),
            runtimeMode: 'dev',
            daemon: { executable: '/app/daemon' },
            platform: 'darwin',
            protocolVersions: [1],
            probeIntervalMs: 1_000,
            signal,
            ports: {
              supervisor,
              claim: {
                tryAcquire: () =>
                  Promise.resolve(
                    claimHeld
                      ? { kind: 'held' }
                      : { kind: 'acquired', handle: {} },
                  ),
                release: () => Promise.resolve('released'),
              },
              descriptor: {
                read: () => Promise.resolve(published ? PUBLISHED : null),
                readToken: () => Promise.resolve('b'.repeat(64)),
              },
            },
            attach: () => Promise.resolve(second.client),
            dispose: (client) => client.close(),
          });
          return launched.value;
        },
      });
      try {
        await service.get(CALLER, owner.signal);
        first.drop();
        await jest.advanceTimersByTimeAsync(10_000);
        expect(events).toEqual([]);
        claimHeld = false;
        await jest.advanceTimersByTimeAsync(5_000);
        expect(events).toEqual(['spawned']);

        const clicked = health.retry(async () => {
          await retryPastEndedElectronDaemonLease(async () =>
            waitForElectronDaemonRetryLease(
              await service.get(CALLER, owner.signal, { reprobe: true }),
            ),
          );
          return true;
        });
        await jest.advanceTimersByTimeAsync(RECONNECT_BUDGET_MS - 15_000);
        expect(events).toEqual(['spawned']);

        published = true;
        await jest.advanceTimersByTimeAsync(5_000);
        await expect(clicked).resolves.toMatchObject({
          state: 'ok',
          retry: 'idle',
        });
        expect(events).toEqual(['spawned', 'connected']);
      } finally {
        owner.abort();
        health.stop();
        await jest.advanceTimersByTimeAsync(10_000);
        await service.dispose();
      }
    });

    it('refuses a chat read after at most two starts, however many callers wait ahead of it', async () => {
      const owner = new AbortController();
      const { service, starts } = failingService();
      const settled: string[] = [];
      const ask = (id: string, reprobe: boolean): Promise<void> =>
        service.get(appCaller(id), owner.signal, { reprobe }).then(
          () => void settled.push(`${id} connected`),
          () => void settled.push(`${id} refused`),
        );
      try {
        const first = ask('electron-main:chat-reads', false);
        await jest.advanceTimersByTimeAsync(FAILED_START_MS / 2);
        expect(starts()).toBe(1);

        const waiting = [
          'electron-main:usage-limits',
          'electron-main:provider-list',
          'electron-main:resume-queue',
          'electron-main:panel-layout',
          'electron-main:script-actions',
          'electron-main:config-reads',
        ].map((id) => ask(id, true));
        const read = ask('electron-main:chat-reads', false);
        await jest.advanceTimersByTimeAsync(FAILED_START_MS * 2);

        expect(settled).toHaveLength(8);
        expect(settled.at(-1)).toBe('electron-main:chat-reads refused');
        expect(starts()).toBe(2);
        await Promise.all([first, ...waiting, read]);
      } finally {
        owner.abort();
        await service.dispose();
        await jest.advanceTimersByTimeAsync(10_000);
      }
    });

    it('refuses a chat read after at most two starts, however many other connections wait to start a missing service', async () => {
      const owner = new AbortController();
      const { service, starts } = missingService();
      const settled: string[] = [];
      const ask = (id: string): Promise<void> =>
        service.get(appCaller(id), owner.signal).then(
          () => void settled.push(`${id} connected`),
          () => void settled.push(`${id} refused`),
        );
      try {
        const connections = Array.from({ length: 8 }, (_, index) =>
          ask(`electron-web-contents:${index}`),
        );
        await jest.advanceTimersByTimeAsync(FAILED_START_MS / 2);
        expect(starts()).toBe(1);

        const read = ask('electron-main:chat-reads');
        await jest.advanceTimersByTimeAsync(FAILED_START_MS * 2);

        expect(settled).toHaveLength(9);
        expect(settled).toContain('electron-main:chat-reads refused');
        expect(starts()).toBe(2);
        await Promise.all([...connections, read]);
      } finally {
        owner.abort();
        await jest.advanceTimersByTimeAsync(10_000);
        await service.dispose();
      }
    });

    it('still starts the service for a click made while another connection fails to start it', async () => {
      const owner = new AbortController();
      const { service, starts, install } = missingService();
      try {
        const failing = expect(
          service.get(appCaller('electron-web-contents:1'), owner.signal),
        ).rejects.toThrow('Core launch failed.');
        await jest.advanceTimersByTimeAsync(FAILED_START_MS / 2);
        expect(starts()).toBe(1);

        install();
        const clicked = service.get(CALLER, owner.signal, { reprobe: true });
        await jest.advanceTimersByTimeAsync(FAILED_START_MS * 2);

        await failing;
        expect((await clicked).lease.state).toBe('active');
        expect(starts()).toBe(2);
      } finally {
        owner.abort();
        await jest.advanceTimersByTimeAsync(10_000);
        await service.dispose();
      }
    });

    it('starts the service again for a caller that asks after the last start failed', async () => {
      const owner = new AbortController();
      const { service, starts } = failingService();
      const ask = async (): Promise<void> => {
        const refused = expect(
          service.get(appCaller('electron-main:usage-limits'), owner.signal, {
            reprobe: true,
          }),
        ).rejects.toThrow();
        await jest.advanceTimersByTimeAsync(FAILED_START_MS);
        await refused;
      };
      try {
        await ask();
        expect(starts()).toBe(1);
        await ask();
        expect(starts()).toBe(2);
      } finally {
        owner.abort();
        await service.dispose();
        await jest.advanceTimersByTimeAsync(10_000);
      }
    });
  });
}
