import { CanopyClientError } from '@canopy/core-client';
import type { CanopyCallerDescriptor } from '@canopy/protocol/canopy-core';
import type {
  CreateSharedMultiRepoParams,
  SharedMultiRepoCreationStatus,
} from '@canopy/protocol/org-projects';
import {
  createSharedMultiRepoInDaemon,
  DAEMON_SHARED_MULTI_REPO_CREATE_PLATFORMS,
  selectDaemonSharedMultiRepoCreate,
  SHARED_MULTI_REPO_CREATE_UNAVAILABLE,
  type SharedMultiRepoCreateClient,
  type SharedMultiRepoCreateRoute,
  type SharedMultiRepoCreateSession,
} from '../electron-daemon-shared-multi-repo-create-access';
import {
  isAdminMethod,
  relayAllows,
} from '../renderer-relay/surface-allowlist';

/*
 * CAN-9912 L6: desktop daemon-access client for
 * `core.workspace.sharedMultiRepo.create`. Verifies win32: true platform
 * selection, renderer-relay dual-defense exclusion, window/paired-portal
 * caller enforcement, payload forwarding, typed refusal message preservation,
 * and fail-closed handling on latched, unreachable, unadvertised, lease-lapsed,
 * and internal error outcomes.
 */

const ORG = '11111111-1111-4111-8111-111111111111';
const DEVICE_ID = '33333333-3333-4333-8333-333333333333';
const PROJECT_A = '00000000-0000-4000-8000-00000000000a';

const FULL_COMMAND: CreateSharedMultiRepoParams = {
  mode: 'combine',
  selections: [{ kind: 'project', id: PROJECT_A }],
  request: {
    organizationId: ORG,
    creationKey: 'creation-key-1',
    name: 'Shared Multi-Repo',
    sourceProjects: [{ projectId: PROJECT_A, expectedRevision: 2 }],
  },
};

const CREATED_STATUS: SharedMultiRepoCreationStatus = {
  creationKey: 'creation-key-1',
  organizationId: ORG,
  deviceId: DEVICE_ID,
  state: 'creating',
  updatedAt: '2026-12-19T12:00:00.000Z',
};

function caller(
  overrides: Partial<CanopyCallerDescriptor> = {},
): CanopyCallerDescriptor {
  return {
    principalId: 'local-desktop-user',
    clientInstanceId: 'window-1',
    authorityId: 'local-desktop',
    interfaceKind: 'desktop',
    grants: ['core.workspace.write'],
    ...overrides,
  };
}

function mockSession(
  answer: () => Promise<unknown>,
  options: { served?: boolean; signal?: AbortSignal } = {},
): SharedMultiRepoCreateSession & {
  readonly client: SharedMultiRepoCreateClient & { instruction: jest.Mock };
} {
  const client = {
    instruction: jest.fn(answer),
    manifest: { has: jest.fn(() => options.served ?? true) },
  } as unknown as SharedMultiRepoCreateClient & { instruction: jest.Mock };
  return {
    client,
    ...(options.signal ? { signal: options.signal } : {}),
  };
}

export function registerSharedMultiRepoCreateRouteSuite(): void {
  describe('core.workspace.sharedMultiRepo.create desktop daemon-access client (CAN-9912 L6)', () => {
    const linux: SharedMultiRepoCreateRoute = {
      platform: (): 'linux' => 'linux',
      isLatched: (): boolean => false,
    };

    it('routes shared multi-repo IPC through the authenticated peer and fails closed', async () => {
      await jest.isolateModulesAsync(async () => {
        const register = await import('../../ipc/register');
        const access =
          await import('../electron-daemon-shared-multi-repo-create-access');
        const { registerSharedMultiRepoHandlers } =
          await import('../../ipc/org-shared-multi-repo');
        const handlers = new Map<
          string,
          (event: unknown, request: unknown) => unknown
        >();
        const spy = jest
          .spyOn(register, 'registerIpcHandler')
          .mockImplementation(((
            channel: string,
            handler: (event: unknown, request: unknown) => unknown,
          ): void => {
            handlers.set(channel, handler);
          }) as never);
        const create = jest
          .spyOn(access, 'createSharedMultiRepoInDaemon')
          .mockResolvedValueOnce(CREATED_STATUS)
          .mockRejectedValueOnce(new Error('unavailable'));
        try {
          const instruction = jest.fn();
          const resolved = caller();
          registerSharedMultiRepoHandlers({
            dispatcher: { query: jest.fn(), instruction },
            resolveCaller: () => resolved,
          });
          const invoke = handlers.get('org-projects:shared-multi-repo-create');
          if (!invoke) throw new Error('Missing shared creation handler');
          const retry = { creationKey: CREATED_STATUS.creationKey };
          expect(() => invoke({}, {})).toThrow();
          expect(create).not.toHaveBeenCalled();
          await expect(invoke({}, retry)).resolves.toEqual(CREATED_STATUS);
          expect(create).toHaveBeenCalledWith(resolved, retry);
          await expect(invoke({}, retry)).rejects.toThrow('unavailable');
          expect(instruction).not.toHaveBeenCalled();
        } finally {
          create.mockRestore();
          spy.mockRestore();
        }
      });
    });

    it('selects all three desktop platforms including win32', () => {
      expect(DAEMON_SHARED_MULTI_REPO_CREATE_PLATFORMS).toEqual({
        darwin: true,
        linux: true,
        win32: true,
      });
      expect(selectDaemonSharedMultiRepoCreate('darwin')).toBe(true);
      expect(selectDaemonSharedMultiRepoCreate('linux')).toBe(true);
      expect(selectDaemonSharedMultiRepoCreate('win32')).toBe(true);
      expect(selectDaemonSharedMultiRepoCreate(null)).toBe(false);
    });

    it('excludes core.workspace.sharedMultiRepo.create from the renderer relay', () => {
      expect(isAdminMethod('core.workspace.sharedMultiRepo.create')).toBe(true);
      expect(
        isAdminMethod('core.workspace.sharedMultiRepo.resumePending'),
      ).toBe(true);
      expect(isAdminMethod('core.orgProject.memberMultiRepo.create')).toBe(
        true,
      );
      expect(
        relayAllows(
          'main',
          'instruction',
          'core.workspace.sharedMultiRepo.create',
        ),
      ).toBe(false);
      expect(
        relayAllows(
          'app-advisor',
          'instruction',
          'core.workspace.sharedMultiRepo.create',
        ),
      ).toBe(false);
    });

    it('dispatches full create and retry-only commands with lease signal', async () => {
      const controller = new AbortController();
      const daemon = mockSession(() => Promise.resolve(CREATED_STATUS), {
        signal: controller.signal,
      });

      await expect(
        createSharedMultiRepoInDaemon(caller(), FULL_COMMAND, {
          ...linux,
          session: () => Promise.resolve(daemon),
        }),
      ).resolves.toEqual(CREATED_STATUS);

      expect(daemon.client.instruction).toHaveBeenCalledWith(
        'core.workspace.sharedMultiRepo.create',
        FULL_COMMAND,
        { signal: controller.signal },
      );

      await expect(
        createSharedMultiRepoInDaemon(
          caller({
            interfaceKind: 'portal',
            clientInstanceId: 'portal-session:paired-1',
          }),
          { creationKey: 'creation-key-1' },
          {
            ...linux,
            session: () => Promise.resolve(daemon),
          },
        ),
      ).resolves.toEqual(CREATED_STATUS);

      expect(daemon.client.instruction).toHaveBeenLastCalledWith(
        'core.workspace.sharedMultiRepo.create',
        { creationKey: 'creation-key-1' },
        { signal: controller.signal },
      );
    });

    it('enforces the local or paired desktop caller rule before touching the daemon', async () => {
      const sessionFactory = jest.fn(() =>
        Promise.resolve(mockSession(() => Promise.resolve(CREATED_STATUS))),
      );
      await expect(
        createSharedMultiRepoInDaemon(
          caller({
            interfaceKind: 'portal',
            clientInstanceId: 'unpaired-client',
          }),
          FULL_COMMAND,
          { ...linux, session: sessionFactory },
        ),
      ).rejects.toThrow('A paired session is required');

      await expect(
        createSharedMultiRepoInDaemon(
          caller({ authorityId: 'foreign-authority' }),
          FULL_COMMAND,
          { ...linux, session: sessionFactory },
        ),
      ).rejects.toThrow('A local or paired desktop session is required');
      expect(sessionFactory).not.toHaveBeenCalled();
    });

    it('preserves user-facing messages on typed daemon refusals', async () => {
      const daemon = mockSession(() =>
        Promise.reject(
          new CanopyClientError({
            kind: 'conflict',
            code: 'core.workspace.sharedMultiRepo.conflict',
            message: 'This creation key has a different immutable request',
            retry: { kind: 'never' },
          }),
        ),
      );
      await expect(
        createSharedMultiRepoInDaemon(caller(), FULL_COMMAND, {
          ...linux,
          session: () => Promise.resolve(daemon),
        }),
      ).rejects.toThrow('This creation key has a different immutable request');
    });

    it('fails closed with the unavailable message on internal, latched, unreachable, unadvertised, lapsed-lease, and unknown-platform outcomes', async () => {
      const lapsed = new AbortController();
      lapsed.abort();
      const internalFailure = new CanopyClientError({
        kind: 'internal',
        message: 'sensitive internal stack',
        retry: { kind: 'never' },
      });

      const routes: readonly [string, SharedMultiRepoCreateRoute][] = [
        ['unknown platform', { ...linux, platform: () => null }],
        ['latched daemon', { ...linux, isLatched: () => true }],
        [
          'unreachable daemon',
          {
            ...linux,
            session: () => Promise.reject(new Error('ECONNREFUSED')),
          },
        ],
        [
          'lapsed lease signal',
          {
            ...linux,
            session: () =>
              Promise.resolve(
                mockSession(() => Promise.resolve(CREATED_STATUS), {
                  signal: lapsed.signal,
                }),
              ),
          },
        ],
        [
          'unadvertised operation',
          {
            ...linux,
            session: () =>
              Promise.resolve(
                mockSession(() => Promise.resolve(CREATED_STATUS), {
                  served: false,
                }),
              ),
          },
        ],
        [
          'internal daemon error',
          {
            ...linux,
            session: () =>
              Promise.resolve(
                mockSession(() => Promise.reject(internalFailure)),
              ),
          },
        ],
      ];

      for (const [, route] of routes) {
        await expect(
          createSharedMultiRepoInDaemon(caller(), FULL_COMMAND, route),
        ).rejects.toThrow(SHARED_MULTI_REPO_CREATE_UNAVAILABLE);
      }
    });
  });
}
