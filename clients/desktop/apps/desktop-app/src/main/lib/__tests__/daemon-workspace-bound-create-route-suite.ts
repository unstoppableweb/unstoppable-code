import { CanopyClientError } from '@canopy/core-client';
import {
  CanopyOperationError,
  DAEMON_LEASE_REQUIRED_MESSAGE,
} from '@canopy/core-runtime';
import type { CoreWorkspaceBoundCreateParams } from '@canopy/protocol/canopy-core';
import { markUnreachable } from '../../canopy-runtime/electron-daemon-connection';
import { INTERFACE_RELAY_ALLOWLIST } from '../../canopy-runtime/renderer-relay/interface-allowlist.generated';
import {
  isAdminMethod,
  relayAllows,
} from '../../canopy-runtime/renderer-relay/surface-allowlist';
import {
  createBoundWorkspaceOnDaemon,
  DAEMON_WORKSPACE_BOUND_CREATE_PLATFORMS,
  isBoundCreateIdentityInUse,
  type WorkspaceBoundCreateRouteDeps,
} from '../daemon-workspace-bound-create-route';

const CREATE = 'core.workspace.bound.create';

const PARAMS: CoreWorkspaceBoundCreateParams = {
  localWorkspaceId: 'app',
  owner: {
    type: 'organization',
    organizationId: '11111111-1111-4111-8111-111111111111',
    projectId: '22222222-2222-4222-8222-222222222222',
    instanceId: '33333333-3333-4333-8333-333333333333',
    bindingGeneration: 1,
  },
  variant: { kind: 'single_repo', repoPath: '/repos/app' },
};

const RESULT = { workspaceId: 'app', created: true, owner: PARAMS.owner };

type Client = Awaited<
  ReturnType<NonNullable<WorkspaceBoundCreateRouteDeps['getClient']>>
>;

function fakeClient(
  instruction: (method: string, params: unknown) => Promise<unknown>,
  advertised = true,
): { client: Client; calls: unknown[][] } {
  const calls: unknown[][] = [];
  const client: Client = {
    manifest: {
      has: (_kind: string, name: string): boolean =>
        advertised && name === CREATE,
    },
    signal: new AbortController().signal,
    instruction: (method: string, params: unknown, options?: unknown) => {
      calls.push([method, params, options]);
      return instruction(method, params);
    },
  } as unknown as Client;
  return { client, calls };
}

async function refusalOf(run: () => Promise<unknown>): Promise<unknown> {
  try {
    await run();
  } catch (error) {
    return error;
  }
  throw new Error('Expected the route to refuse');
}

export function registerWorkspaceBoundCreateRouteSuite(): void {
  // The organization setups behind org-projects:setup-start (a clone) and
  // org-projects:setup-from-folder (an adopted checkout) index their bound
  // workspace through this route.
  describe('daemon-workspace-bound-create-route: core.workspace.bound.create for org-projects:setup-start and org-projects:setup-from-folder (CAN-9907 L0 D1)', () => {
    test('is enabled on darwin, linux and win32 and never relayed to a renderer', () => {
      expect(DAEMON_WORKSPACE_BOUND_CREATE_PLATFORMS).toEqual({
        darwin: true,
        linux: true,
        win32: true,
      });
      expect(isAdminMethod(CREATE)).toBe(true);
      for (const surface of ['main', 'app-advisor'] as const)
        expect(relayAllows(surface, 'instruction', CREATE, 'authority')).toBe(
          false,
        );
      for (const mode of Object.values(INTERFACE_RELAY_ALLOWLIST))
        for (const kind of Object.values(mode))
          expect(kind).not.toContain(CREATE);
    });

    test.each(['darwin', 'linux', 'win32'] as const)(
      'sends the create to the daemon on %s and parses the answer',
      async (os) => {
        const { client, calls } = fakeClient(() => Promise.resolve(RESULT));
        await expect(
          createBoundWorkspaceOnDaemon(PARAMS, {
            os: () => os,
            isLatched: () => false,
            getClient: () => Promise.resolve(client),
          }),
        ).resolves.toEqual(RESULT);
        expect(calls).toHaveLength(1);
        expect(calls[0]?.[0]).toBe(CREATE);
        expect(calls[0]?.[1]).toEqual(PARAMS);
      },
    );

    test('fails closed, writing nothing in process, when the daemon is latched, unadvertising, unreachable or lease-lapsed', async () => {
      const latched = fakeClient(() => Promise.resolve(RESULT));
      const unavailable = (error: unknown): void => {
        expect(error).toBeInstanceOf(CanopyOperationError);
        if (error instanceof CanopyOperationError)
          expect(error.payload).toMatchObject({
            kind: 'unavailable',
            code: 'core.workspace.boundCreate.storageUnavailable',
          });
      };
      unavailable(
        await refusalOf(() =>
          createBoundWorkspaceOnDaemon(PARAMS, {
            os: () => 'darwin',
            isLatched: () => true,
            getClient: () => Promise.resolve(latched.client),
          }),
        ),
      );
      expect(latched.calls).toHaveLength(0);

      const unadvertised = fakeClient(() => Promise.resolve(RESULT), false);
      unavailable(
        await refusalOf(() =>
          createBoundWorkspaceOnDaemon(PARAMS, {
            os: () => 'linux',
            isLatched: () => false,
            getClient: () => Promise.resolve(unadvertised.client),
          }),
        ),
      );
      expect(unadvertised.calls).toHaveLength(0);

      unavailable(
        await refusalOf(() =>
          createBoundWorkspaceOnDaemon(PARAMS, {
            os: () => 'win32',
            isLatched: () => false,
            getClient: () =>
              Promise.reject(
                markUnreachable(new Error('down'), 'host_unavailable'),
              ),
          }),
        ),
      );

      const lapsed = fakeClient(() =>
        Promise.reject(
          new CanopyClientError({
            kind: 'not_found',
            message: DAEMON_LEASE_REQUIRED_MESSAGE,
            retry: { kind: 'never' },
          }),
        ),
      );
      unavailable(
        await refusalOf(() =>
          createBoundWorkspaceOnDaemon(PARAMS, {
            os: () => 'darwin',
            isLatched: () => false,
            getClient: () => Promise.resolve(lapsed.client),
          }),
        ),
      );
    });

    test('passes the daemon refusal through typed, and recognizes identity refusals', async () => {
      const refused = fakeClient(() =>
        Promise.reject(
          new CanopyClientError({
            kind: 'already_exists',
            code: 'core.workspace.boundCreate.identityInUse',
            message: 'Workspace identity is already in use',
            retry: { kind: 'never' },
          }),
        ),
      );
      const error = await refusalOf(() =>
        createBoundWorkspaceOnDaemon(PARAMS, {
          os: () => 'darwin',
          isLatched: () => false,
          getClient: () => Promise.resolve(refused.client),
        }),
      );
      expect(error).toBeInstanceOf(CanopyOperationError);
      expect(isBoundCreateIdentityInUse(error)).toBe(true);
      expect(isBoundCreateIdentityInUse(new Error('other'))).toBe(false);
    });

    test('rejects a malformed daemon answer', async () => {
      const malformed = fakeClient(() =>
        Promise.resolve({ workspaceId: 'app' }),
      );
      await expect(
        createBoundWorkspaceOnDaemon(PARAMS, {
          os: () => 'darwin',
          isLatched: () => false,
          getClient: () => Promise.resolve(malformed.client),
        }),
      ).rejects.toThrow();
    });
  });
}
