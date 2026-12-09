// The web core's project and worktree listings carry what the sidebar reads
// from `GET /api/cloud/workspaces` (CAN-6111): each field equal to the REST
// listing's, nested cloud records passed through unchanged.
jest.mock('@/lib/prisma', () => ({ prisma: {} }));
// The default reads load the REST responders, whose auth helper is ESM.
jest.mock('@/lib/session-user', () => ({}));

import {
  CoreCloudRecordSchema,
  CoreWorkspaceGetResultSchema,
  CoreWorkspaceListResultSchema,
  CoreWorkspaceSchema,
  CoreWorktreeListResultSchema,
  CoreWorktreeSchema,
  type CoreWorktreeUpdateParams,
} from '@canopy/protocol/canopy-core';
import {
  CloudOwnerOrganizationNotFoundError,
  listWorkspaces,
  toChatSummary,
  type CloudWorkspaceSummary,
} from '@/lib/cloud/cloud-service';
import { CloudNotFoundError } from '@/lib/cloud/cloud-errors';
import { CloudWorktreeError } from '@/lib/cloud/cloud-worktree-errors';
import { prisma } from '@/lib/prisma';
import { parseCloudWorktreeFirstMessageInput } from '@/lib/cloud/cloud-worktree-first-message';
import type { CloudWorkspaceListing } from '@/lib/cloud/read-responses/workspaces';
import { ACCOUNT_EVENTS_CURSOR_EPOCH } from '../account-event-cursor';
import {
  DEFAULT_DEPS,
  updateWebCoreWorkspace,
  updateWebCoreWorktree,
} from '../workspace-commands';
import {
  getWebCoreWorkspace,
  getWebCoreWorktree,
  listWebCoreWorkspaces,
  listWebCoreWorktrees,
  type WebCoreWorkspaceReads,
} from '../workspaces';
import { cloudWorktreeSummary, webCoreTestSession } from './outcome';

const REPO_PROJECT = '00000000-0000-4000-8000-0000000000a1';
const COWORK_PROJECT = '00000000-0000-4000-8000-0000000000a2';
const session = webCoreTestSession(7);

const chat = (
  externalId: string,
  extra: Partial<CloudWorkspaceSummary['chats'][number]> = {},
): CloudWorkspaceSummary['chats'][number] => ({
  externalId,
  // A slash command title starts with `/`, which is no host path.
  title: '/review the branch',
  taskChatExternalId: null,
  modelDefinitionId: 'model-1',
  thinkingLevel: 'high',
  coreAgentSessionId: `session-${externalId}`,
  createdAtMs: 1_700_000_000_000,
  ...extra,
});

const worktree = cloudWorktreeSummary({
  externalId: 'wt-1',
  workspaceId: REPO_PROJECT,
  label: null,
  hidden: true,
  state: 'FAILED',
  stateError: {
    code: 'setup_failed',
    message: '/bin/sh exited 1',
    retryable: true,
  },
  lifecycleRevision: 4,
  lastActivityAtMs: 1_700_000_100_000,
  archivedAtMs: null,
  expiresAtMs: 1_800_000_000_000,
  coreSandboxId: 'sandbox-1',
  sandboxRevision: 3,
  setup: { status: 'failed', exitCode: 1, output: 'npm ERR!' },
  firstMessage: { chatId: 'c-2', text: 'Fix it', status: 'sent', error: null },
  activeCombine: { id: 'combine-1', status: 'pending' },
  recovery: {
    needed: true,
    errorCode: 'checkout_missing',
    scope: ['root'],
    checkpointAvailable: false,
    inProgress: false,
    block: null,
    verification: 'verified',
  },
});

const listing: CloudWorkspaceListing = {
  workspaces: [
    {
      externalId: REPO_PROJECT,
      name: 'Repo project',
      description: '/docs first',
      color: '#336699',
      coreSandboxId: 'project-sandbox',
      createdAtMs: 1_690_000_000_000,
      ownerOrganizationId: null,
      revision: 9,
      executionKind: 'REPOSITORY',
      repository: { fullName: 'acme/app', provisioningState: 'READY' },
      defaultModelDefinitionId: 'model-1',
      deletionRetentionDays: 30,
      retainedChatCount: 2,
      itemGroups: [
        {
          id: 'g-1',
          name: 'Bugs',
          color: 'categorical-1',
          collapsed: false,
          memberIds: ['c-1'],
        },
      ],
      itemGroupsRevision: 5,
      itemGroupingAvailable: true,
      modelLibrary: 'needs_purchase',
      worktrees: [worktree],
      chats: [
        chat('c-1', {
          worktreeId: 'wt-1',
          modelSelectionMode: 'auto',
          fastMode: true,
          capabilityWarnings: ['A plugin could not load.'],
        }),
        chat('c-2', { taskChatExternalId: 'c-1' }),
      ],
    },
    {
      externalId: COWORK_PROJECT,
      name: 'Notes',
      description: null,
      color: null,
      coreSandboxId: null,
      createdAtMs: 1_690_000_000_001,
      executionKind: 'COWORK',
      repository: null,
      chatsHome: true,
      deletionRetentionDays: 7,
      retainedChatCount: 0,
      modelLibrary: 'unlocked',
      chats: [],
    },
  ],
  cloudChatSharingEnabled: true,
  realtimeStream: true,
  realtimeCursor: 42,
};

const reads = (body: CloudWorkspaceListing): WebCoreWorkspaceReads => ({
  readListing: async () => body,
  readWorkspace: async (_user, workspaceId) =>
    body.workspaces.find(({ externalId }) => externalId === workspaceId) ??
    null,
  listWorkspaces: async () => body.workspaces,
  getWorktree: async () => worktree,
});

/** What the browser receives: the listing as JSON. */
const wire = (value: unknown): Record<string, unknown> =>
  JSON.parse(JSON.stringify(value));

/** Fields the sidebar reads under the same name in both listings. */
const WORKSPACE_FIELDS = [
  'description',
  'defaultModelDefinitionId',
  'deletionRetentionDays',
  'chatsHome',
  'retainedChatCount',
  'coreSandboxId',
  'repository',
  'itemGroups',
  'itemGroupsRevision',
  'itemGroupingAvailable',
  'modelLibrary',
  'chats',
] as const;
const WORKTREE_FIELDS = [
  'label',
  'hidden',
  'lifecycle',
  'stateError',
  'recovery',
  'lifecycleRevision',
  'archive',
  'setup',
  'firstMessage',
  'activeCombine',
  'sandboxRevision',
  'coreSandboxId',
  'repositories',
] as const;
/** REST millisecond times and the ISO fields that carry them. */
const WORKTREE_TIMES = [
  ['lastActivityAtMs', 'lastActivityAt'],
  ['archivedAtMs', 'archivedAt'],
  ['expiresAtMs', 'expiresAt'],
] as const;

const iso = (ms: unknown): string | null =>
  typeof ms === 'number' ? new Date(ms).toISOString() : null;

function rows(value: Record<string, unknown>, key: string) {
  const list = value[key];
  if (!Array.isArray(list)) throw new Error(`${key} is not a list`);
  return list.map((row: unknown) => {
    if (typeof row !== 'object' || row === null) throw new Error('not a row');
    return Object.fromEntries(Object.entries(row));
  });
}

describe('the web core listings carry the REST sidebar fields', () => {
  it('core.workspace.list: every sidebar field equals the REST listing, with its realtime cursor', async () => {
    const result = await listWebCoreWorkspaces(session, {}, reads(listing));
    expect(CoreWorkspaceListResultSchema.safeParse(result).success).toBe(true);
    const rest = wire(listing);
    const served = wire(result);
    const restRows = rows(rest, 'workspaces');
    const items = rows(served, 'items');
    expect(items.map((item) => item.workspaceId)).toEqual(
      restRows.map((row) => row.externalId),
    );
    restRows.forEach((row, index) => {
      const item = items[index] ?? {};
      for (const field of WORKSPACE_FIELDS) {
        expect([field, field in item]).toEqual([field, field in row]);
        expect([field, item[field]]).toEqual([field, row[field]]);
      }
      // Retained empty: the typed fields carry the settings.
      expect(item.settings).toEqual({});
    });
    expect(served.cloudChatSharingEnabled).toBe(true);
    expect(served.realtimeCursor).toEqual({
      daemonEpoch: ACCOUNT_EVENTS_CURSOR_EPOCH,
      sequence: 42,
    });
    expect(served).not.toHaveProperty('realtimeStream');
  });

  it("a chat summary names its row's conversation protocol, and core.workspace.list carries it (CAN-6744)", async () => {
    const row = {
      externalId: 'c-9',
      title: null,
      taskChatExternalId: null,
      modelDefinitionId: null,
      thinkingLevel: null,
      fastMode: null,
      coreAgentSessionId: 'session-c-9',
      createdAt: new Date(1_700_000_000_000),
    };
    expect(toChatSummary({ ...row, protocolVersion: 2 }).protocolVersion).toBe(
      2,
    );
    // Legacy rows default to 1.
    expect(toChatSummary({ ...row, protocolVersion: 1 }).protocolVersion).toBe(
      1,
    );
    const [, cowork] = listing.workspaces;
    if (cowork === undefined) throw new Error('No cowork project');
    const body: CloudWorkspaceListing = {
      ...listing,
      workspaces: [
        {
          ...cowork,
          chats: [
            chat('c-v2', { protocolVersion: 2 }),
            chat('c-v1', { protocolVersion: 1 }),
          ],
        },
      ],
    };
    const [item] = rows(
      wire(await listWebCoreWorkspaces(session, {}, reads(body))),
      'items',
    );
    expect(
      rows(item ?? {}, 'chats').map((each) => [
        each.externalId,
        each.protocolVersion,
      ]),
    ).toEqual([
      ['c-v2', 2],
      ['c-v1', 1],
    ]);
  });

  it('core.workspace.list: no cursor when the REST listing has none', async () => {
    const { realtimeCursor: _cursor, ...withoutCursor } = listing;
    const served = wire(
      await listWebCoreWorkspaces(session, {}, reads(withoutCursor)),
    );
    expect(served).not.toHaveProperty('realtimeCursor');
  });

  it('core.workspace.get answers the same item the listing does', async () => {
    const [listed] = rows(
      wire(await listWebCoreWorkspaces(session, {}, reads(listing))),
      'items',
    );
    const got = await getWebCoreWorkspace(
      session,
      { workspaceId: REPO_PROJECT },
      reads(listing),
    );
    expect(CoreWorkspaceGetResultSchema.safeParse(got).success).toBe(true);
    expect(wire(got)).toEqual(listed);
  });

  it('core.workspace.get reads only its project, never the account listing (CAN-6924)', async () => {
    const readListing = jest.fn(() => Promise.reject(new Error('listing')));
    const [listed] = rows(
      wire(await listWebCoreWorkspaces(session, {}, reads(listing))),
      'items',
    );
    const got = await getWebCoreWorkspace(
      session,
      { workspaceId: REPO_PROJECT },
      { ...reads(listing), readListing },
    );
    expect(wire(got)).toEqual(listed);
    expect(readListing).not.toHaveBeenCalled();
  });

  it("core.workspace.get refuses a project the caller can't see, and one whose owner organization dropped them, as before (CAN-6924)", async () => {
    // The keyed read's query is the listing's, narrowed to the project: an
    // archived, purged, other account's or left organization's row is absent.
    const findMany = jest.fn(() => Promise.resolve([]));
    Object.assign(prisma, { cloudWorkspace: { findMany } });
    await listWorkspaces(session.user.id);
    await expect(
      getWebCoreWorkspace(session, { workspaceId: REPO_PROJECT }),
    ).rejects.toMatchObject({
      payload: { kind: 'not_found', code: 'core.workspace.notFound' },
    });
    const [[listQuery], [getQuery]] = findMany.mock.calls as unknown as [
      [{ where: object }],
      [{ where: object }],
    ];
    expect(getQuery.where).toEqual({
      ...listQuery.where,
      externalId: REPO_PROJECT,
    });
    expect(listQuery.where).toMatchObject({
      archivedAt: null,
      purgedAt: null,
      account: { userId: session.user.id },
    });
    // The column is a UUID: a malformed id is not found, never a query error.
    await expect(
      getWebCoreWorkspace(session, { workspaceId: 'not-a-uuid' }),
    ).rejects.toMatchObject({
      payload: { kind: 'not_found', code: 'core.workspace.notFound' },
    });
    expect(findMany).toHaveBeenCalledTimes(2);
    await expect(
      getWebCoreWorkspace(
        session,
        { workspaceId: REPO_PROJECT },
        {
          ...reads(listing),
          readWorkspace: () =>
            Promise.reject(new CloudOwnerOrganizationNotFoundError()),
        },
      ),
    ).rejects.toMatchObject({
      payload: {
        kind: 'permission_denied',
        details: { cloudCode: 'work_owner_not_member' },
      },
    });
  });

  it('core.worktree.list: every sidebar field equals the REST worktree row', async () => {
    const result = await listWebCoreWorktrees(session, {}, reads(listing));
    expect(CoreWorktreeListResultSchema.safeParse(result).success).toBe(true);
    const [restProject] = rows(wire(listing), 'workspaces');
    const restRows = rows(restProject ?? {}, 'worktrees');
    const items = rows(wire(result), 'items');
    expect(items).toHaveLength(restRows.length);
    restRows.forEach((row, index) => {
      const item = items[index] ?? {};
      for (const field of WORKTREE_FIELDS) {
        expect([field, field in item]).toEqual([field, field in row]);
        expect([field, item[field]]).toEqual([field, row[field]]);
      }
      for (const [ms, at] of WORKTREE_TIMES)
        expect([at, item[at]]).toEqual([at, iso(row[ms])]);
      // The cloud's own state beside the catalog's five-value one.
      expect(item.cloudState).toBe(row.state);
      expect(item.state).toBe('error');
    });
  });

  it('a setup log as long as the cloud keeps still lists and reads', async () => {
    // The cloud keeps 128,000 characters of setup output, above the
    // 32 KiB a plain JSON value holds.
    const output = 'npm WARN deprecated\n'.repeat(6_000);
    const [root] = worktree.repositories;
    if (root === undefined) throw new Error('no repository');
    const long = {
      ...worktree,
      setup: { status: 'failed' as const, exitCode: 1, output },
      repositories: [
        { ...root, setup: { status: 'failed' as const, exitCode: 1, output } },
      ],
    };
    const [project] = listing.workspaces;
    if (project === undefined) throw new Error('no project');
    const body = {
      ...listing,
      workspaces: [{ ...project, worktrees: [long] }],
    };
    const longReads = { ...reads(body), getWorktree: async () => long };
    const listed = await listWebCoreWorktrees(session, {}, longReads);
    expect(CoreWorktreeListResultSchema.safeParse(listed).success).toBe(true);
    expect(listed.items[0]?.setup).toEqual(wire(long.setup));
    const got = await getWebCoreWorktree(
      session,
      { worktreeId: 'wt-1' },
      longReads,
    );
    expect(CoreWorktreeSchema.safeParse(got).success).toBe(true);
    expect(got.repositories).toEqual(wire(long).repositories);
  });

  it('a first message over 1 MiB, which the cloud create accepts, still lists and reads', async () => {
    const text = 'x'.repeat(1024 * 1024 + 1);
    const big = {
      ...worktree,
      firstMessage: {
        chatId: 'c-2',
        text,
        status: 'sent' as const,
        error: null,
      },
    };
    const [project] = listing.workspaces;
    if (project === undefined) throw new Error('no project');
    const body = { ...listing, workspaces: [{ ...project, worktrees: [big] }] };
    const bigReads = { ...reads(body), getWorktree: async () => big };
    const listed = await listWebCoreWorktrees(session, {}, bigReads);
    expect(CoreWorktreeListResultSchema.safeParse(listed).success).toBe(true);
    const got = await getWebCoreWorktree(
      session,
      { worktreeId: 'wt-1' },
      bigReads,
    );
    expect(got.firstMessage).toEqual(wire(big.firstMessage));
  });

  it('creates only first messages the listing carries: at most 16 MiB of JSON (CAN-6114)', () => {
    const limit = 16 * 1024 * 1024;
    const create = (text: string) =>
      parseCloudWorktreeFirstMessageInput({
        text,
        clientRequestId: '00000000-0000-4000-8000-0000000000f1',
      });
    // Its JSON string, quotes included, fills the bound exactly.
    const fits = 'x'.repeat(limit - 2);
    expect(create(fits)?.text).toBe(fits);
    expect(CoreCloudRecordSchema.safeParse({ text: fits }).success).toBe(true);
    expect(create('x'.repeat(limit - 1))).toBeNull();
    // Escapes count, as the listing counts them: half the bound in quotes
    // escapes past it. A short run of them is a valid message.
    expect(create('"'.repeat(8))?.text).toBe('"'.repeat(8));
    expect(create('"'.repeat(limit / 2))).toBeNull();
    // So do UTF-8 bytes: under the bound in characters, over it in bytes.
    expect(create('é'.repeat(8))?.text).toBe('é'.repeat(8));
    expect(create('é'.repeat(limit / 2))).toBeNull();
  });

  it('a worktree command on it answers, and replays, its catalog result', async () => {
    const output = 'npm WARN deprecated\n'.repeat(6_000);
    const long = {
      ...worktree,
      setup: { status: 'failed' as const, exitCode: 1, output },
    };
    const result = await updateWebCoreWorktree(
      session,
      {
        worktreeId: 'wt-1',
        expectedRevision: long.revision,
        patch: { hidden: true },
        _meta: { idempotencyKey: 'hide-1' },
      },
      {
        ...DEFAULT_DEPS,
        updateWorktree: async () => undefined,
        readWorktree: async () => ({
          summary: long,
          updatedAt: new Date('2026-11-11T12:00:00.000Z'),
        }),
        // As a keyed replay reads it: the stored outcome through the result schema.
        withIdempotency: async (_session, operation, _key, _params, run) =>
          operation.result.parse(JSON.parse(JSON.stringify(await run()))),
      },
    );
    // Command results stay the catalog's: the sidebar reads list and get.
    expect(result).not.toHaveProperty('setup');
    expect(result.worktreeId).toBe('wt-1');
  });

  it("core.worktree.update refuses a bad patch with the desktop's reason, and each unserved field as unsupported (CAN-9498)", async () => {
    const unsupported = { kind: 'capability_unavailable' };
    const invalid = (cloudCode?: string) => ({
      kind: 'invalid_argument',
      details: { reason: 'invalid-patch', ...(cloudCode ? { cloudCode } : {}) },
    });
    const rows: readonly {
      readonly patch: CoreWorktreeUpdateParams['patch'];
      readonly cloud?: Error;
      readonly read?: null;
      readonly refusal: Record<string, unknown>;
    }[] = [
      {
        patch: { trackedBaseBranch: 'bad..branch' },
        cloud: new CloudWorktreeError('cloud-worktree-branch-invalid'),
        refusal: invalid('cloud-worktree-branch-invalid'),
      },
      {
        patch: { label: 'tab\tlabel' },
        cloud: new CloudWorktreeError('cloud-worktree-request-invalid'),
        refusal: invalid('cloud-worktree-request-invalid'),
      },
      // The worktree reads back, so the repository is what was not found.
      {
        patch: { trackedRepoBaseBranches: { 'repo-gone': 'main' } },
        cloud: new CloudNotFoundError('worktree not found'),
        refusal: invalid(),
      },
      // A worktree that is gone is still not found.
      {
        patch: { trackedRepoBaseBranches: { 'repo-gone': 'main' } },
        cloud: new CloudNotFoundError('worktree not found'),
        read: null,
        refusal: { kind: 'not_found', code: 'core.worktree.notFound' },
      },
      // Every web caller sends one base per call, as the cloud write takes it.
      {
        patch: { trackedRepoBaseBranches: { a: 'main', b: 'main' } },
        refusal: unsupported,
      },
      {
        patch: {
          trackedBaseBranch: 'main',
          trackedRepoBaseBranches: { a: 'main' },
        },
        refusal: unsupported,
      },
      { patch: { trackedBaseBranch: null }, refusal: unsupported },
      { patch: { pinned: true }, refusal: unsupported },
      { patch: { branchGroupingOverride: 'group' }, refusal: unsupported },
      // A target as the desktop answers it: refused, or dropped when null.
      {
        patch: { targetId: 'target-1' },
        refusal: {
          kind: 'capability_unavailable',
          details: { reason: 'target-unavailable' },
        },
      },
      {
        patch: { targetId: null },
        refusal: { kind: 'invalid_argument', message: 'Patch is empty.' },
      },
    ];
    for (const [index, row] of rows.entries()) {
      const writes: unknown[] = [];
      await expect(
        updateWebCoreWorktree(
          session,
          {
            worktreeId: 'wt-1',
            expectedRevision: worktree.revision,
            patch: row.patch,
            _meta: { idempotencyKey: `bad-patch-${index}` },
          },
          {
            ...DEFAULT_DEPS,
            updateWorktree: async (_user, _id, patch) => {
              writes.push(patch);
              if (row.cloud) throw row.cloud;
            },
            readWorktree: async () =>
              row.read === null
                ? null
                : {
                    summary: worktree,
                    updatedAt: new Date('2026-11-11T12:00:00.000Z'),
                  },
            withIdempotency: async (_session, _operation, _key, _params, run) =>
              run(),
          },
        ),
      ).rejects.toMatchObject({ payload: row.refusal });
      // An unserved field is refused before anything is written.
      expect(writes).toHaveLength(row.cloud ? 1 : 0);
    }
    // A dropped null target is not part of the request's identity, as on
    // the desktop, so a same-key retry without it replays.
    const keyedAs: unknown[] = [];
    for (const patch of [{ hidden: true, targetId: null }, { hidden: true }]) {
      await expect(
        updateWebCoreWorktree(
          session,
          {
            worktreeId: 'wt-1',
            expectedRevision: worktree.revision,
            patch,
            _meta: { idempotencyKey: 'hide-null-target' },
          },
          {
            ...DEFAULT_DEPS,
            withIdempotency: async (_session, _operation, _key, params) => {
              keyedAs.push(params);
              throw new Error('keyed');
            },
          },
        ),
      ).rejects.toThrow('keyed');
    }
    expect(keyedAs[0]).toEqual(keyedAs[1]);
  });

  it('exempts only the named text and passthrough fields from the host path refusal', async () => {
    const [project] = (await listWebCoreWorkspaces(session, {}, reads(listing)))
      .items;
    const [tree] = (await listWebCoreWorktrees(session, {}, reads(listing)))
      .items;
    // The fixture's `/docs first`, `/review the branch` and `/bin/sh` read.
    expect(CoreWorkspaceSchema.safeParse(project).success).toBe(true);
    expect(CoreWorktreeSchema.safeParse(tree).success).toBe(true);
    expect(
      CoreWorkspaceSchema.safeParse({ ...project, coreSandboxId: '/Users/me' })
        .success,
    ).toBe(false);
    expect(
      CoreWorktreeSchema.safeParse({ ...tree, coreSandboxId: '/Users/me' })
        .success,
    ).toBe(false);
  });

  it('core.workspace.update answers the project without its chat rows, as REST does', async () => {
    const [project] = (await listWebCoreWorkspaces(session, {}, reads(listing)))
      .items;
    if (project === undefined) throw new Error('no project');
    expect(project.chats).toHaveLength(2);
    const result = await updateWebCoreWorkspace(
      session,
      {
        workspaceId: REPO_PROJECT,
        patch: { name: 'Renamed' },
        expectedRevision: 9,
        _meta: { idempotencyKey: 'update-1' },
      },
      {
        ...DEFAULT_DEPS,
        updateWorkspace: async () => undefined,
        readWorkspace: async () => ({
          ...project,
          revision: 10,
          createdAt: '2023-07-22T04:26:40.000Z',
          updatedAt: '2026-11-11T12:00:00.000Z',
        }),
        withIdempotency: async (_session, _operation, _key, _params, run) =>
          run(),
      },
    );
    expect(result).not.toHaveProperty('chats');
    expect(result.retainedChatCount).toBe(2);
  });
});
