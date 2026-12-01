/**
 * CAN-7226: the hosted service refuses to share a single skill whose text
 * looks like it holds a secret, on every entry point, before it writes
 * anything. New skill text reaches the database only through
 * `createSharedSkill` and `updateSharedSkill`; their callers are the v1 POST
 * and PUT, the admin PUT, the MCP library-item create and update tools, and
 * workspace-template installs (covered in the template golden). The answer is
 * a 422 `collection_skill_secret_detected` naming the skill, file and rule;
 * the secret itself never appears in a response, a tool error or a log line.
 * Skills already stored are never rescanned: resending their text unchanged,
 * to the same audience, still goes through.
 */
const OWNER_ID = 7;
const SKILL_ID = '6a1f3b2c-8d4e-4f5a-9b6c-1d2e3f4a5b6c';
const TEAM_ID = '4e5f6a7b-8c9d-4e0f-9a1b-2c3d4e5f6a7b';
// Built at runtime so no secret-shaped literal is committed.
const SENTINEL = `gh${'p'}_${'Q'.repeat(30)}`;

const db = {
  calls: [] as string[],
  storedContentHash: '',
  // Further calls a test lets through, keyed `model.method`; every other
  // call still rejects.
  answers: {} as Record<string, () => unknown>,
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
          const answer = db.answers[`${name}.${method}`];
          if (answer !== undefined) return Promise.resolve(answer());
          if (name === 'customSkill' && method === 'findUnique')
            return Promise.resolve({
              id: 1,
              externalId: SKILL_ID,
              ownerType: 'USER',
              ownerUserId: OWNER_ID,
              createdByUserId: OWNER_ID,
              ownerOrganizationId: null,
              ownerOrganizationTeamId: null,
              ownerOrganization: null,
              ownerOrganizationTeam: null,
              name: 'deploy-helper',
              contentHash: db.storedContentHash,
            });
          if (name === 'organizationTeam' && method === 'findFirst')
            return Promise.resolve({ id: 5, organizationId: 3 });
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
        const answer = db.answers[key];
        if (answer !== undefined)
          return (): Promise<unknown> => {
            db.calls.push(key);
            return Promise.resolve(answer());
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
    organizationIds: [3],
    organizationTeamIds: [5],
  };
}

import { createHash } from 'node:crypto';
import type { CurrentCanopyApiUser } from '@/lib/canopy-api-auth';
import { libraryWriteError } from '@/lib/mcp-server/tools/library/write-common';
import { createSharedSkill, updateSharedSkill } from '../skill-service';
import { hashRawSkill } from '../skill-parser';
import { POST as v1Create } from '@/app/api/v1/[brandNamespace]/skills/route';
import { PUT as v1Update } from '@/app/api/v1/[brandNamespace]/skills/[skillId]/route';
import { PUT as adminUpdate } from '@/app/api/admin/skills/[skillId]/route';

const SKILL = `---\nname: deploy-helper\ndescription: Deploys.\n---\nUse ${SENTINEL} to deploy.\n`;
const PLACEHOLDER_SKILL =
  '---\nname: deploy-helper\n---\nSet api_key: ${{ secrets.API_KEY }}\n';
const CREATE_BODY = JSON.stringify({ rawSkill: SKILL, shareScope: 'private' });
const UPDATE_BODY = JSON.stringify({ rawSkill: SKILL });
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
  db.answers = {};
  // The stored row holds other text, so an update sends new text.
  db.storedContentHash = hashRawSkill('---\nname: deploy-helper\n---\nOld.\n');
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
const request = (method: string, body: string): Request =>
  new Request('https://example.test/api', { method, body });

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

async function caught(call: () => Promise<unknown>): Promise<unknown> {
  return call().then(
    () => undefined,
    (error: unknown) => error,
  );
}

describe('hosted single-skill share refuses secret-looking text (CAN-7226)', () => {
  it('createSharedSkill refuses before any database call', async () => {
    const error = await caught(() => createSharedSkill(user, CREATE_BODY));
    expect(error).toMatchObject({ status: 422, body: EXPECTED });
    expect(db.calls).toEqual([]);
  });

  it('updateSharedSkill refuses after its permission read, before any write', async () => {
    const error = await caught(() =>
      updateSharedSkill(user, SKILL_ID, UPDATE_BODY),
    );
    expect(error).toMatchObject({ status: 422, body: EXPECTED });
    expect(db.calls).toEqual(['customSkill.findUnique']);
  });

  it('POST /api/v1/[brand]/skills answers 422 with code, skill, file and rule only', async () => {
    const response = await v1Create(request('POST', CREATE_BODY), {
      params: Promise.resolve({ brandNamespace: 'canopy' }),
    } as never);
    const body = await refusalBody(response);
    expect(Object.keys(body).sort()).toEqual(
      ['code', 'error', 'file', 'rule', 'skillName'].sort(),
    );
    expect(body).toMatchObject(EXPECTED);
    expect(body.error).toContain('looks like it contains a secret');
    expect(db.calls).toEqual([]);
  });

  it('PUT /api/v1/[brand]/skills/[id] answers 422 before any write', async () => {
    const response = await v1Update(request('PUT', UPDATE_BODY), {
      params: Promise.resolve({ brandNamespace: 'canopy', skillId: SKILL_ID }),
    } as never);
    expect(await refusalBody(response)).toMatchObject(EXPECTED);
    expect(db.calls).toEqual(['customSkill.findUnique']);
  });

  it('PUT /api/admin/skills/[id] answers 422 before any write', async () => {
    const response = await adminUpdate(request('PUT', UPDATE_BODY), {
      params: Promise.resolve({ skillId: SKILL_ID }),
    } as never);
    expect(await refusalBody(response)).toMatchObject(EXPECTED);
    expect(db.calls).toEqual(['customSkill.findUnique']);
  });

  it.each([
    ['library_item_create', () => createSharedSkill(user, CREATE_BODY)],
    [
      'library_item_update',
      () => updateSharedSkill(user, SKILL_ID, UPDATE_BODY),
    ],
  ])(
    '%s returns the refusal as a tool error with skill, file and rule',
    async (_tool, call) => {
      const toolError = libraryWriteError(await caught(call));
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

  it('the same stored text reaching a team that does not own it is refused', async () => {
    db.storedContentHash = hashRawSkill(SKILL);
    const error = await caught(() =>
      updateSharedSkill(
        user,
        SKILL_ID,
        JSON.stringify({
          rawSkill: SKILL,
          shareScope: 'team',
          teamId: TEAM_ID,
        }),
      ),
    );
    expect(error).toMatchObject({ status: 422, body: EXPECTED });
    expect(db.calls).toEqual([
      'customSkill.findUnique',
      'organizationTeam.findFirst',
    ]);
  });

  it('never repeats a secret that sits in the skill name', async () => {
    const error = await caught(() =>
      createSharedSkill(
        user,
        JSON.stringify({
          rawSkill: `---\nname: deploy ${SENTINEL}\n---\nDeploy.\n`,
          shareScope: 'private',
        }),
      ),
    );
    const NAME_MESSAGE =
      "This skill's name looks like it contains a secret (a GitHub token). Rename the skill, then share again.";
    // Structured fields carry the redacted name; the person sees a rename ask.
    expect(error).toMatchObject({
      status: 422,
      body: {
        ...EXPECTED,
        skillName: '[redacted name]',
        error: NAME_MESSAGE,
      },
    });
    expect(error instanceof Error && error.message).toBe(NAME_MESSAGE);
    const toolError = libraryWriteError(error);
    expect(toolError).toMatchObject({
      message: NAME_MESSAGE,
      details: { skill_name: '[redacted name]' },
    });
    expect(JSON.stringify([error, toolError])).not.toContain(SENTINEL);
    // The refusal payload carries '[redacted name]' only, never the raw name.
    const rawName = `deploy ${SENTINEL}`;
    const payload = (error as { body?: unknown }).body;
    expect(payload).toMatchObject({ skillName: '[redacted name]' });
    expect(JSON.stringify(payload)).not.toContain(rawName);

    // Served over the v1 route, the 422 body is the same.
    const response = await v1Create(
      request(
        'POST',
        JSON.stringify({
          rawSkill: `---\nname: deploy ${SENTINEL}\n---\nDeploy.\n`,
          shareScope: 'private',
        }),
      ),
      { params: Promise.resolve({ brandNamespace: 'canopy' }) } as never,
    );
    expect(await refusalBody(response)).toMatchObject({
      skillName: '[redacted name]',
      error: NAME_MESSAGE,
    });
  });

  it.each([
    ['resent unchanged', { rawSkill: SKILL }],
    ['made private', { rawSkill: SKILL, shareScope: 'private' }],
    [
      'made private keeping its stored package',
      { rawSkill: SKILL, shareScope: 'private', preservePackage: true },
    ],
    [
      'with its public link revoked',
      {
        rawSkill: SKILL,
        revokePublicShare: {
          externalId: '7b2c4d6e-8f0a-4b1c-9d2e-3f4a5b6c7d8e',
          updatedAt: '2026-11-01T00:00:00.000Z',
        },
      },
    ],
    [
      'made private with its public link revoked',
      {
        rawSkill: SKILL,
        shareScope: 'private',
        revokePublicShare: {
          externalId: '7b2c4d6e-8f0a-4b1c-9d2e-3f4a5b6c7d8e',
          updatedAt: '2026-11-01T00:00:00.000Z',
        },
      },
    ],
  ])(
    'never rescans a stored skill: its text %s still goes through',
    async (_case, body) => {
      db.storedContentHash = hashRawSkill(SKILL);
      // Past the secret check the service opens its write transaction, which
      // this database refuses: the error is that write, not a 422.
      const error = await caught(() =>
        updateSharedSkill(user, SKILL_ID, JSON.stringify(body)),
      );
      expect(error).not.toMatchObject({ status: 422 });
      expect(db.calls).toContain('$transaction');
    },
  );

  it('still shares skill text that only names a placeholder', async () => {
    const error = await caught(() =>
      createSharedSkill(
        user,
        JSON.stringify({ rawSkill: PLACEHOLDER_SKILL, shareScope: 'private' }),
      ),
    );
    expect(error).not.toMatchObject({ status: 422 });
    expect(db.calls).toContain('customSkill.findFirst');
  });
});

describe('hosted single-skill share refuses a bare npm token (CAN-7475)', () => {
  const NPM_TOKEN = `np${'m'}_${'Q'.repeat(36)}`;

  it('createSharedSkill refuses before any database call, naming the rule only', async () => {
    const error = await caught(() =>
      createSharedSkill(
        user,
        JSON.stringify({
          rawSkill: `---\nname: deploy-helper\ndescription: Deploys.\n---\nPublish with ${NPM_TOKEN}.\n`,
          shareScope: 'private',
        }),
      ),
    );
    expect(error).toMatchObject({
      status: 422,
      body: { ...EXPECTED, rule: 'npm_token' },
    });
    expect(JSON.stringify(error)).not.toContain(NPM_TOKEN);
    expect(logged.join('\n')).not.toContain(NPM_TOKEN);
    expect(db.calls).toEqual([]);
  });

  it("still shares skill text that only names npm's own variables", async () => {
    const error = await caught(() =>
      createSharedSkill(
        user,
        JSON.stringify({
          rawSkill:
            '---\nname: deploy-helper\n---\nSet npm_config_registry, then run npm publish.\n',
          shareScope: 'private',
        }),
      ),
    );
    expect(error).not.toMatchObject({ status: 422 });
    expect(db.calls).toContain('customSkill.findFirst');
  });
});

describe('hosted skill package attachment refuses a file the desktop holds back (CAN-7482)', () => {
  const UPLOAD_ID = '8c1d2e3f-4a5b-4c6d-8e7f-9a0b1c2d3e4f';
  const DIGEST = `pp:v1:${'A'.repeat(43)}`;
  const CLEAN_SKILL =
    '---\nname: deploy-helper\ndescription: Deploys.\n---\nRun the deploy script.\n';
  // A literal the package rule lets through and the shared check refuses.
  const LITERAL = `NPM_TOKEN=${'Z'.repeat(16)}`;
  const encode = (text: string): Uint8Array => new TextEncoder().encode(text);
  const sha = (bytes: Uint8Array): string =>
    createHash('sha256').update(bytes).digest('hex');

  function stagePackage(notes: string): void {
    const files = [
      { path: 'SKILL.md', content: encode(CLEAN_SKILL) },
      { path: 'references/notes.md', content: encode(notes) },
    ];
    const entries = files.map((file) => ({
      path: file.path,
      sha256: sha(file.content),
      size: file.content.byteLength,
      mode: 'read',
    }));
    const manifest = {
      version: 1,
      pipelineContentHash: hashRawSkill(CLEAN_SKILL),
      resources: [
        {
          id: 'deploy-helper',
          kind: 'standalone_skill',
          displayName: 'deploy-helper',
          sourceLabel: 'Custom',
          sourceVisibility: 'private',
          invocationKeys: ['/deploy-helper'],
          dependencyResourceIds: [],
          trees: [
            {
              provider: 'claude',
              runtimeKind: 'standalone_skill',
              rootName: 'deploy-helper',
              entries,
            },
          ],
        },
      ],
      bindings: [{ target: 'subject', resourceIds: ['deploy-helper'] }],
      environmentRequirements: [],
      totalFiles: entries.length,
      totalBytes: entries.reduce((sum, file) => sum + file.size, 0),
    };
    db.storedContentHash = hashRawSkill(CLEAN_SKILL);
    db.answers = {
      'customSkill.findFirst': () => null,
      'customSkill.create': () => ({
        id: 1,
        externalId: SKILL_ID,
        name: 'deploy-helper',
      }),
      'customSkillRevision.create': () => ({}),
      'customSkill.updateMany': () => ({ count: 1 }),
      $executeRaw: () => 1,
      'pipelinePackageUpload.findFirst': () => ({
        externalId: UPLOAD_ID,
        committedPackage: {
          id: 9,
          digest: DIGEST,
          pipelineContentHash: hashRawSkill(CLEAN_SKILL),
          manifest,
        },
      }),
      'capabilityBlob.findMany': () =>
        files.map((file) => ({
          sha256: sha(file.content),
          content: file.content,
        })),
    };
  }

  const packageFields = {
    capabilityPackage: { digest: DIGEST },
    committedPackageUploadId: UPLOAD_ID,
  };
  const createBody = (extra: Record<string, unknown> = {}): string =>
    JSON.stringify({
      rawSkill: CLEAN_SKILL,
      shareScope: 'private',
      expectedAudience: 'private',
      ...packageFields,
      ...extra,
    });
  const REFUSED = {
    code: 'collection_skill_secret_detected',
    skillName: 'deploy-helper',
    file: 'references/notes.md',
    rule: 'env_assignment',
  };

  afterEach(() => {
    expect(logged.join('\n')).not.toContain(LITERAL);
  });

  it('refuses a private cloud copy whose supporting file holds a literal credential, before it links the package', async () => {
    stagePackage(`Run with ${LITERAL} set.\n`);
    const error = await caught(() => createSharedSkill(user, createBody()));
    expect(error).toMatchObject({ status: 422, body: REFUSED });
    expect(error instanceof Error && error.message).toBe(
      'The skill "deploy-helper" looks like it contains a secret (a credential variable in references/notes.md). Remove it, or replace it with a placeholder such as ${{ secrets.NAME }}, then share again.',
    );
    expect(JSON.stringify(error)).not.toContain(LITERAL);
    expect(db.calls).not.toContain('customSkillPackageLink.upsert');
  });

  it('refuses the same file when a package is attached to a team skill on update', async () => {
    stagePackage(`Run with ${LITERAL} set.\n`);
    db.storedContentHash = hashRawSkill(
      '---\nname: deploy-helper\n---\nOld.\n',
    );
    const error = await caught(() =>
      updateSharedSkill(
        user,
        SKILL_ID,
        JSON.stringify({
          rawSkill: CLEAN_SKILL,
          shareScope: 'team',
          teamId: TEAM_ID,
          ...packageFields,
        }),
      ),
    );
    expect(error).toMatchObject({ status: 422, body: REFUSED });
    expect(db.calls).not.toContain('customSkillPackageLink.upsert');
  });

  it('POST /api/v1/[brand]/skills answers 422 with code, skill, file and rule only', async () => {
    stagePackage(`Connect to postgres://admin:${'Z'.repeat(16)}@db/app.\n`);
    const response = await v1Create(request('POST', createBody()), {
      params: Promise.resolve({ brandNamespace: 'canopy' }),
    } as never);
    const body = await refusalBody(response);
    expect(Object.keys(body).sort()).toEqual(
      ['code', 'error', 'file', 'rule', 'skillName'].sort(),
    );
    expect(body).toMatchObject({ ...REFUSED, rule: 'url_credentials' });
    expect(JSON.stringify(body)).not.toContain('Z'.repeat(16));
  });

  it('still attaches a package whose files only name placeholders', async () => {
    stagePackage(
      'Run with NPM_TOKEN=${NPM_TOKEN} set, or ${{ secrets.NPM_TOKEN }}.\n',
    );
    // Past the checks the attachment writes its link, which this database
    // refuses: the error is that write, not a 422.
    const error = await caught(() => createSharedSkill(user, createBody()));
    expect(error).not.toMatchObject({ status: 422 });
    expect(db.calls).toContain('customSkillPackageLink.upsert');
  });
});
