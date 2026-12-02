/**
 * A cloud project's template share over the web core (CAN-6924).
 *
 * `core.workspace.templateShare.get`, `.publish` and `.unpublish` answer what
 * `/api/cloud/workspaces/:workspaceId/template-share` does, from the same
 * service: the share state, a publish built from the dialog's draft, and
 * Stop sharing. A project the caller can't read is not_found, and a refused
 * publish keeps the route's message. The Share tab's reads and writes go
 * over the page's connection where it serves them, and give the same answers
 * the route gives; without the operations they use the route. Desktop does
 * not register them.
 */
jest.mock('server-only', () => ({}));
jest.mock('@/lib/auth', () => ({}));
// The global client: a read on it while a share transaction holds a pool
// connection waits for a second one, which a one-connection pool never has.
jest.mock('@/lib/prisma', () => ({
  prisma: new Proxy(
    {},
    {
      get: (_target, property) => {
        if (typeof property === 'symbol' || property === 'then')
          return undefined;
        throw new Error(`The global client ran prisma.${property}.`);
      },
    },
  ),
}));
// The cloud surface gate every `/api/cloud` route passes first: open.
jest.mock('@/lib/agentic-core/config', () => ({
  ...jest.requireActual('@/lib/agentic-core/config'),
  isAgenticCoreEnabledByDeployment: () => true,
}));
jest.mock('@/lib/feature-flags/cloud', () => ({
  isCloudAgentsEnabledForBrowserUser: async () => true,
  resolveCloudSurface: async () => 'available',
}));
jest.mock('@/lib/session-user', () => ({
  getCurrentSessionUser: async () => ({
    ok: true,
    user: { id: 7, isAnonymous: false },
  }),
  jsonError: (status: number, error: string) =>
    Response.json({ error }, { status }),
}));
jest.mock('@/lib/brand', () => ({
  requireBrandForRequest: async () => ({ id: 'canopy' }),
}));
/** Whether a share transaction is open: no global-client read may run then. */
let mockInTransaction = false;
const mockOutside = (read: string): void => {
  if (mockInTransaction)
    throw new Error(`${read} ran on the global client inside the transaction.`);
};
jest.mock('@/lib/plans/plan-web-session', () => ({
  getCanopyApiUserForWebSession: async () => {
    mockOutside('The caller read');
    return { id: 7, externalId: 'u-7' };
  },
}));
/** What happened, in order: a stored outcome's commit and the effects after it. */
const mockLog: string[] = [];
/** Outcomes stored by key, as the replay store commits them with the write. */
const mockOutcomes = new Map<string, unknown>();
// A keyed write and its outcome commit together; a stored key replays without
// running. The real store's claim and replay are its own suite's.
jest.mock('@/lib/web-core/idempotency', () => ({
  withTransactionalIdempotency: async (
    _session: unknown,
    _operation: unknown,
    key: string,
    _params: unknown,
    run: (tx: unknown) => Promise<unknown>,
  ) => {
    if (mockOutcomes.has(key)) return mockOutcomes.get(key);
    mockInTransaction = true;
    const outcome = await run({ transaction: key }).finally(() => {
      mockInTransaction = false;
    });
    mockOutcomes.set(key, outcome);
    mockLog.push('commit');
    return outcome;
  },
}));

const WORKSPACE = 'ws-share';
/** A project the caller can't read. */
const HIDDEN = 'ws-hidden';
/** Distinct publisher, organization and team, so an owner names which. */
const PUBLISHER = { type: 'user', id: 'u-7', name: 'Publisher' } as const;
const ORGANIZATION = { type: 'organization', id: 'org-1', name: 'Acme' };
const TEAM = {
  type: 'team',
  id: 'team-1',
  name: 'Release team',
  organization: { id: 'org-1', name: 'Acme' },
};
const SAVED = {
  externalId: WORKSPACE,
  name: 'Release kit',
  description: null,
  color: null,
  defaultAgentInstructions: null,
  defaultPluginSelections: null,
  sharedTemplateExternalId: null as string | null,
  sharedTemplateContentHash: null as string | null,
};
let mockSettings = { ...SAVED };
const mockShares = new Map<
  string,
  { externalId: string; audience: string; owner: unknown }
>();
const mockPublished: { document: unknown; options: unknown }[] = [];
const mockRevoked: string[] = [];
/** What the next publish throws, as the share service refuses it. */
let mockPublishRefusal: Error | null = null;
const mockHash = (document: unknown): string =>
  `hash:${JSON.stringify(document)}`;

jest.mock('@/lib/cloud/cloud-service', () => {
  const { CloudNotFoundError } = jest.requireActual<
    typeof import('@/lib/cloud/cloud-errors')
  >('@/lib/cloud/cloud-errors');
  return {
    CloudNotFoundError,
    getWorkspaceSettings: async (_userId: number, workspaceId: string) => {
      mockOutside('The settings read');
      if (workspaceId !== WORKSPACE)
        throw new CloudNotFoundError('workspace not found');
      return { ...mockSettings };
    },
    getWorkspaceCapabilityDefaults: async () => {
      mockOutside('The owner read');
      return { ownerOrganizationId: null };
    },
  };
});
jest.mock('@/lib/workspace-templates/build-document', () => ({
  ...jest.requireActual('@/lib/workspace-templates/build-document'),
  buildWorkspaceTemplateDocumentForUser: async (
    _user: unknown,
    _brand: string,
    settings: { name: string },
    _ownerOrganizationId: unknown,
    _ownerUserId: unknown,
    db?: unknown,
  ) => {
    if (db === undefined) mockOutside('The template build');
    return {
      document: { name: settings.name },
      omitted: { mcpServers: true, unresolvedRefs: ['acme/gone'] },
      skillPackages: [],
    };
  },
}));
jest.mock('@/lib/workspace-templates/workspace-template-service', () => {
  const { workspaceTemplateSharePath } =
    jest.requireActual<typeof import('@canopy/protocol')>('@canopy/protocol');
  const { WorkspaceTemplateServiceError } = jest.requireActual<
    typeof import('@/lib/workspace-templates/workspace-template-core')
  >('@/lib/workspace-templates/workspace-template-core');
  /** An effect the service runs after its write commits. */
  const after = (
    inTransaction: { afterCommit: (effect: () => void) => void } | undefined,
    effect: string,
  ) => {
    if (inTransaction) inTransaction.afterCommit(() => mockLog.push(effect));
    else mockLog.push(effect);
  };
  return {
    ...jest.requireActual(
      '@/lib/workspace-templates/workspace-template-service',
    ),
    hashWorkspaceTemplateDocument: (document: unknown) => mockHash(document),
    resolveOwnedSourceWorkspaceId: async (
      _userId: number,
      _externalId: string,
      db?: unknown,
    ) => {
      if (db === undefined) mockOutside('The source read');
      return 11;
    },
    resolveTemplateAudience: async (
      _user: unknown,
      input: { audience?: string },
    ) => {
      mockOutside('The audience check');
      return {
        audience: input.audience ?? 'PUBLIC',
        ownerOrganizationTeamId: null,
        ownerOrganizationId: null,
      };
    },
    listWorkspaceTemplateShares: async (
      _user: unknown,
      _search: unknown,
      db?: unknown,
    ) => {
      if (db === undefined) mockOutside('The share list');
      return { shares: [...mockShares.values()] };
    },
    publishWorkspaceTemplateShareForSource: async (
      _user: unknown,
      _source: number,
      document: unknown,
      options: {
        audience: string;
        teamId?: string;
        organizationId?: string;
        resolvedAudience?: unknown;
      },
      inTransaction?: { afterCommit: (effect: () => void) => void },
    ) => {
      // The real service resolves an audience it isn't given on the global client.
      if (!('resolvedAudience' in options) && options.audience !== 'PUBLIC')
        mockOutside('The audience check');
      if (mockPublishRefusal) throw mockPublishRefusal;
      // Production's audience rule: a team or organization share names it.
      if (options.audience === 'TEAM' && options.teamId !== TEAM.id)
        throw new WorkspaceTemplateServiceError(400, 'A team is required.');
      if (
        options.audience === 'ORGANIZATION' &&
        options.organizationId !== ORGANIZATION.id
      )
        throw new WorkspaceTemplateServiceError(
          400,
          'An organization is required.',
        );
      mockPublished.push({ document, options });
      const created = mockSettings.sharedTemplateExternalId === null;
      const externalId = mockSettings.sharedTemplateExternalId ?? 'share-1';
      mockSettings = {
        ...mockSettings,
        sharedTemplateExternalId: externalId,
        sharedTemplateContentHash: mockHash(document),
      };
      mockShares.set(externalId, {
        externalId,
        audience: options.audience,
        owner:
          options.audience === 'TEAM'
            ? TEAM
            : options.audience === 'ORGANIZATION'
              ? ORGANIZATION
              : PUBLISHER,
      });
      after(inTransaction, created ? 'published' : 'republished');
      return {
        externalId,
        sharePath: workspaceTemplateSharePath(externalId),
        pinnedContentHash: mockHash(document),
        created,
      };
    },
    revokeWorkspaceTemplateShare: async (
      _user: unknown,
      externalId: string,
      inTransaction?: { afterCommit: (effect: () => void) => void },
    ) => {
      mockRevoked.push(externalId);
      after(inTransaction, 'revoked');
      mockShares.delete(externalId);
      mockSettings = {
        ...mockSettings,
        sharedTemplateExternalId: null,
        sharedTemplateContentHash: null,
      };
    },
  };
});

/** The routes the browser calls, by method and path; the web core path calls none. */
const routeCalls: string[] = [];
jest.mock('@/lib/backend-api/base', () => ({
  fetchBackendUrl: async (path: string, init?: RequestInit) => {
    routeCalls.push(`${init?.method ?? 'GET'} ${path}`);
    const [, workspaceId] =
      /^\/cloud\/workspaces\/([^/]+)\/template-share$/.exec(path) ?? [];
    const request = new Request(`https://canopy.test/api${path}`, init);
    const context = { params: Promise.resolve({ workspaceId }) };
    const method = init?.method ?? 'GET';
    if (method === 'POST') return route.POST(request, context);
    if (method === 'DELETE') return route.DELETE(request, context);
    return route.GET(request, context);
  },
}));

import { CanonicalCoreError } from '../../../../../../packages/core-client/src/__tests__/fixtures/canonical-core';
import { FakeLeaseCore } from '../../../../../../packages/core-client/src/__tests__/fixtures/lease-core';
import { createHttpTestServer } from '../../../../../../packages/core-transport/src/__tests__/fixtures/http-pair';
import {
  CORE_INSTRUCTION_DEFINITIONS,
  CORE_QUERY_DEFINITIONS,
  CORE_WORKSPACE_TEMPLATE_SHARE_INSTRUCTION_DEFINITIONS,
  CORE_WORKSPACE_TEMPLATE_SHARE_QUERY_DEFINITIONS,
} from '@canopy/protocol/canopy-core';
import { workspaceTemplateSharePath } from '@canopy/protocol';
import * as route from '@/app/api/cloud/workspaces/[workspaceId]/template-share/route';
import {
  publishTemplateShare,
  readTemplateShare,
  unpublishTemplateShare,
} from '@/components/chat/WorkspaceTemplateShareTab';
import { WorkspaceTemplateServiceError } from '@/lib/workspace-templates/workspace-template-core';
import { WEB_CORE_HANDLERS } from '@/lib/web-core/manifest';
import { WebCoreError } from '@/lib/web-core/operations';
import {
  createWebCoreConnection,
  type WebCoreConnection,
} from '@/lib/web-core-client/web-core-connection';
import { outcome, webCoreTestSession } from './outcome';

const SESSION = webCoreTestSession(7);
const METHODS = [
  'core.workspace.templateShare.get',
  'core.workspace.templateShare.publish',
  'core.workspace.templateShare.unpublish',
];
const DRAFT = {
  name: 'Release kit, edited',
  description: 'Ship it',
  color: null,
  defaultAgentInstructions: null,
  defaultPluginSelections: null,
};
const key = (idempotencyKey: string) => ({ _meta: { idempotencyKey } });

const call = (method: string, params: Record<string, unknown>) =>
  outcome(WEB_CORE_HANDLERS[method]!.handle({ session: SESSION, params }));

const owners: WebCoreConnection[] = [];

/** The real browser connection to a test core serving the web core's handlers. */
async function open({ serves = true } = {}): Promise<WebCoreConnection> {
  const core = new FakeLeaseCore();
  const methods = serves ? METHODS : [];
  const http = createHttpTestServer((server) => {
    core.serve(server, {
      handlers: Object.fromEntries(
        methods.map((method) => [
          method,
          async (params: Record<string, unknown>) => {
            try {
              return await WEB_CORE_HANDLERS[method]!.handle({
                session: SESSION,
                params,
              });
            } catch (error) {
              if (error instanceof WebCoreError)
                throw new CanonicalCoreError(error.payload);
              throw error;
            }
          },
        ]),
      ),
      initialize: {
        capabilities: {
          operations: [
            'core.client.lease.acquire',
            'core.client.lease.renew',
            'core.client.lease.release',
            ...methods,
          ],
          events: [],
          streams: [],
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

beforeEach(() => {
  mockSettings = { ...SAVED };
  mockShares.clear();
  mockPublished.length = 0;
  mockRevoked.length = 0;
  mockPublishRefusal = null;
  mockLog.length = 0;
  mockOutcomes.clear();
  mockInTransaction = false;
  routeCalls.length = 0;
});

afterEach(async () => {
  await Promise.all(owners.splice(0).map((owner) => owner.close()));
});

describe('core.workspace.templateShare.* on the web core (CAN-6924)', () => {
  it('reads no share before one is published, as the route does', async () => {
    const got = await call('core.workspace.templateShare.get', {
      workspaceId: WORKSPACE,
    });
    expect(got).toEqual({ ok: true, result: { share: null } });
  });

  it("publishes the draft, republishes it in place, and reads the share's state", async () => {
    const first = await call('core.workspace.templateShare.publish', {
      workspaceId: WORKSPACE,
      draft: DRAFT,
      audience: 'TEAM',
      teamId: 'team-1',
      ...key('publish-1'),
    });
    const share = {
      externalId: 'share-1',
      sharePath: workspaceTemplateSharePath('share-1'),
      pinnedContentHash: mockHash({ name: DRAFT.name }),
      upToDate: true,
      omitted: { mcpServers: true, unresolvedRefs: ['acme/gone'] },
      audience: 'TEAM',
      // The team it is shared with, not the publisher.
      owner: { id: TEAM.id, name: TEAM.name },
    };
    expect(first).toEqual({ ok: true, result: { share, created: true } });
    // The document is built from the draft, not the saved settings.
    expect(mockPublished).toEqual([
      {
        document: { name: DRAFT.name },
        options: {
          skillPackages: [],
          audience: 'TEAM',
          teamId: 'team-1',
          // Checked before the transaction opens, so the service needn't read it.
          resolvedAudience: {
            audience: 'TEAM',
            ownerOrganizationTeamId: null,
            ownerOrganizationId: null,
          },
        },
      },
    ]);
    // The saved name differs from the draft the link pins: no longer current.
    expect(
      await call('core.workspace.templateShare.get', {
        workspaceId: WORKSPACE,
      }),
    ).toEqual({ ok: true, result: { share: { ...share, upToDate: false } } });
    // Republishing a changed draft to the same team keeps the link and moves its pin.
    const edited = { ...DRAFT, name: 'Release kit, v2' };
    expect(
      await call('core.workspace.templateShare.publish', {
        workspaceId: WORKSPACE,
        draft: edited,
        audience: 'TEAM',
        teamId: 'team-1',
        ...key('publish-2'),
      }),
    ).toEqual({
      ok: true,
      result: {
        share: {
          ...share,
          pinnedContentHash: mockHash({ name: edited.name }),
        },
        created: false,
      },
    });
    // A team share names its team, as production's audience rule requires.
    expect(
      await call('core.workspace.templateShare.publish', {
        workspaceId: WORKSPACE,
        audience: 'TEAM',
        ...key('publish-3'),
      }),
    ).toMatchObject({ ok: false, error: { kind: 'invalid_argument' } });
  });

  it('commits a keyed write with its outcome, replays it under the same key, and notifies only after the commit', async () => {
    const publish = () =>
      call('core.workspace.templateShare.publish', {
        workspaceId: WORKSPACE,
        audience: 'PUBLIC',
        ...key('publish-once'),
      });
    const first = await publish();
    expect(await publish()).toEqual(first);
    expect(mockPublished).toHaveLength(1);
    await call('core.workspace.templateShare.unpublish', {
      workspaceId: WORKSPACE,
      ...key('stop-once'),
    });
    expect(mockLog).toEqual(['commit', 'published', 'commit', 'revoked']);
  });

  it('stops sharing, and answers revoked false when nothing was shared', async () => {
    await call('core.workspace.templateShare.publish', {
      workspaceId: WORKSPACE,
      audience: 'PUBLIC',
      ...key('publish-1'),
    });
    const stop = (idempotencyKey: string) =>
      call('core.workspace.templateShare.unpublish', {
        workspaceId: WORKSPACE,
        ...key(idempotencyKey),
      });
    expect(await stop('stop-1')).toEqual({
      ok: true,
      result: { revoked: true },
    });
    expect(mockRevoked).toEqual(['share-1']);
    expect(await stop('stop-2')).toEqual({
      ok: true,
      result: { revoked: false },
    });
  });

  it("refuses a project the caller can't read as not_found, as the route's 404", async () => {
    for (const [method, params] of [
      ['core.workspace.templateShare.get', {}],
      [
        'core.workspace.templateShare.publish',
        { audience: 'PUBLIC', ...key('hidden-publish') },
      ],
      ['core.workspace.templateShare.unpublish', key('hidden-stop')],
    ] as const)
      expect(
        await call(method, { workspaceId: HIDDEN, ...params }),
      ).toMatchObject({ ok: false, error: { kind: 'not_found' } });
    const response = await route.GET(
      new Request(
        `https://canopy.test/api/cloud/workspaces/${HIDDEN}/template-share`,
      ),
      { params: Promise.resolve({ workspaceId: HIDDEN }) },
    );
    expect(response.status).toBe(404);
  });

  it("keeps the share service's refusal and its message", async () => {
    mockPublishRefusal = new WorkspaceTemplateServiceError(
      422,
      'A skill in this template looks like it holds a secret.',
    );
    expect(
      await call('core.workspace.templateShare.publish', {
        workspaceId: WORKSPACE,
        audience: 'PUBLIC',
        ...key('secret'),
      }),
    ).toEqual({
      ok: false,
      error: {
        kind: 'failed_precondition',
        message: 'A skill in this template looks like it holds a secret.',
        retry: { kind: 'never' },
      },
    });
  });

  it('is not served by desktop: the definitions stay out of the composed registries', () => {
    for (const name of Object.keys(
      CORE_WORKSPACE_TEMPLATE_SHARE_QUERY_DEFINITIONS,
    ))
      expect(Object.hasOwn(CORE_QUERY_DEFINITIONS, name)).toBe(false);
    for (const name of Object.keys(
      CORE_WORKSPACE_TEMPLATE_SHARE_INSTRUCTION_DEFINITIONS,
    ))
      expect(Object.hasOwn(CORE_INSTRUCTION_DEFINITIONS, name)).toBe(false);
  });
});

describe("the Share tab's reads and writes (CAN-6924)", () => {
  /** Publish, read and stop sharing through one path, recording each answer. */
  async function walk(webCore: WebCoreConnection | null) {
    const before = await readTemplateShare(webCore, WORKSPACE);
    const published = await publishTemplateShare(webCore, WORKSPACE, {
      draft: DRAFT,
      audience: 'ORGANIZATION',
      organizationId: 'org-1',
    });
    const after = await readTemplateShare(webCore, WORKSPACE);
    await unpublishTemplateShare(webCore, WORKSPACE);
    const stopped = await readTemplateShare(webCore, WORKSPACE);
    return { before, published, after, stopped };
  }

  it('answers over the web core what it answers over the route, calling no route', async () => {
    const overRoute = await walk(null);
    expect(routeCalls).toHaveLength(5);
    const overRoutePublishes = mockPublished.splice(0);
    routeCalls.length = 0;
    const overWebCore = await walk(await open());
    expect(routeCalls).toEqual([]);
    expect(overWebCore).toEqual(overRoute);
    // The same publish, plus the audience the web core checked before its transaction.
    expect(
      mockPublished.map(({ document, options }) => {
        const { resolvedAudience, ...rest } = options as Record<
          string,
          unknown
        >;
        expect(resolvedAudience).toMatchObject({ audience: 'ORGANIZATION' });
        return { document, options: rest };
      }),
    ).toEqual(overRoutePublishes);
    // The organization it is shared with, not the publisher, on both paths.
    expect(overWebCore.published).toMatchObject({
      audience: 'organization',
      owner: { id: ORGANIZATION.id, name: ORGANIZATION.name },
      omitted: { mcpServers: true, unresolvedRefs: ['acme/gone'] },
    });
    expect(overWebCore.stopped).toBeNull();
  });

  it('uses the route where the connection does not serve the operations', async () => {
    const owner = await open({ serves: false });
    await readTemplateShare(owner, WORKSPACE);
    await publishTemplateShare(owner, WORKSPACE, {
      draft: DRAFT,
      audience: 'PUBLIC',
    });
    await unpublishTemplateShare(owner, WORKSPACE);
    expect(routeCalls).toEqual([
      `GET /cloud/workspaces/${WORKSPACE}/template-share`,
      `POST /cloud/workspaces/${WORKSPACE}/template-share`,
      `DELETE /cloud/workspaces/${WORKSPACE}/template-share`,
    ]);
  });

  it("names a failed read's reason for Copy details, and throws only its own sentence on a refused publish", async () => {
    const owner = await open();
    for (const webCore of [owner, null]) {
      await expect(readTemplateShare(webCore, HIDDEN)).rejects.toMatchObject({
        message: 'Couldn’t check this share link.',
        details: 'Project not found.',
      });
      mockPublishRefusal = new WorkspaceTemplateServiceError(
        422,
        'A skill in this template looks like it holds a secret.',
      );
      await expect(
        publishTemplateShare(webCore, WORKSPACE, {
          draft: DRAFT,
          audience: 'PUBLIC',
        }),
      ).rejects.toThrow(/^Couldn’t share this /);
      mockPublishRefusal = null;
    }
  });
});

describe("the share service in a caller's transaction (CAN-6924)", () => {
  const service = jest.requireActual<
    typeof import('@/lib/workspace-templates/workspace-template-service')
  >('@/lib/workspace-templates/workspace-template-service');
  const documents = jest.requireActual<
    typeof import('@/lib/workspace-templates/build-document')
  >('@/lib/workspace-templates/build-document');
  const SHARE = '77777777-7777-4777-8777-777777777777';
  const SOURCE = '88888888-8888-4888-8888-888888888888';
  const user = {
    id: 7,
    externalId: 'u-7',
    organizationIds: [],
    organizationTeamIds: [],
  } as unknown as Parameters<typeof service.revokeWorkspaceTemplateShare>[0];
  /** Every read and write in it; the global client throws if anything reaches it. */
  function transaction() {
    const calls: string[] = [];
    const model = (name: string, answers: Record<string, unknown>) =>
      Object.fromEntries(
        Object.entries(answers).map(([method, answer]) => [
          method,
          async () => {
            calls.push(`${name}.${method}`);
            return answer;
          },
        ]),
      );
    const tx = {
      $executeRaw: async () => 1,
      $queryRaw: async () => [],
      cloudWorkspace: model('cloudWorkspace', {
        findFirst: { id: 11, sharedTemplateExternalId: null },
        update: {},
        updateMany: { count: 1 },
      }),
      customSkill: model('customSkill', { findMany: [] }),
      pluginMarketplace: model('pluginMarketplace', { findMany: [] }),
      skillCollection: model('skillCollection', { findMany: [] }),
      workspaceTemplateShare: model('workspaceTemplateShare', {
        create: { id: 3, externalId: SHARE, pinnedContentHash: 'pin' },
        findFirst: {
          id: 3,
          externalId: SHARE,
          curated: false,
          pinnedContentHash: 'pin',
          audience: 'PUBLIC',
          createdByUserId: 7,
          ownerOrganizationTeamId: null,
          ownerOrganizationId: null,
        },
        findMany: [],
        updateMany: { count: 1 },
      }),
      workspaceTemplateShareSkillPackageLink: model(
        'workspaceTemplateShareSkillPackageLink',
        { deleteMany: { count: 0 }, createMany: { count: 0 } },
      ),
    };
    const effects: (() => void)[] = [];
    return {
      calls,
      effects,
      inTransaction: {
        tx: tx as never,
        afterCommit: (effect: () => void) => effects.push(effect),
      },
    };
  }

  it('builds, publishes, lists and revokes on the transaction alone, holding effects for after the commit', async () => {
    const { calls, effects, inTransaction } = transaction();
    const built = await documents.buildWorkspaceTemplateDocumentForUser(
      user,
      'canopy',
      {
        ...SAVED,
        defaultPluginSelections: {
          collectionIds: ['99999999-9999-4999-8999-999999999999'],
          skillRefs: [{ sourceId: 'cloud-custom', skillName: SOURCE }],
          pluginRefs: [
            { marketplaceId: `marketplace:${SOURCE}`, pluginName: 'tools' },
          ],
          mcpServerRefs: [],
        },
      } as never,
      null,
      7,
      inTransaction.tx,
    );
    expect(
      await service.resolveOwnedSourceWorkspaceId(7, SOURCE, inTransaction.tx),
    ).toBe(11);
    const published = await service.publishWorkspaceTemplateShareForSource(
      user,
      11,
      built.document,
      {
        skillPackages: [],
        audience: 'PUBLIC',
        resolvedAudience: {
          audience: 'PUBLIC',
          ownerOrganizationTeamId: null,
          ownerOrganizationId: null,
        },
      },
      inTransaction,
    );
    expect(published).toMatchObject({ externalId: SHARE, created: true });
    await service.listWorkspaceTemplateShares(
      user,
      undefined,
      inTransaction.tx,
    );
    await service.revokeWorkspaceTemplateShare(user, SHARE, inTransaction);
    expect(calls).toEqual(
      expect.arrayContaining([
        'customSkill.findMany',
        'pluginMarketplace.findMany',
        'skillCollection.findMany',
        'workspaceTemplateShare.create',
        'workspaceTemplateShare.findMany',
        'workspaceTemplateShare.findFirst',
        'workspaceTemplateShare.updateMany',
      ]),
    );
    // The PUBLISHED and REVOKED share events wait for the commit.
    expect(effects).toHaveLength(2);
  });
});
