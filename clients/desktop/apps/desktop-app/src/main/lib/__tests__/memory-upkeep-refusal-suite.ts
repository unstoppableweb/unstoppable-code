import { CanopyClientError } from '@canopy/core-client';
import type { CanopyHandlerContext } from '@canopy/core-runtime';
import { NON_DEFAULT_MEMORY_IMPORT_HOMES_MESSAGE } from '@canopy/memory-store/import/sources';
import {
  MEMORY_GRANTS,
  MEMORY_ROUTING_UNSETTLED_REASON,
  type CanopyCallerDescriptor,
} from '@canopy/protocol/canopy-core';
import { createCoreMemoryMaintenanceAdapter } from '../../canopy-runtime/core-memory-maintenance-adapter';
import { remoteBridgeCaller } from '../../canopy-runtime/desktop-ipc-caller';
import { LOCAL_DESKTOP_AUTHORITY_ID } from '../../canopy-runtime/desktop-runtime-identity';
import * as daemonAccess from '../../canopy-runtime/electron-daemon-access';
import { getElectronDaemonHealth } from '../../canopy-runtime/electron-daemon-health';
import { CHAT_LEARNING_SCHEDULER_CALLER } from '../../memory/local/transcript-learning-caller';
import { setLocalMemoryReplicaLocator } from '../../memory/local/scope-resolver';
import * as pipelineOwner from '../../pipelines/daemon-pipeline-owner';
import { learnFromChatsInDaemon } from '../daemon-memory-chats-learn-route';

const HOME_SETTINGS = ['CLAUDE_CONFIG_DIR', 'CODEX_HOME'] as const;

const UNAVAILABLE = {
  payload: { kind: 'unavailable', retry: { kind: 'same_request' } },
};

const CALLERS: Array<[string, CanopyCallerDescriptor]> = [
  [
    'a window',
    {
      principalId: 'local-desktop-user',
      clientInstanceId: 'electron-web-contents:1',
      authorityId: LOCAL_DESKTOP_AUTHORITY_ID,
      interfaceKind: 'desktop',
      grants: [MEMORY_GRANTS.read],
    },
  ],
  [
    'an agent action',
    {
      principalId: 'local-desktop-user',
      clientInstanceId: 'agent-action:chat-1',
      authorityId: LOCAL_DESKTOP_AUTHORITY_ID,
      interfaceKind: 'mcp',
      grants: [MEMORY_GRANTS.read],
    },
  ],
  [
    'a paired computer',
    remoteBridgeCaller({ controllerDeviceId: 'device-1', bridgeId: 7 }, [
      MEMORY_GRANTS.read,
    ]),
  ],
];

function contextFor(caller: CanopyCallerDescriptor): CanopyHandlerContext {
  return {
    requestId: 'memory-upkeep-request',
    caller,
    metadata: {},
    signal: new AbortController().signal,
  };
}

async function listSnapshots(caller: CanopyCallerDescriptor): Promise<unknown> {
  const list =
    createCoreMemoryMaintenanceAdapter().queries?.['core.memory.snapshot.list'];
  if (!list) throw new Error('Snapshots are not served.');
  return list({ target: { scope: 'user' } }, contextFor(caller));
}

async function listImportSources(
  caller: CanopyCallerDescriptor,
): Promise<unknown> {
  const list =
    createCoreMemoryMaintenanceAdapter().queries?.[
      'core.memory.import.sources.list'
    ];
  if (!list) throw new Error('Import sources are not served.');
  return list({}, contextFor(caller));
}

const LISTS: Array<
  [string, (caller: CanopyCallerDescriptor) => Promise<unknown>]
> = [
  ['snapshots', listSnapshots],
  ['import sources', listImportSources],
];

const EVERY_LIST_AND_CALLER = LISTS.flatMap(([list, read]) =>
  CALLERS.map(([name, caller]) => ({ list, read, name, caller })),
);

export function registerMemoryUpkeepRefusalSuite(): void {
  describe('memory upkeep while core-daemon cannot answer', () => {
    const homes = new Map<string, string | undefined>();
    let latched: boolean;
    let connect: jest.Mock<Promise<never>, []>;
    let filesContext: jest.SpyInstance;
    let settleOwner: jest.SpyInstance;

    beforeEach(() => {
      for (const setting of HOME_SETTINGS) {
        homes.set(setting, process.env[setting]);
        delete process.env[setting];
      }
      latched = false;
      const health = getElectronDaemonHealth();
      jest.spyOn(health, 'isLatched').mockImplementation(() => latched);
      jest.spyOn(health, 'noteFallback').mockImplementation(() => undefined);
      jest
        .spyOn(health, 'setConsumerEnabled')
        .mockImplementation(() => undefined);
      connect = jest.fn(() => Promise.reject(new Error('No answer was set.')));
      filesContext = jest
        .spyOn(daemonAccess, 'getElectronDaemonFilesContext')
        .mockResolvedValue({
          authorityId: LOCAL_DESKTOP_AUTHORITY_ID,
          canonicalDataRoot: '/data',
        });
      jest.spyOn(daemonAccess, 'getElectronDaemonConnections').mockReturnValue({
        get: () => connect(),
        acquire: () => connect(),
        dispose: () => Promise.resolve(),
      });
      jest
        .spyOn(pipelineOwner, 'setDaemonPipelineOwnerScopeHandler')
        .mockImplementation(() => undefined);
      settleOwner = jest
        .spyOn(pipelineOwner, 'ensureDaemonPipelineOwnerSettlement')
        .mockRejectedValue(new Error('The service is down.'));
    });

    afterEach(() => {
      setLocalMemoryReplicaLocator(null);
      jest.restoreAllMocks();
      for (const [setting, value] of homes)
        if (value === undefined) delete process.env[setting];
        else process.env[setting] = value;
    });

    test.each(EVERY_LIST_AND_CALLER)(
      'refuses $list to $name while the service is latched, stopping or out of reach',
      async ({ read, caller }) => {
        latched = true;
        await expect(read(caller)).rejects.toMatchObject(UNAVAILABLE);
        latched = false;
        connect.mockRejectedValue(
          new CanopyClientError({
            kind: 'not_found',
            message:
              'This operation requires a live client lease on this connection.',
            retry: { kind: 'never' },
          }),
        );
        await expect(read(caller)).rejects.toMatchObject(UNAVAILABLE);
        filesContext.mockRejectedValue(new Error('The service is down.'));
        await expect(read(caller)).rejects.toMatchObject(UNAVAILABLE);
      },
    );

    test.each(CALLERS)(
      'tells %s that snapshots are unavailable when the service does not serve them, and keeps every other reason',
      async (_name, caller) => {
        const refuse = (details?: { readonly reason: string }): object => {
          const payload = {
            kind: 'capability_unavailable' as const,
            message: 'This service does not read memory now.',
            ...(details && { details }),
            retry: { kind: 'never' as const },
          };
          connect.mockRejectedValue(new CanopyClientError(payload));
          return { payload };
        };
        const unserved = refuse();
        await expect(listSnapshots(caller)).rejects.toMatchObject(UNAVAILABLE);
        await expect(listImportSources(caller)).rejects.toMatchObject(unserved);
        const unsettled = refuse({ reason: MEMORY_ROUTING_UNSETTLED_REASON });
        for (const [, read] of LISTS)
          await expect(read(caller)).rejects.toMatchObject(unsettled);
      },
    );

    test.each(HOME_SETTINGS)(
      'refuses to list import sources while %s is set, as the import does',
      async (setting) => {
        process.env[setting] = '/custom/agent-home';
        for (const [, caller] of CALLERS)
          await expect(listImportSources(caller)).rejects.toMatchObject({
            payload: {
              kind: 'capability_unavailable',
              message: NON_DEFAULT_MEMORY_IMPORT_HOMES_MESSAGE,
              retry: { kind: 'never' },
            },
          });
      },
    );

    const learn = (): Promise<unknown> =>
      learnFromChatsInDaemon(
        { memory: 'user' },
        { scope: 'user' },
        contextFor(CHAT_LEARNING_SCHEDULER_CALLER),
      );

    test('refuses chat learning when the service cannot be reached', async () => {
      await expect(learn()).rejects.toMatchObject(UNAVAILABLE);
    });

    test('refuses chat learning for memory synced to an account without dialing', async () => {
      setLocalMemoryReplicaLocator({
        signedInAccountId: () => 'account-a',
        replicaDir: () => '/data/memory-replicas/account-a/user',
      });
      await expect(learn()).rejects.toMatchObject({
        payload: {
          kind: 'capability_unavailable',
          message: 'Chat learning is not available for synced memory.',
          retry: { kind: 'never' },
        },
      });
      expect(settleOwner).not.toHaveBeenCalled();
    });
  });
}
