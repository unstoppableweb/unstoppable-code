// A cloud project's Trash retention saved over the web core (CAN-6093):
// `core.workspace.cowork.update` at revision 2 takes `deletionRetentionDays`
// and saves it as `PATCH /api/cloud/workspaces/[id]` does, through the same
// parser and settings service, answering the stored settings as
// `cloudSettings`. With canopy-web-core-client on, the settings dialog saves
// retention over the real browser connection and takes its baseline from that
// answer, as it does from the PATCH's `workspace`, with no PATCH sent.
// Without a connection, or without revision 2, it sends today's PATCH.
jest.mock('@/lib/prisma', () => ({ prisma: {} }));
jest.mock('@/lib/agentic-core/config', () => ({
  ...jest.requireActual('@/lib/agentic-core/config'),
  isAgenticCoreEnabledByDeployment: () => true,
}));
jest.mock('@/lib/feature-flags/cloud', () => ({
  isCloudAgentsEnabledForBrowserUser: async () => true,
  resolveCloudSurface: async () => 'available',
}));
const mockUser = { id: 7, isAnonymous: false };
jest.mock('@/lib/session-user', () => ({
  getCurrentSessionUser: async () => ({ ok: true, user: mockUser }),
  jsonError: (status: number, error: string) =>
    Response.json({ error }, { status }),
}));
/** The settings service both surfaces save through. */
const mockUpdate = jest.fn();
jest.mock('@/lib/cloud/cloud-service', () => {
  const { CloudNotFoundError } = jest.requireActual('@/lib/cloud/cloud-errors');
  return {
    CloudNotFoundError,
    archiveWorkspace: jest.fn(),
    updateWorkspaceSettings: (...args: unknown[]) => mockUpdate(...args),
  };
});

/** The REST calls the browser makes; the flag-on path makes none. */
const routeCalls: { path: string; method: string; body: unknown }[] = [];
jest.mock('@/lib/backend-api/base', () => ({
  fetchBackendUrl: (
    path: string,
    init: RequestInit = {},
  ): Promise<Response> => {
    routeCalls.push({
      path,
      method: init.method ?? 'GET',
      body: init.body,
    });
    return callWorkspaceRoute(path, init);
  },
}));

import { CanonicalCoreError } from '../../../../../../packages/core-client/src/__tests__/fixtures/canonical-core';
import { FakeLeaseCore } from '../../../../../../packages/core-client/src/__tests__/fixtures/lease-core';
import { createHttpTestServer } from '../../../../../../packages/core-transport/src/__tests__/fixtures/http-pair';
import { CORE_GUARDED_SETTINGS_INSTRUCTION_DEFINITIONS } from '@canopy/protocol/canopy-core';
import { PATCH as workspaceRoute } from '@/app/api/cloud/workspaces/[workspaceId]/route';
import { WebCoreError } from '@/lib/web-core/operations';
import {
  DEFAULT_DEPS,
  updateWebCoreCoworkSettings,
  type WebCoreWorkspaceCommandDeps,
} from '@/lib/web-core/workspace-commands';
import { webCoreTestSession } from '@/lib/web-core/__tests__/outcome';
import {
  createWebCoreConnection,
  type WebCoreConnection,
} from '@/lib/web-core-client/web-core-connection';
import {
  patchWorkspaceSettings,
  saveWorkspaceRetention,
} from '../CloudWorkspaceSettingsDialog';
import { saveWorkspaceSettingsEdit } from '../web-core-requests';

const PROJECT = '00000000-0000-4000-8000-0000000000c1';
const COWORK_UPDATE =
  CORE_GUARDED_SETTINGS_INSTRUCTION_DEFINITIONS['core.workspace.cowork.update'];

/** What the settings service stores after the save, as REST answers it. */
const STORED = {
  externalId: PROJECT,
  name: 'Notes',
  description: null,
  color: 'teal',
  defaultModelDefinitionId: null,
  deletionRetentionDays: 30,
  defaultAgentInstructions: null,
  defaultPluginSelections: null,
  defaultPluginSelectionsRevision: 2,
  hostModeEnabled: false,
  hostPorts: [],
  egressAllowedHosts: [],
  createdAtMs: 1_690_000_000_001,
  executionKind: 'COWORK',
  repository: null,
};

function callWorkspaceRoute(
  path: string,
  init: RequestInit,
): Promise<Response> {
  const match = /^\/cloud\/workspaces\/([^/?]+)$/.exec(path);
  if (!match || init.method !== 'PATCH')
    throw new Error(`No route for ${path}`);
  return workspaceRoute(
    new Request(`https://canopy.test/api${path}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: init.body ?? null,
    }),
    {
      params: Promise.resolve({
        workspaceId: decodeURIComponent(match[1] ?? ''),
      }),
    },
  );
}

const session = webCoreTestSession(7);
/** The real commands' service and replay, with the revision read faked. */
const deps: WebCoreWorkspaceCommandDeps = {
  ...DEFAULT_DEPS,
  readWorkspace: async () =>
    ({
      workspaceId: PROJECT,
      revision: 3,
      createdAt: '2026-11-01T00:00:00.000Z',
      updatedAt: '2026-11-01T00:00:00.000Z',
    }) as unknown as Awaited<
      ReturnType<WebCoreWorkspaceCommandDeps['readWorkspace']>
    >,
  withIdempotency: (async (
    _session: unknown,
    operation: { readonly result: { parse: (value: unknown) => unknown } },
    _key: unknown,
    _params: unknown,
    run: () => Promise<unknown>,
  ) =>
    operation.result.parse(
      await run(),
    )) as WebCoreWorkspaceCommandDeps['withIdempotency'],
};
const owners: WebCoreConnection[] = [];

/** The real browser connection to a test core serving the web core's update. */
async function open({ revision = true } = {}): Promise<WebCoreConnection> {
  const core = new FakeLeaseCore();
  const http = createHttpTestServer((server) => {
    core.serve(server, {
      handlers: {
        'core.workspace.cowork.update': async (
          params: Record<string, unknown>,
        ) => {
          try {
            return COWORK_UPDATE.result.parse(
              await updateWebCoreCoworkSettings(
                session,
                COWORK_UPDATE.params.parse(params),
                deps,
              ),
            );
          } catch (error) {
            if (error instanceof WebCoreError)
              throw new CanonicalCoreError(error.payload);
            throw error;
          }
        },
      },
      initialize: {
        capabilities: {
          operations: [
            'core.client.lease.acquire',
            'core.client.lease.renew',
            'core.client.lease.release',
            'core.workspace.cowork.update',
          ],
          events: [],
          streams: [],
          schemaRevisions: revision
            ? {
                'core.workspace.cowork.update': 2,
                'core.workspace.instructions.update': 2,
              }
            : { 'core.workspace.instructions.update': 2 },
        },
        runtime: {
          runtimeId: 'helm-release',
          hostId: 'cluster',
          authorityId: 'web-core-authority',
          profile: 'core+worker',
          daemonEpoch: 'web-core-cursor-1',
          protocolVersions: [1],
          state: 'ready',
          buildVersion: 'test',
        },
      },
    });
    return true;
  });
  const owner = createWebCoreConnection({
    fetch: (path, init) => http.fetch(`/api${path}`, init),
  });
  owners.push(owner);
  await new Promise<void>((resolve) => {
    if (owner.getSnapshot().state === 'online') return resolve();
    const stop = owner.subscribe(() => {
      if (owner.getSnapshot().state !== 'online') return;
      stop();
      resolve();
    });
  });
  return owner;
}

const keyed = (settings: Record<string, unknown>, revision?: 2) =>
  COWORK_UPDATE.params.parse({
    workspaceId: PROJECT,
    ...(revision === undefined ? {} : { revision }),
    settings,
    _meta: { idempotencyKey: crypto.randomUUID() },
  });

beforeEach(() => {
  routeCalls.length = 0;
  mockUser.isAnonymous = false;
  mockUpdate.mockReset().mockResolvedValue({ settings: STORED });
});

afterEach(async () => {
  await Promise.all(owners.splice(0).map((owner) => owner.close()));
});

describe('core.workspace.cowork.update revision 2 (CAN-6093)', () => {
  it('saves retention as the PATCH does and answers its workspace as cloudSettings', async () => {
    mockUpdate.mockResolvedValue({
      settings: STORED,
      warnings: ['The sandbox ports did not sync.'],
    });
    const rest = await callWorkspaceRoute(`/cloud/workspaces/${PROJECT}`, {
      method: 'PATCH',
      body: JSON.stringify({ deletionRetentionDays: 30 }),
    });
    expect(rest.status).toBe(200);
    const body = (await rest.json()) as Record<string, unknown>;
    const answer = COWORK_UPDATE.result.parse(
      await updateWebCoreCoworkSettings(
        session,
        keyed({ deletionRetentionDays: 30 }, 2),
        deps,
      ),
    );
    expect(answer).toEqual({
      workspaceId: PROJECT,
      cloudSettings: body.workspace,
      warnings: body.warnings,
    });
    // One write each, by the same user, with the same patch.
    const [viaRoute, viaCore] = mockUpdate.mock.calls.map(
      ([user, workspaceId, patch]: unknown[]) => [
        (user as { id: number }).id,
        workspaceId,
        patch,
      ],
    );
    expect(viaCore).toEqual(viaRoute);
    expect(viaCore).toEqual([7, PROJECT, { deletionRetentionDays: 30 }]);
  });

  it('refuses retention without revision 2, out of range, or for a guest, before any write', async () => {
    await expect(
      updateWebCoreCoworkSettings(
        session,
        keyed({ deletionRetentionDays: 30 }),
        deps,
      ),
    ).rejects.toMatchObject({ payload: { kind: 'invalid_argument' } });
    expect(() => keyed({ deletionRetentionDays: 0 }, 2)).toThrow();
    // The desktop's archive expiry is still not this field.
    await expect(
      updateWebCoreCoworkSettings(
        session,
        keyed({ archiveRetentionDays: 30 }, 2),
        deps,
      ),
    ).rejects.toMatchObject({ payload: { kind: 'capability_unavailable' } });
    await expect(
      updateWebCoreCoworkSettings(
        {
          ...session,
          user: { ...session.user, isAnonymous: true },
        },
        keyed({ deletionRetentionDays: 30 }, 2),
        deps,
      ),
    ).rejects.toMatchObject({ payload: { kind: 'unauthenticated' } });
    expect(mockUpdate).not.toHaveBeenCalled();
  });
});

describe("the settings dialog's retention save (CAN-6093)", () => {
  it('saves over the connection and takes the same baseline as the PATCH, with no PATCH sent', async () => {
    const viaRoute = await patchWorkspaceSettings(PROJECT, {
      deletionRetentionDays: 30,
    });
    expect(viaRoute.settings).toEqual(STORED);
    routeCalls.length = 0;
    const owner = await open();
    await expect(saveWorkspaceRetention(PROJECT, 30, owner)).resolves.toEqual(
      viaRoute,
    );
    // The dialog's Save with only retention changed: the edit is empty and
    // retention is its host's last call.
    const applied: unknown[] = [];
    await saveWorkspaceSettingsEdit(owner, PROJECT, {}, 30, 2, {
      stored: () => undefined,
      warned: () => undefined,
      saved: () => undefined,
      reread: async () => undefined,
      patch: async ({ deletionRetentionDays }) => {
        const answer = await saveWorkspaceRetention(
          PROJECT,
          deletionRetentionDays,
          owner,
        );
        applied.push(answer.settings);
        return answer.warnings;
      },
    });
    expect(applied).toEqual([STORED]);
    expect(routeCalls).toEqual([]);
  });

  it("reads a refused save as the dialog's save failure, with the server's text", async () => {
    mockUpdate.mockRejectedValue(
      new (jest.requireActual('@/lib/cloud/cloud-errors').CloudNotFoundError)(
        'workspace not found',
      ),
    );
    const owner = await open();
    await expect(
      saveWorkspaceRetention(PROJECT, 30, owner),
    ).rejects.toMatchObject({ message: expect.stringMatching(/save/i) });
    expect(routeCalls).toEqual([]);
  });

  it("sends today's PATCH without a connection, or without revision 2", async () => {
    const owner = await open({ revision: false });
    for (const connection of [null, owner])
      await expect(
        saveWorkspaceRetention(PROJECT, 30, connection),
      ).resolves.toEqual({ settings: STORED, warnings: [] });
    expect(routeCalls).toEqual([
      {
        path: `/cloud/workspaces/${PROJECT}`,
        method: 'PATCH',
        body: '{"deletionRetentionDays":30}',
      },
      {
        path: `/cloud/workspaces/${PROJECT}`,
        method: 'PATCH',
        body: '{"deletionRetentionDays":30}',
      },
    ]);
  });
});
