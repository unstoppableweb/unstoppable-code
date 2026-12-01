import { CanonicalCoreError } from '../../../../../../packages/core-client/src/__tests__/fixtures/canonical-core';
import { FakeLeaseCore } from '../../../../../../packages/core-client/src/__tests__/fixtures/lease-core';
import { createHttpTestServer } from '../../../../../../packages/core-transport/src/__tests__/fixtures/http-pair';
import {
  CORE_WORKSPACE_CREATE_SCHEMA_REVISION,
  type CanopyErrorPayload,
} from '@canopy/protocol/canopy-core';
import {
  createWebCoreConnection,
  type WebCoreConnection,
} from '@/lib/web-core-client/web-core-connection';
import { prepareCloudRepositoryCreate } from '../cloud-workspace-create-payload';
import { requestCloudRepositoryCreate } from '../cloud-repository-requests';
import { CloudRequestError } from '../cloud-request-error';
import {
  createCoworkWorkspaceOverWebCore,
  servesWorkspaceCreate,
} from '../web-core-workspace-create';

jest.mock('server-only', () => ({}));

// Project create over the web core (CAN-6093): with a connection that
// advertises core.workspace.create revision 2, the Cowork, template and
// repository creates go as core.workspace.create on the real browser
// connection, under the caller's project id claim (the repository create's
// persisted draft claim), so a retry after a reload, a flag flip or the key
// window answers the same project. Without revision 2 the whole create
// stays on REST. A repository create reads its setup back over the
// repository route the setup follow already reads.

const CLAIM = '0c000000-0000-4000-8000-0000000000cc';
const ORG = '0a000000-0000-4000-8000-0000000000aa';
const AT = '2026-11-12T00:00:00.000Z';

const REPOSITORY = {
  provider: 'github',
  host: 'github.com',
  ownerLogin: 'acme',
  repoName: 'app',
  fullName: 'acme/app',
  providerRepoId: '1001',
  htmlUrl: 'https://github.com/acme/app',
  cloneUrl: 'https://github.com/acme/app.git',
  visibility: 'private',
  defaultBranch: 'main',
  verifiedAt: AT,
  installationId: '42',
  subdirectoryName: 'app',
  provisioning: { state: 'PENDING', retryable: false, errorCode: null },
  manifest: { commitSha: 'a'.repeat(40), present: false, hash: null },
  coreSandboxTemplateId: null,
  templateRevision: 0,
  warnings: [],
};

const routes: string[] = [];
let core: { fetch: (path: string, init?: RequestInit) => Promise<Response> };
jest.mock('@/lib/backend-api/base', () => ({
  backendApiUrl: (path: string) => `https://example.com/api${path}`,
  fetchBackendUrl: (path: string, init: RequestInit = {}) => {
    if (path.startsWith('/cloud/core/connections'))
      return core.fetch(`/api${path}`, init);
    routes.push(`${init.method ?? 'GET'} ${path}`);
    return Promise.resolve(
      path.endsWith('/repository')
        ? Response.json(
            { repository: REPOSITORY },
            { status: 202, headers: { 'Retry-After': '3' } },
          )
        : Response.json({}, { status: 500 }),
    );
  },
}));

const calls: Record<string, unknown>[] = [];
let refusal: CanopyErrorPayload | null = null;
let answer: () => unknown;
const owners: WebCoreConnection[] = [];

const created = (workspaceId: string) => ({
  workspace: {
    workspaceId,
    name: 'Notes',
    kind: 'cowork',
    temporary: false,
    repositories: [],
    settingsRevision: 1,
    revision: 1,
    createdAt: AT,
    updatedAt: AT,
  },
  operation: null,
});

async function connect(revision?: number): Promise<WebCoreConnection> {
  const fake = new FakeLeaseCore();
  core = createHttpTestServer((server) => {
    fake.serve(server, {
      handlers: {
        'core.workspace.create': async (params: Record<string, unknown>) => {
          calls.push(params);
          if (refusal) throw new CanonicalCoreError(refusal);
          return answer();
        },
      },
      initialize: {
        capabilities: {
          operations: [
            'core.client.lease.acquire',
            'core.client.lease.renew',
            'core.client.lease.release',
            'core.workspace.create',
          ],
          events: [],
          streams: [],
          ...(revision === undefined
            ? {}
            : { schemaRevisions: { 'core.workspace.create': revision } }),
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
  const owner = createWebCoreConnection();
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
  calls.length = 0;
  routes.length = 0;
  refusal = null;
  answer = () => created(CLAIM);
});

afterEach(async () => {
  await Promise.all(owners.splice(0).map((owner) => owner.close()));
});

describe('Project create over the web core (CAN-6093)', () => {
  it('serves the create only where revision 2 is advertised; otherwise the whole create stays on REST', async () => {
    expect(servesWorkspaceCreate(null)).toBe(false);
    expect(servesWorkspaceCreate(await connect())).toBe(false);
    expect(
      servesWorkspaceCreate(
        await connect(CORE_WORKSPACE_CREATE_SCHEMA_REVISION),
      ),
    ).toBe(true);
  });

  it('sends a Cowork or template create under its claim at revision 2, and answers the project', async () => {
    const connection = await connect(CORE_WORKSPACE_CREATE_SCHEMA_REVISION);
    expect(
      await createCoworkWorkspaceOverWebCore(connection, {
        name: 'Notes',
        externalId: CLAIM,
        firstWorkspaceOnly: false,
        blueprint: {
          blueprintExternalId: 'template-1',
          blueprintContentHash: 'hash-1',
          blueprintSeed: 'shared',
        },
        ownerOrganizationId: ORG,
      }),
    ).toEqual({ workspaceId: CLAIM });
    expect(calls).toEqual([
      {
        name: 'Notes',
        source: { kind: 'empty', workspaceKind: 'cowork' },
        temporary: false,
        revision: CORE_WORKSPACE_CREATE_SCHEMA_REVISION,
        workspaceId: CLAIM,
        blueprintExternalId: 'template-1',
        blueprintContentHash: 'hash-1',
        blueprintSeed: 'shared',
        ownerOrganizationId: ORG,
        _meta: { idempotencyKey: expect.any(String) },
      },
    ]);
    expect(routes).toEqual([]);
  });

  it('sends the first-project create without a claim, and answers a declined one as no project', async () => {
    const connection = await connect(CORE_WORKSPACE_CREATE_SCHEMA_REVISION);
    answer = () => ({ workspace: null, operation: null });
    expect(
      await createCoworkWorkspaceOverWebCore(connection, {
        name: 'Notes',
        externalId: null,
        firstWorkspaceOnly: true,
        blueprint: null,
        ownerOrganizationId: null,
      }),
    ).toEqual({ workspaceId: null });
    expect(calls[0]).not.toHaveProperty('workspaceId');
    expect(calls[0]).toMatchObject({ firstWorkspaceOnly: true });
  });

  it("re-sends a repository create's persisted draft claim after a reload, under a new key, and reads its setup back", async () => {
    const command = {
      name: 'App',
      repository: { source: 'github-url', url: 'https://github.com/acme/app' },
    };
    const mint = jest.fn(() => CLAIM);
    const first = prepareCloudRepositoryCreate(command, null, mint);
    if (!first.ok) throw new Error('unexpected refusal');
    // The reload: a new page reads the stored claim and a new connection.
    const reloaded = prepareCloudRepositoryCreate(
      command,
      first.prepared.claim,
      () => '0e000000-0000-4000-8000-0000000000ee',
    );
    if (!reloaded.ok) throw new Error('unexpected refusal');
    for (const { prepared } of [first, reloaded]) {
      const connection = await connect(CORE_WORKSPACE_CREATE_SCHEMA_REVISION);
      expect(
        await requestCloudRepositoryCreate(
          prepared.request,
          undefined,
          connection,
        ),
      ).toEqual({
        workspace: null,
        repository: REPOSITORY,
        retryAfterSeconds: 3,
      });
    }
    expect(calls.map((params) => params.workspaceId)).toEqual([CLAIM, CLAIM]);
    const [sent, resent] = calls;
    expect(sent).toMatchObject({
      name: 'App',
      source: {
        kind: 'remote_repositories',
        workspaceKind: 'single_repo',
        repositories: [
          { remoteUrl: 'https://github.com/acme/app', defaultBranch: null },
        ],
      },
      temporary: false,
      revision: CORE_WORKSPACE_CREATE_SCHEMA_REVISION,
    });
    expect(sent).not.toHaveProperty('ownerOrganizationId');
    expect(Reflect.get(Object(resent?._meta), 'idempotencyKey')).not.toBe(
      Reflect.get(Object(sent?._meta), 'idempotencyKey'),
    );
    expect(routes).toEqual([
      `GET /cloud/workspaces/${CLAIM}/repository`,
      `GET /cloud/workspaces/${CLAIM}/repository`,
    ]);
  });

  it("answers a repository refusal as the route's error, with its allowlisted details", async () => {
    const connection = await connect(CORE_WORKSPACE_CREATE_SCHEMA_REVISION);
    const COPY = '0d000000-0000-4000-8000-0000000000dd';
    refusal = {
      kind: 'already_exists',
      message: 'Refused.',
      details: {
        cloudCode: 'cloud-repository-org-copy-exists',
        workspaceId: COPY,
      },
      retry: { kind: 'never' },
    };
    const error = await requestCloudRepositoryCreate(
      {
        externalId: CLAIM,
        name: 'App',
        repository: {
          source: 'github-url',
          url: 'https://github.com/acme/app',
        },
        ownerOrganizationId: ORG,
      },
      undefined,
      connection,
    ).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(CloudRequestError);
    expect(error).toMatchObject({
      code: 'cloud-repository-org-copy-exists',
      details: { workspaceId: COPY },
    });
    expect(calls[0]).toMatchObject({ ownerOrganizationId: ORG });
    expect(routes).toEqual([]);
  });

  it('keeps a picker or Create new repository create on REST, and every create without revision 2', async () => {
    for (const [revision, repository] of [
      [
        CORE_WORKSPACE_CREATE_SCHEMA_REVISION,
        { source: 'github-picker', installationId: '42', providerRepoId: '7' },
      ],
      [undefined, { source: 'github-url', url: 'https://github.com/acme/app' }],
    ] as const) {
      const connection = await connect(revision);
      await requestCloudRepositoryCreate(
        {
          externalId: CLAIM,
          name: 'App',
          repository,
          ownerOrganizationId: null,
        },
        undefined,
        connection,
      ).catch(() => null);
    }
    expect(calls).toEqual([]);
    expect(routes).toEqual([
      'POST /cloud/workspaces',
      'POST /cloud/workspaces',
    ]);
  });
});
