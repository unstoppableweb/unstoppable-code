/**
 * Golden (CAN-8018): the desktop publish core behind `shared-artifacts:create`
 * and `revise`: `publish.ts` stages, uploads and commits one prepared source
 * per action with derived idempotency keys, `source-index.ts` records which
 * artifact a source became so Share reopens it, and `prepare.ts` reads a
 * workspace file inside its root and prepares it per kind. The hosted client
 * is a recording fake; the index and the files are real, in a temp dir.
 */
import { createHash } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type * as PathModule from 'node:path';
import type { SharedArtifact } from '@canopy/protocol/canopy-core';
import { SHARED_CONTAINER_VIEWER_PROJECT_ID } from '@canopy/desktop-shared/types';
import {
  parseSharedArtifactSiteBundle,
  serializeSharedArtifactSiteBundle,
} from '@canopy/protocol/shared-artifacts';

const mockBase = realpathSync(mkdtempSync(join(tmpdir(), 'sa-publish-')));
const mockRoot = join(mockBase, 'root');
const mockOutside = join(mockBase, 'outside');
const mockData = join(mockBase, 'data');
mkdirSync(mockRoot);
mkdirSync(mockOutside);
mkdirSync(mockData);

jest.mock('../lib/paths', () => ({
  ...jest.requireActual<object>('../lib/paths'),
  // Every project's worktree data sits under `mockData/<project>`, so the
  // reverse lookup (CAN-8227) walks the same files the index writes.
  getWorkspacesRootDir: (): string => mockData,
  getAppWorkspacesRootDir: (): string =>
    jest
      .requireActual<typeof PathModule>('node:path')
      .join(mockBase, 'no-app-workspaces'),
  getWorktreeDataRootDir: (projectId: string): string =>
    jest
      .requireActual<typeof PathModule>('node:path')
      .join(mockData, projectId),
  getWorktreeSharedArtifactSourcesPath: (
    projectId: string,
    worktreeId: string,
  ): string =>
    jest
      .requireActual<typeof PathModule>('node:path')
      .join(mockData, projectId, worktreeId, 'shared-artifact-sources.json'),
}));
const mockWarnings: string[] = [];
jest.mock('../lib/main-process-logging', () => ({
  logMainProcessWarn: (message: string): void => {
    mockWarnings.push(message);
  },
}));
jest.mock('../services/files-service', () => ({
  resolveRemoteControlFileTarget: (request: {
    readonly relativePath: string;
  }): Promise<unknown> => {
    const path = jest.requireActual<typeof PathModule>('node:path');
    if (request.relativePath.split('/').includes('..'))
      return Promise.reject(new Error('outside the root'));
    return Promise.resolve({
      root: { repoId: 'repo', absolutePath: mockRoot },
      rootReal: mockRoot,
      relativePath: request.relativePath,
      joinedAbsolutePath: path.join(
        mockRoot,
        ...request.relativePath.split('/'),
      ),
    });
  },
}));
jest.mock('../lib/file-browser-roots', () => ({
  getFileBrowserRoots: (): Promise<unknown> =>
    Promise.resolve({
      roots: [{ repoId: 'repo', absolutePath: mockRoot }],
      rootMap: new Map(),
    }),
  getFileBrowserSupplementalWatchPaths: (): string[] => [],
}));
jest.mock('../services/chat-state-service', () => ({
  getChatStateService: (): unknown => ({}),
}));
jest.mock('../codex/runtime-service', () => ({
  getCodexRuntimeService: (): unknown => ({
    getCanonicalState: (): Promise<never> =>
      Promise.reject(new Error('no codex state')),
  }),
}));

import {
  SharedArtifactHostedError,
  sharedArtifactFailure,
  type SharedArtifactHostedClient,
} from '../shared-artifacts/hosted-client';
import {
  prepareSharedArtifactSource,
  readSharedArtifactPageTitle,
  resolveSharedArtifactSource,
  sharedArtifactSourceFromIndexKey,
  type PreparedSharedArtifact,
} from '../shared-artifacts/prepare';
import {
  createSharedArtifactPosterCapture,
  markdownPosterDocument,
  type SharedArtifactPosterDeps,
} from '../shared-artifacts/poster';
import {
  createSharedArtifactPublisher,
  type SharedArtifactPublishDeps,
} from '../shared-artifacts/publish';
import {
  dropSharedArtifactSourceEntries,
  findSharedArtifactSourceEntries,
  readSharedArtifactSourceEntry,
  writeSharedArtifactSourceEntry,
} from '../shared-artifacts/source-index';

const ARTIFACT_ID = '11111111-1111-4111-8111-111111111111';
const USER_ID = '33333333-3333-4333-8333-333333333333';
const TEAM_ID = '44444444-4444-4444-8444-444444444444';
const NOW = '2026-11-27T00:00:00.000Z';
const SCOPE = { projectId: 'project-1', worktreeId: 'worktree-1' };

function sha256(bytes: Buffer): string {
  return createHash('sha256').update(bytes).digest('hex');
}

function artifact(content: Buffer): SharedArtifact {
  return {
    id: ARTIFACT_ID,
    kind: 'html',
    mediaType: 'text/html',
    title: 'Title',
    shareScope: 'private',
    owner: { type: 'user', userId: USER_ID, name: 'Owner' },
    createdBy: { userId: USER_ID, name: 'Owner' },
    createdAt: NOW,
    updatedAt: NOW,
    public: { enabled: false, publishedAt: null, unpublishedAt: null },
    latestRevision: {
      id: '55555555-5555-4555-8555-555555555555',
      revisionNumber: 1,
      sha256: sha256(content),
      byteLength: content.byteLength,
      mediaType: 'text/html',
      author: { userId: USER_ID, name: 'Owner' },
      createdAt: NOW,
    },
    revisionCount: 1,
    takedown: null,
    permissions: {
      canEdit: true,
      canChangeAudience: true,
      canSetPublic: true,
      canUnshare: true,
      canViewAnalytics: true,
      canTakedown: false,
    },
    publicSharingAllowed: true,
  };
}

interface Harness {
  readonly calls: string[];
  readonly publisher: ReturnType<typeof createSharedArtifactPublisher>;
  setBytes(bytes: Buffer): void;
  setAccountCurrent(current: () => boolean): void;
  loseCommitAnswers(count: number): void;
  failUploads(count: number): void;
  /** The next content PUT answers only once `gate` resolves. */
  holdUpload(gate: Promise<void>): void;
  /** The next `count` setPublic calls fail with no answer. */
  failSetPublic(count: number): void;
  /** Fields `get` answers over the stored artifact. */
  patchArtifact(patch: Partial<SharedArtifact>): void;
  /** The next stage rejects with `failure`. */
  failStage(failure: Error): void;
  /** Each stage's revision target, in order. */
  readonly stageTargets: unknown[];
  /**
   * Each poster stage's declared poster and content upload (CAN-8238);
   * `stage` takes none (CAN-8247).
   */
  readonly stagePosters: unknown[];
  readonly stagePosterUploads: string[];
  /** The next poster stage rejects with `failure`. */
  failStagePoster(failure: Error): void;
  /** The next `count` poster PUTs fail. */
  failPosterUploads(count: number): void;
  /** Each commit's mode, in order. */
  readonly commitModes: unknown[];
}

/**
 * A hosted service fake with the server's idempotency: a stage key replays
 * its upload, a committed upload refuses another `PUT`, and a commit key
 * replays its artifact. The real source index stores entries.
 */
function harness(
  overrides: Partial<SharedArtifactPublishDeps> = {},
  sourceKey = 'source-1',
): Harness {
  const calls: string[] = [];
  const stages = new Map<string, { id: string; bytes: number }>();
  const committed = new Map<string, SharedArtifact>();
  let bytes: Buffer = Buffer.from('<p>first</p>');
  let stored = bytes;
  let accountCurrent = (): boolean => true;
  let lostCommitAnswers = 0;
  let failingUploads = 0;
  let uploadGate: Promise<void> | undefined;
  let failingSetPublic = 0;
  let patch: Partial<SharedArtifact> = {};
  let stageFailure: Error | undefined;
  const stageTargets: unknown[] = [];
  const stagePosters: unknown[] = [];
  const stagePosterUploads: string[] = [];
  const posterStages = new Map<string, { id: string; bytes: number }>();
  let stagePosterFailure: Error | undefined;
  let failingPosterUploads = 0;
  const commitModes: unknown[] = [];
  const client: SharedArtifactHostedClient = {
    get: () => {
      calls.push('get');
      return Promise.resolve({ artifact: { ...artifact(stored), ...patch } });
    },
    list: () => Promise.resolve({ artifacts: [], nextCursor: null }),
    stage: (params) => {
      const key = params._meta.idempotencyKey;
      calls.push(`stage:${key}`);
      stageTargets.push(params.target);
      if (stageFailure !== undefined) {
        const failure = stageFailure;
        stageFailure = undefined;
        return Promise.reject(failure);
      }
      const existing = stages.get(key);
      const stage = existing ?? {
        id: `22222222-2222-4222-8222-22222222222${String(stages.size)}`,
        bytes: params.byteLength,
      };
      stages.set(key, stage);
      return Promise.resolve({
        upload: {
          id: stage.id,
          uploadPath: `/api/v1/shared-artifacts/uploads/${stage.id}`,
          expiresAt: NOW,
          maxBytes: stage.bytes,
        },
      });
    },
    stagePoster: (params) => {
      const key = params._meta.idempotencyKey;
      calls.push(`stagePoster:${key}`);
      stagePosters.push(params.poster);
      stagePosterUploads.push(params.uploadId);
      if (stagePosterFailure !== undefined) {
        const failure = stagePosterFailure;
        stagePosterFailure = undefined;
        return Promise.reject(failure);
      }
      if (committed.has(params.uploadId))
        return Promise.reject(
          sharedArtifactFailure(
            'failed_precondition',
            'core.sharedArtifact.uploadNotReady',
          ),
        );
      // A key replays its first stage, with its first poster's length.
      const staged = posterStages.get(key) ?? {
        id: params.uploadId.replace(/^22222222/, '44444444'),
        bytes: params.poster.byteLength,
      };
      posterStages.set(key, staged);
      return Promise.resolve({
        posterUpload: {
          id: staged.id,
          uploadPath: `/api/v1/shared-artifacts/uploads/${staged.id}`,
          expiresAt: NOW,
          maxBytes: staged.bytes,
        },
      });
    },
    readPoster: () => Promise.reject(new Error('unused')),
    upload: (upload) => {
      if (upload.id.startsWith('44444444')) {
        calls.push('upload-poster');
        if (failingPosterUploads > 0) {
          failingPosterUploads -= 1;
          return Promise.reject(sharedArtifactFailure('unavailable'));
        }
        return Promise.resolve();
      }
      calls.push('upload');
      const answer = (): Promise<void> => {
        if (committed.has(upload.id))
          return Promise.reject(
            sharedArtifactFailure(
              'failed_precondition',
              'core.sharedArtifact.uploadNotReady',
            ),
          );
        if (failingUploads > 0) {
          failingUploads -= 1;
          return Promise.reject(sharedArtifactFailure('unavailable'));
        }
        return Promise.resolve();
      };
      const gate = uploadGate;
      uploadGate = undefined;
      return gate === undefined ? answer() : gate.then(answer);
    },
    commit: (params) => {
      calls.push(`commit:${params._meta.idempotencyKey}`);
      commitModes.push(params.mode);
      const fresh = artifact(bytes);
      const result =
        committed.get(params.uploadId) ??
        (params.mode.type === 'create' && params.mode.public === true
          ? {
              ...fresh,
              public: { enabled: true, publishedAt: NOW, unpublishedAt: null },
            }
          : fresh);
      committed.set(params.uploadId, result);
      stored = bytes;
      if (lostCommitAnswers > 0) {
        lostCommitAnswers -= 1;
        return Promise.reject(sharedArtifactFailure('unavailable'));
      }
      return Promise.resolve(result);
    },
    updateAudience: () => Promise.resolve(artifact(stored)),
    setPublic: (params) => {
      calls.push(
        `setPublic:${params._meta.idempotencyKey}:${String(params.public)}`,
      );
      if (failingSetPublic > 0) {
        failingSetPublic -= 1;
        return Promise.reject(sharedArtifactFailure('unavailable'));
      }
      return Promise.resolve(artifact(stored));
    },
    unshare: () => Promise.resolve({ unshared: true }),
    takedown: () => Promise.resolve(artifact(stored)),
    republish: (params) => {
      calls.push(
        `republish:${params._meta.idempotencyKey}:${params.grantId}:${params.automationId}`,
      );
      const result = committed.get(params.uploadId) ?? artifact(bytes);
      committed.set(params.uploadId, result);
      stored = bytes;
      return Promise.resolve(result);
    },
    grantCreate: () => Promise.reject(new Error('unused')),
    grantRevoke: () => Promise.reject(new Error('unused')),
  };
  const deps: SharedArtifactPublishDeps = {
    requireAccount: () =>
      Promise.resolve({
        accountId: 'account-1',
        credentials: { baseUrl: 'https://cloud.test', apiKey: 'key' },
      }),
    isCurrentAccount: () => Promise.resolve(accountCurrent()),
    client: () => client,
    resolve: () => Promise.resolve({ scope: SCOPE, sourceKey, kind: 'html' }),
    prepare: () =>
      Promise.resolve({
        kind: 'html',
        mediaType: 'text/html',
        bytes,
        sha256: sha256(bytes),
      }),
    readEntry: readSharedArtifactSourceEntry,
    writeEntry: writeSharedArtifactSourceEntry,
    dropEntries: dropSharedArtifactSourceEntries,
    findEntries: findSharedArtifactSourceEntries,
    capturePoster: () => Promise.resolve(null),
    ...overrides,
  };
  return {
    calls,
    publisher: createSharedArtifactPublisher(deps),
    setBytes: (next): void => {
      bytes = next;
    },
    setAccountCurrent: (current): void => {
      accountCurrent = current;
    },
    loseCommitAnswers: (count): void => {
      lostCommitAnswers = count;
    },
    failUploads: (count): void => {
      failingUploads = count;
    },
    holdUpload: (gate): void => {
      uploadGate = gate;
    },
    failSetPublic: (count): void => {
      failingSetPublic = count;
    },
    patchArtifact: (next): void => {
      patch = next;
    },
    failStage: (failure): void => {
      stageFailure = failure;
    },
    stageTargets,
    stagePosters,
    stagePosterUploads,
    failStagePoster: (failure): void => {
      stagePosterFailure = failure;
    },
    failPosterUploads: (count): void => {
      failingPosterUploads = count;
    },
    commitModes,
  };
}

/** A client whose `get` fails with `failure` and that serves nothing else. */
function readOnlyClient(failure: Error): SharedArtifactHostedClient {
  const unused = (): Promise<never> => Promise.reject(new Error('unused'));
  return {
    get: () => Promise.reject(failure),
    list: unused,
    stage: unused,
    stagePoster: unused,
    commit: unused,
    updateAudience: unused,
    setPublic: unused,
    unshare: unused,
    takedown: unused,
    republish: unused,
    grantCreate: unused,
    grantRevoke: unused,
    upload: unused,
    readPoster: unused,
  };
}

const visual = {
  type: 'chatVisual' as const,
  projectId: SCOPE.projectId,
  worktreeId: SCOPE.worktreeId,
  chatId: 'chat-1',
  messageId: 'message-1',
  toolUseId: 'tool-1',
};
const createInput = {
  source: visual,
  title: '  Weekly report  ',
  audience: { scope: 'private' as const },
  idempotencyKey: 'key-1',
};

beforeEach(() => {
  rmSync(mockData, { recursive: true, force: true });
  mkdirSync(mockData);
  mockWarnings.length = 0;
});

afterAll(() => {
  rmSync(mockBase, { recursive: true, force: true });
});

describe('publish flow', () => {
  test('create stages, uploads and commits with derived keys, then records the source', async () => {
    const h = harness();
    await expect(h.publisher.create(createInput)).resolves.toMatchObject({
      id: ARTIFACT_ID,
    });
    expect(h.calls).toEqual([
      'stage:key-1:stage',
      'upload',
      'commit:key-1:commit',
    ]);
    await expect(
      readSharedArtifactSourceEntry(SCOPE, 'account-1', 'source-1'),
    ).resolves.toEqual({ artifactId: ARTIFACT_ID, kind: 'html' });
    // Share on the same source reopens it rather than drafting a duplicate.
    await expect(h.publisher.findBySource(visual)).resolves.toMatchObject({
      id: ARTIFACT_ID,
    });
  });

  test('create sends public in the commit only when the link starts on, the lost-answer replay included (CAN-8225)', async () => {
    const organization = {
      scope: 'organization' as const,
      organizationId: '55555555-5555-4555-8555-555555555555',
    };
    const h = harness();
    await h.publisher.create(createInput);
    await h.publisher.create({
      ...createInput,
      public: false,
      idempotencyKey: 'key-2',
    });
    expect(h.commitModes).toEqual([
      {
        type: 'create',
        title: 'Weekly report',
        audience: { scope: 'private' },
      },
      {
        type: 'create',
        title: 'Weekly report',
        audience: { scope: 'private' },
      },
    ]);

    const lost = harness({}, 'source-2');
    lost.loseCommitAnswers(1);
    await expect(
      lost.publisher.create({
        ...createInput,
        audience: organization,
        public: true,
      }),
    ).rejects.toMatchObject({ kind: 'unavailable' });
    // A later create with another key replays the first commit as it was.
    await expect(
      lost.publisher.create({ ...createInput, idempotencyKey: 'key-3' }),
    ).resolves.toMatchObject({ id: ARTIFACT_ID });
    const publicMode = {
      type: 'create',
      title: 'Weekly report',
      audience: organization,
      public: true,
    };
    expect(lost.commitModes).toEqual([publicMode, publicMode]);
  });

  test('a replayed public create turns its link off when the create that found it is not public (CAN-8225)', async () => {
    const h = harness();
    h.loseCommitAnswers(1);
    await expect(
      h.publisher.create({
        ...createInput,
        audience: {
          scope: 'organization',
          organizationId: '55555555-5555-4555-8555-555555555555',
        },
        public: true,
      }),
    ).rejects.toMatchObject({ kind: 'unavailable' });
    // The person then picks a team instead: the earlier commit is replayed
    // as it was, and its link goes off before the artifact is answered.
    const answered = await h.publisher.create({
      ...createInput,
      audience: { scope: 'team', teamId: TEAM_ID },
      idempotencyKey: 'key-2',
    });
    expect(answered.public.enabled).toBe(false);
    expect(h.calls.filter((call) => !call.startsWith('stage'))).toEqual([
      'upload',
      'commit:key-1:commit',
      'commit:key-1:commit',
      'setPublic:key-1:unpublish:false',
    ]);
  });

  test('a replayed public create stays remembered until its link is off, so a retry after a failed unpublish publishes nothing new (CAN-8234)', async () => {
    const h = harness();
    h.loseCommitAnswers(1);
    await expect(
      h.publisher.create({
        ...createInput,
        audience: {
          scope: 'organization',
          organizationId: '55555555-5555-4555-8555-555555555555',
        },
        public: true,
      }),
    ).rejects.toMatchObject({ kind: 'unavailable' });
    h.failSetPublic(1);
    const narrowed = {
      ...createInput,
      audience: { scope: 'team' as const, teamId: TEAM_ID },
      idempotencyKey: 'key-2',
    };
    await expect(h.publisher.create(narrowed)).rejects.toMatchObject({
      kind: 'unavailable',
    });
    // CAN-8245: the failed unpublish is logged with its kind, no ids.
    expect(mockWarnings).toEqual([
      '[shared-artifacts] A replayed artifact create could not turn its public link off (unavailable); it stays remembered so the next create tries again.',
    ]);
    // The retry replays the stored commit and the same keyed unpublish; it
    // never stages or commits a second artifact under its own key.
    const answered = await h.publisher.create(narrowed);
    expect(answered).toMatchObject({ id: ARTIFACT_ID });
    expect(answered.public.enabled).toBe(false);
    expect(h.calls).toEqual([
      'stage:key-1:stage',
      'upload',
      'commit:key-1:commit',
      'commit:key-1:commit',
      'setPublic:key-1:unpublish:false',
      'commit:key-1:commit',
      'setPublic:key-1:unpublish:false',
    ]);
    // Once the link is off, the create is no longer remembered.
    await h.publisher.create({ ...narrowed, idempotencyKey: 'key-3' });
    expect(h.calls.slice(7)).toEqual([
      'stage:key-3:stage',
      'upload',
      'commit:key-3:commit',
    ]);
  });

  test('a retry after a failed upload replays stage, upload and commit', async () => {
    const h = harness();
    h.failUploads(1);
    await expect(h.publisher.create(createInput)).rejects.toMatchObject({
      kind: 'unavailable',
    });
    await expect(h.publisher.create(createInput)).resolves.toMatchObject({
      id: ARTIFACT_ID,
    });
    expect(h.calls).toEqual([
      'stage:key-1:stage',
      'upload',
      'stage:key-1:stage',
      'upload',
      'commit:key-1:commit',
    ]);
  });

  test('a lost commit answer retried with the same key returns the committed artifact', async () => {
    const h = harness();
    h.loseCommitAnswers(1);
    await expect(h.publisher.create(createInput)).rejects.toMatchObject({
      kind: 'unavailable',
    });
    await expect(h.publisher.create(createInput)).resolves.toMatchObject({
      id: ARTIFACT_ID,
    });
    expect(h.calls.filter((call) => call.startsWith('commit'))).toEqual([
      'commit:key-1:commit',
      'commit:key-1:commit',
    ]);
    await expect(
      readSharedArtifactSourceEntry(SCOPE, 'account-1', 'source-1'),
    ).resolves.toEqual({ artifactId: ARTIFACT_ID, kind: 'html' });
  });

  test('a lost commit answer followed by a create with another key and audience replays the first commit instead of publishing again', async () => {
    const h = harness();
    h.loseCommitAnswers(1);
    await expect(h.publisher.create(createInput)).rejects.toMatchObject({
      kind: 'unavailable',
    });
    await expect(
      h.publisher.create({
        ...createInput,
        audience: { scope: 'team', teamId: TEAM_ID },
        idempotencyKey: 'key-2',
      }),
    ).resolves.toMatchObject({ id: ARTIFACT_ID });
    expect(h.calls).toEqual([
      'stage:key-1:stage',
      'upload',
      'commit:key-1:commit',
      'commit:key-1:commit',
    ]);
  });

  test('a source that changed under a retried key is a conflict and stages nothing new', async () => {
    const h = harness();
    h.failUploads(1);
    await expect(h.publisher.create(createInput)).rejects.toMatchObject({
      kind: 'unavailable',
    });
    h.setBytes(Buffer.from('<p>changed</p>'));
    await expect(h.publisher.create(createInput)).rejects.toMatchObject({
      kind: 'conflict',
    });
    expect(h.calls.filter((call) => call.startsWith('stage'))).toHaveLength(1);
  });

  test('concurrent creates of one source make one artifact', async () => {
    const h = harness();
    const [first, second] = await Promise.all([
      h.publisher.create(createInput),
      h.publisher.create({ ...createInput, idempotencyKey: 'key-2' }),
    ]);
    expect(first).toBe(second);
    expect(h.calls.filter((call) => call.startsWith('stage'))).toHaveLength(1);
  });

  test('an account switch mid-flow stops before the upload and records nothing', async () => {
    const h = harness();
    h.setAccountCurrent(() => false);
    await expect(h.publisher.create(createInput)).rejects.toMatchObject({
      kind: 'unauthenticated',
    });
    expect(h.calls).not.toContain('upload');
    await expect(
      readSharedArtifactSourceEntry(SCOPE, 'account-1', 'source-1'),
    ).resolves.toBeUndefined();
  });

  test('an update whose content matches the latest revision publishes nothing', async () => {
    const h = harness();
    await h.publisher.create(createInput);
    await expect(
      h.publisher.revise({
        artifactId: ARTIFACT_ID,
        source: visual,
        idempotencyKey: 'key-2',
      }),
    ).resolves.toMatchObject({ id: ARTIFACT_ID });
    expect(h.calls.filter((call) => call.startsWith('stage'))).toHaveLength(1);
    h.setBytes(Buffer.from('<p>second</p>'));
    await h.publisher.revise({
      artifactId: ARTIFACT_ID,
      source: visual,
      idempotencyKey: 'key-3',
    });
    expect(h.calls).toContain('commit:key-3:commit');
  });

  test('a failed index write still answers the committed artifact', async () => {
    const h = harness({
      writeEntry: () => Promise.reject(new Error('disk full')),
    });
    await expect(h.publisher.create(createInput)).resolves.toMatchObject({
      id: ARTIFACT_ID,
    });
  });

  test('invalid keys and blank titles are refused before any call', async () => {
    const h = harness();
    await expect(
      h.publisher.create({ ...createInput, idempotencyKey: 'x'.repeat(257) }),
    ).rejects.toMatchObject({ kind: 'invalid_argument' });
    await expect(
      h.publisher.create({ ...createInput, title: '   ' }),
    ).rejects.toMatchObject({ kind: 'invalid_argument' });
    expect(h.calls).toEqual([]);
  });

  test('findBySource drops an entry whose artifact is gone and keeps it on an outage', async () => {
    await writeSharedArtifactSourceEntry(SCOPE, 'account-1', 'source-1', {
      artifactId: ARTIFACT_ID,
      kind: 'html',
    });
    const outage = harness({
      client: () => readOnlyClient(sharedArtifactFailure('unavailable')),
    });
    await expect(outage.publisher.findBySource(visual)).rejects.toMatchObject({
      kind: 'unavailable',
    });
    await expect(
      readSharedArtifactSourceEntry(SCOPE, 'account-1', 'source-1'),
    ).resolves.toBeDefined();
    const gone = harness({
      client: () => readOnlyClient(sharedArtifactFailure('not_found')),
    });
    await expect(gone.publisher.findBySource(visual)).resolves.toBeNull();
    await expect(
      readSharedArtifactSourceEntry(SCOPE, 'account-1', 'source-1'),
    ).resolves.toBeUndefined();
  });
});

describe('posters (CAN-8231, CAN-8238)', () => {
  const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1]);
  const captured = {
    mediaType: 'image/png' as const,
    bytes: new Uint8Array(PNG),
    sha256: sha256(PNG),
  };
  const declared = {
    mediaType: 'image/png',
    byteLength: PNG.byteLength,
    sha256: sha256(PNG),
  };
  const CONTENT_UPLOAD = '22222222-2222-4222-8222-222222222220';
  /** Lets every queued promise callback and I/O turn run. */
  const settle = (): Promise<void> =>
    new Promise((resolve) => {
      setImmediate(resolve);
    });

  /**
   * Creates once with a content PUT that fails only after the poster was
   * staged and sent, so its key's poster stage is on the server.
   */
  async function failAfterPosterSent(h: Harness): Promise<void> {
    let openGate: (() => void) | undefined;
    h.holdUpload(
      new Promise((resolve) => {
        openGate = resolve;
      }),
    );
    h.failUploads(1);
    const first = h.publisher.create(createInput);
    await settle();
    openGate?.();
    await expect(first).rejects.toBeInstanceOf(SharedArtifactHostedError);
  }

  test('a poster is captured while the content stages and uploads, then staged against that upload before the commit', async () => {
    const seen: string[] = [];
    let finishCapture: (() => void) | undefined;
    const h = harness({
      capturePoster: (prepared) => {
        seen.push(prepared.sha256);
        return new Promise((resolve) => {
          finishCapture = (): void => {
            resolve(captured);
          };
        });
      },
    });
    const creating = h.publisher.create(createInput);
    await settle();
    // The content staged and uploaded while the capture was still running.
    expect(seen).toEqual([sha256(Buffer.from('<p>first</p>'))]);
    expect(h.calls).toEqual(['stage:key-1:stage', 'upload']);
    finishCapture?.();
    await expect(creating).resolves.toMatchObject({ id: ARTIFACT_ID });
    expect(h.calls).toEqual([
      'stage:key-1:stage',
      'upload',
      'stagePoster:key-1:poster',
      'upload-poster',
      'commit:key-1:commit',
    ]);
    expect(h.stagePosters).toEqual([declared]);
    expect(h.stagePosterUploads).toEqual([CONTENT_UPLOAD]);
  });

  test('a failed capture, poster stage or poster upload never blocks publishing, and its log says why', async () => {
    const failing = harness({
      capturePoster: () => Promise.reject(new Error('renderer gone')),
    });
    await expect(failing.publisher.create(createInput)).resolves.toMatchObject({
      id: ARTIFACT_ID,
    });
    expect(failing.calls).toEqual([
      'stage:key-1:stage',
      'upload',
      'commit:key-1:commit',
    ]);

    const none = harness({ capturePoster: () => Promise.resolve(null) });
    await expect(none.publisher.create(createInput)).resolves.toMatchObject({
      id: ARTIFACT_ID,
    });
    expect(none.stagePosters).toEqual([]);

    const refused = harness({ capturePoster: () => Promise.resolve(captured) });
    refused.failStagePoster(
      sharedArtifactFailure(
        'failed_precondition',
        'core.sharedArtifact.uploadNotReady',
      ),
    );
    await expect(refused.publisher.create(createInput)).resolves.toMatchObject({
      id: ARTIFACT_ID,
    });
    expect(refused.calls).toEqual([
      'stage:key-1:stage',
      'upload',
      'stagePoster:key-1:poster',
      'commit:key-1:commit',
    ]);

    const lost = harness({ capturePoster: () => Promise.resolve(captured) });
    lost.failPosterUploads(1);
    await expect(lost.publisher.create(createInput)).resolves.toMatchObject({
      id: ARTIFACT_ID,
    });
    expect(lost.calls).toEqual([
      'stage:key-1:stage',
      'upload',
      'stagePoster:key-1:poster',
      'upload-poster',
      'commit:key-1:commit',
    ]);
    expect(mockWarnings).toEqual([
      '[shared-artifacts] Publishing without an artifact poster: its stage failed (failed_precondition, core.sharedArtifact.uploadNotReady).',
      '[shared-artifacts] Publishing without an artifact poster: its upload failed (unavailable).',
    ]);
  });

  test('a failed content upload stages and uploads no poster, and answers only once its capture settles (CAN-8247)', async () => {
    let finishCapture: (() => void) | undefined;
    const h = harness({
      capturePoster: () =>
        new Promise((resolve) => {
          finishCapture = (): void => {
            resolve(captured);
          };
        }),
    });
    h.failUploads(1);
    const creating = h.publisher.create(createInput).then(
      () => undefined,
      (error: unknown) => {
        h.calls.push('answered');
        return error;
      },
    );
    await settle();
    // The content PUT failed while the capture was still running; the
    // publish waits for it rather than leaving it to run on its own.
    expect(h.calls).toEqual(['stage:key-1:stage', 'upload']);
    finishCapture?.();
    await expect(creating).resolves.toMatchObject({ kind: 'unavailable' });
    await settle();
    expect(h.calls).toEqual(['stage:key-1:stage', 'upload', 'answered']);
    expect(h.stagePosters).toEqual([]);
  });

  test('a retry with the same key stages the same poster and captures once', async () => {
    let captures = 0;
    const h = harness({
      capturePoster: () => {
        captures += 1;
        return Promise.resolve({
          ...captured,
          // A capture isn't repeatable byte for byte.
          sha256: captures === 1 ? captured.sha256 : 'f'.repeat(64),
        });
      },
    });
    await failAfterPosterSent(h);
    await h.publisher.create(createInput);
    expect(captures).toBe(1);
    expect(h.stagePosters).toEqual([declared, declared]);
  });

  test('a replayed poster stage for other bytes than a new capture is logged and left off', async () => {
    let captures = 0;
    const h = harness({
      capturePoster: () => {
        captures += 1;
        const bytes = new Uint8Array(PNG.byteLength + (captures === 1 ? 0 : 3));
        return Promise.resolve({ ...captured, bytes });
      },
    });
    await failAfterPosterSent(h);
    // Sixteen other publishes push key-1's poster out of the cache, so its
    // retry captures again and gets other bytes than its key first staged.
    for (let index = 0; index < 16; index += 1)
      await h.publisher.create({
        ...createInput,
        idempotencyKey: `other-${String(index)}`,
      });
    mockWarnings.length = 0;
    const posterUploads = h.calls.filter(
      (call) => call === 'upload-poster',
    ).length;
    await expect(h.publisher.create(createInput)).resolves.toMatchObject({
      id: ARTIFACT_ID,
    });
    expect(captures).toBe(18);
    expect(h.calls.filter((call) => call === 'upload-poster')).toHaveLength(
      posterUploads,
    );
    expect(mockWarnings).toEqual([
      `[shared-artifacts] Publishing without an artifact poster: its upload failed (staged ${String(PNG.byteLength)} bytes, captured ${String(PNG.byteLength + 3)}).`,
    ]);
  });

  test('a no-op update captures nothing, and republish carries a poster too', async () => {
    let captures = 0;
    const h = harness({
      capturePoster: () => {
        captures += 1;
        return Promise.resolve(captured);
      },
    });
    await h.publisher.revise({
      artifactId: ARTIFACT_ID,
      source: visual,
      idempotencyKey: 'key-2',
    });
    expect(captures).toBe(0);
    h.setBytes(Buffer.from('<p>second</p>'));
    await h.publisher.republish({
      source: visual,
      artifactId: ARTIFACT_ID,
      grantId: '66666666-6666-4666-8666-666666666666',
      automationId: 'automation-1',
      expectedAccountId: 'account-1',
      idempotencyKey: 'tool-1',
    });
    expect(captures).toBe(1);
    expect(h.stagePosters).toEqual([declared]);
    expect(h.calls.slice(-4)).toEqual([
      'upload',
      'stagePoster:tool-1:poster',
      'upload-poster',
      'republish:tool-1:republish:66666666-6666-4666-8666-666666666666:automation-1',
    ]);
  });
});

describe('poster capture per kind (CAN-8231)', () => {
  const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 2]);
  function prepared(
    kind: SharedArtifact['kind'],
    mediaType: string,
    bytes: Buffer,
    posterHtml?: string,
  ): PreparedSharedArtifact {
    return {
      kind,
      mediaType,
      bytes,
      sha256: sha256(bytes),
      ...(posterHtml === undefined ? {} : { posterHtml }),
    };
  }
  /** A PNG header declaring `width` by `height`. */
  function pngHeader(width: number, height: number): Buffer {
    const bytes = Buffer.alloc(33);
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(bytes);
    bytes.writeUInt32BE(13, 8);
    bytes.write('IHDR', 12, 'latin1');
    bytes.writeUInt32BE(width, 16);
    bytes.writeUInt32BE(height, 20);
    return bytes;
  }
  function capture(
    overrides: Partial<SharedArtifactPosterDeps> = {},
    deadlineMs?: number,
  ): {
    readonly run: ReturnType<typeof createSharedArtifactPosterCapture>;
    readonly screens: Parameters<SharedArtifactPosterDeps['firstScreen']>[0][];
    readonly images: Parameters<SharedArtifactPosterDeps['scaledImage']>[0][];
    readonly pdfs: string[];
  } {
    const screens: Parameters<SharedArtifactPosterDeps['firstScreen']>[0][] =
      [];
    const images: Parameters<SharedArtifactPosterDeps['scaledImage']>[0][] = [];
    const pdfs: string[] = [];
    const deps: SharedArtifactPosterDeps = {
      firstScreen: (request) => {
        screens.push(request);
        return Promise.resolve({ png: PNG });
      },
      scaledImage: (request) => {
        images.push(request);
        return Promise.resolve({ png: PNG });
      },
      pdfThumbnail: (path) => {
        pdfs.push(path);
        expect(existsSync(path)).toBe(true);
        return Promise.resolve(PNG);
      },
      ...overrides,
    };
    return {
      run: createSharedArtifactPosterCapture(deps, deadlineMs),
      screens,
      images,
      pdfs,
    };
  }

  test("HTML and a site's entry page render their first screen at a fixed light viewport", async () => {
    const c = capture();
    await expect(
      c.run(prepared('html', 'text/html', Buffer.from('<h1>Hi</h1>'))),
    ).resolves.toEqual({
      mediaType: 'image/png',
      bytes: PNG,
      sha256: sha256(Buffer.from(PNG)),
    });
    await c.run(
      prepared(
        'site',
        'application/vnd.canopy.site+json',
        Buffer.from('{}'),
        '<h1>Entry</h1>',
      ),
    );
    expect(c.screens.map((r) => r.html)).toEqual([
      '<h1>Hi</h1>',
      '<h1>Entry</h1>',
    ]);
    for (const request of c.screens) {
      expect(request.viewport).toEqual({ width: 1280, height: 800 });
      expect(request.appearance).toBe('light');
      expect(request.maxBytes).toBe(512 * 1024);
      expect(request.deadlineMs).toBeLessThanOrEqual(5_000);
    }
    // A site without its entry page has no poster.
    await expect(
      c.run(
        prepared('site', 'application/vnd.canopy.site+json', Buffer.from('{}')),
      ),
    ).resolves.toBeNull();
  });

  test('Markdown renders inert: raw HTML, links and images never load or run', async () => {
    const c = capture();
    await c.run(
      prepared(
        'markdown',
        'text/markdown',
        Buffer.from(
          '# Title\n\n<script>alert(1)</script>\n\n![logo](https://example.com/x.png) [site](https://example.com) `<b>`',
        ),
      ),
    );
    const html = c.screens[0]?.html ?? '';
    expect(html).toContain('<h1>Title</h1>');
    expect(html).not.toContain('<script');
    expect(html).toContain('&lt;script&gt;');
    expect(html).not.toMatch(/src=|href=|https:\/\/example\.com/);
    expect(html).toContain('<em>logo</em>');
    expect(markdownPosterDocument('x'.repeat(200_000)).length).toBeLessThan(
      40_000,
    );
  });

  test('every image, of any type and size, is scaled by the render from its bytes within the still sizes; a PDF uses a private temporary copy (CAN-8322)', async () => {
    const c = capture();
    const images = [
      prepared('image', 'image/png', pngHeader(1200, 800)),
      prepared('image', 'image/png', pngHeader(16_000, 16_000)),
      prepared('image', 'image/jpeg', Buffer.from([0xff, 0xd8, 0xff])),
      prepared('image', 'image/gif', Buffer.from('GIF89a')),
      prepared('image', 'image/webp', Buffer.from('RIFF....WEBP')),
      prepared('image', 'image/svg+xml', Buffer.from('<svg/>')),
      prepared('image', 'image/png', Buffer.from('not an image header')),
    ];
    for (const image of images)
      await expect(c.run(image)).resolves.toMatchObject({ bytes: PNG });
    // Nothing builds a document or data URL from an image's bytes.
    expect(c.screens).toEqual([]);
    expect(c.images).toEqual(
      images.map((image) => ({
        image: { mediaType: image.mediaType, bytes: image.bytes },
        sizes: [
          { width: 640, height: 640 },
          { width: 480, height: 480 },
          { width: 320, height: 320 },
        ],
        maxBytes: 512 * 1024,
        deadlineMs: 5_000,
      })),
    );
    // A type an image artifact can't have is no poster.
    await expect(
      c.run(prepared('image', 'image/bmp', Buffer.from('BM'))),
    ).resolves.toBeNull();
    expect(c.images).toHaveLength(images.length);
    await c.run(prepared('pdf', 'application/pdf', Buffer.from('%PDF-1.7')));
    expect(c.pdfs).toHaveLength(1);
    expect(existsSync(c.pdfs[0] ?? '')).toBe(false);
  });

  test('a thumbnailer or render that never answers is no poster once the deadline passes', async () => {
    const paths: string[] = [];
    const hung = capture(
      {
        pdfThumbnail: (path) => {
          paths.push(path);
          return new Promise<never>(() => undefined);
        },
        firstScreen: () => new Promise<never>(() => undefined),
        scaledImage: () => new Promise<never>(() => undefined),
      },
      50,
    );
    const started = Date.now();
    await expect(
      hung.run(prepared('pdf', 'application/pdf', Buffer.from('%PDF-1.7'))),
    ).resolves.toBeNull();
    await expect(
      hung.run(prepared('html', 'text/html', Buffer.from('<p>x</p>'))),
    ).resolves.toBeNull();
    await expect(
      hung.run(prepared('image', 'image/png', pngHeader(10, 10))),
    ).resolves.toBeNull();
    expect(Date.now() - started).toBeLessThan(2_000);
    // The PDF's temporary copy is removed even though the thumbnailer hung,
    // once its own deadline passes (just after the capture's).
    expect(paths).toHaveLength(1);
    const removedBy = Date.now() + 1_000;
    while (existsSync(paths[0] ?? '') && Date.now() < removedBy)
      await new Promise((resolve) => setTimeout(resolve, 10));
    expect(existsSync(paths[0] ?? '')).toBe(false);
  });

  test('any failure, an empty image or one over the cap is no poster', async () => {
    const html = prepared('html', 'text/html', Buffer.from('<p>x</p>'));
    await expect(
      capture({ firstScreen: () => Promise.reject(new Error('busy')) }).run(
        html,
      ),
    ).resolves.toBeNull();
    await expect(
      capture({ firstScreen: () => Promise.resolve({ png: null }) }).run(html),
    ).resolves.toBeNull();
    await expect(
      capture({
        firstScreen: () =>
          Promise.resolve({ png: new Uint8Array(512 * 1024 + 1) }),
      }).run(html),
    ).resolves.toBeNull();
    const image = prepared('image', 'image/png', Buffer.from('png'));
    for (const scaledImage of [
      (): Promise<never> => Promise.reject(new Error('renderer gone')),
      (): Promise<{ png: null }> => Promise.resolve({ png: null }),
      (): Promise<{ png: Uint8Array }> =>
        Promise.resolve({ png: new Uint8Array(512 * 1024 + 1) }),
    ])
      await expect(capture({ scaledImage }).run(image)).resolves.toBeNull();
    const pdf = capture({
      pdfThumbnail: () => Promise.reject(new Error('unsupported')),
    });
    await expect(
      pdf.run(prepared('pdf', 'application/pdf', Buffer.from('%PDF-1.7'))),
    ).resolves.toBeNull();
  });
});

describe('scheduled republish (CAN-8019)', () => {
  const GRANT_ID = '66666666-6666-4666-8666-666666666666';
  const republishInput = {
    source: visual,
    artifactId: ARTIFACT_ID,
    grantId: GRANT_ID,
    automationId: 'automation-1',
    expectedAccountId: 'account-1',
    idempotencyKey: 'tool-1',
  };

  test('stages with the grant, uploads and republishes with derived keys', async () => {
    const h = harness();
    h.setBytes(Buffer.from('<p>second</p>'));
    await expect(h.publisher.republish(republishInput)).resolves.toMatchObject({
      status: 'published',
      artifact: { id: ARTIFACT_ID },
    });
    expect(h.calls).toEqual([
      'get',
      'stage:tool-1:stage',
      'upload',
      `republish:tool-1:republish:${GRANT_ID}:automation-1`,
    ]);
    expect(h.stageTargets).toEqual([
      { type: 'revision', artifactId: ARTIFACT_ID, grantId: GRANT_ID },
    ]);
    // The same tool call retried replays through the keyed steps.
    await h.publisher.republish(republishInput);
    expect(h.calls.filter((call) => call.startsWith('stage:'))).toEqual([
      'stage:tool-1:stage',
    ]);
  });

  test('answers unchanged and sends nothing past get when the content matches', async () => {
    const h = harness();
    await expect(h.publisher.republish(republishInput)).resolves.toMatchObject({
      status: 'unchanged',
    });
    expect(h.calls).toEqual(['get']);
  });

  test('refuses a kind mismatch and a taken-down artifact before staging', async () => {
    const h = harness();
    h.setBytes(Buffer.from('<p>second</p>'));
    h.patchArtifact({ kind: 'markdown' });
    await expect(h.publisher.republish(republishInput)).rejects.toMatchObject({
      kind: 'invalid_argument',
      code: 'core.sharedArtifact.unsupportedContent',
    });
    h.patchArtifact({ takedown: { takenDownAt: NOW, reason: 'spam' } });
    await expect(h.publisher.republish(republishInput)).rejects.toMatchObject({
      kind: 'failed_precondition',
      code: 'core.sharedArtifact.takenDown',
    });
    expect(h.calls).toEqual(['get', 'get']);
  });

  test('stops on an account switch before the upload and before republish', async () => {
    const h = harness();
    h.setBytes(Buffer.from('<p>second</p>'));
    h.setAccountCurrent(() => false);
    await expect(h.publisher.republish(republishInput)).rejects.toMatchObject({
      kind: 'unauthenticated',
    });
    expect(h.calls).toEqual(['get', 'stage:tool-1:stage']);

    const later = harness();
    later.setBytes(Buffer.from('<p>second</p>'));
    let checks = 0;
    later.setAccountCurrent(() => (checks += 1) < 2);
    await expect(
      later.publisher.republish(republishInput),
    ).rejects.toMatchObject({ kind: 'unauthenticated' });
    expect(later.calls).toEqual(['get', 'stage:tool-1:stage', 'upload']);
  });

  test('refuses another account, a local refusal and a stage refusal without uploading', async () => {
    const h = harness();
    h.setBytes(Buffer.from('<p>second</p>'));
    await expect(
      h.publisher.republish({ ...republishInput, expectedAccountId: 'other' }),
    ).rejects.toMatchObject({
      kind: 'permission_denied',
      code: 'core.sharedArtifact.grantRequired',
    });
    expect(h.calls).toEqual([]);

    const local = harness({
      prepare: () =>
        Promise.reject(
          sharedArtifactFailure(
            'failed_precondition',
            'core.sharedArtifact.tooLarge',
          ),
        ),
    });
    await expect(
      local.publisher.republish(republishInput),
    ).rejects.toMatchObject({ code: 'core.sharedArtifact.tooLarge' });
    expect(local.calls).toEqual([]);

    const refused = harness();
    refused.setBytes(Buffer.from('<p>second</p>'));
    refused.failStage(
      sharedArtifactFailure(
        'permission_denied',
        'core.sharedArtifact.grantRequired',
      ),
    );
    await expect(
      refused.publisher.republish(republishInput),
    ).rejects.toMatchObject({ code: 'core.sharedArtifact.grantRequired' });
    expect(refused.calls).toEqual(['get', 'stage:tool-1:stage']);
  });
});

describe('source index', () => {
  test('entries are per account, and an unreadable file reads as empty', async () => {
    await writeSharedArtifactSourceEntry(SCOPE, 'account-1', 'source-1', {
      artifactId: ARTIFACT_ID,
      kind: 'markdown',
    });
    await expect(
      readSharedArtifactSourceEntry(SCOPE, 'account-2', 'source-1'),
    ).resolves.toBeUndefined();
    await dropSharedArtifactSourceEntries(SCOPE, 'account-1', {
      artifactId: ARTIFACT_ID,
    });
    await expect(
      readSharedArtifactSourceEntry(SCOPE, 'account-1', 'source-1'),
    ).resolves.toBeUndefined();
    writeFileSync(
      join(
        mockData,
        SCOPE.projectId,
        SCOPE.worktreeId,
        'shared-artifact-sources.json',
      ),
      '{ not json',
    );
    await expect(
      readSharedArtifactSourceEntry(SCOPE, 'account-1', 'source-1'),
    ).resolves.toBeUndefined();
  });
});

describe("finding an artifact's source (CAN-8227)", () => {
  const OTHER_SCOPE = { projectId: 'project-2', worktreeId: 'worktree-9' };
  const fileKey = (path: string): string =>
    JSON.stringify(['workspaceFile', 'repo', path]);

  test('the newest entry naming the artifact, for this account only, as a locator', async () => {
    writeFileSync(join(mockRoot, 'old.md'), '# old');
    writeFileSync(join(mockRoot, 'report.md'), '# report');
    await writeSharedArtifactSourceEntry(
      SCOPE,
      'account-1',
      fileKey('old.md'),
      { artifactId: ARTIFACT_ID, kind: 'markdown' },
      1_000,
    );
    await writeSharedArtifactSourceEntry(
      OTHER_SCOPE,
      'account-1',
      fileKey('report.md'),
      { artifactId: ARTIFACT_ID, kind: 'markdown' },
      2_000,
    );
    // Another account's newer entry, and another artifact's, are never read.
    await writeSharedArtifactSourceEntry(
      SCOPE,
      'account-2',
      fileKey('report.md'),
      { artifactId: ARTIFACT_ID, kind: 'markdown' },
      3_000,
    );
    await writeSharedArtifactSourceEntry(
      SCOPE,
      'account-1',
      fileKey('other.md'),
      { artifactId: TEAM_ID, kind: 'markdown' },
      4_000,
    );
    const { publisher } = harness({ resolve: resolveSharedArtifactSource });
    await expect(publisher.findSource(ARTIFACT_ID)).resolves.toEqual({
      source: {
        type: 'workspaceFile',
        ...OTHER_SCOPE,
        repoId: 'repo',
        relativePath: 'report.md',
      },
    });
    // No entry at all: it was shared from another computer (CAN-8323).
    await expect(
      publisher.findSource('99999999-9999-4999-8999-999999999999'),
    ).resolves.toEqual({ source: null, reason: 'notFound' });
  });

  test('an entry whose locator no longer keys it, or of another kind, is no source', async () => {
    // The index says markdown; the file at that path is HTML now.
    await writeSharedArtifactSourceEntry(
      SCOPE,
      'account-1',
      fileKey('page.html'),
      {
        artifactId: ARTIFACT_ID,
        kind: 'markdown',
      },
    );
    const { publisher } = harness({ resolve: resolveSharedArtifactSource });
    await expect(publisher.findSource(ARTIFACT_ID)).resolves.toEqual({
      source: null,
      reason: 'notFound',
    });
  });

  test('a newest entry that no longer keys its source falls back to an older one that does', async () => {
    writeFileSync(join(mockRoot, 'report.md'), '# report');
    await writeSharedArtifactSourceEntry(
      OTHER_SCOPE,
      'account-1',
      fileKey('report.md'),
      { artifactId: ARTIFACT_ID, kind: 'markdown' },
      1_000,
    );
    // Newer, but the path now resolves to another kind.
    await writeSharedArtifactSourceEntry(
      SCOPE,
      'account-1',
      fileKey('page.html'),
      { artifactId: ARTIFACT_ID, kind: 'markdown' },
      2_000,
    );
    const { publisher } = harness({ resolve: resolveSharedArtifactSource });
    await expect(publisher.findSource(ARTIFACT_ID)).resolves.toEqual({
      source: {
        type: 'workspaceFile',
        ...OTHER_SCOPE,
        repoId: 'repo',
        relativePath: 'report.md',
      },
    });
  });

  test('a chat visual entry is never the source to update from (CAN-8232)', async () => {
    writeFileSync(join(mockRoot, 'report.md'), '# report');
    const visualKey = JSON.stringify([
      'chatVisual',
      'chat-1',
      'message-1',
      'tool-1',
    ]);
    await writeSharedArtifactSourceEntry(
      SCOPE,
      'account-1',
      visualKey,
      { artifactId: TEAM_ID, kind: 'html' },
      1_000,
    );
    const { publisher } = harness({ resolve: resolveSharedArtifactSource });
    // A visual never changes, so it has nothing new to publish, and the
    // answer says so (CAN-8323).
    await expect(publisher.findSource(TEAM_ID)).resolves.toEqual({
      source: null,
      reason: 'chatVisual',
    });
    // A newer visual entry falls through to an older file that still keys it.
    await writeSharedArtifactSourceEntry(
      OTHER_SCOPE,
      'account-1',
      fileKey('report.md'),
      { artifactId: ARTIFACT_ID, kind: 'markdown' },
      2_000,
    );
    await writeSharedArtifactSourceEntry(
      SCOPE,
      'account-1',
      visualKey,
      { artifactId: ARTIFACT_ID, kind: 'html' },
      3_000,
    );
    await expect(publisher.findSource(ARTIFACT_ID)).resolves.toEqual({
      source: {
        type: 'workspaceFile',
        ...OTHER_SCOPE,
        repoId: 'repo',
        relativePath: 'report.md',
      },
    });
  });

  test('a chat visual over a file that no longer keys its entry is not found, not a chat visual (CAN-8323)', async () => {
    // The file was shared first and has since changed kind; a later share
    // came from a visual.
    await writeSharedArtifactSourceEntry(
      OTHER_SCOPE,
      'account-1',
      fileKey('page.html'),
      { artifactId: ARTIFACT_ID, kind: 'markdown' },
      1_000,
    );
    await writeSharedArtifactSourceEntry(
      SCOPE,
      'account-1',
      JSON.stringify(['chatVisual', 'chat-1', 'message-1', 'tool-1']),
      { artifactId: ARTIFACT_ID, kind: 'html' },
      2_000,
    );
    const { publisher } = harness({ resolve: resolveSharedArtifactSource });
    await expect(publisher.findSource(ARTIFACT_ID)).resolves.toEqual({
      source: null,
      reason: 'notFound',
    });
  });

  test('every key the index writes reads back as its locator', () => {
    expect(
      sharedArtifactSourceFromIndexKey(
        SCOPE,
        JSON.stringify(['chatVisual', 'chat-1', 'message-1', 'tool-1']),
      ),
    ).toEqual(visual);
    expect(
      sharedArtifactSourceFromIndexKey(
        SCOPE,
        JSON.stringify(['workspaceFolder', 'repo', 'site']),
      ),
    ).toEqual({
      type: 'workspaceFolder',
      ...SCOPE,
      repoId: 'repo',
      relativePath: 'site',
    });
    for (const key of [
      '{ not json',
      JSON.stringify(['hostPath', '/etc/passwd']),
      JSON.stringify(['workspaceFile', 'repo']),
      JSON.stringify(['workspaceFile', 'repo', 1]),
    ])
      expect(sharedArtifactSourceFromIndexKey(SCOPE, key)).toBeNull();
  });
});

describe('workspace file preparation', () => {
  const PNG = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10, 0, 0, 0, 0]);
  const file = (
    relativePath: string,
  ): {
    readonly type: 'workspaceFile';
    readonly projectId: string;
    readonly worktreeId: string;
    readonly relativePath: string;
  } => ({ type: 'workspaceFile', ...SCOPE, relativePath });

  beforeAll(() => {
    mkdirSync(join(mockRoot, 'docs'));
    writeFileSync(join(mockRoot, 'img.png'), PNG);
    writeFileSync(join(mockOutside, 'secret.png'), PNG);
    writeFileSync(
      join(mockRoot, 'page.html'),
      '<meta http-equiv="refresh" content="0;url=x"><img src="img.png">',
    );
    writeFileSync(
      join(mockRoot, 'escape.html'),
      '<img src="../outside/secret.png">',
    );
    writeFileSync(join(mockRoot, 'docs', 'notes.md'), '# Notes');
    writeFileSync(join(mockRoot, 'doc.pdf'), '%PDF-1.7 body');
    writeFileSync(join(mockRoot, 'fake.png'), 'not an image');
    writeFileSync(
      join(mockRoot, 'big.md'),
      Buffer.alloc(8 * 1024 * 1024 + 1, 0x61),
    );
    symlinkSync(join(mockRoot, 'docs'), join(mockRoot, 'linked-docs'));
  });

  test('HTML inlines images inside the root and strips http-equiv meta', async () => {
    const prepared = await prepareSharedArtifactSource(file('page.html'));
    const html = prepared.bytes.toString('utf8');
    expect(prepared.mediaType).toBe('text/html');
    expect(html).toContain('data:image/png;base64,');
    expect(html).not.toMatch(/http-equiv="refresh"/i);
  });

  test('an image reference outside the roots fails the document', async () => {
    await expect(
      prepareSharedArtifactSource(file('escape.html')),
    ).rejects.toMatchObject({ code: 'core.sharedArtifact.unsupportedContent' });
  });

  test('Markdown, images and PDFs keep their bytes; bad or oversized files are refused', async () => {
    await expect(
      prepareSharedArtifactSource(file('docs/notes.md')),
    ).resolves.toMatchObject({ kind: 'markdown', mediaType: 'text/markdown' });
    await expect(
      prepareSharedArtifactSource(file('img.png')),
    ).resolves.toMatchObject({ kind: 'image', mediaType: 'image/png' });
    await expect(
      prepareSharedArtifactSource(file('doc.pdf')),
    ).resolves.toMatchObject({ kind: 'pdf', mediaType: 'application/pdf' });
    await expect(
      prepareSharedArtifactSource(file('fake.png')),
    ).rejects.toMatchObject({ code: 'core.sharedArtifact.unsupportedContent' });
    await expect(
      prepareSharedArtifactSource(file('big.md')),
    ).rejects.toMatchObject({ code: 'core.sharedArtifact.tooLarge' });
    await expect(
      prepareSharedArtifactSource(file('../outside/secret.png')),
    ).rejects.toMatchObject({ kind: 'not_found' });
  });

  test('one file reached through a symlinked directory keys the same index entry', async () => {
    const direct = await resolveSharedArtifactSource(file('docs/notes.md'));
    const linked = await resolveSharedArtifactSource(
      file('linked-docs/notes.md'),
    );
    expect(linked.sourceKey).toBe(direct.sourceKey);
  });

  test("a shared folder viewer can't publish the owner's content", async () => {
    await expect(
      resolveSharedArtifactSource({
        ...visual,
        projectId: SHARED_CONTAINER_VIEWER_PROJECT_ID,
      }),
    ).rejects.toMatchObject({
      code: 'core.sharedArtifact.unsupportedContent',
    });
    await expect(
      prepareSharedArtifactSource({
        ...file('img.png'),
        projectId: SHARED_CONTAINER_VIEWER_PROJECT_ID,
      }),
    ).rejects.toMatchObject({
      code: 'core.sharedArtifact.unsupportedContent',
    });
  });
});

describe('site folder preparation (CAN-8079)', () => {
  const PNG = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10, 0, 0, 0, 1]);
  const WOFF2 = Buffer.from('wOF2-font-bytes');
  let sequence = 0;
  const folderSource = (
    relativePath: string,
  ): {
    readonly type: 'workspaceFolder';
    readonly projectId: string;
    readonly worktreeId: string;
    readonly relativePath: string;
  } => ({ type: 'workspaceFolder', ...SCOPE, relativePath });
  /** A fresh site folder under the root with `files` (path to content). */
  const site = (files: Record<string, string | Buffer>): string => {
    sequence += 1;
    const name = `site-${String(sequence)}`;
    for (const [path, content] of Object.entries(files)) {
      const absolute = join(mockRoot, name, ...path.split('/'));
      mkdirSync(join(absolute, '..'), { recursive: true });
      writeFileSync(absolute, content);
    }
    return name;
  };
  const pagesOf = async (name: string): Promise<Record<string, string>> => {
    const prepared = await prepareSharedArtifactSource(folderSource(name));
    expect(prepared).toMatchObject({
      kind: 'site',
      mediaType: 'application/vnd.canopy.site+json',
    });
    const bundle = parseSharedArtifactSiteBundle(
      prepared.bytes.toString('utf8'),
    );
    if (!bundle.ok) throw new Error(bundle.reason);
    return Object.fromEntries(
      bundle.bundle.pages.map((page) => [page.path, page.html]),
    );
  };
  const refusal = (detail: string, page?: string): object => ({
    kind: 'invalid_argument',
    code: 'core.sharedArtifact.unsupportedContent',
    detail,
    ...(page === undefined ? {} : { page }),
  });

  test('a folder publishes every page with stylesheets, scripts, fonts and images inlined', async () => {
    const name = site({
      'index.html':
        '<html><head><base href="https://elsewhere.example/"><link rel="stylesheet" href="shared.css?v=2#x" media="screen"><meta http-equiv="refresh" content="0;url=x"></head><body><img src="img/logo.png"><script defer src="late.js"></script><script src="early.js"></script><a href="docs/guide.html">Guide</a></body></html>',
      'docs/guide.html':
        '<link rel="stylesheet" href="../shared.css"><link rel="alternate" href="../feed.xml"><p>Guide</p>',
      'shared.css':
        '@import "theme/base.css" print; body { background: url(img/logo.png); }',
      'theme/base.css':
        '@import url("../shared.css"); @font-face { src: url("fonts/a.woff2"); }',
      'theme/fonts/a.woff2': WOFF2,
      'img/logo.png': PNG,
      'late.js': 'window.late = "</script><!--";',
      'early.js': 'window.early = true;',
      'node_modules/skip.html': '<p>skipped</p>',
      '.cache/skip.html': '<p>skipped</p>',
      'page.htm': '<p>not a page</p>',
    });
    const pages = await pagesOf(name);
    expect(Object.keys(pages)).toEqual(['docs/guide.html', 'index.html']);
    const index = pages['index.html'] ?? '';
    expect(index).not.toMatch(/<base/i);
    expect(index).not.toMatch(/http-equiv="refresh"/i);
    expect(index).toContain('<style media="screen">');
    // CSS urls resolve against the stylesheet, imports against theirs.
    expect(index).toContain('@media print{');
    expect(index).toContain('url("data:image/png;base64,');
    expect(index).toContain('url("data:font/woff2;base64,');
    expect(index).toContain('<img src="data:image/png;base64,');
    // Inlined script text can't close or re-open its element.
    expect(index).toContain('window.late = "<\\/script><\\x21--";');
    // The deferred script moves to the end of the body, after the early one.
    expect(index.indexOf('window.early')).toBeLessThan(
      index.indexOf('window.late'),
    );
    expect(index.indexOf('window.late')).toBeLessThan(index.indexOf('</body>'));
    const guide = pages['docs/guide.html'] ?? '';
    expect(guide).toContain('url("data:image/png;base64,');
    // Other relative links stay as written.
    expect(guide).toContain('<link rel="alternate" href="../feed.xml">');
  });

  test('the same folder gives the same bytes, and the folder and its index.html are separate sources', async () => {
    const name = site({
      'index.html': '<a href="b.html">B</a>',
      'b.html': '<p>B</p>',
      'a.html': '<p>A</p>',
    });
    const first = await prepareSharedArtifactSource(folderSource(name));
    const second = await prepareSharedArtifactSource(folderSource(name));
    expect(second.sha256).toBe(first.sha256);
    expect(second.bytes.equals(first.bytes)).toBe(true);
    const folder = await resolveSharedArtifactSource(folderSource(name));
    const file = await resolveSharedArtifactSource({
      type: 'workspaceFile',
      ...SCOPE,
      relativePath: `${name}/index.html`,
    });
    expect(folder.kind).toBe('site');
    expect(file.kind).toBe('html');
    expect(folder.sourceKey).not.toBe(file.sourceKey);
    symlinkSync(join(mockRoot, name), join(mockRoot, `${name}-link`));
    await expect(
      resolveSharedArtifactSource(folderSource(`${name}-link`)),
    ).resolves.toMatchObject({ sourceKey: folder.sourceKey });
  });

  test('folder-level refusals: no entry, the root, too many pages, colliding paths and bounds', async () => {
    await expect(
      prepareSharedArtifactSource(folderSource(site({ 'about.html': 'x' }))),
    ).rejects.toMatchObject(refusal('entryMissing'));
    await expect(
      prepareSharedArtifactSource(folderSource('')),
    ).rejects.toBeInstanceOf(SharedArtifactHostedError);
    const fifty: Record<string, string> = { 'index.html': 'i' };
    for (let index = 1; index < 50; index += 1)
      fifty[`p${String(index)}.html`] = 'p';
    const fiftyName = site(fifty);
    await expect(pagesOf(fiftyName)).resolves.toBeDefined();
    writeFileSync(join(mockRoot, fiftyName, 'p50.html'), 'p');
    await expect(
      prepareSharedArtifactSource(folderSource(fiftyName)),
    ).rejects.toMatchObject(refusal('tooManyPages'));
    const deep = `${'d/'.repeat(9)}x.txt`;
    await expect(
      prepareSharedArtifactSource(
        folderSource(site({ 'index.html': 'i', [deep]: 'x' })),
      ),
    ).rejects.toMatchObject(refusal('folderTooLarge'));
    const crowded: Record<string, string> = { 'index.html': 'i' };
    for (let index = 0; index < 2000; index += 1)
      crowded[`f${String(index)}.txt`] = '';
    await expect(
      prepareSharedArtifactSource(folderSource(site(crowded))),
    ).rejects.toMatchObject(refusal('folderTooLarge'));
  });

  test('case-colliding page names are refused where the file system allows them', async () => {
    const name = site({ 'index.html': 'i', 'About.html': 'a' });
    let collides = true;
    try {
      writeFileSync(join(mockRoot, name, 'about.html'), 'b', { flag: 'wx' });
    } catch {
      // A case-insensitive file system can't hold both names.
      collides = false;
    }
    if (collides)
      await expect(
        prepareSharedArtifactSource(folderSource(name)),
      ).rejects.toMatchObject(refusal('invalidPagePath'));
    else await expect(pagesOf(name)).resolves.toBeDefined();
  });

  test('page refusals name the page: encoding, module imports, references and limits', async () => {
    const cases: [Record<string, string | Buffer>, string, string][] = [
      [
        { 'index.html': 'i', 'bad.html': Buffer.from([0xff, 0xfe, 0x00]) },
        'invalidPageEncoding',
        'bad.html',
      ],
      [
        {
          'index.html':
            '<script type="module">import x from "./x.js";</script>',
        },
        'moduleImport',
        'index.html',
      ],
      [
        {
          'index.html': '<script src="a.js"></script>',
          'a.js': 'import("./b.js")',
        },
        'moduleImport',
        'index.html',
      ],
      [
        {
          'index.html':
            '<script type="importmap">{"imports":{"x":"./x.js"}}</script>',
        },
        'moduleImport',
        'index.html',
      ],
      [
        {
          'index.html': 'i',
          'docs/a.html': '<img src="../../outside/secret.png">',
        },
        'referenceOutsideFolder',
        'docs/a.html',
      ],
      [
        { 'index.html': '<link rel="stylesheet" href="missing.css">' },
        'referenceNotFound',
        'index.html',
      ],
      [
        { 'index.html': '<img src="missing.png">' },
        'referenceNotFound',
        'index.html',
      ],
      [
        {
          'index.html': '<link rel="stylesheet" href="a.css">',
          'a.css': 'body { background: url(doc.pdf); }',
          'doc.pdf': '%PDF-1.7',
        },
        'unsupportedReference',
        'index.html',
      ],
      [
        {
          'index.html': '<link rel="stylesheet" href="a.css">',
          'a.css': '@import "b.css" layer(base);',
          'b.css': '',
        },
        'unsupportedReference',
        'index.html',
      ],
      [
        {
          'index.html': '<script src="big.js"></script>',
          'big.js': Buffer.alloc(2 * 1024 * 1024 + 1, 0x61),
        },
        'assetLimitExceeded',
        'index.html',
      ],
    ];
    writeFileSync(join(mockOutside, 'secret.png'), PNG);
    for (const [files, detail, page] of cases) {
      await expect(
        prepareSharedArtifactSource(folderSource(site(files))),
      ).rejects.toMatchObject(refusal(detail, page));
    }
  });

  test('refusals follow the table order within a page and sorted path order across pages', async () => {
    // Both refusals on one page: moduleImport comes before referenceNotFound.
    await expect(
      prepareSharedArtifactSource(
        folderSource(
          site({
            'index.html':
              '<img src="missing.png"><script>import("./x.js")</script>',
          }),
        ),
      ),
    ).rejects.toMatchObject(refusal('moduleImport', 'index.html'));
    // `a.html` sorts before `index.html`.
    await expect(
      prepareSharedArtifactSource(
        folderSource(
          site({
            'index.html': '<img src="missing.png">',
            'a.html': '<link rel="stylesheet" href="gone.css">',
          }),
        ),
      ),
    ).rejects.toMatchObject(refusal('referenceNotFound', 'a.html'));
  });

  test('symlinked pages and assets that leave the folder are refused', async () => {
    writeFileSync(join(mockOutside, 'page.html'), '<p>outside</p>');
    writeFileSync(join(mockOutside, 'style.css'), 'body{}');
    const pageName = site({ 'index.html': 'i' });
    symlinkSync(
      join(mockOutside, 'page.html'),
      join(mockRoot, pageName, 'linked.html'),
    );
    await expect(
      prepareSharedArtifactSource(folderSource(pageName)),
    ).rejects.toMatchObject(refusal('referenceOutsideFolder', 'linked.html'));
    const assetName = site({
      'index.html': '<link rel="stylesheet" href="style.css">',
    });
    symlinkSync(
      join(mockOutside, 'style.css'),
      join(mockRoot, assetName, 'style.css'),
    );
    await expect(
      prepareSharedArtifactSource(folderSource(assetName)),
    ).rejects.toMatchObject(refusal('referenceOutsideFolder', 'index.html'));
  });

  test('a BOM is stripped, and the 8 MiB bound applies to the serialized bundle', async () => {
    const bom = await pagesOf(site({ 'index.html': '﻿<p>x</p>' }));
    expect(bom['index.html']).toBe('<p>x</p>');
    const limit = 8 * 1024 * 1024;
    // JSON framing for one page: {"version":1,"entry":"index.html","pages":[{"path":"index.html","html":"…"}]}
    const framing = Buffer.byteLength(
      serializeSharedArtifactSiteBundle([{ path: 'index.html', html: '' }]),
    );
    await expect(
      pagesOf(site({ 'index.html': 'a'.repeat(limit - framing) })),
    ).resolves.toBeDefined();
    await expect(
      prepareSharedArtifactSource(
        folderSource(site({ 'index.html': 'a'.repeat(limit - framing + 1) })),
      ),
    ).rejects.toMatchObject({ code: 'core.sharedArtifact.tooLarge' });
    // JSON escaping makes a page under 8 MiB a bundle over it.
    await expect(
      prepareSharedArtifactSource(
        folderSource(site({ 'index.html': '"'.repeat(limit / 2) })),
      ),
    ).rejects.toMatchObject({ code: 'core.sharedArtifact.tooLarge' });
  });
});

describe('entry page titles (CAN-8219)', () => {
  const PAGE =
    '<head><title>\n  Masa Motor | Tacos\n worth chasing </title></head>';
  const file = (
    relativePath: string,
  ): {
    readonly type: 'workspaceFile';
    readonly projectId: string;
    readonly worktreeId: string;
    readonly relativePath: string;
  } => ({ type: 'workspaceFile', ...SCOPE, relativePath });
  const folder = (
    relativePath: string,
  ): {
    readonly type: 'workspaceFolder';
    readonly projectId: string;
    readonly worktreeId: string;
    readonly relativePath: string;
  } => ({ type: 'workspaceFolder', ...SCOPE, relativePath });

  beforeAll(() => {
    for (const name of ['titled', 'untitled', 'escaping'])
      mkdirSync(join(mockRoot, name));
    writeFileSync(join(mockRoot, 'titled', 'index.html'), PAGE);
    writeFileSync(join(mockRoot, 'titled', 'notes.md'), '<title>No</title>');
    writeFileSync(join(mockRoot, 'untitled', 'index.html'), '<title> </title>');
    writeFileSync(join(mockOutside, 'index.html'), '<title>Secret</title>');
    symlinkSync(
      join(mockOutside, 'index.html'),
      join(mockRoot, 'escaping', 'index.html'),
    );
  });

  test("an HTML file and a site folder default to the entry page's title", async () => {
    const expected = 'Masa Motor | Tacos worth chasing';
    await expect(
      readSharedArtifactPageTitle(file('titled/index.html')),
    ).resolves.toBe(expected);
    await expect(readSharedArtifactPageTitle(folder('titled'))).resolves.toBe(
      expected,
    );
  });

  test("other kinds and pages without a title keep the caller's name", async () => {
    await expect(
      readSharedArtifactPageTitle(file('titled/notes.md')),
    ).resolves.toBeNull();
    await expect(
      readSharedArtifactPageTitle(folder('untitled')),
    ).resolves.toBeNull();
    await expect(readSharedArtifactPageTitle(visual)).resolves.toBeNull();
  });

  test('the read stays inside the folder and the roots', async () => {
    await expect(
      readSharedArtifactPageTitle(folder('escaping')),
    ).rejects.toMatchObject({ kind: 'not_found' });
    await expect(
      readSharedArtifactPageTitle(file('../outside/index.html')),
    ).rejects.toMatchObject({ kind: 'not_found' });
  });
});
