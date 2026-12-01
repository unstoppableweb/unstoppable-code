/**
 * CAN-7226: committing any capability package upload reads every file's
 * bytes with the check the desktop package analysis runs before it uploads
 * (findPackageFileCredentialRule: lenient UTF-8, binary files included), and
 * refuses the upload, before it writes a package, when one looks like it
 * holds a secret. So the commit refuses exactly what the desktop refuses: a
 * Latin-1 file or a binary blob is read the same way on both sides. The 422
 * and the log line carry the path and rule (the log adds the upload), never
 * the matched text. A package already committed is never rescanned.
 */
const UPLOAD_ID = '5f0e2a1c-7a3b-4c6d-9e8f-0a1b2c3d4e5f';
const DIGEST = `pp:v1:${'A'.repeat(43)}`;
// Built at runtime so no secret-shaped literal is committed.
const SENTINEL = `gh${'p'}_${'Q'.repeat(30)}`;

type Row = Record<string, unknown>;
const db = {
  upload: null as Row | null,
  blobs: [] as {
    id: number;
    sha256: string;
    size: number;
    content: Uint8Array;
  }[],
  writes: [] as string[],
  blobReads: 0,
};
const logs: { level: string; message: string; meta: unknown }[] = [];

jest.mock('server-only', () => ({}));
jest.mock('@/lib/prisma', () => {
  const tx = {
    pipelinePackageUpload: {
      findFirst: () => Promise.resolve(db.upload),
      update: () => {
        db.writes.push('pipelinePackageUpload.update');
        return Promise.resolve({});
      },
    },
    pipelinePackage: {
      findUniqueOrThrow: () =>
        Promise.resolve({
          id: 9,
          digest: DIGEST,
          manifest: db.upload?.manifest,
        }),
      upsert: () => {
        db.writes.push('pipelinePackage.upsert');
        return Promise.resolve({ id: 9, digest: DIGEST });
      },
    },
    pipelinePackageBlob: {
      createMany: () => {
        db.writes.push('pipelinePackageBlob.createMany');
        return Promise.resolve({ count: 1 });
      },
    },
    capabilityBlob: {
      findMany: () => {
        db.blobReads += 1;
        return Promise.resolve(db.blobs);
      },
    },
  };
  return {
    prisma: {
      ...tx,
      $transaction: (work: (client: unknown) => Promise<unknown>) => work(tx),
    },
  };
});
jest.mock('@canopy/protocol/pipelines', () => ({
  ...jest.requireActual('@canopy/protocol/pipelines'),
  // The manifest's own validation and digest aren't under test here.
  validatePipelinePackageManifest: () => ({ ok: true }),
  computePipelinePackageDigest: () => Promise.resolve(DIGEST),
}));
jest.mock('@/lib/pipelines/pipeline-package-summary', () => ({
  summarizePipelinePackage: (digest: string) => ({ digest }),
}));
jest.mock('@/lib/logger', () => {
  const make = (): Record<string, unknown> => {
    const record =
      (level: string) =>
      (message: string, meta?: unknown): void => {
        logs.push({ level, message, meta });
      };
    return {
      warn: record('warn'),
      info: record('info'),
      error: record('error'),
      debug: record('debug'),
      child: () => make(),
    };
  };
  return { loggerFor: () => make(), logger: make() };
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
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  encodeSharedContainerDefinitionDocument,
  findSharedTextCredentialRule,
  validateSharedContainerDefinitionDocument,
} from '@canopy/protocol/shared-containers';
import { POST as commitRoute } from '@/app/api/v1/pipeline-packages/uploads/[uploadId]/commit/route';
import {
  commitPipelinePackageUpload,
  findCommittedPackageMemberSecret,
  PipelinePackageSecretError,
} from '@/lib/pipelines/pipeline-package-service';

const encoder = new TextEncoder();
const sha = (bytes: Uint8Array): string =>
  createHash('sha256').update(bytes).digest('hex');

// The manifest a test stages, loose enough to plant any text field.
interface StagedManifest {
  resources: Record<string, unknown>[];
  bindings: Record<string, unknown>[];
  environmentRequirements: Record<string, unknown>[];
  publisherNotes?: Record<string, unknown>[];
}

function stage(
  files: { path: string; content: Uint8Array }[],
  state = 'PREPARED',
  resource: { kind?: string; rootName?: string } = {},
  edit?: (manifest: StagedManifest) => void,
): void {
  db.blobs = files.map((file, index) => ({
    id: index + 1,
    sha256: sha(file.content),
    size: file.content.byteLength,
    content: file.content,
  }));
  const manifest: StagedManifest & Record<string, unknown> = {
    version: 1,
    pipelineContentHash: 'b'.repeat(64),
    resources: [
      {
        id: 'deploy-helper',
        ...(resource.kind ? { kind: resource.kind } : {}),
        displayName: 'deploy-helper',
        sourceLabel: 'Custom',
        sourceVisibility: 'local',
        invocationKeys: ['deploy-helper'],
        dependencyResourceIds: [],
        trees: [
          {
            rootName: resource.rootName ?? 'deploy-helper',
            entries: files.map((file) => ({
              path: file.path,
              sha256: sha(file.content),
              size: file.content.byteLength,
              mode: 'read',
            })),
          },
        ],
      },
    ],
    bindings: [],
    environmentRequirements: [],
    totalFiles: files.length,
    totalBytes: files.reduce((sum, file) => sum + file.content.byteLength, 0),
  };
  edit?.(manifest);
  db.upload = {
    id: 1,
    externalId: UPLOAD_ID,
    ownerUserId: 7,
    state,
    committedPackageId: state === 'COMMITTED' ? 9 : null,
    expiresAt: new Date(Date.now() + 60_000),
    expectedDigest: DIGEST,
    manifest,
  };
}

async function commit(): Promise<{ status: number; text: string }> {
  const response = await commitRoute(
    new Request('https://example.test/commit', { method: 'POST' }),
    { params: Promise.resolve({ uploadId: UPLOAD_ID }) },
  );
  return { status: response.status, text: await response.text() };
}

const SKILL_MD = encoder.encode('---\nname: deploy-helper\n---\nDeploys.\n');

beforeEach(() => {
  db.writes = [];
  db.blobReads = 0;
  logs.length = 0;
});
afterEach(() => {
  expect(JSON.stringify(logs)).not.toContain(SENTINEL);
});

describe('package upload commit refuses secret-looking text (CAN-7226)', () => {
  it('refuses with path and rule only, before writing a package', async () => {
    stage([
      { path: 'SKILL.md', content: SKILL_MD },
      { path: 'notes/setup.md', content: encoder.encode(`Use ${SENTINEL}.\n`) },
    ]);
    const { status, text } = await commit();
    expect(status).toBe(422);
    expect(text).not.toContain(SENTINEL);
    expect(JSON.parse(text)).toEqual({
      error: expect.stringContaining('looks like it contains a secret'),
      code: 'capability_package_secret_detected',
      path: 'deploy-helper/notes/setup.md',
      rule: 'github_token',
    });
    expect(db.writes).toEqual([]);
    expect(logs).toEqual([
      {
        level: 'warn',
        message: expect.any(String),
        meta: {
          uploadId: UPLOAD_ID,
          digest: DIGEST,
          path: 'deploy-helper/notes/setup.md',
          rule: 'github_token',
        },
      },
    ]);
  });

  it('never sends back or logs a path that looks like a secret, keeping the rule (CAN-7476)', async () => {
    const folder = `gh${'o'}_${'P'.repeat(30)}`;
    stage([
      { path: 'SKILL.md', content: SKILL_MD },
      {
        path: `notes/${folder}/setup.md`,
        content: encoder.encode(`Use ${SENTINEL}.\n`),
      },
    ]);
    const { status, text } = await commit();
    expect(status).toBe(422);
    expect(text).not.toContain(SENTINEL);
    expect(text).not.toContain(folder);
    // The folder's own name is refused before its file is read (CAN-7476).
    expect(JSON.parse(text)).toEqual({
      error:
        'A file path in this package looks like it contains a secret (a GitHub token). Rename it, then upload again.',
      code: 'capability_package_secret_detected',
      path: '[redacted path]',
      rule: 'github_token',
    });
    expect(db.writes).toEqual([]);
    expect(logs).toEqual([
      {
        level: 'warn',
        message: expect.any(String),
        meta: {
          uploadId: UPLOAD_ID,
          digest: DIGEST,
          path: '[redacted path]',
          rule: 'github_token',
        },
      },
    ]);
    expect(JSON.stringify(logs)).not.toContain(folder);
  });

  // Latin-1 bytes: "caf\xe9" is not valid UTF-8.
  const latin1 = (text: string): Uint8Array =>
    new Uint8Array([0x63, 0x61, 0x66, 0xe9, ...encoder.encode(text)]);

  it('refuses a non-UTF-8 text file holding a secret, as the desktop does', async () => {
    stage([
      { path: 'SKILL.md', content: SKILL_MD },
      { path: 'notes/readme.txt', content: latin1(` use ${SENTINEL}\n`) },
    ]);
    const { status, text } = await commit();
    expect(status).toBe(422);
    expect(text).not.toContain(SENTINEL);
    expect(JSON.parse(text)).toMatchObject({
      code: 'capability_package_secret_detected',
      path: 'deploy-helper/notes/readme.txt',
      rule: 'github_token',
    });
    expect(db.writes).toEqual([]);
  });

  it('commits a clean non-UTF-8 text file, as the desktop does', async () => {
    stage([
      { path: 'SKILL.md', content: SKILL_MD },
      { path: 'notes/readme.txt', content: latin1(' notes\n') },
    ]);
    const { status } = await commit();
    expect(status).toBe(200);
    expect(db.writes).toContain('pipelinePackage.upsert');
  });

  it('refuses a binary file with an ASCII key inside it, as the desktop does', async () => {
    stage([
      { path: 'SKILL.md', content: SKILL_MD },
      {
        path: 'assets/icon.bin',
        content: new Uint8Array([0, 1, 2, ...encoder.encode(SENTINEL), 0]),
      },
    ]);
    const { status, text } = await commit();
    expect(status).toBe(422);
    expect(text).not.toContain(SENTINEL);
    expect(JSON.parse(text)).toMatchObject({
      code: 'capability_package_secret_detected',
      path: 'deploy-helper/assets/icon.bin',
      rule: 'github_token',
    });
    expect(db.writes).toEqual([]);
  });

  it('commits a clean binary file', async () => {
    stage([
      { path: 'SKILL.md', content: SKILL_MD },
      { path: 'assets/icon.bin', content: new Uint8Array([0, 1, 2, 255, 0]) },
    ]);
    const { status } = await commit();
    expect(status).toBe(200);
    expect(db.writes).toContain('pipelinePackage.upsert');
  });

  it('commits text that only names placeholders, as the desktop analysis allows', async () => {
    stage([
      {
        path: 'workflow.yaml',
        content: encoder.encode(
          'steps:\n  - run: deploy\n    env:\n      token: ${{ inputs.token }}\n      api_key: <your key>\n',
        ),
      },
    ]);
    const { status } = await commit();
    expect(status).toBe(200);
    expect(db.writes).toContain('pipelinePackage.upsert');
  });

  // A pipeline definition document as the desktop writes it: canonical JSON
  // whose string fields carry escaped quotes. It is checked with the
  // desktop's definition validator, not as raw package text.
  const definition = (value: string): Uint8Array => {
    const validated = validateSharedContainerDefinitionDocument({
      version: 1,
      kind: 'pipeline_definition',
      references: [],
      name: 'deploy',
      yaml: `steps:\n  - run: deploy\n    env:\n      GITHUB_TOKEN: "${value}"\n`,
    });
    if (!validated.ok) throw new Error(validated.errors.join('; '));
    return encodeSharedContainerDefinitionDocument(validated.value);
  };

  it('commits a definition document that names a secret placeholder, as the desktop does', async () => {
    stage(
      [
        {
          path: 'definition.json',
          content: definition('${{ secrets.GITHUB_TOKEN }}'),
        },
      ],
      'PREPARED',
      { kind: 'pipeline_definition', rootName: 'def-1' },
    );
    const { status } = await commit();
    expect(status).toBe(200);
    expect(db.writes).toContain('pipelinePackage.upsert');
  });

  it('refuses a definition document holding a literal token, as the desktop does', async () => {
    const placeholder = '${{ secrets.GITHUB_TOKEN }}';
    const content = encoder.encode(
      new TextDecoder()
        .decode(definition(placeholder))
        .replace(placeholder, SENTINEL),
    );
    stage([{ path: 'definition.json', content }], 'PREPARED', {
      kind: 'pipeline_definition',
      rootName: 'def-1',
    });
    const { status, text } = await commit();
    expect(status).toBe(422);
    expect(text).not.toContain(SENTINEL);
    expect(JSON.parse(text)).toMatchObject({
      code: 'capability_package_secret_detected',
      path: 'def-1/definition.json',
      rule: 'shared_container_credential',
    });
    expect(db.writes).toEqual([]);
  });

  it('refuses a definition with a real value in placeholder brackets, naming the field, never the value', async () => {
    const placeholder = '<YOUR_TOKEN>';
    const content = encoder.encode(
      new TextDecoder()
        .decode(definition(placeholder))
        .replace(placeholder, `<${SENTINEL}>`),
    );
    stage([{ path: 'definition.json', content }], 'PREPARED', {
      kind: 'pipeline_definition',
      rootName: 'def-1',
    });
    const { status, text } = await commit();
    expect(status).toBe(422);
    expect(text).not.toContain(SENTINEL);
    expect(JSON.parse(text)).toMatchObject({
      code: 'capability_package_secret_detected',
      path: 'def-1/definition.json',
      rule: 'shared_container_credential',
      error: expect.stringMatching(
        /pipeline_definition\.yaml.*Replace it with a placeholder/,
      ),
    });
    expect(db.writes).toEqual([]);
  });

  it('gives a definition.json anywhere but the routed entry the file check, refusing a literal token', async () => {
    stage(
      [
        { path: 'notes.md', content: encoder.encode('Deploy notes.\n') },
        {
          path: 'definition.json',
          content: encoder.encode(`{"note":"use ${SENTINEL}"}`),
        },
      ],
      'PREPARED',
      { kind: 'pipeline_definition', rootName: 'def-1' },
    );
    const { status, text } = await commit();
    expect(status).toBe(422);
    expect(text).not.toContain(SENTINEL);
    expect(JSON.parse(text)).toMatchObject({
      code: 'capability_package_secret_detected',
      path: 'def-1/definition.json',
      rule: 'github_token',
    });
    expect(db.writes).toEqual([]);
  });

  it('refuses a definition with a secret-shaped key without echoing the key', async () => {
    const hook = {
      version: 1,
      kind: 'hook_definition',
      references: [],
      triggerName: 'pr:create',
      target: { kind: 'project' },
      actions: [
        {
          type: 'pipeline',
          pipeline: { source: 'bundled', id: 'review' },
          inputs: { [`${SENTINEL}_token`]: 'value' },
        },
      ],
    };
    stage(
      [
        {
          path: 'definition.json',
          content: encoder.encode(JSON.stringify(hook)),
        },
      ],
      'PREPARED',
      { kind: 'hook_definition', rootName: 'hook-1' },
    );
    const { status, text } = await commit();
    expect(status).toBe(422);
    expect(text).not.toContain(SENTINEL);
    expect(JSON.parse(text)).toMatchObject({
      code: 'capability_package_secret_detected',
      path: 'hook-1/definition.json',
    });
    expect(db.writes).toEqual([]);
  });

  it('tells the person to remove an authorization header value in a definition', async () => {
    const placeholder = '${{ secrets.GITHUB_TOKEN }}';
    const content = encoder.encode(
      new TextDecoder()
        .decode(definition(placeholder))
        .replace(
          `GITHUB_TOKEN: \\"${placeholder}\\"`,
          `Authori${'zation'}: Bearer \${{ secrets.TOKEN }}`,
        ),
    );
    stage([{ path: 'definition.json', content }], 'PREPARED', {
      kind: 'pipeline_definition',
      rootName: 'def-1',
    });
    const { status, text } = await commit();
    expect(status).toBe(422);
    const body: unknown = JSON.parse(text);
    expect(body).toMatchObject({
      code: 'capability_package_secret_detected',
      rule: 'shared_container_credential',
      error: expect.stringContaining('Remove the header line'),
    });
    expect(JSON.stringify(body)).not.toContain('placeholder such as');
  });

  it('never rescans a package that is already committed', async () => {
    stage(
      [
        {
          path: 'notes/setup.md',
          content: encoder.encode(`Use ${SENTINEL}.\n`),
        },
      ],
      'COMMITTED',
    );
    const { status } = await commit();
    expect(status).toBe(200);
    expect(db.blobReads).toBe(0);
    expect(db.writes).toEqual([]);
  });
});

describe('package upload commit refuses a path that looks like a secret, whatever the file holds (CAN-7476)', () => {
  // A clean file whose name looks like a secret, as an older desktop build or
  // a direct API client could send it.
  const TOKEN = `gh${'p'}_${'N'.repeat(30)}`;
  const PLAIN = encoder.encode('Plain notes.\n');
  const REFUSAL = {
    error:
      'A file path in this package looks like it contains a secret (a GitHub token). Rename it, then upload again.',
    code: 'capability_package_secret_detected',
    path: '[redacted path]',
    rule: 'github_token',
  };

  async function refusedEverywhere(): Promise<void> {
    // The service's own error.
    const caught = await commitPipelinePackageUpload(7, UPLOAD_ID).then(
      () => undefined,
      (error: unknown) => error,
    );
    expect(caught).toBeInstanceOf(PipelinePackageSecretError);
    expect(caught).toMatchObject({
      message: REFUSAL.error,
      code: REFUSAL.code,
      path: REFUSAL.path,
      rule: REFUSAL.rule,
    });
    expect(String(caught)).not.toContain(TOKEN);
    expect(JSON.stringify(caught)).not.toContain(TOKEN);
    expect(db.writes).toEqual([]);
    logs.length = 0;
    // The HTTP response and the log line a refused upload leaves.
    const { status, text } = await commit();
    expect(status).toBe(422);
    expect(JSON.parse(text)).toEqual(REFUSAL);
    expect(text).not.toContain(TOKEN);
    expect(logs).toEqual([
      {
        level: 'warn',
        message: expect.any(String),
        meta: {
          uploadId: UPLOAD_ID,
          digest: DIGEST,
          path: '[redacted path]',
          rule: 'github_token',
        },
      },
    ]);
    expect(JSON.stringify(logs)).not.toContain(TOKEN);
    // Nothing is written: no package, blob or upload row.
    expect(db.writes).toEqual([]);
  }

  it('refuses a clean file whose name looks like a secret, writing nothing', async () => {
    stage([
      { path: 'SKILL.md', content: SKILL_MD },
      { path: `notes/${TOKEN}.txt`, content: PLAIN },
    ]);
    await refusedEverywhere();
  });

  it('refuses a folder whose name looks like a secret, holding only clean files', async () => {
    stage(
      [
        { path: 'SKILL.md', content: SKILL_MD },
        { path: 'notes.md', content: PLAIN },
      ],
      'PREPARED',
      { rootName: `notes-${TOKEN}` },
    );
    await refusedEverywhere();
  });

  it('refuses the second name of a file whose bytes it already read under a clean name', async () => {
    stage([
      { path: 'SKILL.md', content: SKILL_MD },
      { path: 'notes/plain.txt', content: PLAIN },
      { path: `notes/${TOKEN}.txt`, content: PLAIN },
    ]);
    await refusedEverywhere();
  });

  it.each([
    ['password-reset.yaml', 'deploy-helper'],
    ['api-token-docs/notes.md', 'deploy-helper'],
    ['notes.md', 'github-token-helper'],
    [
      `commits/${'a3bb15e1dae739c959ee1526cbeb28003ce77463'}.md`,
      'deploy-helper',
    ],
  ])(
    'commits %s under %s, whose names only mention a secret',
    async (path, rootName) => {
      stage(
        [
          { path: 'SKILL.md', content: SKILL_MD },
          { path, content: PLAIN },
        ],
        'PREPARED',
        { rootName },
      );
      const { status } = await commit();
      expect(status).toBe(200);
      expect(db.writes).toContain('pipelinePackage.upsert');
    },
  );

  it('checks a folder and its file apart, as the desktop analysis does, so a join of two clean names commits', async () => {
    const rootName = 'deploy-TOKEN=';
    const path = 'notes.md';
    expect(findSharedTextCredentialRule(rootName)).toBeNull();
    expect(findSharedTextCredentialRule(path)).toBeNull();
    expect(findSharedTextCredentialRule(`${rootName}/${path}`)).not.toBeNull();
    stage(
      [
        { path: 'SKILL.md', content: SKILL_MD },
        { path, content: PLAIN },
      ],
      'PREPARED',
      { rootName },
    );
    const { status } = await commit();
    expect(status).toBe(200);
    expect(db.writes).toContain('pipelinePackage.upsert');
  });

  it('still refuses secret content under names that are clean apart, with the joined path redacted', async () => {
    const rootName = 'deploy-TOKEN=';
    stage(
      [
        { path: 'SKILL.md', content: SKILL_MD },
        {
          path: 'notes/setup.md',
          content: encoder.encode(`Use ${SENTINEL}.\n`),
        },
      ],
      'PREPARED',
      { rootName },
    );
    const refusal = {
      error:
        'The package file [redacted path] looks like it contains a secret (a GitHub token). Remove it, then upload again.',
      code: 'capability_package_secret_detected',
      path: '[redacted path]',
      rule: 'github_token',
    };
    const caught = await commitPipelinePackageUpload(7, UPLOAD_ID).then(
      () => undefined,
      (error: unknown) => error,
    );
    expect(caught).toBeInstanceOf(PipelinePackageSecretError);
    expect(caught).toMatchObject({
      message: refusal.error,
      code: refusal.code,
      path: refusal.path,
      rule: refusal.rule,
    });
    expect(JSON.stringify(caught)).not.toContain(rootName);
    logs.length = 0;
    const { status, text } = await commit();
    expect(status).toBe(422);
    expect(JSON.parse(text)).toEqual(refusal);
    expect(text).not.toContain(rootName);
    expect(text).not.toContain(SENTINEL);
    expect(logs).toEqual([
      {
        level: 'warn',
        message: expect.any(String),
        meta: {
          uploadId: UPLOAD_ID,
          digest: DIGEST,
          path: '[redacted path]',
          rule: 'github_token',
        },
      },
    ]);
    expect(JSON.stringify(logs)).not.toContain(rootName);
    expect(db.writes).toEqual([]);
  });
});

describe('package upload commit refuses manifest text that looks like a secret (CAN-7568)', () => {
  // Free text an older desktop build or a direct API client could send.
  const TOKEN = `gh${'p'}_${'M'.repeat(30)}`;
  const PLAIN = encoder.encode('Plain notes.\n');
  const files = (): { path: string; content: Uint8Array }[] => [
    { path: 'SKILL.md', content: SKILL_MD },
    { path: 'notes.md', content: PLAIN },
  ];
  const resource = (manifest: StagedManifest): Record<string, unknown> => {
    const [first] = manifest.resources;
    if (first === undefined) throw new Error('no staged resource');
    return first;
  };
  const requirement = (
    patch: Record<string, unknown> = {},
  ): Record<string, unknown> => ({
    id: 'mcp:github',
    kind: 'mcp',
    displayName: 'GitHub',
    required: true,
    affectedSteps: [{ jobId: 'build', stepId: 'deploy' }],
    setupHint: 'Connect it.',
    ...patch,
  });
  const note = (
    patch: Record<string, unknown> = {},
  ): Record<string, unknown> => ({
    id: 'not-a-command-1',
    kind: 'not_a_command',
    label: '/deploy-later',
    affectedSteps: [{ jobId: 'build', stepId: 'deploy' }],
    ...patch,
  });
  const binding = (
    patch: Record<string, unknown> = {},
  ): Record<string, unknown> => ({
    jobId: 'build',
    stepId: 'deploy',
    resourceIds: ['deploy-helper'],
    ...patch,
  });

  async function refusedEverywhere(error: string): Promise<void> {
    const refusal = {
      error,
      code: 'capability_package_secret_detected',
      path: '[redacted name]',
      rule: 'github_token',
    };
    const caught = await commitPipelinePackageUpload(7, UPLOAD_ID).then(
      () => undefined,
      (thrown: unknown) => thrown,
    );
    expect(caught).toBeInstanceOf(PipelinePackageSecretError);
    expect(caught).toMatchObject({
      message: refusal.error,
      code: refusal.code,
      path: refusal.path,
      rule: refusal.rule,
    });
    expect(String(caught)).not.toContain(TOKEN);
    expect(JSON.stringify(caught)).not.toContain(TOKEN);
    expect(db.writes).toEqual([]);
    logs.length = 0;
    const { status, text } = await commit();
    expect(status).toBe(422);
    expect(JSON.parse(text)).toEqual(refusal);
    expect(text).not.toContain(TOKEN);
    expect(logs).toEqual([
      {
        level: 'warn',
        message: expect.any(String),
        meta: {
          uploadId: UPLOAD_ID,
          digest: DIGEST,
          path: '[redacted name]',
          rule: 'github_token',
        },
      },
    ]);
    expect(JSON.stringify(logs)).not.toContain(TOKEN);
    expect(db.writes).toEqual([]);
  }

  it.each([
    ['A name', (m: StagedManifest) => (resource(m).displayName = TOKEN)],
    [
      'A source label',
      (m: StagedManifest) => (resource(m).sourceLabel = TOKEN),
    ],
    [
      'An invocation key',
      (m: StagedManifest) => (resource(m).invocationKeys = [TOKEN]),
    ],
    ['An id', (m: StagedManifest) => (resource(m).id = TOKEN)],
    [
      'An id',
      (m: StagedManifest) => (resource(m).dependencyResourceIds = [TOKEN]),
    ],
    [
      'A pipeline key',
      (m: StagedManifest) => (resource(m).pipelineKey = TOKEN),
    ],
    ['An asset id', (m: StagedManifest) => (resource(m).assetId = TOKEN)],
    [
      'An installed item',
      (m: StagedManifest) =>
        (resource(m).installedItemRef = {
          kind: 'skill',
          sourceId: 'custom:app',
          skillName: TOKEN,
        }),
    ],
    [
      'A requirement name',
      (m: StagedManifest) =>
        (m.environmentRequirements = [requirement({ id: `mcp:${TOKEN}` })]),
    ],
    [
      'A requirement name',
      (m: StagedManifest) =>
        (m.environmentRequirements = [requirement({ displayName: TOKEN })]),
    ],
    [
      'A requirement name',
      (m: StagedManifest) =>
        (m.environmentRequirements = [
          requirement({ setupHint: `Use ${TOKEN}.` }),
        ]),
    ],
    [
      'A step name',
      (m: StagedManifest) =>
        (m.environmentRequirements = [
          requirement({ affectedSteps: [{ jobId: TOKEN, stepId: 'deploy' }] }),
        ]),
    ],
    [
      'A job name',
      (m: StagedManifest) => (m.bindings = [binding({ jobId: TOKEN })]),
    ],
    [
      'A step name',
      (m: StagedManifest) => (m.bindings = [binding({ stepId: TOKEN })]),
    ],
    [
      'An id',
      (m: StagedManifest) => (m.bindings = [binding({ resourceIds: [TOKEN] })]),
    ],
    [
      'A publisher note',
      (m: StagedManifest) => (m.publisherNotes = [note({ label: TOKEN })]),
    ],
    [
      'A step name',
      (m: StagedManifest) =>
        (m.publisherNotes = [
          note({ affectedSteps: [{ jobId: 'build', stepId: TOKEN }] }),
        ]),
    ],
  ])(
    'refuses %s that looks like a secret, naming only its kind and writing nothing (case %#)',
    async (kind, plant) => {
      stage(files(), 'PREPARED', {}, plant);
      await refusedEverywhere(
        `${kind} in this package looks like it contains a secret (a GitHub token). Rename it, then upload again.`,
      );
    },
  );

  it('names every kind of field it refused on in one message', async () => {
    stage(files(), 'PREPARED', {}, (m) => {
      resource(m).displayName = TOKEN;
      m.environmentRequirements = [requirement({ setupHint: `Use ${TOKEN}.` })];
    });
    await refusedEverywhere(
      'Names in this package look like they contain a secret (name, requirement name; a GitHub token). Rename them, then upload again.',
    );
  });

  it('refuses a secret-looking name before it reads any file', async () => {
    stage(
      [
        { path: 'SKILL.md', content: SKILL_MD },
        { path: 'notes.md', content: encoder.encode(`Use ${SENTINEL}.\n`) },
      ],
      'PREPARED',
      {},
      (m) =>
        (m.environmentRequirements = [requirement({ displayName: TOKEN })]),
    );
    await refusedEverywhere(
      'A requirement name in this package looks like it contains a secret (a GitHub token). Rename it, then upload again.',
    );
  });

  it('commits manifest text that only mentions a secret', async () => {
    stage(files(), 'PREPARED', {}, (m) => {
      const first = resource(m);
      first.id = 'a3bb15e1dae739c959ee1526cbeb28003ce77463';
      first.displayName = 'password-reset';
      first.sourceLabel = 'GitHub token helper';
      first.invocationKeys = ['/token-refresh'];
      m.environmentRequirements = [
        requirement({ setupHint: 'Set GITHUB_TOKEN in your environment.' }),
      ];
      m.bindings = [
        binding({ jobId: 'rotate-api-key', stepId: 'refresh-token' }),
      ];
      m.publisherNotes = [note({ label: '/password-reset' })];
    });
    const { status } = await commit();
    expect(status).toBe(200);
    expect(db.writes).toContain('pipelinePackage.upsert');
  });
});

describe('package upload commit refuses a bare npm token (CAN-7475)', () => {
  const NPM_TOKEN = `np${'m'}_${'U'.repeat(36)}`;
  const refusal = (error: string, path: string): Record<string, string> => ({
    error,
    code: 'capability_package_secret_detected',
    path,
    rule: 'npm_token',
  });

  async function refused(expected: Record<string, string>): Promise<void> {
    const { status, text } = await commit();
    expect(status).toBe(422);
    expect(JSON.parse(text)).toEqual(expected);
    expect(text).not.toContain(NPM_TOKEN);
    expect(logs).toEqual([
      {
        level: 'warn',
        message: expect.any(String),
        meta: {
          uploadId: UPLOAD_ID,
          digest: DIGEST,
          path: expected.path,
          rule: 'npm_token',
        },
      },
    ]);
    expect(JSON.stringify(logs)).not.toContain(NPM_TOKEN);
    expect(db.writes).toEqual([]);
  }

  it('refuses a file holding an npm token, naming the path and rule only', async () => {
    stage([
      { path: 'SKILL.md', content: SKILL_MD },
      {
        path: 'notes/publish.md',
        content: encoder.encode(`Publish with ${NPM_TOKEN}.\n`),
      },
    ]);
    await refused(
      refusal(
        'The package file deploy-helper/notes/publish.md looks like it contains a secret (an npm token). Remove it, then upload again.',
        'deploy-helper/notes/publish.md',
      ),
    );
  });

  it('refuses a file whose name is an npm token, never showing it', async () => {
    stage([
      { path: 'SKILL.md', content: SKILL_MD },
      { path: `${NPM_TOKEN}.txt`, content: encoder.encode('Plain notes.\n') },
    ]);
    await refused(
      refusal(
        'A file path in this package looks like it contains a secret (an npm token). Rename it, then upload again.',
        '[redacted path]',
      ),
    );
  });

  it('refuses manifest text holding an npm token, never showing it', async () => {
    stage([{ path: 'SKILL.md', content: SKILL_MD }], 'PREPARED', {}, (m) => {
      m.environmentRequirements = [
        {
          id: 'env:registry',
          kind: 'env',
          displayName: 'Registry',
          required: true,
          affectedSteps: [{ jobId: 'build', stepId: 'publish' }],
          setupHint: `Use ${NPM_TOKEN}.`,
        },
      ];
    });
    await refused(
      refusal(
        'A requirement name in this package looks like it contains a secret (an npm token). Rename it, then upload again.',
        '[redacted name]',
      ),
    );
  });

  it("commits text that only uses npm and npm's own variables", async () => {
    stage([
      { path: 'SKILL.md', content: SKILL_MD },
      {
        path: 'notes/publish.md',
        content: encoder.encode(
          'Set npm_config_registry, run npm publish, then print $npm_package_version.\n',
        ),
      },
    ]);
    const { status } = await commit();
    expect(status).toBe(200);
    expect(db.writes).toContain('pipelinePackage.upsert');
  });
});

describe('package upload commit refuses a token at the start of a line (CAN-7626)', () => {
  const LINE_TOKEN = `gh${'p'}_${'L'.repeat(30)}`;

  it('refuses a file holding a token after a line ending in a word character, naming the path and rule only', async () => {
    stage([
      { path: 'SKILL.md', content: SKILL_MD },
      {
        path: 'notes/deploy.md',
        content: encoder.encode(`echo done\n${LINE_TOKEN}\n`),
      },
    ]);
    const { status, text } = await commit();
    expect(status).toBe(422);
    expect(JSON.parse(text)).toEqual({
      error:
        'The package file deploy-helper/notes/deploy.md looks like it contains a secret (a GitHub token). Remove it, then upload again.',
      code: 'capability_package_secret_detected',
      path: 'deploy-helper/notes/deploy.md',
      rule: 'github_token',
    });
    expect(text).not.toContain(LINE_TOKEN);
    expect(logs).toEqual([
      {
        level: 'warn',
        message: expect.any(String),
        meta: {
          uploadId: UPLOAD_ID,
          digest: DIGEST,
          path: 'deploy-helper/notes/deploy.md',
          rule: 'github_token',
        },
      },
    ]);
    expect(JSON.stringify(logs)).not.toContain(LINE_TOKEN);
    expect(db.writes).toEqual([]);
  });
});

describe('package upload commit refuses a token after an escaped line break (CAN-7627)', () => {
  const ESCAPED_TOKEN = `gh${'p'}_${'Q'.repeat(30)}`;

  it.each([
    [
      'a JSON string',
      'notes/deploy.json',
      `{"note":"echo done\\n${ESCAPED_TOKEN}"}\n`,
    ],
    [
      'a YAML double-quoted string',
      'notes/deploy.yaml',
      `note: "echo done\\n${ESCAPED_TOKEN}"\n`,
    ],
  ])(
    'refuses %s holding a token after an escaped line break, naming the path and rule only',
    async (_label, path, content) => {
      stage([
        { path: 'SKILL.md', content: SKILL_MD },
        { path, content: encoder.encode(content) },
      ]);
      const { status, text } = await commit();
      expect(status).toBe(422);
      expect(JSON.parse(text)).toEqual({
        error: `The package file deploy-helper/${path} looks like it contains a secret (a GitHub token). Remove it, then upload again.`,
        code: 'capability_package_secret_detected',
        path: `deploy-helper/${path}`,
        rule: 'github_token',
      });
      expect(text).not.toContain(ESCAPED_TOKEN);
      expect(logs).toEqual([
        {
          level: 'warn',
          message: expect.any(String),
          meta: {
            uploadId: UPLOAD_ID,
            digest: DIGEST,
            path: `deploy-helper/${path}`,
            rule: 'github_token',
          },
        },
      ]);
      expect(JSON.stringify(logs)).not.toContain(ESCAPED_TOKEN);
      expect(db.writes).toEqual([]);
    },
  );
});

describe('package upload commit never shows a path that is a secret only as written or only when spaced (CAN-7627)', () => {
  it.each([
    ['only as written', 'notes/pwd=%53%65%63%72%65%74/setup.md'],
    ['only when spaced', `notes/done%0Agh${'p'}_${'U'.repeat(30)}/setup.md`],
  ])(
    'refuses a file path that is a secret %s, redacted in the error, the response and the log',
    async (_which, path) => {
      stage([
        { path: 'SKILL.md', content: SKILL_MD },
        { path, content: encoder.encode('Plain notes.\n') },
      ]);
      const { status, text } = await commit();
      expect(status).toBe(422);
      expect(JSON.parse(text)).toMatchObject({
        code: 'capability_package_secret_detected',
        path: '[redacted path]',
      });
      expect(text).not.toContain(path);
      expect(text).not.toContain(path.split('/')[1]);
      expect(logs).toEqual([
        {
          level: 'warn',
          message: expect.any(String),
          meta: expect.objectContaining({ path: '[redacted path]' }),
        },
      ]);
      expect(JSON.stringify(logs)).not.toContain(path.split('/')[1]);
      expect(db.writes).toEqual([]);
    },
  );

  // Every site here that shows or names a label goes through labelSecretRule
  // or displayableLabel, so none can check a label one way only (CAN-7627).
  it('the upload service checks labels only through the one helper', () => {
    const source = readFileSync(
      join(__dirname, '../pipeline-package-service.ts'),
      'utf8',
    );
    expect(source).not.toMatch(/findSharedTextCredentialRule\(/);
    expect(source).not.toMatch(/findSecretMaterialRule\(/);
    expect(source).toMatch(/labelSecretRule\(|displayableLabel\(/);
  });
});

describe('a skill package attachment checks skill and plugin files with the desktop shared check (CAN-7482)', () => {
  const PASSWORD = `pw${'Z'.repeat(12)}`;
  const LITERAL = `NPM_TOKEN=${PASSWORD}`;
  type Tree = {
    kind: string;
    runtimeKind: string;
    rootName: string;
    files: { path: string; text: string }[];
  };
  const skillTree = (
    files: { path: string; text: string }[],
    rootName = 'deploy-helper',
  ): Tree => ({
    kind: 'standalone_skill',
    runtimeKind: 'standalone_skill',
    rootName,
    files,
  });
  const committed = (trees: Tree[], { missingUpload = false } = {}) => {
    const blobs = new Map<string, Uint8Array>();
    const resources = trees.map((tree, index) => ({
      id: `resource-${index}`,
      kind: tree.kind,
      trees: [
        {
          provider: 'claude',
          runtimeKind: tree.runtimeKind,
          rootName: tree.rootName,
          entries: tree.files.map((file) => {
            const content = encoder.encode(file.text);
            blobs.set(sha(content), content);
            return {
              path: file.path,
              sha256: sha(content),
              size: content.byteLength,
              mode: 'read',
            };
          }),
        },
      ],
    }));
    const reads: string[][] = [];
    const tx = {
      pipelinePackageUpload: {
        findFirst: () =>
          Promise.resolve(
            missingUpload
              ? null
              : {
                  externalId: UPLOAD_ID,
                  committedPackage: {
                    id: 9,
                    digest: DIGEST,
                    manifest: { resources },
                  },
                },
          ),
      },
      capabilityBlob: {
        findMany: ({ where }: { where: { sha256: { in: string[] } } }) => {
          reads.push(where.sha256.in);
          return Promise.resolve(
            where.sha256.in.map((hash) => ({
              sha256: hash,
              content: blobs.get(hash),
            })),
          );
        },
      },
    };
    return { tx, reads };
  };
  const find = (trees: Tree[]) => {
    const { tx, reads } = committed(trees);
    return {
      reads,
      result: findCommittedPackageMemberSecret(tx as never, {
        ownerUserId: 7,
        committedPackageUploadId: UPLOAD_ID,
        expectedDigest: DIGEST,
      }),
    };
  };
  const notes = (text: string): Tree[] => [
    skillTree([
      { path: 'SKILL.md', text: '---\nname: deploy-helper\n---\nDeploys.\n' },
      { path: 'references/notes.md', text },
    ]),
  ];

  it.each([
    ['a credential variable', `Run with ${LITERAL} set.\n`, 'env_assignment'],
    [
      'a password in a URL',
      `Connect to postgres://admin:${PASSWORD}@db/app.\n`,
      'url_credentials',
    ],
    [
      'a password in a URL behind JSON escapes',
      `{"database":"postgres:\\/\\/admin:${PASSWORD}@db\\/app"}\n`,
      'url_credentials',
    ],
    [
      'a unicode-escaped password key in JSON',
      `{"\\u0070assword":${'7'.repeat(12)}}\n`,
      'credential_assignment',
    ],
    [
      'a token behind a unicode escape in YAML',
      `run: "deploy with gh\\u0070_${'Q'.repeat(30)}"\n`,
      'github_token',
    ],
    [
      'a token the package rule finds',
      `Deploy with ${SENTINEL}.\n`,
      'github_token',
    ],
    ['an npm token', `Publish with np${'m'}_${'U'.repeat(36)}.\n`, 'npm_token'],
  ])(
    'finds %s in a supporting file, naming the skill, file and rule only',
    async (_label, text, rule) => {
      const finding = await find(notes(text)).result;
      expect(finding).toMatchObject({
        ownerName: 'deploy-helper',
        file: 'references/notes.md',
        rule,
      });
      expect(finding?.message).toMatch(
        /^The skill "deploy-helper" looks like it contains a secret \(.+ in references\/notes\.md\)\./,
      );
      expect(logs).toEqual([
        {
          level: 'warn',
          message: 'Package attachment refused: secret-looking file',
          meta: {
            uploadId: UPLOAD_ID,
            digest: DIGEST,
            path: 'references/notes.md',
            rule,
          },
        },
      ]);
      for (const shown of [JSON.stringify(finding), JSON.stringify(logs)]) {
        expect(shown).not.toContain(PASSWORD);
        expect(shown).not.toContain(SENTINEL);
        expect(shown).not.toContain('Q'.repeat(30));
        expect(shown).not.toContain(`np${'m'}_${'U'.repeat(36)}`);
      }
    },
  );

  it('fails an invalid or expired upload as its attachment does, reading no file', async () => {
    const { tx, reads } = committed(notes(`Run with ${LITERAL} set.\n`), {
      missingUpload: true,
    });
    await expect(
      findCommittedPackageMemberSecret(tx as never, {
        ownerUserId: 7,
        committedPackageUploadId: UPLOAD_ID,
        expectedDigest: DIGEST,
      }),
    ).rejects.toMatchObject({
      status: 400,
      message: 'Committed package upload is invalid or expired',
    });
    expect(reads).toEqual([]);
  });

  it('says a JSON file too deeply nested to check could not be checked', async () => {
    const finding = await find(
      notes(`${'['.repeat(20_000)}${']'.repeat(20_000)}\n`),
    ).result;
    expect(finding).toEqual({
      message:
        'The skill "deploy-helper" has a file, references/notes.md, that is nested too deeply to check for secrets. Simplify it, then share again.',
      ownerName: 'deploy-helper',
      file: 'references/notes.md',
      rule: 'unreadable',
    });
  });

  it("names a plugin's file as the plugin's", async () => {
    const finding = await find([
      {
        kind: 'plugin_skill',
        runtimeKind: 'plugin_fragment',
        rootName: 'release-tools',
        files: [{ path: 'skills/notes/notes.md', text: `${LITERAL}\n` }],
      },
    ]).result;
    expect(finding?.message).toBe(
      'The plugin "release-tools" looks like it contains a secret (a credential variable in skills/notes/notes.md). Remove it, or replace it with a placeholder such as ${{ secrets.NAME }}, then share again.',
    );
  });

  it('never shows a skill name or file path that looks like a secret', async () => {
    const finding = await find([
      skillTree(
        [{ path: `keys/${SENTINEL}.md`, text: `${LITERAL}\n` }],
        `deploy-${SENTINEL}`,
      ),
    ]).result;
    expect(finding).toMatchObject({
      ownerName: '[redacted name]',
      file: '[redacted path]',
      rule: 'env_assignment',
    });
    expect(JSON.stringify(finding)).not.toContain(SENTINEL);
    expect(logs).toEqual([
      {
        level: 'warn',
        message: 'Package attachment refused: secret-looking file',
        meta: {
          uploadId: UPLOAD_ID,
          digest: DIGEST,
          path: '[redacted path]',
          rule: 'env_assignment',
        },
      },
    ]);
  });

  // A name or path that is a secret only as written (its percent escapes
  // read as spaces hide it) or only when spaced is never shown either
  // (CAN-7627).
  it.each([
    ['only as written', 'pwd=%53%65%63%72%65%74'],
    ['only when spaced', `done%0Agh${'p'}_${'T'.repeat(30)}`],
  ])(
    'never shows a skill name or file path that is a secret %s',
    async (_which, label) => {
      const finding = await find([
        skillTree([{ path: `keys/${label}.md`, text: `${LITERAL}\n` }], label),
      ]).result;
      expect(finding).toMatchObject({
        ownerName: '[redacted name]',
        file: '[redacted path]',
        rule: 'env_assignment',
      });
      expect(JSON.stringify(finding)).not.toContain(label);
      expect(JSON.stringify(logs)).not.toContain(label);
      expect(logs).toEqual([
        {
          level: 'warn',
          message: 'Package attachment refused: secret-looking file',
          meta: expect.objectContaining({ path: '[redacted path]' }),
        },
      ]);
    },
  );

  const workflowTree = (kind: string, runtimeKind: string): Tree => ({
    kind,
    runtimeKind,
    rootName: 'release',
    files: [{ path: 'notes.md', text: `${LITERAL}\n` }],
  });

  it.each([
    ['file_asset', 'pipeline_asset', 'asset'],
    ['automation_pipeline', 'automation_pipeline', 'pipeline'],
    ['child_pipeline', 'standalone_skill', 'child pipeline'],
    ['pipeline_action', 'plugin_fragment', 'pipeline action'],
  ])(
    'reads a %s file with the shared check too, naming it by its kind, as the desktop does (CAN-7492)',
    async (kind, runtimeKind, label) => {
      expect(await find([workflowTree(kind, runtimeKind)]).result).toEqual({
        message: `The ${label} "release" looks like it contains a secret (a credential variable in notes.md). Remove it, or replace it with a placeholder such as \${{ secrets.NAME }}, then share again.`,
        ownerName: 'release',
        file: 'notes.md',
        rule: 'env_assignment',
      });
    },
  );

  it('leaves definitions to the package rule, as the desktop does', async () => {
    const { result, reads } = find([
      workflowTree('pipeline_definition', 'standalone_skill'),
    ]);
    expect(await result).toBeNull();
    expect(reads).toEqual([]);
  });

  it.each([
    ['an environment reference', 'Run with NPM_TOKEN=${NPM_TOKEN} set.\n'],
    ['a named placeholder', 'token: <your token>\n'],
    ['a secrets expression', 'Use ${{ secrets.NPM_TOKEN }} to publish.\n'],
    ['a URL with no password', 'Connect to postgres://admin@db/app.\n'],
    ['plain notes', 'Run the deploy script from the repository root.\n'],
  ])('finds nothing in %s', async (_label, text) => {
    expect(await find(notes(text)).result).toBeNull();
    expect(logs).toEqual([]);
  });

  it('reads each distinct file once', async () => {
    const same = `Run with ${LITERAL} set.\n`;
    const { result, reads } = find([
      skillTree([
        { path: 'a.md', text: 'Clean.\n' },
        { path: 'b.md', text: 'Clean.\n' },
      ]),
      skillTree([{ path: 'c.md', text: same }], 'other-helper'),
    ]);
    expect(await result).toMatchObject({
      ownerName: 'other-helper',
      file: 'c.md',
    });
    expect(reads).toHaveLength(1);
    expect(reads[0]).toHaveLength(2);
  });

  it('leaves the commit as it was: a file only the shared check catches still commits, whatever the package is for', async () => {
    stage([
      { path: 'SKILL.md', content: SKILL_MD },
      {
        path: 'notes.md',
        content: encoder.encode(`Run with ${LITERAL} set.\n`),
      },
    ]);
    const { status } = await commit();
    expect(status).toBe(200);
    expect(db.writes).toContain('pipelinePackage.upsert');
  });
});
