import * as electron from 'electron';
import { IPC_CHANNELS } from '@canopy/desktop-shared/types';
import { registerLocalMemoryHandlers } from '../ipc/local-memory';
import { registerMemorySyncHandlers } from '../ipc/memory-sync';
import { LOCAL_DESKTOP_AUTHORITY_ID } from '../canopy-runtime/desktop-runtime-identity';
import * as daemonAccess from '../canopy-runtime/electron-daemon-access';
import * as accountStore from '../lib/canopy-cloud-account-store';
import * as rebuildRoute from '../lib/daemon-memory-consolidation-run-route';
import {
  attachMemorySync,
  detachMemorySync,
} from '../lib/daemon-memory-sync-route';
import * as installIdentity from '../lib/install-identity';
import * as installationGeneration from '../lib/installation-generation';

const SHOWN = '2f4d932f-3786-41b8-8ee8-c7aa241d1926';
const CURRENT = '7a1c0c52-0c5e-4d0b-9f0e-5b8f6f0a4b11';
const STATE = {
  availability: 'available',
  connection: 'running',
  settings: null,
  user: null,
  projects: [],
  deviceLabel: 'Desk',
};

const CHANGES: Array<[string, string, object, string]> = [
  [
    'Changing a sync setting',
    IPC_CHANNELS.memorySyncUpdateSettings,
    { enabled: false },
    'core.memory.sync.settings.update',
  ],
  [
    'Keeping a project here',
    IPC_CHANNELS.memorySyncSetProjectMemory,
    { workspaceId: 'project-1', keepOnThisComputer: true },
    'core.memory.sync.project.set',
  ],
  [
    'Restoring a merged edit',
    IPC_CHANNELS.memorySyncResolveConflict,
    { path: 'topics/alpha.md', action: 'restore' },
    'core.memory.sync.conflict.resolve',
  ],
  [
    'Restoring a version',
    IPC_CHANNELS.memorySyncRestore,
    { revision: 3 },
    'core.memory.sync.restore',
  ],
  [
    'Deleting from the cloud',
    IPC_CHANNELS.memorySyncDeleteFromCloud,
    { confirmed: true },
    'core.memory.sync.cloud.delete',
  ],
];

type Handler = (...args: unknown[]) => unknown;

export function registerMemorySyncAccountSuite(
  handlers: ReadonlyMap<string, Handler>,
): void {
  describe('a memory change applies to the account it was shown for (CAN-9912)', () => {
    let signedIn: string;
    let sent: Array<[string, unknown]>;
    let closeLocalMemory: () => void;

    const invoke = async (
      channel: string,
      request: object,
    ): Promise<unknown> => {
      const handler = handlers.get(channel);
      if (!handler) throw new Error(`${channel} is not registered.`);
      return await handler(
        { sender: { id: 1, isDestroyed: () => false, once: () => undefined } },
        request,
      );
    };

    beforeEach(() => {
      signedIn = SHOWN;
      sent = [];
      jest.spyOn(installIdentity, 'getInstallId').mockResolvedValue('device-1');
      jest
        .spyOn(installationGeneration, 'readInstallationGeneration')
        .mockResolvedValue(1);
      jest.spyOn(accountStore, 'peekCanopyCloudAccount').mockImplementation(
        () =>
          ({
            account: { id: signedIn },
            capabilities: ['memory-sync-v1'],
          }) as never,
      );
      const client = {
        signal: new AbortController().signal,
        openStream: (): Promise<object> =>
          Promise.resolve({ close: () => undefined }),
        query: (): Promise<object> =>
          Promise.resolve({ state: STATE, accountId: signedIn, replicas: [] }),
        instruction: (name: string, params: unknown): Promise<object> => {
          sent.push([name, params]);
          return Promise.resolve({ ok: true, state: STATE });
        },
      };
      jest
        .spyOn(daemonAccess, 'getElectronDaemonFilesContext')
        .mockResolvedValue({
          authorityId: LOCAL_DESKTOP_AUTHORITY_ID,
          canonicalDataRoot: '/data',
        });
      jest.spyOn(daemonAccess, 'getElectronDaemonConnections').mockReturnValue({
        get: () => Promise.resolve({ client }),
        acquire: () => Promise.reject(new Error('Not used.')),
        dispose: () => Promise.resolve(),
      } as never);
      Reflect.set(electron, 'powerMonitor', {
        on: () => undefined,
        removeListener: () => undefined,
      });
      registerMemorySyncHandlers();
      closeLocalMemory = registerLocalMemoryHandlers();
      attachMemorySync(() => Promise.resolve());
    });

    afterEach(() => {
      detachMemorySync();
      closeLocalMemory();
      Reflect.deleteProperty(electron, 'powerMonitor');
      jest.restoreAllMocks();
    });

    const changes = (): Array<[string, unknown]> =>
      sent.filter(([name]) => CHANGES.some(([, , , sends]) => sends === name));

    test.each(CHANGES)(
      '%s is sent for the account that is still signed in',
      async (_change, channel, request, operation) => {
        expect(await invoke(IPC_CHANNELS.memorySyncGetState, {})).toMatchObject(
          { accountId: SHOWN },
        );
        await expect(
          invoke(channel, { ...request, accountId: SHOWN }),
        ).resolves.toMatchObject({ ok: true, state: { accountId: SHOWN } });
        expect(changes()).toEqual([
          [operation, expect.objectContaining({ accountId: SHOWN })],
        ]);
      },
    );

    test.each(CHANGES)(
      '%s is refused once another account is signed in',
      async (_change, channel, request) => {
        await invoke(IPC_CHANNELS.memorySyncGetState, {});
        signedIn = CURRENT;
        await expect(
          invoke(channel, { ...request, accountId: SHOWN }),
        ).resolves.toMatchObject({
          ok: false,
          code: 'account_changed',
          state: { accountId: CURRENT },
        });
        expect(changes()).toEqual([]);
      },
    );

    test('a rebuild runs only for the account it was confirmed for', async () => {
      const rebuild = jest
        .spyOn(rebuildRoute, 'rebuildMemoryInDaemon')
        .mockRejectedValue(new Error('The rebuild was asked for.'));
      const confirm = (): Promise<unknown> =>
        invoke(IPC_CHANNELS.localMemoryRebuild, {
          scope: 'user',
          accountId: SHOWN,
        });
      await invoke(IPC_CHANNELS.memorySyncGetState, {});
      await expect(confirm()).rejects.toThrow('The rebuild was asked for.');
      signedIn = CURRENT;
      await expect(confirm()).rejects.toBeDefined();
      expect(rebuild).toHaveBeenCalledTimes(1);
    });
  });
}
