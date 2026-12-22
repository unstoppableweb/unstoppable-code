import type * as GitProvisioningRoute from '../canopy-runtime/daemon-git-provisioning-route';
import type * as GitProvisioningFixture from './fixtures/git-provisioning';
jest.mock('../canopy-runtime/daemon-git-provisioning-route', () =>
  jest.requireActual<typeof GitProvisioningFixture>(
    './fixtures/git-provisioning',
  ),
);
// CAN-4070 rule: captured on the unchanged `repo:get-remote-url` IPC handler
// and reference-repository health check before CAN-5135 routed their remote
// reads through `worker.git.remote.get`. Real data root, workspace records,
// Git checkouts, bare origins and repository shadows; only IPC registration
// is mocked. Results are recorded as JSON text, so key order is pinned too.
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import {
  type PathLike,
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import type * as FsPromises from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { access, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import {
  BrowserWindow as ElectronBrowserWindow,
  ipcMain as electronIpcMain,
  type IpcMainInvokeEvent,
  type WebContents,
} from 'electron';
import {
  CANOPY_IN_PROCESS_WORKER_TARGET_ID,
  type CanopyCallerDescriptor,
  type WorkerGitRemoteGetResult,
} from '@canopy/protocol/canopy-core';
import { DaemonCloneJobRegistry } from '@canopy/core-runtime/node/clone-jobs/registry';
import {
  CORE_MUTATION_FENCE_INSTRUCTION_DEFINITIONS,
  CORE_MUTATION_FENCE_STREAM_DEFINITIONS,
  CORE_TRANSPORT_INSTRUCTION_DEFINITIONS,
  type CoreMutationFencePublishParams,
} from '@canopy/protocol/canopy-core';
import {
  SCOPES,
  seedFilesystemRecords,
  worktreeHome,
} from '../../../../core-daemon/src/__tests__/filesystem-fixtures';
import { WorktreePruneRequired } from '../canopy-runtime/worktree-prune-required';
import {
  runCloneJobInDaemon,
  resetDaemonCloneJobsForTests,
} from '../lib/daemon-clone-jobs-route';
import {
  createCanopyOwnerProof,
  createCanopyDesktopPeerProof,
} from '@canopy/core-transport';
import { connectCanopyClient } from '@canopy/core-client/node';
import {
  deriveLocalAuthorityIdentity,
  hostLocalAuthorityObservation,
  hostPlatformOperatingSystem,
} from '@canopy/core-platform';
import {
  IPC_CHANNELS,
  type WorkspaceReferenceRepoStatusEvent,
} from '@canopy/desktop-shared/types';
import { readErrorClassification } from '@canopy/protocol/app-errors';
import { CanopyOperationError } from '@canopy/core-runtime/runtime/errors';

const mockHandlers = new Map<
  string,
  (event: unknown, request: unknown) => Promise<unknown>
>();
// Pass-through, so a test can hold a destination reservation (exclusive mkdir).
let mockMkdir: ((path: PathLike) => Promise<unknown>) | undefined;
// Pass-through, so a test can stall a folder check (a dead network mount).
let mockStat: ((path: PathLike) => Promise<unknown>) | undefined;
jest.mock('node:fs/promises', () => {
  const actual = jest.requireActual<typeof FsPromises>('node:fs/promises');
  const mkdir = (...args: Parameters<typeof actual.mkdir>): Promise<unknown> =>
    mockMkdir && args.length === 1 ? mockMkdir(args[0]) : actual.mkdir(...args);
  const stat = (...args: Parameters<typeof actual.stat>): Promise<unknown> =>
    mockStat && args.length === 1 ? mockStat(args[0]) : actual.stat(...args);
  return { ...actual, mkdir, stat };
});
jest.mock('../ipc/register', () => ({
  registerIpcHandler: (
    channel: string,
    handler: (event: unknown, request: unknown) => Promise<unknown>,
  ): void => {
    mockHandlers.set(channel, handler);
  },
}));

import { registerRepoHandlers } from '../ipc/repos';
import * as localRepositoryAccess from '../canopy-runtime/electron-daemon-access';
import * as localRepositoryHealth from '../canopy-runtime/electron-daemon-health';
import * as localRepositoryConnection from '../canopy-runtime/electron-daemon-connection';
import * as localRepositoryRoute from '../lib/daemon-local-repository-route';
import * as localRepositoryPlatform from '@canopy/core-platform';
import * as localRepositoryClient from '@canopy/core-client';
import * as repoSelectionDialog from '../lib/dialog-window';
import * as repoSelectionInProcessGit from '../lib/git';
import * as repoSelectionBridge from '../remote-control/host/bridge-window';
import { GitRepositoryReadError } from '@canopy/core-runtime/node/git';
import {
  GIT_DIRECTORY_ENTRY_FAILURE,
  isHostAbsolute,
} from '@canopy/core-platform/git-read/host';
import { createDaemonLocalRepositoryModule } from '@canopy/core-runtime/node/workspace/local-repositories';
import { retryDesktopDaemonFilesConnection } from '../canopy-runtime/electron-daemon-files-access';
import { waitForElectronDaemonRetryLease } from '../canopy-runtime/electron-daemon-retry-lease';
import { leaseElectronW5RecordPort } from '../canopy-runtime/electron-w5-record-port';
import {
  ELECTRON_DAEMON_DEFINITIONS,
  type ElectronDaemonClient,
} from '../canopy-runtime/electron-daemon-host';
import { startCanopyDaemon } from '../../../../core-daemon/src/daemon';
import {
  createDaemonGitWriteRoute,
  type DaemonGitWriteClient,
} from '../canopy-runtime/daemon-git-write-route';
import { installDaemonCheckoutWriteRoute } from '../canopy-runtime/daemon-checkout-write-route';
import { REMOTE_DEVICE_PRINCIPAL_PREFIX } from '../canopy-runtime/desktop-ipc-caller';
import { createElectronDaemonCallerLifetime } from '../canopy-runtime/electron-daemon-caller-lifetime';
import { LOCAL_DESKTOP_AUTHORITY_ID } from '../canopy-runtime/desktop-runtime-identity';
import type * as RecoveryDaemonOwner from '../canopy-runtime/electron-daemon-owner';
import type * as RecoveryDesktopW5 from '../canopy-runtime/desktop-w5-recovery';
import type * as RecoveryW5Controller from '../canopy-runtime/w5-recovery-controller';
import type * as RecoveryProtocolCanopyCore from '@canopy/protocol/canopy-core';
import { getRepoSlugForIpc } from '../canopy-runtime/github-pull-request-dispatch';
import { __resetRepoSlugCacheForTests } from '../lib/github-pr-listing';
import type { DaemonGitRoute } from '../canopy-runtime/daemon-git-route';
import type { GitReadRouteRequest } from '../canopy-runtime/worker-git-dispatch';
import { getResolvedGitExecutableForSpawn } from '../lib/git-executable';
import {
  createCoreWorkspaceReferenceRepoModule,
  createReferenceRepoProbePorts,
  inspectReferenceRepo,
} from '@canopy/core-runtime/node/workspace/reference-repo-module';
import { GitRepositoryReadError as DaemonGitReadError } from '@canopy/core-runtime/node/git/repository-reads';
import { createGitReadHost } from '@canopy/core-platform/git-read/host';
import { createGitWriteHost } from '@canopy/core-platform/git-write/host';
import {
  createRecordedWorkerGitHosts,
  createRepoShadowManager,
  createWorkerGitRepoShadowHandlers,
  type GitRepositoryReader,
} from '@canopy/core-runtime/node/git';
import { createLocalProjectFactsReader } from '../remote-control/client/local-project-facts';
import { registerPairedComputerIpc } from '../remote-control/electron-remote-control';
import {
  DAEMON_REPO_SHADOW_PLATFORMS,
  refreshReferenceRepoInDaemon,
  requestRefresh,
  startReferenceRepoStatusEvents,
  syncTrackedWorkspaces,
} from '../lib/workspace-reference-repo';
import { readWorkspaceSettingsData } from '../lib/workspace-source';
import {
  desktopWorkspaceConfigNormalizer,
  readWorkspaceConfig,
} from '../lib/workspace-persistence';
import {
  findExistingProjectConfigFile,
  getProjectConfigFileCandidates,
  readCanopyJson,
} from '../lib/canopy-json';
import {
  createRuntimeProfileGraph,
  type CanopyDispatcher,
  type RuntimeProfileGraph,
} from '@canopy/core-runtime';
import type { SendableBrowserWindow } from '../lib/window-send';
import * as prWriteRoute from '../lib/daemon-pull-request-write-route';
import { registerDesktopDaemonPullRequestWriteRoute } from '../canopy-runtime/electron-daemon-pull-request-write-access';
import { routePullRequestLifecycleWritesToDaemon } from '../canopy-runtime/core-pull-request-route-adapter';
import {
  createDesktopRuntime,
  type DesktopCanopyDispatcher,
} from '../canopy-runtime/desktop-runtime';

jest.setTimeout(120_000);

let dir: string;
let dataDir: string;
let originalDataDir: string | undefined;

function git(cwd: string, args: string[]): string {
  return execFileSync('git', ['-C', cwd, ...args], {
    stdio: 'pipe',
    encoding: 'utf8',
  }).trim();
}

function writeJson(path: string, value: unknown): void {
  mkdirSync(join(path, '..'), { recursive: true });
  writeFileSync(path, JSON.stringify(value, null, 2));
}

function workspaceDir(id: string): string {
  return join(dataDir, 'workspaces', id);
}

function initRepo(path: string): void {
  mkdirSync(path, { recursive: true });
  git(path, ['init', '-q', '-b', 'main']);
  git(path, ['config', 'user.email', 'golden@example.com']);
  git(path, ['config', 'user.name', 'Golden']);
  writeFileSync(join(path, 'README.md'), 'readme\n');
  git(path, ['add', '.']);
  git(path, ['commit', '-q', '-m', 'initial']);
}

/** A clone of a fresh bare origin whose HEAD names main. */
function cloneWithOrigin(name: string): string {
  const seed = join(dir, 'seeds', name);
  initRepo(seed);
  const origin = join(dir, 'origins', `${name}.git`);
  mkdirSync(join(origin, '..'), { recursive: true });
  execFileSync('git', ['clone', '-q', '--bare', seed, origin], {
    stdio: 'pipe',
  });
  const clone = join(dir, 'clones', name);
  mkdirSync(join(clone, '..'), { recursive: true });
  execFileSync('git', ['clone', '-q', origin, clone], { stdio: 'pipe' });
  return clone;
}

function localRepo(name: string): string {
  const path = join(dir, 'clones', name);
  initRepo(path);
  return path;
}

function workspaceEntry(id: string, type: string, order: number): object {
  return { id, name: id, type, color: '#38BDF8', collapsed: false, order };
}

function addWorkspace(id: string, config: Record<string, unknown>): void {
  writeJson(join(workspaceDir(id), 'workspace.json'), {
    version: 1,
    repos: [],
    ...config,
  });
}

// Single-repo workspaces, named for the repository each one records.
const SINGLE = 'single-ws';
const SINGLE_NO_ORIGIN = 'single-no-origin-ws';
const SINGLE_EMPTY_URL = 'single-empty-url-ws';
const SINGLE_BLANK_URL = 'single-blank-url-ws';
const SINGLE_NO_URL = 'single-no-url-ws';
const SINGLE_BROKEN = 'single-broken-ws';
const SINGLE_PLAIN_DIR = 'single-plain-dir-ws';
const SINGLE_MISSING = 'single-missing-ws';
const SINGLE_WITH_SOURCE = 'single-with-source-ws';
// Multi-repo workspaces with a source repository and members.
const MULTI = 'multi-ws';
const MULTI_LOCAL = 'multi-local-ws';
const MULTI_OFFLINE = 'multi-offline-ws';
const MULTI_WORKTREE = 'multi-worktree-ws';
const MULTI_EMPTY_URL = 'multi-empty-url-ws';
const MULTI_BLANK_URL = 'multi-blank-url-ws';
const MULTI_NO_URL = 'multi-no-url-ws';
const MULTI_BROKEN = 'multi-broken-ws';
const MULTI_PLAIN_DIR = 'multi-plain-dir-ws';
const MULTI_MISSING = 'multi-missing-ws';
const MULTI_NO_SOURCE = 'multi-no-source-ws';
const MULTI_FILE_URL = 'multi-file-url-ws';
const NETWORK_URL =
  'https://x-access-token:secret@example.invalid/org/network.git';
const COWORK = 'cowork-ws';
// Twin projects of one repository, one of them temporary (repo:link-remote).
const LINK_KEPT = 'link-kept-ws';
const LINK_TEMPORARY = 'link-temporary-ws';

const repos: Record<string, string> = {};
let configsBefore: Record<string, string> = {};

/** Every recorded repository's `.git/config`, keyed by repository name. */
function repositoryConfigs(): Record<string, string> {
  return Object.fromEntries(
    Object.entries(repos).flatMap(([name, path]): [string, string][] => {
      try {
        return [[name, readFileSync(join(path, '.git', 'config'), 'utf8')]];
      } catch {
        return [];
      }
    }),
  );
}

beforeAll(() => {
  dir = realpathSync(mkdtempSync(join(tmpdir(), 'git-remote-golden-')));
  dataDir = join(dir, 'data');
  originalDataDir = process.env.CANOPY_DATA_DIR;
  process.env.CANOPY_DATA_DIR = dataDir;

  repos.single = cloneWithOrigin('single');
  mkdirSync(join(repos.single, 'sub'));
  repos.noOrigin = localRepo('no-origin');
  // Older Git (2.37) prints an empty URL; newer Git (2.55) reads it as
  // resetting the URL list and prints the remote's name. See 'an empty origin
  // URL' below.
  repos.emptyUrl = localRepo('empty-url');
  git(repos.emptyUrl, ['config', 'remote.origin.url', '']);
  // Every Git prints this URL, and it reads back empty once trimmed.
  repos.blankUrl = localRepo('blank-url');
  git(repos.blankUrl, ['config', 'remote.origin.url', ' ']);
  // An origin section without a URL: Git prints the remote's name.
  repos.noUrl = localRepo('no-url');
  git(repos.noUrl, [
    'config',
    'remote.origin.fetch',
    '+refs/heads/*:refs/remotes/origin/*',
  ]);
  // Every remote read fails while the directory stays a repository.
  repos.broken = cloneWithOrigin('broken');
  git(repos.broken, ['config', 'remote.origin.mirror', 'notabool']);
  repos.plainDir = join(dir, 'plain', 'not-a-repo');
  mkdirSync(repos.plainDir, { recursive: true });
  repos.missing = join(dir, 'missing', 'gone');
  repos.source = cloneWithOrigin('source');
  repos.member = cloneWithOrigin('member');
  repos.memberLocal = localRepo('member-local');
  repos.local = localRepo('local-source');
  repos.offline = cloneWithOrigin('offline');
  git(repos.offline, [
    'remote',
    'set-url',
    'origin',
    join(dir, 'origins', 'missing.git'),
  ]);
  // A source recorded as a linked worktree resolves to its main checkout.
  repos.worktreeMain = cloneWithOrigin('worktree-main');
  repos.linked = join(dir, 'linked', 'feature');
  git(repos.worktreeMain, [
    'worktree',
    'add',
    '-q',
    '-b',
    'feature',
    repos.linked,
  ]);
  repos.untracked = cloneWithOrigin('untracked');
  repos.untrackedLocal = localRepo('untracked-local');
  repos.untrackedPlain = join(dir, 'plain', 'untracked');
  mkdirSync(repos.untrackedPlain, { recursive: true });
  repos.sideSource = cloneWithOrigin('side-source');
  // Every other origin above is a plain path; this one is a `file://` URL.
  repos.fileUrl = cloneWithOrigin('file-url');
  git(repos.fileUrl, [
    'remote',
    'set-url',
    'origin',
    `file://${join(dir, 'origins', 'file-url.git')}`,
  ]);
  // A network origin whose userinfo carries a token; only Git's local
  // configuration is read, never the network.
  repos.network = localRepo('network');
  git(repos.network, ['remote', 'add', 'origin', NETWORK_URL]);

  writeJson(join(dataDir, 'workspaces', 'index.json'), {
    version: 1,
    workspaces: [
      ...[
        SINGLE,
        SINGLE_NO_ORIGIN,
        SINGLE_EMPTY_URL,
        SINGLE_BLANK_URL,
        SINGLE_NO_URL,
        SINGLE_BROKEN,
        SINGLE_PLAIN_DIR,
        SINGLE_MISSING,
        SINGLE_WITH_SOURCE,
      ].map((id, order) => workspaceEntry(id, 'single-repo', order)),
      ...[
        MULTI,
        MULTI_LOCAL,
        MULTI_OFFLINE,
        MULTI_WORKTREE,
        MULTI_EMPTY_URL,
        MULTI_BLANK_URL,
        MULTI_NO_URL,
        MULTI_BROKEN,
        MULTI_PLAIN_DIR,
        MULTI_MISSING,
        MULTI_NO_SOURCE,
      ].map((id, order) => workspaceEntry(id, 'multi-repo', 20 + order)),
      workspaceEntry(COWORK, 'cowork', 40),
      workspaceEntry(MULTI_FILE_URL, 'multi-repo', 41),
      workspaceEntry(LINK_KEPT, 'multi-repo', 42),
      workspaceEntry(LINK_TEMPORARY, 'multi-repo', 43),
    ],
  });
  for (const [id, repo] of [
    [SINGLE, repos.single],
    [SINGLE_NO_ORIGIN, repos.noOrigin],
    [SINGLE_EMPTY_URL, repos.emptyUrl],
    [SINGLE_BLANK_URL, repos.blankUrl],
    [SINGLE_NO_URL, repos.noUrl],
    [SINGLE_BROKEN, repos.broken],
    [SINGLE_PLAIN_DIR, repos.plainDir],
    [SINGLE_MISSING, repos.missing],
  ] as const)
    addWorkspace(id, { type: 'single-repo', repoPath: repo });
  // A single-repo record that also carries a source path.
  addWorkspace(SINGLE_WITH_SOURCE, {
    type: 'single-repo',
    repoPath: repos.single,
    sourceRepoPath: repos.sideSource,
  });
  addWorkspace(MULTI, {
    type: 'multi-repo',
    sourceRepoPath: repos.source,
    repos: [
      { id: 'member', name: 'member', repoPath: repos.member },
      { id: 'member-local', name: 'member-local', repoPath: repos.memberLocal },
    ],
  });
  for (const [id, repo] of [
    [MULTI_LOCAL, repos.local],
    [MULTI_OFFLINE, repos.offline],
    [MULTI_WORKTREE, repos.linked],
    [MULTI_EMPTY_URL, repos.emptyUrl],
    [MULTI_BLANK_URL, repos.blankUrl],
    [MULTI_NO_URL, repos.noUrl],
    [MULTI_BROKEN, repos.broken],
    [MULTI_PLAIN_DIR, repos.plainDir],
    [MULTI_MISSING, repos.missing],
  ] as const)
    addWorkspace(id, { type: 'multi-repo', sourceRepoPath: repo });
  addWorkspace(MULTI_NO_SOURCE, {
    type: 'multi-repo',
    repos: [{ id: 'member', name: 'member', repoPath: repos.member }],
  });
  addWorkspace(COWORK, { type: 'cowork' });
  addWorkspace(MULTI_FILE_URL, {
    type: 'multi-repo',
    sourceRepoPath: repos.fileUrl,
    repos: [{ id: 'network', name: 'network', repoPath: repos.network }],
  });
  repos.linkTwin = localRepo('link-twin');
  addWorkspace(LINK_KEPT, {
    type: 'multi-repo',
    sourceRepoPath: repos.linkTwin,
  });
  addWorkspace(LINK_TEMPORARY, {
    type: 'multi-repo',
    sourceRepoPath: repos.linkTwin,
    temporary: true,
  });

  configsBefore = repositoryConfigs();
  registerHandlers();
});

// The grants every desktop IPC caller carries (desktop-ipc-caller.ts).
const desktopCaller: CanopyCallerDescriptor = {
  principalId: 'local-desktop-user',
  clientInstanceId: 'electron-web-contents:1',
  authorityId: 'local-desktop',
  interfaceKind: 'desktop',
  grants: [
    'worker.filesystem.read',
    'core.workspace.read',
    'core.chat.read',
    'core.chat.write',
    'core.worktree.read',
  ],
};

let runtime: DesktopCanopyDispatcher;
// A test's caller in place of this computer's window, such as a paired device.
let callerOverride: CanopyCallerDescriptor | undefined;

function registerHandlers(): void {
  runtime = createDesktopRuntime();
  registerRepoHandlers({
    dispatcher: runtime,
    resolveCaller: (): CanopyCallerDescriptor =>
      callerOverride ?? desktopCaller,
  });
}

afterAll(async () => {
  await shadowHandlers?.stop();
  await runtime.shutdown();
  if (originalDataDir === undefined) delete process.env.CANOPY_DATA_DIR;
  else process.env.CANOPY_DATA_DIR = originalDataDir;
  rmSync(dir, { recursive: true, force: true });
});

const ISO = /\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z/g;

function scrub(value: string): string {
  return value
    .split(dir)
    .join('<root>')
    .replace(ISO, '<time>')
    .replace(/repo-shadows([/\\])[0-9a-f]{16}/g, 'repo-shadows$1<key>')
    .replace(/spawn \S+ ENOENT/g, 'spawn <git> ENOENT')
    .replace(/Command failed: \S+ /g, 'Command failed: <git> ');
}

// Child-process errors come from another Jest realm, so read their fields
// instead of relying on `instanceof Error`.
function describeError(error: unknown): Record<string, unknown> {
  if (typeof error !== 'object' || error === null)
    return { thrown: String(error) };
  const code: unknown = Reflect.get(error, 'code');
  return {
    name: String(Reflect.get(error, 'name')),
    message: scrub(String(Reflect.get(error, 'message'))),
    ...(typeof code === 'string' || typeof code === 'number' ? { code } : {}),
  };
}

type Outcome = { json: string } | { error: Record<string, unknown> };

async function settle(work: () => Promise<unknown>): Promise<Outcome> {
  try {
    return { json: scrub(JSON.stringify(await work()) ?? 'undefined') };
  } catch (error) {
    return { error: describeError(error) };
  }
}

function remoteUrl(request: unknown): Promise<Outcome> {
  const handler = mockHandlers.get(IPC_CHANNELS.repoGetRemoteUrl);
  if (!handler) throw new Error('repo:get-remote-url was not registered');
  const event: Partial<IpcMainInvokeEvent> = {};
  return settle(() => handler(event, request));
}

/*
 * CAN-9912: the shadow sync is the daemon's. The health check sends
 * worker.git.checkout.repoShadow.ensure on main's session; here that session
 * dispatches to the daemon's real handlers over the same records and Git.
 */
let shadowHandlers:
  | {
      readonly handlers: ReturnType<typeof createWorkerGitRepoShadowHandlers>;
      readonly hosts: ReturnType<typeof createRecordedWorkerGitHosts>;
      readonly stop: () => Promise<void>;
    }
  | undefined;

async function daemonShadowHandlers(): Promise<
  ReturnType<typeof createWorkerGitRepoShadowHandlers>
> {
  if (shadowHandlers) return shadowHandlers.handlers;
  const os = localRepositoryPlatform.hostPlatformOperatingSystem();
  const environment: Record<string, string> = {};
  for (const [key, value] of Object.entries(process.env))
    if (typeof value === 'string') environment[key] = value;
  const reads = createGitReadHost({ os, environment, probeDirectory: dir });
  const executable = await getResolvedGitExecutableForSpawn();
  const saved = (): Promise<string> => Promise.resolve(executable);
  const reader: GitRepositoryReader = {
    read: (read, cwd, invocation) =>
      reads.repository.readRepository({
        read,
        cwd,
        ...invocation,
        readSavedExecutablePath: saved,
      }),
    selectExecutable: (request) =>
      reads.repository.selectExecutable({
        ...request,
        readSavedExecutablePath: saved,
      }),
  };
  const writes = createGitWriteHost({
    os,
    environment,
    selectExecutable: (signal) => reads.selectWriteExecutable(saved, signal),
  });
  const hosts = createRecordedWorkerGitHosts({
    dataRoot: dataDir,
    authorityId: 'daemon-auth',
    recordsTargetId: CANOPY_IN_PROCESS_WORKER_TARGET_ID,
    os,
    arch: process.arch,
    git: reader,
    writes: writes.port,
    // As core-daemon composes it: the manager is the daemon's alone.
    repoShadowManager: createRepoShadowManager,
  });
  const handlers = createWorkerGitRepoShadowHandlers(hosts.repoShadow);
  shadowHandlers = {
    handlers,
    hosts,
    stop: async (): Promise<void> => {
      const signal = new AbortController().signal;
      await writes.stop(signal);
      await reads.stop(signal);
    },
  };
  return handlers;
}

/*
 * CAN-9912: the health probe is the daemon owner's. Its remote facts come
 * from the daemon's recorded remote host and its shadow sync is the daemon's
 * own dispatch of the health ensure; here that dispatch reaches the real
 * shadow handlers over the same records and Git.
 */
const shadowEnsures: unknown[] = [];

/** The main checkout of a configured path, as core-daemon's Git names it. */
function referenceRoot(configured: string): Promise<string> {
  return Promise.resolve().then(() => {
    const common = git(configured, ['rev-parse', '--git-common-dir']);
    return join(
      common.startsWith('/') ? common : join(configured, common),
      '..',
    );
  });
}

async function probePorts(): Promise<
  ReturnType<typeof createReferenceRepoProbePorts>
> {
  const handlers = await daemonShadowHandlers();
  const { hosts } = shadowHandlers ?? {};
  if (!hosts) throw new Error('no recorded hosts');
  return createReferenceRepoProbePorts({
    authorityId: 'daemon-auth',
    remote: hosts.remote,
    referenceRoot: (configured) =>
      referenceRoot(configured).catch(() => configured),
    dispatcher: () => ({
      instruction: (
        name: string,
        params: never,
        options: { readonly caller: CanopyCallerDescriptor },
      ) => {
        if (name !== 'worker.git.checkout.repoShadow.ensure')
          return Promise.reject(new Error(`unexpected ${name}`));
        shadowEnsures.push(params);
        return Promise.resolve(
          handlers[name](params, {
            requestId: 'golden',
            caller: options.caller,
            metadata: {},
            signal: new AbortController().signal,
          }),
        );
      },
    }),
  });
}

async function health(workspaceId: string): Promise<Outcome> {
  const ports = await probePorts();
  return settle(() => inspectReferenceRepo(ports, workspaceId));
}

describe('repo:get-remote-url', () => {
  it('reads the origin of recorded workspace repositories', async () => {
    for (const [label, repoPath] of [
      ['single-repo repository', repos.single],
      ['multi-repo source repository', repos.source],
      ['multi-repo member', repos.member],
      ['multi-repo member without origin', repos.memberLocal],
      ['repository without origin', repos.noOrigin],
      ['blank origin URL', repos.blankUrl],
      ['origin without a URL', repos.noUrl],
      ['unreadable remote configuration', repos.broken],
      ['directory that is not a repository', repos.plainDir],
      ['missing directory', repos.missing],
      ['unreachable origin', repos.offline],
      ['source recorded as a linked worktree', repos.linked],
    ])
      expect(await remoteUrl({ repoPath })).toMatchSnapshot(label);
  });

  it('trims the requested path before reading it', async () => {
    expect(
      await remoteUrl({ repoPath: `  ${repos.single}\n` }),
    ).toMatchSnapshot();
  });

  it('reads paths no workspace records directly', async () => {
    for (const [label, repoPath] of [
      ['untracked repository', repos.untracked],
      ['untracked repository without origin', repos.untrackedLocal],
      ['untracked directory', repos.untrackedPlain],
      ['untracked missing directory', join(dir, 'missing', 'untracked')],
      ['subdirectory of a recorded repository', join(repos.single, 'sub')],
      ['recorded repository with a trailing separator', `${repos.single}/`],
      ['main checkout of a recorded linked worktree', repos.worktreeMain],
    ])
      expect(await remoteUrl({ repoPath })).toMatchSnapshot(label);
  });

  it('keeps request validation messages', async () => {
    for (const request of [
      { repoPath: '' },
      { repoPath: '   ' },
      { repoPath: 'relative/repo' },
      { repoPath: 42 },
      {},
      undefined,
    ])
      expect(await remoteUrl(request)).toMatchSnapshot(
        JSON.stringify(request) ?? 'undefined',
      );
  });
});

// CAN-9912: repo:link-remote applies workspace:attach-origin's remote URL
// check, so a transport-helper (`<scheme>::`) or option-like URL never
// reaches Git, while an ordinary https or scp-style URL still links.
describe('repo:link-remote', () => {
  function linkRemote(request: unknown): Promise<Outcome> {
    const handler = mockHandlers.get(IPC_CHANNELS.repoLinkRemote);
    if (!handler) throw new Error('repo:link-remote was not registered');
    const event: Partial<IpcMainInvokeEvent> = {};
    return settle(() => handler(event, request));
  }

  it('refuses transport-helper and option-like URLs before Git runs', async () => {
    const repoPath = localRepo('link-refused');
    const handler = mockHandlers.get(IPC_CHANNELS.repoLinkRemote);
    if (!handler) throw new Error('repo:link-remote was not registered');
    const readOrigin = jest.spyOn(repoSelectionInProcessGit, 'getRemoteUrl');
    const link = jest.spyOn(repoSelectionInProcessGit, 'addRemoteAndSync');
    try {
      for (const remoteUrl of [
        'ext::sh -c touch% /tmp/pwned',
        'EXT::sh -c id',
        'fd::17',
        'myhelper::https://example.invalid/acme/app.git',
        '--upload-pack=touch /tmp/pwned',
        '-oProxyCommand=id',
        '  ext::sh -c id  ',
      ]) {
        const refusal: unknown = await handler(
          {},
          { repoPath, remoteUrl },
        ).then(
          () => undefined,
          (error: unknown) => error,
        );
        expect(describeError(refusal)).toEqual({
          name: 'Error',
          message: 'Invalid remote URL.',
        });
        // An input refusal, never presented as an unexpected failure.
        expect(readErrorClassification(refusal)?.code).toBe(
          'input.not_accepted',
        );
      }
      expect(readOrigin).not.toHaveBeenCalled();
      expect(link).not.toHaveBeenCalled();
    } finally {
      readOrigin.mockRestore();
      link.mockRestore();
    }
    expect(git(repoPath, ['remote'])).toBe('');
  });

  it('still links https and scp-style URLs', async () => {
    const origin = join(dir, 'origins', 'link-allowed.git');
    initRepo(join(dir, 'seeds', 'link-allowed'));
    execFileSync(
      'git',
      ['clone', '-q', '--bare', join(dir, 'seeds', 'link-allowed'), origin],
      { stdio: 'pipe' },
    );
    for (const [name, remoteUrl] of [
      ['link-https', 'https://example.invalid/acme/app.git'],
      ['link-scp', 'git@example.invalid:acme/app.git'],
    ]) {
      const repoPath = localRepo(name);
      // Resolve the URL to the local bare origin so no network is used.
      git(repoPath, ['config', `url.${origin}.insteadOf`, remoteUrl]);
      expect(await linkRemote({ repoPath, remoteUrl })).toEqual({
        json: 'undefined',
      });
      expect(git(repoPath, ['config', 'remote.origin.url'])).toBe(remoteUrl);
    }
  });

  // CAN-9912: a window's link of a recorded project's reference repository
  // runs as worker.git.remote.attach on core-daemon, named by workspace id
  // only. Every other request links in process as before. The installed
  // route stands in for the daemon route, whose own dispatch the
  // addRemoteAndSync equivalence golden covers.
  describe('daemon route', () => {
    type CheckoutWriteRoute = Parameters<
      typeof installDaemonCheckoutWriteRoute
    >[0];
    type AttachRemote = CheckoutWriteRoute['attachRemote'];
    const REMOTE = 'https://example.invalid/acme/app.git';
    // The window desktopCaller names (electron-web-contents:1).
    const windowSender = {
      sender: {
        id: 1,
        isDestroyed: (): boolean => false,
        on: (): void => undefined,
        removeListener: (): void => undefined,
      },
    };
    let attachCalls: Parameters<AttachRemote>[];
    let answer: () => Promise<void>;
    let uninstall: () => void;
    let readOrigin: jest.SpyInstance;
    let linkInProcess: jest.SpyInstance;

    beforeEach(() => {
      attachCalls = [];
      answer = (): Promise<void> => Promise.resolve();
      const unexpected = (): Promise<never> =>
        Promise.reject(new Error('unexpected checkout write'));
      uninstall = installDaemonCheckoutWriteRoute({
        revertCheckoutFile: unexpected,
        cancelGitAction: unexpected,
        restoreCheckoutSnapshot: unexpected,
        persistCheckoutTurnRef: unexpected,
        resetCheckout: unexpected,
        cleanCheckout: unexpected,
        restoreCheckoutPaths: unexpected,
        removeCheckoutPaths: unexpected,
        applyCheckoutPatch: unexpected,
        attachRemote: (...args) => {
          attachCalls.push(args);
          return answer();
        },
      });
      // The in-process path is observed, never run against the fixtures.
      readOrigin = jest
        .spyOn(repoSelectionInProcessGit, 'getRemoteUrl')
        .mockResolvedValue(null);
      linkInProcess = jest
        .spyOn(repoSelectionInProcessGit, 'addRemoteAndSync')
        .mockResolvedValue(undefined);
    });

    afterEach(() => {
      uninstall();
      readOrigin.mockRestore();
      linkInProcess.mockRestore();
      callerOverride = undefined;
    });

    function link(request: object): Promise<unknown> {
      const handler = mockHandlers.get(IPC_CHANNELS.repoLinkRemote);
      if (!handler) throw new Error('repo:link-remote was not registered');
      return handler(windowSender, { remoteUrl: REMOTE, ...request });
    }

    function expectRouted(workspaceId: string): void {
      expect(attachCalls).toHaveLength(1);
      const [caller, request, params] = attachCalls[0];
      expect(caller.principalId).toBe(desktopCaller.principalId);
      expect(request).toEqual(windowSender);
      // The daemon resolves the repository; no path crosses.
      expect(params).toEqual({ scope: { workspaceId }, remoteUrl: REMOTE });
      expect(readOrigin).not.toHaveBeenCalled();
      expect(linkInProcess).not.toHaveBeenCalled();
    }

    function expectInProcess(repoPath: string): void {
      expect(attachCalls).toHaveLength(0);
      expect(linkInProcess).toHaveBeenCalledTimes(1);
      expect(linkInProcess).toHaveBeenCalledWith(repoPath, REMOTE);
    }

    it("routes a single-repo project's repository by workspace id", async () => {
      await link({
        repoPath: ` ${repos.noOrigin} `,
        workspaceId: SINGLE_NO_ORIGIN,
      });
      expectRouted(SINGLE_NO_ORIGIN);
    });

    it("routes a multi-repo project's source repository by workspace id", async () => {
      await link({ repoPath: repos.local, workspaceId: MULTI_LOCAL });
      expectRouted(MULTI_LOCAL);
    });

    it('routes the repository named through a symbolic link or junction', async () => {
      const alias = join(dir, 'aliases', 'local-source');
      mkdirSync(join(alias, '..'), { recursive: true });
      // A junction needs no privilege on Windows; POSIX ignores the type.
      symlinkSync(repos.local, alias, 'junction');
      await link({ repoPath: alias, workspaceId: MULTI_LOCAL });
      expectRouted(MULTI_LOCAL);
    });

    it('links a parent hop through a symbolic link by where it leads, in process', async () => {
      // Lexically `<clones>/hop/../local-source` is the project's source
      // repository; on disk it is another directory.
      const elsewhere = join(dir, 'elsewhere', 'nested');
      mkdirSync(elsewhere, { recursive: true });
      mkdirSync(join(dir, 'elsewhere', 'local-source'));
      symlinkSync(elsewhere, join(repos.local, '..', 'hop'), 'junction');
      const hop = `${join(repos.local, '..', 'hop')}/../local-source`;
      await link({ repoPath: hop, workspaceId: MULTI_LOCAL });
      // Windows folds `hop\..` before it follows the junction, as the
      // daemon's resolve does, so there the hop names the repository.
      if (process.platform === 'win32') expectRouted(MULTI_LOCAL);
      else expectInProcess(hop);
    });

    it('links a recorded repository that does not resolve in process', async () => {
      // The same text on both sides matches nothing unless it exists.
      await link({ repoPath: repos.missing, workspaceId: SINGLE_MISSING });
      expectInProcess(repos.missing);
    });

    it('links the path a single-repo project does not write in process', async () => {
      // This record also carries a source path; the daemon writes repoPath.
      await link({ repoPath: repos.single, workspaceId: SINGLE_WITH_SOURCE });
      expectRouted(SINGLE_WITH_SOURCE);
      attachCalls = [];
      await link({
        repoPath: repos.sideSource,
        workspaceId: SINGLE_WITH_SOURCE,
      });
      expectInProcess(repos.sideSource);
    });

    it('links a project recorded at a linked checkout in process', async () => {
      for (const repoPath of [repos.linked, repos.worktreeMain]) {
        attachCalls = [];
        linkInProcess.mockClear();
        await link({ repoPath, workspaceId: MULTI_WORKTREE });
        expectInProcess(repoPath);
      }
    });

    it("links a path that is not the project's repository in process", async () => {
      await link({ repoPath: repos.untrackedLocal, workspaceId: MULTI_LOCAL });
      expectInProcess(repos.untrackedLocal);
    });

    it('links in process without a recorded project', async () => {
      for (const workspaceId of [
        undefined,
        'link-unknown-ws',
        '../escape',
        repos.local,
      ]) {
        attachCalls = [];
        linkInProcess.mockClear();
        await link({
          repoPath: repos.local,
          ...(workspaceId === undefined ? {} : { workspaceId }),
        });
        expectInProcess(repos.local);
      }
      // A project without a repository of its own.
      linkInProcess.mockClear();
      await link({ repoPath: repos.local, workspaceId: COWORK });
      expectInProcess(repos.local);
    });

    it('links a temporary project in process', async () => {
      // Its twin, recorded the same way, routes, so the temporary record
      // is read and refused rather than missing.
      await link({ repoPath: repos.linkTwin, workspaceId: LINK_KEPT });
      expectRouted(LINK_KEPT);
      attachCalls = [];
      await link({ repoPath: repos.linkTwin, workspaceId: LINK_TEMPORARY });
      expectInProcess(repos.linkTwin);
    });

    it("links a paired device's request in process, as before", async () => {
      callerOverride = {
        ...desktopCaller,
        principalId: `${REMOTE_DEVICE_PRINCIPAL_PREFIX}controller-1`,
      };
      await link({ repoPath: repos.local, workspaceId: MULTI_LOCAL });
      expectInProcess(repos.local);
    });

    it('surfaces a daemon refusal without linking in process', async () => {
      const refusal = new CanopyOperationError({
        kind: 'unavailable',
        message: "Couldn't link this repository here.",
        retry: { kind: 'never' },
      });
      answer = (): Promise<void> => Promise.reject(refusal);
      await expect(
        link({ repoPath: repos.local, workspaceId: MULTI_LOCAL }),
      ).rejects.toBe(refusal);
      expect(attachCalls).toHaveLength(1);
      expect(readOrigin).not.toHaveBeenCalled();
      expect(linkInProcess).not.toHaveBeenCalled();
    });

    it("words the daemon's existing-origin refusal as the in-process path does", async () => {
      answer = (): Promise<void> =>
        Promise.reject(
          new CanopyOperationError({
            kind: 'failed_precondition',
            code: 'worker.git.checkoutWrite.remoteAlreadyExists',
            message: 'Repository already has an origin remote.',
            retry: { kind: 'never' },
          }),
        );
      const refusal: unknown = await link({
        repoPath: repos.local,
        workspaceId: MULTI_LOCAL,
      }).then(
        () => undefined,
        (error: unknown) => error,
      );
      expect(describeError(refusal)).toEqual({
        name: 'Error',
        message: 'Repository already has an origin remote',
      });
      expect(linkInProcess).not.toHaveBeenCalled();
    });

    it('sends the scope to the daemon on the real route, never the in-process lookup or link', async () => {
      uninstall();
      const send = jest.fn().mockResolvedValue({});
      const client: DaemonGitWriteClient = {
        signal: new AbortController().signal,
        manifest: { has: () => true, schemaRevisions: new Map() },
        instruction: send,
      };
      uninstall = installDaemonCheckoutWriteRoute(
        createDaemonGitWriteRoute({
          platform: 'darwin',
          failClosed: true,
          reachable: () => true,
          lifetime: createElectronDaemonCallerLifetime(),
          hostContext: () => Promise.resolve({ authorityId: 'daemon-auth' }),
          connections: () => ({
            get: (): Promise<{ client: DaemonGitWriteClient }> =>
              Promise.resolve({ client }),
          }),
          workspaceType: () => 'single-repo',
          resolveWorktreeTargetIds: (projectId, worktreeId) => ({
            projectId,
            worktreeId,
          }),
        }),
      );
      await link({ repoPath: repos.noOrigin, workspaceId: SINGLE_NO_ORIGIN });
      expect(send).toHaveBeenCalledTimes(1);
      expect(send).toHaveBeenCalledWith(
        'worker.git.remote.attach',
        {
          scope: { workspaceId: SINGLE_NO_ORIGIN, authorityId: 'daemon-auth' },
          remoteUrl: REMOTE,
        },
        expect.anything(),
      );
      expect(readOrigin).not.toHaveBeenCalled();
      expect(linkInProcess).not.toHaveBeenCalled();
    });

    it('refuses an unsafe URL before routing', async () => {
      const refusal: unknown = await link({
        repoPath: repos.local,
        workspaceId: MULTI_LOCAL,
        remoteUrl: 'ext::sh -c id',
      }).then(
        () => undefined,
        (error: unknown) => error,
      );
      expect(readErrorClassification(refusal)?.code).toBe('input.not_accepted');
      expect(attachCalls).toHaveLength(0);
      expect(linkInProcess).not.toHaveBeenCalled();
    });
  });
});

describe('reference repository health', () => {
  it('syncs the shadow of a source repository with an origin', async () => {
    expect(await health(MULTI)).toMatchSnapshot();
  });

  it('reports a source repository without origin as healthy without a shadow', async () => {
    expect(await health(MULTI_LOCAL)).toMatchSnapshot('no origin');
    expect(await health(MULTI_BLANK_URL)).toMatchSnapshot('blank origin URL');
  });

  it('reports a source whose origin has no URL as a failed shadow sync', async () => {
    expect(await health(MULTI_NO_URL)).toMatchSnapshot();
  });

  it('inspects a source recorded as a linked worktree at its main checkout', async () => {
    expect(await health(MULTI_WORKTREE)).toMatchSnapshot();
  });

  it('reports the shadow and origin of a source whose origin is unreachable', async () => {
    expect(await health(MULTI_OFFLINE)).toMatchSnapshot();
  });

  it('reports a source that is not a repository as a failed shadow sync', async () => {
    expect(await health(MULTI_PLAIN_DIR)).toMatchSnapshot('plain directory');
    expect(await health(MULTI_MISSING)).toMatchSnapshot('missing directory');
  });

  // CAN-9912 (Ruling 06:46 F1): re-pinned from main's execFile error (code
  // 128, Git's stderr). The daemon's read host never lets Git output out, so
  // the probe still throws, now the read host's own error.
  it('rethrows a remote read failure inside a repository', async () => {
    expect(await health(MULTI_BROKEN)).toEqual({
      error: {
        name: 'GitRepositoryReadError',
        message: 'Git exited with an unexpected status.',
        code: 'exit_status',
      },
    });
  });

  it('inspects the recorded source path whatever the workspace type', async () => {
    expect(await health(SINGLE_WITH_SOURCE)).toMatchSnapshot(
      'single-repo with a source path',
    );
  });

  it('reports no status without a source repository', async () => {
    for (const workspaceId of [SINGLE, MULTI_NO_SOURCE, COWORK, 'ghost-ws'])
      expect(await health(workspaceId)).toMatchSnapshot(workspaceId);
  });

  it('keeps the failure of an invalid workspace id', async () => {
    for (const workspaceId of ['Bad', '', '../escape'])
      expect(await health(workspaceId)).toMatchSnapshot(
        JSON.stringify(workspaceId),
      );
  });

  it('publishes the status the poller reads', async () => {
    const events: WorkspaceReferenceRepoStatusEvent[] = [];
    let delivered: () => void = () => undefined;
    const received = new Promise<void>((resolve) => {
      delivered = resolve;
    });
    const window: SendableBrowserWindow = {
      isDestroyed: (): boolean => false,
      webContents: {
        send: (_channel: string, event: WorkspaceReferenceRepoStatusEvent) => {
          events.push(event);
          delivered();
        },
        isDestroyed: (): boolean => false,
        isCrashed: (): boolean => false,
        mainFrame: { isDestroyed: (): boolean => false, detached: false },
      },
    };
    const owner = await referenceRepoOwner();
    const stop = startReferenceRepoStatusEvents(() => window);
    try {
      await owner.opened;
      await refreshReferenceRepoInDaemon(MULTI_LOCAL, true);
      await received;
    } finally {
      stop();
      await owner.stop();
    }
    expect(
      events.map((event) => scrub(JSON.stringify(event))),
    ).toMatchSnapshot();
  });
});

describe('an empty origin URL', () => {
  /** What the Git that production resolves prints as origin's URL. */
  async function printedOrigin(repoPath: string): Promise<string> {
    return execFileSync(
      await getResolvedGitExecutableForSpawn(),
      ['-C', repoPath, 'remote', 'get-url', 'origin'],
      { stdio: 'pipe', encoding: 'utf8' },
    ).replace(/\r?\n$/, '');
  }

  /** Both reads of a fixture, with its directory name masked. */
  async function reads(
    name: string,
    repoPath: string,
    workspaceId: string,
  ): Promise<string> {
    const outcomes = [await remoteUrl({ repoPath }), await health(workspaceId)];
    return JSON.stringify(outcomes)
      .split(`/clones/${name}`)
      .join('/clones/<repo>');
  }

  it('has a blank and a URL-less fixture that the running Git prints as such', async () => {
    // A failure here, not a snapshot diff, names a Git that reads them anew.
    expect(await printedOrigin(repos.blankUrl)).toBe(' ');
    expect(await printedOrigin(repos.noUrl)).toBe('origin');
  });

  it('reads like the blank or URL-less origin the running Git equates it with', async () => {
    // What the running Git prints decides the expectation, so the snapshotted
    // equivalents above pin both readings without depending on its version.
    const printed = await printedOrigin(repos.emptyUrl);
    expect(['', 'origin']).toContain(printed);
    const blank = await reads('blank-url', repos.blankUrl, MULTI_BLANK_URL);
    const unset = await reads('no-url', repos.noUrl, MULTI_NO_URL);
    expect(blank).not.toBe(unset);
    expect(await reads('empty-url', repos.emptyUrl, MULTI_EMPTY_URL)).toBe(
      printed === '' ? blank : unset,
    );
  });
});

// Added after the snapshot capture with explicit expectations, and proven
// against the unchanged handlers the same way.
describe('a network origin with userinfo', () => {
  it('answers repo:get-remote-url with the URL Git prints, userinfo included', async () => {
    expect(await remoteUrl({ repoPath: repos.network })).toEqual({
      json: JSON.stringify({ remoteUrl: NETWORK_URL }),
    });
  });
});

describe('a file URL origin', () => {
  const url = 'file://<root>/origins/file-url.git';

  it('answers repo:get-remote-url with the URL Git prints', async () => {
    expect(await remoteUrl({ repoPath: repos.fileUrl })).toEqual({
      json: JSON.stringify({ remoteUrl: url }),
    });
  });

  it('syncs the shadow and reports the URL Git prints', async () => {
    expect(await health(MULTI_FILE_URL)).toEqual({
      json: JSON.stringify({
        referenceRepoPath: '<root>/clones/file-url',
        shadowPath: '<root>/data/repo-shadows/<key>/checkout',
        healthy: true,
        warnings: [],
        lastCheckedAt: '<time>',
        remoteUrl: url,
        defaultBranch: 'main',
      }),
    });
  });
});

// CAN-4096 Capture (CAN-7937) pinned a stat-only probe on both channels, so
// two calls that probed before either created the path shared it. Fix
// (CAN-7971): each call reserves its destination with an exclusive mkdir.
describe('repo:add-remote via worker.git.repository.clone and repo:init-local via worker.git.repository.initialize', () => {
  const realMkdir =
    jest.requireActual<typeof FsPromises>('node:fs/promises').mkdir;
  afterEach(() => {
    mockMkdir = undefined;
  });

  function invoke(channel: string, request: unknown): Promise<Outcome> {
    const handler = mockHandlers.get(channel);
    if (!handler) throw new Error(`${channel} was not registered`);
    return settle(() => handler({}, request));
  }

  /**
   * Two calls that both try to reserve `path` before the first has used it:
   * the first holds its reservation until the second's attempt has settled.
   */
  async function overlapReservations(
    path: string,
    call: () => Promise<Outcome>,
  ): Promise<[Outcome, Outcome]> {
    const [reserved, attempted] = [0, 1].map(() =>
      Promise.withResolvers<void>(),
    );
    let attempts = 0;
    mockMkdir = async (target): Promise<unknown> => {
      if (target !== path || attempts === 2) return realMkdir(target);
      attempts += 1;
      const isFirst = attempts === 1;
      const result = await realMkdir(target).then(
        (value) => ({ value }),
        (error: unknown) => ({ error }),
      );
      (isFirst ? reserved : attempted).resolve();
      if (isFirst) await attempted.promise;
      if ('error' in result) throw result.error;
      return result.value;
    };
    const first = call();
    await reserved.promise;
    const second = call();
    return [await first, await second];
  }

  it('repo:add-remote clones into the next free name and removes a clone whose HEAD it refuses', async () => {
    const origin = join(dir, 'origins', 'single.git');
    const destinationDir = join(dir, 'add-remote');
    const add = (): Promise<Outcome> =>
      invoke(IPC_CHANNELS.repoAddRemote, { remoteUrl: origin, destinationDir });
    expect(await add()).toEqual({
      json: '{"name":"single","path":"<root>/add-remote/single"}',
    });
    expect(await add()).toEqual({
      json: '{"name":"single-2","path":"<root>/add-remote/single-2"}',
    });

    const hostile = join(dir, 'origins', 'hostile.git');
    execFileSync('git', ['clone', '-q', '--bare', origin, hostile]);
    git(hostile, ['update-ref', 'refs/heads/-a', 'refs/heads/main']);
    git(hostile, ['symbolic-ref', 'HEAD', 'refs/heads/-a']);
    expect(
      await invoke(IPC_CHANNELS.repoAddRemote, {
        remoteUrl: hostile,
        destinationDir,
      }),
    ).toMatchObject({
      error: {
        name: 'InvalidRemoteHeadCloneError',
        code: 'invalid-remote-default-branch',
      },
    });
    expect(readdirSync(destinationDir).sort()).toEqual(['single', 'single-2']);
  });

  it('repo:add-remote calls that race for one name each reserve their own', async () => {
    const origin = join(dir, 'origins', 'single.git');
    const destinationDir = join(dir, 'add-remote-race');
    const add = (): Promise<Outcome> =>
      invoke(IPC_CHANNELS.repoAddRemote, { remoteUrl: origin, destinationDir });
    const [first, second] = await overlapReservations(
      join(destinationDir, 'single'),
      add,
    );
    expect(first).toEqual({
      json: '{"name":"single","path":"<root>/add-remote-race/single"}',
    });
    expect(second).toEqual({
      json: '{"name":"single-2","path":"<root>/add-remote-race/single-2"}',
    });
    expect(readdirSync(destinationDir).sort()).toEqual(['single', 'single-2']);
    for (const name of ['single', 'single-2'])
      expect(git(join(destinationDir, name), ['log', '--format=%s'])).toBe(
        'initial',
      );
  });

  it('repo:add-remote removes the directory it reserved when the clone fails', async () => {
    const destinationDir = join(dir, 'add-remote-missing');
    expect(
      await invoke(IPC_CHANNELS.repoAddRemote, {
        remoteUrl: join(dir, 'origins', 'missing.git'),
        destinationDir,
      }),
    ).toMatchObject({ error: { code: 128 } });
    expect(readdirSync(destinationDir)).toEqual([]);
  });

  it('repo:init-local calls that race for one name each reserve their own; a later call takes the next name', async () => {
    const init = (name: string): Promise<Outcome> =>
      invoke(IPC_CHANNELS.repoInitLocal, { name });
    const [first, second] = await overlapReservations(
      join(dataDir, 'repos', 'scratch'),
      () => init('scratch'),
    );
    expect(first).toEqual({
      json: '{"name":"scratch","path":"<root>/data/repos/scratch"}',
    });
    expect(second).toEqual({
      json: '{"name":"scratch-2","path":"<root>/data/repos/scratch-2"}',
    });
    expect(await init(' scratch ')).toEqual({
      json: '{"name":"scratch-3","path":"<root>/data/repos/scratch-3"}',
    });
    for (const name of ['scratch', 'scratch-2']) {
      const created = join(dataDir, 'repos', name);
      expect(git(created, ['log', '--format=%s'])).toBe('Initial commit');
      expect(git(created, ['ls-files']).split('\n').sort()).toEqual([
        '.gitignore',
        'README.md',
        'canopy.json',
      ]);
    }
    expect(readdirSync(join(dataDir, 'repos')).sort()).toEqual([
      'scratch',
      'scratch-2',
      'scratch-3',
    ]);
  });
});

// CAN-9796: the window's `github:get-repo-slug` route. Its daemon origin
// reads answer `reads` in order, so a test can hold or fail one.
function routedRemoteReads(
  answers: (() => Promise<WorkerGitRemoteGetResult>)[],
): { routing: GitReadRouteRequest; reads: () => number } {
  let reads = 0;
  const notRouted = (): Promise<never> =>
    Promise.reject(new Error('not routed in this test'));
  const route: DaemonGitRoute = {
    branchList: notRouted,
    worktreeHealth: notRouted,
    changeSet: notRouted,
    remoteGet: () => {
      const answer = answers[reads];
      reads += 1;
      return answer ? answer() : notRouted();
    },
    mergeBase: notRouted,
    branchPublication: notRouted,
    executable: notRouted,
    ownerFor: () => new AbortController().signal,
    dispose: () => undefined,
  };
  const sender = {
    id: 1,
    isDestroyed: (): boolean => false,
    on: (): undefined => undefined,
    removeListener: (): undefined => undefined,
  };
  return { routing: { route, sender }, reads: () => reads };
}

/** A routed origin read the test settles, and when it started. */
function heldRead(): {
  read: () => Promise<WorkerGitRemoteGetResult>;
  started: Promise<void>;
  settle: (answer: Promise<WorkerGitRemoteGetResult>) => void;
} {
  let markStarted: () => void = () => undefined;
  const started = new Promise<void>((resolve) => {
    markStarted = resolve;
  });
  let settle: (answer: Promise<WorkerGitRemoteGetResult>) => void = () =>
    undefined;
  const answer = new Promise<WorkerGitRemoteGetResult>((resolve) => {
    settle = resolve;
  });
  return {
    started,
    settle,
    read: () => {
      markStarted();
      return answer;
    },
  };
}

function githubOrigin(repo: string): WorkerGitRemoteGetResult {
  return {
    origin: {
      state: 'configured',
      endpoint: {
        kind: 'network',
        url: `https://github.com/octocat/${repo}.git`,
      },
    },
  };
}

function routedSlug(
  routing: GitReadRouteRequest,
): (fresh?: boolean) => Promise<unknown> {
  return (fresh) =>
    getRepoSlugForIpc(
      runtime,
      () => desktopCaller,
      { repoPath: repos.single, ...(fresh === undefined ? {} : { fresh }) },
      routing,
    );
}

// CAN-9787: an agent's link create re-reads origins past the slug cache
// before it leaves the selected project.
describe('github:get-repo-slug with fresh', () => {
  it('reads origin through worker.git.remote.get again and replaces the cached slug', async () => {
    __resetRepoSlugCacheForTests();
    const repoPath = join(dir, 'slug-fresh');
    mkdirSync(repoPath);
    git(repoPath, ['init', '-q']);
    git(repoPath, [
      'remote',
      'add',
      'origin',
      'git@github.com:octocat/before.git',
    ]);
    const slug = (fresh?: boolean): Promise<unknown> =>
      getRepoSlugForIpc(runtime, () => desktopCaller, {
        repoPath,
        ...(fresh === undefined ? {} : { fresh }),
      });

    expect(await slug()).toEqual({ owner: 'octocat', repo: 'before' });
    git(repoPath, [
      'remote',
      'set-url',
      'origin',
      'https://github.com/octocat/after.git',
    ]);
    expect(await slug()).toEqual({ owner: 'octocat', repo: 'before' });
    expect(await slug(true)).toEqual({ owner: 'octocat', repo: 'after' });
    expect(await slug()).toEqual({ owner: 'octocat', repo: 'after' });
  });

  // CAN-9796: the window's route, where a daemon read can reject. A fresh
  // read keeps the entry while it runs and evicts it only when it fails, so
  // later reads don't answer the old slug.
  it('evicts the cached slug when a fresh routed read fails', async () => {
    __resetRepoSlugCacheForTests();
    const fresh = heldRead();
    const { routing, reads } = routedRemoteReads([
      (): Promise<WorkerGitRemoteGetResult> =>
        Promise.resolve(githubOrigin('before')),
      fresh.read,
      (): Promise<WorkerGitRemoteGetResult> =>
        Promise.resolve(githubOrigin('after')),
    ]);
    const slug = routedSlug(routing);

    expect(await slug()).toEqual({ owner: 'octocat', repo: 'before' });
    const freshSlug = slug(true);
    await fresh.started;
    expect(await slug()).toEqual({ owner: 'octocat', repo: 'before' });
    expect(reads()).toBe(2);
    fresh.settle(Promise.reject(new Error('daemon unavailable')));
    expect(await freshSlug).toBeNull();
    expect(await slug()).toEqual({ owner: 'octocat', repo: 'after' });
    expect(reads()).toBe(3);
  });

  // CAN-9796: a slower read that started first can't overwrite a newer slug.
  it('keeps the newest slug when routed reads overlap', async () => {
    __resetRepoSlugCacheForTests();
    const older = heldRead();
    const { routing, reads } = routedRemoteReads([
      older.read,
      (): Promise<WorkerGitRemoteGetResult> =>
        Promise.resolve(githubOrigin('after')),
    ]);
    const slug = routedSlug(routing);

    const olderSlug = slug();
    await older.started;
    expect(await slug(true)).toEqual({ owner: 'octocat', repo: 'after' });
    older.settle(Promise.resolve(githubOrigin('before')));
    expect(await olderSlug).toEqual({ owner: 'octocat', repo: 'before' });
    expect(await slug()).toEqual({ owner: 'octocat', repo: 'after' });
    expect(reads()).toBe(2);
  });
});

it('leaves every repository configuration unchanged', () => {
  expect(repositoryConfigs()).toEqual(configsBefore);
});

/*
 * CAN-9912: the add-repository local reads are the daemon's. Each IPC channel
 * sends its core.workspace.localRepository.* query on main's proven peer
 * session (darwin, linux and win32 all selected) and reads nothing in
 * process: an unreachable, latched or unadvertising daemon or a lapsed lease
 * is refused as unavailable, and a daemon refusal is the answer.
 */
describe('repo:default-clone-dir, repo:list-default-repos, repo:probe-clone-destination and the canopy.json read on the daemon (CAN-9912)', () => {
  const access = localRepositoryAccess;
  const daemonHealth = localRepositoryHealth;
  const platform = localRepositoryPlatform;
  const { CanopyClientError } = localRepositoryClient;
  const { markUnreachable } = localRepositoryConnection;
  const route = localRepositoryRoute;

  const OPERATIONS = [
    'core.workspace.localRepository.defaultDirectory.get',
    'core.workspace.localRepository.list',
    'core.workspace.localRepository.cloneDestination.probe',
    'core.workspace.localRepository.config.read',
    'core.workspace.import.check',
    'core.workspace.startPage.resolve',
  ];
  const mockGet = jest.fn<Promise<{ client: unknown }>, [unknown, unknown]>();
  const mockFail = jest.fn();
  const mockFilesContext = jest.fn<Promise<unknown>, []>();
  const mockNoteFallback = jest.fn();
  let latched = false;
  let os: 'darwin' | 'linux' | 'win32' = 'darwin';
  const spies: jest.SpyInstance[] = [];

  function session(
    query: jest.Mock,
    advertised: readonly string[] = OPERATIONS,
  ): { client: unknown } {
    const ops = new Set(advertised);
    return {
      client: {
        signal: new AbortController().signal,
        manifest: { has: (_kind: string, name: string) => ops.has(name) },
        query,
      },
    };
  }

  function invoke(channel: string, request?: unknown): Promise<Outcome> {
    const handler = mockHandlers.get(channel);
    if (!handler) throw new Error(`${channel} was not registered`);
    return settle(() => handler({}, request));
  }

  beforeEach(() => {
    mockGet.mockReset();
    mockFail.mockReset();
    mockFilesContext.mockReset();
    mockFilesContext.mockResolvedValue({ authorityId: 'daemon-auth' });
    mockNoteFallback.mockReset();
    latched = false;
    os = 'darwin';
    route.resetDaemonLocalRepositorySessionForTests();
    spies.push(
      jest.spyOn(access, 'getElectronDaemonConnections').mockImplementation(
        () =>
          ({
            get: (caller: unknown, signal: unknown) => mockGet(caller, signal),
            // `latched` stands for the service refusing (a hold or this
            // key's own backoff): nothing is attached or read.
            acquire: async (caller: unknown, signal: unknown) => {
              if (latched)
                throw localRepositoryConnection.electronDaemonRefusal();
              return {
                session: await mockGet(caller, signal),
                generation: 1,
                fail: mockFail,
              };
            },
          }) as unknown as ReturnType<
            typeof access.getElectronDaemonConnections
          >,
      ),
      jest
        .spyOn(access, 'getElectronDaemonFilesContext')
        .mockImplementation(() => mockFilesContext() as never),
      jest.spyOn(daemonHealth, 'getElectronDaemonHealth').mockImplementation(
        () =>
          ({
            isLatched: () => latched,
            getHold: () => 'none',
            getRetrySequence: () => 0,
            setConsumerEnabled: jest.fn(),
            noteFallback: mockNoteFallback,
          }) as unknown as ReturnType<
            typeof daemonHealth.getElectronDaemonHealth
          >,
      ),
      jest
        .spyOn(platform, 'hostPlatformOperatingSystem')
        .mockImplementation(() => os),
    );
  });

  afterEach(() => {
    for (const spy of spies.splice(0)) spy.mockRestore();
    route.resetDaemonLocalRepositorySessionForTests();
  });

  it('sends each channel to its daemon query on darwin, linux and win32 under the peer-only grant', async () => {
    expect(route.DAEMON_LOCAL_REPOSITORY_PLATFORMS).toEqual({
      darwin: true,
      linux: true,
      win32: true,
    });
    const query = jest.fn((name: string) =>
      Promise.resolve(
        name === 'core.workspace.localRepository.defaultDirectory.get'
          ? { path: '/data/repos' }
          : name === 'core.workspace.localRepository.list'
            ? { repositories: [{ name: 'alpha', path: '/data/repos/alpha' }] }
            : name === 'core.workspace.localRepository.cloneDestination.probe'
              ? {
                  repoName: 'widget',
                  candidateExists: true,
                  reusablePath: '/clones/widget',
                }
              : { manifest: { version: 1 } },
      ),
    );
    mockGet.mockResolvedValue(session(query));
    for (const host of ['darwin', 'linux', 'win32'] as const) {
      os = host;
      expect(await invoke(IPC_CHANNELS.repoDefaultCloneDir)).toEqual({
        json: '"/data/repos"',
      });
      expect(await invoke(IPC_CHANNELS.repoListDefaultRepos)).toEqual({
        json: '[{"name":"alpha","path":"/data/repos/alpha"}]',
      });
      expect(
        await invoke(IPC_CHANNELS.repoProbeCloneDestination, {
          remoteUrl: 'https://github.com/acme/widget',
          destinationDir: '/clones',
        }),
      ).toEqual({
        json: '{"repoName":"widget","candidateExists":true,"reusablePath":"/clones/widget"}',
      });
      expect(
        await settle(() =>
          route.readRepositoryConfigInDaemon('/clones/widget'),
        ),
      ).toEqual({ json: '{"version":1}' });
    }
    expect(query.mock.calls).toEqual(
      Array.from({ length: 3 }).flatMap(() => [
        ['core.workspace.localRepository.defaultDirectory.get', {}],
        ['core.workspace.localRepository.list', {}],
        [
          'core.workspace.localRepository.cloneDestination.probe',
          {
            remoteUrl: 'https://github.com/acme/widget',
            destinationDir: '/clones',
          },
        ],
        [
          'core.workspace.localRepository.config.read',
          { repoPath: '/clones/widget' },
        ],
      ]),
    );
    expect(mockGet.mock.calls[0][0]).toMatchObject({
      authorityId: 'daemon-auth',
      interfaceKind: 'desktop',
      grants: ['core.workspace.localRepository.read'],
    });
  });

  it('fails closed as unavailable and passes daemon refusals through, reading nothing in process', async () => {
    const unavailable = {
      error: {
        name: 'CanopyOperationError',
        message:
          "The app's background service is unavailable. Try again in a moment.",
      },
    };

    latched = true;
    expect(await invoke(IPC_CHANNELS.repoDefaultCloneDir)).toMatchObject(
      unavailable,
    );
    expect(mockGet).not.toHaveBeenCalled();
    latched = false;

    mockGet.mockRejectedValueOnce(
      markUnreachable(new Error('dial failed'), 'connect_timeout'),
    );
    expect(await invoke(IPC_CHANNELS.repoListDefaultRepos)).toMatchObject(
      unavailable,
    );
    expect(mockNoteFallback).toHaveBeenCalledWith(
      'local_repositories',
      'connect_timeout',
    );

    mockFilesContext.mockRejectedValueOnce(new Error('no host'));
    expect(
      await settle(() => route.readRepositoryConfigInDaemon('/repo')),
    ).toMatchObject(unavailable);

    const unadvertised = jest.fn();
    mockGet.mockResolvedValueOnce(session(unadvertised, []));
    expect(
      await invoke(IPC_CHANNELS.repoProbeCloneDestination, {
        remoteUrl: 'https://github.com/acme/widget',
        destinationDir: '/clones',
      }),
    ).toMatchObject(unavailable);
    expect(unadvertised).not.toHaveBeenCalled();

    mockGet.mockResolvedValueOnce(
      session(
        jest.fn().mockRejectedValueOnce(
          new CanopyClientError({
            kind: 'not_found',
            message:
              'This operation requires a live client lease on this connection.',
            retry: { kind: 'never' },
          }),
        ),
      ),
    );
    expect(await invoke(IPC_CHANNELS.repoListDefaultRepos)).toMatchObject(
      unavailable,
    );

    // A refusal the daemon answers is the answer: nothing runs in process.
    for (const message of [
      'Repository path must be an absolute path',
      'Refused',
    ]) {
      mockGet.mockResolvedValueOnce(
        session(
          jest.fn().mockRejectedValueOnce(
            new CanopyClientError({
              kind:
                message === 'Refused'
                  ? 'permission_denied'
                  : 'invalid_argument',
              message,
              retry: { kind: 'never' },
            }),
          ),
        ),
      );
      expect(
        await settle(() => route.readRepositoryConfigInDaemon('relative')),
      ).toMatchObject({ error: { name: 'CanopyOperationError', message } });
    }
  });

  /*
   * L6-3: the workspace pre-flight reads behind
   * workspace:check-add-from-folder and start-page:resolve (registered in
   * ipc/workspaces.ts; their IPC answer over real W5 records is pinned in
   * workspace-create-import-capture-golden.test.ts) take the same session,
   * the same peer-only grant and the same fail-closed refusals.
   */
  it("limits only Remote Control pre-flight reads and reads this computer's own windows on their own session", async () => {
    const releases: Array<() => void> = [];
    const query = jest.fn(
      (name: string) =>
        new Promise((resolve) => {
          releases.push(() =>
            resolve(
              name === 'core.workspace.import.check'
                ? { status: 'not-tracked' }
                : { resolved: null },
            ),
          );
        }),
    );
    mockGet.mockResolvedValue(session(query));
    const settled = async (calls: number): Promise<void> => {
      while (query.mock.calls.length < calls)
        await new Promise((resolve) => setImmediate(resolve));
    };
    const exhausted = {
      error: {
        name: 'CanopyOperationError',
        message: 'Too many project checks are running. Try again in a moment.',
      },
    };
    expect(route.DAEMON_PREFLIGHT_REMOTE_READS_MAX_IN_FLIGHT).toBe(4);
    expect(route.DAEMON_PREFLIGHT_READS_PER_CONTROLLER_MAX_IN_FLIGHT).toBe(2);
    // Two per controller: a third from the same controller is refused.
    const held = [
      route.checkTrackedFolderInDaemon('/repos/alpha', 'controller-a'),
      route.resolveStartPageInDaemon({ projectId: 'alpha' }, 'controller-a'),
    ];
    await settled(2);
    expect(
      await settle(() =>
        route.checkTrackedFolderInDaemon('/repos/alpha', 'controller-a'),
      ),
    ).toMatchObject(exhausted);
    await expect(
      route.checkTrackedFolderInDaemon('/repos/alpha', 'controller-a'),
    ).rejects.toMatchObject({
      payload: { kind: 'resource_exhausted', retry: { kind: 'same_request' } },
    });
    // Four across controllers: a third controller is refused.
    held.push(
      route.checkTrackedFolderInDaemon('/repos/alpha', 'controller-b'),
      route.resolveStartPageInDaemon({ projectId: 'alpha' }, 'controller-b'),
    );
    await settled(4);
    expect(
      await settle(() =>
        route.resolveStartPageInDaemon({ projectId: 'alpha' }, 'controller-c'),
      ),
    ).toMatchObject(exhausted);
    expect(query).toHaveBeenCalledTimes(4);
    // With the Remote Control allowance full, a project-wide refresh from
    // this computer's windows (five worktrees) still reaches the daemon.
    for (let worktree = 0; worktree < 5; worktree += 1)
      held.push(
        route.resolveStartPageInDaemon({
          projectId: 'alpha',
          worktreeId: `wt-${worktree}`,
        }),
      );
    held.push(route.checkTrackedFolderInDaemon('/repos/alpha'));
    await settled(10);
    // Remote Control reads stay on the shared session; this computer's own
    // windows read on their own session.
    const sessionsUsed = mockGet.mock.calls.map(([caller]): unknown =>
      Reflect.get(Object(caller), 'clientInstanceId'),
    );
    expect(sessionsUsed.slice(0, 4)).toEqual(
      Array.from({ length: 4 }, () => 'electron-main:local-repositories'),
    );
    expect(new Set(sessionsUsed.slice(4))).toEqual(
      new Set(['electron-main:workspace-preflight']),
    );
    for (const release of releases) release();
    await Promise.all(held);
    // The allowance frees once the held reads answer.
    releases.length = 0;
    const next = route.resolveStartPageInDaemon(
      { projectId: 'alpha' },
      'controller-c',
    );
    while (releases.length === 0)
      await new Promise((resolve) => setImmediate(resolve));
    releases[0]();
    expect(await next).toBeNull();
  });

  it('sends the add-from-folder check and the start page resolve on the same session, failing closed', async () => {
    const query = jest.fn((name: string) =>
      Promise.resolve(
        name === 'core.workspace.import.check'
          ? { status: 'already-tracked', workspaceId: 'alpha', owner: null }
          : {
              resolved: {
                startPage: { kind: 'url', url: 'https://example.com/' },
                source: 'local',
              },
            },
      ),
    );
    mockGet.mockResolvedValue(session(query));
    for (const host of ['darwin', 'linux', 'win32'] as const) {
      os = host;
      expect(
        await settle(() => route.checkTrackedFolderInDaemon('/repos/alpha')),
      ).toEqual({
        json: '{"status":"already-tracked","workspaceId":"alpha","owner":null}',
      });
      expect(
        await settle(() =>
          route.resolveStartPageInDaemon({
            projectId: 'alpha',
            worktreeId: 'wt-1',
          }),
        ),
      ).toEqual({
        json: '{"startPage":{"kind":"url","url":"https://example.com/"},"source":"local"}',
      });
      expect(
        await settle(() =>
          route.resolveStartPageInDaemon({ projectId: 'alpha' }),
        ),
      ).toEqual({
        json: '{"startPage":{"kind":"url","url":"https://example.com/"},"source":"local"}',
      });
    }
    expect(query.mock.calls.slice(0, 3)).toEqual([
      ['core.workspace.import.check', { repoPath: '/repos/alpha' }],
      [
        'core.workspace.startPage.resolve',
        { workspaceId: 'alpha', worktreeId: 'wt-1' },
      ],
      ['core.workspace.startPage.resolve', { workspaceId: 'alpha' }],
    ]);
    expect(mockGet.mock.calls[0][0]).toMatchObject({
      interfaceKind: 'desktop',
      grants: ['core.workspace.localRepository.read'],
    });

    const unavailable = {
      error: {
        name: 'CanopyOperationError',
        message:
          "The app's background service is unavailable. Try again in a moment.",
      },
    };
    // A daemon that predates the operations: refused, nothing in process.
    const older = jest.fn();
    mockGet.mockResolvedValue(session(older, OPERATIONS.slice(0, 4)));
    expect(
      await settle(() => route.checkTrackedFolderInDaemon('/repos/alpha')),
    ).toMatchObject(unavailable);
    expect(
      await settle(() => route.resolveStartPageInDaemon({ projectId: 'a' })),
    ).toMatchObject(unavailable);
    expect(older).not.toHaveBeenCalled();
    latched = true;
    expect(
      await settle(() => route.checkTrackedFolderInDaemon('/repos/alpha')),
    ).toMatchObject(unavailable);
    latched = false;

    // The daemon's refusal is the answer.
    mockGet.mockResolvedValueOnce(
      session(
        jest.fn().mockRejectedValueOnce(
          new CanopyClientError({
            kind: 'failed_precondition',
            code: 'core.workspace.localRepository.conflictingBindings',
            message: 'Repository has conflicting tracked workspace bindings',
            retry: { kind: 'never' },
          }),
        ),
      ),
    );
    expect(
      await settle(() => route.checkTrackedFolderInDaemon('/repos/alpha')),
    ).toMatchObject({
      error: {
        name: 'CanopyOperationError',
        message: 'Repository has conflicting tracked workspace bindings',
      },
    });
  });
});

/*
 * CAN-9912 pre-flight health: the local repository route on main's real
 * connection service and a real daemon health record, wired as
 * electron-daemon-access.ts wires them. Only the daemon clients are fakes:
 * each answers the client lease and records its reads.
 */
describe('CAN-9912 pre-flight reads on the real connection service: per-session health and holds', () => {
  const access = localRepositoryAccess;
  const daemonHealth = localRepositoryHealth;
  const connection = localRepositoryConnection;
  const platform = localRepositoryPlatform;
  const route = localRepositoryRoute;
  const { CanopyClientError } = localRepositoryClient;

  interface FakeClient {
    readonly identity: { authorityId: string; profile: string };
    readonly signal: AbortSignal;
    readonly manifest: { has: (kind: string, name: string) => boolean };
    readonly query: jest.Mock<Promise<unknown>, [string, unknown?]>;
    readonly instruction: jest.Mock<Promise<unknown>, [string, unknown?]>;
    close(): Promise<void>;
    /** The daemon end drops this connection. */
    drop(): void;
    leased: boolean;
    onLeaseEvicted(listener: (event: { leaseId: string }) => void): () => void;
    /** The daemon evicts this connection's lease, keeping the socket. */
    evict?: (leaseId: string) => void;
    /** Holds the next lease acquire until it settles. */
    acquireGate?: Promise<void>;
    renewAfterMs?: number;
    onWatch?: () => void;
    /** A stalled daemon: renewals and reads never answer until the socket closes. */
    stallRenewals?: boolean;
    stallQueries?: boolean;
  }
  type Attach = () => Promise<FakeClient>;
  type Service =
    localRepositoryConnection.ElectronDaemonConnectionService<ElectronDaemonClient>;

  const unavailable = {
    error: {
      name: 'CanopyOperationError',
      message:
        "The app's background service is unavailable. Try again in a moment.",
    },
  };
  const notTracked = { json: '{"status":"not-tracked"}' };
  const applied = { status: 'applied' };
  const commit = { files: [{ target: { kind: 'settings' } }] } as never;

  let os: 'darwin' | 'linux' | 'win32' = 'darwin';
  let daemon: localRepositoryHealth.ElectronDaemonHealth;
  let service: Service;
  let clients: FakeClient[] = [];
  /** Scripted next attaches; an empty script connects a new client. */
  let attaches: Attach[] = [];
  let attachCount = 0;
  const leaseListeners = new Set<() => void>();
  /** Runs as acquire() observes a session, before its final checks. */
  let onSessionHook: (() => void) | undefined;
  /** Runs inside each `reached` notification an attach sends. */
  let onReachedHook: (() => void) | undefined;
  /** Every reachability event the service reported, in order. */
  let reachability: string[] = [];
  const filesContext = jest.fn<Promise<{ authorityId: string }>, []>();
  const spies: jest.SpyInstance[] = [];
  const refusal = (promise: Promise<unknown>): Promise<unknown> =>
    promise.then(
      () => null,
      (error: unknown) => error,
    );

  function fakeClient(): FakeClient {
    const lifetime = new AbortController();
    let revision = 0;
    // A request the stalled daemon never answers fails only when its socket
    // closes, as a production connection's pending requests do.
    const unanswered = (): Promise<never> =>
      new Promise<never>((_resolve, reject) => {
        const closed = (): void =>
          reject(
            new CanopyClientError({
              kind: 'cancelled',
              message: 'The connection closed.',
              retry: { kind: 'never' },
            }),
          );
        if (lifetime.signal.aborted) closed();
        else lifetime.signal.addEventListener('abort', closed, { once: true });
      });
    const client: FakeClient = {
      identity: { authorityId: 'daemon-auth', profile: 'interface' },
      signal: lifetime.signal,
      manifest: { has: () => true },
      query: jest.fn((name: string) =>
        client.stallQueries
          ? unanswered()
          : Promise.resolve(
              name === 'core.workspace.import.check'
                ? { status: 'not-tracked' }
                : name === 'core.workspace.startPage.resolve'
                  ? { resolved: null }
                  : {},
            ),
      ),
      instruction: jest.fn(async (name: string) => {
        if (name === 'core.client.lease.release') return {};
        if (!name.startsWith('core.client.lease.')) return applied;
        if (name === 'core.client.lease.acquire' && client.acquireGate)
          await client.acquireGate;
        if (name === 'core.client.lease.renew' && client.stallRenewals)
          return unanswered();
        revision += 1;
        client.leased = true;
        return {
          leaseId: `lease-${clients.indexOf(client)}`,
          revision,
          renewAfterMs: client.renewAfterMs ?? 15_000,
          expiresAt: new Date(Date.now() + 60_000).toISOString(),
        };
      }),
      onLeaseEvicted: (listener) => {
        client.evict = (leaseId): void => listener({ leaseId });
        client.onWatch?.();
        return (): void => undefined;
      },
      close: () => {
        lifetime.abort();
        return Promise.resolve();
      },
      drop: () => lifetime.abort(),
      leased: false,
    };
    return client;
  }
  const connect: Attach = () => {
    const client = fakeClient();
    clients.push(client);
    return Promise.resolve(client);
  };
  const timedOut: Attach = () =>
    Promise.reject(
      new CanopyClientError({
        kind: 'deadline_exceeded',
        message: 'Attach timed out.',
        retry: { kind: 'never' },
      }),
    );
  function gate(): { promise: Promise<void>; open: () => void } {
    let open = (): void => undefined;
    const promise = new Promise<void>((resolve) => (open = resolve));
    return { promise, open };
  }
  const turns = async (count = 20): Promise<void> => {
    for (let turn = 0; turn < count; turn += 1)
      await new Promise((resolve) => setImmediate(resolve));
  };
  async function until(ready: () => boolean): Promise<void> {
    for (let turn = 0; turn < 200 && !ready(); turn += 1) await turns(1);
    expect(ready()).toBe(true);
  }
  const queried = (): number =>
    clients.reduce(
      (count, client) => count + client.query.mock.calls.length,
      0,
    );
  const fake = (session: { client: unknown }): FakeClient =>
    session.client as FakeClient;
  const callerFor = (
    clientInstanceId: string,
  ): Parameters<Service['get']>[0] => ({
    principalId: 'local-desktop-user',
    clientInstanceId,
    authorityId: 'daemon-auth',
    interfaceKind: 'desktop',
    grants: ['core.workspace.localRepository.read'],
  });
  const windowRead = (): Promise<Outcome> =>
    settle(() => route.checkTrackedFolderInDaemon('/repos/a'));
  const remoteRead = (): Promise<Outcome> =>
    settle(() => route.checkTrackedFolderInDaemon('/repos/a', 'controller-a'));
  /** Drops a client and holds its lease's replacement attach until `open`. */
  async function dropAndHold(index: number): Promise<() => Promise<void>> {
    const held = gate();
    attaches.push(async () => {
      await held.promise;
      return connect();
    });
    const count = clients.length;
    clients[index].drop();
    await turns();
    return async () => {
      held.open();
      await until(() => clients.length === count + 1 && clients[count].leased);
      await turns();
    };
  }

  beforeEach(() => {
    os = 'darwin';
    clients = [];
    attaches = [];
    attachCount = 0;
    onSessionHook = undefined;
    onReachedHook = undefined;
    reachability = [];
    filesContext
      .mockReset()
      .mockImplementation(() =>
        Promise.resolve({ authorityId: 'daemon-auth' }),
      );
    daemon = daemonHealth.createElectronDaemonHealth({
      warn: () => undefined,
      info: () => undefined,
    });
    service =
      connection.createElectronDaemonConnectionService<ElectronDaemonClient>({
        enabled: true,
        authorityId: 'daemon-auth',
        attach: () => {
          attachCount += 1;
          return (
            attaches.shift() ?? connect
          )() as unknown as Promise<ElectronDaemonClient>;
        },
        hold: () => daemon.getHold(),
        recovery: daemon.recovery,
        retrySequence: () => daemon.getRetrySequence(),
        onReachability: (event) => {
          reachability.push(event.kind);
          daemon.observe(event);
          if (event.kind === 'reached') onReachedHook?.();
        },
        onSession: () => onSessionHook?.(),
        onLeaseActive: () => {
          for (const listener of leaseListeners) listener();
        },
      });
    route.resetDaemonLocalRepositorySessionForTests();
    leaseListeners.clear();
    spies.push(
      jest
        .spyOn(access, 'onElectronDaemonLeaseActive')
        .mockImplementation((listener) => {
          leaseListeners.add(listener);
          return (): void => {
            leaseListeners.delete(listener);
          };
        }),
      jest
        .spyOn(access, 'getElectronDaemonConnections')
        .mockImplementation(() => service),
      jest
        .spyOn(access, 'getElectronDaemonFilesContext')
        .mockImplementation(() => filesContext() as never),
      jest
        .spyOn(daemonHealth, 'getElectronDaemonHealth')
        .mockImplementation(() => daemon),
      jest
        .spyOn(platform, 'hostPlatformOperatingSystem')
        .mockImplementation(() => os),
    );
  });

  afterEach(async () => {
    route.resetDaemonLocalRepositorySessionForTests();
    await service.dispose();
    for (const spy of spies.splice(0)) spy.mockRestore();
  });

  it.each(['darwin', 'linux', 'win32'] as const)(
    "CAN-9912 pre-flight: a window session whose lease recovered answers while another session's failed attach is latched (%s)",
    async (host) => {
      os = host;
      expect(await windowRead()).toEqual(notTracked);
      // The window client drops: refused while its lease reconnects.
      const reattach = await dropAndHold(0);
      expect(await windowRead()).toMatchObject(unavailable);
      await reattach();
      // Remote Control's shared session: its attach times out and latches.
      attaches.push(timedOut);
      expect(await remoteRead()).toMatchObject(unavailable);
      expect(daemon.isLatched()).toBe(true);
      const attached = attachCount;
      // The recovered window session answers on its own lease.
      expect(await windowRead()).toEqual(notTracked);
      expect(clients[1].query).toHaveBeenCalledTimes(1);
      // Only the shared key backs off on its own failure, with no attach.
      expect(await remoteRead()).toMatchObject(unavailable);
      expect(attachCount).toBe(attached);
    },
  );

  it.each(['darwin', 'linux', 'win32'] as const)(
    'CAN-9912 pre-flight: W5 recovery hold refuses window reads on a live lease and before sessions are disposed (%s)',
    async (host) => {
      os = host;
      expect(await windowRead()).toEqual(notTracked);
      // Another consumer's session, with a read in flight as the hold starts.
      const owner = new AbortController();
      const other = await service.get(
        callerFor('electron-main:files'),
        owner.signal,
      );
      // A lease registration callback keeps the client it was handed.
      let registered: FakeClient | undefined;
      other.lease.register('test', (_lease, client) => {
        registered = client as unknown as FakeClient;
      });
      await until(() => registered !== undefined);
      const inFlight = gate();
      clients[1].query.mockImplementationOnce(async () => {
        await inFlight.promise;
        return { answered: true };
      });
      const pending = fake(other).query('core.files.read', {});
      daemon.beginRecovery();
      const queries = queried();
      const attached = attachCount;
      expect(await windowRead()).toMatchObject(unavailable);
      expect(
        await settle(() => route.resolveStartPageInDaemon({ projectId: 'a' })),
      ).toMatchObject(unavailable);
      expect(queried()).toBe(queries);
      expect(attachCount).toBe(attached);
      // The call already sent is awaited; the next one is refused at once.
      inFlight.open();
      await expect(pending).resolves.toEqual({ answered: true });
      // Rejected, never thrown, so a caller's .catch() still runs.
      for (const client of [fake(other), registered]) {
        if (client === undefined) throw new Error('No registered client.');
        const refused = client.query('core.files.read', {});
        expect(refused).toBeInstanceOf(Promise);
        expect(connection.isElectronDaemonRefusal(await refusal(refused))).toBe(
          true,
        );
      }
      expect(queried()).toBe(queries);
      // No new session attaches during the recovery.
      expect(
        connection.isElectronDaemonRefusal(
          await refusal(
            service.get(callerFor('electron-main:late'), owner.signal),
          ),
        ),
      ).toBe(true);
      expect(attachCount).toBe(attached);
      owner.abort();
    },
  );

  it('CAN-9912 pre-flight: a hold that starts while the window session is replaced refuses the replacement session', async () => {
    expect(await windowRead()).toEqual(notTracked);
    // The window session's owner closes, so the next read attaches a
    // replacement; the W5 recovery begins during that attach.
    route.resetDaemonLocalRepositorySessionForTests();
    attaches.push(() => {
      daemon.beginRecovery();
      return connect();
    });
    expect(await windowRead()).toMatchObject(unavailable);
    expect(clients).toHaveLength(2);
    expect(clients[1].query).not.toHaveBeenCalled();
  });

  it('CAN-9912 pre-flight: a failure a read saw on a replaced session never marks its replacement', async () => {
    const owner = new AbortController();
    const caller = callerFor('electron-main:workspace-preflight');
    const first = await service.acquire(caller, owner.signal);
    await first.session.close();
    const second = await service.acquire(caller, owner.signal);
    expect(second.generation).toBe(first.generation + 1);
    expect(clients).toHaveLength(2);
    // Reported after the replacement is live: a no-op.
    first.fail('start_failed');
    const again = await service.acquire(caller, owner.signal);
    expect(again.generation).toBe(second.generation);
    expect(again.session).toBe(second.session);
    expect(clients).toHaveLength(2);
    // On the current session it backs that key off, and only that key.
    second.fail('start_failed');
    expect(
      connection.isElectronDaemonRefusal(
        await refusal(service.acquire(caller, owner.signal)),
      ),
    ).toBe(true);
    expect(clients).toHaveLength(2);
    await service.acquire(
      callerFor('electron-main:local-repositories'),
      owner.signal,
    );
    expect(clients).toHaveLength(3);
    owner.abort();
  });

  it.each(['darwin', 'linux', 'win32'] as const)(
    'CAN-9912 pre-flight: a shared-session attach timeout leaves the window session reading and backs off only the shared key (%s)',
    async (host) => {
      os = host;
      expect(await windowRead()).toEqual(notTracked);
      // A reconnecting window lease is refused; its renewal answers again.
      const reattach = await dropAndHold(0);
      expect(await windowRead()).toMatchObject(unavailable);
      await reattach();
      expect(await windowRead()).toEqual(notTracked);
      // The shared session's attach times out and latches daemon health.
      attaches.push(timedOut);
      expect(await remoteRead()).toMatchObject(unavailable);
      expect(daemon.isLatched()).toBe(true);
      const attached = attachCount;
      expect(await windowRead()).toEqual(notTracked);
      expect(
        await settle(() => route.resolveStartPageInDaemon({ projectId: 'a' })),
      ).toEqual({ json: 'null' });
      // Remote Control reads are refused with no second shared attach.
      expect(
        await settle(() =>
          route.resolveStartPageInDaemon({ projectId: 'a' }, 'controller-a'),
        ),
      ).toMatchObject(unavailable);
      expect(attachCount).toBe(attached);
      // Try again re-probes the shared key exactly once.
      await daemon.retry(() => Promise.resolve(false));
      attaches.push(timedOut);
      expect(await remoteRead()).toMatchObject(unavailable);
      expect(attachCount).toBe(attached + 1);
      expect(await remoteRead()).toMatchObject(unavailable);
      expect(attachCount).toBe(attached + 1);
      expect(await windowRead()).toEqual(notTracked);
      // A later reach on another session lifts it too: one probe, then the
      // shared key backs off again on its own failure.
      const reach = await dropAndHold(1);
      await reach();
      const probed = attachCount;
      attaches.push(timedOut);
      expect(await remoteRead()).toMatchObject(unavailable);
      expect(attachCount).toBe(probed + 1);
      expect(await remoteRead()).toMatchObject(unavailable);
      expect(attachCount).toBe(probed + 1);
    },
  );

  it('CAN-9912 pre-flight: a hold that starts while the authority resolves refuses before any attach', async () => {
    const held =
      connection.createElectronDaemonConnectionService<ElectronDaemonClient>({
        enabled: true,
        authorityId: () => {
          daemon.requireRestart('data_folder_shared');
          return Promise.resolve('daemon-auth');
        },
        attach: () => {
          attachCount += 1;
          return connect() as unknown as Promise<ElectronDaemonClient>;
        },
        hold: () => daemon.getHold(),
      });
    const owner = new AbortController();
    expect(
      connection.isElectronDaemonRefusal(
        await refusal(
          held.acquire(
            callerFor('electron-main:workspace-preflight'),
            owner.signal,
          ),
        ),
      ),
    ).toBe(true);
    expect(attachCount).toBe(0);
    owner.abort();
    await held.dispose();
  });

  it('CAN-9912 pre-flight: a failure recorded while acquire() waits on the session still refuses it', async () => {
    const owner = new AbortController();
    const caller = callerFor('electron-main:workspace-preflight');
    const first = await service.acquire(caller, owner.signal);
    onSessionHook = (): void => first.fail('start_failed');
    expect(
      connection.isElectronDaemonRefusal(
        await refusal(service.acquire(caller, owner.signal)),
      ),
    ).toBe(true);
    onSessionHook = undefined;
    // The failure stays recorded: still refused, with no new attach.
    expect(
      connection.isElectronDaemonRefusal(
        await refusal(service.acquire(caller, owner.signal)),
      ),
    ).toBe(true);
    expect(clients).toHaveLength(1);
    owner.abort();
  });

  it('CAN-9912 pre-flight: a lease the daemon evicted is refused until it is acquired again', async () => {
    expect(await windowRead()).toEqual(notTracked);
    const reacquire = gate();
    clients[0].acquireGate = reacquire.promise;
    clients[0].evict?.('lease-0');
    await turns();
    expect(await windowRead()).toMatchObject(unavailable);
    expect(clients[0].query).toHaveBeenCalledTimes(1);
    reacquire.open();
    await turns();
    expect(await windowRead()).toEqual(notTracked);
    expect(clients).toHaveLength(1);
  });

  it('CAN-9912 pre-flight: a failed host preparation backs off until Try again, and a hold refuses before preparing', async () => {
    filesContext.mockRejectedValueOnce(new Error('no host'));
    expect(await windowRead()).toMatchObject(unavailable);
    expect(daemon.isLatched()).toBe(true);
    expect(await windowRead()).toMatchObject(unavailable);
    expect(filesContext).toHaveBeenCalledTimes(1);
    await daemon.retry(() => Promise.resolve(false));
    expect(await windowRead()).toEqual(notTracked);
    expect(filesContext).toHaveBeenCalledTimes(2);
    daemon.requireRestart('data_folder_shared');
    expect(await windowRead()).toMatchObject(unavailable);
    expect(filesContext).toHaveBeenCalledTimes(2);
  });

  it('CAN-9912 R1: a latch route is refused during a W5 recovery, even a call already past its latch check', async () => {
    const port = leaseElectronW5RecordPort();
    const commits = (): number =>
      clients
        .flatMap((client) => client.instruction.mock.calls)
        .filter(([name]) => name === 'core.workspaceRecords.commit').length;
    try {
      await expect(port.transport.commit(commit)).resolves.toEqual(applied);
      // This save passed its latch check; the recovery begins as it connects.
      const late = port.transport.commit(commit);
      daemon.beginRecovery();
      await expect(late).rejects.toMatchObject({
        payload: { kind: 'unavailable' },
      });
      // A later save is refused by the latch itself.
      expect(
        await port.transport.commit(commit).then(
          () => 'answered',
          () => 'refused',
        ),
      ).toBe('refused');
      expect(commits()).toBe(1);
    } finally {
      port.close();
    }
  });

  it('CAN-9912 R1: under restart-required a get() consumer that never checks the latch keeps reading until restart, while pre-flight reads refuse', async () => {
    expect(await windowRead()).toEqual(notTracked);
    const owner = new AbortController();
    const other = await service.get(
      callerFor('electron-main:files'),
      owner.signal,
    );
    daemon.requireRestart('data_folder_shared');
    expect(daemon.isLatched()).toBe(true);
    await expect(fake(other).query('core.files.read', {})).resolves.toEqual({});
    // Pre-flight and local repository reads refuse, live lease or not, and
    // a fresh caller (Remote Control's shared key) attaches nothing.
    const attached = attachCount;
    expect(await windowRead()).toMatchObject(unavailable);
    expect(await remoteRead()).toMatchObject(unavailable);
    expect(attachCount).toBe(attached);
    expect(clients[0].query).toHaveBeenCalledTimes(1);
    owner.abort();
  });

  it('CAN-9912 R1: at quit, a W5 record-port save after health.stop() succeeds while pre-flight reads stop', async () => {
    const port = leaseElectronW5RecordPort();
    try {
      expect(await windowRead()).toEqual(notTracked);
      await expect(port.transport.commit(commit)).resolves.toEqual(applied);
      // index.ts quit order: the Files slot (disposeElectronDaemonFiles on a
      // flip build) stops daemon health first ...
      access.disposeElectronDaemonCallerLifetimes();
      // ... the workspace touch flush still saves through the record port ...
      await expect(port.transport.commit(commit)).resolves.toEqual(applied);
      // ... while pre-flight reads stop, a fresh caller attaching nothing ...
      const attached = attachCount;
      expect(await windowRead()).toMatchObject(unavailable);
      expect(await remoteRead()).toMatchObject(unavailable);
      expect(attachCount).toBe(attached);
      expect(clients[0].query).toHaveBeenCalledTimes(1);
    } finally {
      port.close();
    }
    // ... and the W5 slot disposes the sessions last.
    await service.dispose();
  });

  const acquireLease = 'core.client.lease.acquire';
  const renewLease = 'core.client.lease.renew';
  const releaseLease = 'core.client.lease.release';
  const leaseCalls = (client: FakeClient, operation: string): unknown[] =>
    client.instruction.mock.calls
      .filter(([name]) => name === operation)
      .map(([, params]) => params);
  const shortLease = async (): Promise<FakeClient> => {
    const client = await connect();
    client.renewAfterMs = 25;
    return client;
  };
  const fakeLeaseClock = (): void => {
    jest.useFakeTimers({
      doNotFake: ['setImmediate', 'nextTick', 'queueMicrotask'],
    });
  };

  it('CAN-9909: Try again waits for both the Files and W5 leases to become active again', async () => {
    const lifetime = createElectronDaemonCallerLifetime();
    spies.push(
      jest
        .spyOn(access, 'getElectronDaemonCallerLifetime')
        .mockReturnValue(lifetime),
    );
    const sender = {
      id: 7,
      isDestroyed: (): boolean => false,
      on: jest.fn(),
      removeListener: jest.fn(),
    };
    const retry = (): ReturnType<typeof retryDesktopDaemonFilesConnection> =>
      retryDesktopDaemonFilesConnection(sender, {
        ...callerFor('electron-web-contents:7'),
        authorityId: LOCAL_DESKTOP_AUTHORITY_ID,
      });
    const port = leaseElectronW5RecordPort();
    try {
      await port.transport.commit(commit);
      await expect(retry()).resolves.toMatchObject({ state: 'ok' });
      expect(clients).toHaveLength(2);
      const gates = clients.map((client, index) => {
        const held = gate();
        client.acquireGate = held.promise;
        client.evict?.(`lease-${index}`);
        return held;
      });
      await turns();
      daemon.noteFallback('workspace_records', 'host_unavailable');
      const pending = retry();
      await turns();
      expect(daemon.getStatus().retry).toBe('running');
      expect(leaseListeners.size).toBe(2);
      gates[0].open();
      await turns();
      expect(daemon.getStatus().retry).toBe('running');
      expect(leaseListeners.size).toBe(1);
      gates[1].open();
      await expect(pending).resolves.toMatchObject({
        state: 'ok',
        retry: 'idle',
      });
      expect(leaseListeners.size).toBe(0);
      await expect(port.transport.commit(commit)).resolves.toEqual(applied);
    } finally {
      port.close();
      lifetime.disposeAll();
    }
  });

  it.each(['failed', 'timeout'] as const)(
    'CAN-9909: a %s lease ends the wait and removes both listeners',
    async (outcome) => {
      fakeLeaseClock();
      const owner = new AbortController();
      try {
        const session = await service.get(
          callerFor('electron-main:files'),
          owner.signal,
        );
        const acquire = Promise.withResolvers<void>();
        if (outcome === 'failed') {
          clients[0].acquireGate = acquire.promise;
          clients[0].evict?.('lease-0');
          await turns();
        }
        const remove = jest.spyOn(session.signal, 'removeEventListener');
        // Keep the timeout case pending even when the real connection renews.
        const waiting = waitForElectronDaemonRetryLease(
          outcome === 'failed'
            ? session
            : {
                ...session,
                lease: { ...session.lease, state: 'reconnecting' },
              },
        );
        const [listener] = leaseListeners;
        expect(listener).toBeDefined();
        const timeout =
          localRepositoryClient.CANOPY_CONNECTION_DEFAULTS.deliveryTimeoutMs;
        const failure = expect(waiting).rejects.toThrow(
          outcome === 'failed' ? /lease ended/ : /Timed out/,
        );
        if (outcome === 'failed') {
          acquire.reject(
            new CanopyClientError({
              kind: 'unavailable',
              message: 'Lease refused.',
              retry: { kind: 'never' },
            }),
          );
        } else {
          await jest.advanceTimersByTimeAsync(timeout - 1);
          expect(leaseListeners.size).toBe(1);
          await jest.advanceTimersByTimeAsync(1);
        }
        await failure;
        if (outcome === 'failed') expect(session.lease.state).toBe('failed');
        expect(leaseListeners.size).toBe(0);
        expect(remove).toHaveBeenCalledWith('abort', listener);
      } finally {
        owner.abort();
        jest.useRealTimers();
      }
    },
  );

  it('CAN-9912 lease fence: W5 recovery blocks initial acquire and eviction re-acquire without cleanup replay', async () => {
    const owner = new AbortController();
    const live = await service.get(
      callerFor('electron-main:files'),
      owner.signal,
    );
    attaches.push(async () => {
      const client = await connect();
      // The attach and setup checks have passed. The lease is installing
      // its eviction listener immediately before submitting its first intent.
      client.onWatch = (): void => daemon.beginRecovery();
      return client;
    });
    const error = await refusal(
      service.get(callerFor('electron-main:late'), owner.signal),
    );
    clients[0].evict?.('lease-0');
    await turns();
    expect(connection.isElectronDaemonRefusal(error)).toBe(true);
    expect(connection.daemonUnreachableReason(error)).toBeNull();
    expect(error).toMatchObject({
      payload: { kind: 'unavailable', retry: { kind: 'never' } },
    });
    const acquisitions = (): number[] =>
      clients.map((client) => leaseCalls(client, acquireLease).length);
    expect(acquisitions()).toEqual([1, 0]);
    expect(live.lease.state).toBe('failed');
    expect(reachability).not.toContain('unreachable');
    await service.dispose();
    expect(acquisitions()).toEqual([1, 0]);
    expect(clients.every((client) => client.signal.aborted)).toBe(true);
  });

  it.each(['no hold', 'a W5 recovery hold'] as const)(
    'CAN-10132: a lease a stalled daemon never renews retires its session, so held and cached callers fail now and the next read gets a fresh lease (%s)',
    async (during) => {
      fakeLeaseClock();
      try {
        attaches.push(shortLease);
        const owner = new AbortController();
        const caller = callerFor('electron-main:files');
        const session = await service.get(caller, owner.signal);
        const stalled = clients[0];
        stalled.stallRenewals = true;
        stalled.stallQueries = true;
        // A cached holder (the agent-sharing bridge) keeps this client.
        const cached = fake(session);
        let held: unknown = 'pending';
        void refusal(cached.query('core.files.read', {})).then((outcome) => {
          held = outcome;
        });
        await jest.advanceTimersByTimeAsync(1_000);
        // A hold that starts while the renew is already waiting: the renew's
        // own deadline, not a refusal, fails the lease.
        if (during === 'a W5 recovery hold') daemon.beginRecovery();
        // The renew past its 30 s delivery deadline fails the lease.
        await jest.advanceTimersByTimeAsync(30_000);
        await turns();
        expect(session.lease.state).toBe('failed');
        expect(cached.signal.aborted).toBe(true);
        expect(stalled.signal.aborted).toBe(true);
        expect(() => session.client).toThrow();
        expect(reachability).not.toContain('unreachable');
        if (during === 'a W5 recovery hold') {
          // A recovery hold never sends a held call's route in process.
          expect(connection.isElectronDaemonRefusal(held)).toBe(true);
          expect(connection.daemonUnreachableReason(held)).toBeNull();
          return;
        }
        // The session's own reason, not the socket's close, reaches the call.
        expect(held).toMatchObject({
          payload: { kind: 'unavailable', retry: { kind: 'never' } },
        });
        expect(connection.daemonUnreachableReason(held)).toBe(
          'connection_lost',
        );
        // The next caller gets a fresh session and lease.
        const next = await service.get(caller, owner.signal);
        expect(next).not.toBe(session);
        expect(clients).toHaveLength(2);
        expect(next.lease.state).toBe('active');
        owner.abort();
      } finally {
        jest.useRealTimers();
      }
    },
  );

  it.each([
    'attach deadline',
    'attach delivery deadline',
    'lease acquisition deadline',
  ] as const)(
    'CAN-10106: recovers an existing W5 session after a replacement %s',
    async (stalledAt) => {
      fakeLeaseClock();
      const port = leaseElectronW5RecordPort();
      const replacement = gate();
      try {
        await expect(port.transport.commit(commit)).resolves.toEqual(applied);
        attaches.push(
          stalledAt === 'attach deadline'
            ? timedOut
            : async (): Promise<FakeClient> => {
                if (stalledAt === 'attach delivery deadline') {
                  await replacement.promise;
                  return connect();
                }
                const client = await connect();
                client.acquireGate = replacement.promise;
                return client;
              },
        );
        clients[0].drop();
        if (stalledAt === 'lease acquisition deadline') {
          await turns();
          expect(reachability).toEqual(['reached', 'lost', 'reached']);
          expect(leaseCalls(clients[1], acquireLease)).toHaveLength(1);
          expect(clients[1].signal.aborted).toBe(false);
        }
        await jest.advanceTimersByTimeAsync(
          stalledAt === 'attach deadline' ? 0 : 30_000,
        );
        await turns();
        expect(attachCount).toBe(2);
        expect(daemon.getStatus()).toMatchObject({
          state: 'unavailable',
          reason: 'reconnect_failed',
        });
        await expect(port.transport.commit(commit)).rejects.toMatchObject({
          certainty: 'refused',
          reason: 'held',
        });
        // The retry's setTimeout must fire only after the full backoff,
        // independently of the unanswered replacement request.
        await jest.advanceTimersByTimeAsync(14_999);
        expect(attachCount).toBe(2);
        await jest.advanceTimersByTimeAsync(1);
        await turns();
        expect(attachCount).toBe(3);
        expect(clients.at(-1)?.leased).toBe(true);
        expect(daemon.getStatus().state).toBe('ok');
        await expect(port.transport.commit(commit)).resolves.toEqual(applied);
        const writes = clients.flatMap((client) =>
          leaseCalls(client, 'core.workspaceRecords.commit'),
        );
        expect(writes).toHaveLength(2);
      } finally {
        replacement.open();
        await turns();
        port.close();
        jest.useRealTimers();
      }
    },
  );

  it.each(['recovery hold', 'unauthenticated', 'renewal'] as const)(
    'CAN-10106: a replacement lease failure during %s does not start a probe',
    async (during) => {
      fakeLeaseClock();
      const port = leaseElectronW5RecordPort();
      const pending = gate();
      try {
        await expect(port.transport.commit(commit)).resolves.toEqual(applied);
        attaches.push(async () => {
          const client = await shortLease();
          if (during === 'recovery hold') client.acquireGate = pending.promise;
          if (during === 'renewal') client.stallRenewals = true;
          if (during === 'unauthenticated')
            client.instruction.mockRejectedValueOnce(
              new CanopyClientError({
                kind: 'unauthenticated',
                message: 'Rejected lease',
                retry: { kind: 'never' },
              }),
            );
          return client;
        });
        clients[0].drop();
        await turns();
        const replacement = clients[1];
        expect(leaseCalls(replacement, acquireLease)).toHaveLength(1);
        if (during === 'recovery hold') daemon.beginRecovery();
        if (during === 'renewal') {
          await jest.advanceTimersByTimeAsync(25);
          expect(leaseCalls(replacement, renewLease)).toHaveLength(1);
        }
        await jest.advanceTimersByTimeAsync(45_000);
        await turns();
        expect(replacement.signal.aborted).toBe(true);
        expect(reachability).not.toContain('unreachable');
        expect(attachCount).toBe(2);
      } finally {
        pending.open();
        await turns();
        port.close();
        jest.useRealTimers();
      }
    },
  );

  it('CAN-9912 lease fence: W5 recovery blocks scheduled lease renewal and still releases the owned lease on dispose', async () => {
    fakeLeaseClock();
    try {
      attaches.push(shortLease);
      const session = await service.get(
        callerFor('electron-main:files'),
        new AbortController().signal,
      );
      daemon.beginRecovery();
      await jest.advanceTimersByTimeAsync(30);
      expect(leaseCalls(clients[0], renewLease)).toEqual([]);
      expect(session.lease.state).toBe('failed');
      expect(reachability).not.toContain('unreachable');
      await service.dispose();
      expect(leaseCalls(clients[0], releaseLease)).toEqual([
        { reason: 'normal_shutdown' },
      ]);
      expect(clients[0].signal.aborted).toBe(true);
    } finally {
      jest.useRealTimers();
    }
  });

  it('CAN-9912 lease fence: W5 recovery blocks active reconnect acquire/replay while preserving bounded cleanup replay and release', async () => {
    fakeLeaseClock();
    try {
      const owner = new AbortController();
      const session = await service.get(
        callerFor('electron-main:files'),
        owner.signal,
      );
      const dropped = await service.get(
        callerFor('electron-main:other'),
        owner.signal,
      );
      // A third session has already sent an acquire and is in retry backoff.
      attaches.push(async () => {
        const client = await connect();
        client.instruction.mockRejectedValueOnce(
          new CanopyClientError({
            kind: 'unavailable',
            message: 'Lease reply lost.',
            retry: { kind: 'same_idempotency_key', delayMs: 1_000 },
          }),
        );
        return client;
      });
      const pending = refusal(
        service.get(callerFor('electron-main:pending'), owner.signal),
      );
      await until(() => clients[2]?.instruction.mock.calls.length === 1);
      const held = gate();
      attaches.push(async () => {
        await held.promise;
        return connect();
      });
      clients[0].drop();
      await until(() => attachCount === 4);
      onReachedHook = (): void => daemon.beginRecovery();
      held.open();
      await until(() => clients.length === 4);
      // A drop after the hold refuses even the attach, on an aborted client.
      clients[1].drop();
      await turns();
      expect(leaseCalls(clients[3], acquireLease)).toEqual([]);
      expect(session.lease.state).toBe('failed');
      expect(dropped.lease.state).toBe('failed');
      expect(reachability).toEqual([
        'reached',
        'reached',
        'reached',
        'lost',
        'reached',
        'lost',
      ]);
      expect(attachCount).toBe(4);
      await service.dispose();
      await pending;
      // Only pre-hold keys may be replayed, including the old binding on
      // the dropped socket. The replacement's fresh intent never went out.
      for (const [original, cleanup] of [
        [clients[0], clients[3]],
        [clients[2], clients[2]],
      ]) {
        const [sent] = leaseCalls(original, acquireLease);
        expect(sent).toHaveProperty('_meta.idempotencyKey', expect.any(String));
        expect(leaseCalls(cleanup, acquireLease)).toEqual(
          cleanup === original ? [sent, sent] : [sent],
        );
        expect(leaseCalls(cleanup, releaseLease)).toEqual([
          { reason: 'normal_shutdown' },
        ]);
        expect(cleanup.signal.aborted).toBe(true);
      }
    } finally {
      jest.useRealTimers();
    }
  });

  it.each(['backoff expiry', 'an adopted replacement'] as const)(
    'CAN-9912 lease fence: W5 recovery fences an already-sent eviction re-acquire on %s until cleanup replays it once',
    async (path) => {
      fakeLeaseClock();
      try {
        const session = await service.get(
          callerFor('electron-main:files'),
          new AbortController().signal,
        );
        // The eviction re-acquire reaches the daemon, but its reply is lost.
        clients[0].instruction.mockRejectedValueOnce(
          new CanopyClientError({
            kind: 'unavailable',
            message: 'Lease reply lost.',
            retry: { kind: 'same_idempotency_key', delayMs: 1_000 },
          }),
        );
        clients[0].evict?.('lease-0');
        await until(() => leaseCalls(clients[0], acquireLease).length === 2);
        const sent = leaseCalls(clients[0], acquireLease)[1];
        expect(sent).toHaveProperty('_meta.idempotencyKey', expect.any(String));
        if (path === 'backoff expiry') daemon.beginRecovery();
        else {
          const held = gate();
          attaches.push(async () => {
            await held.promise;
            return connect();
          });
          clients[0].drop();
          await until(() => attachCount === 2);
          onReachedHook = (): void => daemon.beginRecovery();
          held.open();
          await until(() => clients.length === 2);
        }
        await jest.advanceTimersByTimeAsync(5_000);
        await turns();
        // The key the daemon may own stays fenced while recovery is active.
        const acquired = (): unknown[] =>
          clients.flatMap((client) => leaseCalls(client, acquireLease));
        expect(acquired()).toHaveLength(2);
        expect(session.lease.state).toBe('failed');
        expect(reachability).not.toContain('unreachable');
        await service.dispose();
        // Bounded cleanup replays that exact key once, then releases.
        const cleanup = clients[clients.length - 1];
        expect(acquired()).toHaveLength(3);
        expect(leaseCalls(cleanup, acquireLease).at(-1)).toEqual(sent);
        expect(leaseCalls(cleanup, releaseLease)).toEqual([
          { reason: 'normal_shutdown' },
        ]);
        expect(clients.every((client) => client.signal.aborted)).toBe(true);
      } finally {
        jest.useRealTimers();
      }
    },
  );

  it.each(['stopped', 'restart_required'] as const)(
    'CAN-9912 lease fence: %s keeps lease renewal active until dispose, including W5 quit saves',
    async (state) => {
      let port: ReturnType<typeof leaseElectronW5RecordPort> | undefined;
      try {
        fakeLeaseClock();
        port = leaseElectronW5RecordPort();
        attaches.push(shortLease);
        if (state === 'stopped') {
          await expect(port.transport.commit(commit)).resolves.toEqual(applied);
          access.disposeElectronDaemonCallerLifetimes();
        } else {
          await service.get(
            callerFor('electron-main:files'),
            new AbortController().signal,
          );
          daemon.requireRestart('data_folder_shared');
        }
        expect(daemon.getHold()).toBe(state);
        await jest.advanceTimersByTimeAsync(55);
        expect(leaseCalls(clients[0], renewLease)).toEqual([
          expect.objectContaining({ expectedRevision: 1 }),
          expect.objectContaining({ expectedRevision: 2 }),
        ]);
        if (state === 'stopped')
          await expect(port.transport.commit(commit)).resolves.toEqual(applied);
        expect(attachCount).toBe(1);
        await service.dispose();
        expect(clients[0].signal.aborted).toBe(true);
      } finally {
        port?.close();
        jest.useRealTimers();
      }
    },
  );

  /** A window's routed push on the real route and connection service. */
  function windowPush(): { push: () => Promise<string>; direct: () => number } {
    const sender = {
      id: 7,
      isDestroyed: (): boolean => false,
      on: (): void => undefined,
      removeListener: (): void => undefined,
    };
    const caller: Parameters<Service['get']>[0] = {
      principalId: 'local-desktop-user',
      clientInstanceId: 'electron-web-contents:7',
      authorityId: LOCAL_DESKTOP_AUTHORITY_ID,
      interfaceKind: 'desktop',
      grants: [],
    };
    const gitRoute = createDaemonGitWriteRoute({
      lifetime: createElectronDaemonCallerLifetime(),
      connections: () => service,
      hostContext: () => Promise.resolve({ authorityId: 'daemon-auth' }),
      workspaceType: () => 'single-repo',
      resolveWorktreeTargetIds: (projectId, worktreeId) => ({
        projectId,
        worktreeId,
      }),
      platform: 'darwin',
      selectable: new Set(['worker.git.push']),
      recovering: () => daemon.getHold() === 'recovery',
    });
    let direct = 0;
    const push = (): Promise<string> =>
      gitRoute.run(
        'worker.git.push',
        { workspaceId: 'project-a', worktreeId: 'worktree-a' },
        caller,
        { sender },
        () => Promise.resolve('sent'),
        () => {
          direct += 1;
          return Promise.resolve('in-process');
        },
      );
    return { push, direct: () => direct };
  }

  it('CAN-9912 pre-flight: W5 recovery refuses a window Git write whose fresh cached attach failure would run it in process', async () => {
    const { push, direct } = windowPush();
    // The window's attach times out: an unreachable daemon keeps the
    // in-process path, and the failure is cached for its key.
    attaches.push(timedOut);
    await expect(push()).resolves.toBe('in-process');
    expect(direct()).toBe(1);
    const attached = attachCount;
    // W5 recovery begins while that failure is still fresh. The next push
    // is refused, never run in process, and attaches nothing.
    daemon.beginRecovery();
    const refused = await refusal(push());
    expect(connection.isElectronDaemonRefusal(refused)).toBe(true);
    expect(direct()).toBe(1);
    expect(attachCount).toBe(attached);
  });

  it('CAN-9912 pre-flight: W5 recovery refuses a window Git write on a cached session whose lease is reconnecting', async () => {
    const { push, direct } = windowPush();
    await expect(push()).resolves.toBe('sent');
    // The window's socket drops; its replacement attach is held pending.
    const held = gate();
    attaches.push(async () => {
      await held.promise;
      return connect();
    });
    clients[0].drop();
    await turns();
    const attached = attachCount;
    try {
      // W5 recovery begins while owner cleanup is still pending. The cached
      // session's client getter reports connection_lost; that is a refusal
      // now, never the in-process path.
      daemon.beginRecovery();
      const refused = await refusal(push());
      expect(connection.isElectronDaemonRefusal(refused)).toBe(true);
      expect(connection.daemonUnreachableReason(refused)).toBeNull();
      expect(direct()).toBe(0);
      expect(attachCount).toBe(attached);
    } finally {
      held.open();
      await turns();
    }
  });

  it('CAN-9912 pre-flight: W5 recovery refuses a window Git write a live daemon does not advertise', async () => {
    const { push, direct } = windowPush();
    attaches.push(async () => {
      const client = await connect();
      client.manifest.has = (_kind, name): boolean =>
        name !== 'worker.git.push';
      return client;
    });
    // Outside recovery, a daemon without the write keeps the in-process path.
    await expect(push()).resolves.toBe('in-process');
    expect(direct()).toBe(1);
    const attached = attachCount;
    // During recovery the same live session refuses instead.
    daemon.beginRecovery();
    const refused = await refusal(push());
    expect(connection.isElectronDaemonRefusal(refused)).toBe(true);
    expect(direct()).toBe(1);
    expect(attachCount).toBe(attached);
  });

  it('CAN-9912 pre-flight: a cached daemon query rejects through catch after session close', async () => {
    // Closed alone, then closed with a W5 recovery begun (one-way, so last).
    for (const recovering of [false, true]) {
      const owner = new AbortController();
      const session = await service.get(
        callerFor(`electron-main:closed-${String(recovering)}`),
        owner.signal,
      );
      let registered: FakeClient | undefined;
      session.lease.register('test', (_lease, client) => {
        registered = client as unknown as FakeClient;
      });
      await until(() => registered !== undefined);
      const cached = fake(session);
      await session.close();
      if (recovering) daemon.beginRecovery();
      const queries = queried();
      for (const client of [cached, registered]) {
        if (client === undefined) throw new Error('No registered client.');
        let returned: unknown;
        // Called directly, with no async wrapper: a throw here escapes .catch().
        expect(() => {
          returned = client.query('core.files.read', {});
        }).not.toThrow();
        expect(returned).toBeInstanceOf(Promise);
        const error = await (returned as Promise<unknown>).catch(
          (caught: unknown) => caught,
        );
        // A pre-forward refusal is a tagged copy of the close reason, so it
        // never aliases the shared reason an in-flight call could still throw.
        expect(error).toBeInstanceOf(localRepositoryClient.CanopyClientError);
        expect((error as { payload: unknown }).payload).toEqual(
          (session.signal.reason as { payload: unknown }).payload,
        );
        expect(
          localRepositoryConnection.isElectronDaemonPreForwardRefusal(error),
        ).toBe(true);
        expect(error).toMatchObject({ payload: { kind: 'cancelled' } });
      }
      expect(queried()).toBe(queries);
      owner.abort();
    }
  });

  const holds = {
    restart_required: (): void => daemon.requireRestart('data_folder_shared'),
    stopped: (): void => daemon.stop(),
  } as const;

  it.each(['restart_required', 'stopped'] as const)(
    'CAN-9912 pre-flight: %s during the first attach starts no lease on the client it returns',
    async (state) => {
      const held = gate();
      attaches.push(async () => {
        await held.promise;
        return connect();
      });
      const owner = new AbortController();
      const pending = refusal(
        service.acquire(
          callerFor('electron-main:workspace-preflight'),
          owner.signal,
        ),
      );
      await until(() => attachCount === 1);
      holds[state]();
      held.open();
      const error = await pending;
      expect(connection.isElectronDaemonRefusal(error)).toBe(true);
      expect(connection.daemonUnreachableReason(error)).toBeNull();
      expect(attachCount).toBe(1);
      expect(clients[0].instruction).not.toHaveBeenCalled();
      expect(queried()).toBe(0);
      await until(() => clients[0].signal.aborted);
      owner.abort();
    },
  );

  it.each(['restart_required', 'stopped'] as const)(
    'CAN-9912 pre-flight: %s while the first lease acquire is pending starts no replacement attach when the client drops',
    async (state) => {
      const reply = gate();
      attaches.push(async () => {
        const client = await connect();
        client.acquireGate = reply.promise;
        return client;
      });
      const owner = new AbortController();
      const pending = refusal(
        service.acquire(
          callerFor('electron-main:workspace-preflight'),
          owner.signal,
        ),
      );
      await until(() =>
        clients[0]?.instruction.mock.calls.some(
          ([name]) => name === 'core.client.lease.acquire',
        ),
      );
      holds[state]();
      clients[0].drop();
      reply.open();
      const error = await pending;
      expect(connection.isElectronDaemonRefusal(error)).toBe(true);
      expect(connection.daemonUnreachableReason(error)).toBeNull();
      expect(attachCount).toBe(1);
      expect(clients).toHaveLength(1);
      expect(queried()).toBe(0);
      owner.abort();
    },
  );

  it.each(['restart_required', 'stopped'] as const)(
    'CAN-9912 pre-flight: %s while the first lease acquire is pending releases the lease the daemon then grants',
    async (state) => {
      // Only timers are fake, so the lease's renewal clock can run out here.
      jest.useFakeTimers({
        doNotFake: ['setImmediate', 'nextTick', 'queueMicrotask'],
      });
      try {
        const reply = gate();
        attaches.push(async () => {
          const client = await connect();
          client.acquireGate = reply.promise;
          return client;
        });
        // The route's owner: long-lived, never aborted by the refusal.
        const owner = new AbortController();
        const pending = refusal(
          service.acquire(
            callerFor('electron-main:workspace-preflight'),
            owner.signal,
          ),
        );
        await until(() =>
          clients[0]?.instruction.mock.calls.some(
            ([name]) => name === 'core.client.lease.acquire',
          ),
        );
        holds[state]();
        // The daemon grants the lease after the hold began.
        reply.open();
        const error = await pending;
        expect(connection.isElectronDaemonRefusal(error)).toBe(true);
        expect(connection.daemonUnreachableReason(error)).toBeNull();
        expect(clients[0].leased).toBe(true);
        const names = (): string[] =>
          clients[0].instruction.mock.calls.map(([name]) => name);
        await until(() => names().includes('core.client.lease.release'));
        await until(() => clients[0].signal.aborted);
        // Well past every renewal the granted lease asked for.
        jest.advanceTimersByTime(120_000);
        await turns();
        expect(names()).not.toContain('core.client.lease.renew');
        expect(attachCount).toBe(1);
        expect(queried()).toBe(0);
        expect(owner.signal.aborted).toBe(false);
        owner.abort();
      } finally {
        jest.useRealTimers();
      }
    },
  );

  it.each([
    ['restart_required', 'during the reached notification'],
    ['stopped', 'during the reached notification'],
    ['restart_required', 'after the attach returns, before setup resumes'],
    ['stopped', 'after the attach returns, before setup resumes'],
  ] as const)(
    'CAN-9912 pre-flight: %s %s sends no first lease acquire',
    async (state, when) => {
      onReachedHook = (): void => {
        onReachedHook = undefined;
        // Queued here, the hold lands once connect() returned its client
        // and before setup's await of the attach continues.
        if (when === 'during the reached notification') holds[state]();
        else queueMicrotask(() => holds[state]());
      };
      const owner = new AbortController();
      const error = await refusal(
        service.acquire(
          callerFor('electron-main:workspace-preflight'),
          owner.signal,
        ),
      );
      expect(connection.isElectronDaemonRefusal(error)).toBe(true);
      expect(connection.daemonUnreachableReason(error)).toBeNull();
      expect(attachCount).toBe(1);
      await until(() => clients[0].signal.aborted);
      expect(clients[0].instruction).not.toHaveBeenCalled();
      expect(queried()).toBe(0);
      expect(reachability).not.toContain('unreachable');
      expect(owner.signal.aborted).toBe(false);
      owner.abort();
    },
  );

  it.each(['restart_required', 'stopped'] as const)(
    'CAN-9912 pre-flight: a first attach that fails deadline_exceeded after %s began is refused, not reported as connect_timeout',
    async (state) => {
      const held = gate();
      attaches.push(async () => {
        await held.promise;
        return timedOut();
      });
      const owner = new AbortController();
      const pending = refusal(
        service.acquire(
          callerFor('electron-main:workspace-preflight'),
          owner.signal,
        ),
      );
      await until(() => attachCount === 1);
      holds[state]();
      held.open();
      const error = await pending;
      expect(connection.isElectronDaemonRefusal(error)).toBe(true);
      expect(connection.daemonUnreachableReason(error)).toBeNull();
      expect(reachability).not.toContain('unreachable');
      expect(clients).toHaveLength(0);
      expect(attachCount).toBe(1);
      owner.abort();
    },
  );

  it.each(['restart_required', 'stopped'] as const)(
    'CAN-9912 pre-flight: a first setup that runs out after %s began is refused, not reported as connect_timeout',
    async (state) => {
      jest.useFakeTimers({
        doNotFake: ['setImmediate', 'nextTick', 'queueMicrotask'],
      });
      const held = gate();
      try {
        attaches.push(async () => {
          await held.promise;
          return connect();
        });
        const owner = new AbortController();
        const pending = refusal(
          service.acquire(
            callerFor('electron-main:workspace-preflight'),
            owner.signal,
          ),
        );
        await until(() => attachCount === 1);
        holds[state]();
        // Past the setup bound while the attach is still under way.
        jest.advanceTimersByTime(30_000);
        const error = await pending;
        expect(connection.isElectronDaemonRefusal(error)).toBe(true);
        expect(connection.daemonUnreachableReason(error)).toBeNull();
        expect(reachability).not.toContain('unreachable');
        held.open();
        await turns();
        expect(clients[0]?.instruction).not.toHaveBeenCalled();
        expect(queried()).toBe(0);
        owner.abort();
      } finally {
        held.open();
        jest.useRealTimers();
      }
    },
  );
});

/*
 * CAN-9912: a W5 recovery that begins while an attach is already under way,
 * on main's real access, owner, connection and health modules, fresh for
 * each test. Only the trusted host, daemon discovery and the daemon clients
 * are fakes; each runs the production callbacks it is handed and checks no
 * signal or hold itself.
 */
describe('CAN-9912 W5 recovery stops an attach already under way', () => {
  const ACCESS = '../canopy-runtime/electron-daemon-access';
  const HEALTH = '../canopy-runtime/electron-daemon-health';
  const CONNECTION = '../canopy-runtime/electron-daemon-connection';
  const OWNER = '../canopy-runtime/electron-daemon-owner';
  const CONTROLLER = '../canopy-runtime/w5-recovery-controller';
  const MOCKED = [
    CONTROLLER,
    '../canopy-runtime/electron-daemon-host',
    '../canopy-runtime/electron-daemon-withdrawal',
    '../lib/w5-flip-gate',
    '@canopy/core-client/node',
    'node:timers/promises',
  ];
  const { CORE_RUNTIME_CLAIM_OWNER_CODES } = jest.requireActual<
    typeof RecoveryProtocolCanopyCore
  >('@canopy/protocol/canopy-core');

  interface Raw {
    readonly identity: { authorityId: string; profile: string };
    readonly signal: AbortSignal;
    readonly manifest: { has: () => boolean };
    readonly query: jest.Mock<Promise<unknown>, [string, unknown?]>;
    readonly instruction: jest.Mock<Promise<unknown>, [string, unknown?]>;
    readonly close: jest.Mock<Promise<void>, []>;
  }
  interface Modules {
    access: typeof localRepositoryAccess;
    health: typeof localRepositoryHealth;
    connection: typeof localRepositoryConnection;
    owner: typeof RecoveryDaemonOwner;
    client: typeof localRepositoryClient;
  }

  let dialed: Raw[] = [];
  let discoveries = 0;
  /** Discovery waits on this before it dials. */
  let discovery: Promise<void> = Promise.resolve();
  /** Runs as a dial returns its client. */
  let onDial: (() => void) | undefined;
  /** Runs as the takeover reads the claim descriptor, before it sends. */
  let onClaimRead: (() => void) | undefined;
  let claimReads = 0;
  /** Runs instead of the takeover's retry sleep. */
  let onSleep: (() => void) | undefined;
  /** Answers a claim instruction; resolves by default. */
  let claimReply: (() => Promise<unknown>) | undefined;
  /** Whether this app spawned the daemon, so its owner needs no takeover. */
  let spawned = false;
  const endpoint = { kind: 'socket', path: '/run/core.sock', auth: {} };

  function dial(): Promise<Raw> {
    const lifetime = new AbortController();
    const client: Raw = {
      identity: { authorityId: 'daemon-auth', profile: 'interface' },
      signal: lifetime.signal,
      manifest: { has: () => true },
      // Classification never passes here, so a head run stops after it.
      query: jest.fn<Promise<unknown>, [string, unknown?]>(() =>
        Promise.reject(new Error('Not served.')),
      ),
      instruction: jest.fn((name: string) =>
        name === 'core.runtime.claimOwner' && claimReply
          ? claimReply()
          : name === 'core.client.lease.acquire'
            ? Promise.resolve({
                leaseId: 'owner-lease',
                revision: 1,
                renewAfterMs: 15_000,
                expiresAt: new Date(Date.now() + 60_000).toISOString(),
              })
            : Promise.resolve({}),
      ),
      close: jest.fn(() => {
        lifetime.abort();
        return Promise.resolve();
      }),
    };
    dialed.push(client);
    onDial?.();
    return Promise.resolve(client);
  }
  const host = {
    authorityId: 'daemon-auth',
    launch: {
      dataRootHash: 'a'.repeat(64),
      ports: { descriptor: {}, supervisor: {} },
    },
    dispose: (): Promise<void> => Promise.resolve(),
    connect: jest.fn(dial),
    owner: {
      isSpawnedDaemon: (): Promise<boolean> => Promise.resolve(spawned),
      hasSpawned: (): boolean => false,
      claim: async (
        _signal: AbortSignal,
        send: (secret: string) => Promise<void>,
      ): Promise<void> => {
        claimReads += 1;
        onClaimRead?.();
        await send('b'.repeat(64));
      },
      connectClaim: jest.fn(dial),
      connect: jest.fn(dial),
    },
  };
  const caller = {
    principalId: 'local-desktop-user',
    clientInstanceId: 'electron-main:recovery',
    authorityId: 'daemon-auth',
    interfaceKind: 'desktop' as const,
    grants: ['core.workspace.localRepository.read' as const],
  };
  const claims = (): number =>
    dialed
      .flatMap((client) => client.instruction.mock.calls)
      .filter(([name]) => name === 'core.runtime.claimOwner').length;
  const settled = (promise: Promise<unknown>): Promise<unknown> =>
    promise.then(
      () => null,
      (error: unknown) => error,
    );
  async function until(ready: () => boolean): Promise<void> {
    for (let turn = 0; turn < 400 && !ready(); turn += 1)
      await new Promise((resolve) => setImmediate(resolve));
    expect(ready()).toBe(true);
  }

  async function withModules(
    run: (modules: Modules) => Promise<void>,
  ): Promise<void> {
    await jest.isolateModulesAsync(async () => {
      const modules: Modules = {
        access: jest.requireActual<Modules['access']>(ACCESS),
        health: jest.requireActual<Modules['health']>(HEALTH),
        connection: jest.requireActual<Modules['connection']>(CONNECTION),
        owner: jest.requireActual<Modules['owner']>(OWNER),
        client: jest.requireActual<Modules['client']>('@canopy/core-client'),
      };
      try {
        await run(modules);
      } finally {
        await modules.owner.disposeDaemonPipelineOwner();
        await modules.access.disposeElectronDaemonConnections();
      }
    });
  }

  beforeEach(() => {
    dialed = [];
    discoveries = 0;
    discovery = Promise.resolve();
    onDial = undefined;
    onClaimRead = undefined;
    claimReads = 0;
    onSleep = undefined;
    claimReply = undefined;
    spawned = false;
    host.connect.mockClear();
    host.owner.connectClaim.mockClear();
    host.owner.connect.mockClear();
    jest.doMock('../canopy-runtime/electron-daemon-host', () => ({
      ...jest.requireActual<object>('../canopy-runtime/electron-daemon-host'),
      createElectronDaemonHost: (): Promise<unknown> => Promise.resolve(host),
    }));
    jest.doMock('../canopy-runtime/electron-daemon-withdrawal', () => ({
      ...jest.requireActual<object>(
        '../canopy-runtime/electron-daemon-withdrawal',
      ),
      isWindowsDaemonAttach: (): boolean => false,
    }));
    jest.doMock('../lib/w5-flip-gate', () => ({
      ...jest.requireActual<object>('../lib/w5-flip-gate'),
      isW5DaemonFlipCompiled: (): boolean => true,
    }));
    type Dial = (endpoint: unknown, setup: unknown) => Promise<unknown>;
    jest.doMock('@canopy/core-client/node', () => ({
      ...jest.requireActual<object>('@canopy/core-client/node'),
      isAnotherCanopyBuild: (): boolean => false,
      probeCanopyDaemon: async (options: {
        signal: AbortSignal;
        connect: Dial;
      }): Promise<unknown> => {
        discoveries += 1;
        await discovery;
        return {
          kind: 'live',
          descriptor: {},
          value: await options.connect(endpoint, {
            timeoutMs: 1_000,
            signal: options.signal,
          }),
        };
      },
      attachOrStartCanopyDaemon: async (options: {
        signal: AbortSignal;
        attach: Dial;
      }): Promise<unknown> => {
        discoveries += 1;
        await discovery;
        return {
          started: false,
          descriptor: {},
          value: await options.attach(endpoint, {
            timeoutMs: 1_000,
            signal: options.signal,
          }),
        };
      },
    }));
    jest.doMock('node:timers/promises', () => {
      const actual = jest.requireActual<{
        setTimeout: (...args: unknown[]) => Promise<unknown>;
      }>('node:timers/promises');
      return {
        ...actual,
        setTimeout: (...args: unknown[]): Promise<unknown> => {
          if (!onSleep) return actual.setTimeout(...args);
          onSleep();
          return Promise.resolve(args[1]);
        },
      };
    });
  });

  afterEach(() => {
    for (const name of MOCKED) jest.dontMock(name);
  });

  /** The probe path, or the launcher path a pending W5 handoff allows. */
  const paths = ['probe', 'launcher'] as const;

  it.each(paths)(
    'CAN-9912: W5 recovery during discovery prevents the shared dial and capability reads (%s)',
    async (path) => {
      await withModules(async ({ access, health, connection }) => {
        if (path === 'launcher') access.noteElectronW5Handoff('pending');
        let open = (): void => undefined;
        discovery = new Promise<void>((resolve) => (open = resolve));
        const owner = new AbortController();
        const pending = settled(
          access.getElectronDaemonConnections().get(caller, owner.signal),
        );
        await until(() => discoveries === 1);
        health.getElectronDaemonHealth().beginRecovery();
        open();
        const error = await pending;
        expect(host.connect).not.toHaveBeenCalled();
        expect(dialed).toHaveLength(0);
        expect(discoveries).toBe(1);
        expect(connection.isElectronDaemonRefusal(error)).toBe(true);
        expect(connection.daemonUnreachableReason(error)).toBeNull();
        owner.abort();
      });
    },
  );

  it.each(paths)(
    'CAN-9912: W5 recovery as the shared dial returns sends no capability read or lease (%s)',
    async (path) => {
      await withModules(async ({ access, health, connection }) => {
        if (path === 'launcher') access.noteElectronW5Handoff('pending');
        onDial = (): void => health.getElectronDaemonHealth().beginRecovery();
        const owner = new AbortController();
        const error = await settled(
          access.getElectronDaemonConnections().get(caller, owner.signal),
        );
        expect(dialed).toHaveLength(1);
        expect(dialed[0].query).not.toHaveBeenCalled();
        expect(dialed[0].instruction).not.toHaveBeenCalled();
        expect(dialed[0].close).toHaveBeenCalled();
        expect(discoveries).toBe(1);
        expect(connection.isElectronDaemonRefusal(error)).toBe(true);
        expect(connection.daemonUnreachableReason(error)).toBeNull();
        owner.abort();
      });
    },
  );

  it.each(['descriptor read', 'retry wait'] as const)(
    'CAN-9912: W5 recovery stops owner takeover during its %s without another claim',
    async (row) => {
      await withModules(async ({ owner, health, connection, client }) => {
        const recover = (): void =>
          health.getElectronDaemonHealth().beginRecovery();
        if (row === 'descriptor read') onClaimRead = recover;
        else {
          claimReply = (): Promise<never> =>
            Promise.reject(
              new client.CanopyClientError({
                kind: 'unavailable',
                code: CORE_RUNTIME_CLAIM_OWNER_CODES.ownerUnknown,
                message: 'Refused.',
                retry: { kind: 'same_request', delayMs: 2000 },
              }),
            );
          onSleep = recover;
        }
        const error = await settled(owner.getDaemonPipelineOwnerClient());
        expect(claims()).toBe(row === 'descriptor read' ? 0 : 1);
        expect(claimReads).toBe(1);
        expect(host.owner.connectClaim).toHaveBeenCalledTimes(1);
        expect(dialed[0].close).toHaveBeenCalledTimes(1);
        expect(host.owner.connect).not.toHaveBeenCalled();
        expect(connection.isElectronDaemonRefusal(error)).toBe(true);
      });
    },
  );

  it('CAN-9912: W5 quiesce releases an active owner session lease and closes its socket', async () => {
    spawned = true;
    await withModules(async ({ owner, health }) => {
      let ports: RecoveryW5Controller.W5RecoveryControllerPorts | undefined;
      jest.doMock(CONTROLLER, () => {
        const actual =
          jest.requireActual<typeof RecoveryW5Controller>(CONTROLLER);
        return {
          ...actual,
          createW5RecoveryController: (
            given: RecoveryW5Controller.W5RecoveryControllerPorts,
          ): RecoveryW5Controller.W5RecoveryController => {
            ports = given;
            return actual.createW5RecoveryController(given);
          },
        };
      });
      jest
        .requireActual<
          typeof RecoveryDesktopW5
        >('../canopy-runtime/desktop-w5-recovery')
        .getDesktopW5RecoveryController();
      const session = await owner.getDaemonOwnerSession();
      expect(session.lease.state).toBe('active');
      expect(host.owner.connect).toHaveBeenCalledTimes(1);
      const [raw] = dialed;
      const sent = (name: string): unknown[] =>
        raw.instruction.mock.calls
          .filter(([called]) => called === name)
          .map(([, params]) => params);
      expect(sent('core.client.lease.acquire')).toHaveLength(1);
      await ports?.quiesce();
      expect(ports).toBeDefined();
      expect(health.getElectronDaemonHealth().getHold()).toBe('recovery');
      // Released by bounded cleanup, never renewed, and its socket closed.
      expect(sent('core.client.lease.release')).toEqual([
        { reason: 'normal_shutdown' },
      ]);
      expect(sent('core.client.lease.renew')).toEqual([]);
      expect(raw.close).toHaveBeenCalled();
      expect(raw.signal.aborted).toBe(true);
      expect(owner.daemonOwnerLifetime().aborted).toBe(true);
    });
  });
});

/*
 * CAN-9912: repo:browse and repo:add-local. The native folder picker stays in
 * Electron; the folder check (Git checkout or not, its repository name) is
 * the daemon's core.workspace.localRepository.selection.resolve on main's
 * proven peer session, on darwin, linux and win32. Main runs no Git check
 * for either channel: an unreachable, latched or unadvertising daemon is
 * refused as unavailable and a daemon refusal is the answer. The daemon
 * handler answers as main's validateAndReturnRepo and
 * resolveBrowsedRepoSelection did, on real checkouts.
 */
describe('repo:browse and repo:add-local resolve the folder on the daemon (CAN-9912)', () => {
  const access = localRepositoryAccess;
  const daemonHealth = localRepositoryHealth;
  const { CanopyClientError } = localRepositoryClient;
  const { markUnreachable } = localRepositoryConnection;
  const route = localRepositoryRoute;
  const RESOLVE = 'core.workspace.localRepository.selection.resolve';
  // The real host, read before beforeEach mocks hostPlatformOperatingSystem.
  const daemonHostOs = localRepositoryPlatform.hostPlatformOperatingSystem();

  /**
   * `git rev-parse` as the daemon's read host runs it: in `cwd`, or entering
   * the read's `directory` with -C and untranslated messages. Git's own
   * non-zero exit is exit_status with its code, flagged directoryUnentered
   * when Git could not enter the -C folder, and a folder Node cannot start
   * Git in is git_unavailable.
   */
  function hostGitRead(
    read: { readonly kind: string; readonly directory?: string },
    cwd: string,
  ): Promise<string> {
    const flag =
      read.kind === 'git-dir'
        ? '--git-dir'
        : read.kind === 'toplevel'
          ? '--show-toplevel'
          : undefined;
    if (!flag) throw new Error(`unexpected git read ${read.kind}`);
    try {
      return Promise.resolve(
        execFileSync(
          'git',
          [
            ...(read.directory === undefined ? [] : ['-C', read.directory]),
            'rev-parse',
            flag,
          ],
          {
            cwd,
            stdio: 'pipe',
            encoding: 'utf8',
            env: { ...process.env, LC_ALL: 'C', LANGUAGE: undefined },
          },
        ).trim(),
      );
    } catch (error) {
      const status: unknown = Reflect.get(Object(error), 'status');
      const stderr = String(Reflect.get(Object(error), 'stderr') ?? '');
      return Promise.reject(
        typeof status === 'number'
          ? new GitRepositoryReadError('exit_status', {
              exitCode: status,
              directoryUnentered:
                read.directory !== undefined &&
                status === 128 &&
                stderr.includes(GIT_DIRECTORY_ENTRY_FAILURE),
            })
          : new GitRepositoryReadError('git_unavailable'),
      );
    }
  }

  const mockGet = jest.fn<Promise<{ client: unknown }>, [unknown, unknown]>();
  const mockFail = jest.fn();
  const mockNoteFallback = jest.fn();
  const mockDialog = jest.fn<
    Promise<{ canceled: boolean; filePaths: string[] }>,
    [unknown, unknown]
  >();
  let latched = false;
  let os: 'darwin' | 'linux' | 'win32' = 'darwin';
  const spies: jest.SpyInstance[] = [];
  let inProcessGit: jest.SpyInstance[] = [];

  function session(
    query: jest.Mock,
    advertised: readonly string[] = [RESOLVE],
  ): { client: unknown } {
    const ops = new Set(advertised);
    return {
      client: {
        signal: new AbortController().signal,
        manifest: { has: (_kind: string, name: string) => ops.has(name) },
        query,
      },
    };
  }

  function invoke(channel: string, request?: unknown): Promise<Outcome> {
    const handler = mockHandlers.get(channel);
    if (!handler) throw new Error(`${channel} was not registered`);
    return settle(() => handler({}, request));
  }

  const unavailable = {
    error: {
      name: 'CanopyOperationError',
      message:
        "The app's background service is unavailable. Try again in a moment.",
    },
  };

  beforeEach(() => {
    mockGet.mockReset();
    mockFail.mockReset();
    mockNoteFallback.mockReset();
    mockDialog.mockReset();
    latched = false;
    os = 'darwin';
    route.resetDaemonLocalRepositorySessionForTests();
    spies.push(
      jest.spyOn(access, 'getElectronDaemonConnections').mockImplementation(
        () =>
          ({
            acquire: async (caller: unknown, signal: unknown) => {
              if (latched)
                throw localRepositoryConnection.electronDaemonRefusal();
              return {
                session: await mockGet(caller, signal),
                generation: 1,
                fail: mockFail,
              };
            },
          }) as unknown as ReturnType<
            typeof access.getElectronDaemonConnections
          >,
      ),
      jest
        .spyOn(access, 'getElectronDaemonFilesContext')
        .mockResolvedValue({ authorityId: 'daemon-auth' } as never),
      jest.spyOn(daemonHealth, 'getElectronDaemonHealth').mockImplementation(
        () =>
          ({
            isLatched: () => latched,
            getHold: () => 'none',
            getRetrySequence: () => 0,
            setConsumerEnabled: jest.fn(),
            noteFallback: mockNoteFallback,
          }) as unknown as ReturnType<
            typeof daemonHealth.getElectronDaemonHealth
          >,
      ),
      jest
        .spyOn(localRepositoryPlatform, 'hostPlatformOperatingSystem')
        .mockImplementation(() => os),
      jest
        .spyOn(repoSelectionDialog, 'showOpenDialogForEvent')
        .mockImplementation((event, options) => mockDialog(event, options)),
    );
    inProcessGit = [
      jest.spyOn(repoSelectionInProcessGit, 'isGitRepo'),
      jest.spyOn(repoSelectionInProcessGit, 'getRepoName'),
    ];
  });

  afterEach(() => {
    // Main runs no Git check of its own for either channel.
    for (const spy of inProcessGit.splice(0)) {
      expect(spy).not.toHaveBeenCalled();
      spy.mockRestore();
    }
    for (const spy of spies.splice(0)) spy.mockRestore();
    route.resetDaemonLocalRepositorySessionForTests();
  });

  it('sends the picked or typed folder to selection.resolve on darwin, linux and win32 under the peer-only grant', async () => {
    const query = jest.fn((_name: string, params: { repoPath: string }) =>
      Promise.resolve({ name: 'widget', path: params.repoPath }),
    );
    mockGet.mockResolvedValue(session(query));
    mockDialog.mockResolvedValue({
      canceled: false,
      filePaths: ['/work/widget'],
    });
    for (const host of ['darwin', 'linux', 'win32'] as const) {
      os = host;
      for (const request of [undefined, {}, { allowNonGit: true }]) {
        expect(await invoke(IPC_CHANNELS.repoBrowse, request)).toEqual({
          json: '{"name":"widget","path":"/work/widget"}',
        });
      }
      expect(await invoke(IPC_CHANNELS.repoAddLocal, '/typed/widget')).toEqual({
        json: '{"name":"widget","path":"/typed/widget"}',
      });
    }
    expect(query.mock.calls).toEqual(
      Array.from({ length: 3 }).flatMap(() => [
        [RESOLVE, { repoPath: '/work/widget', allowNonGit: false }],
        [RESOLVE, { repoPath: '/work/widget', allowNonGit: false }],
        [RESOLVE, { repoPath: '/work/widget', allowNonGit: true }],
        [RESOLVE, { repoPath: '/typed/widget', allowNonGit: false }],
      ]),
    );
    expect(mockDialog.mock.calls[0][1]).toEqual({
      title: 'Select local repository',
      properties: ['openDirectory'],
    });
    // This computer's own windows check on their own session.
    expect(mockGet.mock.calls[0][0]).toMatchObject({
      clientInstanceId: 'electron-main:workspace-preflight',
      authorityId: 'daemon-auth',
      interfaceKind: 'desktop',
      grants: ['core.workspace.localRepository.read'],
    });
    // A path that is not a string reaches the daemon empty, for its
    // invalidPath refusal.
    query.mockClear();
    for (const typed of [undefined, 42, { path: '/x' }])
      await invoke(IPC_CHANNELS.repoAddLocal, typed);
    expect(query.mock.calls).toEqual(
      Array.from({ length: 3 }, () => [
        RESOLVE,
        { repoPath: '', allowNonGit: false },
      ]),
    );
  });

  it("holds Remote Control checks to the pre-flight allowances and never lets them use up this computer's picks", async () => {
    const releases: Array<() => void> = [];
    const query = jest.fn(
      (_name: string, params: { repoPath: string }) =>
        new Promise((resolve) => {
          releases.push(() =>
            resolve({ name: 'widget', path: params.repoPath }),
          );
        }),
    );
    mockGet.mockResolvedValue(session(query));
    mockDialog.mockResolvedValue({
      canceled: false,
      filePaths: ['/work/widget'],
    });
    spies.push(
      jest
        .spyOn(repoSelectionBridge, 'resolveRemoteBridgeSender')
        .mockImplementation(({ id }) => (id === 7 ? 'controller-a' : null)),
    );
    const remote = { sender: { id: 7 } };
    const fromRemote = (
      channel: string,
      request?: unknown,
    ): Promise<unknown> => {
      const handler = mockHandlers.get(channel);
      if (!handler) throw new Error(`${channel} was not registered`);
      return handler(remote, request);
    };
    const settled = async (calls: number): Promise<void> => {
      while (query.mock.calls.length < calls)
        await new Promise((resolve) => setImmediate(resolve));
    };
    const held = [
      fromRemote(IPC_CHANNELS.repoAddLocal, '/remote/one'),
      fromRemote(IPC_CHANNELS.repoBrowse, { allowNonGit: true }),
    ];
    await settled(2);
    // A third check from the same controller is refused at once.
    expect(
      await settle(() => fromRemote(IPC_CHANNELS.repoAddLocal, '/remote/two')),
    ).toEqual({
      error: {
        name: 'CanopyOperationError',
        message: 'Too many project checks are running. Try again in a moment.',
      },
    });
    // This computer's own picks still reach the daemon, on their own session.
    held.push(
      invoke(IPC_CHANNELS.repoBrowse),
      invoke(IPC_CHANNELS.repoAddLocal, '/local/widget'),
    );
    await settled(4);
    expect(
      mockGet.mock.calls.map(([caller]): unknown =>
        Reflect.get(Object(caller), 'clientInstanceId'),
      ),
    ).toEqual([
      'electron-main:local-repositories',
      'electron-main:local-repositories',
      'electron-main:workspace-preflight',
      'electron-main:workspace-preflight',
    ]);
    const sent = query.mock.calls.map(([, params]) => params);
    expect(sent.slice(0, 2)).toEqual([
      { repoPath: '/remote/one', allowNonGit: false },
      { repoPath: '/work/widget', allowNonGit: true },
    ]);
    // The local browse waits on its picker, so the two local checks may
    // arrive in either order.
    expect(sent.slice(2)).toHaveLength(2);
    expect(sent.slice(2)).toEqual(
      expect.arrayContaining([
        { repoPath: '/work/widget', allowNonGit: false },
        { repoPath: '/local/widget', allowNonGit: false },
      ]),
    );
    // The picker still opens for the controller's own device.
    expect(mockDialog.mock.calls[0][0]).toBe(remote);
    for (const release of releases) release();
    await Promise.all(held);
    // A controller whose bridge closes while its picker is open gets no
    // answer, and its pick never falls through to this computer's session.
    let bridgeOpen = true;
    mockDialog.mockImplementationOnce(() => {
      bridgeOpen = false;
      return Promise.resolve({ canceled: false, filePaths: ['/work/late'] });
    });
    jest
      .mocked(repoSelectionBridge.resolveRemoteBridgeSender)
      .mockImplementation(({ id }) =>
        id === 7 && bridgeOpen ? 'controller-a' : null,
      );
    const calls = query.mock.calls.length;
    expect(await fromRemote(IPC_CHANNELS.repoBrowse)).toBeNull();
    expect(query.mock.calls.length).toBe(calls);
  });

  it('answers null for a cancelled picker without asking the daemon', async () => {
    for (const result of [
      { canceled: true, filePaths: ['/work/widget'] },
      { canceled: false, filePaths: [] },
    ]) {
      mockDialog.mockResolvedValueOnce(result);
      expect(
        await invoke(IPC_CHANNELS.repoBrowse, { allowNonGit: true }),
      ).toEqual({ json: 'null' });
    }
    expect(mockGet).not.toHaveBeenCalled();
  });

  it('fails closed as unavailable and passes daemon refusals through, checking nothing in process', async () => {
    mockDialog.mockResolvedValue({
      canceled: false,
      filePaths: ['/work/widget'],
    });

    latched = true;
    expect(await invoke(IPC_CHANNELS.repoBrowse)).toMatchObject(unavailable);
    expect(
      await invoke(IPC_CHANNELS.repoAddLocal, '/work/widget'),
    ).toMatchObject(unavailable);
    expect(mockGet).not.toHaveBeenCalled();
    latched = false;

    mockGet.mockRejectedValueOnce(
      markUnreachable(new Error('dial failed'), 'connect_timeout'),
    );
    expect(
      await invoke(IPC_CHANNELS.repoAddLocal, '/work/widget'),
    ).toMatchObject(unavailable);
    expect(mockNoteFallback).toHaveBeenCalledWith(
      'local_repositories',
      'connect_timeout',
    );

    const unadvertised = jest.fn();
    mockGet.mockResolvedValueOnce(session(unadvertised, []));
    expect(
      await invoke(IPC_CHANNELS.repoBrowse, { allowNonGit: true }),
    ).toMatchObject(unavailable);
    expect(unadvertised).not.toHaveBeenCalled();

    // An unselected host is refused before any session.
    os = 'freebsd' as never;
    expect(
      await invoke(IPC_CHANNELS.repoAddLocal, '/work/widget'),
    ).toMatchObject(unavailable);
    os = 'win32';

    for (const [code, kind, message] of [
      [
        'core.workspace.localRepository.notGitRepository',
        'failed_precondition',
        'Selected directory is not a git repository',
      ],
      [
        'core.workspace.localRepository.invalidPath',
        'invalid_argument',
        'Repository path must be an absolute path',
      ],
    ] as const) {
      mockGet.mockResolvedValueOnce(
        session(
          jest.fn().mockRejectedValueOnce(
            new CanopyClientError({
              kind,
              code,
              message,
              retry: { kind: 'never' },
            }),
          ),
        ),
      );
      expect(
        await invoke(IPC_CHANNELS.repoAddLocal, 'relative/widget'),
      ).toEqual({ error: { name: 'CanopyOperationError', message } });
    }
  });

  it('presents outage and daemon folder-check refusals as retryable service unavailability (no restart), never an unexpected failure', async () => {
    const { toIpcRejection } = await import('../ipc/app-error-rejection');
    const { decodeIpcAppError, formatIpcLegacyError } =
      await import('@canopy/protocol/app-errors/ipc-rejection');
    mockDialog.mockResolvedValue({
      canceled: false,
      filePaths: ['/work/widget'],
    });
    const present = async (
      channel: string,
      request: unknown,
    ): Promise<unknown> => {
      const handler = mockHandlers.get(channel);
      if (!handler) throw new Error(`${channel} was not registered`);
      let thrown: unknown;
      try {
        await handler({}, request);
      } catch (error) {
        thrown = error;
      }
      // The rejection the renderer decodes, as Electron's invoke wraps it.
      const rejection = toIpcRejection(channel, thrown);
      const decoded = decodeIpcAppError(
        formatIpcLegacyError(
          channel,
          `${rejection.name}: ${rejection.message}`,
        ),
      );
      const code: unknown = Reflect.get(Object(decoded?.appError), 'code');
      return {
        code,
        operationFailure: decoded?.operationFailure,
      };
    };
    const channels = [
      [IPC_CHANNELS.repoBrowse, { allowNonGit: true }],
      [IPC_CHANNELS.repoAddLocal, '/work/widget'],
    ] as const;

    latched = true;
    const outagePresented: Record<string, unknown> = {};
    for (const [channel, request] of channels)
      outagePresented[channel] = await present(channel, request);
    latched = false;

    const daemonCheckPresented: Record<string, unknown> = {};
    for (const [label, payload] of [
      [
        'checkFailed',
        {
          kind: 'unavailable',
          code: 'core.workspace.localRepository.checkFailed',
          message:
            'Could not check the folder with Git. Try again in a moment.',
          details: { effects: 'none' },
          retry: { kind: 'same_request' },
        },
      ],
      [
        'checkTimedOut',
        {
          kind: 'deadline_exceeded',
          code: 'core.workspace.localRepository.checkTimedOut',
          message: 'Checking the folder took too long. Try again in a moment.',
          details: { effects: 'none' },
          retry: { kind: 'same_request' },
        },
      ],
    ] as const) {
      for (const [channel, request] of channels) {
        mockGet.mockResolvedValueOnce(
          session(
            jest.fn().mockRejectedValueOnce(new CanopyClientError(payload)),
          ),
        );
        daemonCheckPresented[`${label} ${channel}`] = await present(
          channel,
          request,
        );
      }
    }

    const outage = {
      code: 'external.service_unavailable',
      operationFailure: {
        status: 'unavailable',
        code: 'core.workspace.localRepository.daemonUnavailable',
        retry: { kind: 'same_request' },
        effects: 'none',
      },
    };
    const checkFailed = {
      code: 'external.service_unavailable',
      operationFailure: {
        status: 'unavailable',
        code: 'core.workspace.localRepository.checkFailed',
        retry: { kind: 'same_request' },
        effects: 'none',
      },
    };
    const checkTimedOut = {
      code: 'external.service_unavailable',
      operationFailure: {
        status: 'deadline_exceeded',
        code: 'core.workspace.localRepository.checkTimedOut',
        retry: { kind: 'same_request' },
        effects: 'none',
      },
    };
    expect({ outagePresented, daemonCheckPresented }).toEqual({
      outagePresented: {
        [IPC_CHANNELS.repoBrowse]: outage,
        [IPC_CHANNELS.repoAddLocal]: outage,
      },
      daemonCheckPresented: {
        [`checkFailed ${IPC_CHANNELS.repoBrowse}`]: checkFailed,
        [`checkFailed ${IPC_CHANNELS.repoAddLocal}`]: checkFailed,
        [`checkTimedOut ${IPC_CHANNELS.repoBrowse}`]: checkTimedOut,
        [`checkTimedOut ${IPC_CHANNELS.repoAddLocal}`]: checkTimedOut,
      },
    });
  });

  it('answers on the daemon as main did, on real checkouts', async () => {
    let slowGit: 'git-dir' | 'toplevel' | null = null;
    const { queries } = createDaemonLocalRepositoryModule({
      platform: daemonHostOs,
      dataRoot: dataDir,
      git: {
        read: (read, cwd) => {
          if (read.kind === slowGit)
            throw new GitRepositoryReadError('timeout');
          return hostGitRead(read, cwd);
        },
      },
      canopyJson: { read: () => Promise.resolve({ kind: 'missing' }) },
      gitTimeoutMs: 30_000,
    }).handlers;
    const plain = join(dir, 'selection-plain-folder');
    mkdirSync(plain, { recursive: true });
    const resolve = (
      repoPath: unknown,
      allowNonGit: boolean,
    ): Promise<Outcome> =>
      settle(() =>
        Promise.resolve(
          queries[RESOLVE](
            { repoPath, allowNonGit },
            {
              requestId: 'selection',
              metadata: {},
              signal: new AbortController().signal,
              caller: desktopCaller,
            },
          ),
        ),
      );
    const outcomes: Record<string, Outcome> = {};
    for (const allowNonGit of [false, true]) {
      outcomes[`checkout ${allowNonGit}`] = await resolve(
        repos.single,
        allowNonGit,
      );
      outcomes[`subfolder ${allowNonGit}`] = await resolve(
        join(repos.single, 'sub'),
        allowNonGit,
      );
      outcomes[`plain ${allowNonGit}`] = await resolve(plain, allowNonGit);
      outcomes[`missing ${allowNonGit}`] = await resolve(
        join(dir, 'selection-missing'),
        allowNonGit,
      );
      outcomes[`relative ${allowNonGit}`] = await resolve(
        'clones/single',
        allowNonGit,
      );
      outcomes[`empty ${allowNonGit}`] = await resolve('', allowNonGit);
    }
    // A drive or file system root that is not a checkout answers an empty
    // name, as main did.
    outcomes['root true'] = await resolve('/', true);
    // A probe that runs out of time is a retryable refusal: never a Cowork
    // folder, never "not a git repository".
    slowGit = 'git-dir';
    outcomes['timeout false'] = await resolve(plain, false);
    outcomes['timeout true'] = await resolve(plain, true);
    // The second probe shares the budget and refuses the same way.
    slowGit = 'toplevel';
    outcomes['toplevel timeout'] = await resolve(repos.single, false);
    await expect(
      Promise.resolve(
        queries[RESOLVE](
          { repoPath: repos.single, allowNonGit: true },
          {
            requestId: 'selection',
            metadata: {},
            signal: new AbortController().signal,
            caller: desktopCaller,
          },
        ),
      ),
    ).rejects.toMatchObject({
      payload: {
        kind: 'deadline_exceeded',
        code: 'core.workspace.localRepository.checkTimedOut',
        details: { effects: 'none' },
        retry: { kind: 'same_request' },
      },
    });
    slowGit = null;
    const notGit = {
      error: {
        name: 'CanopyOperationError',
        message: 'Selected directory is not a git repository',
      },
    };
    const invalidPath = {
      error: {
        name: 'CanopyOperationError',
        message: 'Repository path must be an absolute path',
      },
    };
    const tooLong = {
      error: {
        name: 'CanopyOperationError',
        message: 'Checking the folder took too long. Try again in a moment.',
      },
    };
    expect(outcomes).toEqual({
      'checkout false': {
        json: '{"name":"single","path":"<root>/clones/single"}',
      },
      'subfolder false': {
        json: '{"name":"single","path":"<root>/clones/single/sub"}',
      },
      'plain false': notGit,
      'missing false': notGit,
      'relative false': invalidPath,
      'empty false': invalidPath,
      'checkout true': {
        json: '{"name":"single","path":"<root>/clones/single"}',
      },
      'subfolder true': {
        json: '{"name":"single","path":"<root>/clones/single/sub"}',
      },
      'plain true': {
        json: '{"name":"selection-plain-folder","path":"<root>/selection-plain-folder"}',
      },
      'missing true': {
        json: '{"name":"selection-missing","path":"<root>/selection-missing"}',
      },
      'relative true': invalidPath,
      'empty true': invalidPath,
      'root true': { json: '{"name":"","path":"/"}' },
      'timeout false': tooLong,
      'timeout true': tooLong,
      'toplevel timeout': tooLong,
    });
  });

  it("counts only Git's own answer or a missing folder as not a checkout; any other Git failure is a retryable refusal", async () => {
    // The failure the next probe of this kind reports, else the real answer.
    let failing: { kind: string; error: Error } | null = null;
    const { queries } = createDaemonLocalRepositoryModule({
      platform: daemonHostOs,
      dataRoot: dataDir,
      git: {
        read: (read, cwd) =>
          failing?.kind === read.kind
            ? Promise.reject(failing.error)
            : hostGitRead(read, cwd),
      },
      canopyJson: { read: () => Promise.resolve({ kind: 'missing' }) },
      gitTimeoutMs: 30_000,
    }).handlers;
    const plain = join(dir, 'selection-failure-plain');
    mkdirSync(plain, { recursive: true });
    const missing = join(dir, 'selection-failure-missing');
    const resolve = async (
      repoPath: string,
      allowNonGit: boolean,
    ): Promise<unknown> => {
      try {
        return await queries[RESOLVE](
          { repoPath, allowNonGit },
          {
            requestId: 'selection',
            metadata: {},
            signal: new AbortController().signal,
            caller: desktopCaller,
          },
        );
      } catch (error) {
        const payload = Reflect.get(Object(error), 'payload') as {
          kind: string;
          code?: string;
          message: string;
          details?: { effects?: string };
          retry: { kind: string };
        };
        return [
          payload.kind,
          payload.code,
          payload.retry.kind,
          payload.details?.effects,
          payload.message,
        ];
      }
    };
    const refused = [
      'unavailable',
      'core.workspace.localRepository.checkFailed',
      'same_request',
      'none',
      'Could not check the folder with Git. Try again in a moment.',
    ];
    const tooLong = [
      'deadline_exceeded',
      'core.workspace.localRepository.checkTimedOut',
      'same_request',
      'none',
      'Checking the folder took too long. Try again in a moment.',
    ];
    const hostFailures: Array<[string, GitRepositoryReadError]> = [
      ['git_unavailable', new GitRepositoryReadError('git_unavailable')],
      ['selection_rejected', new GitRepositoryReadError('selection_rejected')],
      ['environment_invalid', new GitRepositoryReadError('environment_invalid')], // prettier-ignore
      ['output_limit', new GitRepositoryReadError('output_limit')],
      ['stopped', new GitRepositoryReadError('stopped')],
      ['cleanup_unconfirmed', new GitRepositoryReadError('cleanup_unconfirmed')], // prettier-ignore
      // Git ended by a signal gave no answer.
      ['signalled', new GitRepositoryReadError('exit_status', { exitCode: null })], // prettier-ignore
    ];
    const outcomes: Record<string, unknown> = {};
    for (const [label, error] of hostFailures)
      for (const allowNonGit of [false, true]) {
        // A real checkout and a plain folder alike: Git did not answer.
        failing = { kind: 'git-dir', error };
        outcomes[`${label} git-dir checkout ${allowNonGit}`] = await resolve(
          repos.single,
          allowNonGit,
        );
        outcomes[`${label} git-dir plain ${allowNonGit}`] = await resolve(
          plain,
          allowNonGit,
        );
        failing = { kind: 'toplevel', error };
        outcomes[`${label} toplevel ${allowNonGit}`] = await resolve(
          repos.single,
          allowNonGit,
        );
      }
    // A Windows command that ran out of time and whose cleanup then failed
    // is still out of time, on either probe.
    for (const expired of ['timeout', 'deadline_exceeded'] as const)
      for (const kind of ['git-dir', 'toplevel']) {
        failing = {
          kind,
          error: new GitRepositoryReadError('cleanup_unconfirmed', {
            expired,
          }),
        };
        outcomes[`expired ${expired} ${kind}`] = await resolve(
          repos.single,
          true,
        );
      }
    // A missing folder is not a checkout, whatever starting Git there said.
    failing = {
      kind: 'git-dir',
      error: new GitRepositoryReadError('git_unavailable'),
    };
    outcomes['missing false'] = await resolve(missing, false);
    outcomes['missing true'] = await resolve(missing, true);
    // Git could not enter the folder (EACCES, a dropped share): never its
    // answer. The bounded stat decides: only a folder that is gone is no
    // checkout; one still there, or one the stat cannot read, is refused.
    const unentered = new GitRepositoryReadError('exit_status', {
      exitCode: 128,
      directoryUnentered: true,
    });
    const denied = join(dir, 'selection-failure-denied');
    mockStat = (path): Promise<unknown> =>
      String(path) === denied
        ? Promise.reject(Object.assign(new Error('denied'), { code: 'EACCES' })) // prettier-ignore
        : jest.requireActual<typeof FsPromises>('node:fs/promises').stat(path);
    try {
      for (const allowNonGit of [false, true]) {
        failing = { kind: 'git-dir', error: unentered };
        outcomes[`unentered checkout ${allowNonGit}`] = await resolve(
          repos.single,
          allowNonGit,
        );
        outcomes[`unentered plain ${allowNonGit}`] = await resolve(
          plain,
          allowNonGit,
        );
        outcomes[`unentered denied ${allowNonGit}`] = await resolve(
          denied,
          allowNonGit,
        );
        outcomes[`unentered missing ${allowNonGit}`] = await resolve(
          missing,
          allowNonGit,
        );
        failing = { kind: 'toplevel', error: unentered };
        outcomes[`unentered toplevel ${allowNonGit}`] = await resolve(
          repos.single,
          allowNonGit,
        );
      }
    } finally {
      mockStat = undefined;
    }
    failing = null;
    const notGit = [
      'failed_precondition',
      'core.workspace.localRepository.notGitRepository',
      'never',
      undefined,
      'Selected directory is not a git repository',
    ];
    expect(outcomes).toEqual({
      'unentered checkout false': refused,
      'unentered checkout true': refused,
      'unentered plain false': refused,
      'unentered plain true': refused,
      'unentered denied false': refused,
      'unentered denied true': refused,
      'unentered missing false': notGit,
      'unentered missing true': {
        name: 'selection-failure-missing',
        path: missing,
      },
      'unentered toplevel false': refused,
      'unentered toplevel true': refused,
      ...Object.fromEntries(
        hostFailures.flatMap(([label]) =>
          [false, true].flatMap((allowNonGit) => [
            [`${label} git-dir checkout ${allowNonGit}`, refused],
            [`${label} git-dir plain ${allowNonGit}`, refused],
            [`${label} toplevel ${allowNonGit}`, refused],
          ]),
        ),
      ),
      'expired timeout git-dir': tooLong,
      'expired timeout toplevel': tooLong,
      'expired deadline_exceeded git-dir': tooLong,
      'expired deadline_exceeded toplevel': tooLong,
      'missing false': [
        'failed_precondition',
        'core.workspace.localRepository.notGitRepository',
        'never',
        undefined,
        'Selected directory is not a git repository',
      ],
      'missing true': { name: 'selection-failure-missing', path: missing },
    });
  });

  it('refuses Windows path forms the Git host cannot run in as invalidPath, before either probe', async () => {
    const probed: string[] = [];
    const { queries } = createDaemonLocalRepositoryModule({
      platform: 'win32',
      dataRoot: dataDir,
      // The daemon's own wiring on win32: the Git host's absolute check.
      hostAbsolute: (value: string): boolean => isHostAbsolute('win32', value),
      git: {
        read: (read, cwd) => {
          probed.push(
            `${read.kind} ${cwd} ${String(Reflect.get(read, 'directory'))}`,
          );
          return Promise.reject(new GitRepositoryReadError('git_unavailable'));
        },
      },
      canopyJson: { read: () => Promise.resolve({ kind: 'missing' }) },
      gitTimeoutMs: 30_000,
    }).handlers;
    const resolve = async (repoPath: string): Promise<unknown> => {
      try {
        return await queries[RESOLVE](
          { repoPath, allowNonGit: true },
          {
            requestId: 'selection',
            metadata: {},
            signal: new AbortController().signal,
            caller: desktopCaller,
          },
        );
      } catch (error) {
        const payload = Reflect.get(Object(error), 'payload') as {
          kind: string;
          code?: string;
        };
        return [payload.kind, payload.code];
      }
    };
    const invalidPath = [
      'invalid_argument',
      'core.workspace.localRepository.invalidPath',
    ];
    const outcomes: Record<string, unknown> = {};
    for (const repoPath of [
      // Rooted on the current drive: Node calls it absolute, Git's host not.
      '\\work\\widget',
      '/work/widget',
      // Device and verbatim namespaces the host refuses to run Git in.
      '\\\\?\\C:\\work\\widget',
      '\\\\.\\C:\\work\\widget',
      '//?/C:/work/widget',
      // Drive-relative.
      'C:work\\widget',
    ])
      outcomes[repoPath] = await resolve(repoPath);
    expect({ outcomes, probed }).toEqual({
      outcomes: {
        '\\work\\widget': invalidPath,
        '/work/widget': invalidPath,
        '\\\\?\\C:\\work\\widget': invalidPath,
        '\\\\.\\C:\\work\\widget': invalidPath,
        '//?/C:/work/widget': invalidPath,
        'C:work\\widget': invalidPath,
      },
      probed: [],
    });
    // Drive-qualified and UNC paths reach Git, which starts in the daemon's
    // own data root and enters the folder with -C: a stalled network folder
    // stalls the Git child under its deadline, never the daemon's process
    // launch (CreateProcessW resolves its working directory synchronously).
    for (const repoPath of ['C:\\work\\widget', '\\\\server\\share\\widget'])
      await resolve(repoPath);
    expect(probed).toEqual([
      `git-dir ${dataDir} C:\\work\\widget`,
      `git-dir ${dataDir} \\\\server\\share\\widget`,
    ]);
  });

  it('refuses a Windows drive or UNC folder Git could not enter unless the bounded stat confirms it gone on a reachable share or drive', async () => {
    const live = 'C:\\work\\widget';
    const droppedEio = '\\\\server\\share\\widget';
    const droppedEnoent = '\\\\server\\dropped\\widget';
    const droppedRoot = '\\\\server\\dropped';
    const droppedDrive = 'Z:\\work\\widget';
    const goneUnc = '\\\\server\\share\\gone';
    const goneDrive = 'C:\\work\\gone';
    const probed: string[] = [];
    const statted: string[] = [];
    const reachableRoots = new Set(['\\\\server\\share\\', 'C:\\']);
    mockStat = (path): Promise<unknown> => {
      const target = String(path);
      statted.push(target);
      if (target === live || reachableRoots.has(target))
        return Promise.resolve({ isDirectory: () => true });
      // A share that dropped mid-check with EIO.
      if (target === droppedEio)
        return Promise.reject(Object.assign(new Error('lost'), { code: 'EIO' })); // prettier-ignore
      // Missing path or dropped SMB share/drive mapped by Windows libuv
      // (ERROR_BAD_NET_NAME) to ENOENT.
      return Promise.reject(Object.assign(new Error('gone'), { code: 'ENOENT' })); // prettier-ignore
    };
    try {
      const { queries } = createDaemonLocalRepositoryModule({
        dataRoot: dataDir,
        platform: 'win32',
        hostAbsolute: (value: string): boolean =>
          isHostAbsolute('win32', value),
        git: {
          read: (read, cwd) => {
            probed.push(`${read.kind} ${cwd} ${String(Reflect.get(read, 'directory'))}`); // prettier-ignore
            return Promise.reject(
              new GitRepositoryReadError('exit_status', {
                exitCode: 128,
                directoryUnentered: true,
              }),
            );
          },
        },
        canopyJson: { read: () => Promise.resolve({ kind: 'missing' }) },
        gitTimeoutMs: 30_000,
      }).handlers;
      const resolve = async (
        repoPath: string,
        allowNonGit: boolean,
      ): Promise<unknown> => {
        try {
          const found = await queries[RESOLVE](
            { repoPath, allowNonGit },
            {
              requestId: 'selection',
              metadata: {},
              signal: new AbortController().signal,
              caller: desktopCaller,
            },
          );
          const path: unknown = Reflect.get(Object(found), 'path');
          return path;
        } catch (error) {
          const payload: unknown = Reflect.get(Object(error), 'payload');
          return [
            Reflect.get(Object(payload), 'kind'),
            Reflect.get(Object(payload), 'code'),
          ];
        }
      };
      const cases = [
        live,
        droppedEio,
        droppedEnoent,
        droppedRoot,
        droppedDrive,
        goneUnc,
        goneDrive,
      ];
      const outcomes: Record<string, unknown> = {};
      for (const allowNonGit of [false, true])
        for (const repoPath of cases)
          outcomes[`${repoPath} ${allowNonGit}`] = await resolve(
            repoPath,
            allowNonGit,
          );
      const refused = [
        'unavailable',
        'core.workspace.localRepository.checkFailed',
      ];
      const notGit = [
        'failed_precondition',
        'core.workspace.localRepository.notGitRepository',
      ];
      expect({ outcomes, probed, statted }).toEqual({
        outcomes: {
          [`${live} false`]: refused,
          [`${droppedEio} false`]: refused,
          [`${droppedEnoent} false`]: refused,
          [`${droppedRoot} false`]: refused,
          [`${droppedDrive} false`]: refused,
          [`${goneUnc} false`]: notGit,
          [`${goneDrive} false`]: notGit,
          [`${live} true`]: refused,
          [`${droppedEio} true`]: refused,
          [`${droppedEnoent} true`]: refused,
          [`${droppedRoot} true`]: refused,
          [`${droppedDrive} true`]: refused,
          [`${goneUnc} true`]: goneUnc,
          [`${goneDrive} true`]: goneDrive,
        },
        probed: [false, true].flatMap(() =>
          cases.map((path) => `git-dir ${dataDir} ${path}`),
        ),
        statted: [false, true].flatMap(() => [
          live,
          droppedEio,
          droppedEnoent,
          '\\\\server\\dropped\\',
          droppedRoot,
          droppedDrive,
          'Z:\\',
          goneUnc,
          '\\\\server\\share\\',
          goneDrive,
          'C:\\',
        ]),
      });
    } finally {
      mockStat = undefined;
    }
  });

  it('holds the read slot until a timed-out folder check settles, so a stalled mount cannot take the window worker', async () => {
    let finishStat: (() => void) | undefined;
    const stalled = join(dir, 'selection-stalled-mount');
    mockStat = (path): Promise<unknown> =>
      String(path) === stalled
        ? new Promise((_resolve, reject) => {
            finishStat = (): void =>
              reject(Object.assign(new Error('gone'), { code: 'ENOENT' }));
          })
        : jest.requireActual<typeof FsPromises>('node:fs/promises').stat(path);
    try {
      const { queries } = createDaemonLocalRepositoryModule({
        platform: daemonHostOs,
        dataRoot: dataDir,
        // Two workers: one for window reads, one shared slot.
        threadPoolSize: '2',
        git: {
          read: () =>
            Promise.reject(new GitRepositoryReadError('git_unavailable')),
        },
        canopyJson: { read: () => Promise.resolve({ kind: 'missing' }) },
        // One budget covers the healthy folder's real stat too, so leave it
        // room on a loaded shard; the stalled check still ends far inside
        // the 30 s outer timer.
        gitTimeoutMs: 1_000,
      }).handlers;
      const resolve = async (repoPath: string): Promise<unknown> => {
        try {
          return await queries[RESOLVE](
            { repoPath, allowNonGit: true },
            {
              requestId: 'selection',
              metadata: {},
              signal: new AbortController().signal,
              caller: desktopCaller,
            },
          );
        } catch (error) {
          const payload: unknown = Reflect.get(Object(error), 'payload');
          return [
            Reflect.get(Object(payload), 'kind'),
            Reflect.get(Object(payload), 'code'),
          ];
        }
      };
      const elsewhere = join(dir, 'selection-elsewhere');
      // The reply keeps its own 1 s deadline while the stat is still
      // running, not the 30 s outer timer.
      const started = performance.now();
      expect(await resolve(stalled)).toEqual([
        'deadline_exceeded',
        'core.workspace.localRepository.checkTimedOut',
      ]);
      expect(performance.now() - started).toBeLessThan(5_000);
      expect(finishStat).toBeDefined();
      // The stat still holds the worker, so the shared slot stays taken.
      expect(await resolve(elsewhere)).toEqual([
        'resource_exhausted',
        undefined,
      ]);
      finishStat?.();
      await new Promise((settled) => setImmediate(settled));
      await new Promise((settled) => setImmediate(settled));
      // Once it settles, the slot is free again.
      expect(await resolve(elsewhere)).toEqual({
        name: 'selection-elsewhere',
        path: elsewhere,
      });

      // Same budget and slot accounting when a Windows UNC share-root
      // reachability stat stalls after an ENOENT on the candidate path.
      let finishRootStat: (() => void) | undefined;
      const stalledShareChild = '\\\\server\\stalled\\widget';
      mockStat = (path): Promise<unknown> => {
        const target = String(path);
        if (target === stalledShareChild)
          return Promise.reject(Object.assign(new Error('gone'), { code: 'ENOENT' })); // prettier-ignore
        if (target === '\\\\server\\stalled\\')
          return new Promise((_resolve, reject) => {
            finishRootStat = (): void =>
              reject(Object.assign(new Error('gone'), { code: 'ENOENT' }));
          });
        return Promise.resolve({ isDirectory: () => true });
      };
      const winQueries = createDaemonLocalRepositoryModule({
        dataRoot: dataDir,
        platform: 'win32',
        hostAbsolute: (value: string): boolean =>
          isHostAbsolute('win32', value),
        threadPoolSize: '2',
        git: {
          read: () =>
            Promise.reject(
              new GitRepositoryReadError('exit_status', {
                exitCode: 128,
                directoryUnentered: true,
              }),
            ),
        },
        canopyJson: { read: () => Promise.resolve({ kind: 'missing' }) },
        gitTimeoutMs: 50,
      }).handlers.queries;
      const resolveWin = async (repoPath: string): Promise<unknown> => {
        try {
          return await winQueries[RESOLVE](
            { repoPath, allowNonGit: true },
            {
              requestId: 'selection',
              metadata: {},
              signal: new AbortController().signal,
              caller: desktopCaller,
            },
          );
        } catch (error) {
          const payload: unknown = Reflect.get(Object(error), 'payload');
          return [
            Reflect.get(Object(payload), 'kind'),
            Reflect.get(Object(payload), 'code'),
          ];
        }
      };
      try {
        const rootStarted = performance.now();
        expect(await resolveWin(stalledShareChild)).toEqual([
          'deadline_exceeded',
          'core.workspace.localRepository.checkTimedOut',
        ]);
        expect(performance.now() - rootStarted).toBeLessThan(5_000);
        expect(finishRootStat).toBeDefined();
        expect(await resolveWin('C:\\work\\other')).toEqual([
          'resource_exhausted',
          undefined,
        ]);
        finishRootStat?.();
        await new Promise((settled) => setImmediate(settled));
        await new Promise((settled) => setImmediate(settled));
        expect(await resolveWin('C:\\work\\other')).toEqual([
          'unavailable',
          'core.workspace.localRepository.checkFailed',
        ]);
      } finally {
        finishRootStat?.();
      }
    } finally {
      mockStat = undefined;
      finishStat?.();
    }
  });
});

describe('pull request writes fail closed on a pre-send daemon outage (CAN-9913 PR 7.11bg)', () => {
  const access = localRepositoryAccess;
  const daemonHealth = localRepositoryHealth;
  const platform = localRepositoryPlatform;
  const { CanopyClientError } = localRepositoryClient;
  const { markUnreachable } = localRepositoryConnection;
  const writeRoute = prWriteRoute;

  type Os = 'darwin' | 'linux' | 'win32';
  const OSES: readonly Os[] = ['darwin', 'linux', 'win32'];
  const WRITES = [
    'core.pullRequest.create',
    'core.pullRequest.update',
    'core.pullRequest.merge',
  ] as const;
  const LIFECYCLE = [
    'core.pullRequest.close',
    'core.pullRequest.reopen',
    'core.pullRequest.labels.replace',
    'core.pullRequest.reviewers.request',
  ] as const;
  const OPS = [...WRITES, ...LIFECYCLE];
  type Op = (typeof OPS)[number];
  const PR_ID = 'pr-7-11bg';
  const ANSWER = { pullRequestId: PR_ID, revision: 2 };
  const WINDOW: CanopyCallerDescriptor = {
    principalId: 'local-desktop-user',
    clientInstanceId: 'electron-web-contents:7',
    authorityId: LOCAL_DESKTOP_AUTHORITY_ID,
    interfaceKind: 'desktop',
    grants: [],
  };
  const REMOTE: CanopyCallerDescriptor = {
    ...WINDOW,
    principalId: 'remote-device:controller-a',
    clientInstanceId: 'remote-bridge:3',
  };

  const mockGet = jest.fn<Promise<{ client: unknown }>, [unknown, unknown]>();
  const mockFilesContext = jest.fn<Promise<unknown>, []>();
  const mockNoteFallback = jest.fn();
  const mockInstruction = jest.fn<
    Promise<unknown>,
    [string, unknown, unknown]
  >();
  const inProcess = jest.fn((params: { pullRequestId: string }) => ({
    pullRequestId: params.pullRequestId,
    revision: 1,
    inProcess: true,
  }));
  const prepare = jest.fn(() =>
    Promise.resolve({ pullRequestId: PR_ID } as never),
  );
  let latched = false;
  let advertised: ReadonlySet<string> = new Set(OPS);
  const spies: jest.SpyInstance[] = [];
  let unregister: (() => void) | undefined;

  function register(
    os: Os,
    platforms?: Readonly<Record<Os, boolean>>,
  ): ReturnType<typeof routePullRequestLifecycleWritesToDaemon> {
    unregister?.();
    unregister = registerDesktopDaemonPullRequestWriteRoute({
      platform: os,
      ...(platforms ? { platforms } : {}),
    });
    return routePullRequestLifecycleWritesToDaemon({
      instructions: Object.fromEntries(
        LIFECYCLE.map((op) => [op, inProcess]),
      ) as never,
    });
  }

  type Result =
    | { answer: unknown; inProcess: boolean }
    | { kind: string; code?: string; retry: string };

  async function attempt(
    lifecycle: ReturnType<typeof register>,
    op: Op,
    caller: CanopyCallerDescriptor = WINDOW,
    idempotencyKey: string | undefined = 'key-7-11bg',
  ): Promise<Result> {
    inProcess.mockClear();
    try {
      let answer: unknown;
      if (op === 'core.pullRequest.create') {
        answer = await writeRoute.routePullRequestCreate(caller, {} as never);
      } else if (op === 'core.pullRequest.update') {
        answer = await writeRoute.routePullRequestBaseUpdate(caller, {
          pullRequestId: PR_ID,
          expectedRevision: 1,
          patch: {} as never,
        });
      } else if (op === 'core.pullRequest.merge') {
        answer = await writeRoute.routePullRequestMerge(caller, prepare);
      } else {
        answer = await lifecycle.instructions[op](
          { pullRequestId: PR_ID } as never,
          {
            caller,
            ...(idempotencyKey ? { metadata: { idempotencyKey } } : {}),
          } as never,
        );
        return { answer, inProcess: inProcess.mock.calls.length > 0 };
      }
      // A null answer from the write route is the in-process write.
      return { answer, inProcess: answer === null };
    } catch (error) {
      const payload = (error as { payload?: Record<string, unknown> }).payload;
      if (!payload) throw error;
      return {
        kind: String(payload.kind),
        ...(typeof payload.code === 'string' ? { code: payload.code } : {}),
        retry: String((payload.retry as { kind: string }).kind),
      };
    }
  }

  function refused(op: Op, keyed = true): Result {
    return {
      kind: 'unavailable',
      retry:
        keyed && (LIFECYCLE as readonly string[]).includes(op)
          ? 'same_idempotency_key'
          : 'same_request',
    };
  }

  function family(op: Op): string {
    return (WRITES as readonly string[]).includes(op)
      ? 'pull_request_writes'
      : 'pull_request_lifecycle_writes';
  }

  beforeEach(() => {
    mockGet.mockReset();
    mockGet.mockImplementation(() =>
      Promise.resolve({
        client: {
          signal: new AbortController().signal,
          manifest: {
            has: (_kind: string, name: string): boolean => advertised.has(name),
          },
          instruction: (
            name: string,
            params: unknown,
            opts: unknown,
          ): Promise<unknown> => mockInstruction(name, params, opts),
        },
      }),
    );
    mockInstruction.mockReset();
    mockInstruction.mockResolvedValue(ANSWER);
    mockFilesContext.mockReset();
    mockFilesContext.mockResolvedValue({ authorityId: 'daemon-auth' });
    mockNoteFallback.mockReset();
    prepare.mockClear();
    latched = false;
    advertised = new Set(OPS);
    spies.push(
      jest.spyOn(access, 'getElectronDaemonConnections').mockImplementation(
        () =>
          ({
            get: (caller: unknown, signal: unknown) => mockGet(caller, signal),
          }) as unknown as ReturnType<
            typeof access.getElectronDaemonConnections
          >,
      ),
      jest
        .spyOn(access, 'getElectronDaemonFilesContext')
        .mockImplementation(() => mockFilesContext() as never),
      jest.spyOn(daemonHealth, 'getElectronDaemonHealth').mockImplementation(
        () =>
          ({
            isLatched: () => latched,
            setConsumerEnabled: jest.fn(),
            noteFallback: mockNoteFallback,
          }) as unknown as ReturnType<
            typeof daemonHealth.getElectronDaemonHealth
          >,
      ),
      // Unused once a platform is passed; pinned so nothing reads the host.
      jest
        .spyOn(platform, 'hostPlatformOperatingSystem')
        .mockImplementation(() => 'darwin'),
    );
  });

  afterEach(() => {
    unregister?.();
    unregister = undefined;
    for (const spy of spies.splice(0)) spy.mockRestore();
  });

  it('keeps all seven writes selected on darwin, linux and win32', () => {
    expect(writeRoute.DAEMON_PULL_REQUEST_WRITE_PLATFORMS).toEqual({
      darwin: true,
      linux: true,
      win32: true,
    });
  });

  it.each(OSES)(
    '%s: a latched daemon refuses all seven writes with no dial and no in-process write',
    async (os) => {
      const lifecycle = register(os);
      latched = true;
      for (const op of OPS) {
        expect([op, await attempt(lifecycle, op)]).toEqual([op, refused(op)]);
        expect(inProcess).not.toHaveBeenCalled();
      }
      // An unkeyed lifecycle write is retried as the same request.
      for (const op of LIFECYCLE)
        expect(await attempt(lifecycle, op, WINDOW, '')).toEqual(
          refused(op, false),
        );
      expect(mockFilesContext).not.toHaveBeenCalled();
      expect(mockGet).not.toHaveBeenCalled();
      expect(mockInstruction).not.toHaveBeenCalled();
      expect(prepare).not.toHaveBeenCalled();
      expect(mockNoteFallback).not.toHaveBeenCalled();
    },
  );

  it.each(OSES)(
    '%s: an unavailable host refuses all seven writes with no dial and notes host_unavailable',
    async (os) => {
      const lifecycle = register(os);
      mockFilesContext.mockRejectedValue(new Error('no trusted host'));
      for (const op of OPS) {
        mockNoteFallback.mockClear();
        expect([op, await attempt(lifecycle, op)]).toEqual([op, refused(op)]);
        expect(inProcess).not.toHaveBeenCalled();
        expect(mockNoteFallback.mock.calls).toEqual([
          [family(op), 'host_unavailable'],
        ]);
      }
      expect(mockGet).not.toHaveBeenCalled();
      expect(mockInstruction).not.toHaveBeenCalled();
      expect(prepare).not.toHaveBeenCalled();
    },
  );

  it.each(OSES)(
    '%s: a dial that loses the connection refuses all seven writes and notes connection_lost',
    async (os) => {
      const lifecycle = register(os);
      mockGet.mockImplementation(() =>
        Promise.reject(
          markUnreachable(new Error('dial failed'), 'connection_lost'),
        ),
      );
      for (const op of OPS) {
        mockNoteFallback.mockClear();
        expect([op, await attempt(lifecycle, op)]).toEqual([op, refused(op)]);
        expect(inProcess).not.toHaveBeenCalled();
        expect(mockNoteFallback.mock.calls).toEqual([
          [family(op), 'connection_lost'],
        ]);
      }
      expect(mockInstruction).not.toHaveBeenCalled();
      expect(prepare).not.toHaveBeenCalled();
    },
  );

  it.each(OSES)(
    '%s: a lapsed lease refuses close and reopen instead of writing in process',
    async (os) => {
      const lifecycle = register(os);
      const lapses = [
        new CanopyClientError({
          kind: 'not_found',
          code: 'core.client.lease.notFound',
          message: 'The client lease was not found.',
          retry: { kind: 'never' },
        }),
        new CanopyClientError({
          kind: 'not_found',
          message:
            'This operation requires a live client lease on this connection.',
          retry: { kind: 'never' },
        }),
      ];
      for (const lapse of lapses) {
        for (const op of [
          'core.pullRequest.close',
          'core.pullRequest.reopen',
        ] as const) {
          mockInstruction.mockRejectedValueOnce(lapse);
          expect(await attempt(lifecycle, op)).toEqual(refused(op));
          expect(inProcess).not.toHaveBeenCalled();
          mockInstruction.mockRejectedValueOnce(lapse);
          expect(await attempt(lifecycle, op, WINDOW, '')).toEqual(
            refused(op, false),
          );
        }
      }
    },
  );

  it.each(OSES)(
    '%s: a healthy daemon answers all seven writes once',
    async (os) => {
      const lifecycle = register(os);
      for (const op of OPS)
        expect(await attempt(lifecycle, op)).toEqual({
          answer: ANSWER,
          inProcess: false,
        });
      expect(mockInstruction.mock.calls.map(([name]) => name)).toEqual(OPS);
      expect(inProcess).not.toHaveBeenCalled();
    },
  );

  it('still writes in process for a daemon with no credential, or a close or reopen it did not send', async () => {
    const lifecycle = register('linux');
    const noCredential = new CanopyClientError({
      kind: 'failed_precondition',
      code: 'core.pullRequest.noCredential',
      message: 'No GitHub credential.',
      retry: { kind: 'never' },
    });
    for (const op of [
      ...WRITES,
      'core.pullRequest.close',
      'core.pullRequest.reopen',
    ] as const) {
      mockInstruction.mockRejectedValueOnce(noCredential);
      expect([op, await attempt(lifecycle, op)]).toEqual([
        op,
        {
          answer: ((WRITES as readonly string[]).includes(op)
            ? null
            : expect.objectContaining({ inProcess: true })) as unknown,
          inProcess: true,
        },
      ]);
    }
    for (const op of [
      'core.pullRequest.close',
      'core.pullRequest.reopen',
    ] as const) {
      mockInstruction.mockRejectedValueOnce(
        new CanopyClientError({
          kind: 'failed_precondition',
          code: 'core.pullRequest.notSent',
          message: 'Not sent.',
          retry: { kind: 'never' },
        }),
      );
      expect((await attempt(lifecycle, op)) as unknown).toMatchObject({
        inProcess: true,
      });
    }
  });

  /**
   * R1 DEBT (CAN-9913, Ruling 15:41 Dec 15): every caller main's dispatcher
   * admitted takes the daemon on main's own session, as a window does.
   */
  const FORWARDED: ReadonlyArray<[string, CanopyCallerDescriptor]> = [
    ['Remote Control bridge', REMOTE],
    [
      'relay surface',
      {
        ...WINDOW,
        principalId: 'local-desktop-renderer:main',
        clientInstanceId: 'renderer-relay:00000000-0000-4000-8000-000000000003',
      },
    ],
    [
      'agent action',
      { ...WINDOW, interfaceKind: 'mcp', clientInstanceId: 'agent-action:1' },
    ],
    ['CLI wire caller', { ...WINDOW, interfaceKind: 'cli' }],
    ['another authority', { ...WINDOW, authorityId: 'another-authority' }],
  ];

  it.each(OSES)(
    '%s: every caller main admitted writes on the daemon once, never in process (R1)',
    async (os) => {
      const lifecycle = register(os);
      for (const [name, caller] of FORWARDED) {
        mockInstruction.mockClear();
        for (const op of OPS)
          expect([name, op, await attempt(lifecycle, op, caller)]).toEqual([
            name,
            op,
            { answer: ANSWER, inProcess: false },
          ]);
        expect(mockInstruction.mock.calls.map(([op]) => op)).toEqual(OPS);
      }
      expect(inProcess).not.toHaveBeenCalled();
    },
  );

  it.each(OSES)(
    '%s: a latched daemon refuses every admitted caller with no in-process write, and the pre-close preflight refuses too',
    async (os) => {
      const lifecycle = register(os);
      latched = true;
      for (const [name, caller] of FORWARDED) {
        for (const op of OPS)
          expect([name, op, await attempt(lifecycle, op, caller)]).toEqual([
            name,
            op,
            refused(op),
          ]);
        await expect(
          writeRoute.preflightPullRequestLifecycleWrite(),
        ).rejects.toMatchObject({ payload: { kind: 'unavailable' } });
      }
      expect(inProcess).not.toHaveBeenCalled();
      expect(mockGet).not.toHaveBeenCalled();
      expect(mockInstruction).not.toHaveBeenCalled();
      expect(prepare).not.toHaveBeenCalled();
    },
  );

  it('still writes in process on an unselected host or for an unadvertised write (R5)', async () => {
    let lifecycle = register('win32', {
      darwin: true,
      linux: true,
      win32: false,
    });
    latched = true;
    for (const op of OPS)
      expect([op, await attempt(lifecycle, op)]).toEqual([
        op,
        expect.objectContaining({ inProcess: true }),
      ]);
    latched = false;
    lifecycle = register('darwin');
    advertised = new Set();
    for (const op of OPS)
      expect([op, await attempt(lifecycle, op)]).toEqual([
        op,
        expect.objectContaining({ inProcess: true }),
      ]);
    expect(mockInstruction).not.toHaveBeenCalled();
  });

  it('keeps a merge queue refusal and a lost sent write as they were', async () => {
    const lifecycle = register('darwin');
    mockInstruction.mockRejectedValueOnce(
      new CanopyClientError({
        kind: 'failed_precondition',
        code: 'core.pullRequest.merge.mergeQueueRequired',
        message: 'Merge queue required.',
        retry: { kind: 'never' },
      }),
    );
    expect(await attempt(lifecycle, 'core.pullRequest.merge')).toEqual({
      kind: 'failed_precondition',
      code: 'core.pullRequest.merge.mergeQueueRequired',
      retry: 'never',
    });
    for (const op of OPS) {
      mockInstruction.mockRejectedValueOnce(
        markUnreachable(new Error('closed under the write'), 'connection_lost'),
      );
      expect([op, await attempt(lifecycle, op)]).toEqual([
        op,
        {
          kind: 'unavailable',
          retry:
            op === 'core.pullRequest.labels.replace' ||
            op === 'core.pullRequest.reviewers.request'
              ? 'same_idempotency_key'
              : 'after_refresh',
        },
      ]);
      expect(inProcess).not.toHaveBeenCalled();
    }
  });

  it('preserves background-service presentation and typed retry advice through registered GitHub IPC handlers', async () => {
    const { registerGitHubHandlers } = await import('../ipc/github');
    const githubPoller = await import('../lib/github-poller');
    const { toIpcRejection } = await import('../ipc/app-error-rejection');
    const { decodeIpcAppError, formatIpcLegacyError } =
      await import('@canopy/protocol/app-errors/ipc-rejection');
    const { toAppError } = await import('@canopy/protocol/app-errors');
    const { createCanopyDispatcher } =
      await import('@canopy/core-runtime/runtime/dispatcher');
    const {
      CORE_PULL_REQUEST_LIFECYCLE_INSTRUCTION_DEFINITIONS,
      CORE_PULL_REQUEST_METADATA_INSTRUCTION_DEFINITIONS,
    } = await import('@canopy/protocol/canopy-core');
    const { mintPullRequestId } =
      await import('@canopy/core-runtime/node/github');

    const repoPath = localRepo('pr-ipc-outage');
    const projectId = 'ws-pr-ipc-outage';
    addWorkspace(projectId, { type: 'single-repo', repoPath });
    const pullRequestId = mintPullRequestId({
      repository: { workspaceId: projectId },
      github: { owner: 'octo', repo: 'demo' },
      number: 42,
    });
    expect(pullRequestId).not.toBeNull();

    const lifecycle = register('linux');
    const dispatcher = createCanopyDispatcher({
      profile: 'core',
      definitions: {
        queries: {},
        instructions: {
          ...CORE_PULL_REQUEST_LIFECYCLE_INSTRUCTION_DEFINITIONS,
          ...CORE_PULL_REQUEST_METADATA_INSTRUCTION_DEFINITIONS,
        },
        streams: {},
      },
      handlers: {
        queries: {},
        instructions: lifecycle.instructions,
        streams: {},
      },
    });

    const savedHandlers = new Map(mockHandlers);
    registerGitHubHandlers(() => null, {
      dispatcher: dispatcher as never,
      resolveCaller: () => WINDOW,
    });

    const decode = (channel: string, thrown: unknown): unknown => {
      const rejection = toIpcRejection(channel, thrown);
      const decoded = decodeIpcAppError(
        formatIpcLegacyError(
          channel,
          `${rejection.name}: ${rejection.message}`,
        ),
      );
      const isObj = (v: unknown): v is Record<string, unknown> =>
        typeof v === 'object' && v !== null;
      const appError = isObj(decoded?.appError) ? decoded.appError : {};
      const copy = isObj(appError.copy) ? appError.copy : {};
      return {
        appErrorCode: appError.code,
        title: copy.title,
        operationFailure: decoded?.operationFailure,
      };
    };

    try {
      latched = true;
      const lifecycleChannels = [
        [
          IPC_CHANNELS.githubClosePr,
          { projectId, pullRequestId, expectedRevision: 1 },
        ],
        [
          IPC_CHANNELS.githubReopenPr,
          { projectId, pullRequestId, expectedRevision: 1 },
        ],
        [
          IPC_CHANNELS.githubReplacePrLabels,
          { projectId, pullRequestId, labels: ['bug'] },
        ],
        [
          IPC_CHANNELS.githubRequestPrReviewers,
          { projectId, pullRequestId, reviewers: ['alice'] },
        ],
      ] as const;

      for (const [channel, request] of lifecycleChannels) {
        const handler = mockHandlers.get(channel);
        if (!handler) throw new Error(`${channel} was not registered`);
        let thrown: unknown;
        try {
          await handler({}, request);
        } catch (error) {
          thrown = error;
        }
        expect([channel, decode(channel, thrown)]).toEqual([
          channel,
          {
            appErrorCode: 'external.background_service_unavailable',
            title: "Something's stuck in the background.",
            operationFailure: {
              status: 'unavailable',
              code: 'core.pullRequest.lifecycleWrite.daemonUnavailable',
              retry: { kind: 'same_idempotency_key' },
              effects: 'none',
            },
          },
        ]);
        expect(inProcess).not.toHaveBeenCalled();
      }

      const writeCases: ReadonlyArray<
        readonly [string, () => Promise<unknown>]
      > = [
        [
          IPC_CHANNELS.githubCreatePr,
          () => writeRoute.routePullRequestCreate(WINDOW, {} as never),
        ],
        [
          IPC_CHANNELS.githubUpdatePrBaseBranch,
          () =>
            writeRoute.routePullRequestBaseUpdate(WINDOW, {
              pullRequestId: pullRequestId ?? PR_ID,
              expectedRevision: 1,
              patch: {} as never,
            }),
        ],
        [
          IPC_CHANNELS.githubMergePr,
          () => writeRoute.routePullRequestMerge(WINDOW, prepare),
        ],
      ];
      for (const [channel, invoke] of writeCases) {
        let thrown: unknown;
        try {
          await invoke();
        } catch (error) {
          thrown = error;
        }
        expect([channel, decode(channel, thrown)]).toEqual([
          channel,
          {
            appErrorCode: 'external.background_service_unavailable',
            title: "Something's stuck in the background.",
            operationFailure: {
              status: 'unavailable',
              code: 'core.pullRequest.write.daemonUnavailable',
              retry: { kind: 'same_request' },
              effects: 'none',
            },
          },
        ]);
        if (channel === IPC_CHANNELS.githubMergePr) {
          expect(toAppError(thrown)).toMatchObject({
            code: 'external.background_service_unavailable',
            copy: { title: "Something's stuck in the background." },
          });
        }
      }
    } finally {
      githubPoller.stopPolling();
      mockHandlers.clear();
      for (const [k, v] of savedHandlers) mockHandlers.set(k, v);
    }
  });

  it('Split PR refused close followed by resume posts the closing comment exactly once', async () => {
    // Use the host OS so git-executable resolves the real git binary on Linux/macOS.
    jest.spyOn(platform, 'hostPlatformOperatingSystem').mockRestore();
    const githubPr = await import('../lib/github-pr');
    const { executePrSplit, buildDefaultSplitterDeps } =
      await import('../lib/github-pr-splitter');
    const { dispatchedPullRequestClose } =
      await import('../canopy-runtime/github-pull-request-write-dispatch');
    const { desktopCorePullRequestHost } =
      await import('../canopy-runtime/core-pull-request-adapter');
    const { createCanopyDispatcher } =
      await import('@canopy/core-runtime/runtime/dispatcher');
    const {
      CORE_PULL_REQUEST_LIFECYCLE_INSTRUCTION_DEFINITIONS,
      CORE_PULL_REQUEST_QUERY_DEFINITIONS,
      GITHUB_INTEGRATION_ID,
    } = await import('@canopy/protocol/canopy-core');

    const repoPath = cloneWithOrigin('split-pr-close-outage');
    git(repoPath, ['config', 'user.email', 'golden@example.com']);
    git(repoPath, ['config', 'user.name', 'Golden']);
    git(repoPath, ['checkout', '-q', '-b', 'feat/split-outage']);
    writeFileSync(join(repoPath, 'split-a.txt'), 'hello\n');
    git(repoPath, ['add', 'split-a.txt']);
    git(repoPath, ['commit', '-q', '-m', 'add split-a']);
    git(repoPath, ['push', '-q', '-u', 'origin', 'feat/split-outage']);
    const headSha = git(repoPath, ['rev-parse', 'HEAD']);
    const baseSha = git(repoPath, ['rev-parse', 'origin/main']);

    const projectId = 'ws-split-close-outage';
    addWorkspace(projectId, { type: 'single-repo', repoPath });

    const lifecycle = register('linux');
    let prClosedOnDaemon = false;
    const openPrProjection = {
      pullRequestId: PR_ID,
      integrationId: GITHUB_INTEGRATION_ID,
      repositoryId: 'repo-1',
      number: 42,
      title: 'Original PR',
      body: '',
      url: 'https://github.com/octo/demo/pull/42',
      state: 'open' as const,
      draft: false,
      baseBranch: 'main',
      baseSha,
      headBranch: 'feat/split-outage',
      headSha,
      mergeable: 'mergeable' as const,
      reviewDecision: 'none' as const,
      checks: [],
      reviewThreadCount: 0,
      unresolvedReviewThreadCount: 0,
      commentCount: 0,
      updatedAt: '2026-12-13T00:00:00Z',
      revision: 3,
    };
    const closedPrProjection = {
      ...openPrProjection,
      state: 'closed' as const,
      revision: 4,
    };
    mockInstruction.mockImplementation((name) => {
      if (name === 'core.pullRequest.close') {
        prClosedOnDaemon = true;
        return Promise.resolve(closedPrProjection);
      }
      return Promise.resolve(ANSWER);
    });

    const dispatcher = createCanopyDispatcher({
      profile: 'core',
      definitions: {
        queries: {
          'core.pullRequest.get':
            CORE_PULL_REQUEST_QUERY_DEFINITIONS['core.pullRequest.get'],
        },
        instructions: {
          'core.pullRequest.close':
            CORE_PULL_REQUEST_LIFECYCLE_INSTRUCTION_DEFINITIONS[
              'core.pullRequest.close'
            ],
        },
        streams: {},
      },
      handlers: {
        queries: {
          'core.pullRequest.get': () =>
            prClosedOnDaemon ? closedPrProjection : openPrProjection,
        },
        instructions: {
          'core.pullRequest.close':
            lifecycle.instructions['core.pullRequest.close'],
        },
        streams: {},
      },
    });

    const postCommentSpy = jest
      .spyOn(githubPr, 'postPrCommentForRepo')
      .mockResolvedValue(undefined);
    const resolveRepoSpy = jest
      .spyOn(desktopCorePullRequestHost, 'resolveRepository')
      .mockResolvedValue({ owner: 'octo', repo: 'demo' });
    const remoteUrlSpy = jest
      .spyOn(repoSelectionInProcessGit, 'getRemoteUrl')
      .mockResolvedValue('https://github.com/octo/demo.git');
    spies.push(postCommentSpy, resolveRepoSpy, remoteUrlSpy);

    const childDir = join(dir, 'split-child-wt');
    const plan = {
      children: [
        {
          index: 1,
          title: 'Add split-a',
          type: 'feature' as const,
          dependsOn: [],
          changes: [{ file: 'split-a.txt', hunks: 'all' as const }],
          renames: [],
          testProof: '',
          risk: 'low' as const,
          rationale: '',
        },
      ],
      buildTestCommand: 'true',
      finalGoal: 'One child',
      concerns: [],
      parallelizable: '',
      landOrder: '1',
      unassignedHunks: [],
    };
    const snapshot = {
      baseRef: baseSha,
      headRef: headSha,
      files: [],
    };
    let storedMap: Awaited<ReturnType<typeof executePrSplit>> | null = null;
    const storedStatus = (): string | undefined => storedMap?.status;
    const closePr = dispatchedPullRequestClose(
      dispatcher,
      () => WINDOW,
      projectId,
    );
    const makeDeps = (): ReturnType<typeof buildDefaultSplitterDeps> => ({
      ...buildDefaultSplitterDeps(projectId, 'wt-orig', () => null, closePr),
      createWorktree: ({ branchName, baseBranch }) => {
        git(repoPath, [
          'worktree',
          'add',
          '-q',
          '-b',
          branchName,
          childDir,
          baseBranch,
        ]);
        return Promise.resolve({ id: 'wt-child-1' });
      },
      runWorktreeSetup: () => Promise.resolve({ status: 'skipped' as const }),
      setWorktreeGrouping: () => Promise.resolve(),
      recordGitCommitTelemetry: () => undefined,
      recordPullRequestOpenedTelemetry: () => undefined,
      createPr: (_cwd, branch) =>
        Promise.resolve({
          prNumber: branch.includes('integration') ? 99 : 100,
          prUrl: `https://github.com/octo/demo/pull/${branch.includes('integration') ? 99 : 100}`,
          created: true,
        }),
      updatePrBody: () => Promise.resolve(),
      listOpenPrsBasedOnBranch: () => Promise.resolve([]),
      updatePrBase: () => Promise.resolve({ prUrl: '' }),
      updateOriginalWorktree: () => Promise.resolve(),
      readMap: () =>
        Promise.resolve(
          storedMap === null
            ? null
            : (JSON.parse(JSON.stringify(storedMap)) as typeof storedMap),
        ),
      writeMap: (_ws, _wt, map) => {
        storedMap = JSON.parse(JSON.stringify(map)) as typeof map;
        return Promise.resolve(true);
      },
      runVerifyCommand: () => Promise.resolve({ exitCode: 0, tail: '' }),
      resolveChildWorktreePath: () => Promise.resolve(childDir),
      resolveOriginalWorktreePath: () => Promise.resolve(repoPath),
      fetchPrData: () =>
        Promise.resolve({
          branchName: 'feat/split-outage',
          status: prClosedOnDaemon
            ? null
            : {
                prNumber: 42,
                prUrl: 'https://github.com/octo/demo/pull/42',
                state: 'open' as const,
                title: 'Original PR',
                baseRefName: 'main',
                headSha,
                draft: false,
                checkStatus: 'passing' as const,
                reviewDecision: 'none' as const,
                hasConflicts: false,
                mergeReady: true,
                unresolvedReviewThreadCount: 0,
              },
          snapshot: {
            pr: {
              number: 42,
              htmlUrl: 'https://github.com/octo/demo/pull/42',
              title: 'Original PR',
              isCrossRepository: false,
            },
            branch: { baseRefName: 'main' },
          },
        } as never),
      generateChildPrContent: () => Promise.resolve(null),
      validatePlan: () => ({ valid: true, issues: [] }),
    });

    // Run 1: daemon latched before close -> refused; must not post comment twice on resume.
    latched = true;
    await expect(
      executePrSplit({
        projectId,
        worktreeId: 'wt-orig',
        plan,
        snapshot: snapshot as never,
        signal: new AbortController().signal,
        onProgress: () => undefined,
        deps: makeDeps(),
      }),
    ).rejects.toThrow(/background service is unavailable/i);
    expect(prClosedOnDaemon).toBe(false);
    expect(postCommentSpy).not.toHaveBeenCalled();
    expect(storedStatus()).toBe('failed');

    // Run 2: daemon recovers and split resumes -> closes once, total comments === 1.
    latched = false;
    const completed = await executePrSplit({
      projectId,
      worktreeId: 'wt-orig',
      plan,
      snapshot: snapshot as never,
      signal: new AbortController().signal,
      onProgress: () => undefined,
      deps: makeDeps(),
    });
    expect(completed.status).toBe('completed');
    expect(prClosedOnDaemon).toBe(true);
    expect(postCommentSpy).toHaveBeenCalledTimes(1);
    expect(inProcess).not.toHaveBeenCalled();

    // Run 3 + 4 (mid-close lapsed lease after comment posted -> resume): comment still posted once.
    postCommentSpy.mockClear();
    prClosedOnDaemon = false;
    storedMap = {
      ...completed,
      status: 'executing',
    };
    mockInstruction.mockRejectedValueOnce(
      new CanopyClientError({
        kind: 'not_found',
        code: 'core.client.lease.notFound',
        message: 'The client lease was not found.',
        retry: { kind: 'never' },
      }),
    );
    await expect(
      executePrSplit({
        projectId,
        worktreeId: 'wt-orig',
        plan,
        snapshot: snapshot as never,
        signal: new AbortController().signal,
        onProgress: () => undefined,
        deps: makeDeps(),
      }),
    ).rejects.toThrow(/background service is unavailable/i);
    expect(prClosedOnDaemon).toBe(false);
    expect(postCommentSpy).toHaveBeenCalledTimes(1);

    const resumedAfterLease = await executePrSplit({
      projectId,
      worktreeId: 'wt-orig',
      plan,
      snapshot: snapshot as never,
      signal: new AbortController().signal,
      onProgress: () => undefined,
      deps: makeDeps(),
    });
    expect(resumedAfterLease.status).toBe('completed');
    expect(prClosedOnDaemon).toBe(true);
    expect(postCommentSpy).toHaveBeenCalledTimes(1);
    expect(inProcess).not.toHaveBeenCalled();
  });

  it('updatePullRequestBaseForIpc and closePullRequestForIpc fail closed when pre-write core.pullRequest.get hits a daemon outage', async () => {
    const githubPr = await import('../lib/github-pr');
    const { updatePullRequestBaseForIpc, closePullRequestForIpc } =
      await import('../canopy-runtime/github-pull-request-write-dispatch');
    const { desktopCorePullRequestHost } =
      await import('../canopy-runtime/core-pull-request-adapter');
    const { daemonWorktreeReadUnavailable } =
      await import('../canopy-runtime/electron-daemon-worktree-access');
    const { toIpcRejection } = await import('../ipc/app-error-rejection');
    const { decodeIpcAppError, formatIpcLegacyError } =
      await import('@canopy/protocol/app-errors/ipc-rejection');

    const repoPath = localRepo('pr-prewrite-get-outage');
    const projectId = 'ws-pr-prewrite-get-outage';
    addWorkspace(projectId, { type: 'single-repo', repoPath });

    const updateDirectSpy = jest
      .spyOn(githubPr, 'updatePrBaseBranchForRepo')
      .mockResolvedValue({ prUrl: 'https://github.com/octo/demo/pull/42' });
    const closeDirectSpy = jest
      .spyOn(githubPr, 'closePrForRepo')
      .mockResolvedValue(undefined);
    const postCommentSpy = jest
      .spyOn(githubPr, 'postPrCommentForRepo')
      .mockResolvedValue(undefined);
    const resolveRepoSpy = jest
      .spyOn(desktopCorePullRequestHost, 'resolveRepository')
      .mockResolvedValue({ owner: 'octo', repo: 'demo' });
    const remoteUrlSpy = jest
      .spyOn(repoSelectionInProcessGit, 'getRemoteUrl')
      .mockResolvedValue('https://github.com/octo/demo.git');
    spies.push(
      updateDirectSpy,
      closeDirectSpy,
      postCommentSpy,
      resolveRepoSpy,
      remoteUrlSpy,
    );

    const outageDispatcher = {
      query: jest.fn(() => Promise.reject(daemonWorktreeReadUnavailable())),
      instruction: jest.fn(() => Promise.reject(new Error('must not run'))),
    };

    const decode = (channel: string, thrown: unknown): unknown => {
      const rejection = toIpcRejection(channel, thrown);
      const decoded = decodeIpcAppError(
        formatIpcLegacyError(
          channel,
          `${rejection.name}: ${rejection.message}`,
        ),
      );
      return {
        appErrorCode: Reflect.get(Object(decoded?.appError), 'code') as unknown,
        operationFailure: decoded?.operationFailure,
      };
    };

    let updateThrown: unknown;
    try {
      await updatePullRequestBaseForIpc(outageDispatcher, () => WINDOW, {
        projectId,
        repoId: undefined,
        repoPath,
        prNumber: 42,
        newBaseBranch: 'release',
      });
    } catch (error) {
      updateThrown = error;
    }
    expect(updateDirectSpy).not.toHaveBeenCalled();
    expect(decode(IPC_CHANNELS.githubUpdatePrBaseBranch, updateThrown)).toEqual(
      {
        appErrorCode: 'external.background_service_unavailable',
        operationFailure: {
          status: 'unavailable',
          code: 'core.pullRequest.write.daemonUnavailable',
          retry: { kind: 'same_request' },
          effects: 'none',
        },
      },
    );

    let closeThrown: unknown;
    try {
      await closePullRequestForIpc(outageDispatcher, () => WINDOW, {
        projectId,
        repoId: undefined,
        repoPath,
        prNumber: 42,
        comment: 'Split into #99.',
      });
    } catch (error) {
      closeThrown = error;
    }
    expect(closeDirectSpy).not.toHaveBeenCalled();
    expect(postCommentSpy).not.toHaveBeenCalled();
    expect(decode(IPC_CHANNELS.githubClosePr, closeThrown)).toEqual({
      appErrorCode: 'external.background_service_unavailable',
      operationFailure: {
        status: 'unavailable',
        code: 'core.pullRequest.write.daemonUnavailable',
        retry: { kind: 'same_request' },
        effects: 'none',
      },
    });
  });
});

/*
 * CAN-9912: the reference repository status owner and the settings read on
 * core-daemon. The daemon's real module runs in a real core graph (its grant
 * checks and stream plumbing), over this data root, the recorded hosts and
 * the health dispatch above; main reaches it on its desktop-core-git session.
 */
const PEER_GRANTS = ['core.workspace.localRepository.read', 'worker.git.write'];

interface ReferenceRepoOwner {
  readonly graph: RuntimeProfileGraph;
  /** Resolves once main's status stream is open on the graph. */
  readonly opened: Promise<void>;
  readonly sent: jest.Mock;
  /** The session signal main's stream forwarder listens on. */
  readonly signal: AbortSignal;
  readonly stop: () => Promise<void>;
}

async function referenceRepoOwner(
  grants: readonly string[] = PEER_GRANTS,
  latched = false,
): Promise<ReferenceRepoOwner> {
  const graph = createRuntimeProfileGraph({
    profile: 'core',
    identity: { runtimeId: 'golden', hostId: 'host', authorityId: null },
    phaseDeadlineMs: 5_000,
    shutdownTimeoutMs: 500,
    modules: [
      createCoreWorkspaceReferenceRepoModule({
        dataRoot: dataDir,
        normalizer: desktopWorkspaceConfigNormalizer,
        canopyJson: {
          candidates: (dirPath) => getProjectConfigFileCandidates(dirPath),
          async read(dirPath) {
            const path = (await findExistingProjectConfigFile(dirPath)) ?? '';
            try {
              const file = await readCanopyJson(dirPath);
              return file === null
                ? { kind: 'missing' }
                : { kind: 'valid', path, file };
            } catch (error) {
              return {
                kind: 'invalid',
                path,
                message: error instanceof Error ? error.message : String(error),
              };
            }
          },
        },
        repoRoot: referenceRoot,
        productName: 'Golden',
        probe: await probePorts(),
        // The baseline file index is git-local-mutations-golden's (G3).
        fileIndexInputs: { searchOptions: () => Promise.reject(new Error()) },
      }),
    ],
  });
  await graph.start();
  const caller: CanopyCallerDescriptor = {
    principalId: 'local-user',
    clientInstanceId: 'desktop-core-git',
    authorityId: 'golden',
    interfaceKind: 'desktop',
    grants: [...grants] as CanopyCallerDescriptor['grants'],
  };
  let markOpened: () => void = () => undefined;
  const opened = new Promise<void>((resolve) => {
    markOpened = resolve;
  });
  const sent = jest.fn();
  const dispatcher = graph.dispatcher as unknown as Record<
    'query' | 'instruction' | 'openStream',
    (name: string, params: unknown, options: object) => Promise<unknown>
  >;
  const client = {
    signal: new AbortController().signal,
    manifest: { has: (): boolean => true },
    query: (
      name: string,
      params: unknown,
      options: object,
    ): Promise<unknown> => {
      sent(name, params);
      return dispatcher.query(name, params, { ...options, caller });
    },
    instruction: (
      name: string,
      params: unknown,
      options: object,
    ): Promise<unknown> => {
      sent(name, params);
      return dispatcher.instruction(name, params, { ...options, caller });
    },
    openStream: async (
      name: string,
      params: unknown,
      options: object,
    ): Promise<unknown> => {
      sent(name, params);
      const handle = await dispatcher.openStream(name, params, {
        ...options,
        caller,
      });
      markOpened();
      return handle;
    },
  };
  const spies = [
    jest
      .spyOn(localRepositoryAccess, 'getElectronDaemonConnections')
      .mockImplementation(
        () =>
          ({ get: () => Promise.resolve({ client }) }) as unknown as ReturnType<
            typeof localRepositoryAccess.getElectronDaemonConnections
          >,
      ),
    jest
      .spyOn(localRepositoryAccess, 'getElectronDaemonFilesContext')
      .mockImplementation(
        () => Promise.resolve({ authorityId: 'golden' }) as never,
      ),
    jest
      .spyOn(localRepositoryHealth, 'getElectronDaemonHealth')
      .mockImplementation(
        () =>
          ({
            isLatched: () => latched,
            setConsumerEnabled: jest.fn(),
            noteFallback: jest.fn(),
          }) as unknown as ReturnType<
            typeof localRepositoryHealth.getElectronDaemonHealth
          >,
      ),
  ];
  return {
    graph,
    opened,
    sent,
    signal: client.signal,
    stop: async (): Promise<void> => {
      for (const spy of spies) spy.mockRestore();
      await graph.shutdown('golden');
    },
  };
}

function statusWindow(events: unknown[]): SendableBrowserWindow {
  return {
    isDestroyed: (): boolean => false,
    webContents: {
      send: (_channel: string, event: unknown) => {
        events.push(event);
      },
      isDestroyed: (): boolean => false,
      isCrashed: (): boolean => false,
      mainFrame: { isDestroyed: (): boolean => false, detached: false },
    },
  };
}

async function until(done: () => boolean, ms = 10_000): Promise<void> {
  const deadline = Date.now() + ms;
  while (!done()) {
    if (Date.now() > deadline) throw new Error('timed out');
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
}

const settleFor = (ms: number): Promise<void> =>
  new Promise((resolve) => setTimeout(resolve, ms));

describe('reference repository status owner on core-daemon (CAN-9912)', () => {
  let inProcessGit: jest.SpyInstance[] = [];
  beforeEach(() => {
    shadowEnsures.length = 0;
    inProcessGit = [
      jest.spyOn(repoSelectionInProcessGit, 'getRepoRootFromWorktree'),
      jest.spyOn(repoSelectionInProcessGit, 'getRemoteUrlStrict'),
      jest.spyOn(repoSelectionInProcessGit, 'isGitRepo'),
    ];
  });
  afterEach(() => {
    for (const spy of inProcessGit) spy.mockRestore();
  });
  const inProcessCalls = (): number =>
    inProcessGit.reduce((sum, spy) => sum + spy.mock.calls.length, 0);

  it('answers read-settings-data with core.workspace.settings.get and reads nothing in process', async () => {
    const owner = await referenceRepoOwner();
    try {
      const settings = await readWorkspaceSettingsData(MULTI);
      expect(owner.sent).toHaveBeenCalledWith('core.workspace.settings.get', {
        workspaceId: MULTI,
      });
      expect(inProcessCalls()).toBe(0);
      // The whole reply, with main's own config read as localConfig: the
      // daemon's normalisation answers byte for byte as main's did.
      const localConfig = await readWorkspaceConfig(MULTI);
      expect(localConfig).toMatchObject({
        type: 'multi-repo',
        sourceRepoPath: repos.source,
      });
      expect(settings).toEqual({
        manifest: null,
        localConfig,
        effectiveRepos: localConfig.repos,
        sourceRepoPath: repos.source,
        referenceRepoPath: repos.source,
        referenceRepoStatus: null,
        suppressedManifestRepos: [],
        unresolvedManifestRepoIds: [],
        driftIssues: [
          {
            blocking: true,
            code: 'missing-canopy-json',
            message: 'canopy.json is missing from this project root.',
          },
        ],
        driftTargetPath: getProjectConfigFileCandidates(repos.source)[0],
      });
      expect(settings.effectiveRepos.map(({ id }) => id)).toEqual([
        'member',
        'member-local',
      ]);
      const single = await readWorkspaceSettingsData(SINGLE_WITH_SOURCE);
      expect(single).toMatchObject({
        referenceRepoPath: repos.single,
        localConfig: { type: 'single-repo', repoPath: repos.single },
      });
      expect(single.sourceRepoPath).toBeUndefined();
      expect(single.referenceRepoStatus).toBeUndefined();
      // A worktree id outside the id charset never names a checkout path.
      await expect(
        readWorkspaceSettingsData(MULTI, '../escape'),
      ).rejects.toMatchObject({ payload: { kind: 'invalid_argument' } });
    } finally {
      await owner.stop();
    }
  });

  it('fails closed while the daemon is unavailable: no main tick, no main Git', async () => {
    // A probe an earlier case started may still be finishing.
    await settleFor(1_000);
    shadowEnsures.length = 0;
    const owner = await referenceRepoOwner(PEER_GRANTS, true);
    const events: unknown[] = [];
    const stop = startReferenceRepoStatusEvents(() => statusWindow(events));
    try {
      const unavailable = {
        payload: { kind: 'unavailable', retry: { kind: 'same_request' } },
      };
      await expect(readWorkspaceSettingsData(MULTI)).rejects.toMatchObject(
        unavailable,
      );
      await expect(
        refreshReferenceRepoInDaemon(MULTI, false),
      ).rejects.toMatchObject(unavailable);
      // The warning resolve is a forced refresh.
      await expect(
        refreshReferenceRepoInDaemon(MULTI, true),
      ).rejects.toMatchObject(unavailable);
      await settleFor(1_500);
      expect(owner.sent).not.toHaveBeenCalled();
      expect(shadowEnsures).toEqual([]);
      expect(events).toEqual([]);
      expect(inProcessCalls()).toBe(0);
    } finally {
      stop();
      await owner.stop();
    }
  });

  it('refuses callers without the peer grants before any probe', async () => {
    const denied = { payload: { kind: 'permission_denied' } };
    const none = await referenceRepoOwner([]);
    try {
      await expect(readWorkspaceSettingsData(MULTI)).rejects.toMatchObject(
        denied,
      );
      await expect(
        refreshReferenceRepoInDaemon(MULTI, true),
      ).rejects.toMatchObject(denied);
    } finally {
      await none.stop();
    }
    // The local repository read alone is not enough to start shadow writes.
    const readOnly = await referenceRepoOwner([
      'core.workspace.localRepository.read',
    ]);
    try {
      await expect(
        refreshReferenceRepoInDaemon(MULTI, true),
      ).rejects.toMatchObject(denied);
      await settleFor(1_500);
      expect(shadowEnsures).toEqual([]);
    } finally {
      await readOnly.stop();
    }
  });

  it('starts a probe from a settings read only for a caller that may write shadows', async () => {
    await settleFor(1_000);
    shadowEnsures.length = 0;
    // The local repository read alone answers the read and queues nothing.
    const readOnly = await referenceRepoOwner([
      'core.workspace.localRepository.read',
    ]);
    try {
      expect((await readWorkspaceSettingsData(MULTI)).referenceRepoPath).toBe(
        repos.source,
      );
      await settleFor(1_500);
      expect(shadowEnsures).toEqual([]);
    } finally {
      await readOnly.stop();
    }
    // Main's peer holds both grants: its settings read still refreshes.
    const peer = await referenceRepoOwner();
    try {
      await readWorkspaceSettingsData(MULTI);
      await until(() => shadowEnsures.length === 1);
      expect(shadowEnsures[0]).toEqual({
        scope: { workspaceId: MULTI, authorityId: 'daemon-auth' },
        purpose: 'health',
      });
    } finally {
      await peer.stop();
    }
  });

  it('probes once per 30 s unless forced; a warning forces; every probe is a health ensure', async () => {
    const owner = await referenceRepoOwner();
    try {
      await refreshReferenceRepoInDaemon(MULTI, false);
      await until(() => shadowEnsures.length === 1);
      // A fresh daemon's first gradual pass may follow a second later.
      await settleFor(1_500);
      const probed = shadowEnsures.length;
      await refreshReferenceRepoInDaemon(MULTI, false);
      await settleFor(1_500);
      expect(shadowEnsures).toHaveLength(probed);
      await refreshReferenceRepoInDaemon(MULTI, true);
      await until(() => shadowEnsures.length === probed + 1);
      for (const params of shadowEnsures)
        expect(params).toEqual({
          scope: { workspaceId: MULTI, authorityId: 'daemon-auth' },
          purpose: 'health',
        });
      // The status the probe cached is the one settings-data reports.
      const settings = await readWorkspaceSettingsData(MULTI);
      expect(settings.referenceRepoStatus).toMatchObject({
        referenceRepoPath: repos.source,
        healthy: true,
      });
    } finally {
      await owner.stop();
    }
  });

  it('pushes a status to the window once per change, in the poller event shape', async () => {
    const owner = await referenceRepoOwner();
    const events: unknown[] = [];
    const stop = startReferenceRepoStatusEvents(() => statusWindow(events));
    try {
      await owner.opened;
      await refreshReferenceRepoInDaemon(MULTI_LOCAL, true);
      await until(() => events.length === 1);
      // A second probe with the same status (lastCheckedAt aside) pushes nothing.
      await refreshReferenceRepoInDaemon(MULTI_LOCAL, true);
      await settleFor(1_500);
      expect(events.map((event) => scrub(JSON.stringify(event)))).toEqual([
        `{"workspaceId":"${MULTI_LOCAL}","status":{"referenceRepoPath":"<root>/clones/local-source","healthy":true,"warnings":[],"lastCheckedAt":"<time>"},"didUpdateReferenceRepo":false}`,
      ]);
    } finally {
      stop();
      await owner.stop();
    }
  });

  it('replays the cached statuses to a reopened stream, never as an update', async () => {
    const owner = await referenceRepoOwner();
    const first: unknown[] = [];
    const stopFirst = startReferenceRepoStatusEvents(() => statusWindow(first));
    try {
      await owner.opened;
      await refreshReferenceRepoInDaemon(MULTI_LOCAL, true);
      await until(() => first.length === 1);
      // The stream drops: a status the owner emits meanwhile reaches no one.
      stopFirst();
      const second: unknown[] = [];
      const stopSecond = startReferenceRepoStatusEvents(() =>
        statusWindow(second),
      );
      try {
        await until(() => second.length === 1);
        await settleFor(200);
        expect(second).toEqual(first);
        expect(second[0]).toMatchObject({ didUpdateReferenceRepo: false });
      } finally {
        stopSecond();
      }
    } finally {
      stopFirst();
      await owner.stop();
    }
  });

  it('removes its abort listener from the session when the stream stops', async () => {
    const owner = await referenceRepoOwner();
    const added = jest.spyOn(owner.signal, 'addEventListener');
    const removed = jest.spyOn(owner.signal, 'removeEventListener');
    const forwarderListener = (): unknown =>
      added.mock.calls.find(
        ([type, , options]) =>
          type === 'abort' &&
          typeof options === 'object' &&
          options.once === true,
      )?.[1];
    const stop = startReferenceRepoStatusEvents(() => statusWindow([]));
    try {
      await owner.opened;
      await until(() => forwarderListener() !== undefined);
      stop();
      expect(removed).toHaveBeenCalledWith('abort', forwarderListener());
    } finally {
      stop();
      added.mockRestore();
      removed.mockRestore();
      await owner.stop();
    }
  });

  it('tracks ids only: drops removed ids, keeps preserved ones, never runs Git for an unrecorded id', async () => {
    const owner = await referenceRepoOwner();
    const cached = async (): Promise<unknown> =>
      (await readWorkspaceSettingsData(MULTI_LOCAL)).referenceRepoStatus;
    try {
      syncTrackedWorkspaces([
        { id: MULTI_LOCAL, type: 'multi-repo', sourceRepoPath: repos.local },
        { id: 'ghost-ws', type: 'multi-repo', sourceRepoPath: '/nowhere' },
        { id: SINGLE, type: 'single-repo', repoPath: repos.single },
      ] as never);
      await until(() =>
        owner.sent.mock.calls.some(
          ([name]) => name === 'core.workspace.referenceRepo.tracked.sync',
        ),
      );
      expect(owner.sent).toHaveBeenCalledWith(
        'core.workspace.referenceRepo.tracked.sync',
        { workspaceIds: [MULTI_LOCAL, 'ghost-ws'], preserveWorkspaceIds: [] },
      );
      await refreshReferenceRepoInDaemon(MULTI_LOCAL, true);
      await settleFor(1_500);
      expect(await cached()).toMatchObject({ healthy: true });
      expect(inProcessCalls()).toBe(0);
      // An unrecorded id names no repository: a null status, no Git, no shadow.
      expect(
        await inspectReferenceRepo(await probePorts(), 'ghost-ws'),
      ).toBeNull();
      expect(shadowEnsures).toEqual([]);
      // Preserved ids keep their status; removed ones lose it.
      syncTrackedWorkspaces([], new Set([MULTI_LOCAL]));
      await settleFor(200);
      expect(await cached()).toMatchObject({ healthy: true });
      syncTrackedWorkspaces([]);
      await settleFor(200);
      expect(await cached()).toBeNull();
    } finally {
      await owner.stop();
    }
  });

  it('sends a forced refresh after source changes apply', async () => {
    const owner = await referenceRepoOwner();
    try {
      // workspaces.ts (apply) and source-composition-host.ts (onApplied).
      requestRefresh(MULTI, true);
      await until(() => owner.sent.mock.calls.length > 0);
      expect(owner.sent).toHaveBeenCalledWith(
        'core.workspace.referenceRepo.refresh',
        { workspaceId: MULTI, force: true },
      );
    } finally {
      await owner.stop();
    }
  });

  it('keeps the default text for a read-host failure on purpose, and selects every platform', async () => {
    // Ruling 06:46 F1b: the daemon's read host never lets Git output out, so
    // a plain directory's warning is the default "Shadow sync failed".
    const location = {};
    const failure = await (await probePorts())
      .remoteGet(MULTI_PLAIN_DIR, location)
      .then(
        () => null,
        (error: unknown) => error,
      );
    expect(Reflect.get(failure as object, 'runtimeCause')).toBeInstanceOf(
      DaemonGitReadError,
    );
    expect(await health(MULTI_PLAIN_DIR)).toEqual({
      json: JSON.stringify({
        referenceRepoPath: '<root>/plain/not-a-repo',
        healthy: false,
        warnings: [
          { code: 'shadow-sync-failed', message: 'Shadow sync failed' },
        ],
        lastCheckedAt: '<time>',
      }),
    });
    // An unreachable origin follows G2a: healthy with the shadow (F4).
    expect(await health(MULTI_OFFLINE)).toMatchObject({
      json: expect.stringContaining('"healthy":true') as unknown,
    });
    expect(DAEMON_REPO_SHADOW_PLATFORMS).toEqual({
      darwin: true,
      linux: true,
      win32: true,
    });
  });

  it('answers remote-control:computer-project-facts via core.workspace.projectFacts.read on core-daemon with zero in-process reads (CAN-9912)', async () => {
    const CRED_SINGLE = 'facts-cred-single-ws';
    const CRED_MULTI = 'facts-cred-multi-ws';
    const CRED_MULTI_GIT_ROOT = 'facts-cred-multi-git-root-ws';
    const NESTED_PLAIN_ROOT_MULTI = 'facts-nested-plain-root-ws';
    const LINKED_WORKTREE_MULTI = 'facts-linked-worktree-ws';
    const SUBFOLDER_SINGLE = 'facts-subfolder-single-ws';
    const SUBFOLDER_MEMBER_MULTI = 'facts-subfolder-member-multi-ws';
    const MALFORMED_OWNER = 'facts-malformed-owner-ws';

    const credRepo = localRepo('facts-cred-origin');
    git(credRepo, ['remote', 'add', 'origin', NETWORK_URL]);
    const sshRepo = localRepo('facts-ssh-origin');
    git(sshRepo, [
      'remote',
      'add',
      'origin',
      'git@github.com:ExampleOrg/Repo.git',
    ]);
    // Credential-bearing Git source root + member for multi-repo redaction.
    const credSourceRoot = localRepo('facts-cred-source-root');
    git(credSourceRoot, [
      'remote',
      'add',
      'origin',
      'https://root-user:root-token-secret@example.invalid/org/source-root.git',
    ]);
    const credMemberRepo = localRepo('facts-cred-member');
    git(credMemberRepo, [
      'remote',
      'add',
      'origin',
      'https://member-user:member-token-secret@example.invalid/org/member-repo.git',
    ]);
    // Plain multi-repo root nested INSIDE another Git checkout: must NOT inherit
    // the parent checkout's origin (S1).
    const parentCheckout = localRepo('facts-parent-checkout');
    git(parentCheckout, [
      'remote',
      'add',
      'origin',
      'https://example.invalid/org/parent-leak.git',
    ]);
    const nestedPlainRoot = join(parentCheckout, 'nested-plain-root');
    mkdirSync(nestedPlainRoot, { recursive: true });
    // Linked Git worktree recorded as multi-repo source root: must STILL work (S1).
    const linkedMain = localRepo('facts-linked-main');
    git(linkedMain, [
      'remote',
      'add',
      'origin',
      'https://wt-user:wt-token-secret@example.invalid/org/linked-wt.git',
    ]);
    const linkedWorktree = join(dir, 'repos', 'facts-linked-wt');
    git(linkedMain, [
      'worktree',
      'add',
      '-q',
      '-b',
      'facts-wt',
      linkedWorktree,
    ]);
    // Checkout subfolders persisted by import for single-repo and explicitly
    // selected multi-repo members must still discover their repository origin (Item B).
    const subfolderParent = localRepo('facts-subfolder-parent');
    git(subfolderParent, [
      'remote',
      'add',
      'origin',
      'https://sub-user:sub-secret@example.invalid/org/subfolder-parent.git',
    ]);
    const subfolderApp = join(subfolderParent, 'packages', 'app');
    const subfolderLib = join(subfolderParent, 'packages', 'lib');
    mkdirSync(subfolderApp, { recursive: true });
    mkdirSync(subfolderLib, { recursive: true });

    const cloudBinding = {
      version: 1 as const,
      projectId: '11111111-1111-4111-8111-111111111111',
      accountId: '22222222-2222-4222-8222-222222222222',
      ownerType: 'user' as const,
      organizationId: null,
      instanceId: '33333333-3333-4333-8333-333333333333',
      bindingGeneration: 2,
      boundAt: '2026-12-19T00:00:00.000Z',
      manifestRevision: 4,
      repoListSource: 'canopy_json' as const,
    };
    addWorkspace(CRED_SINGLE, {
      type: 'single-repo',
      repoPath: credRepo,
      cloudBinding,
    });
    addWorkspace(CRED_MULTI, {
      type: 'multi-repo',
      sourceRepoPath: repos.plainDir,
      repos: [
        { id: 'r1', name: 'r1', repoPath: sshRepo },
        { id: 'r2', name: 'r2', repoPath: repos.noOrigin },
      ],
    });
    addWorkspace(CRED_MULTI_GIT_ROOT, {
      type: 'multi-repo',
      sourceRepoPath: credSourceRoot,
      repos: [
        { id: 'r1', name: 'r1', repoPath: credMemberRepo },
        { id: 'r2', name: 'r2', repoPath: sshRepo },
      ],
    });
    addWorkspace(NESTED_PLAIN_ROOT_MULTI, {
      type: 'multi-repo',
      sourceRepoPath: nestedPlainRoot,
      repos: [{ id: 'r1', name: 'r1', repoPath: sshRepo }],
    });
    addWorkspace(LINKED_WORKTREE_MULTI, {
      type: 'multi-repo',
      sourceRepoPath: linkedWorktree,
      repos: [],
    });
    addWorkspace(SUBFOLDER_SINGLE, {
      type: 'single-repo',
      repoPath: subfolderApp,
    });
    addWorkspace(SUBFOLDER_MEMBER_MULTI, {
      type: 'multi-repo',
      sourceRepoPath: nestedPlainRoot,
      repos: [{ id: 'sub', name: 'sub', repoPath: subfolderLib }],
    });
    addWorkspace(MALFORMED_OWNER, {
      type: 'single-repo',
      repoPath: credRepo,
      owner: { type: 'organization' },
    });

    // Drive the REAL handler registered by `registerPairedComputerIpc` against
    // a REAL `startCanopyDaemon` over a framed `connectCanopyClient` socket
    // with real peer admission (`createCanopyDesktopPeerProof`), and assert an
    // unproven connection (no peer proof) is refused (M2 + S1).
    chmodSync(dataDir, 0o700);
    const ownerSecret = randomBytes(32);
    const dataRootHash = createHash('sha256').update(dataDir).digest('hex');
    const daemon = await startCanopyDaemon({
      ownerSecret,
      dataRoot: dataDir,
      runtimeMode: 'dev',
      buildVersion: 'test',
      brandId: 'canopy',
      secureDataRoot: join(dir, 'secure-facts-golden'),
      coworkManagedDirName: '.canopy',
      environment: {
        HOME: dir,
        TMPDIR: tmpdir(),
        PATH: process.env.PATH ?? '/usr/bin:/bin:/usr/sbin:/sbin',
      },
    });
    const endpoint = {
      kind: 'socket' as const,
      path: daemon.descriptor.endpoint.path,
      auth: {
        secret: readFileSync(daemon.descriptor.tokenRef, 'utf8'),
        dataRootHash,
      },
    };
    let provenClient: ElectronDaemonClient | undefined;
    let unprovenClient: ElectronDaemonClient | undefined;
    const ownWindowInstance = new ElectronBrowserWindow();
    const ownSender = Object.assign(ownWindowInstance.webContents, {
      id: 901,
    }) as unknown as WebContents;
    const remoteSurfaceSender = Object.assign(
      new ElectronBrowserWindow().webContents,
      { id: 902 },
    ) as unknown as WebContents;
    const nonAppSender = Object.assign(
      new ElectronBrowserWindow().webContents,
      { id: 903 },
    ) as unknown as WebContents;
    const bridgeSender = Object.assign(
      new ElectronBrowserWindow().webContents,
      { id: 904 },
    ) as unknown as WebContents;
    let oneWindowEnabled = true;

    const hadFromWebContents = Object.prototype.hasOwnProperty.call(
      ElectronBrowserWindow,
      'fromWebContents',
    );
    const originalFromWebContents: unknown = Reflect.get(
      ElectronBrowserWindow,
      'fromWebContents',
    );
    const hadRemoveAllListeners = Object.prototype.hasOwnProperty.call(
      electronIpcMain,
      'removeAllListeners',
    );
    const originalRemoveAllListeners: unknown = Reflect.get(
      electronIpcMain,
      'removeAllListeners',
    );
    let activeClient: ElectronDaemonClient | undefined;
    const daemonSpies: jest.SpyInstance[] = [];
    const bridgeSpy = jest
      .spyOn(repoSelectionBridge, 'resolveRemoteBridgeSender')
      .mockImplementation((sender) =>
        sender === bridgeSender ? 'paired-device-1' : null,
      );
    try {
      Object.defineProperty(ElectronBrowserWindow, 'fromWebContents', {
        configurable: true,
        writable: true,
        value: (sender: WebContents): ElectronBrowserWindow | null =>
          sender === nonAppSender ? null : ownWindowInstance,
      });
      Object.defineProperty(electronIpcMain, 'removeAllListeners', {
        configurable: true,
        writable: true,
        value: (): typeof electronIpcMain => electronIpcMain,
      });

      provenClient = await connectCanopyClient({
        desktopPeerProof: (connectionId) =>
          createCanopyDesktopPeerProof(ownerSecret, connectionId, dataRootHash),
        endpoint,
        clientName: 'facts-golden-proven-peer',
        clientVersion: '1.0.0',
        definitions: ELECTRON_DAEMON_DEFINITIONS,
      });
      unprovenClient = await connectCanopyClient({
        endpoint,
        clientName: 'facts-golden-unproven',
        clientVersion: '1.0.0',
        definitions: ELECTRON_DAEMON_DEFINITIONS,
      });
      const { authorityId: daemonAuthority } =
        await deriveLocalAuthorityIdentity(
          { brandId: 'canopy', dataRoot: dataDir },
          hostLocalAuthorityObservation(),
        );
      activeClient = provenClient;
      daemonSpies.push(
        jest
          .spyOn(localRepositoryAccess, 'getElectronDaemonConnections')
          .mockImplementation(
            () =>
              ({
                get: () => Promise.resolve({ client: activeClient }),
              }) as unknown as ReturnType<
                typeof localRepositoryAccess.getElectronDaemonConnections
              >,
          ),
        jest
          .spyOn(localRepositoryAccess, 'getElectronDaemonFilesContext')
          .mockImplementation(
            () => Promise.resolve({ authorityId: daemonAuthority }) as never,
          ),
        jest
          .spyOn(localRepositoryHealth, 'getElectronDaemonHealth')
          .mockImplementation(
            () =>
              ({
                isLatched: () => false,
                setConsumerEnabled: jest.fn(),
                noteFallback: jest.fn(),
              }) as unknown as ReturnType<
                typeof localRepositoryHealth.getElectronDaemonHealth
              >,
          ),
      );

      registerPairedComputerIpc(
        {
          holdComputer: () => Promise.reject(new Error('unused')),
          invokeComputer: () => Promise.reject(new Error('unused')),
          sendToComputer: () => undefined,
          onComputerEvent: () => (): void => undefined,
          computerState: () => {
            throw new Error('unused');
          },
          updateComputer: () => Promise.reject(new Error('unused')),
        },
        {
          surfaceForSender: (sender) =>
            sender === remoteSurfaceSender
              ? ({} as ReturnType<
                  Parameters<
                    typeof registerPairedComputerIpc
                  >[1]['surfaceForSender']
                >)
              : null,
        },
        { isEnabled: () => oneWindowEnabled },
      );
      const registeredHandler = mockHandlers.get(
        IPC_CHANNELS.remoteControlComputerProjectFacts,
      );
      if (!registeredHandler) {
        throw new Error(
          'registerPairedComputerIpc did not register remote-control:computer-project-facts',
        );
      }

      // Real peer admission: proven peer advertises the query; unproven peer does not.
      expect(
        provenClient.manifest.has(
          'operations',
          'core.workspace.projectFacts.read',
        ),
      ).toBe(true);
      expect(
        unprovenClient.manifest.has(
          'operations',
          'core.workspace.projectFacts.read',
        ),
      ).toBe(false);
      await expect(
        unprovenClient.query('core.workspace.projectFacts.read', {
          workspaceIds: [CRED_SINGLE],
        }),
      ).rejects.toMatchObject({
        payload: { kind: 'capability_unavailable' },
      });

      // Registered IPC handler rejects non-own senders and disabled one-window switch.
      const provenQuerySpy = jest.spyOn(provenClient, 'query');
      await expect(
        registeredHandler({ sender: bridgeSender }, [CRED_SINGLE]),
      ).rejects.toThrow("Only this computer's main window reads these.");
      await expect(
        registeredHandler({ sender: remoteSurfaceSender }, [CRED_SINGLE]),
      ).rejects.toThrow("Only this computer's main window reads these.");
      await expect(
        registeredHandler({ sender: nonAppSender }, [CRED_SINGLE]),
      ).rejects.toThrow("Only this computer's main window reads these.");
      oneWindowEnabled = false;
      await expect(
        registeredHandler({ sender: ownSender }, [CRED_SINGLE]),
      ).rejects.toThrow("Only this computer's main window reads these.");
      oneWindowEnabled = true;
      // Validation rejects invalid IDs and >2000 batches before any daemon call.
      await expect(
        registeredHandler({ sender: ownSender }, ['../escape']),
      ).rejects.toThrow();
      await expect(
        registeredHandler(
          { sender: ownSender },
          Array.from({ length: 2001 }, (_, i) => `ws-${i}`),
        ),
      ).rejects.toThrow('Invalid project IDs.');
      expect(provenQuerySpy).not.toHaveBeenCalled();

      // Full end-to-end roundtrip through the registered IPC handler -> framed client
      // -> real core-daemon with real peer admission.
      const facts = await registeredHandler({ sender: ownSender }, [
        CRED_SINGLE,
        CRED_SINGLE,
        CRED_MULTI,
        CRED_MULTI_GIT_ROOT,
        NESTED_PLAIN_ROOT_MULTI,
        LINKED_WORKTREE_MULTI,
        SUBFOLDER_SINGLE,
        SUBFOLDER_MEMBER_MULTI,
        COWORK,
        MALFORMED_OWNER,
        'missing-facts-ws',
      ]);

      expect(provenQuerySpy).toHaveBeenCalledWith(
        'core.workspace.projectFacts.read',
        {
          workspaceIds: [
            CRED_SINGLE,
            CRED_MULTI,
            CRED_MULTI_GIT_ROOT,
            NESTED_PLAIN_ROOT_MULTI,
            LINKED_WORKTREE_MULTI,
            SUBFOLDER_SINGLE,
            SUBFOLDER_MEMBER_MULTI,
            COWORK,
            MALFORMED_OWNER,
            'missing-facts-ws',
          ],
        },
        expect.anything(),
      );
      expect(inProcessCalls()).toBe(0);
      expect(facts).toEqual({
        [CRED_SINGLE]: {
          cloudBinding,
          repositoryRemotes: ['https://example.invalid/org/network.git'],
        },
        [CRED_MULTI]: {
          cloudBinding: null,
          repositoryRemotes: ['https://github.com/exampleorg/repo.git', null],
        },
        [CRED_MULTI_GIT_ROOT]: {
          cloudBinding: null,
          repositoryRemotes: [
            'https://example.invalid/org/source-root.git',
            'https://example.invalid/org/member-repo.git',
            'https://github.com/exampleorg/repo.git',
          ],
        },
        [NESTED_PLAIN_ROOT_MULTI]: {
          cloudBinding: null,
          repositoryRemotes: ['https://github.com/exampleorg/repo.git'],
        },
        [LINKED_WORKTREE_MULTI]: {
          cloudBinding: null,
          repositoryRemotes: ['https://example.invalid/org/linked-wt.git'],
        },
        [SUBFOLDER_SINGLE]: {
          cloudBinding: null,
          repositoryRemotes: [
            'https://example.invalid/org/subfolder-parent.git',
          ],
        },
        [SUBFOLDER_MEMBER_MULTI]: {
          cloudBinding: null,
          repositoryRemotes: [
            'https://example.invalid/org/subfolder-parent.git',
          ],
        },
        [COWORK]: {
          cloudBinding: null,
          repositoryRemotes: [],
        },
      });
      // Credentials and parent-checkout origins never leak into returned facts.
      const serializedFacts = JSON.stringify(facts);
      expect(serializedFacts).not.toContain('x-access-token');
      expect(serializedFacts).not.toContain('secret');
      expect(serializedFacts).not.toContain('root-user');
      expect(serializedFacts).not.toContain('member-user');
      expect(serializedFacts).not.toContain('wt-user');
      expect(serializedFacts).not.toContain('sub-user');
      expect(serializedFacts).not.toContain('parent-leak');

      // Driving the registered IPC handler over an unproven connection fails closed
      // with zero in-process fallback.
      activeClient = unprovenClient;
      await expect(
        registeredHandler({ sender: ownSender }, [CRED_SINGLE]),
      ).rejects.toMatchObject({
        payload: { kind: 'unavailable' },
      });
      expect(inProcessCalls()).toBe(0);
    } finally {
      bridgeSpy.mockRestore();
      for (const spy of daemonSpies) spy.mockRestore();
      if (hadFromWebContents) {
        Object.defineProperty(ElectronBrowserWindow, 'fromWebContents', {
          configurable: true,
          writable: true,
          value: originalFromWebContents,
        });
      } else {
        Reflect.deleteProperty(ElectronBrowserWindow, 'fromWebContents');
      }
      if (hadRemoveAllListeners) {
        Object.defineProperty(electronIpcMain, 'removeAllListeners', {
          configurable: true,
          writable: true,
          value: originalRemoveAllListeners,
        });
      } else {
        Reflect.deleteProperty(electronIpcMain, 'removeAllListeners');
      }
      await provenClient?.close();
      await unprovenClient?.close();
      await daemon.stop('test');
    }

    // 60-second remote TTL cache & failed-read retry (deterministic clock).
    let clock = 1_000;
    let originCalls = 0;
    let shouldFailOrigin = true;
    const baseProbe = await probePorts();
    const cachedGraph = createRuntimeProfileGraph({
      profile: 'core',
      identity: {
        runtimeId: 'golden-cache',
        hostId: 'host',
        authorityId: null,
      },
      phaseDeadlineMs: 5_000,
      shutdownTimeoutMs: 500,
      modules: [
        createCoreWorkspaceReferenceRepoModule({
          dataRoot: dataDir,
          normalizer: desktopWorkspaceConfigNormalizer,
          canopyJson: {
            candidates: (dirPath) => getProjectConfigFileCandidates(dirPath),
            read: () => Promise.resolve({ kind: 'missing' }),
          },
          repoRoot: referenceRoot,
          productName: 'Golden',
          now: () => clock,
          probe: {
            ...baseProbe,
            readOriginUrl: async (repoPath) => {
              originCalls += 1;
              if (shouldFailOrigin) throw new Error('transient git error');
              return baseProbe.readOriginUrl(repoPath);
            },
          },
          fileIndexInputs: { searchOptions: () => Promise.reject(new Error()) },
        }),
      ],
    });
    await cachedGraph.start();
    try {
      const peerCaller: CanopyCallerDescriptor = {
        principalId: 'local-user',
        clientInstanceId: 'desktop-core-git',
        authorityId: 'golden-cache',
        interfaceKind: 'desktop',
        grants: ['core.workspace.localRepository.read'],
      };
      const disp: CanopyDispatcher = cachedGraph.dispatcher;
      // First read fails git -> returns null remote and does NOT cache the failure.
      expect(
        await disp.query(
          'core.workspace.projectFacts.read',
          { workspaceIds: [CRED_SINGLE] },
          { caller: peerCaller },
        ),
      ).toEqual({
        facts: { [CRED_SINGLE]: { cloudBinding, repositoryRemotes: [null] } },
      });
      expect(originCalls).toBe(1);
      // Next call retries git and caches the normalized result for 60s.
      shouldFailOrigin = false;
      expect(
        await disp.query(
          'core.workspace.projectFacts.read',
          { workspaceIds: [CRED_SINGLE] },
          { caller: peerCaller },
        ),
      ).toEqual({
        facts: {
          [CRED_SINGLE]: {
            cloudBinding,
            repositoryRemotes: ['https://example.invalid/org/network.git'],
          },
        },
      });
      expect(originCalls).toBe(2);
      // Within 60s TTL -> hits cache without calling git again.
      clock += 59_999;
      await disp.query(
        'core.workspace.projectFacts.read',
        { workspaceIds: [CRED_SINGLE] },
        { caller: peerCaller },
      );
      expect(originCalls).toBe(2);
      // Past 60s TTL -> refreshes from git.
      clock += 2;
      await disp.query(
        'core.workspace.projectFacts.read',
        { workspaceIds: [CRED_SINGLE] },
        { caller: peerCaller },
      );
      expect(originCalls).toBe(3);
    } finally {
      await cachedGraph.shutdown('golden-cache');
    }

    // Fail-closed when the daemon is latched: refuses unavailable, reads nothing in process.
    const latched = await referenceRepoOwner(PEER_GRANTS, true);
    try {
      await expect(
        createLocalProjectFactsReader().read([CRED_SINGLE]),
      ).rejects.toMatchObject({
        payload: { kind: 'unavailable', retry: { kind: 'same_request' } },
      });
      expect(latched.sent).not.toHaveBeenCalled();
      expect(inProcessCalls()).toBe(0);
    } finally {
      await latched.stop();
    }

    // Caller without the proven-peer localRepository.read grant is refused.
    const unauthorized = await referenceRepoOwner([]);
    try {
      await expect(
        createLocalProjectFactsReader().read([CRED_SINGLE]),
      ).rejects.toMatchObject({
        payload: { kind: 'permission_denied' },
      });
      expect(inProcessCalls()).toBe(0);
    } finally {
      await unauthorized.stop();
    }
  });

  it('uses the daemon Git host configured executable outside PATH for projectFacts toplevel and origin reads (CAN-9912)', async () => {
    const customGitDataDir = join(dir, 'data-custom-git-facts');
    mkdirSync(join(customGitDataDir, 'workspaces'), { recursive: true });
    chmodSync(customGitDataDir, 0o700);
    const emptyPathDir = join(dir, 'empty-path-for-custom-git');
    mkdirSync(emptyPathDir, { recursive: true });
    const outsidePathBinDir = join(dir, 'outside-path-git-bin');
    mkdirSync(outsidePathBinDir, { recursive: true });
    const resolvedGit = await getResolvedGitExecutableForSpawn();
    const customGitExe = join(
      outsidePathBinDir,
      hostPlatformOperatingSystem() === 'win32' ? 'git.exe' : 'git',
    );
    symlinkSync(resolvedGit, customGitExe);

    // Save the custom Git executable path in daemon preferences.json.
    writeFileSync(
      join(customGitDataDir, 'preferences.json'),
      JSON.stringify({
        version: 1,
        preferences: { gitExecutablePath: customGitExe },
      }),
    );

    const customSource = localRepo('facts-custom-git-source');
    git(customSource, [
      'remote',
      'add',
      'origin',
      'https://example.invalid/org/custom-git-source.git',
    ]);
    const customMember = localRepo('facts-custom-git-member');
    git(customMember, [
      'remote',
      'add',
      'origin',
      'https://example.invalid/org/custom-git-member.git',
    ]);
    const customParent = localRepo('facts-custom-git-parent');
    git(customParent, [
      'remote',
      'add',
      'origin',
      'https://example.invalid/org/custom-parent-leak.git',
    ]);
    const customNestedPlain = join(customParent, 'plain-nested');
    mkdirSync(customNestedPlain, { recursive: true });

    const writeCustomWs = (
      id: string,
      record: Record<string, unknown>,
    ): void => {
      const wsDir = join(customGitDataDir, 'workspaces', id);
      mkdirSync(wsDir, { recursive: true });
      writeFileSync(
        join(wsDir, 'workspace.json'),
        JSON.stringify({ version: 1, repos: [], ...record }),
      );
    };
    const CUSTOM_MULTI = 'facts-custom-git-multi-ws';
    const CUSTOM_NESTED = 'facts-custom-git-nested-ws';
    writeCustomWs(CUSTOM_MULTI, {
      type: 'multi-repo',
      sourceRepoPath: customSource,
      repos: [{ id: 'm1', name: 'm1', repoPath: customMember }],
    });
    writeCustomWs(CUSTOM_NESTED, {
      type: 'multi-repo',
      sourceRepoPath: customNestedPlain,
      repos: [{ id: 'm1', name: 'm1', repoPath: customMember }],
    });

    const ownerSecret = randomBytes(32);
    const dataRootHash = createHash('sha256')
      .update(customGitDataDir)
      .digest('hex');
    const savedPath = process.env.PATH;
    process.env.PATH = emptyPathDir;
    let daemon: Awaited<ReturnType<typeof startCanopyDaemon>> | undefined;
    let client: ElectronDaemonClient | undefined;
    try {
      daemon = await startCanopyDaemon({
        ownerSecret,
        dataRoot: customGitDataDir,
        runtimeMode: 'dev',
        buildVersion: 'test',
        brandId: 'canopy',
        secureDataRoot: join(dir, 'secure-custom-git-facts'),
        coworkManagedDirName: '.canopy',
        environment: {
          HOME: dir,
          TMPDIR: tmpdir(),
          PATH: emptyPathDir,
        },
      });
      client = await connectCanopyClient({
        desktopPeerProof: (connectionId) =>
          createCanopyDesktopPeerProof(ownerSecret, connectionId, dataRootHash),
        endpoint: {
          kind: 'socket',
          path: daemon.descriptor.endpoint.path,
          auth: {
            secret: readFileSync(daemon.descriptor.tokenRef, 'utf8'),
            dataRootHash,
          },
        },
        clientName: 'facts-custom-git-peer',
        clientVersion: '1.0.0',
        definitions: ELECTRON_DAEMON_DEFINITIONS,
      });
      const result = await client.query('core.workspace.projectFacts.read', {
        workspaceIds: [CUSTOM_MULTI, CUSTOM_NESTED],
      });
      expect(result).toEqual({
        facts: {
          [CUSTOM_MULTI]: {
            cloudBinding: null,
            repositoryRemotes: [
              'https://example.invalid/org/custom-git-source.git',
              'https://example.invalid/org/custom-git-member.git',
            ],
          },
          [CUSTOM_NESTED]: {
            cloudBinding: null,
            repositoryRemotes: [
              'https://example.invalid/org/custom-git-member.git',
            ],
          },
        },
      });
    } finally {
      process.env.PATH = savedPath;
      await client?.close();
      await daemon?.stop('test');
    }
  });

  it('binds remote-control:computer-project-facts IPC calls to sender lifetime without disturbing live siblings (CAN-9912)', async () => {
    const winA = new ElectronBrowserWindow();
    const senderA = Object.assign(winA.webContents, {
      id: 951,
    }) as unknown as WebContents;
    const winB = new ElectronBrowserWindow();
    const senderB = Object.assign(winB.webContents, {
      id: 952,
    }) as unknown as WebContents;
    const destroyedWin = new ElectronBrowserWindow();
    destroyedWin.webContents.isDestroyed = (): boolean => true;
    const destroyedSender = Object.assign(destroyedWin.webContents, {
      id: 953,
    }) as unknown as WebContents;

    interface CapturedQueryCall {
      readonly workspaceIds: readonly string[];
      readonly signal: AbortSignal | undefined;
      readonly resolve: (value: unknown) => void;
      readonly reject: (error: Error) => void;
    }
    const calls: CapturedQueryCall[] = [];
    const callWaiters: Array<() => void> = [];
    const waitForCalls = (count: number): Promise<void> =>
      calls.length >= count
        ? Promise.resolve()
        : new Promise<void>((resolve) => {
            const check = (): void => {
              if (calls.length >= count) resolve();
              else callWaiters.push(check);
            };
            callWaiters.push(check);
          });

    const noteFallback = jest.fn();
    const sharedClient = {
      signal: new AbortController().signal,
      manifest: {
        has: (kind: string, name: string): boolean =>
          kind === 'operations' && name === 'core.workspace.projectFacts.read',
      },
      query: (
        _name: string,
        params: { workspaceIds: readonly string[] },
        options?: { signal?: AbortSignal },
      ): Promise<unknown> =>
        new Promise((resolve, reject) => {
          const signal = options?.signal;
          if (signal?.aborted) {
            reject(
              signal.reason instanceof Error
                ? signal.reason
                : new Error('Aborted'),
            );
            return;
          }
          const onAbort = (): void => {
            reject(
              signal?.reason instanceof Error
                ? signal.reason
                : new Error('Aborted'),
            );
          };
          signal?.addEventListener('abort', onAbort, { once: true });
          calls.push({
            workspaceIds: params.workspaceIds,
            signal,
            resolve: (value) => {
              signal?.removeEventListener('abort', onAbort);
              resolve(value);
            },
            reject: (error) => {
              signal?.removeEventListener('abort', onAbort);
              reject(error);
            },
          });
          for (const waiter of callWaiters.splice(0)) waiter();
        }),
    };

    const hadFromWebContents = Object.prototype.hasOwnProperty.call(
      ElectronBrowserWindow,
      'fromWebContents',
    );
    const originalFromWebContents: unknown = Reflect.get(
      ElectronBrowserWindow,
      'fromWebContents',
    );
    const hadRemoveAllListeners = Object.prototype.hasOwnProperty.call(
      electronIpcMain,
      'removeAllListeners',
    );
    const originalRemoveAllListeners: unknown = Reflect.get(
      electronIpcMain,
      'removeAllListeners',
    );
    const spies: jest.SpyInstance[] = [
      jest
        .spyOn(localRepositoryAccess, 'getElectronDaemonConnections')
        .mockImplementation(
          () =>
            ({
              get: () => Promise.resolve({ client: sharedClient }),
            }) as unknown as ReturnType<
              typeof localRepositoryAccess.getElectronDaemonConnections
            >,
        ),
      jest
        .spyOn(localRepositoryAccess, 'getElectronDaemonFilesContext')
        .mockImplementation(
          () =>
            Promise.resolve({ authorityId: 'sender-lifetime-auth' }) as never,
        ),
      jest
        .spyOn(localRepositoryHealth, 'getElectronDaemonHealth')
        .mockImplementation(
          () =>
            ({
              isLatched: () => false,
              setConsumerEnabled: jest.fn(),
              noteFallback,
            }) as unknown as ReturnType<
              typeof localRepositoryHealth.getElectronDaemonHealth
            >,
        ),
    ];

    try {
      Object.defineProperty(ElectronBrowserWindow, 'fromWebContents', {
        configurable: true,
        writable: true,
        value: (sender: WebContents): ElectronBrowserWindow | null =>
          sender === senderA
            ? winA
            : sender === senderB
              ? winB
              : sender === destroyedSender
                ? destroyedWin
                : null,
      });
      Object.defineProperty(electronIpcMain, 'removeAllListeners', {
        configurable: true,
        writable: true,
        value: (): typeof electronIpcMain => electronIpcMain,
      });

      registerPairedComputerIpc(
        {
          holdComputer: () => Promise.reject(new Error('unused')),
          invokeComputer: () => Promise.reject(new Error('unused')),
          sendToComputer: () => undefined,
          onComputerEvent: () => (): void => undefined,
          computerState: () => {
            throw new Error('unused');
          },
          updateComputer: () => Promise.reject(new Error('unused')),
        },
        { surfaceForSender: () => null },
        { isEnabled: () => true },
      );
      const registeredHandler = mockHandlers.get(
        IPC_CHANNELS.remoteControlComputerProjectFacts,
      );
      if (!registeredHandler) {
        throw new Error('remote-control:computer-project-facts not registered');
      }

      // Already-destroyed sender aborts before reaching the daemon client.
      const destroyedOutcome = await Promise.race([
        registeredHandler({ sender: destroyedSender }, ['ws-gone']).then(
          () => 'resolved',
          () => 'rejected',
        ),
        new Promise<string>((resolve) =>
          setTimeout(() => resolve('still-pending'), 200),
        ),
      ]);
      expect(destroyedOutcome).toBe('rejected');
      expect(calls).toHaveLength(0);

      // All three renderer-reset events abort only the departing sender's call,
      // leave the live sibling on the shared connection unaffected, never mark
      // a daemon fallback, and clean up sender listeners after settlement.
      for (const lifecycleEvent of [
        'destroyed',
        'render-process-gone',
        'did-navigate',
      ] as const) {
        calls.length = 0;
        const callA = registeredHandler({ sender: senderA }, ['ws-a']);
        const callB = registeredHandler({ sender: senderB }, ['ws-b']);
        await waitForCalls(2);
        const [entryA, entryB] = calls;
        expect(entryA.signal?.aborted).toBe(false);
        expect(entryB.signal?.aborted).toBe(false);

        winA.webContents.emit(lifecycleEvent);
        expect(entryA.signal?.aborted).toBe(true);
        await expect(callA).rejects.toThrow();
        expect(entryB.signal?.aborted).toBe(false);

        entryB.resolve({
          facts: {
            'ws-b': {
              cloudBinding: null,
              repositoryRemotes: ['https://example.invalid/org/live.git'],
            },
          },
        });
        await expect(callB).resolves.toEqual({
          'ws-b': {
            cloudBinding: null,
            repositoryRemotes: ['https://example.invalid/org/live.git'],
          },
        });
        expect(winA.webContents.listenerCount('destroyed')).toBe(0);
        expect(winA.webContents.listenerCount('render-process-gone')).toBe(0);
        expect(winA.webContents.listenerCount('did-navigate')).toBe(0);
        expect(winB.webContents.listenerCount('destroyed')).toBe(0);
        expect(winB.webContents.listenerCount('render-process-gone')).toBe(0);
        expect(winB.webContents.listenerCount('did-navigate')).toBe(0);
      }
      expect(noteFallback).not.toHaveBeenCalled();
    } finally {
      for (const spy of spies) spy.mockRestore();
      if (hadFromWebContents) {
        Object.defineProperty(ElectronBrowserWindow, 'fromWebContents', {
          configurable: true,
          writable: true,
          value: originalFromWebContents,
        });
      } else {
        Reflect.deleteProperty(ElectronBrowserWindow, 'fromWebContents');
      }
      if (hadRemoveAllListeners) {
        Object.defineProperty(electronIpcMain, 'removeAllListeners', {
          configurable: true,
          writable: true,
          value: originalRemoveAllListeners,
        });
      } else {
        Reflect.deleteProperty(electronIpcMain, 'removeAllListeners');
      }
    }
  });

  it('bounds concurrent project-facts Git probes across requests and cancels abandoned work (CAN-9912)', async () => {
    // Shared concurrency bound (<= 8 across concurrent requests) and
    // refcounted cancellation of queued/in-flight probes when last caller leaves (S2).
    const boundedIds: string[] = [];
    for (let i = 0; i < 20; i += 1) {
      const wsId = `facts-bounded-${i}`;
      boundedIds.push(wsId);
      addWorkspace(wsId, {
        type: 'single-repo',
        repoPath: join(dir, 'repos', `facts-bounded-repo-${i}`),
      });
    }
    let inFlight = 0;
    let maxInFlight = 0;
    let startedProbes = 0;
    let abortedSignals = 0;
    let normalizedCalls = 0;
    let gateMode: 'hold' | 'pass' = 'pass';
    const releaseHolders: Array<() => void> = [];
    const barrierListeners: Array<() => void> = [];
    const notifyBarriers = (): void => {
      for (const listener of barrierListeners.splice(0)) listener();
    };
    const waitUntil = (predicate: () => boolean): Promise<void> =>
      predicate()
        ? Promise.resolve()
        : new Promise<void>((resolve) => {
            const check = (): void => {
              if (predicate()) resolve();
              else barrierListeners.push(check);
            };
            barrierListeners.push(check);
          });
    const boundedProbe = await probePorts();
    const boundedGraph = createRuntimeProfileGraph({
      profile: 'core',
      identity: {
        runtimeId: 'golden-bounded',
        hostId: 'host',
        authorityId: null,
      },
      phaseDeadlineMs: 5_000,
      shutdownTimeoutMs: 500,
      modules: [
        createCoreWorkspaceReferenceRepoModule({
          dataRoot: dataDir,
          normalizer: {
            normalizeWorkspaceConfig: (raw) => {
              normalizedCalls += 1;
              const result =
                desktopWorkspaceConfigNormalizer.normalizeWorkspaceConfig(raw);
              notifyBarriers();
              return result;
            },
          },
          canopyJson: {
            candidates: (dirPath) => getProjectConfigFileCandidates(dirPath),
            read: () => Promise.resolve({ kind: 'missing' }),
          },
          repoRoot: referenceRoot,
          productName: 'Golden',
          probe: {
            ...boundedProbe,
            readToplevel: (repoPath) => Promise.resolve(repoPath),
            readOriginUrl: (repoPath, signal?: AbortSignal) => {
              startedProbes += 1;
              inFlight += 1;
              if (inFlight > maxInFlight) maxInFlight = inFlight;
              notifyBarriers();
              return new Promise<string | null>((resolve, reject) => {
                if (signal?.aborted) {
                  abortedSignals += 1;
                  inFlight -= 1;
                  notifyBarriers();
                  reject(new Error('aborted'));
                  return;
                }
                const onAbort = (): void => {
                  abortedSignals += 1;
                  inFlight -= 1;
                  notifyBarriers();
                  reject(new Error('aborted'));
                };
                signal?.addEventListener('abort', onAbort, { once: true });
                const finish = (): void => {
                  signal?.removeEventListener('abort', onAbort);
                  inFlight -= 1;
                  resolve(
                    `https://example.invalid/org/${repoPath.split('/').pop()}.git`,
                  );
                };
                if (gateMode === 'hold') {
                  releaseHolders.push(finish);
                  notifyBarriers();
                } else {
                  setTimeout(finish, 15);
                }
              });
            },
          },
          fileIndexInputs: { searchOptions: () => Promise.reject(new Error()) },
        }),
      ],
    });
    await boundedGraph.start();
    try {
      const peerCaller: CanopyCallerDescriptor = {
        principalId: 'local-user',
        clientInstanceId: 'desktop-core-git',
        authorityId: 'golden-bounded',
        interfaceKind: 'desktop',
        grants: ['core.workspace.localRepository.read'],
      };
      const disp: CanopyDispatcher = boundedGraph.dispatcher;

      // Two concurrent requests spanning 20 distinct repos share the <= 8 bound.
      await Promise.all([
        disp.query(
          'core.workspace.projectFacts.read',
          { workspaceIds: boundedIds.slice(0, 10) },
          { caller: peerCaller },
        ),
        disp.query(
          'core.workspace.projectFacts.read',
          { workspaceIds: boundedIds.slice(10, 20) },
          { caller: peerCaller },
        ),
      ]);
      expect(maxInFlight).toBeLessThanOrEqual(8);
      expect(maxInFlight).toBeGreaterThanOrEqual(2);

      // Shared probe survives when one caller aborts while another still awaits it;
      // when the LAST caller aborts, in-flight probes abort and queued probes never start.
      const cancelIds: string[] = [];
      for (let i = 0; i < 12; i += 1) {
        const wsId = `facts-cancel-${i}`;
        cancelIds.push(wsId);
        addWorkspace(wsId, {
          type: 'single-repo',
          repoPath: join(dir, 'repos', `facts-cancel-repo-${i}`),
        });
      }
      gateMode = 'hold';
      startedProbes = 0;
      abortedSignals = 0;
      normalizedCalls = 0;
      releaseHolders.length = 0;

      // Two callers share cancelIds[0]: aborting caller A must NOT abort caller B.
      const sharedAbortA = new AbortController();
      const sharedCallA = disp.query(
        'core.workspace.projectFacts.read',
        { workspaceIds: [cancelIds[0]] },
        { caller: peerCaller, signal: sharedAbortA.signal },
      );
      await waitUntil(() => releaseHolders.length === 1);
      const sharedCallB = disp.query(
        'core.workspace.projectFacts.read',
        { workspaceIds: [cancelIds[0]] },
        { caller: peerCaller },
      );
      // Wait until Caller B has read the manifest and registered as a waiter.
      await waitUntil(() => normalizedCalls >= 2);
      await Promise.resolve();
      sharedAbortA.abort(new Error('caller A left'));
      await expect(sharedCallA).rejects.toThrow();
      expect(abortedSignals).toBe(0);
      expect(releaseHolders.length).toBe(1);
      releaseHolders.shift()?.();
      await expect(sharedCallB).resolves.toEqual({
        facts: {
          [cancelIds[0]]: {
            cloudBinding: null,
            repositoryRemotes: [
              'https://example.invalid/org/facts-cancel-repo-0.git',
            ],
          },
        },
      });

      // Sole caller with 11 uncached repos (8 in-flight, 3 queued): aborting cancels
      // all 8 in-flight probes AND prevents the 3 queued probes from starting.
      startedProbes = 0;
      abortedSignals = 0;
      releaseHolders.length = 0;
      const soleAbort = new AbortController();
      const soleCall = disp.query(
        'core.workspace.projectFacts.read',
        { workspaceIds: cancelIds.slice(1) },
        { caller: peerCaller, signal: soleAbort.signal },
      );
      await waitUntil(() => releaseHolders.length === 8);
      expect(startedProbes).toBe(8);
      soleAbort.abort(new Error('sole caller left'));
      await expect(soleCall).rejects.toThrow();
      await waitUntil(() => abortedSignals === 8);
      expect(abortedSignals).toBe(8);
      expect(startedProbes).toBe(8);

      // Sole caller with a 12-repo multi-repo workspace (8 in-flight, 4 queued
      // inside the shared probe queue): aborting cancels all 8 in-flight probes
      // AND removes the 4 queued probes before they ever start.
      const multiCancelWs = 'facts-cancel-multi-12';
      addWorkspace(multiCancelWs, {
        type: 'multi-repo',
        repos: Array.from({ length: 12 }, (_, i) => ({
          id: `mc-${i}`,
          name: `mc-${i}`,
          repoPath: join(dir, 'repos', `facts-cancel-multi-repo-${i}`),
        })),
      });
      startedProbes = 0;
      abortedSignals = 0;
      releaseHolders.length = 0;
      const multiAbort = new AbortController();
      const multiCall = disp.query(
        'core.workspace.projectFacts.read',
        { workspaceIds: [multiCancelWs] },
        { caller: peerCaller, signal: multiAbort.signal },
      );
      await waitUntil(() => releaseHolders.length === 8);
      expect(startedProbes).toBe(8);
      multiAbort.abort(new Error('multi caller left'));
      await expect(multiCall).rejects.toThrow();
      await waitUntil(() => abortedSignals === 8);
      expect(abortedSignals).toBe(8);
      expect(startedProbes).toBe(8);

      // Aborted probes were not cached: a fresh caller succeeds cleanly.
      gateMode = 'pass';
      const retried = await disp.query(
        'core.workspace.projectFacts.read',
        { workspaceIds: [cancelIds[1]] },
        { caller: peerCaller },
      );
      expect(retried).toEqual({
        facts: {
          [cancelIds[1]]: {
            cloudBinding: null,
            repositoryRemotes: [
              'https://example.invalid/org/facts-cancel-repo-1.git',
            ],
          },
        },
      });
    } finally {
      await boundedGraph.shutdown('golden-bounded');
    }

    // Explicit win32 platform injection: case-insensitive, slash-normalized,
    // and extended-prefix root comparison matches checkout roots while omitting
    // nested plain multi-repo roots without reading process.platform directly.
    const WIN_ROOT_MATCH = 'facts-win32-root-match';
    const WIN_EXTENDED_MATCH = 'facts-win32-ext-match';
    const WIN_NESTED_OMIT = 'facts-win32-nested-omit';
    addWorkspace(WIN_ROOT_MATCH, {
      type: 'multi-repo',
      sourceRepoPath: 'C:\\Users\\Alice\\SourceRoot\\',
      repos: [],
    });
    addWorkspace(WIN_EXTENDED_MATCH, {
      type: 'multi-repo',
      sourceRepoPath: '\\\\?\\C:\\Users\\Alice\\ExtRoot',
      repos: [],
    });
    addWorkspace(WIN_NESTED_OMIT, {
      type: 'multi-repo',
      sourceRepoPath: 'C:\\Users\\Alice\\Parent\\NestedPlain',
      repos: [],
    });
    const win32Toplevels = new Map<string, string>([
      ['C:\\Users\\Alice\\SourceRoot\\', 'c:/users/alice/sourceroot'],
      ['\\\\?\\C:\\Users\\Alice\\ExtRoot', 'C:/Users/Alice/ExtRoot'],
      ['C:\\Users\\Alice\\Parent\\NestedPlain', 'c:/Users/Alice/Parent'],
    ]);
    const win32Origins = new Map<string, string>([
      [
        'C:\\Users\\Alice\\SourceRoot\\',
        'https://example.invalid/org/win-root.git',
      ],
      [
        '\\\\?\\C:\\Users\\Alice\\ExtRoot',
        'https://example.invalid/org/win-ext.git',
      ],
      [
        'C:\\Users\\Alice\\Parent\\NestedPlain',
        'https://example.invalid/org/win-parent-leak.git',
      ],
    ]);
    const win32Graph = createRuntimeProfileGraph({
      profile: 'core',
      identity: {
        runtimeId: 'golden-win32-platform',
        hostId: 'host',
        authorityId: null,
      },
      phaseDeadlineMs: 5_000,
      shutdownTimeoutMs: 500,
      modules: [
        createCoreWorkspaceReferenceRepoModule({
          dataRoot: dataDir,
          normalizer: desktopWorkspaceConfigNormalizer,
          canopyJson: {
            candidates: (dirPath) => getProjectConfigFileCandidates(dirPath),
            read: () => Promise.resolve({ kind: 'missing' }),
          },
          repoRoot: referenceRoot,
          productName: 'Golden',
          platform: 'win32',
          probe: {
            ...boundedProbe,
            readToplevel: (repoPath) =>
              Promise.resolve(win32Toplevels.get(repoPath) ?? null),
            readOriginUrl: (repoPath) =>
              Promise.resolve(win32Origins.get(repoPath) ?? null),
          },
          fileIndexInputs: { searchOptions: () => Promise.reject(new Error()) },
        }),
      ],
    });
    await win32Graph.start();
    try {
      const peerCaller: CanopyCallerDescriptor = {
        principalId: 'local-user',
        clientInstanceId: 'desktop-core-git',
        authorityId: 'golden-win32-platform',
        interfaceKind: 'desktop',
        grants: ['core.workspace.localRepository.read'],
      };
      const disp: CanopyDispatcher = win32Graph.dispatcher;
      expect(
        await disp.query(
          'core.workspace.projectFacts.read',
          {
            workspaceIds: [WIN_ROOT_MATCH, WIN_EXTENDED_MATCH, WIN_NESTED_OMIT],
          },
          { caller: peerCaller },
        ),
      ).toEqual({
        facts: {
          [WIN_ROOT_MATCH]: {
            cloudBinding: null,
            repositoryRemotes: ['https://example.invalid/org/win-root.git'],
          },
          [WIN_EXTENDED_MATCH]: {
            cloudBinding: null,
            repositoryRemotes: ['https://example.invalid/org/win-ext.git'],
          },
          [WIN_NESTED_OMIT]: {
            cloudBinding: null,
            repositoryRemotes: [],
          },
        },
      });
    } finally {
      await win32Graph.shutdown('golden-win32-platform');
    }
  });
});

it('projects a repository initialize failure with the fixed message and numeric Git exit code', async () => {
  const { sendRepositoryCreation } = jest.requireActual<
    typeof GitProvisioningRoute
  >('../canopy-runtime/daemon-git-provisioning-route');
  const message = 'Git could not create the repository.';
  const instruction = jest.fn().mockRejectedValueOnce(
    new localRepositoryClient.CanopyClientError({
      kind: 'internal',
      message,
      details: { gitFailure: 'other', exitCode: 128 },
      retry: { kind: 'never' },
    }),
  );
  const files = jest
    .spyOn(localRepositoryAccess, 'getElectronDaemonFilesContext')
    .mockResolvedValue({ authorityId: 'golden', canonicalDataRoot: tmpdir() });
  const connections = jest
    .spyOn(localRepositoryAccess, 'getElectronDaemonConnections')
    .mockImplementation(
      jest.fn().mockReturnValue({
        get: () => Promise.resolve({ client: { instruction } }),
      }),
    );
  try {
    await expect(
      sendRepositoryCreation(randomUUID(), {
        operation: 'worker.git.repository.initialize',
        effect: { kind: 'empty', directory: tmpdir() },
      }),
    ).rejects.toMatchObject({ message, code: 128 });
  } finally {
    connections.mockRestore();
    files.mockRestore();
  }
});

(hostPlatformOperatingSystem() === 'win32' ? describe.skip : describe)(
  'desktop Git provisioning over the proven peer',
  () => {
    let client: ElectronDaemonClient;
    const { sendRepositoryCreation, sendWorktreeRemove, sendWorktreePrune } =
      jest.requireActual<typeof GitProvisioningRoute>(
        '../canopy-runtime/daemon-git-provisioning-route',
      );
    const SINGLE = SCOPES.single;
    const fenced = (fence: string): object => ({
      payload: {
        kind: 'failed_precondition',
        details: { fence },
        retry: { kind: 'never' },
      },
    });
    let dataRoot: string;
    let daemon: Awaited<ReturnType<typeof startCanopyDaemon>>;
    let publish: (params: CoreMutationFencePublishParams) => Promise<unknown>;
    let closeOwner: () => Promise<void>;
    const spies: jest.SpyInstance[] = [];
    let repository: string;
    const git = (cwd: string, ...args: string[]): string =>
      execFileSync('git', ['-C', cwd, ...args], {
        encoding: 'utf8',
        stdio: 'pipe',
      });

    beforeEach(async () => {
      dataRoot = realpathSync(mkdtempSync(join(tmpdir(), 'git-peer-')));
      await seedFilesystemRecords(dataRoot);
      const secret = randomBytes(32);
      daemon = await startCanopyDaemon({
        dataRoot,
        runtimeMode: 'dev',
        buildVersion: 'test',
        brandId: 'canopy',
        secureDataRoot: join(dataRoot, 'secure'),
        coworkManagedDirName: '.canopy',
        environment: { PATH: process.env.PATH },
        ownerSecret: secret,
        w5Host: true,
      });
      const dataRootHash = createHash('sha256').update(dataRoot).digest('hex');
      process.env.CANOPY_DATA_DIR = dataRoot;
      const endpoint = {
        kind: 'socket',
        path: daemon.descriptor.endpoint.path,
        auth: {
          secret: await readFile(daemon.descriptor.tokenRef, 'utf8'),
          dataRootHash,
        },
      } as const;
      const owner = await connectCanopyClient({
        endpoint,
        clientName: 'owner',
        clientVersion: '1',
        ownerProof: (id) => createCanopyOwnerProof(secret, id, dataRootHash),
        definitions: {
          queries: {},
          instructions: {
            ...CORE_TRANSPORT_INSTRUCTION_DEFINITIONS,
            ...CORE_MUTATION_FENCE_INSTRUCTION_DEFINITIONS,
          },
          streams: CORE_MUTATION_FENCE_STREAM_DEFINITIONS,
        },
      });
      closeOwner = (): Promise<void> => owner.close();
      await owner.instruction('core.client.lease.acquire', {
        clientInstanceId: 'electron-main:owner',
        interfaceKind: 'desktop',
        label: 'desktop',
        interactive: false,
        foreground: false,
        renewalIntervalMs: 15000,
        _meta: { idempotencyKey: randomUUID() },
      });
      await owner.openStream(
        'core.mutationFence.activity',
        {},
        { onFrame: () => undefined },
      );
      publish = (params): Promise<unknown> =>
        owner.instruction('core.mutationFence.publish', {
          ...params,
          revision: 2,
        });
      client = await connectCanopyClient({
        endpoint,
        clientName: 'desktop-git',
        clientVersion: '1',
        definitions: ELECTRON_DAEMON_DEFINITIONS,
        desktopPeerProof: (id) =>
          createCanopyDesktopPeerProof(secret, id, dataRootHash),
      });
      await client.instruction('core.client.lease.acquire', {
        clientInstanceId: 'desktop-core-git',
        interfaceKind: 'desktop',
        label: 'Git',
        interactive: false,
        foreground: false,
        renewalIntervalMs: 15000,
        _meta: { idempotencyKey: randomUUID() },
      });
      const { authorityId } = client.identity;
      if (authorityId === null) throw new Error('daemon has no authority');
      spies.push(
        jest
          .spyOn(localRepositoryAccess, 'getElectronDaemonFilesContext')
          .mockResolvedValue({
            authorityId,
            canonicalDataRoot: dataRoot,
          }),
        jest
          .spyOn(localRepositoryAccess, 'getElectronDaemonConnections')
          .mockImplementation(
            jest
              .fn()
              .mockReturnValue({ get: () => Promise.resolve({ client }) }),
          ),
      );
      repository = join(dataRoot, 'repository');
      await mkdir(repository);
      await publish({ kind: 'snapshot', epoch: 1, fenced: [] });
      await sendRepositoryCreation(randomUUID(), {
        operation: 'worker.git.repository.initialize',
        effect: { kind: 'seeded', directory: repository, name: 'Source' },
      });
      expect(await readFile(join(repository, 'README.md'), 'utf8')).toBe(
        '# Source\n',
      );
    }, 30000);

    afterEach(async () => {
      process.env.CANOPY_DATA_DIR = dataDir;
      for (const spy of spies.splice(0)) spy.mockRestore();
      await resetDaemonCloneJobsForTests();
      await client?.close();
      await closeOwner?.();
      await daemon?.stop('test');
      if (dataRoot) await rm(dataRoot, { recursive: true, force: true });
    });

    it('joins a live clone to the daemon job and maps invalid HEAD details and Git exit codes', async () => {
      const jobId = randomUUID();
      const destination = join(dataRoot, 'clone');
      await mkdir(destination);
      const checkout = jest.spyOn(DaemonCloneJobRegistry.prototype, 'checkout');
      try {
        await runCloneJobInDaemon(
          { id: jobId, remoteUrl: repository },
          async ({ signal, progress }) => {
            await sendRepositoryCreation(randomUUID(), {
              operation: 'worker.git.repository.clone',
              effect: {
                kind: 'live-progress',
                destination,
                url: repository,
                signal,
                onProgress: progress,
              },
            });
            return { id: 'cloned', name: 'Source' };
          },
        );
        expect(checkout).toHaveBeenCalledTimes(1);
        expect(checkout).toHaveBeenCalledWith(jobId);
        const joined = checkout.mock.results[0];
        if (joined?.type !== 'return')
          throw new Error('Clone job was not joined');
        expect(joined.value?.signal).toBeInstanceOf(AbortSignal);
        expect(joined.value?.progress).toEqual(expect.any(Function));
        expect(await readFile(join(destination, 'README.md'), 'utf8')).toBe(
          '# Source\n',
        );
      } finally {
        checkout.mockRestore();
      }
      const clone = async (
        name: string,
        url: string,
        owned: boolean,
      ): Promise<void> => {
        const directory = join(dataRoot, name);
        await mkdir(directory);
        await sendRepositoryCreation(randomUUID(), {
          operation: 'worker.git.repository.clone',
          effect: {
            kind: 'clone',
            destination: directory,
            url,
            destinationCreatedByRequest: owned,
          },
        });
      };
      await expect(
        clone('failed', join(dataRoot, 'missing.git'), false),
      ).rejects.toMatchObject({ code: 128 });
      const remote = join(dataRoot, 'invalid.git');
      git(repository, 'clone', '-q', '--bare', repository, remote);
      git(remote, 'update-ref', 'refs/heads/-bad', 'HEAD');
      git(remote, 'symbolic-ref', 'HEAD', 'refs/heads/-bad');
      for (const owned of [true, false]) {
        const name = owned ? 'owned' : 'reserved';
        const error = await clone(name, remote, owned).catch(
          (cause: unknown) => cause,
        );
        if (
          !(
            error instanceof
            repoSelectionInProcessGit.InvalidRemoteHeadCloneError
          )
        )
          throw error;
        expect(error.code).toBe('invalid-remote-default-branch');
        if (owned) {
          expect(error.cleanupError).toBeUndefined();
          await expect(access(join(dataRoot, name))).rejects.toMatchObject({
            code: 'ENOENT',
          });
        } else {
          expect(error.cleanupError).toBeInstanceOf(Error);
          expect(error.message).toContain(join(dataRoot, name));
          await access(join(dataRoot, name));
        }
      }
    }, 30000);

    it('rolls back a failed source change past a sibling autoDelete hold without losing the original error', async () => {
      const projectId = 'single';
      const workspace = join(dataRoot, 'workspaces', projectId);
      await writeFile(
        join(workspace, 'workspace.json'),
        JSON.stringify({
          version: 1,
          type: 'single-repo',
          repoPath: repository,
          repos: [],
        }),
      );
      await publish({
        kind: 'snapshot',
        epoch: 2,
        fenced: [{ ...SINGLE, hold: 'autoDelete' }],
      });
      await expect(
        sendWorktreePrune({ workspaceId: projectId }, repository),
      ).rejects.toMatchObject(fenced('held'));
      const { applyProjectSourceChangesToWorktree } =
        await import('../lib/project-source-change-apply');
      const { readWorkspaceWorktrees } =
        await import('../lib/workspace-persistence');
      const { createW5DaemonRecordStore, w5RecordPortTransport } =
        await import('../lib/w5-daemon-record-store');
      const { __setDesktopW5FileStoreForTests } =
        await import('../lib/w5-commit-log-file-store');
      __setDesktopW5FileStoreForTests(
        createW5DaemonRecordStore({ transport: w5RecordPortTransport(client) }),
      );
      const original = new Error('failed after the target was recorded');
      let checkout: string | undefined;
      let recorded: string | undefined;
      try {
        await expect(
          applyProjectSourceChangesToWorktree(
            { projectId, target: { mode: 'new', existingWorktreeIds: [] } },
            () => null,
            {
              createWorktree: (repo, path, branch) => {
                git(repo, 'worktree', 'add', '-qb', branch, path);
                checkout = path;
                return Promise.resolve(branch);
              },
              removeWorktree: async (repo, path) => {
                const row = (await readWorkspaceWorktrees(projectId)).find(
                  (candidate) => candidate.displayName === basename(path),
                );
                if (!row) throw new Error('No recorded checkout');
                recorded = row.uuid;
                await sendWorktreeRemove(
                  { workspaceId: projectId, worktreeId: row.uuid },
                  repo,
                  row.displayName,
                  { rollbackCreated: true },
                );
              },
              bestEffortPruneWorktrees: jest.fn(),
            },
            () => {
              throw original;
            },
          ),
        ).rejects.toBe(original);
        expect(recorded).toBeDefined();
        expect(
          (await readWorkspaceWorktrees(projectId)).map((row) => row.uuid),
        ).toEqual([SINGLE.worktreeId]);
        if (!checkout) throw new Error('No checkout created');
        await expect(access(checkout)).rejects.toMatchObject({
          code: 'ENOENT',
        });
        await access(worktreeHome(dataRoot, projectId));
      } finally {
        __setDesktopW5FileStoreForTests(undefined);
      }
    }, 30000);

    it('maps confirmed fallback removal to WorktreePruneRequired and prunes the stale registration', async () => {
      const scope = SCOPES.single;
      const target = worktreeHome(dataRoot, 'single');
      await rm(target, { recursive: true });
      git(repository, 'worktree', 'add', '-qb', 'task', target);
      await expect(
        sendWorktreeRemove(scope, repository, 'wrong'),
      ).rejects.toThrow();
      await publish({
        kind: 'snapshot',
        epoch: 2,
        fenced: [{ ...SINGLE, hold: 'autoDelete' }],
      });
      await expect(
        sendWorktreeRemove(scope, repository, 'task', {
          rollbackCreated: true,
        }),
      ).rejects.toMatchObject(fenced('held'));
      await access(join(target, '.git'));
      await publish({ kind: 'snapshot', epoch: 3, fenced: [] });
      // A locked registration needs --force twice. The worker uses one, then
      // removes the verified folder and reports that the registration remains.
      git(repository, 'worktree', 'lock', target);
      await expect(
        sendWorktreeRemove(scope, repository, 'task'),
      ).rejects.toBeInstanceOf(WorktreePruneRequired);
      await expect(access(target)).rejects.toMatchObject({ code: 'ENOENT' });
      expect(git(repository, 'worktree', 'list', '--porcelain')).toContain(
        target,
      );
      git(repository, 'worktree', 'unlock', target);
      await sendWorktreePrune({ workspaceId: 'single' }, repository);
      expect(git(repository, 'worktree', 'list', '--porcelain')).not.toContain(
        target,
      );
    }, 30000);
  },
);
