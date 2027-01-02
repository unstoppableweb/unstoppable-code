import {
  attachOrStartCanopyDaemon,
  type CanopyDaemonSupervisor,
} from '@canopy/core-client/node';
import type {
  CanopyAuthorityConnection,
  CanopyLeaseClient,
} from '@canopy/core-client';
import type { CanopyCallerDescriptor } from '@canopy/protocol/canopy-core';
import {
  createElectronDaemonConnectionService,
  type ElectronDaemonConnectionService,
} from '../../canopy-runtime/electron-daemon-connection';
import {
  createElectronDaemonHealth,
  type ElectronDaemonHealth,
} from '../../canopy-runtime/electron-daemon-health';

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
  describe('Try again while the app is already reconnecting', () => {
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
  });
}
