const OWNER_ID = 7;
const USER_EXTERNAL_ID = '0b1c2d3e-4f5a-4b6c-8d7e-9f0a1b2c3d4e';
const SKILL_ID = '6a1f3b2c-8d4e-4f5a-9b6c-1d2e3f4a5b6c';
const COLLECTION_ID = '7b2a4c3d-9e5f-4a6b-8c7d-2e3f4a5b6c7d';
const TEMPLATE_ID = '8c3b5d4e-0f6a-4b7c-9d8e-3f4a5b6c7d8e';
const TEAM_ID = '4e5f6a7b-8c9d-4e0f-9a1b-2c3d4e5f6a7b';
const OTHER_TEAM_ID = '5f6a7b8c-9d0e-4f1a-8b2c-3d4e5f6a7b8c';
const ORGANIZATION_ID = '1a2b3c4d-5e6f-4a7b-8c9d-0e1f2a3b4c5d';
const GITHUB_TOKEN = `gh${'p'}_${'Q'.repeat(30)}`;
const NPM_TOKEN = `np${'m'}_${'Q'.repeat(36)}`;

type Answer = (args: Row) => unknown;
type Row = Record<string, unknown>;
const calls: string[] = [];
const events: unknown[] = [];
let answers: Record<string, Answer> = {};

jest.mock('server-only', () => ({}));
jest.mock('@/lib/prisma', () => {
  const answer = (key: string, args: Row): unknown => {
    calls.push(key);
    const found = answers[key];
    if (found === undefined) throw new Error(`unexpected ${key}`);
    return found(args);
  };
  const client: unknown = new Proxy(
    {},
    {
      get: (_client, model: string) => {
        if (model === '$transaction')
          return (work: (tx: unknown) => unknown) => work(client);
        if (model === '$executeRaw') return async () => 1;
        if (model === '$queryRaw') return async () => [];
        return new Proxy(
          {},
          {
            get: (_model, method: string) => async (args: Row) =>
              answer(`${model}.${method}`, args),
          },
        );
      },
    },
  );
  return { prisma: client };
});
jest.mock('@/lib/pipelines/pipeline-package-service', () => ({
  ...jest.requireActual('@/lib/pipelines/pipeline-package-service'),
  pinCapabilityPackageForPublicShare: async () => {
    calls.push('pinCapabilityPackageForPublicShare');
  },
}));
jest.mock('@/lib/shared-item-updates/notify-service', () => ({
  ...jest.requireActual('@/lib/shared-item-updates/notify-service'),
  scheduleSkillUpdateNotification: () => undefined,
  scheduleCollectionUpdateNotification: () => undefined,
  notifySharedItemUpdated: () => undefined,
}));
jest.mock('@/lib/share-analytics/share-analytics-service', () => ({
  recordShareEvent: async (event: unknown) => {
    events.push(event);
  },
}));
jest.mock('@/lib/observability/api-route', () => ({
  v1Route: (_name: string, handler: unknown) => handler,
  adminRoute: (_name: string, handler: unknown) => handler,
}));
jest.mock('@/lib/admin/route-support', () => ({
  requireAdminApi: async () => ({ ok: true, principal: {} }),
  parseAdminBody: async (request: Request) => ({
    ok: true,
    data: await request.json(),
  }),
}));
jest.mock('@/lib/cloud/cloud-service', () => ({
  ...jest.requireActual('@/lib/cloud/cloud-service'),
  createWorkspaceWithDisposition: async () => {
    calls.push('createWorkspaceWithDisposition');
    return { workspace: {}, inserted: false };
  },
}));
let mockSeeds: unknown[] | null = null;
jest.mock('@/lib/workspace-templates/admin/curated-blueprints', () => ({
  get CURATED_BLUEPRINTS(): unknown {
    return (
      mockSeeds ??
      jest.requireActual('@/lib/workspace-templates/admin/curated-blueprints')
        .CURATED_BLUEPRINTS
    );
  },
}));
jest.mock('@/lib/brand', () => ({
  requireBrandForRoute: async () => ({ namespace: 'canopy' }),
}));
jest.mock('@/lib/canopy-api-auth', () => ({
  ...jest.requireActual('@/lib/canopy-api-auth'),
  getCurrentCanopyApiUser: async () => ({ ok: true, user: mockUser }),
}));
jest.mock('@/lib/mcp-server/tools/library/common', () => ({
  ...jest.requireActual('@/lib/mcp-server/tools/library/common'),
  libraryApiUser: async () => mockUser,
}));
jest.mock('@/lib/mcp-server/tools/library/read-adapter', () => ({
  ...jest.requireActual('@/lib/mcp-server/tools/library/read-adapter'),
  readLibraryItem: async () => ({
    ok: true,
    item: { name: 'deploy-helper' },
    owner: { type: 'user', id: USER_EXTERNAL_ID, organizationId: null },
    creatorUserId: USER_EXTERNAL_ID,
  }),
}));
jest.mock('@/lib/mcp-server/organization-target', () => ({
  ...jest.requireActual('@/lib/mcp-server/organization-target'),
  organizationOwnerFilter: () => async () => null,
}));
const mockUser: CurrentCanopyApiUser = {
  apiKeyId: 1,
  apiKeySource: 'MANUAL',
  id: OWNER_ID,
  externalId: USER_EXTERNAL_ID,
  name: 'Owner',
  email: 'owner@example.com',
  image: null,
  role: 'DEVELOPER',
  status: 'ACTIVE',
  isAnonymous: false,
  isServiceAccount: false,
  organizationIds: [3],
  organizationTeamIds: [5, 6],
  personalOrganizationId: null,
  personalOrganizationExternalId: null,
  organizationExternalIds: [],
  organizationTeamExternalIds: [],
};

import { validateSharedCollectionDocument } from '@canopy/protocol/collections';
import { scanSharedSkillForSecrets } from '@canopy/protocol/skills';
import type { SharedWorkspaceTemplateDocument } from '@canopy/protocol/workspace-templates';
import { PATCH as curateBlueprint } from '@/app/api/admin/public-shares/blueprints/[externalId]/route';
import { POST as publishCollection } from '@/app/api/v1/[brandNamespace]/collections/[collectionId]/public-share/route';
import { POST as publishSkill } from '@/app/api/v1/[brandNamespace]/skills/[skillId]/public-share/route';
import type { CurrentCanopyApiUser } from '@/lib/canopy-api-auth';
import {
  toSharedCollectionSummary,
  type SkillCollectionRecord,
} from '@/lib/collections/collection-api';
import {
  hashRawCollection,
  parseCollectionPluginPins,
  parseSharedCollection,
  serializeCanonicalCollection,
} from '@/lib/collections/collection-parser';
import {
  getPublicCollectionShare,
  publishSharedCollectionPublicShare,
  revokeSharedCollectionPublicShare,
  updateSharedCollection,
} from '@/lib/collections/collection-service';
import { accountPublicArtifactSet } from '@/lib/mcp-server/tools/account/artifacts';
import { libraryShareSet } from '@/lib/mcp-server/tools/library/library-share-set';
import type { ServerAuthorizedToolContext } from '@/lib/mcp-server/types';
import { serializeProfileArtifactError } from '@/lib/profile/profile-artifact-errors';
import {
  publishProfileArtifact,
  unpublishProfileArtifact,
} from '@/lib/profile/profile-artifact-service';
import { CURATED_BLUEPRINTS } from '@/lib/workspace-templates/admin/curated-blueprints';
import { seedCuratedBlueprints } from '@/lib/workspace-templates/admin/seed-curated-blueprints';
import { hashWorkspaceTemplateDocument } from '@/lib/workspace-templates/workspace-template-core';
import {
  createWorkspaceTemplateShare,
  publishWorkspaceTemplateShareForSource,
  republishWorkspaceTemplateShare,
  revokeWorkspaceTemplateShare,
  seedCuratedBlueprintWorkspace,
  serializeWorkspaceTemplateError,
} from '@/lib/workspace-templates/workspace-template-service';
import { Prisma } from '../../../../generated/client';
import { hashRawSkill } from '../skill-parser';
import { revokeSkillPublicShare } from '../skill-service';

const user = mockUser;
const askAsAgent = (
  tool: { handler: (...args: never[]) => Promise<unknown> },
  request: object,
): Promise<unknown> =>
  Reflect.apply(tool.handler, tool, [request, { user: mockUser }]);

const skillText = (body: string, name = 'deploy-helper') =>
  `---\nname: ${name}\ndescription: Deploys.\n---\n${body}\n`;
const SECRET = skillText(`Use ${GITHUB_TOKEN} to deploy.`);
const CLEAN = skillText('Deploy.');
const PLACEHOLDERS = skillText(
  'Set api_key: ${{ secrets.API_KEY }} and npm_config_registry, then run npm publish.',
);
const ownedByUser = {
  ownerType: 'USER',
  ownerUserId: OWNER_ID,
  createdByUserId: OWNER_ID,
  ownerOrganizationId: null,
  ownerOrganizationTeamId: null,
  ownerOrganization: null,
  ownerOrganizationTeam: null,
  packageLink: null,
  publicShare: null,
};
const skillRow = (rawSkill: string, name = 'deploy-helper') => ({
  id: 1,
  externalId: SKILL_ID,
  ...ownedByUser,
  name,
  description: 'Deploys.',
  rawSkill,
  contentHash: hashRawSkill(rawSkill),
});
const at = new Date('2026-12-13T00:00:00Z');
const shareRow = {
  id: 9,
  externalId: '9d4c6e5f-1a7b-4c8d-8e9f-4a5b6c7d8e9f',
  pinnedContentHash: 'hash',
  createdAt: at,
  updatedAt: at,
};
const collectionRow = {
  id: 3,
  externalId: COLLECTION_ID,
  ...ownedByUser,
  name: 'Kit',
  description: '',
  rawCollection: '{}',
  skillCount: 0,
  pluginCount: 0,
  customSkillCount: 0,
  customSkillLinks: [{ customSkill: { id: 11 } }, { customSkill: { id: 12 } }],
};
const template = (
  rawSkill: string,
  name = 'deploy-helper',
): SharedWorkspaceTemplateDocument => ({
  version: 2,
  name: 'Ops',
  description: 'Ops kit',
  instructions: '',
  plugins: [],
  customSkills: [{ clientKey: 'k1', name, rawSkill }],
  starterPrompts: [],
});

function setSkill(rawSkill: string, name?: string): void {
  const found = () => skillRow(rawSkill, name);
  answers = {
    'customSkill.findUnique': found,
    'customSkill.findFirst': found,
    'customSkillPublicShare.upsert': () => shareRow,
    'profilePublishedArtifact.count': () => 0,
    'profilePublishedArtifact.upsert': () => ({ id: 1 }),
  };
}
function setCollection(rawSkill: string, name?: string): void {
  answers = {
    'skillCollection.findUnique': () => collectionRow,
    'customSkill.findUnique': ({ where }) =>
      Reflect.get(Object(where), 'id') === 11
        ? skillRow(CLEAN, 'clean-helper')
        : skillRow(rawSkill, name),
    'skillCollectionPublicShare.upsert': () => shareRow,
  };
}
function setTemplate(
  stored?: SharedWorkspaceTemplateDocument,
  audience = 'PUBLIC',
): void {
  const share = {
    id: 31,
    externalId: TEMPLATE_ID,
    pinnedContentHash: 'hash',
  };
  answers = {
    'workspaceTemplateShare.create': () => share,
    'workspaceTemplateShare.upsert': () => share,
    'workspaceTemplateShare.updateMany': () => ({ count: 1 }),
    'workspaceTemplateShare.findFirst': () =>
      stored === undefined
        ? null
        : {
            ...share,
            curated: false,
            pinnedDocument: stored,
            pinnedContentHash: hashWorkspaceTemplateDocument(stored),
            audience,
            createdByUserId: OWNER_ID,
            createdByUser: { isServiceAccount: true },
            ownerOrganizationTeamId: audience === 'TEAM' ? 5 : null,
            ownerOrganizationId: audience === 'ORGANIZATION' ? 3 : null,
          },
    'cloudWorkspace.findFirst': () => ({
      sharedTemplateExternalId: stored === undefined ? null : TEMPLATE_ID,
    }),
    'cloudWorkspace.update': () => ({}),
    'cloudWorkspace.updateMany': () => ({ count: 1 }),
    'workspaceTemplateSharePackageLink.deleteMany': () => ({ count: 0 }),
    'organization.findFirst': () => ({ id: 3 }),
    'organizationTeam.findFirst': ({ where }) =>
      [
        { id: 5, externalId: TEAM_ID, organizationId: 3 },
        { id: 6, externalId: OTHER_TEAM_ID, organizationId: 3 },
      ].find((team) =>
        [team.id, team.externalId].some((key) =>
          Object.values(Object(where)).includes(key),
        ),
      ) ?? null,
    'user.upsert': () => ({ id: 99 }),
  };
}
function setCurated(document: SharedWorkspaceTemplateDocument): void {
  setTemplate(document);
  const found = answers['workspaceTemplateShare.findFirst'];
  answers['workspaceTemplateShare.findFirst'] = (args) => ({
    ...Object(found?.(args)),
    curated: true,
  });
}

const PUBLIC_WRITES = [
  'customSkillPublicShare.upsert',
  'skillCollectionPublicShare.upsert',
  'profilePublishedArtifact.upsert',
  'pinCapabilityPackageForPublicShare',
  'workspaceTemplateShare.create',
  'workspaceTemplateShare.upsert',
  'workspaceTemplateShare.updateMany',
  'createWorkspaceWithDisposition',
  'user.upsert',
];
const published = () => calls.filter((call) => PUBLIC_WRITES.includes(call));

type Refusal = { status: number; body: Record<string, unknown> } | null;
async function answered(response: Response): Promise<Refusal> {
  return response.ok
    ? null
    : { status: response.status, body: await response.json() };
}
async function run(
  work: Promise<unknown>,
  serialize: (error: unknown) => Response | null | undefined,
): Promise<Refusal> {
  try {
    await work;
    return null;
  } catch (error) {
    const response = serialize(error);
    if (!response) throw error;
    return answered(response);
  }
}
const templates = (work: Promise<unknown>) =>
  run(work, serializeWorkspaceTemplateError);
const post = () => new Request('https://example.test/', { method: 'POST' });
const curate = (curated: boolean) =>
  curateBlueprint(
    new Request('https://example.test/', {
      method: 'PATCH',
      body: JSON.stringify({ curated }),
    }),
    { params: Promise.resolve({ externalId: TEMPLATE_ID }) },
  ).then(answered);

let logged: string[] = [];
beforeEach(() => {
  calls.length = 0;
  events.length = 0;
  answers = {};
  logged = [];
  mockSeeds = null;
  for (const level of ['log', 'info', 'warn', 'error', 'debug'] as const)
    jest.spyOn(console, level).mockImplementation((...args: unknown[]) => {
      logged.push(...args.map((arg) => JSON.stringify(arg) ?? String(arg)));
    });
});
afterEach(() => {
  jest.restoreAllMocks();
  const recorded = JSON.stringify([logged, events]);
  expect(recorded).not.toContain(GITHUB_TOKEN);
  expect(recorded).not.toContain(NPM_TOKEN);
});

describe.each<[string, (raw: string, name?: string) => Promise<Refusal>]>([
  [
    'a skill’s public link',
    async (raw, name) => {
      setSkill(raw, name);
      return answered(
        await publishSkill(post(), {
          params: Promise.resolve({
            brandNamespace: 'canopy',
            skillId: SKILL_ID,
          }),
        }),
      );
    },
  ],
  [
    'the public link of a collection with the skill',
    async (raw, name) => {
      setCollection(raw, name);
      return answered(
        await publishCollection(post(), {
          params: Promise.resolve({
            brandNamespace: 'canopy',
            collectionId: COLLECTION_ID,
          }),
        }),
      );
    },
  ],
  [
    'a skill on the profile',
    (raw, name) => {
      setSkill(raw, name);
      return run(
        publishProfileArtifact(OWNER_ID, 'skills', SKILL_ID),
        serializeProfileArtifactError,
      );
    },
  ],
  [
    'a new template',
    (raw, name) => {
      setTemplate();
      return templates(createWorkspaceTemplateShare(user, template(raw, name)));
    },
  ],
  [
    'a workspace as a template',
    (raw, name) => {
      setTemplate();
      return templates(
        publishWorkspaceTemplateShareForSource(user, 41, template(raw, name)),
      );
    },
  ],
  [
    'new text of a workspace’s template',
    (raw, name) => {
      setTemplate(template(CLEAN));
      return templates(
        publishWorkspaceTemplateShareForSource(user, 41, template(raw, name)),
      );
    },
  ],
  [
    'new text of a template',
    (raw, name) => {
      setTemplate(template(CLEAN));
      return templates(
        republishWorkspaceTemplateShare(user, TEMPLATE_ID, template(raw, name)),
      );
    },
  ],
  [
    'a template staff curate',
    (raw, name) => {
      setCurated(template(raw, name));
      return curate(true);
    },
  ],
  [
    'a curated template seed',
    (raw, name) => {
      const document = template(raw, name);
      setCurated(document);
      mockSeeds = [{ externalId: TEMPLATE_ID, document }];
      return templates(seedCuratedBlueprints());
    },
  ],
])('publishing %s', (_place, publish) => {
  it.each([
    ['a GitHub token', GITHUB_TOKEN, 'github_token'],
    ['an npm token', NPM_TOKEN, 'npm_token'],
  ])(
    'refuses text holding %s, naming the skill, file and rule only',
    async (_name, secret, rule) => {
      const refusal = await publish(skillText(`Use ${secret}.`));
      expect(refusal).toEqual({
        status: 422,
        body: {
          code: 'collection_skill_secret_detected',
          error: expect.any(String),
          skillName: 'deploy-helper',
          file: 'SKILL.md',
          rule,
        },
      });
      expect(JSON.stringify(refusal)).not.toContain(secret);
      expect(published()).toEqual([]);
      expect(events).toEqual([]);
    },
  );

  it('refuses a secret in the skill’s name without showing it, and asks for a new name', async () => {
    const name = `deploy ${GITHUB_TOKEN}`;
    const refusal = await publish(skillText('Deploy.', name), name);
    expect(refusal).toMatchObject({
      status: 422,
      body: {
        skillName: '[redacted name]',
        error: expect.stringMatching(/Rename (the skill|it), then/),
      },
    });
    expect(JSON.stringify(refusal)).not.toContain(GITHUB_TOKEN);
    expect(published()).toEqual([]);
  });

  it('publishes text that only names secrets', async () => {
    expect(await publish(PLACEHOLDERS)).toBeNull();
    expect(published()).not.toEqual([]);
  });
});

it('installs a curated template only without a secret in it', async () => {
  const install = (document: SharedWorkspaceTemplateDocument) => {
    setCurated(document);
    return templates(
      seedCuratedBlueprintWorkspace(
        { id: OWNER_ID },
        TEMPLATE_ID,
        hashWorkspaceTemplateDocument(document),
      ),
    );
  };
  const name = `deploy ${GITHUB_TOKEN}`;
  for (const bad of [template(SECRET), template(CLEAN, name)]) {
    const refusal = await install(bad);
    expect(refusal?.status).toBe(422);
    expect(JSON.stringify(refusal)).not.toContain(GITHUB_TOKEN);
  }
  expect(published()).toEqual([]);
  expect(await install(template(PLACEHOLDERS))).toBeNull();
  expect(published()).toEqual(['createWorkspaceWithDisposition']);
});

it.each([
  [
    'a skill link',
    setSkill,
    () =>
      askAsAgent(libraryShareSet, {
        kind: 'skill',
        id: SKILL_ID,
        published: true,
      }),
  ],
  [
    'a collection link',
    setCollection,
    () =>
      askAsAgent(libraryShareSet, {
        kind: 'collection',
        id: COLLECTION_ID,
        published: true,
      }),
  ],
  [
    'a profile skill',
    setSkill,
    () =>
      askAsAgent(accountPublicArtifactSet, {
        kind: 'skills',
        id: SKILL_ID,
        published: true,
      }),
  ],
])(
  'tells an agent that publishes %s why it was refused, without the secret',
  async (_name, arrange, publish) => {
    arrange(SECRET);
    const text = JSON.stringify(await publish());
    expect(text).toContain('invalid_argument');
    expect(text).toContain('collection_skill_secret_detected');
    expect(text).not.toContain(GITHUB_TOKEN);
    expect(published()).toEqual([]);
  },
);

describe('a template already shared with a secret in it', () => {
  const document = template(SECRET);
  const team = { audience: 'TEAM' as const, teamId: TEAM_ID };
  const republish = (
    options?: Parameters<typeof republishWorkspaceTemplateShare>[3],
  ) =>
    templates(
      republishWorkspaceTemplateShare(user, TEMPLATE_ID, document, options),
    );

  it.each([
    ['from a team to the public', 'TEAM', { audience: 'PUBLIC' as const }],
    [
      'from a team to its organization',
      'TEAM',
      { audience: 'ORGANIZATION' as const, organizationId: ORGANIZATION_ID },
    ],
    [
      'from a team to another team',
      'TEAM',
      { audience: 'TEAM' as const, teamId: OTHER_TEAM_ID },
    ],
  ])('is not opened %s', async (_name, audience, options) => {
    setTemplate(document, audience);
    expect(await republish(options)).toMatchObject({ status: 422 });
    expect(published()).toEqual([]);
  });

  it('moves from its organization only to a team known to be in it', async () => {
    setTemplate(document, 'ORGANIZATION');
    const teams = answers['organizationTeam.findFirst'];
    answers['organizationTeam.findFirst'] = (args) =>
      'id' in Object(args.where) ? null : teams?.(args);
    expect(await republish(team)).toMatchObject({ status: 422 });
    expect(published()).toEqual([]);
    setTemplate(document, 'ORGANIZATION');
    expect(await republish(team)).toBeNull();
    expect(published()).toEqual(['workspaceTemplateShare.updateMany']);
  });

  it('can be shared again unchanged or narrowed', async () => {
    setTemplate(document);
    expect(await republish()).toBeNull();
    await publishWorkspaceTemplateShareForSource(user, 41, document);
    expect(await republish(team)).toBeNull();
  });
});

it.each<[string, string, () => Promise<unknown>]>([
  [
    'a skill link',
    'customSkillPublicShare.deleteMany',
    () => revokeSkillPublicShare(user, SKILL_ID),
  ],
  [
    'a skill link, for an agent',
    'customSkillPublicShare.deleteMany',
    () =>
      askAsAgent(libraryShareSet, {
        kind: 'skill',
        id: SKILL_ID,
        published: false,
      }),
  ],
  [
    'a collection link',
    'skillCollectionPublicShare.deleteMany',
    () => revokeSharedCollectionPublicShare(user, COLLECTION_ID),
  ],
  [
    'a profile skill',
    'profilePublishedArtifact.deleteMany',
    () => unpublishProfileArtifact(OWNER_ID, 'skills', SKILL_ID),
  ],
  [
    'a template',
    'workspaceTemplateShare.updateMany',
    () => revokeWorkspaceTemplateShare(user, TEMPLATE_ID),
  ],
  [
    'a curated template',
    'workspaceTemplateShare.updateMany',
    async () => expect(await curate(false)).toBeNull(),
  ],
])('withdraws %s that holds a secret', async (_name, write, withdraw) => {
  setTemplate(template(SECRET));
  Object.assign(answers, {
    'customSkill.findUnique': () => ({
      ...skillRow(SECRET),
      publicShare: { id: 9 },
    }),
    'skillCollection.findUnique': () => collectionRow,
    [write]: () => ({ count: 1 }),
  });
  await withdraw();
  expect(calls).toContain(write);
});

it('ships curated templates that pass the secret check', () => {
  const skills = CURATED_BLUEPRINTS.flatMap(
    ({ document }) => document.customSkills,
  );
  expect(CURATED_BLUEPRINTS).not.toEqual([]);
  for (const { name, rawSkill } of skills)
    expect(
      scanSharedSkillForSecrets({
        skillName: name,
        files: [{ path: 'SKILL.md', text: rawSkill }],
      }),
    ).toBeNull();
});

describe('reviewed plugin versions of a shared collection', () => {
  const member = {
    type: 'claude_plugin' as const,
    marketplace: { type: 'github' as const, repo: 'acme/pin-tools' },
    plugin_name: 'pinplug',
  };
  const pin = { ...member, revision: 'a'.repeat(40) };
  const otherPin = { ...member, revision: 'b'.repeat(40) };
  const rawOf = (description: string) =>
    serializeCanonicalCollection(
      validateSharedCollectionDocument({
        version: 1,
        name: 'Kit',
        description,
        items: [member],
      }),
    );
  const raw = rawOf('');
  const contentHash = hashRawCollection(raw);
  const reviewed = { contentHash, pins: [pin] };
  const row = (reviewedPins: unknown) => ({
    ...collectionRow,
    rawCollection: raw,
    pluginCount: 1,
    customSkillLinks: [],
    reviewedPins,
    createdByUser: { externalId: USER_EXTERNAL_ID, name: 'Owner' },
    createdAt: at,
    updatedAt: at,
  });

  it('keeps versions only of listed plugins, and refuses a bad one without echoing it', () => {
    const { items } = parseSharedCollection(raw).document;
    expect(parseCollectionPluginPins(undefined, items)).toEqual([]);
    expect(
      parseCollectionPluginPins(
        [pin, { ...pin, plugin_name: 'stranger' }],
        items,
      ),
    ).toEqual([pin]);
    for (const bad of [pin, [{ ...member, revision: '<b>bad</b>' }]])
      expect(() => parseCollectionPluginPins(bad, items)).toThrow(
        /^pluginPins must be pinned plugin refs$/,
      );
  });

  it.each([
    ['the text it reviewed', raw, [pin], true, { contentHash, pins: [pin] }],
    [
      'changed text',
      rawOf('changed'),
      [pin],
      true,
      { contentHash: hashRawCollection(rawOf('changed')), pins: [pin] },
    ],
    ['no versions', raw, undefined, true, Prisma.DbNull],
    ['a client that cannot review', raw, [pin], false, undefined],
  ])(
    'stores versions with %s',
    async (_name, rawCollection, pluginPins, keepPluginPins, stored) => {
      const updates: unknown[] = [];
      answers = {
        'skillCollection.findUnique': () => row(null),
        'skillCollection.updateMany': ({ data }) => {
          updates.push(data);
          return { count: 1 };
        },
        'skillCollectionCustomSkill.deleteMany': () => ({ count: 0 }),
        'skillCollectionRevision.create': () => ({}),
        'skillCollectionPackageLink.deleteMany': () => ({ count: 0 }),
      };
      await updateSharedCollection(
        user,
        COLLECTION_ID,
        JSON.stringify({ rawCollection, pluginPins }),
        'standard',
        keepPluginPins ? { keepPluginPins } : undefined,
      );
      expect(updates).toHaveLength(1);
      expect(Reflect.get(Object(updates[0]), 'reviewedPins')).toEqual(stored);
    },
  );

  it.each([
    ['the same versions', reviewed, true],
    ['another version', { contentHash, pins: [otherPin] }, false],
    ['no versions', null, false],
  ])(
    'shows a public link with %s as up to date: %s',
    (_name, pinnedReviewedPins, upToDate) => {
      expect(
        Reflect.apply(toSharedCollectionSummary, undefined, [
          {
            ...row(reviewed),
            publicShare: {
              ...shareRow,
              pinnedContentHash: contentHash,
              pinnedReviewedPins,
            },
          },
          user,
        ]).publicShare?.upToDate,
      ).toBe(upToDate);
    },
  );

  it('publishes versions only for the text they were reviewed for, and shows them only to readers that know them', async () => {
    let share: Row = {};
    answers = {
      'skillCollection.findUnique': () => row(reviewed),
      'skillCollectionPublicShare.upsert': ({ update }) => {
        share = Object(update);
        return { ...shareRow, ...share };
      },
      'skillCollection.findFirst': () => ({
        externalId: COLLECTION_ID,
        publicShare: {
          pinnedSkillCount: 0,
          pinnedCustomSkillCount: 0,
          pinnedCustomSkills: [],
          ...share,
          pinnedRawCollection: raw,
          pinnedPluginCount: 1,
          updatedAt: at,
          packageLink: null,
          publishedByUser: null,
        },
      }),
    };
    await publishSharedCollectionPublicShare(user, COLLECTION_ID);
    expect(share).toMatchObject({
      pinnedContentHash: contentHash,
      pinnedReviewedPins: reviewed,
    });
    const older = await getPublicCollectionShare(COLLECTION_ID);
    const newer = await getPublicCollectionShare(COLLECTION_ID, {
      pluginReaderVersion: 2,
    });
    expect(JSON.stringify(older)).not.toContain(pin.revision);
    expect(newer?.collection.items).toEqual([pin]);
    expect({ ...newer, collection: older?.collection }).toEqual(older);

    for (const stale of [
      { contentHash: 'other', pins: [pin] },
      { contentHash, pins: [pin, otherPin] },
    ]) {
      answers['skillCollection.findUnique'] = () => row(stale);
      await publishSharedCollectionPublicShare(user, COLLECTION_ID);
      expect(JSON.stringify(share)).not.toContain(pin.revision);
    }
  });
});
