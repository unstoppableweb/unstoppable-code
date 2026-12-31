jest.mock('server-only', () => ({}));
jest.mock('@/lib/prisma', () => ({ prisma: {} }));
jest.mock('@/lib/pipelines/pipeline-package-service', () => ({
  applyAutomationPackageAttachment: () => Promise.resolve(),
  pinAutomationPackageForPublicShare: () => Promise.resolve(),
}));
let mockGuardOn = false;
jest.mock('@/lib/feature-flags/shared-automations-chat-form-guard', () => ({
  isSharedAutomationsChatFormGuardEnabled: () => Promise.resolve(mockGuardOn),
}));

import {
  getShareablePluginRefKey,
  SHARED_PLUGIN_READER_VERSION_HEADER,
} from '@canopy/protocol';
import type { SharedAutomationDocument } from '@canopy/protocol/automations';
import type { CurrentCanopyApiUser } from '@/lib/canopy-api-auth';
import {
  createCuratedAutomation,
  updateCuratedAutomation,
} from '@/lib/curated-automations/admin/automation-admin-service';
import { libraryWriteError } from '@/lib/mcp-server/tools/library/write-common';
import {
  createSharedPlugin,
  getPublicPluginShare,
  getSharedPluginDetail,
  pluginReaderVersion,
  publishSharedPluginPublicShare,
  updateSharedPlugin,
} from '@/lib/plugins/shared-plugin-service';
import { prisma } from '@/lib/prisma';
import {
  automationReaderVersion,
  parseSharedAutomation,
} from '../automation-parser';
import {
  createSharedAutomation,
  getSharedAutomation,
  serializeAutomationError,
  updateSharedAutomation,
} from '../automation-service';

type Row = Record<string, unknown>;
interface Query {
  where: Row;
  data: Row;
  create: Row;
  update: Row;
}
const isRow = (value: unknown): value is Row =>
  typeof value === 'object' && value !== null;
const matches = (row: Row, where: Row): boolean =>
  Object.entries(where).every(([field, want]) =>
    isRow(want)
      ? !field.includes('_') || matches(row, want)
      : !(field in row) || row[field] === want,
  );
let lastId = 0;
const uuid = (n: number): string =>
  `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const stamped = (row: Row): Row => {
  lastId += 1;
  return {
    externalId: uuid(lastId),
    ownerType: 'USER',
    ownerUserId: 1,
    publicShare: null,
    revision: 1,
    createdAt: new Date(0),
    updatedAt: new Date(0),
    ...row,
    id: lastId,
  };
};
const table = (rows: Row[], view: (row: Row) => Row) => {
  const find = async ({ where }: Query) => {
    const row = rows.find((each) => matches(each, where));
    return row === undefined ? null : view(row);
  };
  const updateMany = async ({ where, data }: Query) => {
    const found = rows.filter((row) => matches(row, where));
    for (const row of found)
      Object.assign(row, data, { revision: Number(row.revision) + 1 });
    return { count: found.length };
  };
  return {
    findUnique: find,
    findFirst: find,
    create: async ({ data }: Query) => {
      const row = stamped(data);
      rows.push(row);
      return view(row);
    },
    updateMany,
    update: async (query: Query) => {
      await updateMany(query);
      return find(query);
    },
  };
};
const AUTHOR = { externalId: 'u-1', name: 'Author' };
const automations: Row[] = [];
const curated: Row[] = [];
const plugins: Row[] = [];
const jsonColumn = (value: unknown): unknown =>
  isRow(value) && 'type' in value ? value : null;
const TEAM = {
  externalId: uuid(7_000),
  name: 'Reviewers',
  organization: { externalId: uuid(3_000), name: 'Acme' },
};
Object.assign(prisma, {
  automation: table(automations, (row) => ({
    ...row,
    createdByUser: { ...AUTHOR, email: null },
    ownerUser: AUTHOR,
    ownerOrganizationTeam: null,
    ownerOrganization: null,
    savedFromAutomation: null,
    packageLink: null,
  })),
  curatedAutomation: table(curated, (row) => ({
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
    ...row,
    brands: [],
    packageLink: null,
  })),
  sharedPlugin: table(plugins, (row) => ({
    ...row,
    reviewedRef: jsonColumn(row.reviewedRef),
    ownerUser: AUTHOR,
    ownerOrganizationTeam: row.ownerType === 'TEAM' ? TEAM : null,
    ownerOrganization: null,
    createdByUser: { ...AUTHOR, publicProfile: null },
  })),
  sharedPluginPublicShare: {
    upsert: async ({ where, create, update }: Query) => {
      const row = plugins.find(({ id }) => id === where.sharedPluginId);
      if (row === undefined) throw new Error('No such plugin.');
      const share = isRow(row.publicShare)
        ? { ...row.publicShare, ...update }
        : stamped(create);
      share.pinnedReviewedRef = jsonColumn(share.pinnedReviewedRef);
      return (row.publicShare = share);
    },
  },
  automationRevision: { create: async () => ({}) },
  brand: { findMany: async () => [] },
  curatedAutomationPackageLink: { deleteMany: async () => ({}) },
  $executeRaw: async () => 0,
  $queryRaw: async () => [],
  $transaction: async (run: (tx: unknown) => Promise<unknown>) => run(prisma),
});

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

type Action = SharedAutomationDocument['action'];
type ChatAction = Extract<Action, { type: 'worktree_prompt' }>;
const document = (
  action: Action,
  extra: Partial<SharedAutomationDocument> = {},
): SharedAutomationDocument => ({
  version: 1,
  name: 'Review',
  description: 'Review the changes',
  trigger: { kind: 'cron', expression: '0 9 * * *', timezone: 'local' },
  action,
  hasRunCondition: false,
  ...extra,
});
const chat = (
  action: Partial<ChatAction> = {},
  extra: Partial<SharedAutomationDocument> = {},
): SharedAutomationDocument =>
  document(
    {
      type: 'worktree_prompt',
      target: { kind: 'workspace' },
      prompt: 'Review the changes',
      plugins: [],
      ...action,
    },
    extra,
  );
const pipeline = (pipelineId: string) =>
  ({ source: 'bundled', pipelineId }) as const;
const workflow = document({
  type: 'worktree_pipeline',
  target: { kind: 'workspace' },
  pipeline: pipeline('release-notes'),
  inputKeys: [],
});
const convertible = chat();
const changed = chat({ prompt: 'Review the changes twice' });
const hash = 'a'.repeat(64);
const withoutWorkflowForm: [string, SharedAutomationDocument][] = [
  ['a workflow', workflow],
  [
    'a capability package',
    chat(
      {},
      {
        version: 5,
        capabilityPackage: { version: 1, digest: `pp:v1:${'a'.repeat(43)}` },
      },
    ),
  ],
  [
    'pipeline dependencies',
    chat(
      {
        pipelineDependencies: [
          { key: 'triage', pipeline: pipeline('triage'), promptSpans: [] },
        ],
      },
      { version: 5 },
    ),
  ],
  [
    'a file reference',
    chat(
      {
        prompt: '@README.md review the changes',
        promptReferences: [
          {
            kind: 'file',
            textStart: 0,
            displayText: '@README.md',
            root: { kind: 'workspace' },
            relativePath: 'README.md',
          },
        ],
      },
      { version: 2 },
    ),
  ],
  ['a branch suggestion', chat({ existingBranch: 'main' })],
  [
    'a shared Agent',
    chat({
      modelConfig: {
        model: 'agent_model_shared@sonnet',
        agent: { remoteId: 'shared-agent', contentHash: hash },
      },
    }),
  ],
];

const KEEP = { keepPluginPins: true };
const share = (
  automation: unknown,
  pipelinePluginPins?: unknown,
  options: { keepPluginPins?: boolean } = KEEP,
) =>
  createSharedAutomation(
    user,
    JSON.stringify({ automation, shareScope: 'private', pipelinePluginPins }),
    'standard',
    options,
  );
const update = (id: string, automation: SharedAutomationDocument) =>
  updateSharedAutomation(
    user,
    id,
    JSON.stringify({ automation }),
    'standard',
    KEEP,
  );
const read = (id: string, reader?: 1 | 2) =>
  getSharedAutomation(user, id, 'standard', reader);
const failure = (write: Promise<unknown>): Promise<unknown> =>
  write.then(
    () => null,
    (error: unknown) => error,
  );
async function refusal(write: Promise<unknown>, status: number) {
  const response = serializeAutomationError(await failure(write));
  expect(response?.status).toBe(status);
  return JSON.stringify(await response?.json());
}

beforeEach(() => {
  for (const rows of [automations, curated, plugins]) rows.length = 0;
  mockGuardOn = false;
});

describe('a chat schedule that a current app would share as a workflow', () => {
  it('is accepted until the guard is on, then refused unless unchanged', async () => {
    const stored = await share(convertible);
    expect(stored.automation).toEqual(convertible);
    mockGuardOn = true;
    expect((await update(stored.id, convertible)).contentHash).toBe(
      stored.contentHash,
    );
    for (const write of [
      () => share(changed),
      () => update(stored.id, changed),
    ]) {
      expect(await refusal(write(), 409)).toContain(
        'CHAT_FORM_AUTOMATION_RETIRED',
      );
      expect(libraryWriteError(await failure(write()))).toMatchObject({
        code: 'failed_precondition',
      });
    }
    expect(automations).toMatchObject([{ contentHash: stored.contentHash }]);
    const moved = await update(stored.id, workflow);
    expect(moved.automation.action.type).toBe('worktree_pipeline');
  });

  it.each(withoutWorkflowForm)(
    'does not include one with %s',
    async (_label, automation) => {
      mockGuardOn = true;
      const detail = await share(automation);
      expect(detail.automation.action.type).toBe(automation.action.type);
      expect(automations).toHaveLength(1);
    },
  );

  it('is guarded the same way in the curated catalog', async () => {
    const create = (key: string, automation: SharedAutomationDocument) =>
      createCuratedAutomation({ key, automation, brands: [] }, 7);
    const edit = (change: Row, revision: number) =>
      updateCuratedAutomation('review', change, revision, 7);
    const created = await create('review', convertible);
    mockGuardOn = true;
    const refused = {
      status: 400,
      code: 'INVALID_AUTOMATION',
      issues: [{ path: 'automation.action.type', code: 'chat_form_retired' }],
    };
    await expect(create('second', convertible)).rejects.toMatchObject(refused);
    await create('release', workflow);
    expect(curated.map(({ key }) => key)).toEqual(['review', 'release']);

    const popular = await edit({ popular: true }, created.revision);
    expect(popular).toMatchObject({ popular: true, revision: 2 });
    const resent = await edit({ automation: convertible }, popular.revision);
    expect(resent.contentHash).toBe(created.contentHash);
    await expect(
      edit({ automation: changed }, resent.revision),
    ).rejects.toMatchObject(refused);
  });
});

const COMMIT = 'b'.repeat(40);
const GITHUB = {
  type: 'plugin',
  marketplace: { type: 'github', repo: 'acme/marketplace' },
  plugin_name: 'reviewer',
} as const;
const PINNED = { ...GITHUB, revision: COMMIT };
const OTHER = { ...GITHUB, plugin_name: 'linter' };
const SKILL = {
  type: 'skill',
  source: { type: 'github', repo: 'acme/skills' },
  skill_name: 'notes',
} as const;

it.each([
  ['automation', automationReaderVersion, 'X-Shared-Automation-Reader-Version'],
  ['plugin', pluginReaderVersion, SHARED_PLUGIN_READER_VERSION_HEADER],
] as const)(
  'reads a shared %s for the version a request names, 1 by default and 2 at most',
  (_what, readerVersion, header) => {
    const versions = ['', '0', '2x', 'x', '2', '99'].map((value) =>
      readerVersion(
        new Request('https://example.test', { headers: { [header]: value } }),
      ),
    );
    expect(versions).toEqual([1, 1, 1, 1, 2, 2]);
    expect(readerVersion(new Request('https://example.test'))).toBe(1);
  },
);

describe('the reviewed commit of a chat schedule’s plugin', () => {
  const unpinned = chat({ plugins: [GITHUB, SKILL] });
  const pinned = chat({ plugins: [PINNED, SKILL] });
  const withPlugins = (...refs: unknown[]) => ({
    automation: { action: { plugins: refs } },
  });

  it('is stored out of the hash, kept by an unchanged update, and served to reader 2 only', async () => {
    const created = await share(pinned);
    expect(created.contentHash).toBe(
      parseSharedAutomation(unpinned).contentHash,
    );
    await update(created.id, unpinned);
    for (const detail of [created, await read(created.id)])
      expect(detail).toEqual(expect.objectContaining({ automation: unpinned }));
    expect(await read(created.id, 2)).toMatchObject(withPlugins(PINNED, SKILL));
  });

  it('is never taken from the library tools, nor echoed when invalid', async () => {
    await share(pinned, undefined, {});
    expect(JSON.stringify(automations)).not.toContain(COMMIT);
    const invalid = chat({ plugins: [{ ...GITHUB, revision: 'not-a-sha' }] });
    const text = await refusal(share(invalid), 400);
    expect(text).toContain(
      'Automation plugins must all be shareable plugin refs.',
    );
    expect(text).not.toContain('not-a-sha');
  });
});

describe('the reviewed commits of a workflow’s plugins', () => {
  it('are stored beside the document and served to reader 2 until it changes', async () => {
    const created = await share(workflow, [PINNED]);
    expect(created.contentHash).toBe(
      parseSharedAutomation(workflow).contentHash,
    );
    expect(JSON.stringify(automations[0]?.rawAutomation)).not.toContain(COMMIT);
    await update(created.id, workflow);
    expect(await read(created.id, 2)).toMatchObject({
      automation: created.automation,
      pipelinePluginPins: [PINNED],
    });
    expect(await read(created.id)).not.toHaveProperty('pipelinePluginPins');

    await update(created.id, { ...workflow, name: 'Renamed' });
    expect(await read(created.id, 2)).not.toHaveProperty('pipelinePluginPins');
    const stale = { contentHash: 'c'.repeat(64), pins: [PINNED] };
    Object.assign(automations[0] ?? {}, { pipelinePluginPins: stale });
    expect(await read(created.id, 2)).not.toHaveProperty('pipelinePluginPins');
  });

  it.each([
    ['from the library tools', [PINNED], {}],
    ['when there are none', [], KEEP],
  ])('are not stored %s', async (_case, pins, options) => {
    await share(workflow, pins, options);
    expect(automations).toHaveLength(1);
    expect(automations[0]?.pipelinePluginPins).toBeUndefined();
  });

  it('are refused when invalid, without echoing them', async () => {
    for (const invalid of [
      [{ ...PINNED, revision: 'not-a-sha' }],
      [{ ...PINNED, marketplace: { type: 'url', url: 'https://not-a-sha' } }],
      [PINNED, PINNED],
      'not-a-sha',
    ]) {
      const text = await refusal(share(workflow, invalid), 400);
      expect(text).toContain(
        'Workflow plugin pins must all be GitHub plugin refs with a reviewed commit.',
      );
      expect(text).not.toContain('not-a-sha');
    }
    expect(await refusal(share(convertible, [PINNED]), 400)).toContain(
      'Only a workflow schedule carries workflow plugin pins.',
    );
  });
});

describe('the reviewed commit of a shared plugin', () => {
  const body = (ref: unknown) =>
    JSON.stringify({ ref, name: 'Reviewer', shareScope: 'private' });
  const create = async (ref: unknown = PINNED, options = KEEP) =>
    createSharedPlugin(user, body(ref), options);
  const detail = (id: string, reader?: 1 | 2, as = user) =>
    getSharedPluginDetail(as, id, reader);

  it('is kept beside the plugin and served to reader 2 only, on its page and public link', async () => {
    const { plugin } = await create();
    const id = plugin.externalId;
    expect(plugin.ref).toEqual(GITHUB);
    expect(plugins[0]).toMatchObject({ ref: GITHUB, reviewedRef: PINNED });
    const plain = await detail(id);
    expect(plain.ref).toEqual(GITHUB);
    expect(await detail(id, 1)).toEqual(plain);
    expect(await detail(id, 2)).toEqual({ ...plain, ref: PINNED });

    await publishSharedPluginPublicShare(user, id);
    const link = await getPublicPluginShare(id);
    expect(link?.ref).toEqual(GITHUB);
    expect(await getPublicPluginShare(id, 2)).toEqual({ ...link, ref: PINNED });
  });

  it('reaches a team’s current members and no one else', async () => {
    const { externalId } = (await create()).plugin;
    const stranger = { ...user, id: 2, externalId: 'u-2' };
    const hidden = { status: 404 };
    await expect(detail(externalId, 2, stranger)).rejects.toMatchObject(hidden);
    Object.assign(plugins[0] ?? {}, {
      ownerType: 'TEAM',
      ownerUserId: null,
      ownerOrganizationTeamId: 7,
      ownerOrganizationId: 3,
    });
    const left = { ...stranger, organizationIds: [3] };
    await expect(detail(externalId, 2, left)).rejects.toMatchObject(hidden);
    const member = { ...left, organizationTeamIds: [7] };
    expect(await detail(externalId, 2, member)).toMatchObject({
      shareScope: 'team',
      ref: PINNED,
    });
  });

  it('is never taken from the library tools, nor echoed when invalid', async () => {
    const { plugin } = await create(PINNED, { keepPluginPins: false });
    expect((await detail(plugin.externalId, 2)).ref).toEqual(GITHUB);
    plugins.length = 0;
    await expect(
      create({ ...GITHUB, revision: 'not-a-commit<script>' }),
    ).rejects.toMatchObject({
      status: 400,
      message: 'plugin ref is not portable/shareable',
    });
    expect(plugins).toEqual([]);
  });

  it('follows a new share, leaving the public link out of date until it is published again', async () => {
    const id = (await create()).plugin.externalId;
    await publishSharedPluginPublicShare(user, id);
    const later = { ...GITHUB, revision: 'c'.repeat(40) };
    expect(await create(later)).toMatchObject({
      created: false,
      plugin: { publicShare: { upToDate: false } },
    });
    await publishSharedPluginPublicShare(user, id);
    expect((await getPublicPluginShare(id, 2))?.ref).toEqual(later);
    await updateSharedPlugin(user, id, body(GITHUB), KEEP);
    expect((await detail(id, 2)).ref).toEqual(GITHUB);
  });

  it('is never paired with another plugin', async () => {
    const id = (await create()).plugin.externalId;
    await publishSharedPluginPublicShare(user, id);
    const pinnedRefKey = getShareablePluginRefKey(OTHER);
    Object.assign(plugins[0]?.publicShare ?? {}, {
      pinnedRef: OTHER,
      pinnedRefKey,
    });
    expect((await getPublicPluginShare(id, 2))?.ref).toEqual(OTHER);

    await updateSharedPlugin(user, id, body(OTHER));
    expect((await detail(id, 2)).ref).toEqual(OTHER);
    await publishSharedPluginPublicShare(user, id);
    expect((await getPublicPluginShare(id, 2))?.ref).toEqual(OTHER);
    await updateSharedPlugin(user, id, body(GITHUB));
    expect((await detail(id, 2)).ref).toEqual(PINNED);
  });
});
