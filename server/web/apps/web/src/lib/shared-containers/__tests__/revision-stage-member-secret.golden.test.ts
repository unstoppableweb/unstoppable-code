/**
 * CAN-7599: staging a shared-container revision runs the desktop's shared
 * member check on the package it links, whether the publisher uploads a new
 * package or carries its parent revision's. A carried package may have been
 * linked before any check ran, so it is read as well. A file the check
 * catches is refused with the skill share's 422
 * `collection_skill_secret_detected`, naming the skill or plugin, file and
 * rule, before the staging session is written, and the matched text is in no
 * body, error or log line. Both stage routes answer that 422.
 */
const OWNER_ID = 7;
const CONTAINER_ID = '0d1e2f3a-4b5c-4d6e-8f7a-9b0c1d2e3f4a';
const UPLOAD_ID = '8c1d2e3f-4a5b-4c6d-8e7f-9a0b1c2d3e4f';
const PARENT_REVISION_ID = '3a4b5c6d-7e8f-4a0b-9c1d-2e3f4a5b6c7d';
const ARTIFACT_ID = '5e6f7a8b-9c0d-4e1f-8a2b-3c4d5e6f7a8b';
const DIGEST = `pp:v1:${'A'.repeat(43)}`;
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
  accountRoute: (_name: string, handler: unknown) => handler,
}));
jest.mock('@/lib/session-user', () => ({
  jsonError: (status: number, error: string) =>
    Response.json({ error }, { status }),
  getCurrentSessionUser: () => Promise.resolve({ ok: true }),
}));
jest.mock('@/lib/plans/plan-web-session', () => ({
  getCanopyApiUserForWebSession: () => Promise.resolve(mockUser()),
}));
jest.mock('@/lib/canopy-api-auth', () => ({
  ...jest.requireActual('@/lib/canopy-api-auth'),
  getCurrentCanopyApiUser: () =>
    Promise.resolve({ ok: true, user: mockUser() }),
}));
jest.mock('../container-auth', () => ({
  resolveContainerAccess: () =>
    Promise.resolve({
      isOwner: true,
      container: {
        id: 1,
        externalId: CONTAINER_ID,
        organizationId: null,
        containerType: 'WORKTREE',
        worktreeId: 5,
        ownerUser: { externalId: '6b7c8d9e-0f1a-4b2c-8d3e-4f5a6b7c8d9e' },
      },
    }),
  sharingPolicyProhibitsArtifactTransfer: () => false,
}));
jest.mock('../publication-config', () => ({
  isSharedContainerPublicationDisabled: () => false,
}));
jest.mock('../artifact-key-service', () => ({
  createSharedContainerArtifactKey: () => ({
    encryptedDataKey: 'wrapped',
    encryptionKeyVersion: 'v1',
  }),
  unwrapSharedContainerArtifactKey: () => {
    throw new Error('unexpected unwrap');
  },
}));
jest.mock('../grant-service', () => ({
  lockAuthorizedSourceWorktree: () => Promise.resolve(),
  mapConcurrentGrantError: () => null,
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
import type { CurrentCanopyApiUser } from '@/lib/canopy-api-auth';
import type { SharedContainerStageRevisionRequest } from '@canopy/protocol/shared-containers';
import { stageSharedContainerRevision } from '../revision-publish-service';
import { POST as v1Stage } from '@/app/api/v1/shared-containers/[containerId]/revisions/stage/route';
import { POST as accountStage } from '@/app/api/account/shared-containers/[containerId]/revisions/stage/route';

const user = mockUser() as unknown as CurrentCanopyApiUser;
const encode = (text: string): Uint8Array => new TextEncoder().encode(text);
const sha = (bytes: Uint8Array): string =>
  createHash('sha256').update(bytes).digest('hex');

const CLEAN_SKILL =
  '---\nname: deploy-helper\ndescription: Deploys.\n---\nRun the deploy script.\n';
const PLACEHOLDER_NOTES =
  'Run with NPM_TOKEN=${NPM_TOKEN} set, or ${{ secrets.NPM_TOKEN }}.\n';

/** A package whose skill carries a supporting file holding `notes`. */
function packageWith(notes: string): {
  manifest: Record<string, unknown>;
  blobs: Array<{ sha256: string; content: Uint8Array }>;
} {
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
  return {
    manifest: {
      version: 1,
      pipelineContentHash: 'c'.repeat(64),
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
    },
    blobs: files.map((file) => ({
      sha256: sha(file.content),
      content: file.content,
    })),
  };
}

/**
 * A workflow package whose pipeline carries an asset folder holding `notes`
 * (CAN-7492).
 */
function workflowPackageWith(notes: string): ReturnType<typeof packageWith> {
  const pipelineYaml = encode('name: deploy\njobs: {}\n');
  const assetNotes = encode(notes);
  const entry = (path: string, content: Uint8Array) => ({
    path,
    sha256: sha(content),
    size: content.byteLength,
    mode: 'read',
  });
  return {
    manifest: {
      version: 1,
      pipelineContentHash: sha(pipelineYaml),
      resources: [
        {
          id: 'deploy',
          kind: 'automation_pipeline',
          displayName: 'deploy',
          sourceLabel: 'Your pipelines',
          sourceVisibility: 'local',
          invocationKeys: [],
          dependencyResourceIds: ['data'],
          pipelineKey: 'deploy',
          pipelineContentHash: sha(pipelineYaml),
          trees: [
            {
              provider: 'claude',
              runtimeKind: 'automation_pipeline',
              rootName: 'deploy',
              entries: [entry('pipeline.yaml', pipelineYaml)],
            },
          ],
        },
        {
          id: 'data',
          kind: 'file_asset',
          displayName: 'data',
          sourceLabel: 'Your pipelines',
          sourceVisibility: 'local',
          invocationKeys: [],
          dependencyResourceIds: [],
          pipelineKey: 'deploy',
          assetId: 'data',
          installMode: 'seed',
          required: true,
          trees: [
            {
              provider: 'claude',
              runtimeKind: 'pipeline_asset',
              rootName: 'data',
              entries: [entry('notes.md', assetNotes)],
            },
          ],
        },
      ],
      bindings: [{ target: 'subject', resourceIds: ['deploy'] }],
      environmentRequirements: [],
      totalFiles: 2,
      totalBytes: pipelineYaml.byteLength + assetNotes.byteLength,
    },
    blobs: [pipelineYaml, assetNotes].map((content) => ({
      sha256: sha(content),
      content,
    })),
  };
}

/** The reads every stage makes before it reaches the package. */
function stageBase(): void {
  db.answers['sharedContainerStagingSession.findMany'] = () => [];
  db.answers.$queryRaw = () => [{ id: 1 }];
  db.answers['sharedContainerStagingSession.findUnique'] = () => null;
  db.answers['sharedContainerStagingSession.count'] = () => 0;
}

/** A committed upload of a package whose supporting file holds `notes`. */
function stageUpload(notes: string): void {
  stageBase();
  const pkg = packageWith(notes);
  db.answers['pipelinePackageUpload.findFirst'] = () => ({
    externalId: UPLOAD_ID,
    committedPackage: {
      id: 9,
      digest: DIGEST,
      pipelineContentHash: 'c'.repeat(64),
      manifest: pkg.manifest,
    },
  });
  db.answers['pipelinePackage.findUniqueOrThrow'] = () => ({
    manifest: pkg.manifest,
    digest: DIGEST,
  });
  db.answers['capabilityBlob.findMany'] = () => pkg.blobs;
}

/**
 * A parent revision whose linked package holds `notes`, as a revision
 * published before the check ran may.
 */
function stageParentPackage(
  notes: string | null,
  kind: 'standalone_skill' | 'file_asset' = 'standalone_skill',
): void {
  stageBase();
  db.answers['sharedContainerRevision.findFirst'] = () => ({
    id: 3,
    externalId: PARENT_REVISION_ID,
    packageLink: notes === null ? null : { packageId: 9 },
    artifacts: [],
  });
  if (notes === null) return;
  const pkg =
    kind === 'file_asset' ? workflowPackageWith(notes) : packageWith(notes);
  db.answers['pipelinePackage.findUniqueOrThrow'] = () => ({
    manifest: pkg.manifest,
    digest: DIGEST,
  });
  db.answers['capabilityBlob.findMany'] = () => pkg.blobs;
}

/** An upload that is committed but expired: it isn't live, only expired. */
function stageExpiredUpload(): void {
  stageBase();
  let lookups = 0;
  db.answers['pipelinePackageUpload.findFirst'] = () => {
    lookups += 1;
    return lookups === 1 ? null : { externalId: UPLOAD_ID };
  };
}

const baseRequest = {
  title: 'Ops worktree',
  idempotencyKey: '1b2c3d4e-5f6a-4b7c-8d9e-0f1a2b3c4d5e',
  sourceDeviceId: 'device-1',
  schemaVersion: 1,
  artifacts: [
    {
      artifactId: ARTIFACT_ID,
      path: 'notes/readme.md',
      representation: 'BLOB',
      hash: `sha256:${'b'.repeat(64)}`,
      objectSizeBytes: '10',
    },
  ],
} as const;
const UPLOAD_REQUEST: SharedContainerStageRevisionRequest = {
  ...baseRequest,
  artifacts: [...baseRequest.artifacts],
  capabilityPackage: { version: 1, digest: DIGEST },
  committedPackageUploadId: UPLOAD_ID,
};
const CARRY_REQUEST: SharedContainerStageRevisionRequest = {
  ...baseRequest,
  artifacts: [...baseRequest.artifacts],
  parentRevisionId: PARENT_REVISION_ID,
  carryParentPackage: true,
};

const REFUSED = {
  code: 'collection_skill_secret_detected',
  skillName: 'deploy-helper',
  file: 'references/notes.md',
  rule: 'env_assignment',
};
const SKILL_MESSAGE =
  'The skill "deploy-helper" looks like it contains a secret (a credential variable in references/notes.md). Remove it, or replace it with a placeholder such as ${{ secrets.NAME }}, then share again.';
// The keys of the 422 every CAN-7596 package attachment answers.
const CAN_7596_BODY_KEYS = ['code', 'error', 'file', 'rule', 'skillName'];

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

const SESSION_WRITE = 'sharedContainerStagingSession.create';

describe('a shared-container revision stage refuses a package whose skill or plugin file the shared member check catches (CAN-7599)', () => {
  it('refuses a new package whose supporting file holds a literal credential, before the session is written', async () => {
    stageUpload(`Run with ${LITERAL} set.\n`);
    const error = await caught(() =>
      stageSharedContainerRevision(user, CONTAINER_ID, UPLOAD_REQUEST),
    );
    expect(error).toMatchObject({
      status: 422,
      code: 'collection_skill_secret_detected',
      body: { ...REFUSED, error: SKILL_MESSAGE },
    });
    expect(JSON.stringify(error)).not.toContain(LITERAL_VALUE);
    expect(db.calls).not.toContain(SESSION_WRITE);
  });

  it('refuses a carried parent package linked before the check ran, before the session is written', async () => {
    stageParentPackage(`Run with ${LITERAL} set.\n`);
    const error = await caught(() =>
      stageSharedContainerRevision(user, CONTAINER_ID, CARRY_REQUEST),
    );
    expect(error).toMatchObject({
      status: 422,
      code: 'collection_skill_secret_detected',
      body: { ...REFUSED, error: SKILL_MESSAGE },
    });
    expect(JSON.stringify(error)).not.toContain(LITERAL_VALUE);
    expect(db.calls).not.toContain(SESSION_WRITE);
  });

  it('refuses a carried parent package whose workflow asset holds a credential, naming the asset (CAN-7492)', async () => {
    stageParentPackage(`Run with ${LITERAL} set.\n`, 'file_asset');
    const error = await caught(() =>
      stageSharedContainerRevision(user, CONTAINER_ID, CARRY_REQUEST),
    );
    expect(error).toMatchObject({
      status: 422,
      code: 'collection_skill_secret_detected',
      body: {
        ...REFUSED,
        skillName: 'data',
        file: 'notes.md',
        error:
          'The asset "data" looks like it contains a secret (a credential variable in notes.md). Remove it, or replace it with a placeholder such as ${{ secrets.NAME }}, then share again.',
      },
    });
    expect(JSON.stringify(error)).not.toContain(LITERAL_VALUE);
    expect(db.calls).not.toContain(SESSION_WRITE);
  });

  it('still stages a new package whose files only name placeholders', async () => {
    stageUpload(PLACEHOLDER_NOTES);
    // Past the check the stage writes its session, which this database
    // refuses: the error is that write, not a refusal.
    const error = await caught(() =>
      stageSharedContainerRevision(user, CONTAINER_ID, UPLOAD_REQUEST),
    );
    expect(error).not.toMatchObject({ status: 422 });
    expect(db.calls).toContain(SESSION_WRITE);
  });

  it('still stages a carried parent package whose files only name placeholders', async () => {
    stageParentPackage(PLACEHOLDER_NOTES);
    const error = await caught(() =>
      stageSharedContainerRevision(user, CONTAINER_ID, CARRY_REQUEST),
    );
    expect(error).not.toMatchObject({ status: 422 });
    expect(db.calls).toContain(SESSION_WRITE);
  });

  it('keeps the parent-package-unavailable refusal, reading no file', async () => {
    stageParentPackage(null);
    const error = await caught(() =>
      stageSharedContainerRevision(user, CONTAINER_ID, CARRY_REQUEST),
    );
    expect(error).toMatchObject({
      status: 422,
      code: 'shared_container_parent_package_unavailable',
    });
    expect(db.calls).not.toContain('capabilityBlob.findMany');
  });

  it('keeps the expired-upload refusal, reading no file', async () => {
    stageExpiredUpload();
    const error = await caught(() =>
      stageSharedContainerRevision(user, CONTAINER_ID, UPLOAD_REQUEST),
    );
    expect(error).toMatchObject({
      status: 422,
      code: 'shared_container_package_upload_expired',
    });
    expect(db.calls).not.toContain('capabilityBlob.findMany');
  });
});

describe('both stage routes answer the refusal with the CAN-7596 body (CAN-7599)', () => {
  const params = { params: Promise.resolve({ containerId: CONTAINER_ID }) };
  const post = (body: unknown): Request =>
    new Request('https://example.test/api', {
      method: 'POST',
      body: JSON.stringify(body),
      headers: { 'content-type': 'application/json' },
    });

  it.each([
    ['v1', 'a new package', v1Stage, UPLOAD_REQUEST],
    ['v1', 'a carried package', v1Stage, CARRY_REQUEST],
    ['account', 'a new package', accountStage, UPLOAD_REQUEST],
    ['account', 'a carried package', accountStage, CARRY_REQUEST],
  ] as const)(
    'the %s stage route answers 422 for %s with code, skill, file and rule only',
    async (_route, _kind, route, body) => {
      if (body === UPLOAD_REQUEST) stageUpload(`Run with ${LITERAL} set.\n`);
      else stageParentPackage(`Run with ${LITERAL} set.\n`);
      const response = await route(post(body), params as never);
      const text = await response.text();
      expect(text).not.toContain(LITERAL_VALUE);
      expect(response.status).toBe(422);
      const parsed = JSON.parse(text) as Record<string, unknown>;
      expect(Object.keys(parsed).sort()).toEqual(
        [...CAN_7596_BODY_KEYS].sort(),
      );
      expect(parsed).toMatchObject({ ...REFUSED, error: SKILL_MESSAGE });
      expect(db.calls).not.toContain(SESSION_WRITE);
    },
  );
});
