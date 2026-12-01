import {
  CORE_WORKSPACE_COMMAND_INSTRUCTION_DEFINITIONS,
  type CoreWorkspaceCreateParams,
} from '@canopy/protocol/canopy-core';
import type { CloudWorkspaceSummary } from '@/lib/cloud/cloud-service';
import { WorkspaceTemplateServiceError } from '@/lib/workspace-templates/workspace-template-core';
import { seedCuratedBlueprintWorkspace } from '@/lib/workspace-templates/workspace-template-service';
import {
  createWebCoreWorkspace,
  webCoreDerivedId,
  type WebCoreWorkspaceLifecycleDeps,
} from '@/lib/web-core/workspace-lifecycle';
import { outcome, webCoreTestSession } from './outcome';

jest.mock('server-only', () => ({}));
/** The pinned share REST's curated seed reads. */
const mockShare = jest.fn();
jest.mock('@/lib/prisma', () => ({
  prisma: {
    workspaceTemplateShare: {
      findFirst: (...args: unknown[]) => mockShare(...args),
    },
  },
}));

const definition =
  CORE_WORKSPACE_COMMAND_INSTRUCTION_DEFINITIONS['core.workspace.create'];
const SESSION = webCoreTestSession(7);
const ORG = '0a000000-0000-4000-8000-0000000000aa';
const ORG_ID = 42;
const BLUEPRINT = '0b000000-0000-4000-8000-0000000000bb';
const HASH = 'pinned-hash';

function summary(externalId: string): CloudWorkspaceSummary {
  return {
    retainedChatCount: 0,
    deletionRetentionDays: 30,
    externalId,
    name: 'Notes',
    description: null,
    color: null,
    coreSandboxId: null,
    createdAtMs: Date.UTC(2026, 10, 11),
    executionKind: 'COWORK',
    chats: [],
  };
}

function setup() {
  const unused = () => Promise.reject(new Error('not used here'));
  const seeded = async (
    _user: unknown,
    _externalId: string,
    _hash: string,
    _name: string | undefined,
    workspaceExternalId: string | undefined,
  ) => ({
    workspace: summary(workspaceExternalId ?? 'seeded'),
    unresolvedRefs: ['skill:missing'],
  });
  const deps = {
    withIdempotency: jest.fn(
      async (
        _session: unknown,
        operation: { readonly result: { parse: (value: unknown) => unknown } },
        _key: unknown,
        _params: unknown,
        run: () => Promise<unknown>,
      ) => operation.result.parse(await run()),
    ),
    resolveOwnerOrganization: jest.fn(async () => ORG_ID),
    createCoworkWorkspace: jest.fn(unused),
    provisionFirstWorkspace: jest.fn(unused),
    seedCuratedBlueprintWorkspace: jest.fn(seeded),
    seedSharedWorkspaceTemplateWorkspace: jest.fn(seeded),
    createRepositoryWorkspace: jest.fn(unused),
    readRepositoryWorkspace: jest.fn(unused),
    readWorkspaceStamp: jest.fn(async () => ({
      name: 'Notes',
      revision: 1,
      updatedAt: new Date(Date.UTC(2026, 10, 11)),
    })),
  };
  // The test doubles stand in for the cloud services' wider signatures.
  const typed: WebCoreWorkspaceLifecycleDeps = deps as never;
  return { deps, typed };
}

const cowork: CoreWorkspaceCreateParams = {
  name: ' Notes ',
  source: { kind: 'empty', workspaceKind: 'cowork' },
  temporary: false,
  _meta: { idempotencyKey: 'key-1' },
};
const seeded: CoreWorkspaceCreateParams = {
  ...cowork,
  blueprintExternalId: BLUEPRINT,
  blueprintContentHash: HASH,
};
const workspaceId = webCoreDerivedId(
  SESSION.principalId,
  'core.workspace.create',
  'key-1',
  'workspace',
);

describe('core.workspace.create from a project template (CAN-6111)', () => {
  it('accepts the template fields REST takes and answers its unresolved refs', () => {
    expect(
      definition.params.safeParse({ ...seeded, blueprintSeed: 'shared' })
        .success,
    ).toBe(true);
    expect(
      definition.params.safeParse({ ...seeded, blueprintSeed: 'team' }).success,
    ).toBe(false);
    expect(
      definition.result.safeParse({
        workspace: null,
        operation: null,
        unresolvedRefs: ['skill:missing'],
      }).success,
    ).toBe(true);
  });

  it.each([
    ['curated', undefined, 'seedCuratedBlueprintWorkspace'],
    ['curated', 'curated', 'seedCuratedBlueprintWorkspace'],
    ['shared', 'shared', 'seedSharedWorkspaceTemplateWorkspace'],
  ] as const)(
    'seeds a %s template as the REST create does (blueprintSeed %s)',
    async (_kind, blueprintSeed, service) => {
      const { deps, typed } = setup();
      const created = await createWebCoreWorkspace(
        SESSION,
        {
          ...seeded,
          ownerOrganizationId: ORG,
          ...(blueprintSeed === undefined ? {} : { blueprintSeed }),
        },
        typed,
      );
      // The route's arguments: the trimmed name, the create's claimed id,
      // and the owner after its membership check.
      expect(deps[service]).toHaveBeenCalledWith(
        SESSION.user,
        BLUEPRINT,
        HASH,
        'Notes',
        workspaceId,
        ORG_ID,
      );
      const other =
        service === 'seedCuratedBlueprintWorkspace'
          ? deps.seedSharedWorkspaceTemplateWorkspace
          : deps.seedCuratedBlueprintWorkspace;
      expect(other).not.toHaveBeenCalled();
      expect(deps.createCoworkWorkspace).not.toHaveBeenCalled();
      expect(created).toMatchObject({
        workspace: { workspaceId, kind: 'cowork' },
        operation: null,
        unresolvedRefs: ['skill:missing'],
      });
    },
  );

  it('a template wins over the first-project flag, as on REST', async () => {
    const { deps, typed } = setup();
    await createWebCoreWorkspace(
      SESSION,
      { ...seeded, firstWorkspaceOnly: true },
      typed,
    );
    expect(deps.seedCuratedBlueprintWorkspace).toHaveBeenCalled();
    expect(deps.provisionFirstWorkspace).not.toHaveBeenCalled();
  });

  it('an unseeded create answers no unresolved refs', async () => {
    const { typed } = setup();
    const created = await createWebCoreWorkspace(SESSION, cowork, {
      ...typed,
      createCoworkWorkspace: async () => summary(workspaceId),
    });
    expect(created).not.toHaveProperty('unresolvedRefs');
  });

  it.each([
    ['an id without its hash', { ...cowork, blueprintExternalId: BLUEPRINT }],
    ['a hash without its id', { ...cowork, blueprintContentHash: HASH }],
    ['a seed kind without a template', { ...cowork, blueprintSeed: 'shared' }],
    [
      'a template on a repository create',
      {
        ...seeded,
        source: {
          kind: 'remote_repositories',
          workspaceKind: 'single_repo',
          repositories: [
            { remoteUrl: 'https://github.com/acme/app', defaultBranch: null },
          ],
        },
      },
    ],
  ] as const)('refuses %s before anything is read', async (_case, params) => {
    const { deps, typed } = setup();
    const answer = await outcome(
      createWebCoreWorkspace(
        SESSION,
        params as CoreWorkspaceCreateParams,
        typed,
      ),
    );
    expect(answer).toMatchObject({
      ok: false,
      error: { kind: 'invalid_argument' },
    });
    expect(deps.withIdempotency).not.toHaveBeenCalled();
  });

  it.each([
    [
      new WorkspaceTemplateServiceError(404, 'Share not found.'),
      { kind: 'not_found', message: 'Share not found.' },
    ],
    [
      new WorkspaceTemplateServiceError(
        409,
        'This project template changed. Refresh and try again.',
        'content-changed',
      ),
      {
        kind: 'conflict',
        details: { cloudCode: 'workspace_template_share_changed' },
        retry: { kind: 'after_refresh', resource: 'core.workspace.blueprint' },
      },
    ],
    [
      new WorkspaceTemplateServiceError(400, 'The template is invalid.'),
      {
        kind: 'failed_precondition',
        code: 'core.workspace.invalidState',
        details: { reason: 'blueprint_invalid' },
        retry: { kind: 'never' },
      },
    ],
  ])(
    'refuses the seed failure %s as the catalog types it',
    async (error, refusal) => {
      const { deps, typed } = setup();
      deps.seedCuratedBlueprintWorkspace.mockRejectedValue(error);
      await expect(
        outcome(createWebCoreWorkspace(SESSION, seeded, typed)),
      ).resolves.toMatchObject({ ok: false, error: refusal });
    },
  );

  it("keeps REST's text for a template that changed since it was read", async () => {
    mockShare.mockResolvedValue({
      externalId: BLUEPRINT,
      curated: true,
      pinnedDocument: {},
      pinnedContentHash: 'newer-hash',
    });
    const { typed } = setup();
    const answer = await outcome(
      createWebCoreWorkspace(SESSION, seeded, {
        ...typed,
        seedCuratedBlueprintWorkspace,
      }),
    );
    expect(answer).toMatchObject({
      ok: false,
      error: {
        kind: 'conflict',
        message: 'This project template changed. Refresh and try again.',
      },
    });
  });
});
