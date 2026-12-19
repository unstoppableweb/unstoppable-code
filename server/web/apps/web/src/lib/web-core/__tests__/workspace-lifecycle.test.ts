import {
  CORE_WORKSPACE_COMMAND_INSTRUCTION_DEFINITIONS,
  CORE_WORKSPACE_CREATE_SCHEMA_REVISION,
  type CoreWorkspaceCreateParams,
  type CoreWorktreeCreateParams,
} from '@canopy/protocol/canopy-core';
import { CloudRepositoryError } from '@/lib/cloud/cloud-repository-errors';
import { CloudRepositoryWorkspaceError } from '@/lib/cloud/cloud-repository-workspace-error';
import { CloudWorktreeError } from '@/lib/cloud/cloud-worktree-errors';
import {
  CloudAccountProvisioningError,
  CloudOwnerOrganizationNotFoundError,
  type CloudWorkspaceSummary,
} from '@/lib/cloud/cloud-service';
import {
  createWebCoreWorkspace,
  createWebCoreWorktree,
  type WebCoreWorkspaceLifecycleDeps,
} from '@/lib/web-core/workspace-lifecycle';
import { WEB_CORE_SCHEMA_REVISIONS } from '@/lib/web-core/manifest';
import { cloudWorktreeSummary, outcome, webCoreTestSession } from './outcome';

jest.mock('server-only', () => ({}));
jest.mock('@/lib/prisma', () => ({ prisma: {} }));
// The REST create's parser and the chat refusal mapping bring auth.
jest.mock('@/lib/auth', () => ({}));

const definition =
  CORE_WORKSPACE_COMMAND_INSTRUCTION_DEFINITIONS['core.workspace.create'];
const SESSION = webCoreTestSession(7);
const ORG = '0a000000-0000-4000-8000-0000000000aa';
const ORG_ID = 42;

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
    readWorktree: jest.fn(unused),
    setWorktreeLifecycle: jest.fn(unused),
    resolveOwnerOrganization: jest.fn(async () => ORG_ID),
    createCoworkWorkspace: jest.fn(
      async (_userId: number, input: { readonly externalId: string }) =>
        summary(input.externalId),
    ),
    provisionFirstWorkspace: jest.fn(
      async (): Promise<{
        readonly workspace: CloudWorkspaceSummary | null;
        readonly created: boolean;
      }> => ({ workspace: summary('first-1'), created: true }),
    ),
    createRepositoryWorkspace: jest.fn(async () => {
      throw new CloudRepositoryError('cloud-repository-disabled');
    }),
    readRepositoryWorkspace: jest.fn(unused),
    readWorkspaceStamp: jest.fn(async () => ({
      name: 'Notes',
      revision: 1,
      updatedAt: new Date(Date.UTC(2026, 10, 11)),
    })),
    deleteWorkspace: jest.fn(unused),
    readWorkspaceKind: jest.fn(unused),
    createWorktree: jest.fn(unused),
  };
  // The test doubles stand in for the cloud services' wider signatures.
  const typed: WebCoreWorkspaceLifecycleDeps = deps as never;
  return { deps, typed };
}

const cowork: CoreWorkspaceCreateParams = {
  name: 'Notes',
  source: { kind: 'empty', workspaceKind: 'cowork' },
  temporary: false,
  _meta: { idempotencyKey: 'key-1' },
};
const repository: CoreWorkspaceCreateParams = {
  ...cowork,
  source: {
    kind: 'remote_repositories',
    workspaceKind: 'single_repo',
    repositories: [
      { remoteUrl: 'https://github.com/acme/app', defaultBranch: null },
    ],
  },
};

describe('core.workspace.create owner and first project (CAN-6114)', () => {
  it('accepts the owner and first-project fields REST takes', () => {
    expect(
      definition.params.safeParse({
        ...cowork,
        ownerOrganizationId: ORG,
        firstWorkspaceOnly: true,
      }).success,
    ).toBe(true);
    expect(
      definition.result.safeParse({ workspace: null, operation: null }).success,
    ).toBe(true);
  });

  it('creates a personal project when no owner is named', async () => {
    const { deps, typed } = setup();
    await createWebCoreWorkspace(SESSION, cowork, typed);
    expect(deps.resolveOwnerOrganization).not.toHaveBeenCalled();
    expect(deps.createCoworkWorkspace).toHaveBeenCalledWith(
      7,
      expect.objectContaining({ ownerOrganizationId: null }),
    );
  });

  it('files a Cowork project under an organization the caller is a member of, as REST does', async () => {
    const { deps, typed } = setup();
    const created = await createWebCoreWorkspace(
      SESSION,
      { ...cowork, ownerOrganizationId: ORG.toUpperCase() },
      typed,
    );
    // REST lowercases the id before its membership check.
    expect(deps.resolveOwnerOrganization).toHaveBeenCalledWith(7, ORG);
    expect(deps.createCoworkWorkspace).toHaveBeenCalledWith(
      7,
      expect.objectContaining({ ownerOrganizationId: ORG_ID }),
    );
    expect(created.workspace?.kind).toBe('cowork');
  });

  it('refuses an owner id that is not a UUID before anything is read', async () => {
    const { deps, typed } = setup();
    const got = await outcome(
      createWebCoreWorkspace(
        SESSION,
        { ...cowork, ownerOrganizationId: 'acme' },
        typed,
      ),
    );
    expect(got).toMatchObject({
      ok: false,
      error: { kind: 'invalid_argument' },
    });
    expect(deps.resolveOwnerOrganization).not.toHaveBeenCalled();
    expect(deps.withIdempotency).not.toHaveBeenCalled();
  });

  it('answers not_found for an organization the caller is not a member of, and creates nothing', async () => {
    for (const params of [cowork, repository]) {
      const { deps, typed } = setup();
      deps.resolveOwnerOrganization.mockRejectedValue(
        new CloudOwnerOrganizationNotFoundError(),
      );
      const got = await outcome(
        createWebCoreWorkspace(
          SESSION,
          { ...params, ownerOrganizationId: ORG },
          typed,
        ),
      );
      // Under REST's code, so the page keeps the sentence (CAN-6924).
      expect(got).toMatchObject({
        ok: false,
        error: {
          kind: 'not_found',
          message: 'Organization not found',
          details: { cloudCode: 'organization_not_found' },
        },
      });
      expect(deps.createCoworkWorkspace).not.toHaveBeenCalled();
      expect(deps.createRepositoryWorkspace).not.toHaveBeenCalled();
    }
  });

  it('hands a repository project the owner REST hands it', async () => {
    const { deps, typed } = setup();
    await outcome(
      createWebCoreWorkspace(
        SESSION,
        { ...repository, ownerOrganizationId: ORG },
        typed,
      ),
    );
    expect(deps.resolveOwnerOrganization).toHaveBeenCalledWith(7, ORG);
    expect(deps.createRepositoryWorkspace).toHaveBeenCalledWith(
      SESSION.user,
      expect.objectContaining({ ownerOrganizationId: ORG }),
    );
  });

  it("provisions the account's first project, and answers no project once it has had one", async () => {
    const { deps, typed } = setup();
    const first = await createWebCoreWorkspace(
      SESSION,
      { ...cowork, firstWorkspaceOnly: true, ownerOrganizationId: ORG },
      typed,
    );
    expect(deps.provisionFirstWorkspace).toHaveBeenCalledWith(
      7,
      'Notes',
      ORG_ID,
    );
    expect(deps.createCoworkWorkspace).not.toHaveBeenCalled();
    expect(first).toMatchObject({
      workspace: { workspaceId: 'first-1', kind: 'cowork' },
      operation: null,
    });

    deps.provisionFirstWorkspace.mockResolvedValue({
      workspace: null,
      created: false,
    });
    await expect(
      createWebCoreWorkspace(
        SESSION,
        {
          ...cowork,
          firstWorkspaceOnly: true,
          _meta: { idempotencyKey: 'key-2' },
        },
        typed,
      ),
    ).resolves.toEqual({ workspace: null, operation: null });
  });

  it('treats firstWorkspaceOnly: false as an ordinary create, and refuses the flag on a repository project', async () => {
    const { deps, typed } = setup();
    await createWebCoreWorkspace(
      SESSION,
      { ...cowork, firstWorkspaceOnly: false },
      typed,
    );
    expect(deps.provisionFirstWorkspace).not.toHaveBeenCalled();
    expect(deps.createCoworkWorkspace).toHaveBeenCalledTimes(1);

    const got = await outcome(
      createWebCoreWorkspace(
        SESSION,
        { ...repository, firstWorkspaceOnly: true },
        typed,
      ),
    );
    expect(got).toMatchObject({
      ok: false,
      error: { kind: 'invalid_argument' },
    });
    expect(deps.createRepositoryWorkspace).not.toHaveBeenCalled();
  });
});

describe('core.worktree.create takes what the web REST create sends (CAN-6114)', () => {
  const PROJECT = '0b000000-0000-4000-8000-0000000000bb';
  const WORKTREE = '0c000000-0000-4000-8000-0000000000cc';
  const CHAT = '0d000000-0000-4000-8000-0000000000dd';
  const REQUEST = '0e000000-0000-4000-8000-0000000000ee';
  const base: CoreWorktreeCreateParams = {
    workspaceId: PROJECT,
    _meta: { idempotencyKey: 'wt-key' },
  };
  function worktreeSetup() {
    const { deps: shared } = setup();
    const deps = {
      ...shared,
      readWorkspaceKind: jest.fn(async () => 'REPOSITORY' as const),
      createWorktree: jest.fn(async () => ({
        pending: true,
        worktree: cloudWorktreeSummary({ externalId: WORKTREE }),
      })),
    };
    // The test doubles stand in for the cloud services' wider signatures.
    const typed: WebCoreWorkspaceLifecycleDeps = deps as never;
    return { deps, typed };
  }

  it("creates the worktree and its first chat under the caller's ids, with the first chat's defaults and the first message", async () => {
    expect(
      CORE_WORKSPACE_COMMAND_INSTRUCTION_DEFINITIONS[
        'core.worktree.create'
      ].params.safeParse({
        ...base,
        worktreeId: WORKTREE,
        sidebarItemGroupId: 'grp-team',
        firstChat: {
          chatId: CHAT,
          model: 'model-1',
          thinkingLevel: 'high',
          fastMode: true,
          pluginSelections: {},
        },
        firstMessage: { text: 'Fix the bug', clientRequestId: REQUEST },
      }).success,
    ).toBe(true);
    const { deps, typed } = worktreeSetup();
    const created = await createWebCoreWorktree(
      SESSION,
      {
        ...base,
        worktreeId: WORKTREE,
        sidebarItemGroupId: 'grp-team',
        firstChat: {
          chatId: CHAT,
          model: 'model-1',
          thinkingLevel: null,
          fastMode: true,
          pluginSelections: {},
        },
        firstMessage: { text: 'Fix the bug', clientRequestId: REQUEST },
      },
      typed,
    );
    expect(created).toMatchObject({ worktreeId: WORKTREE });
    expect(deps.createWorktree).toHaveBeenCalledWith(
      SESSION.user,
      PROJECT,
      { externalId: WORKTREE, checkout: { kind: 'new-branch' } },
      {
        externalId: CHAT,
        modelDefinitionId: 'model-1',
        thinkingLevel: null,
        fastMode: true,
        sidebarItemGroupId: 'grp-team',
        // Normalized as the REST create normalizes it.
        pluginSelections: {
          collectionIds: [],
          mcpServerRefs: [],
          pluginRefs: [],
          skillRefs: [],
        },
        catalogBrand: 'canopy',
      },
      { text: 'Fix the bug', clientRequestId: REQUEST },
    );
  });

  it('routes the first chat with Auto, and keeps deriving both ids when the caller names none', async () => {
    const { deps, typed } = worktreeSetup();
    await createWebCoreWorktree(
      SESSION,
      { ...base, firstChat: { modelSelectionMode: 'auto' } },
      typed,
    );
    // The double takes no parameters; its calls carry the create's.
    const call = deps.createWorktree.mock.calls[0] as unknown as
      | Parameters<WebCoreWorkspaceLifecycleDeps['createWorktree']>
      | undefined;
    if (call === undefined) throw new Error('The create was not called.');
    const [, , request, chat, message] = call;
    expect(request.externalId).toMatch(/^[0-9a-f-]{36}$/);
    expect(chat).toMatchObject({ modelSelectionMode: 'auto' });
    expect(chat.externalId).toMatch(/^[0-9a-f-]{36}$/);
    expect(message).toBeUndefined();
  });

  it('refuses what the REST create refuses, before any read or key', async () => {
    for (const params of [
      { ...base, worktreeId: 'not-a-uuid' },
      { ...base, firstChat: { chatId: 'not-a-uuid' } },
      { ...base, firstChat: { model: 'model-1', modelSelectionMode: 'auto' } },
      { ...base, sidebarItemGroupId: `grp-${'a'.repeat(80)}` },
      { ...base, firstMessage: { text: '   ', clientRequestId: REQUEST } },
    ] satisfies CoreWorktreeCreateParams[]) {
      const { deps, typed } = worktreeSetup();
      expect(
        await outcome(createWebCoreWorktree(SESSION, params, typed)),
      ).toMatchObject({
        ok: false,
        // REST answers it coded, so the page shows its copy (CAN-6924).
        error: {
          kind: 'invalid_argument',
          details: { cloudCode: expect.stringMatching(/^cloud-worktree-/) },
        },
      });
      expect(deps.withIdempotency).not.toHaveBeenCalled();
      expect(deps.createWorktree).not.toHaveBeenCalled();
    }
  });

  it("answers the first chat's model refusals as the REST create does, never as a retryable failure", async () => {
    const { CloudInvalidModelError } =
      await import('@/lib/cloud/cloud-service');
    const { ModelPolicyDeniedError } =
      await import('@/lib/model-policy/model-policy-service');
    for (const [error, kind] of [
      [new CloudInvalidModelError(), 'invalid_argument'],
      [new ModelPolicyDeniedError(), 'permission_denied'],
    ] as const) {
      const { deps, typed } = worktreeSetup();
      deps.createWorktree.mockRejectedValue(error);
      expect(
        await outcome(
          createWebCoreWorktree(
            SESSION,
            { ...base, firstChat: { model: 'model-1' } },
            typed,
          ),
        ),
      ).toMatchObject({ ok: false, error: { kind, message: error.message } });
    }
  });

  it('still refuses the selectors the web never sends', async () => {
    const { deps, typed } = worktreeSetup();
    expect(
      await outcome(
        createWebCoreWorktree(
          SESSION,
          { ...base, suggestedBranch: 'main' },
          typed,
        ),
      ),
    ).toMatchObject({
      ok: false,
      error: { kind: 'capability_unavailable' },
    });
    expect(deps.createWorktree).not.toHaveBeenCalled();
  });

  // CAN-6780: a cloud run's create-worktree step checks out an existing
  // branch, or branches from another worktree's branch.
  it('checks out an existing branch, or branches from another worktree of the project', async () => {
    const BASE = '0f000000-0000-4000-8000-0000000000ff';
    const { deps, typed: shared } = worktreeSetup();
    const [repository] = cloudWorktreeSummary().repositories;
    if (repository === undefined) throw new Error('No repository.');
    const typed: WebCoreWorkspaceLifecycleDeps = {
      ...shared,
      readWorktree: async (_userId, worktreeId) =>
        worktreeId === BASE
          ? {
              summary: cloudWorktreeSummary({
                externalId: BASE,
                workspaceId: PROJECT,
                repositories: [{ ...repository, branchName: 'feature/base' }],
              }),
              updatedAt: new Date(0),
            }
          : null,
    };
    await createWebCoreWorktree(
      SESSION,
      { ...base, existingBranch: 'feature/x' },
      typed,
    );
    await createWebCoreWorktree(
      SESSION,
      {
        ...base,
        baseWorktreeId: BASE,
        _meta: { idempotencyKey: 'wt-key-2' },
      },
      typed,
    );
    const checkouts = deps.createWorktree.mock.calls.map((call) => {
      const [, , request] = call as unknown as Parameters<
        WebCoreWorkspaceLifecycleDeps['createWorktree']
      >;
      return request.checkout;
    });
    expect(checkouts).toEqual([
      { kind: 'existing-branch', branchName: 'feature/x' },
      { kind: 'new-branch', baseBranch: 'feature/base' },
    ]);
    // Another project's worktree, or none, is not a base.
    expect(
      await outcome(
        createWebCoreWorktree(
          SESSION,
          {
            ...base,
            baseWorktreeId: '0f000000-0000-4000-8000-000000000000',
            _meta: { idempotencyKey: 'wt-key-3' },
          },
          typed,
        ),
      ),
    ).toMatchObject({
      ok: false,
      error: { kind: 'not_found', code: 'core.worktree.notFound' },
    });
    expect(deps.createWorktree).toHaveBeenCalledTimes(2);
  });

  // CAN-6780: a create that succeeded replays under its key even once its
  // base worktree is gone.
  it('replays a based create after its base worktree is gone', async () => {
    const BASE = '0f000000-0000-4000-8000-0000000000fe';
    const { deps, typed: shared } = worktreeSetup();
    const [repository] = cloudWorktreeSummary().repositories;
    if (repository === undefined) throw new Error('No repository.');
    let baseExists = true;
    const stored = new Map<string, unknown>();
    const typed: WebCoreWorkspaceLifecycleDeps = {
      ...shared,
      withIdempotency: async (_session, operation, key, _params, run) => {
        if (stored.has(key)) return operation.result.parse(stored.get(key));
        const outcome = await run();
        stored.set(key, outcome);
        return outcome;
      },
      readWorktree: async (_userId, worktreeId) =>
        worktreeId === BASE && baseExists
          ? {
              summary: cloudWorktreeSummary({
                externalId: BASE,
                workspaceId: PROJECT,
                repositories: [{ ...repository, branchName: 'feature/base' }],
              }),
              updatedAt: new Date(0),
            }
          : null,
    };
    const params: CoreWorktreeCreateParams = {
      ...base,
      baseWorktreeId: BASE,
      _meta: { idempotencyKey: 'wt-key-replay' },
    };
    const first = await createWebCoreWorktree(SESSION, params, typed);
    baseExists = false;
    await expect(
      createWebCoreWorktree(SESSION, params, typed),
    ).resolves.toEqual(first);
    expect(deps.createWorktree).toHaveBeenCalledTimes(1);
  });
});

// CAN-6093: the browser's worktree create reads a refusal as its REST route's
// error, branching on the route's code (a create still provisioning is
// followed, a typed refusal drops the row, each code has its own copy). The
// web core keeps that code as details.cloudCode on every refusal.
describe("core.worktree.create keeps the REST route's code on each refusal (CAN-6093)", () => {
  const PROJECT = '0b000000-0000-4000-8000-0000000000bb';
  const base: CoreWorktreeCreateParams = {
    workspaceId: PROJECT,
    _meta: { idempotencyKey: 'wt-key' },
  };
  async function refused(error: unknown): Promise<unknown> {
    const { deps: shared } = setup();
    const deps = {
      ...shared,
      readWorkspaceKind: jest.fn(async () => 'REPOSITORY' as const),
      createWorktree: jest.fn(async () => {
        throw error;
      }),
    };
    // The test doubles stand in for the cloud services' wider signatures.
    const typed: WebCoreWorkspaceLifecycleDeps = deps as never;
    return outcome(
      createWebCoreWorktree(
        SESSION,
        { ...base, firstChat: { model: 'model-1' } },
        typed,
      ),
    );
  }

  it.each([
    'cloud-worktree-disabled',
    'cloud-worktree-checkout-unsupported',
    'cloud-worktree-idempotency-conflict',
    'cloud-worktree-task-exists',
    'cloud-worktree-capacity',
    'cloud-worktree-provisioning-in-progress',
    'cloud-worktree-wake-required',
    'cloud-worktree-request-invalid',
    'cloud-worktree-branch-invalid',
    'cloud-worktree-template-not-ready',
  ] as const)('%s', async (code) => {
    expect(await refused(new CloudWorktreeError(code))).toMatchObject({
      ok: false,
      error: { details: { cloudCode: code } },
    });
  });

  it('a Core tenancy still provisioning, which the browser retries', async () => {
    expect(await refused(new CloudAccountProvisioningError())).toMatchObject({
      ok: false,
      error: {
        kind: 'unavailable',
        details: { cloudCode: 'CLOUD_ACCOUNT_PROVISIONING' },
      },
    });
  });

  it("the first chat's refusals, under the code the REST create answers when it has one", async () => {
    const {
      CloudInvalidModelError,
      CloudProvisioningLimitError,
      CloudWorkspaceProvisioningError,
    } = await import('@/lib/cloud/cloud-service');
    const { ModelPolicyDeniedError } =
      await import('@/lib/model-policy/model-policy-service');
    const { cloudChatCreateErrorResponse } =
      await import('@/lib/cloud/cloud-chat-create-error-response');
    const coded: unknown[] = [];
    for (const error of [
      new CloudInvalidModelError(),
      new ModelPolicyDeniedError(),
      new CloudProvisioningLimitError(30),
      new CloudWorkspaceProvisioningError(),
    ]) {
      const rest: unknown = await cloudChatCreateErrorResponse(error)?.json();
      const restError: unknown =
        typeof rest === 'object' && rest !== null
          ? Reflect.get(rest, 'error')
          : undefined;
      const code: unknown =
        typeof restError === 'object' && restError !== null
          ? Reflect.get(restError, 'code')
          : undefined;
      const answer = await refused(error);
      expect(answer).toMatchObject({
        ok: false,
        error: { message: error.message },
      });
      const details: unknown = Reflect.get(
        Object(Reflect.get(Object(answer), 'error')),
        'details',
      );
      expect(
        typeof details === 'object' && details !== null
          ? Reflect.get(details, 'cloudCode')
          : undefined,
      ).toBe(typeof code === 'string' ? code : undefined);
      if (typeof code === 'string') coded.push(code);
    }
    // REST codes every refusal here but the invalid model.
    expect(coded).toEqual([
      'model_policy_blocked',
      'CLOUD_PROVISIONING_LIMIT',
      'CLOUD_WORKSPACE_PROVISIONING',
    ]);
  });
});

// CAN-6093: revision 2 of core.workspace.create takes the caller's project id
// claim, as REST takes `externalId`, so a retry across a reload, a flag flip
// or the key window answers the same project instead of a second one.
describe('core.workspace.create revision 2: the project id claim (CAN-6093)', () => {
  const CLAIM = '0c000000-0000-4000-8000-0000000000cc';
  const claimed: CoreWorkspaceCreateParams = {
    ...cowork,
    revision: CORE_WORKSPACE_CREATE_SCHEMA_REVISION,
    workspaceId: CLAIM.toUpperCase(),
  };

  it('advertises revision 2, so a client sends the claim', () => {
    expect(WEB_CORE_SCHEMA_REVISIONS['core.workspace.create']).toBe(
      CORE_WORKSPACE_CREATE_SCHEMA_REVISION,
    );
  });

  it('takes the claim at revision 2 only', () => {
    expect(definition.params.safeParse(claimed).success).toBe(true);
    expect(
      definition.params.safeParse({ ...claimed, revision: 4 }).success,
    ).toBe(false);
  });

  // Revision 3 (CAN-9912) is the desktop daemon's creation token: this core
  // advertises 2, so it refuses revision 3 and a token before any key.
  it.each([
    ['revision 3', { ...claimed, revision: 3 }],
    [
      'a creation token',
      { ...cowork, creationToken: '0c000000-0000-4000-8000-0000000000dd' },
    ],
  ] as const)(
    'refuses %s unserved before anything is read',
    async (_case, params) => {
      const { deps, typed } = setup();
      expect(definition.params.safeParse(params).success).toBe(true);
      expect(
        await outcome(createWebCoreWorkspace(SESSION, params, typed)),
      ).toMatchObject({ ok: false, error: { kind: 'capability_unavailable' } });
      expect(deps.withIdempotency).not.toHaveBeenCalled();
      expect(deps.createCoworkWorkspace).not.toHaveBeenCalled();
    },
  );

  it('creates the project under the claim, and a retry under another key answers the same project', async () => {
    const { deps, typed } = setup();
    // The service's own replay: the same caller's claim answers its row.
    const rows = new Map<string, CloudWorkspaceSummary>();
    deps.createCoworkWorkspace.mockImplementation(
      async (_userId: number, input: { readonly externalId: string }) => {
        const row = rows.get(input.externalId) ?? summary(input.externalId);
        rows.set(input.externalId, row);
        return row;
      },
    );
    const first = await createWebCoreWorkspace(SESSION, claimed, typed);
    const retry = await createWebCoreWorkspace(
      SESSION,
      { ...claimed, _meta: { idempotencyKey: 'key-after-reload' } },
      typed,
    );
    expect(first.workspace?.workspaceId).toBe(CLAIM);
    expect(retry.workspace).toEqual(first.workspace);
    expect(rows.size).toBe(1);
    expect(deps.createCoworkWorkspace).toHaveBeenNthCalledWith(
      2,
      7,
      expect.objectContaining({ externalId: CLAIM }),
    );
  });

  it('refuses a claim another request holds as a conflict, never a second project', async () => {
    const { deps, typed } = setup();
    deps.createCoworkWorkspace.mockImplementation(async () => {
      throw Object.assign(new Error('Unique constraint failed'), {
        code: 'P2002',
      });
    });
    expect(
      await outcome(createWebCoreWorkspace(SESSION, claimed, typed)),
    ).toMatchObject({
      ok: false,
      error: {
        kind: 'conflict',
        retry: { kind: 'after_refresh', resource: 'core.workspace' },
      },
    });
    expect(deps.createCoworkWorkspace).toHaveBeenCalledTimes(1);
  });

  it('hands a repository create the claim as its id', async () => {
    const { deps, typed } = setup();
    await outcome(
      createWebCoreWorkspace(
        SESSION,
        { ...repository, revision: 2, workspaceId: CLAIM },
        typed,
      ),
    );
    expect(deps.createRepositoryWorkspace).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ externalId: CLAIM }),
    );
  });

  it.each([
    ['without revision 2', { ...cowork, workspaceId: CLAIM }],
    ['on the first-project create', { ...claimed, firstWorkspaceOnly: true }],
    ['that is not a UUID', { ...claimed, workspaceId: 'project-1' }],
  ])('refuses a claim %s before anything is read', async (_case, params) => {
    const { deps, typed } = setup();
    expect(
      await outcome(createWebCoreWorkspace(SESSION, params, typed)),
    ).toMatchObject({ ok: false, error: { kind: 'invalid_argument' } });
    expect(deps.withIdempotency).not.toHaveBeenCalled();
    expect(deps.createCoworkWorkspace).not.toHaveBeenCalled();
  });
});

// CAN-6093: the browser's repository create branches on the route's code and
// its allowlisted details (the project a failed setup left, the member's
// existing copy, the repository a refusal is about). Each refusal keeps them.
describe("core.workspace.create keeps the REST repository refusal's code and details (CAN-6093)", () => {
  async function refused(error: unknown): Promise<unknown> {
    const { deps, typed } = setup();
    deps.createRepositoryWorkspace.mockImplementation(async () => {
      throw error;
    });
    return outcome(createWebCoreWorkspace(SESSION, repository, typed));
  }
  const PROJECT = '0d000000-0000-4000-8000-0000000000dd';

  it.each([
    ['cloud-repository-request-invalid', 'invalid_argument'],
    ['cloud-repository-disabled', 'capability_unavailable'],
    ['cloud-repository-idempotency-conflict', 'conflict'],
    ['cloud-repository-name-taken', 'already_exists'],
    ['cloud-repository-member-project-limit', 'resource_exhausted'],
    ['cloud-repository-provisioning-in-progress', 'unavailable'],
    ['cloud-repository-not-found', 'failed_precondition'],
  ] as const)('%s', async (code, kind) => {
    expect(await refused(new CloudRepositoryError(code))).toMatchObject({
      ok: false,
      error: { kind, details: { cloudCode: code } },
    });
  });

  it("the member's existing copy, by its project id", async () => {
    expect(
      await refused(
        new CloudRepositoryError('cloud-repository-org-copy-exists', {
          details: { workspaceId: PROJECT },
        }),
      ),
    ).toMatchObject({
      ok: false,
      error: {
        kind: 'already_exists',
        details: {
          cloudCode: 'cloud-repository-org-copy-exists',
          workspaceId: PROJECT,
        },
      },
    });
  });

  it('the project a refused setup left, by its id', async () => {
    const { deps: shared } = setup();
    const deps = {
      ...shared,
      createRepositoryWorkspace: jest.fn(async () => {
        throw new CloudRepositoryWorkspaceError(
          new CloudRepositoryError('cloud-repository-execution-unavailable'),
          PROJECT,
        );
      }),
      // Setup that did not reach FAILED is answered unstored.
      readRepositoryWorkspace: jest.fn(async () => ({
        workspace: summary(PROJECT),
        repository: { provisioning: { state: 'PROVISIONING' } },
      })),
    };
    // The test doubles stand in for the cloud services' wider signatures.
    const typed: WebCoreWorkspaceLifecycleDeps = deps as never;
    expect(
      await outcome(createWebCoreWorkspace(SESSION, repository, typed)),
    ).toMatchObject({
      ok: false,
      error: {
        kind: 'unavailable',
        details: {
          cloudCode: 'cloud-repository-execution-unavailable',
          workspaceId: PROJECT,
        },
      },
    });
  });
});
