import { CanopyClientError } from '@canopy/core-client';
import type * as DesktopSharedTypesModule from '@canopy/desktop-shared/types';
import type * as RegisterModule from '../../ipc/register';
import type * as SharedMultiRepoIpcModule from '../../ipc/org-shared-multi-repo';
import type * as AccessModule from '../electron-daemon-shared-multi-repo-access';
import type { CanopyCallerDescriptor } from '@canopy/protocol/canopy-core';
import type { PreparedSharedMultiRepo } from '@canopy/protocol/org-projects';
import {
  DAEMON_SHARED_MULTI_REPO_PREPARE_PLATFORMS,
  type SharedMultiRepoPrepareRoute,
  prepareSharedMultiRepoInDaemon,
  requireSharedMultiRepoCaller,
  SHARED_MULTI_REPO_PREPARE_UNAVAILABLE,
  type SharedMultiRepoPrepareClient,
} from '../electron-daemon-shared-multi-repo-access';

/*
 * CAN-9912 L6: Electron main's org-projects:shared-multi-repo-prepare asks
 * core-daemon on its own session and decides nothing in process. A daemon
 * refusal keeps its message for the dialog; every other failure is the one
 * unavailable message.
 */

const ORG = '11111111-1111-4111-8111-111111111111';
const PARAMS = {
  mode: 'combine',
  selections: [{ kind: 'project', id: ORG }],
} as const;
const PREPARED: PreparedSharedMultiRepo = {
  organizationId: ORG,
  sourceProjects: [{ projectId: ORG, expectedRevision: 1 }],
  repositories: [],
  lockedProjectIds: [],
  suggestedName: 'Api + repositories',
  canCreate: false,
};

function client(
  answer: () => Promise<unknown>,
  served = true,
): SharedMultiRepoPrepareClient & { query: jest.Mock } {
  return {
    query: jest.fn(answer),
    manifest: { has: jest.fn(() => served) },
  } as unknown as SharedMultiRepoPrepareClient & { query: jest.Mock };
}

function caller(
  overrides: Partial<CanopyCallerDescriptor> = {},
): CanopyCallerDescriptor {
  return {
    principalId: 'local-desktop-user',
    clientInstanceId: 'window-1',
    authorityId: 'local-desktop',
    interfaceKind: 'desktop',
    grants: [],
    ...overrides,
  };
}

export function registerSharedMultiRepoPrepareRouteSuite(): void {
  describe('core.workspace.sharedMultiRepo.prepare desktop route (CAN-9912 L6)', () => {
    const linux: SharedMultiRepoPrepareRoute = {
      platform: (): 'linux' => 'linux',
      isLatched: (): boolean => false,
    };
    const serving = (
      daemon: SharedMultiRepoPrepareClient,
    ): (() => Promise<SharedMultiRepoPrepareClient>) => {
      return (): Promise<SharedMultiRepoPrepareClient> =>
        Promise.resolve(daemon);
    };

    it('selects every desktop platform', () => {
      expect(DAEMON_SHARED_MULTI_REPO_PREPARE_PLATFORMS).toEqual({
        darwin: true,
        linux: true,
        win32: true,
      });
    });

    it("returns the daemon's preview, sending the params unchanged", async () => {
      const daemon = client(() => Promise.resolve(PREPARED));
      await expect(
        prepareSharedMultiRepoInDaemon(PARAMS, {
          ...linux,
          client: serving(daemon),
        }),
      ).resolves.toEqual(PREPARED);
      expect(daemon.query).toHaveBeenCalledWith(
        'core.workspace.sharedMultiRepo.prepare',
        PARAMS,
      );
    });

    it('keeps the message of a typed daemon refusal', async () => {
      const daemon = client(() =>
        Promise.reject(
          new CanopyClientError({
            kind: 'failed_precondition',
            code: 'core.workspace.sharedMultiRepo.invalidSelection',
            message: 'A selected project is unavailable',
            retry: { kind: 'never' },
          }),
        ),
      );
      await expect(
        prepareSharedMultiRepoInDaemon(PARAMS, {
          ...linux,
          client: serving(daemon),
        }),
      ).rejects.toThrow('A selected project is unavailable');
    });

    const internalFailure = new CanopyClientError({
      kind: 'internal',
      message: 'secret detail',
      retry: { kind: 'never' },
    });
    const outcomes: readonly [string, SharedMultiRepoPrepareRoute][] = [
      [
        'an internal daemon failure',
        {
          ...linux,
          client: serving(client(() => Promise.reject(internalFailure))),
        },
      ],
      [
        'a daemon that does not serve the preview',
        {
          ...linux,
          client: serving(client(() => Promise.resolve(PREPARED), false)),
        },
      ],
      [
        'an unreachable daemon',
        {
          ...linux,
          client: (): Promise<SharedMultiRepoPrepareClient> =>
            Promise.reject(new Error('connect ECONNREFUSED')),
        },
      ],
      [
        'a latched daemon',
        {
          platform: (): 'darwin' => 'darwin',
          isLatched: (): boolean => true,
          client: serving(client(() => Promise.resolve(PREPARED))),
        },
      ],
      [
        'an unknown host',
        {
          platform: (): null => null,
          isLatched: (): boolean => false,
          client: serving(client(() => Promise.resolve(PREPARED))),
        },
      ],
    ];

    it.each(outcomes)(
      'fails closed as unavailable for %s',
      async (_name, route) => {
        await expect(
          prepareSharedMultiRepoInDaemon(PARAMS, route),
        ).rejects.toThrow(SHARED_MULTI_REPO_PREPARE_UNAVAILABLE);
      },
    );

    it("keeps main's window caller rule before asking", () => {
      expect(() => requireSharedMultiRepoCaller(caller())).not.toThrow();
      expect(() =>
        requireSharedMultiRepoCaller(
          caller({
            interfaceKind: 'portal',
            clientInstanceId: 'portal-session:1',
          }),
        ),
      ).not.toThrow();
      expect(() =>
        requireSharedMultiRepoCaller(caller({ interfaceKind: 'portal' })),
      ).toThrow('A paired session is required');
      expect(() =>
        requireSharedMultiRepoCaller(caller({ authorityId: 'remote' })),
      ).toThrow('A local or paired desktop session is required');
    });

    describe('org-projects:shared-multi-repo-prepare IPC handler (IPC_CHANNELS.orgProjectsSharedMultiRepoPrepare)', () => {
      let register: typeof RegisterModule;
      let access: typeof AccessModule;
      let ipc: typeof SharedMultiRepoIpcModule;
      let channels: (typeof DesktopSharedTypesModule)['IPC_CHANNELS'];
      const spies: jest.SpyInstance[] = [];

      beforeAll(async () => {
        await jest.isolateModulesAsync(async () => {
          register = await import('../../ipc/register');
          access = await import('../electron-daemon-shared-multi-repo-access');
          ipc = await import('../../ipc/org-shared-multi-repo');
          ({ IPC_CHANNELS: channels } =
            await import('@canopy/desktop-shared/types'));
        });
      });

      afterEach(() => {
        for (const spy of spies.splice(0)) spy.mockRestore();
      });

      // The test closures keep this describe's scope until the file ends;
      // drop the isolated graph from it (CAN-9907).
      afterAll(() => {
        register = undefined as never;
        access = undefined as never;
        ipc = undefined as never;
        channels = undefined as never;
      });

      function registerHandlers(resolved: CanopyCallerDescriptor): {
        prepare: (event: unknown, request: unknown) => unknown;
        asked: jest.SpyInstance;
        query: jest.Mock;
      } {
        const handlers = new Map<
          string,
          (event: unknown, request: unknown) => unknown
        >();
        spies.push(
          jest.spyOn(register, 'registerIpcHandler').mockImplementation(((
            channel: string,
            handler: (event: unknown, request: unknown) => unknown,
          ): void => {
            handlers.set(channel, handler);
          }) as never),
        );
        const asked = jest
          .spyOn(access, 'prepareSharedMultiRepoInDaemon')
          .mockResolvedValue(PREPARED);
        spies.push(asked);
        const query = jest.fn();
        ipc.registerSharedMultiRepoHandlers({
          dispatcher: { query, instruction: jest.fn() },
          resolveCaller: (): CanopyCallerDescriptor => resolved,
        });
        const prepare = handlers.get(
          channels.orgProjectsSharedMultiRepoPrepare,
        );
        if (!prepare) throw new Error('prepare handler not registered');
        return { prepare, asked, query };
      }

      it('sends core.workspace.sharedMultiRepo.prepare to core-daemon, never the in-process dispatcher', async () => {
        expect(channels.orgProjectsSharedMultiRepoPrepare).toBe(
          'org-projects:shared-multi-repo-prepare',
        );
        const { prepare, asked, query } = registerHandlers(caller());
        await expect(prepare({}, PARAMS)).resolves.toEqual(PREPARED);
        expect(asked).toHaveBeenCalledWith(PARAMS);
        expect(query).not.toHaveBeenCalledWith(
          'core.workspace.sharedMultiRepo.prepare',
          expect.anything(),
          expect.anything(),
        );
      });

      it('refuses an unpaired portal window before asking the daemon', () => {
        const { prepare, asked } = registerHandlers(
          caller({ interfaceKind: 'portal' }),
        );
        expect(() => prepare({}, PARAMS)).toThrow(
          'A paired session is required',
        );
        expect(asked).not.toHaveBeenCalled();
      });

      it('rejects malformed params before asking the daemon', () => {
        const { prepare, asked } = registerHandlers(caller());
        expect(() =>
          prepare({}, { mode: 'combine', selections: [] }),
        ).toThrow();
        expect(asked).not.toHaveBeenCalled();
      });
    });
  });
}
