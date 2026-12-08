/**
 * CAN-7620: when the fork capability install recovery that starts with the
 * shared-container handlers fails, main.log gets checked strings only, never
 * the error object, its stack or its cause. The real handler registration runs
 * on a data root the golden owns. Replaced: IPC registration, observability,
 * the cloud base URL and HTTP, the recovery itself (it fails on purpose) and
 * the main-process warning sink, which records what would reach main.log.
 *
 * CAN-9488 ports security rows the December 2026 prune removed (CAN-6501,
 * CAN-7585) to the end of this file: they run the real desktop dispatcher,
 * signed in, with the shared-containers flag on, and the fork install with
 * injected ports.
 */
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { CanopyOperationError } from '@canopy/core-runtime';
import type {
  CanopyCallerDescriptor,
  CanopyGrantName,
} from '@canopy/protocol/canopy-core';
import { CLIENT_FEATURE_FLAGS } from '@canopy/protocol/feature-flags';
import {
  type PipelinePackageManifestV1,
  type PipelinePackageResource,
  validatePipelinePackageManifest,
} from '@canopy/protocol/pipelines';
import {
  encodeSharedContainerDefinitionDocument,
  SHARED_CONTAINER_DEFINITION_DOCUMENT_PATH,
  type SharedContainerDefinitionDocument,
  type SharedContainerForkRequest,
  type SharedContainerForkResponse,
} from '@canopy/protocol/shared-containers';
import type * as CloudConfig from '../canopy-cloud/config';
import type { DesktopCanopyDispatcher } from '../canopy-runtime/desktop-runtime';
import type * as Install from '../shared-containers/capability-package/install';
import type { ForkCapabilityInstallJournal } from '../shared-containers/capability-package/install-journal';
import type * as MainProcessLogging from '../lib/main-process-logging';
import {
  cloud,
  fakeCloud,
  FIXED_TIME,
  handlers,
  ownDataRoot,
  saveAccount,
  stable,
  type Json,
  type OwnedDataRoot,
} from './helpers/shared-containers-golden-harness';

jest.setTimeout(30_000);

const RECOVERY_WARNING =
  '[shared-containers] failed to recover fork capability installs';
const WITHHELD_ERROR =
  'Capability install error withheld because it looks like it holds a credential';
// Assembled from parts so this file never holds a credential-shaped literal.
const FAKE_TOKEN = `gh${'p_'}${'R8s9'.repeat(9)}`;
const FAKE_BODY = 'R8s9R8s9R8s9';

const recovery: { failure: () => Error } = {
  failure: () => new Error('unused'),
};
const warnings: unknown[][] = [];

jest.mock('../ipc/register', () => ({
  registerIpcHandler: (
    channel: string,
    handler: (event: unknown, ...args: unknown[]) => unknown,
  ): void => {
    handlers.set(channel, handler);
  },
}));
jest.mock('../canopy-cloud/config', () => ({
  ...jest.requireActual<typeof CloudConfig>('../canopy-cloud/config'),
  getCanopyCloudBaseUrl: (): string => 'https://cloud.example.test',
}));
jest.mock('../observability', () => ({
  getObservabilityService: (): Record<string, unknown> => ({
    getRetentionDays: (): number => 30,
    recordSessionDiagnostic: (): void => undefined,
  }),
}));
jest.mock('../shared-containers/capability-package/install', () => ({
  ...jest.requireActual<typeof Install>(
    '../shared-containers/capability-package/install',
  ),
  recoverForkCapabilityInstalls: (): Promise<void> =>
    Promise.reject(recovery.failure()),
}));
jest.mock('../lib/main-process-logging', () => ({
  ...jest.requireActual<typeof MainProcessLogging>(
    '../lib/main-process-logging',
  ),
  logMainProcessWarn: (...args: unknown[]): void => {
    warnings.push(args);
  },
}));

let owned: OwnedDataRoot;
let fetchSpy: jest.SpyInstance;
// Started by the first ported CAN-6501 row that needs it.
let dispatcher: DesktopCanopyDispatcher | undefined;

beforeAll(() => {
  owned = ownDataRoot('shared-container-recovery-log-golden-');
  fetchSpy = jest.spyOn(globalThis, 'fetch').mockImplementation(fakeCloud);
});

afterAll(async () => {
  try {
    await dispatcher?.shutdown();
  } finally {
    fetchSpy?.mockRestore();
    owned?.release();
  }
});

beforeEach(() => {
  warnings.length = 0;
});

/** Registers the handlers and returns what the failed recovery logged. */
async function recoveryWarning(failure: () => Error): Promise<unknown[]> {
  recovery.failure = failure;
  const { registerSharedContainerHandlers } =
    await import('../ipc/shared-containers');
  registerSharedContainerHandlers({
    dispatcher: { instruction: jest.fn(), query: jest.fn() },
    resolveCaller: () => {
      throw new Error('Recovery must not dispatch to core');
    },
  });
  for (let turn = 0; turn < 20; turn += 1) {
    const found = warnings.find((args) => args[0] === RECOVERY_WARNING);
    if (found !== undefined) return found;
    await new Promise((resolve) => setImmediate(resolve));
  }
  throw new Error('The failed recovery logged nothing');
}

describe('fork capability install recovery in main.log (CAN-7620)', () => {
  it('logs checked strings only when the error and its cause hold a token', async () => {
    const args = await recoveryWarning(
      () =>
        new Error(`journal names ${FAKE_TOKEN}`, {
          cause: new Error(`cause quotes ${FAKE_TOKEN}`),
        }),
    );
    expect(JSON.stringify(args).includes(FAKE_BODY)).toBe(false);
    expect(args.some((arg) => arg instanceof Error)).toBe(false);
    expect(args).toEqual([
      RECOVERY_WARNING,
      { error: WITHHELD_ERROR, errorType: 'Error' },
    ]);
  });

  it('keeps a clean message and the error type, without the stack', async () => {
    const args = await recoveryWarning(
      () => new TypeError('the install journal is unreadable'),
    );
    expect(args).toEqual([
      RECOVERY_WARNING,
      { error: 'the install journal is unreadable', errorType: 'TypeError' },
    ]);
  });
});

// --- Ported CAN-6501 dispatcher rows (CAN-9488) -------------------------------

const PROJECT_ID = 'sc-publication-golden';
const WORKTREE_ID = 'golden-wt';
const COWORK_PROJECT_ID = 'sc-cowork-golden';
const COWORK_WORKTREE_ID = 'cowork-wt';
const ORG_ID = '00000000-0000-4000-8000-00000000a001';
const PUBLICATION_READ: CanopyGrantName = 'core.publication.read';
const PUBLICATION_WRITE: CanopyGrantName = 'core.publication.write';
const WORKSPACE_READ: CanopyGrantName = 'core.workspace.read';
const WORKSPACE_WRITE: CanopyGrantName = 'core.workspace.write';
const READS = [PUBLICATION_READ, WORKSPACE_READ];
const WRITES = [PUBLICATION_WRITE, WORKSPACE_WRITE];

let keyCounter = 0;
let projectsReady: Promise<void> | undefined;

const caller = (grants: CanopyGrantName[]): CanopyCallerDescriptor => ({
  principalId: 'local-desktop-user',
  clientInstanceId: 'electron-web-contents:1',
  authorityId: 'desktop-local',
  interfaceKind: 'desktop',
  grants,
});
const dataPath = (...segments: string[]): string =>
  join(owned.dataDir, ...segments);
const scopeFile = (projectId: string, worktreeId: string): string =>
  dataPath(
    'workspaces',
    projectId,
    'worktree-data',
    worktreeId,
    'share-file-scope.json',
  );
const must = (): DesktopCanopyDispatcher => {
  if (!dispatcher) throw new Error('The dispatcher did not start');
  return dispatcher;
};

/**
 * The real desktop dispatcher, once per file: signed in with shared
 * containers, so a hosted call would reach fetch, and the real flag service
 * with the shared-containers flag on.
 */
async function startDispatcher(): Promise<void> {
  if (dispatcher) return;
  cloud.capabilities = ['shared-containers-v1'];
  await saveAccount(['shared-containers-v1']);
  const service = (await import('../feature-flags')).getFeatureFlagService();
  const isEnabled = service.isEnabled.bind(service);
  jest
    .spyOn(service, 'isEnabled')
    .mockImplementation(
      (key) =>
        key === CLIENT_FEATURE_FLAGS.canopyDesktopSharedContainers.key ||
        isEnabled(key),
    );
  const { createDesktopRuntime } =
    await import('../canopy-runtime/desktop-runtime');
  dispatcher = createDesktopRuntime({ shutdownTimeoutMs: 25 });
}

/** A ported row's setup: no operation reaches the hosted service or fetch, and nothing lands outside the owned root. */
function onDesktopDispatcher(): void {
  beforeAll(startDispatcher);
  beforeEach(() => {
    cloud.requests.length = 0;
    fetchSpy.mockClear();
  });
  afterEach(() => {
    expect(cloud.requests).toEqual([]);
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(owned.outsideWrites).toEqual([]);
  });
}

/** One operation's answer: its result, or the error payload a client sees. */
async function settle(answer: Promise<unknown>): Promise<unknown> {
  try {
    return { resolved: stable(await answer, owned.root) };
  } catch (error) {
    if (!(error instanceof CanopyOperationError)) throw error;
    expect(JSON.stringify(error.payload)).not.toContain(owned.root);
    const { kind, code, message, retry } = error.payload;
    return {
      rejected: stable(
        { kind, ...(code ? { code } : {}), message, retry: retry.kind },
        owned.root,
      ),
    };
  }
}

const git = (cwd: string, ...args: string[]): string =>
  execFileSync(
    'git',
    ['-c', 'commit.gpgsign=false', '-c', 'init.defaultBranch=main', ...args],
    {
      cwd,
      env: {
        ...process.env,
        GIT_AUTHOR_DATE: FIXED_TIME,
        GIT_COMMITTER_DATE: FIXED_TIME,
      },
      encoding: 'utf8',
    },
  ).trim();

/** A real git checkout with one commit and an untracked notes.txt. */
function initRepository(path: string): void {
  mkdirSync(path, { recursive: true });
  git(path, 'init', '-q', `--template=${owned.gitTemplateDir}`);
  git(path, 'remote', 'add', 'origin', 'https://github.com/example/golden.git');
  writeFileSync(join(path, 'README.md'), '# Golden\n');
  git(path, 'add', 'README.md');
  git(path, 'commit', '-q', '-m', 'Initial commit');
  git(path, 'update-ref', 'refs/remotes/origin/main', 'HEAD');
  writeFileSync(join(path, 'notes.txt'), 'untracked\n');
}

const registerPublicationWorkspaces = async (): Promise<void> =>
  (await import('../lib/workspace-registry')).registerWorkspaceTypes(
    new Map([
      [PROJECT_ID, 'single-repo'],
      [COWORK_PROJECT_ID, 'cowork'],
    ]),
  );

/**
 * A single-repo project and a Cowork Work Entry, each over a real git
 * checkout, created once. Every case starts from empty scopes.
 */
function onPublicationProjects(): void {
  // Created before the dispatcher starts, as desktop would find them.
  beforeAll(() => {
    projectsReady ??= (async (): Promise<void> => {
      const workspaceDir = dataPath('workspaces', PROJECT_ID);
      const worktreePath = join(workspaceDir, 'worktrees', WORKTREE_ID);
      mkdirSync(workspaceDir, { recursive: true });
      writeFileSync(
        join(workspaceDir, 'workspace.json'),
        JSON.stringify({
          version: 1,
          type: 'single-repo',
          repoPath: worktreePath,
          repos: [],
        }),
      );
      initRepository(worktreePath);
      // Registered first, so the Cowork checkout lands where desktop resolves it.
      await registerPublicationWorkspaces();
      const { resolveWorktreeCwd } = await import('../lib/resolve-worktree');
      initRepository(resolveWorktreeCwd(COWORK_PROJECT_ID, COWORK_WORKTREE_ID));
    })();
    return projectsReady;
  });
  onDesktopDispatcher();
  beforeEach(async () => {
    await registerPublicationWorkspaces();
    for (const projectId of [PROJECT_ID, COWORK_PROJECT_ID])
      rmSync(dataPath('workspaces', projectId, 'worktree-data'), {
        recursive: true,
        force: true,
      });
  });
}

const fileScopeGet = (
  projectId = PROJECT_ID,
  worktreeId = WORKTREE_ID,
  grants = READS,
): Promise<unknown> =>
  settle(
    must().query(
      'core.publication.fileScope.get',
      { projectId, worktreeId },
      { caller: caller(grants) },
    ),
  );
const fileScopeUpdate = (
  params: Json,
  { grants = WRITES }: { grants?: CanopyGrantName[] } = {},
): Promise<unknown> =>
  settle(
    must().instruction(
      'core.publication.fileScope.update',
      {
        projectId: PROJECT_ID,
        worktreeId: WORKTREE_ID,
        includedPaths: [],
        ...params,
      },
      {
        caller: caller(grants),
        metadata: { idempotencyKey: `golden-key-${++keyCounter}` },
      },
    ),
  );
const previewGet = (grants = READS): Promise<unknown> =>
  settle(
    must().query(
      'core.publication.preview.get',
      {
        projectId: PROJECT_ID,
        worktreeId: WORKTREE_ID,
        containerType: 'CODE_WORKTREE',
        organizationId: ORG_ID,
      },
      { caller: caller(grants) },
    ),
  );

describe('core.publication: refuses each operation without both of its grants (CAN-6501)', () => {
  onPublicationProjects();

  it('refuses each operation without both of its grants', async () => {
    const answers = {
      fileScopeGetWithoutWorkspaceRead: await fileScopeGet(
        PROJECT_ID,
        WORKTREE_ID,
        [PUBLICATION_READ],
      ),
      fileScopeGetWithoutPublicationRead: await fileScopeGet(
        PROJECT_ID,
        WORKTREE_ID,
        [WORKSPACE_READ],
      ),
      previewWithoutWorkspaceRead: await previewGet([PUBLICATION_READ]),
      previewWithoutPublicationRead: await previewGet([WORKSPACE_READ]),
      updateWithoutWorkspaceWrite: await fileScopeUpdate(
        { excludedPaths: ['notes.txt'] },
        { grants: [PUBLICATION_WRITE] },
      ),
      updateWithoutPublicationWrite: await fileScopeUpdate(
        { excludedPaths: ['notes.txt'] },
        { grants: [WORKSPACE_WRITE] },
      ),
    };
    for (const answer of Object.values(answers))
      expect(answer).toMatchObject({
        rejected: { kind: 'permission_denied' },
      });
    expect(existsSync(scopeFile(PROJECT_ID, WORKTREE_ID))).toBe(false);
  });
});

describe('core.publication: drops traversal paths from a saved scope (CAN-6501)', () => {
  onPublicationProjects();

  it('drops traversal paths from a saved scope', async () => {
    const answer = await fileScopeUpdate({
      excludedPaths: ['../escape.txt', 'a/../../up.txt', '..', 'notes.txt'],
    });
    expect(answer).toMatchObject({
      resolved: { fileScope: { excludedPaths: ['notes.txt'] } },
    });
    expect(await fileScopeGet()).toEqual(answer);
  });
});

describe('core.publication: drops absolute and drive paths from a saved scope (CAN-6501)', () => {
  onPublicationProjects();

  it('drops absolute and drive paths from a saved scope', async () => {
    const answer = await fileScopeUpdate({
      excludedPaths: ['/etc/hosts', 'C:\\Windows\\win.ini', 'D:/x', 'ok.txt'],
    });
    expect(answer).toMatchObject({
      resolved: { fileScope: { excludedPaths: ['ok.txt'] } },
    });
    expect(await fileScopeGet()).toEqual(answer);
  });
});

describe('core.publication: refuses a forged Cowork allowlist path and writes nothing (CAN-6501)', () => {
  onPublicationProjects();

  it('refuses a forged Cowork allowlist path and writes nothing', async () => {
    const cowork = {
      projectId: COWORK_PROJECT_ID,
      worktreeId: COWORK_WORKTREE_ID,
    };
    // A current untracked candidate is accepted into the allowlist.
    expect(
      await fileScopeUpdate({
        ...cowork,
        legacyAllowlist: true,
        includedPaths: ['notes.txt'],
      }),
    ).toMatchObject({
      resolved: {
        fileScope: { legacyAllowlist: true, includedPaths: ['notes.txt'] },
      },
    });
    rmSync(scopeFile(COWORK_PROJECT_ID, COWORK_WORKTREE_ID));
    // A path that is neither a candidate nor already approved is forged.
    expect(
      await fileScopeUpdate({
        ...cowork,
        legacyAllowlist: true,
        includedPaths: ['notes.txt', 'secret/forged.txt'],
      }),
    ).toMatchObject({ rejected: { kind: 'invalid_argument' } });
    expect(existsSync(scopeFile(COWORK_PROJECT_ID, COWORK_WORKTREE_ID))).toBe(
      false,
    );
  });
});

describe('core.sharedContainer.run.get: answers stored-secret references, never a run-environment value (CAN-6501)', () => {
  const CONTAINER_ID = '00000000-0000-4000-8000-00000000c001';
  const OTHER_CONTAINER_ID = '00000000-0000-4000-8000-00000000c002';
  const UNKNOWN_CONTAINER_ID = '00000000-0000-4000-8000-00000000c003';
  const REVISION_ID = '00000000-0000-4000-8000-00000000e001';
  const STALE_REVISION_ID = '00000000-0000-4000-8000-00000000e002';
  const OTHER_REVISION_ID = '00000000-0000-4000-8000-00000000e003';
  const PUBLISHER_ID = '00000000-0000-4000-8000-00000000b001';
  // Obviously fake values: run.get must never answer with them.
  const FAKE_RUN_SECRET = 'fake-run-env-value-must-not-leak';
  const FAKE_OTHER_RUN_SECRET = 'fake-other-run-env-value-must-not-leak';
  const at = (): Date => new Date(FIXED_TIME);
  const runGet = (containerId: string, revisionId: string): Promise<unknown> =>
    settle(
      must().query(
        'core.sharedContainer.run.get',
        { containerId, revisionId },
        { caller: caller(READS) },
      ),
    );

  /** Promoted replicas, as materialization leaves them, with their run records. */
  function writeReplicas(
    replicas: Record<string, { revisionId: string; run: Json }>,
  ): void {
    const root = dataPath('shared-containers');
    const containers: Json = {};
    for (const [containerId, { revisionId, run }] of Object.entries(replicas)) {
      const artifacts = join(root, containerId, 'revisions', revisionId);
      mkdirSync(join(artifacts, 'artifacts'), { recursive: true });
      writeFileSync(
        join(artifacts, 'artifacts', 'container.json'),
        JSON.stringify({
          schemaVersion: 1,
          containerType: 'CODE_WORKTREE',
          title: 'Golden container',
          repositories: [
            {
              repoId: 'app',
              repoName: 'app',
              remoteUrl: 'https://github.com/example/golden.git',
              owner: 'example',
              repository: 'golden',
              baseCommitSha: 'a'.repeat(40),
              files: [],
            },
          ],
          files: [],
          notes: [],
          prompts: [],
          attachmentPaths: {},
          run,
        }),
      );
      containers[containerId] = {
        containerId,
        organizationId: ORG_ID,
        access: 'organization',
        containerType: 'CODE_WORKTREE',
        updatedAt: FIXED_TIME,
        status: 'available',
        revisionId,
        revision: 1,
        revisionCreatedAt: FIXED_TIME,
      };
    }
    writeFileSync(
      join(root, 'index.json'),
      JSON.stringify({
        version: 1,
        containers,
        artifacts: {},
        promotionCommits: {},
      }),
    );
  }

  onDesktopDispatcher();
  beforeEach(() => {
    for (const path of [
      'shared-container-acceptance.json',
      'shared-container-run-env.json',
      'shared-containers',
    ])
      rmSync(dataPath(path), { recursive: true, force: true });
  });

  it('answers run.get with stored-secret references, never a run-environment value', async () => {
    const platform = Object.getOwnPropertyDescriptor(process, 'platform');
    const setPlatform = (value: string): void => {
      Object.defineProperty(process, 'platform', { value });
    };
    const run = (command: string): Json => ({
      commands: [{ name: 'dev', command, repoId: 'app' }],
      requiredEnv: ['API_TOKEN', 'REGION'],
    });
    writeReplicas({
      [CONTAINER_ID]: { revisionId: REVISION_ID, run: run('pnpm dev') },
      [OTHER_CONTAINER_ID]: {
        revisionId: OTHER_REVISION_ID,
        run: run('pnpm start'),
      },
    });
    const acceptance = await import('../shared-containers/acceptance-store');
    await acceptance.acceptSharedContainer(
      CONTAINER_ID,
      ORG_ID,
      at,
      'organization',
    );
    await acceptance.allowSharedContainerRun(CONTAINER_ID, PUBLISHER_ID, at);
    await acceptance.acceptSharedContainer(
      OTHER_CONTAINER_ID,
      ORG_ID,
      at,
      'organization',
    );
    const { writeSharedContainerRunEnvironment } =
      await import('../shared-containers/run-env-store');
    await writeSharedContainerRunEnvironment(CONTAINER_ID, [
      { key: 'API_TOKEN', value: FAKE_RUN_SECRET, secret: true },
      // A value the publisher did not mark secret is still never plaintext.
      { key: 'REGION', value: FAKE_OTHER_RUN_SECRET },
      { key: 'UNDECLARED', value: FAKE_RUN_SECRET },
    ]);
    try {
      setPlatform('linux');
      const offMac = await runGet(CONTAINER_ID, REVISION_ID);
      setPlatform('darwin');
      const result = {
        offMac,
        notAccepted: await runGet(UNKNOWN_CONTAINER_ID, REVISION_ID),
        staleRevision: await runGet(CONTAINER_ID, STALE_REVISION_ID),
        crossRevision: await runGet(CONTAINER_ID, OTHER_REVISION_ID),
        allowed: await runGet(CONTAINER_ID, REVISION_ID),
        // Accepted without run consent, with no stored value.
        other: await runGet(OTHER_CONTAINER_ID, OTHER_REVISION_ID),
      };
      // The stored plaintext stays in the core; only stored-secret refs cross.
      const wire = JSON.stringify(result);
      expect(wire).not.toContain(FAKE_RUN_SECRET);
      expect(wire).not.toContain(FAKE_OTHER_RUN_SECRET);
      expect(wire).not.toContain('UNDECLARED');
      // The source row's recorded snapshot, inline.
      const revisionUnavailable = {
        rejected: {
          code: 'core.sharedContainer.revisionUnavailable',
          kind: 'failed_precondition',
          message: 'Shared-container revision is not available',
          retry: 'after_refresh',
        },
      };
      const runOf = (command: string): Json => ({
        commands: [{ command, name: 'dev', repoId: 'app' }],
        requiredEnv: ['API_TOKEN', 'REGION'],
      });
      expect(result).toStrictEqual({
        allowed: {
          resolved: {
            allowed: true,
            allowedAt: FIXED_TIME,
            hasRunningProcesses: false,
            publisherUserId: PUBLISHER_ID,
            run: runOf('pnpm dev'),
            runCopyNeedsRefresh: false,
            runCopySizeBytes: '0',
            unsetRequiredEnv: [],
            values: [
              {
                key: 'API_TOKEN',
                secret: true,
                value: {
                  kind: 'stored-secret',
                  ref: 'ssr1_YlAzKBJbiNgvIrzZuo2PqyxmiEYOvRKvKDuNJcvX1fU',
                },
              },
              {
                key: 'REGION',
                value: {
                  kind: 'stored-secret',
                  ref: 'ssr1_qowlxNVt75w9oEBfNO6yixM_WwPGnXSh3lC0iw87p8g',
                },
              },
            ],
          },
        },
        crossRevision: revisionUnavailable,
        notAccepted: {
          rejected: {
            code: 'core.sharedContainer.notAccepted',
            kind: 'failed_precondition',
            message: 'Shared container has not been accepted on this device.',
            retry: 'after_refresh',
          },
        },
        offMac: {
          rejected: {
            kind: 'capability_unavailable',
            message: 'Shared-container run is disabled.',
            retry: 'never',
          },
        },
        other: {
          resolved: {
            allowed: false,
            hasRunningProcesses: false,
            run: runOf('pnpm start'),
            runCopyNeedsRefresh: false,
            runCopySizeBytes: '0',
            unsetRequiredEnv: ['API_TOKEN', 'REGION'],
            values: [],
          },
        },
        staleRevision: revisionUnavailable,
      });
    } finally {
      if (platform) Object.defineProperty(process, 'platform', platform);
    }
  });
});

// --- Ported CAN-7585 fork install rows (CAN-9488) -----------------------------

// Token-shaped values are built at run time so none is committed as a literal.
const SHARE_TOKEN = `gh${'p'}_${'B'.repeat(30)}`;
const CLEAN = 'Summarize the open pull requests.';

interface ShareDefinition {
  id: string;
  displayName: string;
  dependencyResourceIds?: string[];
  /** Canonical document bytes, with `secret` swapped in for {@link CLEAN}. */
  document: SharedContainerDefinitionDocument;
  secret?: string;
}

const sha256 = (bytes: Uint8Array): string =>
  createHash('sha256').update(bytes).digest('hex');

/** Sets totalBytes from the entries, then requires the production validator to accept it. */
function expectValidManifest(manifest: PipelinePackageManifestV1): void {
  manifest.totalBytes = manifest.resources
    .flatMap((resource) => resource.trees.flatMap((tree) => tree.entries))
    .reduce((total, entry) => total + entry.size, 0);
  expect(validatePipelinePackageManifest(manifest)).toEqual({ ok: true });
}

/** A share's manifest and blobs; a secret replaces the clean text after encoding. */
function shareOf(definitions: readonly ShareDefinition[]): {
  manifest: PipelinePackageManifestV1;
  readDocument: (hash: string) => Promise<Uint8Array>;
} {
  const blobs = new Map<string, Uint8Array>();
  const resources: PipelinePackageResource[] = definitions.map((definition) => {
    const clean = new TextDecoder().decode(
      encodeSharedContainerDefinitionDocument(definition.document),
    );
    if (definition.secret !== undefined) expect(clean).toContain(CLEAN);
    const bytes = new TextEncoder().encode(
      definition.secret === undefined
        ? clean
        : clean.replace(CLEAN, `${CLEAN} token ${definition.secret}`),
    );
    const hash = sha256(bytes);
    blobs.set(hash, bytes);
    return {
      id: definition.id,
      kind: definition.document.kind,
      displayName: definition.displayName,
      sourceLabel: definition.displayName,
      sourceVisibility: 'local',
      invocationKeys: [],
      dependencyResourceIds: definition.dependencyResourceIds ?? [],
      trees: [
        {
          provider: 'claude',
          runtimeKind: 'standalone_skill',
          rootName: definition.id,
          entries: [
            {
              path: SHARED_CONTAINER_DEFINITION_DOCUMENT_PATH,
              sha256: hash,
              size: bytes.byteLength,
              mode: 'read',
            },
          ],
        },
      ],
    };
  });
  return {
    manifest: {
      version: 1,
      pipelineContentHash: 'a'.repeat(64),
      resources,
      bindings: [],
      environmentRequirements: [],
      totalFiles: resources.length,
      totalBytes: 0,
    },
    readDocument: (hash) => {
      const bytes = blobs.get(hash);
      if (!bytes) throw new Error(`no blob ${hash}`);
      return Promise.resolve(bytes);
    },
  };
}

describe('fork install: installs the rest of a share and names the refused definition, never its value (CAN-7585)', () => {
  const agent = (
    id: string,
    name: string,
    secret?: string,
  ): ShareDefinition => ({
    id,
    displayName: name,
    secret,
    document: {
      version: 1,
      kind: 'agent_definition',
      references: [],
      agent: {
        version: 1,
        id: `agent_model_${id.replace(/-/g, '_')}`,
        name,
        baseModel: 'default',
        instructions: CLEAN,
        plugins: [],
      },
    },
  });

  it('installs the rest of a share and names the refused definition, never its value', async () => {
    const { installForkCapabilityPackage, INVALID_PACKAGE_WARNING } =
      await import('../shared-containers/capability-package/install');
    const { computePipelinePackageDigestSync } =
      await import('@canopy/desktop-shared/node');
    const { manifest, readDocument } = shareOf([
      agent('agent-writer', 'Writer'),
      agent('agent-leaky', 'Leaky helper', SHARE_TOKEN),
    ]);
    expectValidManifest(manifest);
    const digest = computePipelinePackageDigestSync(manifest);
    const journals = new Map<string, ForkCapabilityInstallJournal>();
    const createdAgents: string[] = [];
    const logs: string[] = [];
    const unexpected = (): Promise<never> =>
      Promise.reject(new Error('not used by an Agent-only share'));
    const deps: Install.ForkCapabilityInstallDependencies = {
      timeoutMs: 60_000,
      now: () => new Date('2026-11-22T00:00:00.000Z'),
      randomId: () => 'random-1',
      log: (message, detail) => {
        logs.push(JSON.stringify([message, detail]));
      },
      readReplicaPackage: () => Promise.resolve(undefined),
      getPackage: () => Promise.resolve({ digest, manifest }),
      getBlob: (_request, hash) => readDocument(hash),
      installSubjectPackage: async (request) => {
        const result = {
          supportingFileCount: 0,
          installedSkills: [],
          uninstalledResourceLabels: [],
          keptLocalFiles: [],
        };
        await request.finalizeInstall?.(result);
        return result;
      },
      findLedgerInstall: () => Promise.resolve(null),
      resolvePortablePlugins: () =>
        Promise.resolve({
          selections: { collectionIds: [], skillRefs: [], pluginRefs: [] },
          unmatched: [],
        }),
      listAgents: () => Promise.resolve([]),
      createAgent: (request) => {
        createdAgents.push(request.name);
        return Promise.resolve({
          ...request,
          id: `local-${createdAgents.length}`,
          createdAt: '2026-11-22T00:00:00.000Z',
          updatedAt: '2026-11-22T00:00:00.000Z',
        });
      },
      removeAgent: unexpected,
      listPipelineNames: () => Promise.resolve([]),
      readBundledPipelineScopes: unexpected,
      createPipeline: unexpected,
      removePipeline: unexpected,
      listAutomations: () => Promise.resolve([]),
      createAutomation: unexpected,
      deleteAutomation: unexpected,
      readDestination: () =>
        Promise.resolve({ repoIds: [], defaultSkills: [] }),
      addDefaultSkills: () => Promise.resolve(),
      removeDefaultSkills: () => Promise.resolve(),
      removeSkillFolder: unexpected,
      readJournal: (key) => Promise.resolve(journals.get(key) ?? null),
      writeJournal: (journal) => {
        journals.set(journal.key, journal);
        return Promise.resolve();
      },
      deleteJournal: (key) => {
        journals.delete(key);
        return Promise.resolve();
      },
      listJournals: () => Promise.resolve([...journals.values()]),
    };
    const request: SharedContainerForkRequest = {
      containerId: 'container-1',
      revisionId: 'revision-1',
      sourceOwnerDisplayName: 'Sam',
      destination: { kind: 'existing-workspace', workspaceId: 'project-1' },
      expectedPackageDigest: digest,
    };
    const response: SharedContainerForkResponse = {
      containerType: 'CODE_WORKTREE',
      projectId: 'project-1',
      worktreeId: 'worktree-1',
      warnings: [],
      provenance: {
        sourceContainerId: 'container-1',
        sourceRevisionId: 'revision-1',
        sourceOwnerDisplayName: 'Sam',
        forkedAt: '2026-11-22T00:00:00.000Z',
      },
    };

    const warnings = await installForkCapabilityPackage(
      { request, response },
      deps,
    );

    expect(createdAgents).toEqual(['Writer']);
    expect(warnings).not.toContain(INVALID_PACKAGE_WARNING);
    expect(warnings).toEqual([
      'Agent "Leaky helper" wasn\'t added because its agent.instructions may contain a credential. Ask the person who shared it to remove the credential and share again.',
    ]);
    expect(JSON.stringify(warnings)).not.toContain(SHARE_TOKEN);
    expect(logs.join('\n')).not.toContain(SHARE_TOKEN);
  });
});

describe('fork install: never puts a secret-shaped name in a new refusal of the whole package (CAN-7614)', () => {
  const pipeline = (
    id: string,
    name: string,
    secret?: string,
  ): ShareDefinition => ({
    id,
    displayName: name,
    secret,
    document: {
      version: 1,
      kind: 'pipeline_definition',
      references: [],
      name,
      description: CLEAN,
      yaml: 'name: Digest\non: dispatch\njobs:\n  work:\n    steps:\n      - id: gather\n        run: echo gather\n',
    },
  });

  it('never puts a secret-shaped name in a new refusal of the whole package', async () => {
    const { planForkCapabilityInstall } =
      await import('../shared-containers/capability-package/install-plan');
    const { manifest, readDocument } = shareOf([
      pipeline('pipeline-digest', 'Digest'),
      {
        ...pipeline('pipeline-leaky', 'Leaky report', SHARE_TOKEN),
        displayName: `Report ${SHARE_TOKEN}`,
      },
    ]);
    const entry = manifest.resources[1].trees[0].entries[0];
    const text = new TextDecoder().decode(await readDocument(entry.sha256));
    const bytes = new TextEncoder().encode(`${text.slice(0, -1)} }`);
    entry.sha256 = sha256(bytes);
    entry.size = bytes.byteLength;
    expectValidManifest(manifest);
    await expect(
      planForkCapabilityInstall(
        manifest,
        (hash) =>
          hash === entry.sha256 ? Promise.resolve(bytes) : readDocument(hash),
        { containerType: 'CODE_WORKTREE' },
      ),
    ).rejects.toThrow(
      /^Invalid shared-container capability package: A definition from this share: Definition document is not canonical$/,
    );
  });
});
