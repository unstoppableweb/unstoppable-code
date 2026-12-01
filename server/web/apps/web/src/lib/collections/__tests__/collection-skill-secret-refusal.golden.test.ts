/**
 * CAN-7226: the hosted service refuses a collection share whose inline custom
 * skill text looks like it holds a secret, on every entry point, before it
 * writes anything. The answer is a 422 `collection_skill_secret_detected`
 * naming the skill, file and rule; the secret itself never appears in a
 * response, a tool error or a log line.
 */
const OWNER_ID = 7;
const COLLECTION_ID = '5f0e2a1c-7a3b-4c6d-9e8f-0a1b2c3d4e5f';
// Built at runtime so no secret-shaped literal is committed.
const SENTINEL = `gh${'p'}_${'Q'.repeat(30)}`;

const db = { calls: [] as string[] };
const collectionRow = {
  id: 1,
  externalId: COLLECTION_ID,
  ownerType: 'USER',
  ownerUserId: OWNER_ID,
  createdByUserId: OWNER_ID,
  ownerOrganizationId: null,
  ownerOrganizationTeamId: null,
  rawCollection: '{}',
};

jest.mock('server-only', () => ({}));
jest.mock('@/lib/prisma', () => {
  // Records every model call; only the update path's permission read answers.
  const model = (name: string): unknown =>
    new Proxy(
      {},
      {
        get: (_target, method: string) => (): Promise<unknown> => {
          db.calls.push(`${name}.${method}`);
          if (name === 'skillCollection' && method === 'findUnique')
            return Promise.resolve(collectionRow);
          return Promise.reject(new Error(`unexpected ${name}.${method}`));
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
        return model(key);
      },
    },
  );
  return { prisma: client };
});
jest.mock('@/lib/observability/api-route', () => ({
  v1Route: (_name: string, handler: unknown) => handler,
  adminRoute: (_name: string, handler: unknown) => handler,
}));
jest.mock('@/lib/brand', () => ({
  requireBrandForRoute: () => Promise.resolve({ namespace: 'canopy' }),
}));
jest.mock('@/lib/canopy-api-auth', () => ({
  ...jest.requireActual('@/lib/canopy-api-auth'),
  getCurrentCanopyApiUser: () =>
    Promise.resolve({ ok: true, user: mockUser() }),
}));
jest.mock('@/lib/admin/resource-route-support', () => ({
  requireAdminResourceApiUser: () => Promise.resolve(mockUser()),
}));
jest.mock('@/lib/pipelines/pipeline-package-auth', () => ({
  readPipelinePackageClientVersion: () => null,
}));

function mockUser(): Record<string, unknown> {
  return {
    apiKeyId: 1,
    apiKeySource: 'USER',
    id: OWNER_ID,
    externalId: 'user-7',
    name: 'Owner',
    email: 'owner@example.com',
    image: null,
    role: 'ADMIN',
    status: 'ACTIVE',
    isAnonymous: false,
    isServiceAccount: false,
    organizationIds: [],
    organizationTeamIds: [],
  };
}

import type { CurrentCanopyApiUser } from '@/lib/canopy-api-auth';
import { libraryWriteError } from '@/lib/mcp-server/tools/library/write-common';
import {
  createSharedCollection,
  updateSharedCollection,
} from '../collection-service';
import { POST as v1Create } from '@/app/api/v1/[brandNamespace]/collections/route';
import { PUT as v1Update } from '@/app/api/v1/[brandNamespace]/collections/[collectionId]/route';
import { PUT as adminUpdate } from '@/app/api/admin/collections/[collectionId]/route';

const SKILL = `---\nname: deploy-helper\ndescription: Deploys.\n---\nUse ${SENTINEL} to deploy.\n`;
const BODY = JSON.stringify({
  rawCollection: JSON.stringify({ name: 'Ops', description: 'Ops kit' }),
  customSkills: [{ clientKey: 'k1', name: 'deploy-helper', rawSkill: SKILL }],
  shareScope: 'private',
});
const EXPECTED = {
  code: 'collection_skill_secret_detected',
  skillName: 'deploy-helper',
  file: 'SKILL.md',
  rule: 'github_token',
};

let logged: string[] = [];
let spies: jest.SpyInstance[] = [];
beforeEach(() => {
  db.calls = [];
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
  // The sentinel never reaches a log line on any path.
  expect(logged.join('\n')).not.toContain(SENTINEL);
});

const user = mockUser() as unknown as CurrentCanopyApiUser;
const request = (method: string): Request =>
  new Request('https://example.test/api', { method, body: BODY });

async function refusalBody(
  response: Response,
): Promise<Record<string, unknown>> {
  expect(response.status).toBe(422);
  const text = await response.text();
  expect(text).not.toContain(SENTINEL);
  const parsed: unknown = JSON.parse(text);
  if (typeof parsed !== 'object' || parsed === null)
    throw new Error('not json');
  return parsed as Record<string, unknown>;
}

describe('hosted collection share refuses secret-looking skill text (CAN-7226)', () => {
  it('createSharedCollection refuses before any database call', async () => {
    const error: unknown = await createSharedCollection(user, BODY).catch(
      (caught: unknown) => caught,
    );
    expect(error).toMatchObject({
      status: 422,
      body: expect.objectContaining(EXPECTED),
    });
    expect(db.calls).toEqual([]);
  });

  it('updateSharedCollection refuses after its permission read, before any write', async () => {
    const error: unknown = await updateSharedCollection(
      user,
      COLLECTION_ID,
      BODY,
    ).catch((caught: unknown) => caught);
    expect(error).toMatchObject({
      status: 422,
      body: expect.objectContaining(EXPECTED),
    });
    expect(db.calls).toEqual(['skillCollection.findUnique']);
  });

  it('POST /api/v1/[brand]/collections answers 422 with skill, file and rule only', async () => {
    const response = await v1Create(request('POST'), {
      params: Promise.resolve({ brandNamespace: 'canopy' }),
    } as never);
    expect(await refusalBody(response)).toEqual(
      expect.objectContaining(EXPECTED),
    );
    expect(db.calls).toEqual([]);
  });

  it('PUT /api/v1/[brand]/collections/[id] answers 422 before any write', async () => {
    const response = await v1Update(request('PUT'), {
      params: Promise.resolve({
        brandNamespace: 'canopy',
        collectionId: COLLECTION_ID,
      }),
    } as never);
    expect(await refusalBody(response)).toEqual(
      expect.objectContaining(EXPECTED),
    );
    expect(db.calls).toEqual(['skillCollection.findUnique']);
  });

  it('PUT /api/admin/collections/[id] answers 422 before any write', async () => {
    const response = await adminUpdate(request('PUT'), {
      params: Promise.resolve({ collectionId: COLLECTION_ID }),
    } as never);
    expect(await refusalBody(response)).toEqual(
      expect.objectContaining(EXPECTED),
    );
    expect(db.calls).toEqual(['skillCollection.findUnique']);
  });

  it.each([
    ['library_item_create', () => createSharedCollection(user, BODY)],
    [
      'library_item_update',
      () => updateSharedCollection(user, COLLECTION_ID, BODY),
    ],
  ])(
    '%s returns the refusal as a tool error with skill, file and rule',
    async (_tool, call) => {
      const error: unknown = await call().catch((caught: unknown) => caught);
      const toolError = libraryWriteError(error);
      expect(toolError).toMatchObject({
        code: 'invalid_argument',
        details: {
          code: 'collection_skill_secret_detected',
          skill_name: 'deploy-helper',
          file: 'SKILL.md',
          rule: 'github_token',
        },
      });
      expect(toolError.message).toContain('looks like it contains a secret');
      expect(JSON.stringify(toolError)).not.toContain(SENTINEL);
    },
  );

  it('refuses a custom skill whose name looks like a secret without showing the name', async () => {
    const body = JSON.stringify({
      rawCollection: JSON.stringify({ name: 'Ops', description: 'Ops kit' }),
      customSkills: [
        {
          clientKey: 'k1',
          name: `deploy ${SENTINEL}`,
          rawSkill: '---\nname: deploy-helper\n---\nDeploy.\n',
        },
      ],
      shareScope: 'private',
    });
    const NAME_MESSAGE =
      "One of this collection's skills has a name that looks like it contains a secret (a GitHub token). Rename it, then share again.";
    const error: unknown = await createSharedCollection(user, body).catch(
      (caught: unknown) => caught,
    );
    expect(error).toMatchObject({
      status: 422,
      body: {
        code: 'collection_skill_secret_detected',
        skillName: '[redacted name]',
        file: '[skill name]',
        rule: 'github_token',
        error: NAME_MESSAGE,
      },
    });
    expect(error instanceof Error && error.message).toBe(NAME_MESSAGE);
    expect(JSON.stringify([error, libraryWriteError(error)])).not.toContain(
      SENTINEL,
    );
    expect(db.calls).toEqual([]);
  });

  it('still shares skill text that only names a placeholder', async () => {
    const body = JSON.stringify({
      rawCollection: JSON.stringify({ name: 'Ops', description: 'Ops kit' }),
      customSkills: [
        {
          clientKey: 'k1',
          name: 'deploy-helper',
          rawSkill:
            '---\nname: deploy-helper\n---\nSet api_key: ${{ secrets.API_KEY }}\n',
        },
      ],
      shareScope: 'private',
    });
    // Past the secret check the service goes on to its owner lookup, which
    // this database refuses: the error is that lookup, not a 422.
    const error: unknown = await createSharedCollection(user, body).catch(
      (caught: unknown) => caught,
    );
    expect(error).not.toMatchObject({ status: 422 });
  });
});

describe('hosted collection share refuses a bare npm token (CAN-7475)', () => {
  const NPM_TOKEN = `np${'m'}_${'Q'.repeat(36)}`;
  const body = (rawSkill: string): string =>
    JSON.stringify({
      rawCollection: JSON.stringify({ name: 'Ops', description: 'Ops kit' }),
      customSkills: [{ clientKey: 'k1', name: 'deploy-helper', rawSkill }],
      shareScope: 'private',
    });

  it('createSharedCollection refuses before any database call, naming the rule only', async () => {
    const error: unknown = await createSharedCollection(
      user,
      body(
        `---\nname: deploy-helper\ndescription: Deploys.\n---\nPublish with ${NPM_TOKEN}.\n`,
      ),
    ).catch((caught: unknown) => caught);
    expect(error).toMatchObject({
      status: 422,
      body: expect.objectContaining({ ...EXPECTED, rule: 'npm_token' }),
    });
    expect(JSON.stringify(error)).not.toContain(NPM_TOKEN);
    expect(logged.join('\n')).not.toContain(NPM_TOKEN);
    expect(db.calls).toEqual([]);
  });

  it("still shares a custom skill that only names npm's own variables", async () => {
    const error: unknown = await createSharedCollection(
      user,
      body(
        '---\nname: deploy-helper\n---\nSet npm_config_registry, then run npm publish.\n',
      ),
    ).catch((caught: unknown) => caught);
    expect(error).not.toMatchObject({ status: 422 });
  });
});
