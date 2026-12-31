const UPLOAD_ID = '5f0e2a1c-7a3b-4c6d-9e8f-0a1b2c3d4e5f';
const DIGEST = `pp:v1:${'A'.repeat(43)}`;

type Row = Record<string, unknown>;
const mockDb: {
  upload: Row | null;
  blobs: Map<string, Uint8Array>;
  reads: string[][];
  written: boolean;
} = { upload: null, blobs: new Map(), reads: [], written: false };
const mockLogs: unknown[] = [];

jest.mock('server-only', () => ({}));
jest.mock('@/lib/prisma', () => {
  const write = () => {
    mockDb.written = true;
    return Promise.resolve({ id: 9, digest: DIGEST });
  };
  const client = {
    pipelinePackageUpload: {
      findFirst: () => Promise.resolve(mockDb.upload),
      update: write,
    },
    pipelinePackage: {
      findUniqueOrThrow: () =>
        Promise.resolve({ id: 9, digest: DIGEST, ...mockDb.upload }),
      upsert: write,
    },
    pipelinePackageBlob: { createMany: write },
    capabilityBlob: {
      findMany: ({ where }: { where: { sha256: { in: string[] } } }) => {
        const wanted = where.sha256.in;
        mockDb.reads.push(wanted);
        return Promise.resolve(
          wanted.flatMap((sha256, id) => {
            const content = mockDb.blobs.get(sha256);
            return content ? { id, sha256, size: content.length, content } : [];
          }),
        );
      },
    },
  };
  return {
    prisma: {
      ...client,
      $transaction: (work: (tx: unknown) => Promise<unknown>) => work(client),
    },
  };
});
jest.mock('@canopy/protocol/pipelines', () => ({
  ...jest.requireActual('@canopy/protocol/pipelines'),
  validatePipelinePackageManifest: () => ({ ok: true }),
  computePipelinePackageDigest: () => Promise.resolve(DIGEST),
}));
jest.mock('@/lib/pipelines/pipeline-package-summary', () => ({
  summarizePipelinePackage: (digest: string) => ({ digest }),
}));
jest.mock('@/lib/logger', () => {
  const log = (message: string, meta?: unknown) =>
    mockLogs.push([message, meta]);
  const logger = {
    ...{ warn: log, info: log, error: log, debug: log },
    child: () => logger,
  };
  return { loggerFor: () => logger, logger };
});
jest.mock('@/lib/observability/api-route', () => ({
  v1Route: (_name: string, handler: unknown) => handler,
}));
jest.mock('@/lib/canopy-api-auth', () => ({
  ...jest.requireActual('@/lib/canopy-api-auth'),
  getCurrentCanopyApiUser: () => Promise.resolve({ ok: true, user: { id: 7 } }),
}));
jest.mock('@/lib/pipelines/pipeline-package-auth', () => ({
  requirePipelinePackageVersion: () => null,
}));
jest.mock('@/lib/pipelines/pipeline-package-gc', () => ({
  schedulePipelinePackageGarbageCollection: () => undefined,
}));

import { createHash } from 'node:crypto';
import {
  encodeSharedContainerDefinitionDocument,
  validateSharedContainerDefinitionDocument,
} from '@canopy/protocol/shared-containers';
import { POST as commitRoute } from '@/app/api/v1/pipeline-packages/uploads/[uploadId]/commit/route';
import { prisma } from '@/lib/prisma';
import { findCommittedPackageMemberSecret } from '@/lib/pipelines/pipeline-package-service';

const TOKEN = `gh${'p'}_${'Q'.repeat(30)}`;
const NPM_TOKEN = `np${'m'}_${'U'.repeat(36)}`;
const PASSWORD = `pw${'Z'.repeat(12)}`;
const LITERAL = `NPM_TOKEN=${PASSWORD}`;
const PLACEHOLDER = '${{ secrets.GITHUB_TOKEN }}';
const REDACTED_PATH = '[redacted path]';
const REDACTED_NAME = '[redacted name]';
const bytes = (text: string): Uint8Array => new TextEncoder().encode(text);

interface Resource {
  kind?: string;
  runtimeKind?: string;
  rootName?: string;
  files: Record<string, string | Uint8Array>;
  fields?: Row;
}
function stage(resources: Resource[], manifest: Row = {}, state = 'PREPARED') {
  mockDb.blobs.clear();
  const committed = state === 'COMMITTED';
  const staged = {
    resources: resources.map(
      ({ kind, runtimeKind, rootName = 'deploy-helper', files, fields }) => ({
        id: 'deploy-helper',
        ...(kind === undefined ? {} : { kind }),
        displayName: 'deploy-helper',
        sourceLabel: 'Custom',
        invocationKeys: ['deploy-helper'],
        dependencyResourceIds: [],
        ...fields,
        trees: [
          {
            runtimeKind,
            rootName,
            entries: Object.entries(files).map(([path, file]) => {
              const content = typeof file === 'string' ? bytes(file) : file;
              const sha256 = createHash('sha256').update(content).digest('hex');
              mockDb.blobs.set(sha256, content);
              return { path, sha256, size: content.length, mode: 'read' };
            }),
          },
        ],
      }),
    ),
    bindings: [],
    environmentRequirements: [],
    ...manifest,
  };
  mockDb.upload = {
    id: 1,
    externalId: UPLOAD_ID,
    state,
    committedPackageId: committed ? 9 : null,
    committedPackage: { id: 9, digest: DIGEST, manifest: staged },
    expiresAt: new Date(Date.now() + 60_000),
    expectedDigest: DIGEST,
    manifest: staged,
  };
}
const stageFiles = (files: Resource['files'], rootName?: string): void =>
  stage([
    { rootName, files: { 'SKILL.md': '---\nname: deploy\n---\n', ...files } },
  ]);

async function commit(): Promise<{ status: number; text: string }> {
  const response = await commitRoute(
    new Request('https://example.test/commit', { method: 'POST' }),
    { params: Promise.resolve({ uploadId: UPLOAD_ID }) },
  );
  return { status: response.status, text: await response.text() };
}
const expectHidden = (shown: unknown, secrets: string[]): void => {
  for (const secret of secrets)
    expect(JSON.stringify(shown)).not.toContain(secret);
};
async function expectRefused(
  path: string,
  { rule = 'github_token', error = '', hide = [TOKEN] } = {},
): Promise<void> {
  const { status, text } = await commit();
  expect({ status, body: JSON.parse(text) }).toEqual({
    status: 422,
    body: {
      error: expect.stringContaining(error),
      code: 'capability_package_secret_detected',
      path,
      rule,
    },
  });
  expect(mockLogs).toEqual([
    [expect.any(String), { uploadId: UPLOAD_ID, digest: DIGEST, path, rule }],
  ]);
  expectHidden([text, mockLogs], hide);
  expect(mockDb.written).toBe(false);
}
async function expectCommitted(): Promise<void> {
  expect((await commit()).status).toBe(200);
  expect(mockDb.written).toBe(true);
}

beforeEach(() => {
  mockDb.written = false;
  mockDb.reads = [];
  mockLogs.length = 0;
});

describe('uploading a package', () => {
  const latin1 = (text: string): Uint8Array =>
    new Uint8Array([0x63, 0x61, 0x66, 0xe9, ...bytes(text)]);

  it.each<[string, string, string | Uint8Array, string]>([
    ['text', 'setup.md', `Use ${TOKEN}.\n`, 'github_token'],
    ['text that is not UTF-8', 'a.txt', latin1(TOKEN), 'github_token'],
    [
      'a binary',
      'icon.bin',
      new Uint8Array([0, 1, 2, ...bytes(TOKEN), 0]),
      'github_token',
    ],
    ['an npm token', 'npm.md', `Publish with ${NPM_TOKEN}.\n`, 'npm_token'],
    ['a line of its own', 'a.md', `echo done\n${TOKEN}\n`, 'github_token'],
    [
      'JSON after an escaped line break',
      'a.json',
      `{"note":"echo done\\n${TOKEN}"}\n`,
      'github_token',
    ],
    [
      'YAML after an escaped line break',
      'a.yaml',
      `note: "echo done\\n${TOKEN}"\n`,
      'github_token',
    ],
  ])(
    'refuses a secret in %s, naming the file and the kind of secret only',
    async (_what, name, content, rule) => {
      stageFiles({ [`notes/${name}`]: content });
      const path = `deploy-helper/notes/${name}`;
      const label = rule === 'npm_token' ? 'an npm token' : 'a GitHub token';
      await expectRefused(path, {
        rule,
        error: `The package file ${path} looks like it contains a secret (${label}). Remove it, then upload again.`,
        hide: [TOKEN, NPM_TOKEN],
      });
    },
  );

  it.each<[string, Resource['files'], string]>([
    [
      'placeholders',
      { 'w.yaml': 'token: ${{ inputs.token }}\nkey: <key>\n' },
      'helper',
    ],
    [
      'npm variables',
      { 'a.md': 'npm_config_registry $npm_package_version' },
      'helper',
    ],
    ['text that is not UTF-8', { 'a.txt': latin1(' notes\n') }, 'helper'],
    ['a binary', { 'icon.bin': new Uint8Array([0, 1, 2, 255, 0]) }, 'helper'],
    [
      'names that only mention secrets',
      {
        'password-reset.yaml': 'a',
        'api-token-docs/notes.md': 'b',
        'commits/a3bb15e1dae739c959ee1526cbeb28003ce77463.md': 'c',
      },
      'github-token-helper',
    ],
    [
      'names that look like a secret only when joined',
      { 'notes.md': 'Plain.' },
      'deploy-TOKEN=',
    ],
    [
      'what only the sharing check refuses',
      { 'notes.md': `Run ${LITERAL}` },
      'helper',
    ],
  ])('accepts %s', async (_what, files, rootName) => {
    stageFiles(files, rootName);
    await expectCommitted();
  });

  it.each<[string, string[], string, string]>([
    ['file name', [`notes/${TOKEN}.txt`], 'helper', TOKEN],
    [
      'second name of a file',
      ['notes/plain.txt', `notes/${TOKEN}.txt`],
      'helper',
      TOKEN,
    ],
    ['folder name', ['notes.md'], `notes-${TOKEN}`, TOKEN],
    ['npm token', [`${NPM_TOKEN}.txt`], 'helper', NPM_TOKEN],
    [
      'name that is a secret only as written',
      ['notes/pwd=%53%65%63%72%65%74/setup.md'],
      'helper',
      '%53%65%63',
    ],
    [
      'name that is a secret only when spaced',
      [`notes/done%0A${TOKEN}/setup.md`],
      'helper',
      TOKEN,
    ],
  ])(
    'refuses a secret-looking %s without repeating it, whatever the file holds',
    async (_what, paths, rootName, secret) => {
      for (const content of ['Plain notes.\n', `Use ${TOKEN}.\n`]) {
        mockLogs.length = 0;
        stageFiles(
          Object.fromEntries(paths.map((path) => [path, content])),
          rootName,
        );
        await expectRefused(REDACTED_PATH, {
          rule: expect.any(String),
          error: 'A file path in this package looks like it contains a secret',
          hide: [secret, TOKEN],
        });
      }
    },
  );

  it('hides a path that looks like a secret only when joined, in the refusal of its content', async () => {
    stageFiles({ 'notes/setup.md': `Use ${TOKEN}.\n` }, 'deploy-TOKEN=');
    await expectRefused(REDACTED_PATH, {
      error: `The package file ${REDACTED_PATH} looks like it contains a secret`,
      hide: [TOKEN, 'deploy-TOKEN='],
    });
  });

  const steps = (jobId: string, stepId: string) => ({
    affectedSteps: [{ jobId, stepId }],
  });
  const requirement = (patch: Row) => ({
    environmentRequirements: [
      {
        id: 'mcp:github',
        kind: 'mcp',
        displayName: 'GitHub',
        required: true,
        setupHint: 'Connect it.',
        ...steps('build', 'deploy'),
        ...patch,
      },
    ],
  });
  const binding = (patch: Row) => ({
    bindings: [
      { jobId: 'build', stepId: 'deploy', resourceIds: ['helper'], ...patch },
    ],
  });
  const note = (patch: Row) => ({
    publisherNotes: [
      {
        id: 'note-1',
        kind: 'not_a_command',
        label: '/later',
        ...steps('build', 'deploy'),
        ...patch,
      },
    ],
  });
  it.each<[string, Row, Row]>([
    ['A name', { displayName: TOKEN }, {}],
    ['A source label', { sourceLabel: TOKEN }, {}],
    ['An invocation key', { invocationKeys: [TOKEN] }, {}],
    ['An id', { id: TOKEN }, {}],
    ['An id', { dependencyResourceIds: [TOKEN] }, {}],
    ['A pipeline key', { pipelineKey: TOKEN }, {}],
    ['An asset id', { assetId: TOKEN }, {}],
    [
      'An installed item',
      {
        installedItemRef: {
          kind: 'skill',
          sourceId: 'custom:app',
          skillName: TOKEN,
        },
      },
      {},
    ],
    ['A requirement name', {}, requirement({ id: `mcp:${TOKEN}` })],
    ['A requirement name', {}, requirement({ displayName: TOKEN })],
    ['A requirement name', {}, requirement({ setupHint: `Use ${TOKEN}.` })],
    ['A step name', {}, requirement(steps(TOKEN, 'deploy'))],
    ['A job name', {}, binding({ jobId: TOKEN })],
    ['A step name', {}, binding({ stepId: TOKEN })],
    ['An id', {}, binding({ resourceIds: [TOKEN] })],
    ['A publisher note', {}, note({ label: TOKEN })],
    ['A step name', {}, note(steps('build', TOKEN))],
  ])(
    'refuses %s that looks like a secret, naming only its kind (case %#)',
    async (kind, fields, manifest) => {
      stage([{ files: { 'notes.md': `Use ${TOKEN}` }, fields }], manifest);
      await expectRefused(REDACTED_NAME, {
        error: `${kind} in this package looks like it contains a secret (a GitHub token). Rename it, then upload again.`,
      });
    },
  );

  it('names every kind of text it refused, and accepts text that only mentions secrets', async () => {
    const files = { 'notes.md': 'Plain.' };
    stage(
      [{ files, fields: { displayName: TOKEN } }],
      requirement({ setupHint: `Use ${TOKEN}.` }),
    );
    await expectRefused(REDACTED_NAME, {
      error:
        'Names in this package look like they contain a secret (name, requirement name; a GitHub token). Rename them, then upload again.',
    });
    const fields = {
      id: 'a3bb15e1dae739c959ee1526cbeb28003ce77463',
      displayName: 'password-reset',
      sourceLabel: 'GitHub token helper',
      invocationKeys: ['/token-refresh'],
    };
    stage([{ files, fields }], {
      ...requirement({ setupHint: 'Set GITHUB_TOKEN in your environment.' }),
      ...binding({ jobId: 'rotate-api-key', stepId: 'refresh-token' }),
      ...note({ label: '/password-reset' }),
    });
    await expectCommitted();
  });

  const definition = (find = '', replacement = ''): string => {
    const checked = validateSharedContainerDefinitionDocument({
      version: 1,
      kind: 'pipeline_definition',
      references: [],
      name: 'deploy',
      yaml: `steps:\n  - run: deploy\n    env:\n      GITHUB_TOKEN: "${PLACEHOLDER}"\n`,
    });
    if (!checked.ok) throw new Error(checked.errors.join('; '));
    return new TextDecoder()
      .decode(encodeSharedContainerDefinitionDocument(checked.value))
      .replace(find, () => replacement);
  };
  const stageDefinition = (
    files: Resource['files'],
    kind = 'pipeline_definition',
  ): void => stage([{ kind, rootName: 'def-1', files }]);

  it.each([
    [
      'a real value',
      definition(PLACEHOLDER, TOKEN),
      'pipeline_definition',
      'in pipeline_definition.yaml',
    ],
    [
      'a real value in placeholder brackets',
      definition(PLACEHOLDER, `<${TOKEN}>`),
      'pipeline_definition',
      'Replace it with a placeholder',
    ],
    [
      'an authorization header',
      definition(
        `GITHUB_TOKEN: \\"${PLACEHOLDER}\\"`,
        `Authori${'zation'}: Bearer \${{ secrets.TOKEN }}`,
      ),
      'pipeline_definition',
      'Remove the header line',
    ],
    [
      'a secret-shaped key',
      JSON.stringify({
        version: 1,
        kind: 'hook_definition',
        references: [],
        triggerName: 'pr:create',
        target: { kind: 'project' },
        actions: [
          {
            type: 'pipeline',
            pipeline: { source: 'bundled', id: 'review' },
            inputs: { [`${TOKEN}_token`]: 'value' },
          },
        ],
      }),
      'hook_definition',
      '',
    ],
  ])(
    'refuses a definition with %s and says what to do',
    async (_what, document, kind, error) => {
      stageDefinition({ 'definition.json': document }, kind);
      await expectRefused('def-1/definition.json', {
        rule: 'shared_container_credential',
        error,
      });
    },
  );

  it('accepts a definition that names a secret, but not a secret in a file that only looks like one', async () => {
    stageDefinition({ 'definition.json': definition() });
    await expectCommitted();
    mockDb.written = false;
    stageDefinition({
      'notes.md': 'Deploy notes.\n',
      'definition.json': `{"note":"use ${TOKEN}"}`,
    });
    await expectRefused('def-1/definition.json');
  });

  it('never checks a committed package again', async () => {
    stage([{ files: { 'notes.md': `Use ${TOKEN}.` } }], {}, 'COMMITTED');
    expect((await commit()).status).toBe(200);
    expect([mockDb.reads, mockDb.written]).toEqual([[], false]);
  });
});

describe('sharing a committed package', () => {
  const find = (...resources: Resource[]) => {
    if (resources.length > 0) stage(resources, {}, 'COMMITTED');
    return findCommittedPackageMemberSecret(prisma, {
      ownerUserId: 7,
      committedPackageUploadId: UPLOAD_ID,
      expectedDigest: DIGEST,
    });
  };
  const shared = (
    files: Resource['files'],
    rootName = 'deploy-helper',
    kind = 'standalone_skill',
    runtimeKind = kind,
  ): Resource => ({ kind, runtimeKind, rootName, files });

  it.each([
    ['a credential variable', `Run with ${LITERAL} set.\n`, 'env_assignment'],
    [
      'a password in a URL',
      `Connect to postgres://admin:${PASSWORD}@db/app.\n`,
      'url_credentials',
    ],
    [
      'a password in an escaped URL',
      `{"database":"postgres:\\/\\/admin:${PASSWORD}@db\\/app"}\n`,
      'url_credentials',
    ],
    [
      'an escaped password key',
      `{"\\u0070assword":${'7'.repeat(12)}}\n`,
      'credential_assignment',
    ],
    [
      'an escaped token',
      `run: "deploy with gh\\u0070_${'Q'.repeat(30)}"\n`,
      'github_token',
    ],
    ['a token', `Deploy with ${TOKEN}.\n`, 'github_token'],
    ['an npm token', `Publish with ${NPM_TOKEN}.\n`, 'npm_token'],
  ])(
    'finds %s, naming the skill, the file and the kind of secret only',
    async (_what, text, rule) => {
      const file = 'references/notes.md';
      const finding = await find(shared({ 'SKILL.md': 'Hi', [file]: text }));
      expect(finding).toEqual({
        ownerName: 'deploy-helper',
        file,
        rule,
        message: expect.stringMatching(
          /^The skill "deploy-helper" looks like it contains a secret \(.+ in references\/notes\.md\)\./,
        ),
      });
      expect(mockLogs).toEqual([
        [
          expect.any(String),
          { uploadId: UPLOAD_ID, digest: DIGEST, path: file, rule },
        ],
      ]);
      expectHidden(
        [finding, mockLogs],
        [PASSWORD, 'Q'.repeat(30), '7'.repeat(12), NPM_TOKEN],
      );
    },
  );

  it.each([
    ['plugin_skill', 'plugin_fragment', 'plugin'],
    ['file_asset', 'pipeline_asset', 'asset'],
    ['automation_pipeline', 'automation_pipeline', 'pipeline'],
    ['child_pipeline', 'standalone_skill', 'child pipeline'],
    ['pipeline_action', 'plugin_fragment', 'pipeline action'],
  ])(
    'checks a %s too, and names it by its kind',
    async (kind, runtime, label) => {
      const files = { 'notes.md': `${LITERAL}\n` };
      expect(await find(shared(files, 'release', kind, runtime))).toEqual({
        message: `The ${label} "release" looks like it contains a secret (a credential variable in notes.md). Remove it, or replace it with a placeholder such as \${{ secrets.NAME }}, then share again.`,
        ownerName: 'release',
        file: 'notes.md',
        rule: 'env_assignment',
      });
    },
  );

  it.each([TOKEN, 'pwd=%53%65%63%72%65%74', `done%0A${TOKEN}`])(
    'never shows a name or path that looks like a secret (case %#)',
    async (label) => {
      const finding = await find(
        shared({ [`keys/${label}.md`]: `${LITERAL}\n` }, label),
      );
      expect(finding).toMatchObject({
        ownerName: REDACTED_NAME,
        file: REDACTED_PATH,
        rule: 'env_assignment',
      });
      expect(mockLogs).toHaveLength(1);
      expectHidden([finding, mockLogs], [label]);
    },
  );

  it('says when a file is nested too deeply to check', async () => {
    const text = `${'['.repeat(20_000)}${']'.repeat(20_000)}\n`;
    expect(await find(shared({ 'notes.md': text }))).toEqual({
      message:
        'The skill "deploy-helper" has a file, notes.md, that is nested too deeply to check for secrets. Simplify it, then share again.',
      ownerName: 'deploy-helper',
      file: 'notes.md',
      rule: 'unreadable',
    });
  });

  it('finds nothing in placeholders or definitions, and checks every resource', async () => {
    const clean = shared({
      'a.md': 'Run with NPM_TOKEN=${NPM_TOKEN} set.\n',
      'b.md': 'token: <your token>\n',
      'c.md': 'Use ${{ secrets.NPM_TOKEN }} to publish.\n',
      'd.md': 'Connect to postgres://admin@db/app.\n',
      'e.md': 'Run the deploy script from the repository root.\n',
    });
    const leaky = { 'notes.md': LITERAL };
    expect(
      await find(clean, shared(leaky, 'def', 'pipeline_definition')),
    ).toBeNull();
    expect(mockLogs).toEqual([]);
    expect(await find(clean, shared(leaky, 'other-helper'))).toMatchObject({
      ownerName: 'other-helper',
      file: 'notes.md',
    });
  });

  it('refuses an upload that is missing or expired, reading no file', async () => {
    mockDb.upload = null;
    await expect(find()).rejects.toMatchObject({
      status: 400,
      message: 'Committed package upload is invalid or expired',
    });
    expect(mockDb.reads).toEqual([]);
  });
});
