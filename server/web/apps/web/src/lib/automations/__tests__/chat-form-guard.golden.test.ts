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
  serializeAutomationError,
  updateSharedAutomation,
} from '../automation-service';
import {
  createCuratedAutomation,
  updateCuratedAutomation,
} from '@/lib/curated-automations/admin/automation-admin-service';
import { AutomationCatalogError } from '@/lib/curated-automations/admin/errors';
import { libraryWriteError } from '@/lib/mcp-server/tools/library/write-common';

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
