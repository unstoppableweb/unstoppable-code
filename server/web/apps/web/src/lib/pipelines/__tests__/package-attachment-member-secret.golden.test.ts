/**
 * CAN-7596: every hosted package attachment runs the desktop's shared member
 * check on the package's skill and plugin files before it links the package,
 * whichever subject carries it: a pipeline, an automation, a skill, an agent,
 * a collection or a blueprint. A file the check catches is refused with the
 * skill share's 422 `collection_skill_secret_detected`, naming the skill or
 * plugin, file and rule, and the matched text is in no body, error or log
 * line. Each owner's v1 create route answers that 422, and a known package
 * refusal such as an expired upload answers its own status instead of 500.
 */
const OWNER_ID = 7;
const UPLOAD_ID = '8c1d2e3f-4a5b-4c6d-8e7f-9a0b1c2d3e4f';
const DIGEST = `pp:v1:${'A'.repeat(43)}`;
const CONTENT_HASH = 'c'.repeat(64);
// Built at runtime so no secret-shaped literal is committed: the package rule
// lets it through and only the shared check refuses it.
const LITERAL_VALUE = 'Z'.repeat(16);
const LITERAL = `NPM_TOKEN=${LITERAL_VALUE}`;

const db = {
  calls: [] as string[],
  answers: {} as Record<string, () => unknown>,
};

jest.mock('server-only', () => ({}));
jest.mock('@/lib/prisma', () => {
  // Records every call; only the answers a test stages resolve.
  const model = (name: string): unknown =>
    new Proxy(
      {},
      {
        get: (_target, method: string) => (): Promise<unknown> => {
          db.calls.push(`${name}.${method}`);
          const answer = db.answers[`${name}.${method}`];
          if (answer !== undefined) return Promise.resolve(answer());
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
        if (key.startsWith('$'))
          return (): Promise<unknown> => {
            db.calls.push(key);
            const answer = db.answers[key];
            return answer === undefined
              ? Promise.reject(new Error(`unexpected ${key}`))
              : Promise.resolve(answer());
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
jest.mock('@/lib/feature-flags/agents', () => ({
  isCanopySharedCustomAgentsEnabledForApiUser: () => Promise.resolve(true),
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

import { createHash } from 'node:crypto';
import type { Prisma } from '../../../../generated/client';
import {
  applyCapabilityPackageAttachment,
  CAPABILITY_PACKAGE_OWNER_KINDS,
  type CapabilityPackageOwnerKind,
} from '../pipeline-package-service';
import { prisma } from '@/lib/prisma';
import { POST as agentCreate } from '@/app/api/v1/[brandNamespace]/agents/route';
import { POST as automationCreate } from '@/app/api/v1/[brandNamespace]/automations/route';
import { POST as collectionCreate } from '@/app/api/v1/[brandNamespace]/collections/route';
import { POST as pipelineCreate } from '@/app/api/v1/[brandNamespace]/pipelines/route';
import { POST as skillCreate } from '@/app/api/v1/[brandNamespace]/skills/route';
import { POST as templateCreate } from '@/app/api/v1/[brandNamespace]/workspace-template-shares/route';

const tx = prisma as unknown as Prisma.TransactionClient;
const encode = (text: string): Uint8Array => new TextEncoder().encode(text);
const sha = (bytes: Uint8Array): string =>
  createHash('sha256').update(bytes).digest('hex');

const CLEAN_SKILL =
  '---\nname: deploy-helper\ndescription: Deploys.\n---\nRun the deploy script.\n';
const PLACEHOLDER_NOTES =
  'Run with NPM_TOKEN=${NPM_TOKEN} set, or ${{ secrets.NPM_TOKEN }}.\n';

/**
 * Stages a committed upload whose package carries one skill (or a plugin's
 * skill) with a supporting file holding `notes`, and the blobs it names.
 */
function stagePackage(
  notes: string,
  options: { plugin?: boolean; notesPath?: string } = {},
): void {
  const files = [
    { path: 'SKILL.md', content: encode(CLEAN_SKILL) },
    {
      path: options.notesPath ?? 'references/notes.md',
      content: encode(notes),
    },
  ];
  const entries = files.map((file) => ({
    path: file.path,
    sha256: sha(file.content),
    size: file.content.byteLength,
    mode: 'read',
  }));
  const resource = options.plugin
    ? {
        id: 'ops-plugin',
        kind: 'plugin_skill',
        displayName: 'deploy-helper',
        sourceLabel: 'Plugin',
        sourceVisibility: 'private',
        invocationKeys: ['/ops:deploy-helper'],
        dependencyResourceIds: [],
        trees: [
          {
            provider: 'claude',
            runtimeKind: 'plugin_fragment',
            rootName: 'ops',
            entries,
          },
        ],
      }
    : {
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
      };
  const manifest = {
    version: 1,
    pipelineContentHash: CONTENT_HASH,
    resources: [resource],
    bindings: [{ target: 'subject', resourceIds: [resource.id] }],
    environmentRequirements: [],
    totalFiles: entries.length,
    totalBytes: entries.reduce((sum, file) => sum + file.size, 0),
  };
  db.answers['pipelinePackageUpload.findFirst'] = () => ({
    externalId: UPLOAD_ID,
    committedPackage: {
      id: 9,
      digest: DIGEST,
      pipelineContentHash: CONTENT_HASH,
      manifest,
    },
  });
  db.answers['capabilityBlob.findMany'] = () =>
    files.map((file) => ({ sha256: sha(file.content), content: file.content }));
}

/** An upload that is committed but expired: it isn't live, only expired. */
function stageExpiredUpload(): void {
  let lookups = 0;
  db.answers['pipelinePackageUpload.findFirst'] = () => {
    lookups += 1;
    return lookups === 1 ? null : { externalId: UPLOAD_ID };
  };
}

const linkWrites = (): string[] =>
  db.calls.filter((call) => /Package\w*Link\.(upsert|create)/.test(call));

const REFUSED = {
  code: 'collection_skill_secret_detected',
  skillName: 'deploy-helper',
  file: 'references/notes.md',
  rule: 'env_assignment',
};
const SKILL_MESSAGE =
  'The skill "deploy-helper" looks like it contains a secret (a credential variable in references/notes.md). Remove it, or replace it with a placeholder such as ${{ secrets.NAME }}, then share again.';

let logged: string[] = [];
let spies: jest.SpyInstance[] = [];
beforeEach(() => {
  db.calls = [];
  db.answers = {};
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
  // The matched text never reaches a log line on any path.
  expect(logged.join('\n')).not.toContain(LITERAL_VALUE);
});

async function caught(call: () => Promise<unknown>): Promise<unknown> {
  return call().then(
    () => undefined,
    (error: unknown) => error,
  );
}

function attach(
  kind: CapabilityPackageOwnerKind,
  contentHash = CONTENT_HASH,
): Promise<void> {
  return applyCapabilityPackageAttachment(tx, {
    owner: { kind, subjectId: 1 },
    ownerUserId: OWNER_ID,
    distributionMode: 'package',
    expectedDigest: DIGEST,
    committedPackageUploadId: UPLOAD_ID,
    contentHash,
  });
}

// Every owner but a shared container, which attaches through its own
// publish (CAN-7599).
const OWNERS = CAPABILITY_PACKAGE_OWNER_KINDS.filter(
  (kind) => kind !== 'shared-container',
);

describe('every package attachment refuses a skill or plugin file the shared member check catches (CAN-7596)', () => {
  it('covers every owner but a shared container', () => {
    expect([...OWNERS].sort()).toEqual(
      [
        'agent',
        'automation',
        'blueprint',
        'collection',
        'pipeline',
        'skill',
      ].sort(),
    );
  });

  it.each(OWNERS)(
    'a %s attachment whose supporting file holds a literal credential is refused before the link is written',
    async (kind) => {
      stagePackage(`Run with ${LITERAL} set.\n`);
      const error = await caught(() => attach(kind));
      expect(error).toMatchObject({
        status: 422,
        code: 'collection_skill_secret_detected',
        body: { ...REFUSED, error: SKILL_MESSAGE },
      });
      expect(error instanceof Error && error.message).toBe(SKILL_MESSAGE);
      expect(JSON.stringify(error)).not.toContain(LITERAL_VALUE);
      expect(linkWrites()).toEqual([]);
    },
  );

  it.each(OWNERS)(
    'a %s attachment whose files only name placeholders is still linked',
    async (kind) => {
      stagePackage(PLACEHOLDER_NOTES);
      // Past the checks the attachment writes its link, which this database
      // refuses: the error is that write, not a refusal.
      const error = await caught(() => attach(kind));
      expect(error).not.toMatchObject({ status: 422 });
      expect(linkWrites()).toHaveLength(1);
    },
  );

  it.each([
    [
      'a password in a URL',
      `Connect to postgres://admin:${LITERAL_VALUE}@db/app.\n`,
      'url_credentials',
    ],
    [
      'a credential behind a JSON escape',
      `{"note":"Run with NPM\\u005fTOKEN=${LITERAL_VALUE} set."}\n`,
      'env_assignment',
    ],
  ])('refuses %s, naming the rule only', async (_label, notes, rule) => {
    stagePackage(notes, { notesPath: 'references/config.json' });
    const error = await caught(() => attach('pipeline'));
    expect(error).toMatchObject({
      status: 422,
      body: { ...REFUSED, file: 'references/config.json', rule },
    });
    expect(JSON.stringify(error)).not.toContain(LITERAL_VALUE);
    expect(linkWrites()).toEqual([]);
  });

  it('refuses JSON nested too deeply to check, as the desktop does', async () => {
    stagePackage(`${'['.repeat(20_000)}${']'.repeat(20_000)}\n`, {
      notesPath: 'references/deep.json',
    });
    const error = await caught(() => attach('agent'));
    expect(error).toMatchObject({
      status: 422,
      body: { ...REFUSED, file: 'references/deep.json', rule: 'unreadable' },
    });
    expect(linkWrites()).toEqual([]);
  });

  it("names a plugin's file by its plugin", async () => {
    stagePackage(`Run with ${LITERAL} set.\n`, { plugin: true });
    const error = await caught(() => attach('collection'));
    expect(error).toMatchObject({
      status: 422,
      body: { ...REFUSED, skillName: 'ops' },
    });
    expect(error instanceof Error && error.message).toContain(
      'The plugin "ops"',
    );
    expect(linkWrites()).toEqual([]);
  });

  it('answers the refusal, not the 409, for a package that also fails its content hash', async () => {
    stagePackage(`Run with ${LITERAL} set.\n`);
    const error = await caught(() => attach('agent', 'd'.repeat(64)));
    expect(error).toMatchObject({ status: 422, body: REFUSED });
  });

  it('keeps the 409 for a clean package that fails its content hash', async () => {
    stagePackage(PLACEHOLDER_NOTES);
    const error = await caught(() => attach('agent', 'd'.repeat(64)));
    expect(error).toMatchObject({
      status: 409,
      code: 'pipeline_package_content_hash_mismatch',
    });
    expect(linkWrites()).toEqual([]);
  });

  it('fails an expired upload with its 400, reading no file', async () => {
    stageExpiredUpload();
    const error = await caught(() => attach('blueprint'));
    expect(error).toMatchObject({
      status: 400,
      code: 'pipeline_package_upload_expired',
    });
    expect(db.calls).not.toContain('capabilityBlob.findMany');
  });

  it('reads no file for a definition-only share', async () => {
    stagePackage(`Run with ${LITERAL} set.\n`);
    db.answers['customAgentPackageLink.deleteMany'] = () => ({ count: 0 });
    await applyCapabilityPackageAttachment(tx, {
      owner: { kind: 'agent', subjectId: 1 },
      ownerUserId: OWNER_ID,
      distributionMode: 'definition_only',
    });
    expect(db.calls).not.toContain('pipelinePackageUpload.findFirst');
    expect(db.calls).not.toContain('capabilityBlob.findMany');
  });
});

describe("each owner's v1 create route answers the refusal (CAN-7596)", () => {
  const params = { params: Promise.resolve({ brandNamespace: 'canopy' }) };
  const packageFields = {
    capabilityPackage: { digest: DIGEST },
    committedPackageUploadId: UPLOAD_ID,
  };
  const post = (body: unknown): Request =>
    new Request('https://example.test/api', {
      method: 'POST',
      body: JSON.stringify(body),
      headers: { 'content-type': 'application/json' },
    });
  const created = (id: number) => () => ({
    id,
    externalId: '2b3c4d5e-6f70-4a81-9b2c-3d4e5f607182',
    name: 'Ops',
  });

  const ROUTES: ReadonlyArray<
    readonly [string, () => Promise<Response>, () => void]
  > = [
    [
      'agent',
      () =>
        agentCreate(
          post({
            agent: {
              version: 1,
              id: 'agent_model_ops',
              name: 'Ops',
              baseModel: 'sonnet',
              instructions: 'Deploy carefully.',
              plugins: [],
            },
            shareScope: 'private',
            ...packageFields,
          }),
          params as never,
        ),
      () => {
        db.answers['customAgent.create'] = created(1);
        db.answers['customAgentRevision.create'] = () => ({});
      },
    ],
    [
      'collection',
      () =>
        collectionCreate(
          post({
            rawCollection: JSON.stringify({
              version: 1,
              name: 'Ops',
              description: 'Ops kit',
              items: [],
            }),
            shareScope: 'private',
            ...packageFields,
          }),
          params as never,
        ),
      () => {
        db.answers['skillCollection.create'] = created(1);
        db.answers['skillCollectionRevision.create'] = () => ({});
      },
    ],
    [
      'pipeline',
      () =>
        pipelineCreate(
          post({
            rawPipeline:
              'name: Hello\nscope: global\non: dispatch\njobs:\n  hello:\n    steps:\n      - run: echo hello\n',
            shareScope: 'private',
            distributionMode: 'package',
            committedPackageUploadId: UPLOAD_ID,
          }),
          params as never,
        ),
      () => {
        db.answers['pipeline.create'] = created(1);
        db.answers['pipelineRevision.create'] = () => ({});
      },
    ],
    [
      'automation',
      () =>
        automationCreate(
          post({
            automation: {
              version: 5,
              name: 'Review',
              description: 'Review the changes',
              trigger: {
                kind: 'cron',
                expression: '0 9 * * *',
                timezone: 'local',
              },
              action: {
                type: 'worktree_prompt',
                target: { kind: 'workspace' },
                prompt: 'Review the changes',
                plugins: [],
              },
              hasRunCondition: false,
              capabilityPackage: { version: 1, digest: DIGEST },
            },
            shareScope: 'private',
            committedPackageUploadId: UPLOAD_ID,
          }),
          params as never,
        ),
      () => {
        db.answers['automation.findFirst'] = () => null;
        db.answers['automation.create'] = created(1);
        db.answers['automationRevision.create'] = () => ({});
      },
    ],
    [
      'blueprint',
      () =>
        templateCreate(
          post({
            document: {
              version: 2,
              name: 'Ops',
              description: 'Ops kit',
              instructions: '',
              plugins: [],
              customSkills: [],
              starterPrompts: [],
            },
            ...packageFields,
          }),
          params as never,
        ),
      () => {
        db.answers['workspaceTemplateShare.create'] = created(31);
      },
    ],
    [
      'skill',
      () =>
        skillCreate(
          post({
            rawSkill: CLEAN_SKILL,
            shareScope: 'private',
            expectedAudience: 'private',
            ...packageFields,
          }),
          params as never,
        ),
      () => {
        db.answers['customSkill.findFirst'] = () => null;
        db.answers['customSkill.create'] = () => ({
          id: 1,
          externalId: '6a1f3b2c-8d4e-4f5a-9b6c-1d2e3f4a5b6c',
          name: 'deploy-helper',
        });
        db.answers['customSkillRevision.create'] = () => ({});
        db.answers.$executeRaw = () => 1;
      },
    ],
  ];

  it.each(ROUTES)(
    'POST for a %s answers 422 with code, skill, file and rule only, linking nothing',
    async (_owner, call, stage) => {
      stage();
      stagePackage(`Run with ${LITERAL} set.\n`);
      const response = await call();
      const text = await response.text();
      expect(text).not.toContain(LITERAL_VALUE);
      expect(response.status).toBe(422);
      const body = JSON.parse(text) as Record<string, unknown>;
      expect(Object.keys(body).sort()).toEqual(
        ['code', 'error', 'file', 'rule', 'skillName'].sort(),
      );
      expect(body).toMatchObject({ ...REFUSED, error: SKILL_MESSAGE });
      expect(linkWrites()).toEqual([]);
    },
  );

  it.each(ROUTES.filter(([owner]) => owner !== 'pipeline'))(
    'POST for a %s answers an expired upload with its 400, not 500',
    async (_owner, call, stage) => {
      stage();
      stageExpiredUpload();
      const response = await call();
      expect(response.status).toBe(400);
      expect(await response.json()).toMatchObject({
        code: 'pipeline_package_upload_expired',
      });
      expect(db.calls).not.toContain('capabilityBlob.findMany');
    },
  );
});
