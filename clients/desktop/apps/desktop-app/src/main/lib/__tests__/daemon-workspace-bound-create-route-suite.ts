import { CanopyClientError } from '@canopy/core-client';
import { DAEMON_LEASE_REQUIRED_MESSAGE } from '@canopy/core-runtime';
import type { CoreWorkspaceBoundCreateParams } from '@canopy/protocol/canopy-core';
import { markUnreachable } from '../../canopy-runtime/electron-daemon-connection';
import { INTERFACE_RELAY_ALLOWLIST } from '../../canopy-runtime/renderer-relay/interface-allowlist.generated';
import { isAdminMethod } from '../../canopy-runtime/renderer-relay/surface-allowlist';
import {
  createBoundWorkspaceOnDaemon,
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
  describe('setting up an organization project on core-daemon', () => {
    const create = (
      client: Client | Error,
      isLatched = false,
    ): Promise<unknown> =>
      createBoundWorkspaceOnDaemon(PARAMS, {
        os: () => 'darwin',
        isLatched: () => isLatched,
        getClient: () =>
          client instanceof Error
            ? Promise.reject(client)
            : Promise.resolve(client),
      });

    test('is never relayed to a page', () => {
      expect(isAdminMethod(CREATE)).toBe(true);
      for (const mode of Object.values(INTERFACE_RELAY_ALLOWLIST))
        for (const kind of Object.values(mode))
          expect(kind).not.toContain(CREATE);
    });

    test('sends the create to the daemon and parses the answer', async () => {
      const { client, calls } = fakeClient(() => Promise.resolve(RESULT));
      await expect(create(client)).resolves.toEqual(RESULT);
      expect(calls[0]?.[1]).toEqual(PARAMS);
    });

    test('fails closed when the daemon is latched, too old, unreachable or lost the lease', async () => {
      const latched = fakeClient(() => Promise.resolve(RESULT));
      const older = fakeClient(() => Promise.resolve(RESULT), false);
      const lapsed = fakeClient(() =>
        Promise.reject(
          new CanopyClientError({
            kind: 'not_found',
            message: DAEMON_LEASE_REQUIRED_MESSAGE,
            retry: { kind: 'never' },
          }),
        ),
      );
      for (const refused of [
        create(latched.client, true),
        create(older.client),
        create(markUnreachable(new Error('down'), 'host_unavailable')),
        create(lapsed.client),
      ])
        await expect(refused).rejects.toMatchObject({
          payload: {
            kind: 'unavailable',
            code: 'core.workspace.boundCreate.storageUnavailable',
          },
        });
      expect([...latched.calls, ...older.calls]).toEqual([]);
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
      const error = await refusalOf(() => create(refused.client));
      expect(isBoundCreateIdentityInUse(error)).toBe(true);
      expect(isBoundCreateIdentityInUse(new Error('other'))).toBe(false);
    });
  });
}
