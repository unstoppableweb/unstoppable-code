// Golden (CAN-6455): with the chat-form guard on, the server refuses storing a
// chat-form shared or curated automation a desktop that shares workflows
// would share as a workflow, and keeps accepting workflows and the chat
// documents without a workflow form. Off, every write behaves as before.
jest.mock('server-only', () => ({}));

interface MockAutomationRow {
  id: number;
  externalId: string;
  name: string;
  description: string;
  rawAutomation: unknown;
  contentHash: string;
  ownerType: 'USER';
  ownerUserId: number;
  createdAt: Date;
  updatedAt: Date;
  [field: string]: unknown;
}

interface MockCuratedRow {
  id: number;
  key: string;
  revision: number;
  contentHash: string;
  [field: string]: unknown;
}

// An in-memory stand-in for the tables these writes touch.
const mockShares = new Map<string, MockAutomationRow>();
const mockCurated = new Map<string, MockCuratedRow>();
let mockNextId = 1;

function mockShareRecord(row: MockAutomationRow): object {
  return {
    ...row,
    createdByUser: { externalId: 'u-1', name: 'Author', email: null },
    ownerUser: { externalId: 'u-1', name: 'Author' },
    ownerOrganizationTeam: null,
    ownerOrganization: null,
    savedFromAutomation: null,
    publicShare: null,
    packageLink: null,
  };
}

function mockCuratedRecord(row: MockCuratedRow): object {
  return {
    categories: [],
    popular: false,
    sortOrder: 0,
    authorName: null,
    authorUrl: null,
    docsUrl: null,
    active: true,
    source: null,
    sourceId: null,
    internalNotes: null,
    referencedCuratedPipeline: null,
    createdAt: new Date(0),
    updatedAt: new Date(0),
    ...row,
    brands: [],
    packageLink: null,
  };
}

const mockDb = {
  automation: {
    findFirst: ({ where }: { where: { contentHash: string } }) =>
      Promise.resolve(
        [...mockShares.values()]
          .filter((row) => row.contentHash === where.contentHash)
          .map(mockShareRecord)[0] ?? null,
      ),
    findUnique: ({ where }: { where: { externalId: string } }) => {
      const row = mockShares.get(where.externalId);
      return Promise.resolve(row ? mockShareRecord(row) : null);
    },
    create: ({ data }: { data: Record<string, unknown> }) => {
      const id = mockNextId++;
      const externalId = `00000000-0000-4000-8000-${String(id).padStart(12, '0')}`;
      const row: MockAutomationRow = {
        ...data,
        id,
        externalId,
        name: String(data.name),
        description: String(data.description),
        rawAutomation: data.rawAutomation,
        contentHash: String(data.contentHash),
        ownerType: 'USER',
        ownerUserId: Number(data.ownerUserId),
        createdAt: new Date(0),
        updatedAt: new Date(0),
      };
      mockShares.set(externalId, row);
      return Promise.resolve(row);
    },
    updateMany: ({
      where,
      data,
    }: {
      where: { id: number; contentHash: string };
      data: Record<string, unknown>;
    }) => {
      const row = [...mockShares.values()].find(
        (candidate) =>
          candidate.id === where.id &&
          candidate.contentHash === where.contentHash,
      );
      if (row) Object.assign(row, data);
      return Promise.resolve({ count: row ? 1 : 0 });
    },
  },
  automationRevision: { create: () => Promise.resolve({}) },
  brand: { findMany: () => Promise.resolve([]) },
  curatedAutomation: {
    create: ({ data }: { data: Record<string, unknown> }) => {
      const row: MockCuratedRow = {
        ...data,
        id: mockNextId++,
        key: String(data.key),
        revision: 1,
        contentHash: String(data.contentHash),
      };
      mockCurated.set(row.key, row);
      return Promise.resolve(mockCuratedRecord(row));
    },
    findUnique: ({ where }: { where: { key: string } }) => {
      const row = mockCurated.get(where.key);
      return Promise.resolve(row ? mockCuratedRecord(row) : null);
    },
    update: ({
      where,
      data,
    }: {
      where: { id: number };
      data: Record<string, unknown>;
    }) => {
      const row = [...mockCurated.values()].find(
        (candidate) => candidate.id === where.id,
      );
      if (!row) throw new Error('missing curated row');
      // The revision increments; brand links aren't stored here.
      const fields = Object.fromEntries(
        Object.entries(data).filter(
          ([field]) => field !== 'revision' && field !== 'brands',
        ),
      );
      Object.assign(row, fields, { revision: row.revision + 1 });
      return Promise.resolve(mockCuratedRecord(row));
    },
  },
  curatedAutomationPackageLink: { deleteMany: () => Promise.resolve({}) },
  $executeRaw: () => Promise.resolve(0),
  $queryRaw: () => Promise.resolve([]),
  $transaction: (run: (tx: unknown) => Promise<unknown>) => run(mockDb),
};
jest.mock('@/lib/prisma', () => ({
  get prisma() {
    return mockDb;
  },
}));
// Storing a capability package is not what this pins.
jest.mock('@/lib/pipelines/pipeline-package-service', () => ({
  applyAutomationPackageAttachment: () => Promise.resolve(),
  pinAutomationPackageForPublicShare: () => Promise.resolve(),
}));
let mockGuardOn = false;
jest.mock('@/lib/feature-flags/shared-automations-chat-form-guard', () => ({
  isSharedAutomationsChatFormGuardEnabled: () => Promise.resolve(mockGuardOn),
}));

import type { SharedAutomationDocument } from '@canopy/protocol/automations';
import type { CurrentCanopyApiUser } from '@/lib/canopy-api-auth';
import {
  AutomationServiceError,
  createSharedAutomation,
  getSharedAutomation,
  serializeAutomationError,
  updateSharedAutomation,
} from '../automation-service';
import {
  automationReaderVersion,
  parseSharedAutomation,
} from '../automation-parser';
import {
  createCuratedAutomation,
  updateCuratedAutomation,
} from '@/lib/curated-automations/admin/automation-admin-service';
import { AutomationCatalogError } from '@/lib/curated-automations/admin/errors';
import { libraryWriteError } from '@/lib/mcp-server/tools/library/write-common';
import {
  createSharedPlugin,
  getPublicPluginShare,
  getSharedPluginDetail,
  pluginReaderVersion,
  publishSharedPluginPublicShare,
  SharedPluginServiceError,
  updateSharedPlugin,
} from '@/lib/plugins/shared-plugin-service';
import {
  getShareablePluginRefKey,
  SHARED_PLUGIN_READER_VERSION_HEADER,
} from '@canopy/protocol';

const user: CurrentCanopyApiUser = {
  apiKeyId: 1,
  apiKeySource: 'MANUAL',
  id: 1,
  externalId: 'u-1',
  name: 'Author',
  email: 'author@example.com',
  image: null,
  role: 'DEVELOPER',
  status: 'ACTIVE',
  isAnonymous: false,
  isServiceAccount: false,
  personalOrganizationId: null,
  personalOrganizationExternalId: null,
  organizationIds: [],
  organizationTeamIds: [],
  organizationExternalIds: [],
  organizationTeamExternalIds: [],
};

function chat(
  action: SharedAutomationDocument['action'],
  extra: Partial<SharedAutomationDocument> = {},
): SharedAutomationDocument {
  return {
    version: 1,
    name: 'Review',
    description: 'Review the changes',
    trigger: { kind: 'cron', expression: '0 9 * * *', timezone: 'local' },
    action,
    hasRunCondition: false,
    ...extra,
  };
}

function worktree(
  prompt = 'Review the changes',
  extra: Partial<
    Extract<SharedAutomationDocument['action'], { type: 'worktree_prompt' }>
  > = {},
): SharedAutomationDocument['action'] {
  return {
    type: 'worktree_prompt',
    target: { kind: 'workspace' },
    prompt,
    plugins: [],
    ...extra,
  };
}

const convertible = chat(worktree());
const workflow = chat({
  type: 'worktree_pipeline',
  target: { kind: 'workspace' },
  pipeline: { source: 'bundled', pipelineId: 'release-notes' },
  inputKeys: [],
});
const withoutWorkflowForm: [string, SharedAutomationDocument][] = [
  [
    'a capability package',
    chat(worktree(), {
      version: 5,
      capabilityPackage: { version: 1, digest: `pp:v1:${'a'.repeat(43)}` },
    }),
  ],
  [
    'pipeline dependencies',
    chat(
      worktree('Review the changes', {
        pipelineDependencies: [
          {
            key: 'triage',
            pipeline: { source: 'bundled', pipelineId: 'triage' },
            promptSpans: [],
          },
        ],
      }),
      { version: 5 },
    ),
  ],
  [
    'a file reference',
    chat(
      worktree('@README.md review the changes', {
        promptReferences: [
          {
            kind: 'file',
            textStart: 0,
            displayText: '@README.md',
            root: { kind: 'workspace' },
            relativePath: 'README.md',
          },
        ],
      }),
      { version: 2 },
    ),
  ],
  ['a branch suggestion', chat(worktree('Review', { existingBranch: 'main' }))],
  [
    'a shared Agent',
    chat(
      worktree('Review', {
        modelConfig: {
          model: 'agent_model_shared@sonnet',
          agent: { remoteId: 'shared-agent', contentHash: 'a'.repeat(64) },
        },
      }),
    ),
  ],
];

function share(automation: SharedAutomationDocument) {
  return createSharedAutomation(
    user,
    JSON.stringify({ automation, shareScope: 'private' }),
  );
}

function update(id: string, automation: SharedAutomationDocument) {
  return updateSharedAutomation(user, id, JSON.stringify({ automation }));
}

async function expectRetired(write: Promise<unknown>): Promise<void> {
  const error: unknown = await write.then(
    () => null,
    (caught: unknown) => caught,
  );
  expect(error).toBeInstanceOf(AutomationServiceError);
  const response = serializeAutomationError(error);
  expect(response?.status).toBe(409);
  expect(await response?.json()).toMatchObject({
    code: 'CHAT_FORM_AUTOMATION_RETIRED',
  });
  // The library tools report it as a precondition, not a race to retry.
  expect(libraryWriteError(error)).toMatchObject({
    code: 'failed_precondition',
  });
}

function curatedBody(key: string, automation: SharedAutomationDocument) {
  return { key, automation, brands: [] };
}

beforeEach(() => {
  mockShares.clear();
  mockCurated.clear();
  mockGuardOn = false;
});

describe('shared automation writes', () => {
  it('accept a chat document a desktop would share as a workflow while the guard is off', async () => {
    const detail = await share(convertible);
    expect(detail.automation).toEqual(convertible);
    expect(mockShares.size).toBe(1);
  });

  it('refuse it while the guard is on, storing nothing', async () => {
    mockGuardOn = true;
    await expectRetired(share(convertible));
    expect(mockShares.size).toBe(0);
  });

  it.each([['a workflow', workflow], ...withoutWorkflowForm])(
    'keep accepting %s while the guard is on',
    async (_label, automation) => {
      mockGuardOn = true;
      const detail = await share(automation);
      expect(detail.automation.action.type).toBe(automation.action.type);
      expect(mockShares.size).toBe(1);
    },
  );

  it('let an update that keeps the stored chat document through, and refuse one that changes it to another', async () => {
    const stored = await share(convertible);
    mockGuardOn = true;
    const kept = await update(stored.id, convertible);
    expect(kept.contentHash).toBe(stored.contentHash);

    const changed = chat(worktree('Review the changes twice'));
    await expectRetired(update(stored.id, changed));
    expect(mockShares.get(stored.id)?.contentHash).toBe(stored.contentHash);

    const moved = await update(stored.id, workflow);
    expect(moved.automation.action.type).toBe('worktree_pipeline');
  });
});

describe('curated automation writes', () => {
  it('refuse a chat document with a workflow form while the guard is on, and accept a workflow', async () => {
    mockGuardOn = true;
    const error: unknown = await createCuratedAutomation(
      curatedBody('review', convertible),
      7,
    ).then(
      () => null,
      (caught: unknown) => caught,
    );
    expect(error).toBeInstanceOf(AutomationCatalogError);
    expect(error).toMatchObject({
      status: 400,
      code: 'INVALID_AUTOMATION',
      issues: [{ path: 'automation.action.type', code: 'chat_form_retired' }],
    });
    expect(mockCurated.size).toBe(0);

    await createCuratedAutomation(curatedBody('release', workflow), 7);
    expect(mockCurated.has('release')).toBe(true);
  });

  it('let a metadata-only update of a stored chat entry through while the guard is on', async () => {
    const created = await createCuratedAutomation(
      curatedBody('review', convertible),
      7,
    );
    mockGuardOn = true;
    const updated = await updateCuratedAutomation(
      'review',
      { popular: true },
      created.revision,
      7,
    );
    expect(updated).toMatchObject({ popular: true, revision: 2 });
    const resent = await updateCuratedAutomation(
      'review',
      { automation: convertible },
      updated.revision,
      7,
    );
    expect(resent.contentHash).toBe(created.contentHash);
    await expect(
      updateCuratedAutomation(
        'review',
        { automation: chat(worktree('Review the changes twice')) },
        resent.revision,
        7,
      ),
    ).rejects.toMatchObject({ code: 'INVALID_AUTOMATION' });
  });
});

// CAN-10044 slice 4d: a publication through the REST routes keeps each valid
// GitHub plugin pin; the hash leaves pins out; only a reader of version 2
// reads them; the library tools and older readers never see one.
describe('shared automation plugin pins (CAN-10044)', () => {
  const commit = 'a'.repeat(40);
  const github = {
    type: 'plugin' as const,
    marketplace: { type: 'github' as const, repo: 'acme/marketplace' },
    plugin_name: 'reviewer',
  };
  const skill = {
    type: 'skill' as const,
    source: { type: 'github' as const, repo: 'acme/skills' },
    skill_name: 'notes',
  };
  const unpinned = chat(worktree('Review', { plugins: [github, skill] }));
  const pinned = chat(
    worktree('Review', { plugins: [{ ...github, revision: commit }, skill] }),
  );
  const body = (automation: unknown) =>
    JSON.stringify({ automation, shareScope: 'private' });
  const pluginsOf = (automation: SharedAutomationDocument): unknown =>
    automation.action.type === 'worktree_pipeline'
      ? []
      : automation.action.plugins;

  it('keeps a publication pin, hashes without it and serves it to reader 2 only', async () => {
    const created = await createSharedAutomation(
      user,
      body(pinned),
      'standard',
      { keepPluginPins: true },
    );
    expect(created.contentHash).toBe(
      parseSharedAutomation(unpinned).contentHash,
    );
    expect(pluginsOf(created.automation)).toEqual([github, skill]);
    const stored = mockShares.get(created.id)?.rawAutomation;
    expect(JSON.stringify(stored)).toContain(commit);

    const reader2 = await getSharedAutomation(user, created.id, 'standard', 2);
    expect(pluginsOf(reader2.automation)).toEqual([
      { ...github, revision: commit },
      skill,
    ]);
    const reader1 = await getSharedAutomation(user, created.id);
    expect(pluginsOf(reader1.automation)).toEqual([github, skill]);
  });

  it('stores no pin from the library tools and refuses an invalid publication pin without echoing it', async () => {
    const tools = await createSharedAutomation(user, body(pinned));
    expect(
      JSON.stringify(mockShares.get(tools.id)?.rawAutomation),
    ).not.toContain(commit);

    const invalid = chat(
      worktree('Review', { plugins: [{ ...github, revision: 'not-a-sha' }] }),
    );
    const error: unknown = await createSharedAutomation(
      user,
      body(invalid),
      'standard',
      { keepPluginPins: true },
    ).then(
      () => null,
      (caught: unknown) => caught,
    );
    const response = serializeAutomationError(error);
    expect(response?.status).toBe(400);
    const text = JSON.stringify(await response?.json());
    expect(text).toContain(
      'Automation plugins must all be shareable plugin refs.',
    );
    expect(text).not.toContain('not-a-sha');
  });

  it('keeps a content update with the same hash from rewriting stored pins', async () => {
    const created = await createSharedAutomation(
      user,
      body(pinned),
      'standard',
      { keepPluginPins: true },
    );
    // An older app republishes the document without pins: same hash.
    const kept = await updateSharedAutomation(
      user,
      created.id,
      JSON.stringify({ automation: unpinned }),
      'standard',
      { keepPluginPins: true },
    );
    expect(kept.contentHash).toBe(created.contentHash);
    expect(JSON.stringify(mockShares.get(created.id)?.rawAutomation)).toContain(
      commit,
    );
  });

  it('reads the reader version a request names, capped and defaulting to 1', () => {
    const header = 'X-Shared-Automation-Reader-Version';
    const read = (value?: string) =>
      automationReaderVersion(
        new Request('https://example.test', {
          headers: value === undefined ? {} : { [header]: value },
        }),
      );
    expect(read()).toBe(1);
    expect(read('2')).toBe(2);
    expect(read('99')).toBe(2);
    expect(read('0')).toBe(1);
    expect(read('2x')).toBe(1);
  });
});

// CAN-10044 slice 4e: a workflow's plugin pins travel in the publication
// body and are stored beside the document, so the document, its hash and
// every earlier reader stay as they were; only reader 2 gets them.
describe('shared workflow plugin pins (CAN-10044)', () => {
  const commit = 'b'.repeat(40);
  const pin = {
    type: 'plugin' as const,
    marketplace: { type: 'github' as const, repo: 'acme/marketplace' },
    plugin_name: 'reviewer',
    revision: commit,
  };
  const body = (
    automation: SharedAutomationDocument,
    pipelinePluginPins?: unknown,
  ) =>
    JSON.stringify({ automation, shareScope: 'private', pipelinePluginPins });
  const publish = (
    automation: SharedAutomationDocument,
    pipelinePluginPins?: unknown,
  ) =>
    createSharedAutomation(
      user,
      body(automation, pipelinePluginPins),
      'standard',
      { keepPluginPins: true },
    );
  const refusal = async (write: Promise<unknown>): Promise<string> => {
    const error: unknown = await write.then(
      () => null,
      (caught: unknown) => caught,
    );
    const response = serializeAutomationError(error);
    expect(response?.status).toBe(400);
    return JSON.stringify(await response?.json());
  };

  it('stores pins beside the document, out of its hash, for reader 2 only', async () => {
    const created = await publish(workflow, [pin]);
    expect(created.contentHash).toBe(
      parseSharedAutomation(workflow).contentHash,
    );
    const row = mockShares.get(created.id);
    expect(JSON.stringify(row?.rawAutomation)).not.toContain(commit);
    expect(row?.pipelinePluginPins).toEqual({
      contentHash: created.contentHash,
      pins: [pin],
    });

    const reader2 = await getSharedAutomation(user, created.id, 'standard', 2);
    expect(reader2.pipelinePluginPins).toEqual([pin]);
    expect(reader2.automation).toEqual(created.automation);
    const reader1 = await getSharedAutomation(user, created.id);
    expect(reader1).not.toHaveProperty('pipelinePluginPins');

    // Pins stored for other content (an older server changed the document
    // without knowing the column) are never served.
    if (row)
      row.pipelinePluginPins = { contentHash: 'c'.repeat(64), pins: [pin] };
    expect(
      await getSharedAutomation(user, created.id, 'standard', 2),
    ).not.toHaveProperty('pipelinePluginPins');
  });

  it('stores none from the library tools and refuses invalid pins without echoing them', async () => {
    const tools = await createSharedAutomation(user, body(workflow, [pin]));
    expect(mockShares.get(tools.id)?.pipelinePluginPins).toBeUndefined();

    for (const invalid of [
      [{ ...pin, revision: 'not-a-sha' }],
      [{ ...pin, marketplace: { type: 'url', url: 'https://not-a-sha.test' } }],
      [pin, pin],
      'not-a-sha',
      [],
    ]) {
      if (Array.isArray(invalid) && invalid.length === 0) {
        // An empty list (or null) stores nothing.
        const empty = await publish(workflow, invalid);
        expect(mockShares.get(empty.id)?.pipelinePluginPins).toBeUndefined();
        continue;
      }
      const text = await refusal(publish(workflow, invalid));
      expect(text).toContain(
        'Workflow plugin pins must all be GitHub plugin refs with a reviewed commit.',
      );
      expect(text).not.toContain('not-a-sha');
    }
    expect(await refusal(publish(convertible, [pin]))).toContain(
      'Only a workflow schedule carries workflow plugin pins.',
    );
  });

  it('replaces pins with a content change and keeps them without one', async () => {
    const created = await publish(workflow, [pin]);
    const kept = await updateSharedAutomation(
      user,
      created.id,
      JSON.stringify({ automation: workflow }),
      'standard',
      { keepPluginPins: true },
    );
    expect(kept.contentHash).toBe(created.contentHash);
    expect(
      (await getSharedAutomation(user, created.id, 'standard', 2))
        .pipelinePluginPins,
    ).toEqual([pin]);

    // An older app's content change sends no pins: the stored ones go.
    await updateSharedAutomation(
      user,
      created.id,
      JSON.stringify({ automation: { ...workflow, name: 'Renamed' } }),
      'standard',
      { keepPluginPins: true },
    );
    expect(
      await getSharedAutomation(user, created.id, 'standard', 2),
    ).not.toHaveProperty('pipelinePluginPins');
  });
});

// CAN-10044 slice 4g: a plugin link keeps the commit its GitHub plugin was
// reviewed at beside its ref (never in it), only from the REST routes, reads
// it back only while it names the same plugin, copies it into a public link
// and serves it to a reader of version 2 only.
describe('shared plugin link pins (CAN-10044)', () => {
  const commit = 'b'.repeat(40);
  const later = 'c'.repeat(40);
  const github = {
    type: 'plugin' as const,
    marketplace: { type: 'github' as const, repo: 'acme/marketplace' },
    plugin_name: 'reviewer',
  };
  const other = { ...github, plugin_name: 'linter' };
  const plugins = new Map<string, Record<string, unknown>>();
  // The JSON null a nullable column gets: Prisma's DbNull, or none at all.
  const jsonColumn = (value: unknown): unknown =>
    typeof value === 'object' && value !== null && 'type' in value
      ? value
      : null;
  const pluginRecord = (row: Record<string, unknown>) => ({
    ...row,
    ownerUser: { externalId: 'u-1', name: 'Author' },
    ownerOrganizationTeam: null,
    ownerOrganization: null,
    createdByUser: { externalId: 'u-1', name: 'Author', publicProfile: null },
  });
  beforeAll(() => {
    Object.assign(mockDb, {
      sharedPlugin: {
        findUnique: ({
          where,
        }: {
          where: {
            externalId?: string;
            createdByUserId_refKey?: { refKey: string };
          };
        }) => {
          const row = [...plugins.values()].find((entry) =>
            where.externalId !== undefined
              ? entry.externalId === where.externalId
              : entry.refKey === where.createdByUserId_refKey?.refKey,
          );
          return Promise.resolve(row ? pluginRecord(row) : null);
        },
        findFirst: ({ where }: { where: { externalId: string } }) => {
          const row = plugins.get(where.externalId);
          return Promise.resolve(row ? pluginRecord(row) : null);
        },
        create: ({ data }: { data: Record<string, unknown> }) => {
          const id = mockNextId++;
          const externalId = `00000000-0000-4000-9000-${String(id).padStart(12, '0')}`;
          const row = {
            ...data,
            id,
            externalId,
            reviewedRef: jsonColumn(data.reviewedRef),
            ownerType: 'USER',
            ownerUserId: user.id,
            publicShare: null,
            createdAt: new Date(0),
            updatedAt: new Date(0),
          };
          plugins.set(externalId, row);
          return Promise.resolve(pluginRecord(row));
        },
        update: ({
          where,
          data,
        }: {
          where: { id: number };
          data: Record<string, unknown>;
        }) => {
          const row = [...plugins.values()].find(
            (entry) => entry.id === where.id,
          );
          if (!row) throw new Error('no row');
          Object.assign(row, data);
          if ('reviewedRef' in data)
            row.reviewedRef = jsonColumn(data.reviewedRef);
          return Promise.resolve(pluginRecord(row));
        },
      },
      sharedPluginPublicShare: {
        upsert: ({
          where,
          create,
          update,
        }: {
          where: { sharedPluginId: number };
          create: Record<string, unknown>;
          update: Record<string, unknown>;
        }) => {
          const row = [...plugins.values()].find(
            (entry) => entry.id === where.sharedPluginId,
          );
          if (!row) throw new Error('no row');
          const existing = row.publicShare;
          const share =
            typeof existing === 'object' && existing !== null
              ? {
                  ...existing,
                  ...update,
                  pinnedReviewedRef: jsonColumn(update.pinnedReviewedRef),
                }
              : {
                  ...create,
                  externalId: '00000000-0000-4000-a000-000000000001',
                  pinnedReviewedRef: jsonColumn(create.pinnedReviewedRef),
                  createdAt: new Date(0),
                  updatedAt: new Date(0),
                };
          row.publicShare = share;
          return Promise.resolve(share);
        },
      },
    });
  });
  beforeEach(() => plugins.clear());

  const body = (ref: unknown) =>
    JSON.stringify({ ref, name: 'Reviewer', shareScope: 'private' });
  const storedRow = (externalId: string) => plugins.get(externalId);

  it('keeps a REST pin beside the ref, copies it into the link and serves it to reader 2 only', async () => {
    const { plugin } = await createSharedPlugin(
      user,
      body({ ...github, revision: commit }),
      { keepPluginPins: true },
    );
    // The ref, its key and every read of the plugin stay unpinned.
    expect(plugin.ref).toEqual(github);
    expect(storedRow(plugin.externalId)?.ref).toEqual(github);
    expect(storedRow(plugin.externalId)?.reviewedRef).toEqual({
      ...github,
      revision: commit,
    });
    await publishSharedPluginPublicShare(user, plugin.externalId);
    const reader1 = await getPublicPluginShare(plugin.externalId);
    const reader2 = await getPublicPluginShare(plugin.externalId, 2);
    expect(reader1?.ref).toEqual(github);
    expect(reader2?.ref).toEqual({ ...github, revision: commit });
    expect({ ...reader2, ref: github }).toEqual(reader1);
    // The header picks the reader; anything else reads as version 1.
    const request = (value?: string) =>
      new Request('https://example.test', {
        headers:
          value === undefined
            ? {}
            : { [SHARED_PLUGIN_READER_VERSION_HEADER]: value },
      });
    expect(pluginReaderVersion(request('2'))).toBe(2);
    expect(pluginReaderVersion(request('9'))).toBe(2);
    expect(pluginReaderVersion(request('x'))).toBe(1);
    expect(pluginReaderVersion(request())).toBe(1);
  });

  it('stores no pin from the library tools and refuses an invalid one without echoing it', async () => {
    const { plugin } = await createSharedPlugin(
      user,
      body({ ...github, revision: commit }),
    );
    expect(storedRow(plugin.externalId)?.reviewedRef).toBeNull();

    plugins.clear();
    const refused = await createSharedPlugin(
      user,
      body({ ...github, revision: 'not-a-commit<script>' }),
      { keepPluginPins: true },
    ).catch((error: unknown) => error);
    expect(refused).toBeInstanceOf(SharedPluginServiceError);
    expect(refused).toMatchObject({
      status: 400,
      message: 'plugin ref is not portable/shareable',
    });
    expect(plugins.size).toBe(0);
  });

  it('refreshes the pin on a re-share and an update, marks the link out of date, and drops it from an older app', async () => {
    const { plugin } = await createSharedPlugin(
      user,
      body({ ...github, revision: commit }),
      { keepPluginPins: true },
    );
    await publishSharedPluginPublicShare(user, plugin.externalId);
    // Sharing it again with a newer reviewed commit reuses the row.
    const reused = await createSharedPlugin(
      user,
      body({ ...github, revision: later }),
      { keepPluginPins: true },
    );
    expect(reused.created).toBe(false);
    expect(reused.plugin.publicShare?.upToDate).toBe(false);
    await publishSharedPluginPublicShare(user, plugin.externalId);
    expect((await getPublicPluginShare(plugin.externalId, 2))?.ref).toEqual({
      ...github,
      revision: later,
    });

    // An older app's update sends no pin: the stored one goes.
    await updateSharedPlugin(user, plugin.externalId, body(github), {
      keepPluginPins: true,
    });
    expect(storedRow(plugin.externalId)?.reviewedRef).toBeNull();
  });

  it('never pairs a stored pin with another plugin', async () => {
    const { plugin } = await createSharedPlugin(
      user,
      body({ ...github, revision: commit }),
      { keepPluginPins: true },
    );
    // A writer that doesn't know the column (an older server) changes the
    // ref and leaves the pin.
    const row = storedRow(plugin.externalId);
    if (!row) throw new Error('no row');
    Object.assign(row, { ref: other, refKey: getShareablePluginRefKey(other) });
    await publishSharedPluginPublicShare(user, plugin.externalId);
    expect((await getPublicPluginShare(plugin.externalId, 2))?.ref).toEqual(
      other,
    );
  });

  it('checks a public link pin against the link as it is read', async () => {
    const { plugin } = await createSharedPlugin(
      user,
      body({ ...github, revision: commit }),
      { keepPluginPins: true },
    );
    await publishSharedPluginPublicShare(user, plugin.externalId);
    // An older server republishes another plugin and leaves the link's pin.
    const share = storedRow(plugin.externalId)?.publicShare;
    if (typeof share !== 'object' || share === null) throw new Error('no link');
    Object.assign(share, {
      pinnedRef: other,
      pinnedRefKey: getShareablePluginRefKey(other),
    });
    expect((await getPublicPluginShare(plugin.externalId, 2))?.ref).toEqual(
      other,
    );
  });
});

// CAN-10142 rule S1: a team or organization plugin link is the plugin's own
// detail read, so it serves the pin rule L3 checks, to reader 2 only.
describe('scoped plugin link pins (CAN-10142)', () => {
  const commit = 'd'.repeat(40);
  const github = {
    type: 'plugin' as const,
    marketplace: { type: 'github' as const, repo: 'acme/marketplace' },
    plugin_name: 'reviewer',
  };
  const other = { ...github, plugin_name: 'linter' };
  const rows = new Map<string, Record<string, unknown>>();
  const jsonColumn = (value: unknown): unknown =>
    typeof value === 'object' && value !== null && 'type' in value
      ? value
      : null;
  const team = {
    externalId: '00000000-0000-4000-b000-000000000007',
    name: 'Reviewers',
    organization: {
      externalId: '00000000-0000-4000-b000-000000000003',
      name: 'Acme',
    },
  };
  const record = (row: Record<string, unknown>) => ({
    ...row,
    ownerUser: { externalId: 'u-1', name: 'Author' },
    ownerOrganizationTeam: row.ownerType === 'TEAM' ? team : null,
    ownerOrganization: null,
    createdByUser: { externalId: 'u-1', name: 'Author', publicProfile: null },
  });
  beforeAll(() => {
    Object.assign(mockDb, {
      sharedPlugin: {
        findUnique: ({
          where,
        }: {
          where: {
            externalId?: string;
            createdByUserId_refKey?: { refKey: string };
          };
        }) => {
          const row = [...rows.values()].find((entry) =>
            where.externalId !== undefined
              ? entry.externalId === where.externalId
              : entry.refKey === where.createdByUserId_refKey?.refKey,
          );
          return Promise.resolve(row ? record(row) : null);
        },
        create: ({ data }: { data: Record<string, unknown> }) => {
          const id = mockNextId++;
          const externalId = `00000000-0000-4000-9000-${String(id).padStart(12, '0')}`;
          const row = {
            ...data,
            id,
            externalId,
            reviewedRef: jsonColumn(data.reviewedRef),
            ownerType: 'USER',
            ownerUserId: user.id,
            publicShare: null,
            createdAt: new Date(0),
            updatedAt: new Date(0),
          };
          rows.set(externalId, row);
          return Promise.resolve(record(row));
        },
        update: ({
          where,
          data,
        }: {
          where: { id: number };
          data: Record<string, unknown>;
        }) => {
          const row = [...rows.values()].find((entry) => entry.id === where.id);
          if (!row) throw new Error('no row');
          Object.assign(row, data);
          if ('reviewedRef' in data)
            row.reviewedRef = jsonColumn(data.reviewedRef);
          return Promise.resolve(record(row));
        },
      },
    });
  });
  beforeEach(() => rows.clear());

  const body = (ref: unknown) =>
    JSON.stringify({ ref, name: 'Reviewer', shareScope: 'private' });

  it('serves the stored pin to reader 2 only; every other read is unchanged', async () => {
    const { plugin } = await createSharedPlugin(
      user,
      body({ ...github, revision: commit }),
      { keepPluginPins: true },
    );
    const plain = await getSharedPluginDetail(user, plugin.externalId);
    expect(plain.ref).toEqual(github);
    expect(await getSharedPluginDetail(user, plugin.externalId, 1)).toEqual(
      plain,
    );
    // Only the ref gains the commit; its key and every other field stay.
    expect(await getSharedPluginDetail(user, plugin.externalId, 2)).toEqual({
      ...plain,
      ref: { ...github, revision: commit },
    });
    // Whoever can't read the plugin still gets a 404, pin reader or not.
    const stranger = { ...user, id: 2, externalId: 'u-2' };
    await expect(
      getSharedPluginDetail(stranger, plugin.externalId, 2),
    ).rejects.toMatchObject({ status: 404 });
  });

  it('serves a team link the pin through membership, read as it is asked', async () => {
    const { plugin } = await createSharedPlugin(
      user,
      body({ ...github, revision: commit }),
      { keepPluginPins: true },
    );
    // Shared with team 7, as the REST route records a team audience.
    const row = rows.get(plugin.externalId);
    if (!row) throw new Error('no row');
    Object.assign(row, {
      ownerType: 'TEAM',
      ownerUserId: null,
      ownerOrganizationTeamId: 7,
      ownerOrganizationId: 3,
    });
    const member = {
      ...user,
      id: 2,
      externalId: 'u-2',
      organizationIds: [3],
      organizationTeamIds: [7],
    };
    const plain = await getSharedPluginDetail(member, plugin.externalId);
    expect(plain).toMatchObject({ shareScope: 'team', ref: github });
    expect(await getSharedPluginDetail(member, plugin.externalId, 2)).toEqual({
      ...plain,
      ref: { ...github, revision: commit },
    });
    // Removed from the team: the read refuses before any pin is read.
    await expect(
      getSharedPluginDetail(
        { ...member, organizationTeamIds: [] },
        plugin.externalId,
        2,
      ),
    ).rejects.toMatchObject({ status: 404 });
  });

  it('serves no pin the row has not kept for its current plugin', async () => {
    // Shared by an older app or the library tools: nothing kept.
    const { plugin: unpinned } = await createSharedPlugin(
      user,
      body({ ...github, revision: commit }),
    );
    expect(
      (await getSharedPluginDetail(user, unpinned.externalId, 2)).ref,
    ).toEqual(github);

    rows.clear();
    const { plugin } = await createSharedPlugin(
      user,
      body({ ...github, revision: commit }),
      { keepPluginPins: true },
    );
    // A library edit names another plugin and leaves the column (rule L3).
    await updateSharedPlugin(user, plugin.externalId, body(other));
    expect(
      (await getSharedPluginDetail(user, plugin.externalId, 2)).ref,
    ).toEqual(other);
    // Back to the reviewed plugin: its own reviewed commit, never another's.
    await updateSharedPlugin(user, plugin.externalId, body(github));
    expect(
      (await getSharedPluginDetail(user, plugin.externalId, 2)).ref,
    ).toEqual({ ...github, revision: commit });
  });
});
