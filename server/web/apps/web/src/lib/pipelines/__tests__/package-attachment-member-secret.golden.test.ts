const OWNER_ID = 7;
const UPLOAD_ID = '8c1d2e3f-4a5b-4c6d-8e7f-9a0b1c2d3e4f';
const DIGEST = `pp:v1:${'A'.repeat(43)}`;
const CONTENT_HASH = 'c'.repeat(64);
const VALUE = 'Z'.repeat(16);

type Answer = (args?: unknown) => unknown;
const db: {
  calls: { call: string; args: unknown }[];
  answers: Record<string, Answer>;
} = { calls: [], answers: {} };

jest.mock('server-only', () => ({}));
jest.mock('@/lib/prisma', () => {
  const row = {
    id: 1,
    externalId: '2b3c4d5e-6f70-4a81-9b2c-3d4e5f607182',
    name: 'Ops',
  };
  const defaults: Record<string, Answer> = {
    create: () => row,
    upsert: () => row,
    deleteMany: () => ({ count: 0 }),
    findFirst: () => null,
    $executeRaw: () => 1,
  };
  const answer = (call: string, method: string) => async (args: unknown) => {
    db.calls.push({ call, args });
    const found = db.answers[call] ?? defaults[method];
    if (found === undefined) throw new Error(`unexpected ${call}`);
    return found(args);
  };
  const client: unknown = new Proxy(
    {},
    {
      get: (_, name: string) => {
        if (name === '$transaction')
          return (work: (tx: unknown) => unknown) => work(client);
        if (name.startsWith('$')) return answer(name, name);
        return new Proxy(
          {},
          { get: (__, method: string) => answer(`${name}.${method}`, method) },
        );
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
  requireBrandForRoute: async () => ({ namespace: 'canopy' }),
}));
jest.mock('@/lib/canopy-api-auth', () => ({
  ...jest.requireActual('@/lib/canopy-api-auth'),
  getCurrentCanopyApiUser: async () => ({
    ok: true,
    user: {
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
    },
  }),
}));
jest.mock('@/lib/pipelines/pipeline-package-auth', () => ({
  readPipelinePackageClientVersion: () => null,
}));

import { createHash } from 'node:crypto';
import type { Prisma } from '../../../../generated/client';
import {
  applyCapabilityPackageAttachment,
  CAPABILITY_PACKAGE_OWNER_KINDS,
} from '../pipeline-package-service';
import { prisma } from '@/lib/prisma';
import { POST as agentCreate } from '@/app/api/v1/[brandNamespace]/agents/route';
import { POST as automationCreate } from '@/app/api/v1/[brandNamespace]/automations/route';
import { POST as collectionCreate } from '@/app/api/v1/[brandNamespace]/collections/route';
import { POST as pipelineCreate } from '@/app/api/v1/[brandNamespace]/pipelines/route';
import { POST as skillCreate } from '@/app/api/v1/[brandNamespace]/skills/route';
import { POST as templateCreate } from '@/app/api/v1/[brandNamespace]/workspace-template-shares/route';

const tx = prisma as unknown as Prisma.TransactionClient;
const SKILL =
  '---\nname: deploy-helper\ndescription: Deploys.\n---\nRun the deploy script.\n';
const NOTES = 'references/notes.md';
const SECRET_NOTES = `Run with NPM_TOKEN=${VALUE} set.\n`;
const PLACEHOLDER_NOTES =
  'Run with NPM_TOKEN=${NPM_TOKEN} set, or ${{ secrets.NPM_TOKEN }}.\n';

function stagePackage(notes: string, { plugin = false, path = NOTES } = {}) {
  const files = [
    ['SKILL.md', SKILL],
    [path, notes],
  ].map(([name, text = '']) => ({
    path: name,
    content: new TextEncoder().encode(text),
    sha256: createHash('sha256').update(text).digest('hex'),
  }));
  const entries = files.map(({ content, ...file }) => ({
    ...file,
    size: content.byteLength,
    mode: 'read',
  }));
  const rootName = plugin ? 'ops' : 'deploy-helper';
  const resource = {
    id: rootName,
    kind: plugin ? 'plugin_skill' : 'standalone_skill',
    displayName: 'deploy-helper',
    sourceLabel: plugin ? 'Plugin' : 'Custom',
    sourceVisibility: 'private',
    invocationKeys: [plugin ? '/ops:deploy-helper' : '/deploy-helper'],
    dependencyResourceIds: [],
    trees: [
      {
        provider: 'claude',
        runtimeKind: plugin ? 'plugin_fragment' : 'standalone_skill',
        rootName,
        entries,
      },
    ],
  };
  db.answers['pipelinePackageUpload.findFirst'] = () => ({
    externalId: UPLOAD_ID,
    committedPackage: {
      id: 9,
      digest: DIGEST,
      pipelineContentHash: CONTENT_HASH,
      manifest: {
        version: 1,
        pipelineContentHash: CONTENT_HASH,
        resources: [resource],
        bindings: [{ target: 'subject', resourceIds: [resource.id] }],
        environmentRequirements: [],
        totalFiles: entries.length,
        totalBytes: entries.reduce((sum, file) => sum + file.size, 0),
      },
    },
  });
  db.answers['capabilityBlob.findMany'] = () => files;
}

function stageExpiredUpload() {
  const answers = [null, { externalId: UPLOAD_ID }];
  db.answers['pipelinePackageUpload.findFirst'] = () => answers.shift();
}

const called = (name: RegExp) =>
  db.calls.filter(({ call }) => name.test(call)).map(({ args }) => args);
const linkWrites = () => called(/Package\w*Link\.(upsert|create)/);
const filesRead = () => called(/^capabilityBlob\./);

const REFUSED = {
  code: 'collection_skill_secret_detected',
  skillName: 'deploy-helper',
  file: NOTES,
  rule: 'env_assignment',
  error:
    'The skill "deploy-helper" looks like it contains a secret (a credential variable in references/notes.md). Remove it, or replace it with a placeholder such as ${{ secrets.NAME }}, then share again.',
};

type Attachment = Parameters<typeof applyCapabilityPackageAttachment>[1];
const attach = (
  kind: Attachment['owner']['kind'],
  patch: Partial<Attachment> = {},
) =>
  applyCapabilityPackageAttachment(tx, {
    owner: { kind, subjectId: 1 },
    ownerUserId: OWNER_ID,
    distributionMode: 'package',
    expectedDigest: DIGEST,
    committedPackageUploadId: UPLOAD_ID,
    contentHash: CONTENT_HASH,
    ...patch,
  });

let spies: jest.SpyInstance[] = [];
beforeEach(() => {
  db.calls = [];
  db.answers = {};
  spies = (['log', 'info', 'warn', 'error', 'debug'] as const).map((level) =>
    jest.spyOn(console, level).mockImplementation(() => undefined),
  );
});
afterEach(() => {
  const logged = spies.flatMap((spy) => spy.mock.calls);
  for (const spy of spies) spy.mockRestore();
  expect(JSON.stringify(logged)).not.toContain(VALUE);
});

describe('attaching a package (CAN-7596)', () => {
  it.each(CAPABILITY_PACKAGE_OWNER_KINDS)(
    'refuses a literal credential in a file for a %s, and links one that only names placeholders',
    async (kind) => {
      stagePackage(SECRET_NOTES);
      const refusal = await attach(kind).catch((error: unknown) => error);
      expect(refusal).toMatchObject({
        status: 422,
        code: REFUSED.code,
        message: REFUSED.error,
        body: REFUSED,
      });
      expect(JSON.stringify(refusal)).not.toContain(VALUE);
      expect(linkWrites()).toEqual([]);

      stagePackage(PLACEHOLDER_NOTES);
      await attach(kind);
      expect(linkWrites()).toEqual([
        expect.objectContaining({ update: { packageId: 9 } }),
      ]);
      expect(called(/^pipelinePackageUpload\./)[0]).toMatchObject({
        where: {
          externalId: UPLOAD_ID,
          ownerUserId: OWNER_ID,
          state: 'COMMITTED',
          expiresAt: { gt: expect.any(Date) },
        },
      });
    },
  );

  it.each<[string, string, Parameters<typeof stagePackage>[1], object]>([
    [
      'a password in a URL',
      `Connect to postgres://admin:${VALUE}@db/app.\n`,
      {},
      { rule: 'url_credentials' },
    ],
    [
      'a credential behind a JSON escape',
      `{"note":"Run with NPM\\u005fTOKEN=${VALUE} set."}\n`,
      { path: 'references/config.json' },
      { file: 'references/config.json', rule: 'env_assignment' },
    ],
    [
      'JSON nested too deeply to check',
      `${'['.repeat(20_000)}${']'.repeat(20_000)}\n`,
      { path: 'references/deep.json' },
      { file: 'references/deep.json', rule: 'unreadable' },
    ],
    [
      "a credential in a plugin's file, naming the plugin",
      SECRET_NOTES,
      { plugin: true },
      { skillName: 'ops', error: expect.stringContaining('The plugin "ops"') },
    ],
    [
      'a credential in a file whose name holds one too, naming neither',
      SECRET_NOTES,
      { path: `NPM_TOKEN=${VALUE}` },
      { file: '[redacted path]' },
    ],
  ])('refuses %s', async (_, notes, options, body) => {
    stagePackage(notes, options);
    const refusal = await attach('pipeline').catch((error: unknown) => error);
    expect(refusal).toMatchObject({ status: 422, body });
    expect(JSON.stringify(refusal)).not.toContain(VALUE);
    expect(linkWrites()).toEqual([]);
  });

  it('refuses the secret before a package that is not the one its owner names', async () => {
    const other = { contentHash: 'd'.repeat(64) };
    stagePackage(SECRET_NOTES);
    await expect(attach('agent', other)).rejects.toMatchObject({ status: 422 });
    stagePackage(PLACEHOLDER_NOTES);
    await expect(attach('agent', other)).rejects.toMatchObject({
      status: 409,
      code: 'pipeline_package_content_hash_mismatch',
    });
    await expect(
      attach('agent', { expectedDigest: 'other' }),
    ).rejects.toMatchObject({
      status: 409,
      code: 'pipeline_package_digest_mismatch',
    });
    expect(linkWrites()).toEqual([]);
  });

  it('reads no file for an upload it cannot use, or a share of the definition only', async () => {
    const upload = { committedPackageUploadId: undefined };
    const definition = { distributionMode: 'definition_only' } as const;
    await expect(attach('agent')).rejects.toMatchObject({
      status: 400,
      code: undefined,
    });
    stagePackage(SECRET_NOTES);
    await expect(attach('agent', upload)).rejects.toMatchObject({
      status: 400,
    });
    await expect(attach('agent', definition)).rejects.toMatchObject({
      status: 400,
    });
    await attach('agent', { ...definition, ...upload });
    expect(called(/^customAgentPackageLink\.deleteMany/)).toHaveLength(1);
    expect(filesRead()).toEqual([]);
  });
});

describe('sharing with a package over the API (CAN-7596)', () => {
  const upload = { committedPackageUploadId: UPLOAD_ID };
  const capabilityPackage = { digest: DIGEST };
  const shared = { shareScope: 'private', ...upload, capabilityPackage };
  const ops = { name: 'Ops', description: 'Ops kit' };

  const ROUTES: [
    string,
    (request: Request, context: never) => Promise<Response>,
    object,
  ][] = [
    [
      'agent',
      agentCreate,
      {
        ...shared,
        agent: {
          version: 1,
          id: 'agent_model_ops',
          name: 'Ops',
          baseModel: 'sonnet',
          instructions: 'Deploy carefully.',
          plugins: [],
        },
      },
    ],
    [
      'collection',
      collectionCreate,
      {
        ...shared,
        rawCollection: JSON.stringify({ version: 1, ...ops, items: [] }),
      },
    ],
    [
      'automation',
      automationCreate,
      {
        shareScope: 'private',
        ...upload,
        automation: {
          version: 5,
          name: 'Review',
          description: 'Review the changes',
          trigger: { kind: 'cron', expression: '0 9 * * *', timezone: 'local' },
          action: {
            type: 'worktree_prompt',
            target: { kind: 'workspace' },
            prompt: 'Review the changes',
            plugins: [],
          },
          hasRunCondition: false,
          capabilityPackage: { version: 1, digest: DIGEST },
        },
      },
    ],
    [
      'blueprint',
      templateCreate,
      {
        ...upload,
        capabilityPackage,
        document: {
          version: 2,
          ...ops,
          instructions: '',
          plugins: [],
          customSkills: [],
          starterPrompts: [],
        },
      },
    ],
    [
      'skill',
      skillCreate,
      { ...shared, rawSkill: SKILL, expectedAudience: 'private' },
    ],
    [
      'pipeline',
      pipelineCreate,
      {
        shareScope: 'private',
        ...upload,
        distributionMode: 'package',
        rawPipeline:
          'name: Hello\nscope: global\non: dispatch\njobs:\n  hello:\n    steps:\n      - run: echo hello\n',
      },
    ],
  ];

  it.each(ROUTES)(
    'answers a %s with the refusal alone, and an expired upload with its 400',
    async (owner, create, body) => {
      const post = async () => {
        const request = new Request('https://example.test/api', {
          method: 'POST',
          body: JSON.stringify(body),
          headers: { 'content-type': 'application/json' },
        });
        const params = Promise.resolve({ brandNamespace: 'canopy' });
        const response: Response = await Reflect.apply(create, undefined, [
          request,
          { params },
        ]);
        return [response.status, await response.json()];
      };
      stagePackage(SECRET_NOTES);
      expect(await post()).toEqual([422, REFUSED]);
      expect(linkWrites()).toEqual([]);

      db.calls = [];
      stageExpiredUpload();
      expect(await post()).toEqual([
        400,
        expect.objectContaining({
          error: 'Committed package upload is invalid or expired',
          ...(owner !== 'pipeline' && {
            code: 'pipeline_package_upload_expired',
          }),
        }),
      ]);
      expect(filesRead()).toEqual([]);
    },
  );
});
