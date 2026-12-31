const OWNER_ID = 7;
const SKILL_ID = '6a1f3b2c-8d4e-4f5a-9b6c-1d2e3f4a5b6c';
const TEAM_ID = '4e5f6a7b-8c9d-4e0f-9a1b-2c3d4e5f6a7b';

const mockDb = {
  calls: [] as string[],
  answers: {} as Record<string, () => unknown>,
};
const mockUser: CurrentCanopyApiUser = {
  apiKeyId: 1,
  apiKeySource: 'MANUAL',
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
  personalOrganizationId: null,
  personalOrganizationExternalId: null,
  organizationExternalIds: [],
  organizationTeamExternalIds: [],
};

jest.mock('server-only', () => ({}));
jest.mock('@/lib/prisma', () => {
  const call = (name: string) => async (): Promise<unknown> => {
    mockDb.calls.push(name);
    const answer = mockDb.answers[name];
    if (answer === undefined) throw new Error(`unexpected ${name}`);
    return answer();
  };
  const prisma: object = new Proxy(
    {},
    {
      get: (_target, key: string) => {
        if (key === '$transaction')
          return (work: (tx: unknown) => Promise<unknown>) => {
            mockDb.calls.push(key);
            return work(prisma);
          };
        if (key.startsWith('$')) return call(key);
        return new Proxy(
          {},
          { get: (_model, method: string) => call(`${key}.${method}`) },
        );
      },
    },
  );
  return { prisma };
});
jest.mock('@/lib/observability/api-route', () => ({
  v1Route: (_name: string, handler: unknown) => handler,
  adminRoute: (_name: string, handler: unknown) => handler,
}));
jest.mock('@/lib/brand', () => ({
  requireBrandForRoute: async () => ({ namespace: 'canopy' }),
}));
jest.mock('@/lib/canopy-api-auth', () => ({
  ...jest.requireActual('@/lib/canopy-api-auth'),
  getCurrentCanopyApiUser: async () => ({ ok: true, user: mockUser }),
}));
jest.mock('@/lib/admin/resource-route-support', () => ({
  requireAdminResourceApiUser: async () => mockUser,
}));
jest.mock('@/lib/pipelines/pipeline-package-auth', () => ({
  readPipelinePackageClientVersion: () => null,
}));

import { createHash } from 'node:crypto';
import type { CurrentCanopyApiUser } from '@/lib/canopy-api-auth';
import { libraryWriteError } from '@/lib/mcp-server/tools/library/write-common';
import { createSharedSkill } from '../skill-service';
import { hashRawSkill } from '../skill-parser';
import { POST } from '@/app/api/v1/[brandNamespace]/skills/route';
import { PUT } from '@/app/api/v1/[brandNamespace]/skills/[skillId]/route';
import { PUT as ADMIN_PUT } from '@/app/api/admin/skills/[skillId]/route';

const GITHUB_TOKEN = `gh${'p'}_${'Q'.repeat(30)}`;
const NPM_TOKEN = `np${'m'}_${'Q'.repeat(36)}`;
const PASSWORD = 'Z'.repeat(16);

const skill = (text: string, name = 'deploy-helper'): string =>
  `---\nname: ${name}\ndescription: Deploys.\n---\n${text}\n`;
const SKILL = skill(`Use ${GITHUB_TOKEN} to deploy.`);
const stored = (rawSkill: string): void => {
  mockDb.answers['customSkill.findUnique'] = () => ({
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
    contentHash: hashRawSkill(rawSkill),
  });
};

const params = Promise.resolve({ brandNamespace: 'canopy', skillId: SKILL_ID });
const request = (method: string, body: object): Request =>
  new Request('https://example.test/api', {
    method,
    body: JSON.stringify(body),
  });
const create = (body: object): Promise<Response> =>
  POST(request('POST', { shareScope: 'private', ...body }), { params });
const update = (body: object): Promise<Response> =>
  PUT(request('PUT', body), { params });
const adminUpdate = (body: object): Promise<Response> =>
  ADMIN_PUT(request('PUT', body), { params });

const expectRefused = async (
  answer: Promise<Response>,
  expected: object,
): Promise<void> => {
  const response = await answer;
  expect(response.status).toBe(422);
  const text = await response.text();
  for (const secret of [GITHUB_TOKEN, NPM_TOKEN, PASSWORD])
    expect(text).not.toContain(secret);
  expect(JSON.parse(text)).toEqual({
    code: 'collection_skill_secret_detected',
    skillName: 'deploy-helper',
    file: 'SKILL.md',
    rule: 'github_token',
    error: expect.stringContaining('looks like it contains a secret'),
    ...expected,
  });
};
const reaches = async (
  answer: Promise<Response>,
  call: string,
): Promise<void> => {
  const status = await answer.then(
    (response) => response.status,
    () => undefined,
  );
  expect(status).not.toBe(422);
  expect(mockDb.calls).toContain(call);
};

let logged: string[] = [];
beforeEach(() => {
  mockDb.calls = [];
  mockDb.answers = {
    'organizationTeam.findFirst': () => ({ id: 5, organizationId: 3 }),
  };
  stored(skill('Old.'));
  logged = [];
  for (const level of ['log', 'info', 'warn', 'error', 'debug'] as const)
    jest.spyOn(console, level).mockImplementation((...args: unknown[]) => {
      logged.push(JSON.stringify(args));
    });
});
afterEach(() => {
  jest.restoreAllMocks();
  for (const secret of [GITHUB_TOKEN, NPM_TOKEN, PASSWORD])
    expect(logged.join('\n')).not.toContain(secret);
});

describe('sharing a skill whose text looks like it holds a secret', () => {
  it.each([
    ['creating it', create, []],
    ['updating it', update, ['customSkill.findUnique']],
    ['an admin updating it', adminUpdate, ['customSkill.findUnique']],
  ])(
    'is refused when %s, before any write, naming only the file and rule',
    async (_case, send, calls) => {
      await expectRefused(send({ rawSkill: SKILL }), {});
      expect(mockDb.calls).toEqual(calls);
    },
  );

  it('is refused for a bare npm token', async () => {
    await expectRefused(
      create({ rawSkill: skill(`Publish with ${NPM_TOKEN}.`) }),
      { rule: 'npm_token' },
    );
    expect(mockDb.calls).toEqual([]);
  });

  it('is refused for text already stored when it would reach a new team', async () => {
    stored(SKILL);
    await expectRefused(
      update({ rawSkill: SKILL, shareScope: 'team', teamId: TEAM_ID }),
      {},
    );
    expect(mockDb.calls).not.toContain('$transaction');
  });

  it.each([
    [
      'its text',
      SKILL,
      'deploy-helper',
      expect.stringContaining('looks like it contains a secret'),
    ],
    [
      'its name',
      skill('Deploy.', `deploy ${GITHUB_TOKEN}`),
      '[redacted name]',
      "This skill's name looks like it contains a secret (a GitHub token). Rename the skill, then share again.",
    ],
  ])(
    'never repeats a secret in %s, to an app or an agent',
    async (_case, rawSkill, skillName, message) => {
      await expectRefused(create({ rawSkill }), { skillName, error: message });
      const error: unknown = await createSharedSkill(
        mockUser,
        JSON.stringify({ rawSkill, shareScope: 'private' }),
      ).catch((caught: unknown) => caught);
      const toolError = libraryWriteError(error);
      expect(toolError).toMatchObject({
        code: 'invalid_argument',
        message,
        details: {
          code: 'collection_skill_secret_detected',
          skill_name: skillName,
          file: 'SKILL.md',
          rule: 'github_token',
        },
      });
      expect(JSON.stringify([error, toolError])).not.toContain(GITHUB_TOKEN);
    },
  );

  const revokePublicShare = {
    externalId: '7b2c4d6e-8f0a-4b1c-9d2e-3f4a5b6c7d8e',
    updatedAt: '2026-11-01T00:00:00.000Z',
  };
  it.each([
    ['resent unchanged', {}],
    ['made private', { shareScope: 'private' }],
    [
      'made private keeping its package',
      { shareScope: 'private', preservePackage: true },
    ],
    ['with its public link revoked', { revokePublicShare }],
    [
      'made private with its public link revoked',
      { shareScope: 'private', revokePublicShare },
    ],
  ])('still goes through for a stored skill %s', async (_case, body) => {
    stored(SKILL);
    await reaches(update({ rawSkill: SKILL, ...body }), '$transaction');
  });

  it.each([
    ['a placeholder', 'Set api_key: ${{ secrets.API_KEY }}'],
    ['npm’s own variables', 'Set npm_config_registry, then run npm publish.'],
  ])('still goes through for text that only names %s', async (_case, text) => {
    await reaches(create({ rawSkill: skill(text) }), 'customSkill.findFirst');
  });
});

describe('attaching a package to a skill', () => {
  const UPLOAD_ID = '8c1d2e3f-4a5b-4c6d-8e7f-9a0b1c2d3e4f';
  const DIGEST = `pp:v1:${'A'.repeat(43)}`;
  const rawSkill = skill('Run the deploy script.');
  const LINK = 'customSkillPackageLink.upsert';
  const attach = {
    rawSkill,
    capabilityPackage: { digest: DIGEST },
    committedPackageUploadId: UPLOAD_ID,
  };
  const createAttached = () =>
    create({ ...attach, expectedAudience: 'private' });

  function stagePackage(notes: string): void {
    const files = Object.entries({
      'SKILL.md': rawSkill,
      'references/notes.md': notes,
    }).map(([path, text]) => {
      const content = new TextEncoder().encode(text);
      const sha256 = createHash('sha256').update(content).digest('hex');
      return { path, sha256, content };
    });
    const entries = files.map(({ path, sha256, content }) => ({
      path,
      sha256,
      size: content.byteLength,
      mode: 'read',
    }));
    const pipelineContentHash = hashRawSkill(rawSkill);
    const manifest = {
      version: 1,
      pipelineContentHash,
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
      totalBytes: entries.reduce((sum, { size }) => sum + size, 0),
    };
    Object.assign(mockDb.answers, {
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
          pipelineContentHash,
          manifest,
        },
      }),
      'capabilityBlob.findMany': () => files,
    });
  }

  it.each([
    [
      'creating a private copy',
      `Run with NPM_TOKEN=${PASSWORD} set.\n`,
      createAttached,
      {
        rule: 'env_assignment',
        error:
          'The skill "deploy-helper" looks like it contains a secret (a credential variable in references/notes.md). Remove it, or replace it with a placeholder such as ${{ secrets.NAME }}, then share again.',
      },
    ],
    [
      'creating one with a password in a URL',
      `Connect to postgres://admin:${PASSWORD}@db/app.\n`,
      createAttached,
      { rule: 'url_credentials' },
    ],
    [
      'updating a skill for a team',
      `Run with NPM_TOKEN=${PASSWORD} set.\n`,
      () => update({ ...attach, shareScope: 'team', teamId: TEAM_ID }),
      { rule: 'env_assignment' },
    ],
  ])(
    'is refused when a file holds a secret on %s',
    async (_case, notes, send, expected) => {
      stagePackage(notes);
      await expectRefused(send(), {
        file: 'references/notes.md',
        ...expected,
      });
      expect(mockDb.calls).not.toContain(LINK);
    },
  );

  it('goes through when its files only name placeholders', async () => {
    stagePackage(
      'Run with NPM_TOKEN=${NPM_TOKEN} set, or ${{ secrets.NPM_TOKEN }}.\n',
    );
    await reaches(createAttached(), LINK);
  });
});
