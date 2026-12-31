import type {
  CanopyAuthorityConnection,
  CanopyLeaseClient,
} from '@canopy/core-client';
import {
  createElectronDaemonConnectionService,
  ELECTRON_DAEMON_MAX_ON_DEMAND_SESSIONS,
} from '../../canopy-runtime/electron-daemon-connection';
import { ELECTRON_MAIN_CLIENT_IDS } from '../../canopy-runtime/electron-daemon-client-ids';

type Client = CanopyLeaseClient & CanopyAuthorityConnection;

const AUTHORITY = 'daemon-auth';
const DAEMON_LIVE_CLIENTS = 96;
const WINDOWS_IN_USE = 16;
const AGENT_WORK = ['electron-main:agent-chat-creation', 'desktop-core-git'];
const SHARED = ['electron-main:chat-lifecycle', 'electron-main:bots'];
const PINNED = Object.entries(ELECTRON_MAIN_CLIENT_IDS)
  .filter(([, { lane }]) => lane === 'pinned')
  .map(([id]) => id);

const windows = (count: number): string[] =>
  Array.from({ length: count }, (_, index) => `electron-web-contents:${index}`);

function connectedClient(): Client {
  const connection = new AbortController();
  let revision = 0;
  const instruction: jest.Mock = jest.fn(() => {
    revision += 1;
    return Promise.resolve({
      leaseId: 'lease',
      revision,
      renewAfterMs: 15_000,
      expiresAt: new Date(Date.now() + 60_000).toISOString(),
    });
  });
  return {
    identity: { authorityId: AUTHORITY, profile: 'core' },
    signal: connection.signal,
    instruction,
    close: () => {
      connection.abort();
      return Promise.resolve();
    },
  };
}

async function withService(
  run: (app: {
    readonly use: (ids: readonly string[]) => Promise<void>;
    readonly sockets: () => number;
  }) => Promise<void>,
): Promise<void> {
  const owner = new AbortController();
  const clients: Client[] = [];
  const service = createElectronDaemonConnectionService<Client>({
    enabled: true,
    authorityId: AUTHORITY,
    attach: () => {
      const client = connectedClient();
      clients.push(client);
      return Promise.resolve(client);
    },
  });
  try {
    await run({
      use: async (ids) => {
        for (const clientInstanceId of ids) {
          const session = await service.get(
            {
              principalId: 'local-desktop-user',
              clientInstanceId,
              authorityId: AUTHORITY,
              interfaceKind: 'desktop',
              grants: [],
            },
            owner.signal,
          );
          session.lease.register('in-use', () => Promise.resolve());
        }
      },
      sockets: () => clients.filter(({ signal }) => !signal.aborted).length,
    });
  } finally {
    owner.abort();
    await service.dispose();
  }
}

export function registerBackgroundServiceAgentRoomSuite(): void {
  describe('room for agent work on the background service (CAN-11200)', () => {
    it("connects an agent's new chat and checkout while the app's permanent sessions and its windows are in use", async () => {
      await withService(async ({ use, sockets }) => {
        const inUse = [...SHARED, ...PINNED, ...windows(WINDOWS_IN_USE)];
        await use(inUse);
        await use(AGENT_WORK);
        expect(sockets()).toBe(inUse.length + AGENT_WORK.length);
      });
    });

    it('still limits the sessions opened on demand, and leaves the background service room for other clients', async () => {
      await withService(async ({ use, sockets }) => {
        await use(windows(ELECTRON_DAEMON_MAX_ON_DEMAND_SESSIONS));
        await expect(use(AGENT_WORK)).rejects.toMatchObject({
          payload: { kind: 'unavailable' },
        });
        await use([...SHARED, ...PINNED]);
        expect(sockets()).toBe(
          ELECTRON_DAEMON_MAX_ON_DEMAND_SESSIONS +
            SHARED.length +
            PINNED.length,
        );
        expect(sockets()).toBeLessThanOrEqual((DAEMON_LIVE_CLIENTS * 2) / 3);
      });
    });
  });
}
