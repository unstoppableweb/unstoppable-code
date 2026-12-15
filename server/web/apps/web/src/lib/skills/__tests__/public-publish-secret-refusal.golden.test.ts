/**
 * CAN-7325: publishing makes stored text public, and that text may predate
 * the secret check (CAN-7226), so every publish path refuses a skill whose
 * stored text or name looks like it holds a secret: the skill public link
 * (v1 route and the MCP share tool), the collection public link (v1 route
 * and the MCP share tool), the profile skill artifact (account route and the
 * MCP artifact tool), and template create, publish for source and republish.
 * The refusal is the same 422 as a share: the skill, file and rule, never
 * the matched text. Revoking and unpublishing are never blocked, and a
 * template republished with the same text to the same or a narrower
 * audience isn't refused, so a stored share can always be taken down.
 *
 * CAN-7366: staff curation features a public template, and the curated
 * seed writes one straight to the database, so both refuse a secret the
 * same way, before any write; uncurating is never blocked. Installing a
 * curated template refuses one too.
 */
const OWNER_ID = 7;
const USER_EXTERNAL_ID = '0b1c2d3e-4f5a-4b6c-8d7e-9f0a1b2c3d4e';
const SKILL_ID = '6a1f3b2c-8d4e-4f5a-9b6c-1d2e3f4a5b6c';
const COLLECTION_ID = '7b2a4c3d-9e5f-4a6b-8c7d-2e3f4a5b6c7d';
const TEMPLATE_ID = '8c3b5d4e-0f6a-4b7c-9d8e-3f4a5b6c7d8e';
const TEAM_ID = '4e5f6a7b-8c9d-4e0f-9a1b-2c3d4e5f6a7b';
const OTHER_TEAM_ID = '5f6a7b8c-9d0e-4f1a-8b2c-3d4e5f6a7b8c';
const ORGANIZATION_ID = '1a2b3c4d-5e6f-4a7b-8c9d-0e1f2a3b4c5d';
// Both teams belong to organization 3, which the owner is a member of.
const TEAMS = [
  { id: 5, externalId: TEAM_ID, organizationId: 3 },
  { id: 6, externalId: OTHER_TEAM_ID, organizationId: 3 },
];
// Built at runtime so no secret-shaped literal is committed.
const SENTINEL = `gh${'p'}_${'Q'.repeat(30)}`;

type Answer = (args: unknown) => unknown;
const db = {
  calls: [] as string[],
  answers: {} as Record<string, Answer>,
  // Hides a team from a lookup by its row id, as if its organization can't be read.
  hideTeamById: false,
};
const events: unknown[] = [];

jest.mock('server-only', () => ({}));
jest.mock('@/lib/prisma', () => {
  // Records every call; only the calls a case sets up answer.
  const model = (name: string): unknown =>
    new Proxy(
      {},
      {
        get: (_target, method: string) => (args: unknown) => {
          const key = `${name}.${method}`;
          db.calls.push(key);
          const answer = db.answers[key];
          if (answer === undefined)
            return Promise.reject(new Error(`unexpected ${key}`));
          return Promise.resolve(answer(args));
        },
      },
    );
  const client: Record<string, unknown> = new Proxy(
    {},
    {
      get: (_target, key: string) => {
        if (key === '$transaction')
          return (work: (tx: unknown) => Promise<unknown>) => {
            db.calls.push('$transaction');
            return work(client);
          };
        if (key === '$executeRaw' || key === '$queryRaw')
          return () => {
            db.calls.push(key);
            return Promise.resolve(key === '$queryRaw' ? [] : 1);
          };
        return model(key);
      },
    },
  );
  return { prisma: client };
});
jest.mock('@/lib/pipelines/pipeline-package-service', () => ({
  ...jest.requireActual('@/lib/pipelines/pipeline-package-service'),
  pinCapabilityPackageForPublicShare: () => {
    db.calls.push('pinCapabilityPackageForPublicShare');
    return Promise.resolve();
  },
}));
jest.mock('@/lib/shared-item-updates/notify-service', () => ({
  ...jest.requireActual('@/lib/shared-item-updates/notify-service'),
  scheduleSkillUpdateNotification: () => undefined,
  scheduleCollectionUpdateNotification: () => undefined,
  notifySharedItemUpdated: () => undefined,
}));
jest.mock('@/lib/share-analytics/share-analytics-service', () => ({
  recordShareEvent: (event: unknown) => {
    events.push(event);
    return Promise.resolve();
  },
}));
jest.mock('@/lib/observability/api-route', () => ({
  v1Route: (_name: string, handler: unknown) => handler,
  adminRoute: (_name: string, handler: unknown) => handler,
}));
jest.mock('@/lib/admin/route-support', () => ({
  requireAdminApi: () => Promise.resolve({ ok: true, principal: {} }),
  parseAdminBody: async (
    request: Request,
    schema: {
      safeParse: (value: unknown) => { success: boolean; data?: unknown };
    },
  ) => {
    const parsed = schema.safeParse(await request.json());
    return parsed.success
      ? { ok: true, data: parsed.data }
      : { ok: false, response: Response.json({}, { status: 400 }) };
  },
}));
jest.mock('@/lib/cloud/cloud-service', () => ({
  ...jest.requireActual('@/lib/cloud/cloud-service'),
  createWorkspaceWithDisposition: () => {
    db.calls.push('createWorkspaceWithDisposition');
    return Promise.resolve({ workspace: {}, inserted: false });
  },
}));
// The curated seeds, or the shipped ones when a case sets none.
let mockCuratedSeeds: unknown[] | null = null;
jest.mock('@/lib/workspace-templates/admin/curated-blueprints', () => ({
  get CURATED_BLUEPRINTS(): unknown {
    return (
      mockCuratedSeeds ??
      jest.requireActual('@/lib/workspace-templates/admin/curated-blueprints')
        .CURATED_BLUEPRINTS
    );
  },
}));
jest.mock('@/lib/brand', () => ({
  requireBrandForRoute: () => Promise.resolve({ namespace: 'canopy' }),
}));
jest.mock('@/lib/canopy-api-auth', () => ({
  ...jest.requireActual('@/lib/canopy-api-auth'),
  getCurrentCanopyApiUser: () =>
    Promise.resolve({ ok: true, user: mockUser() }),
}));
jest.mock('@/lib/mcp-server/tools/library/common', () => ({
  ...jest.requireActual('@/lib/mcp-server/tools/library/common'),
  libraryApiUser: () => Promise.resolve(mockUser()),
}));
jest.mock('@/lib/mcp-server/tools/library/read-adapter', () => ({
  ...jest.requireActual('@/lib/mcp-server/tools/library/read-adapter'),
  readLibraryItem: () =>
    Promise.resolve({
      ok: true,
      item: { name: 'deploy-helper' },
      owner: { type: 'user', id: USER_EXTERNAL_ID, organizationId: null },
      creatorUserId: USER_EXTERNAL_ID,
    }),
}));
jest.mock('@/lib/mcp-server/organization-target', () => ({
  ...jest.requireActual('@/lib/mcp-server/organization-target'),
  organizationOwnerFilter: () => () => Promise.resolve(null),
}));

function mockUser(): Record<string, unknown> {
  return {
    apiKeyId: 1,
    apiKeySource: 'USER',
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
  };
}

import type { CurrentCanopyApiUser } from '@/lib/canopy-api-auth';
import type { ServerAuthorizedToolContext } from '@/lib/mcp-server/types';
import type { SharedWorkspaceTemplateDocument } from '@canopy/protocol/workspace-templates';
import { libraryShareSet } from '@/lib/mcp-server/tools/library/library-share-set';
import { accountPublicArtifactSet } from '@/lib/mcp-server/tools/account/artifacts';
import { revokeSkillPublicShare } from '../skill-service';
import { hashRawSkill } from '../skill-parser';
import {
  publishSharedCollectionPublicShare,
  revokeSharedCollectionPublicShare,
} from '@/lib/collections/collection-service';
import {
  publishProfileArtifact,
  unpublishProfileArtifact,
} from '@/lib/profile/profile-artifact-service';
import { serializeProfileArtifactError } from '@/lib/profile/profile-artifact-errors';
import {
  createWorkspaceTemplateShare,
  publishWorkspaceTemplateShareForSource,
  republishWorkspaceTemplateShare,
  revokeWorkspaceTemplateShare,
  seedCuratedBlueprintWorkspace,
  serializeWorkspaceTemplateError,
} from '@/lib/workspace-templates/workspace-template-service';
import { seedCuratedBlueprints } from '@/lib/workspace-templates/admin/seed-curated-blueprints';
import { CURATED_BLUEPRINTS } from '@/lib/workspace-templates/admin/curated-blueprints';
import { scanSharedSkillForSecrets } from '@canopy/protocol/skills';
import { PATCH as adminCurateBlueprint } from '@/app/api/admin/public-shares/blueprints/[externalId]/route';
import { hashWorkspaceTemplateDocument } from '@/lib/workspace-templates/workspace-template-core';
import { POST as v1PublishSkill } from '@/app/api/v1/[brandNamespace]/skills/[skillId]/public-share/route';
import { POST as v1PublishCollection } from '@/app/api/v1/[brandNamespace]/collections/[collectionId]/public-share/route';
import {
  getPublicCollectionShare,
  updateSharedCollection,
} from '@/lib/collections/collection-service';
import {
  collectionPluginPins,
  hashRawCollection,
  parseCollectionPluginPins,
  parseSharedCollection,
  sameCollectionPluginPins,
  serializeCanonicalCollection,
  storedCollectionPluginPins,
} from '@/lib/collections/collection-parser';
import { validateSharedCollectionDocument } from '@canopy/protocol/collections';
import {
  toSharedCollectionSummary,
  type SkillCollectionRecord,
} from '@/lib/collections/collection-api';
import { Prisma } from '../../../../generated/client';

const user = mockUser() as unknown as CurrentCanopyApiUser;
const context = {
  user: { id: OWNER_ID, externalId: USER_EXTERNAL_ID },
} as unknown as ServerAuthorizedToolContext;

const SECRET_SKILL = `---\nname: deploy-helper\ndescription: Deploys.\n---\nUse ${SENTINEL} to deploy.\n`;
const PLACEHOLDER_SKILL =
  '---\nname: deploy-helper\ndescription: Deploys.\n---\nSet api_key: ${{ secrets.API_KEY }}\n';
const CLEAN_SKILL =
  '---\nname: deploy-helper\ndescription: Deploys.\n---\nDeploy.\n';
const SECRET_NAME = `deploy ${SENTINEL}`;
const EXPECTED = {
  code: 'collection_skill_secret_detected',
  skillName: 'deploy-helper',
  file: 'SKILL.md',
  rule: 'github_token',
};
const EXPECTED_KEYS = ['code', 'error', 'file', 'rule', 'skillName'];

function skillRow(rawSkill: string, name = 'deploy-helper') {
  return {
    id: 1,
    externalId: SKILL_ID,
    ownerType: 'USER',
    ownerUserId: OWNER_ID,
    createdByUserId: OWNER_ID,
    ownerOrganizationId: null,
    ownerOrganizationTeamId: null,
    ownerOrganization: null,
    ownerOrganizationTeam: null,
    name,
    description: 'Deploys.',
    rawSkill,
    contentHash: hashRawSkill(rawSkill),
    packageLink: null,
    publicShare: null,
  };
}

function shareRow(pinnedContentHash = 'hash') {
  return {
    id: 9,
    externalId: '9d4c6e5f-1a7b-4c8d-8e9f-4a5b6c7d8e9f',
    pinnedContentHash,
    createdAt: new Date('2026-11-19T00:00:00Z'),
    updatedAt: new Date('2026-11-19T00:00:00Z'),
  };
}

function setSkill(rawSkill: string, name?: string): void {
  db.answers['customSkill.findUnique'] = () => skillRow(rawSkill, name);
  db.answers['customSkillPublicShare.upsert'] = () => shareRow();
}

function setCollection(dirtyRawSkill: string, dirtyName = 'deploy-helper') {
  const skills: Record<number, ReturnType<typeof skillRow>> = {
    11: { ...skillRow(CLEAN_SKILL, 'clean-helper'), id: 11 },
    12: { ...skillRow(dirtyRawSkill, dirtyName), id: 12 },
  };
  db.answers['skillCollection.findUnique'] = () => ({
    id: 3,
    externalId: COLLECTION_ID,
    ownerType: 'USER',
    ownerUserId: OWNER_ID,
    createdByUserId: OWNER_ID,
    ownerOrganizationId: null,
    ownerOrganizationTeamId: null,
    ownerOrganization: null,
    ownerOrganizationTeam: null,
    name: 'Ops',
    description: 'Ops kit',
    rawCollection: '{}',
    skillCount: 0,
    pluginCount: 0,
    customSkillCount: 2,
    packageLink: null,
    publicShare: null,
    customSkillLinks: [
      { customSkill: { id: 11 } },
      { customSkill: { id: 12 } },
    ],
  });
  db.answers['customSkill.findUnique'] = (args) => {
    const id = (args as { where: { id: number } }).where.id;
    return skills[id];
  };
  db.answers['skillCollectionPublicShare.upsert'] = () => shareRow();
}

function setProfileSkill(rawSkill: string, name?: string): void {
  db.answers['customSkill.findUnique'] = () => skillRow(rawSkill, name);
  db.answers['customSkill.findFirst'] = () => ({
    name: name ?? 'deploy-helper',
    ownerType: 'USER',
    ownerOrganization: null,
    ownerOrganizationTeam: null,
  });
  db.answers['profilePublishedArtifact.count'] = () => 0;
  db.answers['customSkillPublicShare.upsert'] = () => ({ id: 9 });
  db.answers['profilePublishedArtifact.upsert'] = () => ({ id: 1 });
}

function template(
  rawSkill: string,
  name = 'deploy-helper',
): SharedWorkspaceTemplateDocument {
  return {
    version: 2,
    name: 'Ops',
    description: 'Ops kit',
    instructions: '',
    plugins: [],
    customSkills: [{ clientKey: 'k1', name, rawSkill }],
    starterPrompts: [],
  };
}

function storedTemplate(
  document: SharedWorkspaceTemplateDocument,
  audience: 'PUBLIC' | 'TEAM' | 'ORGANIZATION' = 'PUBLIC',
) {
  return {
    id: 31,
    externalId: TEMPLATE_ID,
    curated: false,
    pinnedContentHash: hashWorkspaceTemplateDocument(document),
    audience,
    createdByUserId: OWNER_ID,
    ownerOrganizationTeamId: audience === 'TEAM' ? 5 : null,
    ownerOrganizationId: audience === 'ORGANIZATION' ? 3 : null,
  };
}

/** Answers the template writes; `stored` is the share already published. */
function setTemplate(stored?: ReturnType<typeof storedTemplate>): void {
  db.answers['workspaceTemplateShare.create'] = () => ({
    id: 31,
    externalId: TEMPLATE_ID,
    pinnedContentHash: 'hash',
  });
  db.answers['workspaceTemplateShare.updateMany'] = () => ({ count: 1 });
  db.answers['workspaceTemplateShare.findFirst'] = () => stored ?? null;
  db.answers['cloudWorkspace.findFirst'] = () => ({
    sharedTemplateExternalId: stored ? TEMPLATE_ID : null,
  });
  db.answers['cloudWorkspace.update'] = () => ({});
  db.answers['cloudWorkspace.updateMany'] = () => ({ count: 1 });
  db.answers['workspaceTemplateSharePackageLink.deleteMany'] = () => ({
    count: 0,
  });
  db.answers['organizationTeam.findFirst'] = (args) => {
    const where = (args as { where: { id?: number; externalId?: string } })
      .where;
    if (where.id !== undefined && db.hideTeamById) return null;
    return (
      TEAMS.find(
        (team) => team.id === where.id || team.externalId === where.externalId,
      ) ?? null
    );
  };
  db.answers['organization.findFirst'] = () => ({ id: 3 });
}

async function caught(call: () => Promise<unknown>): Promise<unknown> {
  try {
    await call();
  } catch (error) {
    return error;
  }
  throw new Error('expected a refusal');
}

function bodyOf(error: unknown): Record<string, unknown> {
  if (typeof error !== 'object' || error === null || !('body' in error))
    throw new Error('expected a refusal body');
  const body = error.body;
  if (typeof body !== 'object' || body === null)
    throw new Error('expected a refusal body');
  return { ...body };
}

function expectSecretBody(body: Record<string, unknown>): void {
  expect(Object.keys(body).sort()).toEqual(EXPECTED_KEYS);
  expect(body).toMatchObject(EXPECTED);
  expect(JSON.stringify(body)).not.toContain(SENTINEL);
}

function wroteAny(prefixes: readonly string[]): boolean {
  return db.calls.some((call) =>
    prefixes.some((prefix) => call.startsWith(prefix)),
  );
}

const PUBLIC_WRITES = [
  'customSkillPublicShare.upsert',
  'skillCollectionPublicShare.upsert',
  'profilePublishedArtifact.upsert',
  'pinCapabilityPackageForPublicShare',
  'workspaceTemplateShare.create',
  'workspaceTemplateShare.updateMany',
] as const;

function skillRequest(): [
  Request,
  { params: Promise<{ brandNamespace: string; skillId: string }> },
] {
  return [
    new Request('https://example.test/public-share', { method: 'POST' }),
    {
      params: Promise.resolve({ brandNamespace: 'canopy', skillId: SKILL_ID }),
    },
  ];
}

function collectionRequest(): [
  Request,
  { params: Promise<{ brandNamespace: string; collectionId: string }> },
] {
  return [
    new Request('https://example.test/public-share', { method: 'POST' }),
    {
      params: Promise.resolve({
        brandNamespace: 'canopy',
        collectionId: COLLECTION_ID,
      }),
    },
  ];
}

let logged: string[] = [];
let spies: jest.SpyInstance[] = [];
beforeEach(() => {
  db.calls = [];
  db.answers = {};
  db.hideTeamById = false;
  events.length = 0;
  logged = [];
  spies = (['log', 'info', 'warn', 'error', 'debug'] as const).map((level) =>
    jest.spyOn(console, level).mockImplementation((...args: unknown[]) => {
      logged.push(
        args.map((arg) => JSON.stringify(arg) ?? String(arg)).join(' '),
      );
    }),
  );
});
afterEach(() => {
  for (const spy of spies) spy.mockRestore();
  // The sentinel never reaches a log line or a share event on any path.
  expect(logged.join('\n')).not.toContain(SENTINEL);
  expect(JSON.stringify(events)).not.toContain(SENTINEL);
});

describe('publishing a skill to its public link (CAN-7325)', () => {
  it('refuses stored secret text on the v1 route with the share 422 and writes nothing public', async () => {
    setSkill(SECRET_SKILL);
    const response = await v1PublishSkill(...skillRequest());
    expect(response.status).toBe(422);
    expectSecretBody((await response.json()) as Record<string, unknown>);
    expect(wroteAny(PUBLIC_WRITES)).toBe(false);
    expect(events).toEqual([]);
  });

  it('refuses it through the MCP share tool as the typed refusal, not an internal error', async () => {
    setSkill(SECRET_SKILL);
    const result = await libraryShareSet.handler(
      { kind: 'skill', id: SKILL_ID, published: true },
      context,
    );
    const text = JSON.stringify(result);
    expect(text).toContain('invalid_argument');
    expect(text).toContain('collection_skill_secret_detected');
    expect(text).not.toContain('internal_error');
    expect(text).not.toContain(SENTINEL);
    expect(wroteAny(PUBLIC_WRITES)).toBe(false);
  });

  it('refuses a secret-shaped name with the rename message, never the raw name', async () => {
    setSkill(CLEAN_SKILL, SECRET_NAME);
    const response = await v1PublishSkill(...skillRequest());
    expect(response.status).toBe(422);
    const body = (await response.json()) as Record<string, unknown>;
    expect(body.skillName).toBe('[redacted name]');
    expect(String(body.error)).toContain('Rename the skill');
    expect(JSON.stringify(body)).not.toContain(SENTINEL);
    expect(wroteAny(PUBLIC_WRITES)).toBe(false);
  });

  it('still publishes a placeholder', async () => {
    setSkill(PLACEHOLDER_SKILL);
    const response = await v1PublishSkill(...skillRequest());
    expect(response.status).toBe(200);
    expect(db.calls).toContain('customSkillPublicShare.upsert');
  });

  it('still revokes the link of a skill holding a secret, on the service and the MCP tool', async () => {
    setSkill(SECRET_SKILL);
    db.answers['customSkillPublicShare.deleteMany'] = () => ({ count: 1 });
    await expect(
      revokeSkillPublicShare(user, SKILL_ID),
    ).resolves.toBeUndefined();
    const result = await libraryShareSet.handler(
      { kind: 'skill', id: SKILL_ID, published: false },
      context,
    );
    expect(JSON.stringify(result)).toContain('The public share was withdrawn.');
  });
});

describe('publishing a collection to its public link (CAN-7325)', () => {
  it('refuses a linked skill holding a secret on the v1 route, naming that skill', async () => {
    setCollection(SECRET_SKILL);
    const response = await v1PublishCollection(...collectionRequest());
    expect(response.status).toBe(422);
    expectSecretBody((await response.json()) as Record<string, unknown>);
    expect(wroteAny(PUBLIC_WRITES)).toBe(false);
  });

  it('refuses it through the MCP share tool as the typed refusal', async () => {
    setCollection(SECRET_SKILL);
    const result = await libraryShareSet.handler(
      { kind: 'collection', id: COLLECTION_ID, published: true },
      context,
    );
    const text = JSON.stringify(result);
    expect(text).toContain('invalid_argument');
    expect(text).toContain('collection_skill_secret_detected');
    expect(text).not.toContain(SENTINEL);
    expect(wroteAny(PUBLIC_WRITES)).toBe(false);
  });

  it('refuses a linked skill with a secret-shaped name, never showing it', async () => {
    setCollection(CLEAN_SKILL, SECRET_NAME);
    const error = await caught(() =>
      publishSharedCollectionPublicShare(user, COLLECTION_ID),
    );
    const body = bodyOf(error);
    expect(body.skillName).toBe('[redacted name]');
    expect(JSON.stringify(body)).not.toContain(SENTINEL);
    expect(wroteAny(PUBLIC_WRITES)).toBe(false);
  });

  it('still publishes placeholders', async () => {
    setCollection(PLACEHOLDER_SKILL);
    await publishSharedCollectionPublicShare(user, COLLECTION_ID);
    expect(db.calls).toContain('skillCollectionPublicShare.upsert');
  });

  it('still revokes the link of a collection holding a secret', async () => {
    setCollection(SECRET_SKILL);
    db.answers['skillCollectionPublicShare.deleteMany'] = () => ({ count: 1 });
    await expect(
      revokeSharedCollectionPublicShare(user, COLLECTION_ID),
    ).resolves.toBeUndefined();
  });
});

describe('publishing a skill to the profile (CAN-7325)', () => {
  it('refuses stored secret text with the share 422 body and no profile row', async () => {
    setProfileSkill(SECRET_SKILL);
    const error = await caught(() =>
      publishProfileArtifact(OWNER_ID, 'skills', SKILL_ID),
    );
    const response = serializeProfileArtifactError(error);
    expect(response?.status).toBe(422);
    expectSecretBody((await response?.json()) as Record<string, unknown>);
    expect(wroteAny(PUBLIC_WRITES)).toBe(false);
  });

  it('refuses it through the MCP artifact tool as the typed refusal, not an internal error', async () => {
    setProfileSkill(SECRET_SKILL);
    const result = await accountPublicArtifactSet.handler(
      { kind: 'skills', id: SKILL_ID, published: true },
      context,
    );
    const text = JSON.stringify(result);
    expect(text).toContain('invalid_argument');
    expect(text).toContain('collection_skill_secret_detected');
    expect(text).not.toContain('internal_error');
    expect(text).not.toContain(SENTINEL);
    expect(wroteAny(PUBLIC_WRITES)).toBe(false);
  });

  it('refuses a secret-shaped name, never showing it', async () => {
    setProfileSkill(CLEAN_SKILL, SECRET_NAME);
    const body = bodyOf(
      await caught(() => publishProfileArtifact(OWNER_ID, 'skills', SKILL_ID)),
    );
    expect(body.skillName).toBe('[redacted name]');
    expect(JSON.stringify(body)).not.toContain(SENTINEL);
  });

  it('still publishes a placeholder', async () => {
    setProfileSkill(PLACEHOLDER_SKILL);
    await publishProfileArtifact(OWNER_ID, 'skills', SKILL_ID);
    expect(db.calls).toContain('profilePublishedArtifact.upsert');
  });

  it('still unpublishes a skill holding a secret', async () => {
    db.answers['customSkill.findUnique'] = () => ({
      createdByUserId: OWNER_ID,
      publicShare: { id: 9 },
    });
    db.answers['profilePublishedArtifact.deleteMany'] = () => ({ count: 1 });
    await expect(
      unpublishProfileArtifact(OWNER_ID, 'skills', SKILL_ID),
    ).resolves.toBeUndefined();
    expect(db.calls).toContain('profilePublishedArtifact.deleteMany');
  });
});

describe('publishing a template (CAN-7325)', () => {
  it('refuses create with the share 422 body before any write', async () => {
    setTemplate();
    const error = await caught(() =>
      createWorkspaceTemplateShare(user, template(SECRET_SKILL)),
    );
    const response = serializeWorkspaceTemplateError(error);
    expect(response?.status).toBe(422);
    expectSecretBody((await response?.json()) as Record<string, unknown>);
    expect(wroteAny(PUBLIC_WRITES)).toBe(false);
  });

  it('refuses a new share for a source workspace', async () => {
    setTemplate();
    const error = await caught(() =>
      publishWorkspaceTemplateShareForSource(user, 41, template(SECRET_SKILL)),
    );
    expectSecretBody(bodyOf(error));
    expect(wroteAny(PUBLIC_WRITES)).toBe(false);
  });

  it('refuses new text on a source workspace share that already exists', async () => {
    setTemplate(storedTemplate(template(CLEAN_SKILL)));
    const error = await caught(() =>
      publishWorkspaceTemplateShareForSource(user, 41, template(SECRET_SKILL)),
    );
    expectSecretBody(bodyOf(error));
    expect(wroteAny(PUBLIC_WRITES)).toBe(false);
  });

  it('refuses a republish with new text', async () => {
    setTemplate(storedTemplate(template(CLEAN_SKILL)));
    const error = await caught(() =>
      republishWorkspaceTemplateShare(
        user,
        TEMPLATE_ID,
        template(SECRET_SKILL),
      ),
    );
    expectSecretBody(bodyOf(error));
    expect(wroteAny(PUBLIC_WRITES)).toBe(false);
  });

  it('refuses a republish that widens a team share to public, even with the same text', async () => {
    const document = template(SECRET_SKILL);
    setTemplate(storedTemplate(document, 'TEAM'));
    const error = await caught(() =>
      republishWorkspaceTemplateShare(user, TEMPLATE_ID, document, {
        audience: 'PUBLIC',
      }),
    );
    expectSecretBody(bodyOf(error));
    expect(wroteAny(PUBLIC_WRITES)).toBe(false);
  });

  it('refuses a secret-shaped skill name, never showing it', async () => {
    setTemplate();
    const body = bodyOf(
      await caught(() =>
        createWorkspaceTemplateShare(
          user,
          template(`---\nname: ${SECRET_NAME}\n---\nDeploy.\n`, SECRET_NAME),
        ),
      ),
    );
    expect(body.skillName).toBe('[redacted name]');
    expect(JSON.stringify(body)).not.toContain(SENTINEL);
  });

  it('still publishes placeholders on create, source publish and republish', async () => {
    setTemplate();
    await createWorkspaceTemplateShare(user, template(PLACEHOLDER_SKILL));
    await publishWorkspaceTemplateShareForSource(
      user,
      41,
      template(PLACEHOLDER_SKILL),
    );
    setTemplate(storedTemplate(template(CLEAN_SKILL)));
    await republishWorkspaceTemplateShare(
      user,
      TEMPLATE_ID,
      template(PLACEHOLDER_SKILL),
    );
    expect(db.calls).toContain('workspaceTemplateShare.create');
    expect(db.calls).toContain('workspaceTemplateShare.updateMany');
  });

  it('lets an organization share be narrowed to one of its own teams with the same text', async () => {
    const document = template(SECRET_SKILL);
    setTemplate(storedTemplate(document, 'ORGANIZATION'));
    await republishWorkspaceTemplateShare(user, TEMPLATE_ID, document, {
      audience: 'TEAM',
      teamId: TEAM_ID,
    });
    expect(db.calls).toContain('workspaceTemplateShare.updateMany');
  });

  it.each([
    [
      'a team share moved to its organization',
      'TEAM' as const,
      { audience: 'ORGANIZATION' as const, organizationId: ORGANIZATION_ID },
    ],
    [
      'a team share moved to another team',
      'TEAM' as const,
      { audience: 'TEAM' as const, teamId: OTHER_TEAM_ID },
    ],
  ])('refuses %s with the same text', async (_case, stored, options) => {
    const document = template(SECRET_SKILL);
    setTemplate(storedTemplate(document, stored));
    const error = await caught(() =>
      republishWorkspaceTemplateShare(user, TEMPLATE_ID, document, options),
    );
    expectSecretBody(bodyOf(error));
    expect(wroteAny(PUBLIC_WRITES)).toBe(false);
  });

  it("refuses an organization share moved to a team whose organization can't be read", async () => {
    const document = template(SECRET_SKILL);
    setTemplate(storedTemplate(document, 'ORGANIZATION'));
    db.hideTeamById = true;
    const error = await caught(() =>
      republishWorkspaceTemplateShare(user, TEMPLATE_ID, document, {
        audience: 'TEAM',
        teamId: TEAM_ID,
      }),
    );
    expectSecretBody(bodyOf(error));
    expect(wroteAny(PUBLIC_WRITES)).toBe(false);
  });

  it('still lets a stored share be republished unchanged, narrowed or revoked', async () => {
    const document = template(SECRET_SKILL);
    setTemplate(storedTemplate(document));
    await republishWorkspaceTemplateShare(user, TEMPLATE_ID, document);
    await publishWorkspaceTemplateShareForSource(user, 41, document);
    await republishWorkspaceTemplateShare(user, TEMPLATE_ID, document, {
      audience: 'TEAM',
      teamId: TEAM_ID,
    });
    await expect(
      revokeWorkspaceTemplateShare(user, TEMPLATE_ID),
    ).resolves.toBeUndefined();
  });
});

describe('staff curation of a template (CAN-7366)', () => {
  /** A public share owned by the first-party service account. */
  function setCuration(document: SharedWorkspaceTemplateDocument): void {
    db.answers['workspaceTemplateShare.findFirst'] = () => ({
      id: 31,
      externalId: TEMPLATE_ID,
      curated: true,
      pinnedDocument: document,
      pinnedContentHash: hashWorkspaceTemplateDocument(document),
      createdByUser: { isServiceAccount: true },
    });
    db.answers['workspaceTemplateShare.updateMany'] = () => ({ count: 1 });
  }

  function curationRequest(
    curated: boolean,
  ): [Request, { params: Promise<{ externalId: string }> }] {
    return [
      new Request('https://example.test/blueprint', {
        method: 'PATCH',
        body: JSON.stringify({ curated }),
      }),
      { params: Promise.resolve({ externalId: TEMPLATE_ID }) },
    ];
  }

  it('refuses to curate a template whose inline skill holds a secret, with the share 422 and no write', async () => {
    setCuration(template(SECRET_SKILL));
    const response = await adminCurateBlueprint(...curationRequest(true));
    expect(db.calls).not.toContain('workspaceTemplateShare.updateMany');
    expect(response.status).toBe(422);
    expectSecretBody((await response.json()) as Record<string, unknown>);
  });

  it('still curates a template whose skill only names a placeholder', async () => {
    setCuration(template(PLACEHOLDER_SKILL));
    const response = await adminCurateBlueprint(...curationRequest(true));
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      externalId: TEMPLATE_ID,
      curated: true,
    });
    expect(db.calls).toContain('workspaceTemplateShare.updateMany');
  });

  it('still uncurates a template whose inline skill holds a secret', async () => {
    setCuration(template(SECRET_SKILL));
    const response = await adminCurateBlueprint(...curationRequest(false));
    expect(response.status).toBe(200);
    expect(db.calls).toContain('workspaceTemplateShare.updateMany');
  });

  it('refuses a seed whose inline skill holds a secret before any write', async () => {
    setCuration(template(SECRET_SKILL));
    db.answers['user.upsert'] = () => ({ id: 99 });
    db.answers['workspaceTemplateShare.upsert'] = () => ({ id: 31 });
    mockCuratedSeeds = [
      { externalId: TEMPLATE_ID, document: template(SECRET_SKILL) },
    ];
    let error: unknown;
    try {
      await seedCuratedBlueprints();
    } catch (thrown) {
      error = thrown;
    } finally {
      mockCuratedSeeds = null;
    }
    expect(
      db.calls.filter(
        (call) =>
          call.endsWith('.upsert') ||
          call === 'workspaceTemplateShare.updateMany',
      ),
    ).toEqual([]);
    expectSecretBody(bodyOf(error));
  });

  it('refuses to install a curated template whose inline skill holds a secret, creating no workspace', async () => {
    const document = template(SECRET_SKILL);
    setCuration(document);
    const error = await caught(() =>
      seedCuratedBlueprintWorkspace(
        { id: OWNER_ID },
        TEMPLATE_ID,
        hashWorkspaceTemplateDocument(document),
      ),
    );
    expect(db.calls).not.toContain('createWorkspaceWithDisposition');
    const response = serializeWorkspaceTemplateError(error);
    expect(response?.status).toBe(422);
    expect(JSON.stringify(await response?.json())).not.toContain(SENTINEL);
  });

  it('still installs a curated template whose skill only names a placeholder', async () => {
    const document = template(PLACEHOLDER_SKILL);
    setCuration(document);
    await seedCuratedBlueprintWorkspace(
      { id: OWNER_ID },
      TEMPLATE_ID,
      hashWorkspaceTemplateDocument(document),
    );
    expect(db.calls).toContain('createWorkspaceWithDisposition');
  });

  it('ships curated seeds that pass the secret check', () => {
    expect(CURATED_BLUEPRINTS.length).toBeGreaterThan(0);
    for (const seed of CURATED_BLUEPRINTS)
      for (const skill of seed.document.customSkills)
        expect(
          scanSharedSkillForSecrets({
            skillName: skill.name,
            files: [{ path: 'SKILL.md', text: skill.rawSkill }],
          }),
        ).toBeNull();
  });
});

describe('publishing a skill to the profile refuses a bare npm token (CAN-7475)', () => {
  const NPM_TOKEN = `np${'m'}_${'Q'.repeat(36)}`;

  it('refuses stored text holding one with the share 422 body and no profile row', async () => {
    setProfileSkill(
      `---\nname: deploy-helper\ndescription: Deploys.\n---\nPublish with ${NPM_TOKEN}.\n`,
    );
    const error = await caught(() =>
      publishProfileArtifact(OWNER_ID, 'skills', SKILL_ID),
    );
    const response = serializeProfileArtifactError(error);
    expect(response?.status).toBe(422);
    const body = (await response?.json()) as Record<string, unknown>;
    expect(Object.keys(body).sort()).toEqual(EXPECTED_KEYS);
    expect(body).toMatchObject({ ...EXPECTED, rule: 'npm_token' });
    expect(JSON.stringify(body)).not.toContain(NPM_TOKEN);
    expect(logged.join('\n')).not.toContain(NPM_TOKEN);
    expect(wroteAny(PUBLIC_WRITES)).toBe(false);
  });

  it("still publishes a skill that only names npm's own variables", async () => {
    setProfileSkill(
      '---\nname: deploy-helper\ndescription: Deploys.\n---\nSet npm_config_registry, then run npm publish.\n',
    );
    await publishProfileArtifact(OWNER_ID, 'skills', SKILL_ID);
    expect(db.calls).toContain('profilePublishedArtifact.upsert');
  });
});

describe('publishing a template refuses a bare npm token (CAN-7475)', () => {
  const NPM_TOKEN = `np${'m'}_${'Q'.repeat(36)}`;

  it('refuses create with the share 422 body before any write', async () => {
    setTemplate();
    const error = await caught(() =>
      createWorkspaceTemplateShare(
        user,
        template(
          `---\nname: deploy-helper\ndescription: Deploys.\n---\nPublish with ${NPM_TOKEN}.\n`,
        ),
      ),
    );
    const response = serializeWorkspaceTemplateError(error);
    expect(response?.status).toBe(422);
    const body = (await response?.json()) as Record<string, unknown>;
    expect(Object.keys(body).sort()).toEqual(EXPECTED_KEYS);
    expect(body).toMatchObject({ ...EXPECTED, rule: 'npm_token' });
    expect(JSON.stringify(body)).not.toContain(NPM_TOKEN);
    expect(logged.join('\n')).not.toContain(NPM_TOKEN);
    expect(wroteAny(PUBLIC_WRITES)).toBe(false);
  });

  it("still publishes a template whose skill only names npm's own variables", async () => {
    setTemplate();
    await createWorkspaceTemplateShare(
      user,
      template(
        '---\nname: deploy-helper\ndescription: Deploys.\n---\nSet npm_config_registry, then run npm publish.\n',
      ),
    );
    expect(db.calls).toContain('workspaceTemplateShare.create');
  });
});

describe('shared Collection plugin pins (CAN-10044 slice 4h)', () => {
  const COMMIT = 'a'.repeat(40);
  const OTHER_COMMIT = 'b'.repeat(40);
  const member = {
    type: 'claude_plugin' as const,
    marketplace: { type: 'github' as const, repo: 'acme/pin-tools' },
    plugin_name: 'pinplug',
  };
  const pin = { ...member, revision: COMMIT };
  // The raw as the cloud stores it: the canonical form of the document.
  const raw = serializeCanonicalCollection(
    validateSharedCollectionDocument({
      version: 1,
      name: 'Kit',
      description: '',
      items: [member],
    }),
  );
  const items = parseSharedCollection(raw).document.items;
  const rawHash = hashRawCollection(raw);

  function collectionRow(reviewedPins: unknown) {
    return {
      id: 3,
      externalId: COLLECTION_ID,
      ownerType: 'USER',
      ownerUserId: OWNER_ID,
      createdByUserId: OWNER_ID,
      ownerOrganizationId: null,
      ownerOrganizationTeamId: null,
      ownerOrganization: null,
      ownerOrganizationTeam: null,
      name: 'Kit',
      description: '',
      rawCollection: raw,
      reviewedPins,
      skillCount: 0,
      pluginCount: 1,
      customSkillCount: 0,
      packageLink: null,
      publicShare: null,
      customSkillLinks: [],
    };
  }

  it("keeps a REST write's pins for listed members and refuses a bad one without echoing it", () => {
    expect(parseCollectionPluginPins(undefined, items)).toEqual([]);
    const stranger = { ...pin, plugin_name: 'stranger' };
    expect(parseCollectionPluginPins([pin, stranger], items)).toEqual([pin]);
    const bad = { ...member, revision: '<b>not-a-commit</b>' };
    let message = '';
    try {
      parseCollectionPluginPins([bad], items);
    } catch (error) {
      message = error instanceof Error ? error.message : String(error);
    }
    expect(message).toBe('pluginPins must be pinned plugin refs');
    expect(() => parseCollectionPluginPins(pin, items)).toThrow(
      'pluginPins must be pinned plugin refs',
    );
  });

  it('counts a stored pin only for the raw it was reviewed for', () => {
    const valid = collectionPluginPins(
      { contentHash: rawHash, pins: [pin] },
      rawHash,
      items,
    );
    expect([...valid.values()]).toEqual([pin]);
    // Another write changed the raw without writing pins (an older pod, an
    // MCP or admin edit): none.
    expect(
      collectionPluginPins(
        { contentHash: 'other', pins: [pin] },
        rawHash,
        items,
      ).size,
    ).toBe(0);
    // Disagreeing entries for one member: none.
    expect(
      collectionPluginPins(
        {
          contentHash: rawHash,
          pins: [pin, { ...pin, revision: OTHER_COMMIT }],
        },
        rawHash,
        items,
      ).size,
    ).toBe(0);
    // A refreshed pin is a different set: the link reads out of date.
    expect(
      sameCollectionPluginPins(
        valid,
        storedCollectionPluginPins(
          { contentHash: rawHash, pins: [{ ...pin, revision: OTHER_COMMIT }] },
          raw,
        ),
      ),
    ).toBe(false);
    expect(
      sameCollectionPluginPins(
        valid,
        storedCollectionPluginPins({ contentHash: rawHash, pins: [pin] }, raw),
      ),
    ).toBe(true);
  });

  it('writes pins only from the REST update, keyed to the raw it stores', async () => {
    const updates: unknown[] = [];
    db.answers['skillCollection.findUnique'] = () => collectionRow(null);
    db.answers['skillCollection.updateMany'] = (args) => {
      updates.push((args as { data: unknown }).data);
      return { count: 1 };
    };
    db.answers['skillCollectionCustomSkill.deleteMany'] = () => ({ count: 0 });
    db.answers['skillCollectionRevision.create'] = () => ({});
    const rest = { keepPluginPins: true };
    const body = JSON.stringify({ rawCollection: raw, pluginPins: [pin] });
    // Writes after the row update don't matter here: only its data does.
    const settle = (work: Promise<unknown>) => work.catch(() => undefined);
    await settle(
      updateSharedCollection(user, COLLECTION_ID, body, 'standard', rest),
    );
    // An MCP-style update (no option) never stores or clears them.
    await settle(updateSharedCollection(user, COLLECTION_ID, body));
    // A content change stores them keyed to the new canonical raw.
    const changed = serializeCanonicalCollection(
      validateSharedCollectionDocument({
        version: 1,
        name: 'Kit',
        description: 'changed',
        items: [member],
      }),
    );
    await settle(
      updateSharedCollection(
        user,
        COLLECTION_ID,
        JSON.stringify({ rawCollection: changed, pluginPins: [pin] }),
        'standard',
        rest,
      ),
    );
    // A REST update without pins (an older app) clears them.
    await settle(
      updateSharedCollection(
        user,
        COLLECTION_ID,
        JSON.stringify({ rawCollection: raw }),
        'standard',
        rest,
      ),
    );
    expect(updates).toHaveLength(4);
    expect(Reflect.get(Object(updates[0]), 'reviewedPins')).toEqual({
      contentHash: rawHash,
      pins: [pin],
    });
    expect('reviewedPins' in Object(updates[1])).toBe(false);
    expect(Reflect.get(Object(updates[2]), 'rawCollection')).toBe(changed);
    expect(Reflect.get(Object(updates[2]), 'reviewedPins')).toEqual({
      contentHash: hashRawCollection(changed),
      pins: [pin],
    });
    expect(Reflect.get(Object(updates[3]), 'reviewedPins')).toBe(Prisma.DbNull);
  });

  it('reads a public link out of date when its pins differ from the row', () => {
    const summary = (linkPins: unknown) =>
      toSharedCollectionSummary(
        {
          ...collectionRow({ contentHash: rawHash, pins: [pin] }),
          createdByUser: { externalId: USER_EXTERNAL_ID, name: 'Owner' },
          createdAt: new Date('2026-12-13T00:00:00Z'),
          updatedAt: new Date('2026-12-13T00:00:00Z'),
          publicShare: {
            ...shareRow(rawHash),
            pinnedReviewedPins: linkPins,
          },
        } as unknown as SkillCollectionRecord,
        user,
      ).publicShare?.upToDate;
    expect(summary({ contentHash: rawHash, pins: [pin] })).toBe(true);
    expect(
      summary({
        contentHash: rawHash,
        pins: [{ ...pin, revision: OTHER_COMMIT }],
      }),
    ).toBe(false);
    expect(summary(null)).toBe(false);
  });

  it('publishes valid pins and serves them only to plugin reader 2', async () => {
    let upsert: Record<string, unknown> = {};
    db.answers['skillCollection.findUnique'] = () =>
      collectionRow({ contentHash: rawHash, pins: [pin] });
    db.answers['skillCollectionPublicShare.upsert'] = (args) => {
      upsert = (args as { update: Record<string, unknown> }).update;
      return { ...upsert, ...shareRow(String(upsert.pinnedContentHash)) };
    };
    await publishSharedCollectionPublicShare(user, COLLECTION_ID);
    expect(upsert.pinnedContentHash).toBe(rawHash);
    expect(upsert.pinnedReviewedPins).toEqual({
      contentHash: rawHash,
      pins: [pin],
    });

    db.answers['skillCollection.findFirst'] = () => ({
      externalId: COLLECTION_ID,
      publicShare: {
        pinnedRawCollection: raw,
        pinnedContentHash: rawHash,
        pinnedSkillCount: 0,
        pinnedPluginCount: 1,
        pinnedCustomSkillCount: 0,
        pinnedCustomSkills: [],
        pinnedReviewedPins: upsert.pinnedReviewedPins,
        updatedAt: new Date('2026-12-13T00:00:00Z'),
        packageLink: null,
        publishedByUser: null,
      },
    });
    const reader1 = await getPublicCollectionShare(COLLECTION_ID);
    const reader2 = await getPublicCollectionShare(COLLECTION_ID, {
      pluginReaderVersion: 2,
    });
    expect(JSON.stringify(reader1)).not.toContain(COMMIT);
    expect(reader2?.contentHash).toBe(reader1?.contentHash);
    expect(reader2?.collection.items).toEqual([
      { ...member, revision: COMMIT },
    ]);
    expect({
      ...reader2,
      collection: reader1?.collection,
    }).toEqual(reader1);

    // A row whose pins were for another raw publishes none.
    db.answers['skillCollection.findUnique'] = () =>
      collectionRow({ contentHash: 'other', pins: [pin] });
    await publishSharedCollectionPublicShare(user, COLLECTION_ID);
    expect(JSON.stringify(upsert.pinnedReviewedPins ?? null)).not.toContain(
      COMMIT,
    );
  });
});
