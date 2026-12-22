import { installRoutedW5GoldenStore } from '../lib/__tests__/fixtures/w5-routed-golden-store';
// CAN-4070 rule: captured on the unchanged `worktree:list-branches` and
// `home:list-branch-targets` IPC handlers before CAN-4107 routed them through
// `worker.git.branch.list`. Real data root, workspace records, registries,
// Git checkouts, bare origins and default-branch freshness file; only IPC
// registration is mocked.
import { settleDetachedWork } from '@canopy/desktop-shared/node/lib/detached-work';
import { execFileSync } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import {
  createCanopyDesktopPeerProof,
  createInMemoryFramedPair,
} from '@canopy/core-transport';
import {
  openFenceOwner,
  type FenceOwner,
} from '../../../../core-daemon/src/__tests__/fence-owner-fixtures';
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  promises as fsPromises,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { decodeWorktreeBaseBranch } from '@canopy/protocol/remote-control/shell';
import { baseBranchRef } from '@canopy/ui-app';
import {
  CANOPY_IN_PROCESS_WORKER_TARGET_ID,
  CORE_CONFIG_GIT_EXECUTABLE_INSTRUCTION_DEFINITIONS,
  CORE_CONFIG_PROVIDER_CARRYOVER_QUERY_DEFINITIONS,
  decodeCanopyError,
  encodeCanopyError,
  WorkerGitBranchListParamsSchema,
  WorkerGitBranchSchema,
  type CanopyCallerDescriptor,
  type WorkerGitBranchListParams,
  type WorkerGitBranchListResult,
} from '@canopy/protocol/canopy-core';
import {
  CanopyClientError,
  createCanopyClient,
  type CanopyAuthorityConnection,
  type CanopyClientQueryOptions,
} from '@canopy/core-client';
import {
  CanopyOutcomeUnknownError,
  markCanopyAnswer,
  markCanopyInvalidResult,
} from '@canopy/core-client/outcome';
import { CanopyOperationError } from '@canopy/core-runtime';
import {
  deriveLocalAuthorityIdentity,
  hostLocalAuthorityObservation,
} from '@canopy/core-platform';
import { createGitReadHost } from '@canopy/core-platform/git-read/host';
import { createGitWriteHost } from '@canopy/core-platform/git-write/host';
import {
  canopyDaemonRefusalError,
  connectCanopyClient,
} from '@canopy/core-client/node';
import { deriveWorktreeUuid } from '@canopy/core-runtime/node/w5/worktree-identity';
import {
  createGitBranch,
  checkoutGitBranch,
  createRecordedWorkerGitHosts,
  createWorkerGitBranchListHandlers,
  createWorkerGitCheckoutWriteHandlers,
  GitRepositoryReadError,
  invalidRemoteDefaultCounts,
  parseGitBranchName,
  type GitRepositoryRead,
  type GitRepositoryReader,
  type GitRepositoryWritePort,
} from '@canopy/core-runtime/node/git';
import {
  APP_ADVISOR_PROJECT_ID,
  CODE_REVIEW_CHAT_PROJECT_ID,
  IPC_CHANNELS,
  PLAN_EXPLORE_CHAT_PROJECT_ID,
  SHARED_CONTAINER_VIEWER_PROJECT_ID,
  STANDALONE_CHAT_PROJECT_ID,
  WORKSPACE_ROOT_REPO_ID,
} from '@canopy/desktop-shared/types';
import type * as AutomationDaemon from './helpers/automation-daemon';

const mockHandlers = new Map<
  string,
  (event: unknown, request: unknown) => Promise<unknown>
>();
jest.mock('../lib/daemon-automation-store-route', () =>
  jest.requireActual<typeof AutomationDaemon>('./helpers/automation-daemon'),
);
jest.mock('../lib/daemon-automation-run-route', () =>
  jest.requireActual<typeof AutomationDaemon>('./helpers/automation-daemon'),
);

jest.mock('../ipc/register', () => ({
  registerIpcHandler: (
    channel: string,
    handler: (event: unknown, request: unknown) => Promise<unknown>,
  ): void => {
    mockHandlers.set(channel, handler);
  },
}));

import { registerWorktreeHandlers } from '../ipc/worktrees';
import { registerHomeSurfaceHandlers } from '../ipc/home-surface';
import { registerGitExecutableHandlers } from '../ipc/git-executable';
import { dialog as electronDialog } from 'electron';
import {
  createDaemonGitExecutableSelectRoute,
  type DaemonGitExecutableSelect,
} from '../canopy-runtime/daemon-git-executable-select-route';
import {
  createDaemonProviderCarryoverRoute,
  type DaemonProviderCarryoverRead,
} from '../canopy-runtime/daemon-provider-carryover-route';
import {
  resolveInheritedCursorRoots,
  resolveInheritedProviderHomes,
} from '@canopy/desktop-shared/node/cursor/inherited-roots';
import { brandEnvName } from '@canopy/execution-engine/brand/env';
import { createElectronDaemonConnectionService } from '../canopy-runtime/electron-daemon-connection';
import * as corePlatform from '@canopy/core-platform';
import * as preferencesStore from '../lib/preferences-store';
import type { DaemonConfigUpdateClient } from '../canopy-runtime/daemon-config-update-route';
import { createSingleRepoWorktree } from '../lib/worktree-service';
import {
  createOptionsForNewWorktreeBaseTarget,
  defaultNewWorktreeBaseTarget,
} from '../../renderer/src/stores/homeComposerStore';
import { recordGitDefaultBranch } from '../lib/git-default-branch-freshness';
import { DEFAULT_BRANCH_FRESHNESS_TTL_MS } from '../lib/git-default-branch';
import { registerCodeReviewTarget } from '../lib/code-review-registry';
import { registerPlanExploreTarget } from '../lib/plan-explore-registry';
import { getCoworkWorkspaceRootDir } from '../lib/paths';
import { resolveWorktreeTargetIds } from '../lib/resolve-worktree';
import {
  getWorkspaceType,
  registerWorkspaceTypes,
} from '../lib/workspace-registry';
import {
  createDesktopRuntime,
  type DesktopCanopyDispatcher,
} from '../canopy-runtime/desktop-runtime';
import {
  createDaemonGitRoute,
  type DaemonGitRoute,
  type DaemonGitRouteOptions,
} from '../canopy-runtime/daemon-git-route';
import { createElectronDaemonCallerLifetime } from '../canopy-runtime/electron-daemon-caller-lifetime';
import {
  ELECTRON_DAEMON_DEFINITIONS,
  type ElectronDaemonClient,
} from '../canopy-runtime/electron-daemon-host';
import {
  startCanopyDaemon,
  type RunningCanopyDaemon,
} from '../../../../core-daemon/src/daemon';
import { createRecordedDefaultBranchEffect } from '../../../../core-daemon/src/git-repository-chain';
import { resolveRepository } from '../canopy-runtime/worker-git-adapter';
import { workspaceManifestReadable } from '../lib/worktree-health';
import { FakeSender } from '../canopy-runtime/__tests__/daemon-files-route-harness';
import { createReachableDaemonGitRoute } from '../canopy-runtime/daemon-git-reachability';
import type { DaemonGitQueryClient } from '../canopy-runtime/daemon-git-route';
import type { ReadRoutePlatform } from '../canopy-runtime/daemon-read-route-guard';
import {
  WORKER_GIT_EXECUTABLE_SCHEMA_REVISION,
  WorkerGitMergeBaseGetParamsSchema,
  type CanopyHostExecution,
  type WorkerGitExecutableGetResult,
} from '@canopy/protocol/canopy-core';
import {
  createWorkerGitExecutableHandlers,
  type WorkerGitExecutableObservation,
} from '@canopy/core-runtime/node/git';
import {
  createDesktopDaemonGitRoute,
  getDesktopDaemonGitRoute,
} from '../canopy-runtime/electron-daemon-git-access';
import {
  DaemonGitEnvironmentError,
  daemonGitRequestExecution,
} from '../canopy-runtime/daemon-git-environment';
import {
  electronDaemonRefusal,
  markUnreachable,
} from '../canopy-runtime/electron-daemon-connection';
import * as electronDaemonAccess from '../canopy-runtime/electron-daemon-access';
import { getElectronDaemonHealth } from '../canopy-runtime/electron-daemon-health';
import { resetDaemonWorktreeReadsForTests } from '../canopy-runtime/daemon-worktree-read-route';
import {
  getGitExecutableStatus,
  legacyGitExecutableStatus,
  readWorktreeBranchPublication,
} from '../canopy-runtime/worker-git-dispatch';
import { LOCAL_DESKTOP_AUTHORITY_ID } from '../canopy-runtime/desktop-runtime-identity';
import { registerActivityGoldenHandlers } from './helpers/activity-golden-registration';
import * as backgroundProcess from '../lib/background-process';
import {
  clearCachedGitExecutablePath,
  detectGitExecutableShared,
  ensureGitExecutablePublished,
  getCachedGitExecutablePath,
  getResolvedGitExecutableForSpawn,
  resetGitExecutableAdoptionForTests,
  setCachedGitExecutablePath,
} from '../lib/git-executable';
import type * as GitExecutableModule from '../lib/git-executable';
import { resolveWorktreeRepoPath } from '../lib/worktree-repo-path';
import { setGitExecutableResolver } from '@canopy/desktop-shared/lib/git';
import * as gitHelpers from '../lib/git';
import * as processCleanup from '../lib/worktree-process-cleanup';
import * as sharedCliReads from '@canopy/desktop-shared/node/lib/worktree-cli-reads';
import { removeArchiveWorktree } from '../archive/archive-git-operations';
import { removeGitWorktree as removeSharedGitWorktree } from '@canopy/desktop-shared/node/lib/worktree-create-effects';
import { InvalidWorktreePathError } from '@canopy/desktop-shared/node/lib/worktree-path-refusal';
import { toAppError } from '@canopy/protocol/app-errors';
import { refreshWorktreeDiffStats } from '../services/worktree-diff-stats-cache';
import * as defaultBranchHelpers from '../lib/git-default-branch';
import * as daemonFreshness from '../../../../../packages/core-runtime/src/node/git/default-branch';
import * as freshnessStore from '../lib/git-default-branch-freshness';
import * as mainProcessLogging from '../lib/main-process-logging';
import { READ_ROUTE_TABLE } from '../canopy-runtime/daemon-read-route-guard';

import { AutomationsService } from '../automations/service';
import * as chatService from '../services/chat-service';
import * as hostBridge from '../remote-control/host/bridge-window';
import { RemoteHostSession } from '../remote-control/host/host-session';
import { RemoteHostConnection } from '../remote-control/client/host-connection';
import { RemoteUploadStore } from '../remote-control/host/uploads';
import { RpcPeer } from '../remote-control/transport/rpc-peer';
import type { SecureSession } from '../remote-control/transport/session-manager';
import type { IpcMainInvokeEvent } from 'electron';
import type { DeviceKind } from '@canopy/protocol/device-relay';
import { deriveDesktopIpcCaller } from '../canopy-runtime/desktop-ipc-caller';
import type * as WaitDiagnostics from '../observability/chat-wait-diagnostics';
import type * as WorktreeReadRouteModule from '../canopy-runtime/daemon-worktree-read-route';
import type * as RepoEntriesModule from '../lib/worktree-repo-entries';
import type * as ResolveWorktreeModule from '../lib/resolve-worktree';
import type * as DaemonConnectionModule from '../canopy-runtime/electron-daemon-connection';
import type * as W5FlipGateModule from '../lib/w5-flip-gate';

jest.mock('../observability/chat-wait-diagnostics', () => {
  const actual = jest.requireActual<typeof WaitDiagnostics>(
    '../observability/chat-wait-diagnostics',
  );
  return {
    ...actual,
    startChatWaitOperation: (
      options: Parameters<typeof actual.startChatWaitOperation>[0],
    ): WaitDiagnostics.ChatWaitOperation =>
      actual.startChatWaitOperation({
        ...options,
        record: (): void => undefined,
      }),
  };
});
import {
  HelloResultSchema,
  InvokeParamsSchema,
  REMOTE_METHODS,
  REMOTE_PROTOCOL_VERSION,
} from '../remote-control/remote-protocol';
import { InMemoryRelayHub } from '../remote-control/__tests__/in-memory-relay';
import {
  createTestDevice,
  openControlSession,
} from '../remote-control/__tests__/session-pair';
import { type AutomationCreateRequest } from '@canopy/desktop-shared/types';
import { getAutomationsFilePath } from '../lib/paths';
import { stopPolling } from '../lib/github-poller';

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

function worktreeDir(workspaceId: string, worktreeId: string): string {
  return join(workspaceDir(workspaceId), 'worktrees', worktreeId);
}

function commit(path: string, file: string): void {
  writeFileSync(join(path, file), `${file}\n`);
  git(path, ['add', '.']);
  git(path, ['commit', '-q', '-m', file]);
}

function initRepo(path: string): void {
  mkdirSync(path, { recursive: true });
  git(path, ['init', '-q', '-b', 'main']);
  git(path, ['config', 'user.email', 'golden@example.com']);
  git(path, ['config', 'user.name', 'Golden']);
  commit(path, 'README.md');
}

/** A bare origin with main, develop and release; its HEAD names main. */
function createOrigin(name: string): string {
  const seed = join(dir, 'seeds', name);
  initRepo(seed);
  git(seed, ['branch', 'develop']);
  git(seed, ['branch', 'release']);
  const origin = join(dir, 'origins', `${name}.git`);
  mkdirSync(join(origin, '..'), { recursive: true });
  execFileSync('git', ['clone', '-q', '--bare', seed, origin], {
    stdio: 'pipe',
  });
  return origin;
}

function cloneOrigin(origin: string, name: string): string {
  const path = join(dir, 'clones', name);
  mkdirSync(join(path, '..'), { recursive: true });
  execFileSync('git', ['clone', '-q', origin, path], { stdio: 'pipe' });
  git(path, ['config', 'user.email', 'golden@example.com']);
  git(path, ['config', 'user.name', 'Golden']);
  return path;
}

function originHead(repo: string): string {
  try {
    return git(repo, ['symbolic-ref', 'refs/remotes/origin/HEAD']);
  } catch {
    return '(unset)';
  }
}

async function seedFreshness(
  repo: string,
  defaultBranch: string,
  resolvedAt: number,
): Promise<void> {
  await recordGitDefaultBranch({
    identity: {
      commonDir: realpathSync(join(repo, '.git')),
      originUrl: git(repo, ['remote', 'get-url', 'origin']),
    },
    defaultBranch,
    resolvedAt,
  });
}

function workspaceEntry(id: string, type: string, order: number): object {
  return { id, name: id, type, color: '#38BDF8', collapsed: false, order };
}

const LEGACY_CREATED_AT = '2026-10-26T00:00:00.000Z';

function writeWorktrees(workspaceId: string, ids: string[]): void {
  writeJson(join(workspaceDir(workspaceId), 'worktrees.json'), {
    version: 1,
    worktrees: ids.map((id) => ({
      id,
      branchName: id,
      createdAt: LEGACY_CREATED_AT,
    })),
  });
}

/** The worktree ID every reader assigns to a seeded version 1 row. */
function worktreeUuid(workspaceId: string, name: string): string {
  return deriveWorktreeUuid(workspaceId, name, LEGACY_CREATED_AT);
}

/** The checkout directory of a listed worktree, named after its display name. */
function checkoutDirOf(workspaceId: string, worktreeId: string): string {
  const list: unknown = JSON.parse(
    readFileSync(join(workspaceDir(workspaceId), 'worktrees.json'), 'utf8'),
  );
  const rows: unknown = Reflect.get(Object(list), 'worktrees');
  const row: unknown = Array.isArray(rows)
    ? rows.find((entry) => Reflect.get(Object(entry), 'uuid') === worktreeId)
    : undefined;
  const name: unknown = Reflect.get(Object(row), 'displayName');
  if (typeof name !== 'string')
    throw new Error(`Worktree ${worktreeId} missing`);
  return worktreeDir(workspaceId, name);
}

function addSingleRepoWorkspace(id: string, repo: string): void {
  writeJson(join(workspaceDir(id), 'workspace.json'), {
    version: 1,
    type: 'single-repo',
    repoPath: repo,
    repos: [],
  });
}

const FRESH_WS = 'fresh-ws';
const STALE_WS = 'stale-ws';
const REPAIR_WS = 'repair-ws';
const OFFLINE_WS = 'offline-ws';
const OFFLINE_STALE_WS = 'offline-stale-ws';
const OFFLINE_CONVENTIONAL_WS = 'offline-conventional-ws';
const NO_ORIGIN_WS = 'no-origin-ws';
const MULTI_WS = 'multi-ws';
const MULTI_NO_SOURCE_WS = 'multi-no-source-ws';
const COWORK_WS = 'cowork-ws';
const WORKTREE = 'feature-01';
const OTHER_WORKTREE = 'feature-02';

const repos: Record<string, string> = {};
const origins: Record<string, string> = {};
let freshnessPath: string;
let closeW5Store: (() => Promise<void>) | undefined;

beforeAll(async () => {
  dir = realpathSync(mkdtempSync(join(tmpdir(), 'git-branch-list-golden-')));
  dataDir = join(dir, 'data');
  freshnessPath = join(dataDir, 'git-default-branch-freshness.json');
  originalDataDir = process.env.CANOPY_DATA_DIR;
  process.env.CANOPY_DATA_DIR = dataDir;

  for (const id of [
    FRESH_WS,
    STALE_WS,
    REPAIR_WS,
    OFFLINE_WS,
    OFFLINE_STALE_WS,
    OFFLINE_CONVENTIONAL_WS,
    MULTI_WS,
  ]) {
    origins[id] = createOrigin(id);
    repos[id] = cloneOrigin(origins[id], id);
  }
  // A fetched branch that exists only on the remote, plus a local-only one.
  git(join(dir, 'seeds', FRESH_WS), ['branch', 'remote-only']);
  git(join(dir, 'seeds', FRESH_WS), [
    'push',
    '-q',
    origins[FRESH_WS],
    'remote-only',
  ]);
  git(repos[FRESH_WS], ['fetch', '-q', 'origin']);
  git(repos[FRESH_WS], ['branch', 'local-only']);
  git(repos[FRESH_WS], [
    'worktree',
    'add',
    '-q',
    '-b',
    WORKTREE,
    worktreeDir(FRESH_WS, WORKTREE),
  ]);
  git(repos[FRESH_WS], [
    'worktree',
    'add',
    '-q',
    '-b',
    OTHER_WORKTREE,
    worktreeDir(FRESH_WS, OTHER_WORKTREE),
  ]);
  for (const id of [
    STALE_WS,
    REPAIR_WS,
    OFFLINE_WS,
    OFFLINE_STALE_WS,
    OFFLINE_CONVENTIONAL_WS,
  ])
    git(repos[id], [
      'worktree',
      'add',
      '-q',
      '-b',
      WORKTREE,
      worktreeDir(id, WORKTREE),
    ]);

  // Stale and divergent local origin/HEAD knowledge.
  git(repos[STALE_WS], ['remote', 'set-head', 'origin', 'develop']);
  git(repos[REPAIR_WS], ['remote', 'set-head', 'origin', 'develop']);
  // Offline: origin points at a missing repository.
  for (const id of [OFFLINE_WS, OFFLINE_STALE_WS, OFFLINE_CONVENTIONAL_WS])
    git(repos[id], [
      'remote',
      'set-url',
      'origin',
      join(dir, 'origins', 'missing.git'),
    ]);
  git(repos[OFFLINE_STALE_WS], ['remote', 'set-head', 'origin', '-d']);
  git(repos[OFFLINE_CONVENTIONAL_WS], ['remote', 'set-head', 'origin', '-d']);

  repos[NO_ORIGIN_WS] = join(dir, 'clones', NO_ORIGIN_WS);
  initRepo(repos[NO_ORIGIN_WS]);
  git(repos[NO_ORIGIN_WS], ['branch', 'topic']);
  git(repos[NO_ORIGIN_WS], [
    'worktree',
    'add',
    '-q',
    '-b',
    WORKTREE,
    worktreeDir(NO_ORIGIN_WS, WORKTREE),
  ]);

  // Multi-repo: a source-backed root checkout and one member checkout.
  const memberOrigin = createOrigin('member');
  repos.member = cloneOrigin(memberOrigin, 'member');
  git(repos[MULTI_WS], [
    'worktree',
    'add',
    '-q',
    '-b',
    WORKTREE,
    worktreeDir(MULTI_WS, WORKTREE),
  ]);
  git(repos.member, [
    'worktree',
    'add',
    '-q',
    '-b',
    WORKTREE,
    join(worktreeDir(MULTI_WS, WORKTREE), 'repos', 'member'),
  ]);

  writeJson(join(dataDir, 'workspaces', 'index.json'), {
    version: 1,
    workspaces: [
      ...[
        FRESH_WS,
        STALE_WS,
        REPAIR_WS,
        OFFLINE_WS,
        OFFLINE_STALE_WS,
        OFFLINE_CONVENTIONAL_WS,
        NO_ORIGIN_WS,
      ].map((id, order) => workspaceEntry(id, 'single-repo', order)),
      workspaceEntry(MULTI_WS, 'multi-repo', 20),
      workspaceEntry(MULTI_NO_SOURCE_WS, 'multi-repo', 21),
      workspaceEntry(COWORK_WS, 'cowork', 22),
    ],
  });
  for (const id of [
    FRESH_WS,
    STALE_WS,
    REPAIR_WS,
    OFFLINE_WS,
    OFFLINE_STALE_WS,
    OFFLINE_CONVENTIONAL_WS,
    NO_ORIGIN_WS,
  ]) {
    addSingleRepoWorkspace(id, repos[id]);
    writeWorktrees(
      id,
      id === FRESH_WS ? [WORKTREE, OTHER_WORKTREE] : [WORKTREE],
    );
  }
  writeJson(join(workspaceDir(MULTI_WS), 'workspace.json'), {
    version: 1,
    type: 'multi-repo',
    sourceRepoPath: repos[MULTI_WS],
    repos: [{ id: 'member', name: 'member', repoPath: repos.member }],
  });
  writeWorktrees(MULTI_WS, [WORKTREE]);
  writeJson(join(workspaceDir(MULTI_NO_SOURCE_WS), 'workspace.json'), {
    version: 1,
    type: 'multi-repo',
    repos: [{ id: 'member', name: 'member', repoPath: repos.member }],
  });
  writeJson(join(workspaceDir(COWORK_WS), 'workspace.json'), {
    version: 1,
    type: 'cowork',
    repos: [],
  });

  const now = Date.now();
  await seedFreshness(repos[FRESH_WS], 'develop', now - 1_000);
  const stale = now - DEFAULT_BRANCH_FRESHNESS_TTL_MS - 60_000;
  await seedFreshness(repos[STALE_WS], 'release', stale);
  await seedFreshness(repos[OFFLINE_STALE_WS], 'release', stale);

  await registerCodeReviewTarget(`${FRESH_WS}--${WORKTREE}`, {
    projectId: FRESH_WS,
    worktreeId: WORKTREE,
  });
  await registerPlanExploreTarget('plan-01', {
    projectId: MULTI_WS,
    worktreeId: WORKTREE,
  });

  registerHandlers();
  closeW5Store = await installRoutedW5GoldenStore();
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

let runtime: DesktopCanopyDispatcher | undefined;

function registerHandlers(
  daemonGitRoute?: () => DaemonGitRoute,
  unusedGit = false,
  resolveCaller: (event: IpcMainInvokeEvent) => CanopyCallerDescriptor = () =>
    desktopCaller,
): void {
  const unused = (): never => {
    throw new Error('The direct Git runtime was touched.');
  };
  runtime = createDesktopRuntime(
    unusedGit
      ? {
          workerGitHost: {
            authorityId: desktopCaller.authorityId,
            resolveRepository: unused,
            reads: unused,
            now: unused,
          },
        }
      : {},
  );
  const accessors = {
    dispatcher: runtime,
    resolveCaller,
    ...(daemonGitRoute && { daemonGitRoute }),
  };
  registerWorktreeHandlers(() => null, accessors);
  registerHomeSurfaceHandlers(accessors);
}

afterAll(async () => {
  await closeW5Store?.();
  await runtime?.shutdown();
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
    .replace(/spawn \S+ ENOENT/g, 'spawn <git> ENOENT');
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
    ...(typeof code === 'string' ? { code } : {}),
  };
}

type Outcome = { result: unknown } | { error: Record<string, unknown> };

async function ipc(channel: string, request: unknown): Promise<Outcome> {
  const handler = mockHandlers.get(channel);
  if (!handler) throw new Error(`${channel} was not registered`);
  try {
    const event = { sender: routeSender };
    return { result: await handler(event, request) };
  } catch (error) {
    return { error: describeError(error) };
  }
}

// CAN-7169: names a hostile remote can advertise as its HEAD. Each one is a
// valid ref name, so a remote can serve it, and each one parses as an option.
const REFUSED_REMOTE_BRANCH_NAMES = [
  '--delete',
  '-a',
  '--upload-pack=sub/pwned',
  '-b',
];

function markerPath(): string {
  return join(dir, 'PWNED');
}

/** A program `--upload-pack=sub/pwned` would run from the repository. */
function plantMarkerProgram(repo: string): void {
  mkdirSync(join(repo, 'sub'), { recursive: true });
  writeFileSync(
    join(repo, 'sub', 'pwned'),
    `#!/bin/sh\necho ran > '${markerPath()}'\nexec git-upload-pack "$@"\n`,
    { mode: 0o755 },
  );
}

interface GitStateSnapshot {
  config: string;
  packedRefs: string;
  remoteRefs: string;
  originHead: string;
  freshness: string;
}

/** The on-disk state a refused name must leave byte-identical. */
function gitStateSnapshot(repo: string): GitStateSnapshot {
  const common = git(repo, [
    'rev-parse',
    '--path-format=absolute',
    '--git-common-dir',
  ]);
  const packed = join(common, 'packed-refs');
  return {
    config: readFileSync(join(common, 'config'), 'utf8'),
    packedRefs: existsSync(packed) ? readFileSync(packed, 'utf8') : '(absent)',
    remoteRefs: git(repo, [
      'for-each-ref',
      '--format=%(refname) %(objectname) %(symref)',
      'refs/remotes',
    ]),
    originHead: originHead(repo),
    freshness: freshnessBytes(),
  };
}

const routeSender = new FakeSender(1);

function freshnessBytes(): string {
  return existsSync(freshnessPath) ? readFileSync(freshnessPath, 'utf8') : '';
}

/** The freshness file with entry keys checked against their identity. */
function freshnessEntries(): unknown {
  const text = freshnessBytes();
  if (!text) return null;
  const parsed: unknown = JSON.parse(text);
  if (typeof parsed !== 'object' || parsed === null) return parsed;
  const version: unknown = Reflect.get(parsed, 'version');
  const entries: unknown = Reflect.get(parsed, 'entries');
  if (typeof entries !== 'object' || entries === null) return parsed;
  return {
    version,
    entries: Object.entries(entries)
      .map(([key, value]: [string, unknown]) => {
        if (typeof value !== 'object' || value === null) return { key, value };
        const commonDir: unknown = Reflect.get(value, 'commonDir');
        const originHash: unknown = Reflect.get(value, 'originHash');
        const defaultBranch: unknown = Reflect.get(value, 'defaultBranch');
        return {
          keyMatchesCommonDir:
            typeof commonDir === 'string' &&
            key === createHash('sha256').update(commonDir).digest('hex'),
          commonDir: typeof commonDir === 'string' ? scrub(commonDir) : null,
          originHashLength:
            typeof originHash === 'string' ? originHash.length : null,
          defaultBranch,
          resolvedAt: scrub(String(Reflect.get(value, 'resolvedAt'))),
        };
      })
      .sort((left, right) =>
        String(left.commonDir).localeCompare(String(right.commonDir)),
      ),
  };
}

/** One IPC call with the default-branch effects it left behind. */
async function observe(
  channel: string,
  request: unknown,
  repo?: string,
): Promise<Record<string, unknown>> {
  const before = freshnessBytes();
  const beforeHead = repo ? originHead(repo) : undefined;
  const outcome = await ipc(channel, request);
  return {
    outcome,
    freshnessFileChanged: freshnessBytes() !== before,
    ...(repo
      ? { originHeadBefore: beforeHead, originHeadAfter: originHead(repo) }
      : {}),
  };
}

const listBranches = (
  request: unknown,
  repo?: string,
): Promise<Record<string, unknown>> =>
  observe(IPC_CHANNELS.worktreeListBranches, request, repo);
const branchTargets = (
  request: unknown,
  repo?: string,
): Promise<Record<string, unknown>> =>
  observe(IPC_CHANNELS.homeListBranchTargets, request, repo);

describe('worktree:list-branches', () => {
  it('serves a fresh stored default without a remote lookup or write', async () => {
    expect(
      await listBranches(
        { projectId: FRESH_WS, worktreeId: WORKTREE },
        repos[FRESH_WS],
      ),
    ).toMatchSnapshot();
  });

  it('revalidates a stale stored default, records it and repairs origin/HEAD', async () => {
    expect(
      await listBranches(
        { projectId: STALE_WS, worktreeId: WORKTREE },
        repos[STALE_WS],
      ),
    ).toMatchSnapshot();
    expect(freshnessEntries()).toMatchSnapshot('freshness after revalidation');
    // The recorded value is now fresh: a changed remote HEAD is not consulted.
    git(origins[STALE_WS], ['symbolic-ref', 'HEAD', 'refs/heads/develop']);
    expect(
      await listBranches(
        { projectId: STALE_WS, worktreeId: WORKTREE },
        repos[STALE_WS],
      ),
    ).toMatchSnapshot('after the record');
  });

  it('records a remote default without stored knowledge and repairs origin/HEAD', async () => {
    expect(
      await listBranches(
        { projectId: REPAIR_WS, worktreeId: WORKTREE },
        repos[REPAIR_WS],
      ),
    ).toMatchSnapshot();
  });

  it('falls back offline to local origin/HEAD, a stale value, then conventional refs', async () => {
    expect(
      await listBranches(
        { projectId: OFFLINE_WS, worktreeId: WORKTREE },
        repos[OFFLINE_WS],
      ),
    ).toMatchSnapshot('local origin/HEAD');
    expect(
      await listBranches(
        { projectId: OFFLINE_STALE_WS, worktreeId: WORKTREE },
        repos[OFFLINE_STALE_WS],
      ),
    ).toMatchSnapshot('stale stored value');
    expect(
      await listBranches(
        { projectId: OFFLINE_CONVENTIONAL_WS, worktreeId: WORKTREE },
        repos[OFFLINE_CONVENTIONAL_WS],
      ),
    ).toMatchSnapshot('conventional refs');
  });

  it('lists a repository without origin and no default branch', async () => {
    expect(
      await listBranches(
        { projectId: NO_ORIGIN_WS, worktreeId: WORKTREE },
        repos[NO_ORIGIN_WS],
      ),
    ).toMatchSnapshot();
  });

  it('selects multi-repo checkouts by repository id', async () => {
    for (const repoId of [
      undefined,
      WORKSPACE_ROOT_REPO_ID,
      'member',
      'absent',
    ])
      expect(
        await listBranches({
          projectId: MULTI_WS,
          worktreeId: WORKTREE,
          ...(repoId === undefined ? {} : { repoId }),
        }),
      ).toMatchSnapshot(`repoId ${String(repoId)}`);
  });

  it('resolves registry-backed chat scopes to the real worktree', async () => {
    expect(
      await listBranches({
        projectId: CODE_REVIEW_CHAT_PROJECT_ID,
        worktreeId: `${FRESH_WS}--${WORKTREE}`,
      }),
    ).toMatchSnapshot('code review');
    expect(
      await listBranches({
        projectId: CODE_REVIEW_CHAT_PROJECT_ID,
        worktreeId: `${FRESH_WS}--${WORKTREE}`,
        repoId: WORKSPACE_ROOT_REPO_ID,
      }),
    ).toMatchSnapshot('code review workspace root');
    expect(
      await listBranches({
        projectId: CODE_REVIEW_CHAT_PROJECT_ID,
        worktreeId: `${FRESH_WS}--${WORKTREE}`,
        repoId: 'member',
      }),
    ).toMatchSnapshot('code review child repository');
    expect(
      await listBranches({
        projectId: PLAN_EXPLORE_CHAT_PROJECT_ID,
        worktreeId: 'plan-01',
      }),
    ).toMatchSnapshot('plan explore');
    expect(
      await listBranches({
        projectId: CODE_REVIEW_CHAT_PROJECT_ID,
        worktreeId: 'unregistered--scope',
      }),
    ).toMatchSnapshot('unregistered code review');
    expect(
      await listBranches({
        projectId: PLAN_EXPLORE_CHAT_PROJECT_ID,
        worktreeId: 'unregistered-plan',
      }),
    ).toMatchSnapshot('unregistered plan explore');
  });

  it('keeps the failures of non-repository and unknown scopes', async () => {
    for (const request of [
      { projectId: COWORK_WS, worktreeId: 'home' },
      { projectId: 'ghost-ws', worktreeId: WORKTREE },
    ])
      expect(await listBranches(request)).toMatchSnapshot(request.projectId);
  });

  it('keeps identifier validation messages', async () => {
    for (const request of [
      { projectId: 'Bad', worktreeId: WORKTREE },
      { projectId: FRESH_WS, worktreeId: '' },
      { projectId: FRESH_WS, worktreeId: WORKTREE, repoId: 'Bad' },
      { projectId: FRESH_WS, worktreeId: WORKTREE, repoId: 42 },
    ])
      expect(await listBranches(request)).toMatchSnapshot(
        JSON.stringify(request),
      );
  });
});

describe('home:list-branch-targets', () => {
  it('reports the source branch state and clears it after an external first commit', async () => {
    const repo = repos[NO_ORIGIN_WS];
    const branch = 'unborn-home';
    git(repo, ['symbolic-ref', 'HEAD', `refs/heads/${branch}`]);
    try {
      expect(
        await ipc(IPC_CHANNELS.homeListBranchTargets, {
          workspaceId: NO_ORIGIN_WS,
        }),
      ).toMatchObject({ result: { supported: true, headUnborn: true } });
      git(repo, [
        'commit',
        '--allow-empty',
        '-qm',
        'first commit on source branch',
      ]);
      expect(
        await ipc(IPC_CHANNELS.homeListBranchTargets, {
          workspaceId: NO_ORIGIN_WS,
        }),
      ).toMatchObject({ result: { supported: true, headUnborn: false } });
    } finally {
      git(repo, ['symbolic-ref', 'HEAD', 'refs/heads/main']);
      git(repo, ['branch', '-D', branch]);
    }
  });

  it('lists the reference repository of a single-repo workspace', async () => {
    expect(
      await branchTargets({ workspaceId: FRESH_WS }, repos[FRESH_WS]),
    ).toMatchSnapshot();
  });

  it('lists the source repository of a multi-repo workspace', async () => {
    expect(
      await branchTargets({ workspaceId: MULTI_WS }, repos[MULTI_WS]),
    ).toMatchSnapshot();
  });

  it('reports unsupported workspaces without a reference repository', async () => {
    for (const workspaceId of [MULTI_NO_SOURCE_WS, COWORK_WS, 'ghost-ws'])
      expect(await branchTargets({ workspaceId })).toMatchSnapshot(workspaceId);
  });

  it('keeps identifier validation messages', async () => {
    for (const workspaceId of ['Bad', '', 7])
      expect(await branchTargets({ workspaceId })).toMatchSnapshot(
        JSON.stringify(workspaceId),
      );
  });
});

const branchListManifest = {
  schemaRevisions: new Map([['worker.git.branch.list', 2]]),
};

// CAN-5501: the production adapter and IPC projections against the daemon's
// recorded Git host and fixed-command runner. Only the connection is in memory.
describe('daemon branch-list route equivalence', () => {
  const authorityId = 'authority-can-5501';
  const lifetime = createElectronDaemonCallerLifetime();
  const connection = new AbortController();
  const reads: GitRepositoryRead[] = [];
  const queryOptions: Array<CanopyClientQueryOptions | undefined> = [];
  const routes: DaemonGitRoute[] = [];
  let gitHost: ReturnType<typeof createGitReadHost>;
  let writeHost: ReturnType<typeof createGitWriteHost>;
  let onRead: ((read: GitRepositoryRead) => void) | undefined;
  // CAN-9912: the daemon's own Git writes (origin/HEAD repair), counted.
  const daemonWrites = jest.fn<
    ReturnType<GitRepositoryWritePort['run']>,
    Parameters<GitRepositoryWritePort['run']>
  >((...args) => writeHost.port.run(...args));
  let handlers: ReturnType<typeof createWorkerGitBranchListHandlers>;
  let branchHost: ReturnType<typeof createRecordedWorkerGitHosts>['branchList'];
  const query = jest.fn(
    async (
      _name: 'worker.git.branch.list',
      params: WorkerGitBranchListParams,
      options?: CanopyClientQueryOptions,
    ) => {
      queryOptions.push(options);
      try {
        return await handlers['worker.git.branch.list'](
          WorkerGitBranchListParamsSchema.parse(params),
          {
            requestId: 'route-test',
            caller: {
              ...desktopCaller,
              authorityId,
              grants: ['worker.git.read', 'worker.git.write'],
            },
            signal: options?.signal ?? new AbortController().signal,
            metadata: options?.metadata ?? {},
            ...(options?.execution && { execution: options.execution }),
          },
        );
      } catch (error) {
        if (!(error instanceof CanopyOperationError)) throw error;
        throw new CanopyClientError(
          decodeCanopyError(
            JSON.parse(JSON.stringify(encodeCanopyError(error))),
          ),
        );
      }
    },
  );
  const hostContext = jest.fn(() => Promise.resolve({ authorityId }));
  const connections = jest.fn(() => ({
    get: (): Promise<{
      client: { signal: AbortSignal; query: typeof query };
    }> =>
      Promise.resolve({
        client: {
          signal: connection.signal,
          manifest: branchListManifest,
          query,
        },
      }),
  }));
  let executionSequence = 0;
  const execution = jest.fn(() => ({
    childEnvironment: {
      GIT_TERMINAL_PROMPT: '0',
      GCM_INTERACTIVE: 'never',
      REQUEST: String(++executionSequence),
      PATH: process.env.PATH ?? '',
    },
  }));
  const routeFor = (
    overrides: Partial<DaemonGitRouteOptions> = {},
  ): DaemonGitRoute => {
    const route = createDaemonGitRoute({
      lifetime,
      hostContext,
      connections,
      workspaceType: () => 'single-repo',
      resolveWorktreeTargetIds: (projectId, worktreeId) => ({
        projectId,
        worktreeId,
      }),
      platform: 'darwin',
      selectable: new Set(['git.branch.list']),
      execution,
      ...overrides,
    });
    routes.push(route);
    return route;
  };
  const checkout: WorkerGitBranchListParams = {
    scope: {
      workspaceId: REPAIR_WS,
      worktreeId: worktreeUuid(REPAIR_WS, WORKTREE),
    },
    repository: { kind: 'checkout' },
  };
  const neverDirect = jest.fn(
    (): Promise<never> =>
      Promise.reject(new Error('Direct fallback was touched.')),
  );
  const list = (
    route: DaemonGitRoute,
    params = checkout,
    caller = desktopCaller,
  ): Promise<WorkerGitBranchListResult> =>
    route.branchList(params, { caller }, { sender: routeSender }, neverDirect);

  beforeAll(() => {
    // The same fixtures and records as the unchanged IPC golden above.
    gitHost = createGitReadHost({
      os: process.platform === 'linux' ? 'linux' : 'darwin',
      environment: process.env,
      probeDirectory: dir,
    });
    writeHost = createGitWriteHost({
      os: process.platform === 'linux' ? 'linux' : 'darwin',
      environment: process.env,
      selectExecutable: (signal) =>
        gitHost.selectWriteExecutable(() => Promise.resolve(''), signal),
    });
    const reader: GitRepositoryReader = {
      read: (read, cwd, invocation) => {
        reads.push(read);
        onRead?.(read);
        return gitHost.repository.readRepository({
          read,
          cwd,
          signal: invocation.signal,
          readSavedExecutablePath: () => Promise.resolve(''),
          ...(invocation.environment && {
            environment: invocation.environment,
          }),
        });
      },
      selectExecutable: (request) =>
        gitHost.repository.selectExecutable({
          ...request,
          readSavedExecutablePath: () => Promise.resolve(''),
        }),
    };
    const writes = { run: daemonWrites };
    const hosts = createRecordedWorkerGitHosts({
      dataRoot: dataDir,
      authorityId,
      recordsTargetId: CANOPY_IN_PROCESS_WORKER_TARGET_ID,
      os: process.platform,
      arch: process.arch,
      git: reader,
      writes,
      // CAN-9912: wired as the daemon wires it (daemon.ts).
      remoteDefaultEffect: createRecordedDefaultBranchEffect({
        admitRepair: () => (): void => undefined,
        dataRoot: dataDir,
        git: reader,
        writes,
      }),
    });
    branchHost = hosts.branchList;
    handlers = createWorkerGitBranchListHandlers(branchHost);
  });
  afterAll(async () => {
    routes.forEach((route) => route.dispose());
    lifetime.disposeAll();
    await writeHost.stop(new AbortController().signal);
    await gitHost.stop(new AbortController().signal);
  });
  beforeEach(() => {
    query.mockClear();
    hostContext.mockClear();
    connections.mockClear();
    execution.mockClear();
    daemonWrites.mockClear();
    onRead = undefined;
    neverDirect.mockClear();
    reads.length = 0;
    queryOptions.length = 0;
  });

  it('CAN-9912 skips effects when a best-effort HEAD read swallows cancellation', async () => {
    const controller = new AbortController();
    const effect = jest.fn(() => Promise.resolve());
    const handler = createWorkerGitBranchListHandlers({
      ...branchHost,
      remoteDefaultEffect: () => Promise.resolve(effect),
      reads: () => ({
        readBranchRefs: (): Promise<string> => Promise.resolve(''),
        readWorktreeList: (): Promise<{
          output: string;
          checkoutPath: string;
        }> =>
          Promise.resolve({
            output: '',
            checkoutPath: repos[FRESH_WS],
          }),
        defaultBranchFacts: {
          readHint: (): Promise<null> => Promise.resolve(null),
          readRemoteHead: (): Promise<string | null> => Promise.resolve('main'),
          readLocalOriginHead: (): Promise<string | null> =>
            Promise.resolve(null),
          readConventional: (): Promise<string | null> => Promise.resolve(null),
        },
        readHeadUnborn: async (): Promise<never> => {
          await new Promise<void>((resolve) => setImmediate(resolve));
          controller.abort();
          throw controller.signal.reason;
        },
      }),
    })['worker.git.branch.list'];
    try {
      await handler(
        { ...checkout, includeHeadState: true, recordRemoteDefault: true },
        {
          requestId: 'cancel-before-effect',
          caller: {
            ...desktopCaller,
            grants: ['worker.git.read', 'worker.git.write'],
          },
          metadata: {},
          signal: controller.signal,
        },
      );
    } catch (error) {
      expect(error).toBe(controller.signal.reason);
    }
    expect(controller.signal.aborted).toBe(true);
    expect(effect).not.toHaveBeenCalled();
  });

  it('CAN-9912 drains a started repair but skips a cancelled queued freshness write and repair', async () => {
    const path = repos[FRESH_WS];
    const prepare = branchHost.remoteDefaultEffect?.bind(branchHost);
    if (!prepare) throw new Error('No recorded effect');
    const first = new AbortController();
    const second = new AbortController();
    const prepareFor = (signal: AbortSignal): ReturnType<typeof prepare> =>
      prepare(
        { path, recorded: [path] },
        {
          signal,
          requestId: 'queued-effect',
          caller: desktopCaller,
          metadata: {},
        },
        { workspaceId: FRESH_WS },
      );
    const active = await prepareFor(first.signal);
    const waiting = await prepareFor(second.signal);
    if (!active || !waiting) throw new Error('Missing Git identity');
    let entered!: () => void;
    let release!: () => void;
    const started = new Promise<void>((resolve) => {
      entered = resolve;
    });
    const blocked = new Promise<void>((resolve) => {
      release = resolve;
    });
    daemonWrites.mockImplementationOnce(async () => {
      entered();
      await blocked;
      return { exitCode: 0, stdout: '' };
    });
    const now = Date.now();
    const running = active('queued-first', now);
    await started;
    const before = freshnessBytes();
    const pending = waiting('queued-second', now + 1);
    first.abort();
    second.abort();
    release();
    await Promise.all([running, pending]);
    expect(daemonWrites).toHaveBeenCalledTimes(1);
    expect(freshnessBytes()).toBe(before);
  });

  it('CAN-9912 skips both effects when cancelled behind another repository in the freshness file queue', async () => {
    const prepare = branchHost.remoteDefaultEffect?.bind(branchHost);
    if (!prepare) throw new Error('No recorded effect');
    const waiting = new AbortController();
    const path = repos[FRESH_WS];
    const effect = await prepare(
      { path, recorded: [path] },
      {
        signal: waiting.signal,
        requestId: 'other-repository',
        caller: desktopCaller,
        metadata: {},
      },
      { workspaceId: FRESH_WS },
    );
    if (!effect) throw new Error('Missing Git identity');
    const entered = Promise.withResolvers<void>();
    const gate = Promise.withResolvers<void>();
    const rename = fsPromises.rename;
    const publish = jest
      .spyOn(fsPromises, 'rename')
      .mockImplementationOnce(async (from, to) => {
        entered.resolve();
        await gate.promise;
        await rename(from, to);
      });
    try {
      const first = seedFreshness(repos[STALE_WS], 'main', Date.now());
      await Promise.race([
        entered.promise,
        first.then(() => {
          throw new Error('Expected to block the first writer');
        }),
      ]);
      const pending = effect('cancelled-in-file-queue', Date.now());
      // Let the independent repository chain reach the blocked file queue.
      await new Promise<void>((resolve) => setImmediate(resolve));
      waiting.abort();
      gate.resolve();
      await Promise.all([first, pending]);
      expect(publish).toHaveBeenCalledTimes(1);
      expect(freshnessBytes()).not.toContain('cancelled-in-file-queue');
      expect(daemonWrites).not.toHaveBeenCalled();
    } finally {
      gate.resolve();
      publish.mockRestore();
    }
  });

  it('CAN-9912 keeps Windows config on unrelated reads and matches the branch hint to the filtered origin', async () => {
    const repo = repos[FRESH_WS];
    const origin = git(repo, ['remote', 'get-url', 'origin']);
    const previous = process.env;
    await seedFreshness(repo, 'develop', Date.now());
    process.env = {
      ...previous,
      GIT_CONFIG_COUNT: '1',
      GIT_CONFIG_KEY_0: 'url.rewritten.insteadOf',
      GIT_CONFIG_VALUE_0: origin,
    };
    try {
      expect(
        daemonGitRequestExecution('repository-read', 'win32').childEnvironment
          .GIT_CONFIG_VALUE_0,
      ).toBe(origin);
      const route = routeFor({
        platform: 'win32',
        execution: undefined,
        repositoryPath: () => Promise.resolve(repo),
      });
      await list(route, {
        scope: { workspaceId: FRESH_WS },
        repository: { kind: 'reference' },
      });
      expect(queryOptions[0]?.execution?.childEnvironment).not.toHaveProperty(
        'GIT_CONFIG_COUNT',
      );
      expect(query.mock.calls[0]?.[1]).toMatchObject({
        allowRemoteLookup: false,
        defaultBranchHint: { defaultBranch: 'develop' },
      });
    } finally {
      process.env = previous;
    }
  });

  it('keeps the legacy closed result and opts into verified source HEAD state', async () => {
    const route = routeFor();
    const params: WorkerGitBranchListParams = {
      scope: { workspaceId: NO_ORIGIN_WS },
      repository: { kind: 'reference' },
    };
    expect(await list(route, params)).not.toHaveProperty('headUnborn');
    expect(
      await list(route, { ...params, includeHeadState: true }),
    ).toHaveProperty('headUnborn', false);
    const repo = repos[NO_ORIGIN_WS];
    git(repo, ['symbolic-ref', 'HEAD', 'refs/heads/unborn-daemon']);
    try {
      expect(
        await list(route, { ...params, includeHeadState: true }),
      ).toHaveProperty('headUnborn', true);
    } finally {
      git(repo, ['symbolic-ref', 'HEAD', 'refs/heads/main']);
    }
  });

  it('lists cached branch bases without consulting origin on the relay path', async () => {
    const result = await query('worker.git.branch.list', {
      ...checkout,
      allowRemoteLookup: false,
      defaultBranchHint: {
        defaultBranch: 'cached-base',
        resolvedAt: '2000-01-01T00:00:00.000Z',
      },
    });
    expect(result.branches.length).toBeGreaterThan(0);
    expect(result.defaultBranch).toBe('cached-base');
    expect(result.defaultBranchSource).toBe('stale-hint');
    expect(reads.some((read) => read.kind === 'remote-head')).toBe(false);
  });

  it('preserves the repositoryUnavailable code through the L0 error codec', () => {
    const error = new CanopyOperationError({
      kind: 'failed_precondition',
      code: 'worker.git.branch.repositoryUnavailable',
      message: 'The workspace has no source repository.',
      retry: { kind: 'never' },
    });
    const wire: unknown = JSON.parse(JSON.stringify(encodeCanopyError(error)));
    expect(decodeCanopyError(wire)).toEqual(error.payload);
    expect(
      new CanopyOperationError(decodeCanopyError(wire)).runtimeCause,
    ).toBeUndefined();
  });

  it('returns byte-identical checkout and reference IPC results without touching the direct runtime', async () => {
    const cases = [
      [
        IPC_CHANNELS.worktreeListBranches,
        { projectId: FRESH_WS, worktreeId: worktreeUuid(FRESH_WS, WORKTREE) },
      ],
      [
        IPC_CHANNELS.worktreeListBranches,
        { projectId: MULTI_WS, worktreeId: worktreeUuid(MULTI_WS, WORKTREE) },
      ],
      [
        IPC_CHANNELS.worktreeListBranches,
        {
          projectId: MULTI_WS,
          worktreeId: worktreeUuid(MULTI_WS, WORKTREE),
          repoId: WORKSPACE_ROOT_REPO_ID,
        },
      ],
      [
        IPC_CHANNELS.worktreeListBranches,
        {
          projectId: MULTI_WS,
          worktreeId: worktreeUuid(MULTI_WS, WORKTREE),
          repoId: 'member',
        },
      ],
      [IPC_CHANNELS.homeListBranchTargets, { workspaceId: FRESH_WS }],
      [IPC_CHANNELS.homeListBranchTargets, { workspaceId: MULTI_WS }],
    ] as const;
    const direct: Outcome[] = [];
    for (const [channel, request] of cases)
      direct.push(await ipc(channel, request));
    await runtime?.shutdown();
    registerHandlers(() => routeFor(), true);
    for (const [index, [channel, request]] of cases.entries())
      expect(JSON.stringify(await ipc(channel, request))).toBe(
        JSON.stringify(direct[index]),
      );
    expect(query).toHaveBeenCalledTimes(cases.length);
    expect(reads.filter((read) => read.kind === 'remote-head')).toHaveLength(0);
    expect(execution).toHaveBeenCalledTimes(cases.length);
    expect(queryOptions[0]?.execution).not.toEqual(queryOptions[1]?.execution);
    for (const [channel, request] of [
      [IPC_CHANNELS.homeListBranchTargets, { workspaceId: MULTI_NO_SOURCE_WS }],
      [IPC_CHANNELS.homeListBranchTargets, { workspaceId: COWORK_WS }],
    ] as const)
      expect(await ipc(channel, request)).toEqual({
        result: { supported: false, branches: [], defaultBranch: null },
      });
  });

  // CAN-9912 (Ruling 18:45): the daemon is the one writer; main records and
  // repairs nothing for a routed list.
  it('records one remote result and repairs origin/HEAD in the daemon, then forwards the fresh hint without another write', async () => {
    await seedFreshness(
      repos[REPAIR_WS],
      'release',
      Date.now() - DEFAULT_BRANCH_FRESHNESS_TTL_MS - 60_000,
    );
    git(repos[REPAIR_WS], ['remote', 'set-head', 'origin', 'develop']);
    const record = jest.spyOn(freshnessStore, 'recordGitDefaultBranch');
    const repair = jest.spyOn(gitHelpers, 'setLocalRemoteHeadBranch');
    const identity = {
      commonDir: realpathSync(join(repos[REPAIR_WS], '.git')),
      originUrl: git(repos[REPAIR_WS], ['remote', 'get-url', 'origin']),
    };
    try {
      const route = routeFor();
      const remote = await list(route);
      expect(remote.defaultBranchSource).toBe('remote');
      expect(remote.defaultBranch).toBe('main');
      expect(record).not.toHaveBeenCalled();
      expect(repair).not.toHaveBeenCalled();
      expect(
        await freshnessStore.readGitDefaultBranchFreshness(identity),
      ).toMatchObject({ defaultBranch: 'main' });
      expect(daemonWrites).toHaveBeenCalledTimes(1);
      expect(daemonWrites.mock.calls[0]?.[0]).toEqual({
        kind: 'remote-set-head',
        branch: 'main',
      });
      expect(originHead(repos[REPAIR_WS])).toBe('refs/remotes/origin/main');
      const before = freshnessBytes();
      const hinted = await list(route);
      expect(hinted).toEqual({ ...remote, defaultBranchSource: 'hint' });
      expect(freshnessBytes()).toBe(before);
      expect(daemonWrites).toHaveBeenCalledTimes(1);
      expect(record).not.toHaveBeenCalled();
      expect(repair).not.toHaveBeenCalled();
      expect(reads.filter((read) => read.kind === 'remote-head')).toHaveLength(
        1,
      );
      expect(query.mock.calls[1]?.[1].defaultBranchHint?.defaultBranch).toBe(
        'main',
      );
    } finally {
      record.mockRestore();
      repair.mockRestore();
    }
  });

  it('CAN-9912 repairs an origin/HEAD naming a distinct branch that differs only by trailing Unicode whitespace', async () => {
    const repo = repos[REPAIR_WS];
    await seedFreshness(
      repo,
      'release',
      Date.now() - DEFAULT_BRANCH_FRESHNESS_TTL_MS - 60_000,
    );
    // Git accepts both names; `main` + NBSP is not `main`.
    git(repo, ['update-ref', 'refs/remotes/origin/main ', 'HEAD']);
    git(repo, [
      'symbolic-ref',
      'refs/remotes/origin/HEAD',
      'refs/remotes/origin/main ',
    ]);
    const headFile = join(repo, '.git', 'refs', 'remotes', 'origin', 'HEAD');
    try {
      const remote = await list(routeFor());
      expect(remote).toMatchObject({
        defaultBranchSource: 'remote',
        defaultBranch: 'main',
      });
      expect(daemonWrites).toHaveBeenCalledTimes(1);
      expect(daemonWrites.mock.calls[0]?.[0]).toEqual({
        kind: 'remote-set-head',
        branch: 'main',
      });
      // Exact bytes: a trimming reader would hide the difference.
      expect(readFileSync(headFile, 'utf8')).toBe(
        'ref: refs/remotes/origin/main\n',
      );
    } finally {
      git(repo, ['remote', 'set-head', 'origin', 'main']);
      git(repo, ['update-ref', '-d', 'refs/remotes/origin/main ']);
    }
  });

  it('keeps remote freshness attached to the identity observed before the lookup', async () => {
    const repo = repos[REPAIR_WS];
    const originUrl = git(repo, ['remote', 'get-url', 'origin']);
    const identity = {
      commonDir: realpathSync(join(repo, '.git')),
      originUrl,
    };
    await seedFreshness(
      repo,
      'release',
      Date.now() - DEFAULT_BRANCH_FRESHNESS_TTL_MS - 60_000,
    );
    onRead = (read): void => {
      if (read.kind === 'remote-head')
        git(repo, ['remote', 'set-url', 'origin', origins[FRESH_WS]]);
    };
    try {
      expect(await list(routeFor())).toMatchObject({
        defaultBranch: 'main',
        defaultBranchSource: 'remote',
      });
      expect(
        await freshnessStore.readGitDefaultBranchFreshness({
          ...identity,
          originUrl: origins[FRESH_WS],
        }),
      ).toBeNull();
      expect(
        await freshnessStore.readGitDefaultBranchFreshness(identity),
      ).toMatchObject({
        defaultBranch: 'main',
      });
      expect(neverDirect).not.toHaveBeenCalled();
    } finally {
      git(repo, ['remote', 'set-url', 'origin', originUrl]);
    }
  });

  // CAN-9912 Run 3: Git is the effect. A cancel that lands before Git is
  // launched writes nothing; one that lands after Git ran keeps its write.
  it.each([
    ['caller', 'before'],
    ['caller', 'after'],
    ['deadline', 'before'],
    ['deadline', 'after'],
  ] as const)(
    'answers %s aborts typed during the repair, which launches Git only if it was not cancelled %s launch',
    async (source, launch) => {
      await seedFreshness(
        repos[REPAIR_WS],
        'release',
        Date.now() - DEFAULT_BRANCH_FRESHNESS_TTL_MS - 60_000,
      );
      git(repos[REPAIR_WS], ['remote', 'set-head', 'origin', 'develop']);
      const controller = new AbortController();
      const deadline = new AbortController();
      const timeout = jest
        .spyOn(AbortSignal, 'timeout')
        .mockReturnValue(deadline.signal);
      const abort = (): void =>
        (source === 'caller' ? controller : deadline).abort();
      daemonWrites.mockImplementationOnce(async (...args) => {
        if (launch === 'before') abort();
        const output = await writeHost.port.run(...args);
        if (launch === 'after') abort();
        return output;
      });
      try {
        await expect(
          routeFor().branchList(
            checkout,
            { caller: desktopCaller, signal: controller.signal },
            { sender: routeSender },
            neverDirect,
          ),
        ).rejects.toMatchObject({
          payload: {
            kind: source === 'caller' ? 'cancelled' : 'deadline_exceeded',
          },
        });
        await Promise.resolve(query.mock.results[0]?.value as unknown).catch(
          () => undefined,
        );
        expect(daemonWrites).toHaveBeenCalledTimes(1);
        expect(originHead(repos[REPAIR_WS])).toBe(
          launch === 'before'
            ? 'refs/remotes/origin/develop'
            : 'refs/remotes/origin/main',
        );
        expect(neverDirect).not.toHaveBeenCalled();
      } finally {
        timeout.mockRestore();
        git(repos[REPAIR_WS], ['remote', 'set-head', 'origin', 'main']);
      }
    },
  );

  it('forwards only the identity-matched Electron hint, not a supplied hint', async () => {
    const readHint = jest
      .spyOn(defaultBranchHelpers, 'readDefaultBranchHint')
      .mockResolvedValueOnce(null);
    try {
      await list(routeFor(), {
        ...checkout,
        defaultBranchHint: {
          defaultBranch: 'unrelated-repository',
          resolvedAt: new Date().toISOString(),
        },
      });
      expect(query.mock.calls[0]?.[1].defaultBranchHint).toBeUndefined();
    } finally {
      readHint.mockRestore();
    }
  });

  it('normalizes a legacy timestamp without changing hint selection or writing freshness', async () => {
    const resolvedAt = new Date().toUTCString();
    const readHint = jest
      .spyOn(defaultBranchHelpers, 'readDefaultBranchHint')
      .mockResolvedValueOnce({ defaultBranch: 'release', resolvedAt });
    try {
      const before = freshnessBytes();
      const result = await list(routeFor());
      expect(result.defaultBranchSource).toBe('hint');
      expect(result.defaultBranch).toBe('release');
      expect(query.mock.calls[0]?.[1].defaultBranchHint?.resolvedAt).toBe(
        new Date(resolvedAt).toISOString(),
      );
      expect(reads.filter((read) => read.kind === 'remote-head')).toHaveLength(
        0,
      );
      expect(freshnessBytes()).toBe(before);
    } finally {
      readHint.mockRestore();
    }
  });

  it('keeps omitted hints additive, rejects malformed hints, and applies no effects to local or conventional results', async () => {
    for (const [workspaceId, source] of [
      [OFFLINE_WS, 'local-origin-head'],
      [OFFLINE_STALE_WS, 'stale-hint'],
      [OFFLINE_CONVENTIONAL_WS, 'conventional'],
      [NO_ORIGIN_WS, null],
    ] as const) {
      const before = freshnessBytes();
      const head = originHead(repos[workspaceId]);
      const result = await list(routeFor(), {
        scope: { workspaceId, worktreeId: worktreeUuid(workspaceId, WORKTREE) },
        repository: { kind: 'checkout' },
      });
      expect(result.defaultBranchSource).toBe(source);
      expect(freshnessBytes()).toBe(before);
      expect(originHead(repos[workspaceId])).toBe(head);
    }
    expect(WorkerGitBranchListParamsSchema.safeParse(checkout).success).toBe(
      true,
    );
    for (const defaultBranchHint of [
      {},
      { defaultBranch: '', resolvedAt: 'bad' },
      { defaultBranch: 'main', resolvedAt: 'bad' },
    ])
      expect(
        WorkerGitBranchListParamsSchema.safeParse({
          ...checkout,
          defaultBranchHint,
        }).success,
      ).toBe(false);
  });

  it('uses the optional hint up to, but not including, its TTL boundary and rejects future freshness', async () => {
    const now = Date.now();
    const fixed = createWorkerGitBranchListHandlers({
      ...branchHost,
      now: () => now,
    });
    const context = {
      requestId: 'hint-boundary',
      caller: desktopCaller,
      metadata: {},
      signal: new AbortController().signal,
    };
    for (const [age, source] of [
      [0, 'hint'],
      [DEFAULT_BRANCH_FRESHNESS_TTL_MS - 1, 'hint'],
      [DEFAULT_BRANCH_FRESHNESS_TTL_MS, 'remote'],
      [-1, 'remote'],
    ] as const) {
      const result = await fixed['worker.git.branch.list'](
        {
          scope: { workspaceId: FRESH_WS },
          repository: { kind: 'reference' },
          defaultBranchHint: {
            defaultBranch: 'release',
            resolvedAt: new Date(now - age).toISOString(),
          },
        },
        context,
      );
      expect(result.defaultBranchSource).toBe(source);
      expect(result.defaultBranch).toBe(source === 'hint' ? 'release' : 'main');
    }
    const omitted = await fixed['worker.git.branch.list'](
      { scope: { workspaceId: FRESH_WS }, repository: { kind: 'reference' } },
      context,
    );
    expect(omitted.defaultBranchSource).toBe('remote');
    expect(omitted.defaultBranch).toBe('main');
    expect(reads.filter((read) => read.kind === 'remote-head')).toHaveLength(3);
  });

  it('refuses unresolved repositories before daemon contact rather than silently dropping effects', async () => {
    await expect(
      list(routeFor({ repositoryPath: () => Promise.resolve(null) })),
    ).rejects.toMatchObject({
      payload: { code: 'worker.git.branch.repositoryUnavailable' },
    });
    expect(hostContext).not.toHaveBeenCalled();
    expect(connections).not.toHaveBeenCalled();
    expect(neverDirect).not.toHaveBeenCalled();
  });

  it.each([
    'unavailable',
    'deadline_exceeded',
    'capability_unavailable',
    'invalid_argument',
  ] as const)('keeps %s typed without fallback', async (kind) => {
    const before = freshnessBytes();
    const head = originHead(repos[REPAIR_WS]);
    query.mockRejectedValueOnce(
      new CanopyClientError({ kind, message: kind, retry: { kind: 'never' } }),
    );
    await expect(list(routeFor())).rejects.toMatchObject({ payload: { kind } });
    expect(freshnessBytes()).toBe(before);
    expect(originHead(repos[REPAIR_WS])).toBe(head);
    expect(neverDirect).not.toHaveBeenCalled();
  });

  it('rejects a schema-skewed result and a host failure without fallback', async () => {
    query.mockResolvedValueOnce(
      Object.assign(
        { branches: [], defaultBranch: null, defaultBranchSource: null },
        { unexpected: true },
      ),
    );
    await expect(list(routeFor())).rejects.toMatchObject({
      payload: { kind: 'internal' },
    });
    await expect(
      list(
        routeFor({
          hostContext: () => Promise.reject(new Error('host failed')),
        }),
      ),
    ).rejects.toMatchObject({ payload: { kind: 'internal' } });
    expect(neverDirect).not.toHaveBeenCalled();
  });

  it('keeps connection setup failure typed without contacting the query or falling back', async () => {
    await expect(
      list(
        routeFor({
          connections: () => ({
            get: (): Promise<never> =>
              Promise.reject(
                new CanopyClientError({
                  kind: 'unavailable',
                  message: 'connection refused',
                  retry: { kind: 'never' },
                }),
              ),
          }),
        }),
      ),
    ).rejects.toMatchObject({ payload: { kind: 'unavailable' } });
    expect(query).not.toHaveBeenCalled();
    expect(neverDirect).not.toHaveBeenCalled();
  });

  it("presents main's own Git environment refusal as its app error, with nothing sent (CAN-10730)", async () => {
    const { toIpcRejection } = await import('../ipc/app-error-rejection');
    const { decodeIpcAppError, formatIpcLegacyError } =
      await import('@canopy/protocol/app-errors/ipc-rejection');
    let thrown: unknown;
    try {
      await list(
        routeFor({
          execution: () => {
            throw new DaemonGitEnvironmentError();
          },
        }),
      );
    } catch (error) {
      thrown = error;
    }
    expect(thrown).toMatchObject({ payload: { kind: 'internal' } });
    expect(query).not.toHaveBeenCalled();
    expect(neverDirect).not.toHaveBeenCalled();
    // What the renderer decodes from the channel's real IPC rejection, under
    // stable policy. Its legacy text is what a paired controller's bridge
    // relays for a code outside the remote display set.
    const appErrorPolicy = await import('../ipc/app-error-policy');
    const stable = jest
      .spyOn(appErrorPolicy, 'ipcShowsRawErrorDetail')
      .mockReturnValue(false);
    const channel = IPC_CHANNELS.worktreeListBranches;
    let rejection: Error;
    try {
      rejection = toIpcRejection(channel, thrown);
    } finally {
      stable.mockRestore();
    }
    const decoded = decodeIpcAppError(
      formatIpcLegacyError(channel, `${rejection.name}: ${rejection.message}`),
    );
    const title = "Couldn't run this Git action.";
    const description =
      "The app's environment variables are too many or too large to pass to Git, so nothing ran. Remove unused ones or shorten long values, then restart the app.";
    expect(decoded?.appError).toMatchObject({
      code: 'external.git_environment_too_large',
      copy: { title, description },
    });
    expect(decoded?.legacy).toBe(`Error: ${title} ${description}`);
  });

  it('accepts an empty listing without writing freshness or origin/HEAD', async () => {
    const empty = {
      branches: [],
      defaultBranch: null,
      defaultBranchSource: null,
    };
    query.mockResolvedValueOnce(empty);
    const before = freshnessBytes();
    const head = originHead(repos[REPAIR_WS]);
    expect(await list(routeFor())).toEqual(empty);
    expect(freshnessBytes()).toBe(before);
    expect(originHead(repos[REPAIR_WS])).toBe(head);
    expect(neverDirect).not.toHaveBeenCalled();
  });

  it('cancels a pre-retired request before host context or connection creation', async () => {
    const controller = new AbortController();
    controller.abort();
    await expect(
      routeFor().branchList(
        checkout,
        { caller: desktopCaller, signal: controller.signal },
        { sender: routeSender },
        neverDirect,
      ),
    ).rejects.toMatchObject({ payload: { kind: 'cancelled' } });
    expect(hostContext).not.toHaveBeenCalled();
    expect(connections).not.toHaveBeenCalled();
    expect(neverDirect).not.toHaveBeenCalled();
  });

  it('CAN-9912 settles a caller cancellation only once the dispatched daemon query has answered', async () => {
    const caller = new AbortController();
    const dispatched = Promise.withResolvers<void>();
    let answered = false;
    query.mockImplementationOnce(async (_name, _params, options) => {
      dispatched.resolve();
      const signal = options?.signal;
      if (signal && !signal.aborted)
        await new Promise<void>((resolve) =>
          signal.addEventListener('abort', () => resolve(), { once: true }),
        );
      // The daemon answers after the cancel reached it and its writes drained.
      await new Promise<void>((resolve) => setTimeout(resolve, 20));
      answered = true;
      throw new Error('cancelled');
    });
    const pending = routeFor().branchList(
      checkout,
      { caller: desktopCaller, signal: caller.signal },
      { sender: routeSender },
      neverDirect,
    );
    await dispatched.promise;
    caller.abort();
    await expect(pending).rejects.toMatchObject({
      payload: { kind: 'cancelled' },
    });
    expect(answered).toBe(true);
    expect(neverDirect).not.toHaveBeenCalled();
  });

  it('bounds a stalled query and never applies late effects or falls back', async () => {
    const deadline = new AbortController();
    const timeout = jest
      .spyOn(AbortSignal, 'timeout')
      .mockReturnValue(deadline.signal);
    let reply:
      | ((value: {
          branches: [];
          defaultBranch: string;
          defaultBranchSource: 'remote';
        }) => void)
      | undefined;
    query.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          reply = resolve;
          deadline.abort();
        }),
    );
    try {
      await expect(
        list(routeFor({ queryDeadlineMs: 1_000 })),
      ).rejects.toMatchObject({ payload: { kind: 'deadline_exceeded' } });
      expect(timeout).toHaveBeenCalledWith(1_000);
      expect(query).toHaveBeenCalledTimes(1);
      const before = freshnessBytes();
      reply?.({
        branches: [],
        defaultBranch: 'release',
        defaultBranchSource: 'remote',
      });
      await Promise.resolve();
      expect(freshnessBytes()).toBe(before);
      expect(neverDirect).not.toHaveBeenCalled();
    } finally {
      timeout.mockRestore();
    }
  });

  it('keeps unknown hosts, remote bridges, non-window and app-managed requests direct without lazy dependencies', async () => {
    const direct = jest.fn(() =>
      Promise.resolve({
        branches: [],
        defaultBranch: null,
        defaultBranchSource: null,
      }),
    );
    const cases: Array<{
      options?: Partial<DaemonGitRouteOptions>;
      params?: WorkerGitBranchListParams;
      caller?: CanopyCallerDescriptor;
    }> = [
      { options: { selectable: undefined, platform: null } },
      { options: { platform: null } },
      { caller: { ...desktopCaller, clientInstanceId: 'remote-bridge:1' } },
      { caller: { ...desktopCaller, interfaceKind: 'portal' } },
      {
        caller: {
          ...desktopCaller,
          clientInstanceId: 'electron-web-contents:2',
        },
      },
      ...[
        APP_ADVISOR_PROJECT_ID,
        CODE_REVIEW_CHAT_PROJECT_ID,
        PLAN_EXPLORE_CHAT_PROJECT_ID,
        SHARED_CONTAINER_VIEWER_PROJECT_ID,
      ].map((workspaceId) => ({
        params: { ...checkout, scope: { ...checkout.scope, workspaceId } },
      })),
      {
        params: {
          ...checkout,
          scope: { ...checkout.scope, authorityId: 'other-authority' },
        },
      },
      {
        params: {
          ...checkout,
          scope: { ...checkout.scope, targetId: 'other-target' },
        },
      },
    ];
    for (const entry of cases)
      await routeFor(entry.options).branchList(
        entry.params ?? checkout,
        { caller: entry.caller ?? desktopCaller },
        { sender: routeSender },
        direct,
      );
    expect(direct).toHaveBeenCalledTimes(cases.length);
    expect(hostContext).not.toHaveBeenCalled();
    expect(connections).not.toHaveBeenCalled();
    expect(execution).not.toHaveBeenCalled();
    // Linux is eligible; a selected query must reach the client.
    await list(routeFor({ platform: 'linux' }));
    expect(query).toHaveBeenCalledTimes(1);
    // CAN-4729, CAN-9905: production selection reaches the daemon on macOS, Linux and Windows.
    await list(routeFor({ selectable: undefined, platform: 'darwin' }));
    await list(routeFor({ selectable: undefined, platform: 'linux' }));
    await list(routeFor({ selectable: undefined, platform: 'win32' }));
    expect(query).toHaveBeenCalledTimes(4);
    // CAN-4729, CAN-9905: all seven routed Git reads qualify on macOS, Linux and Windows.
    for (const operation of [
      'git.branch.list',
      'git.worktree.health.get',
      'git.diff.get',
      'git.remote.get',
      'git.mergeBase.get',
      'git.branch.publication.get',
      'git.executable.get',
    ] as const)
      expect(READ_ROUTE_TABLE[operation]).toMatchObject({
        darwin: { kind: 'eligible' },
        win32: { kind: 'eligible' },
        linux: { kind: 'eligible' },
      });
    for (const disposition of Object.values(READ_ROUTE_TABLE['git.status.get']))
      expect(disposition.kind).toBe('blocked');
  });

  // CAN-9912 (Ruling 18:45, Option A): cold Windows lists no longer stay in
  // process for a GCM prompt; they reach the daemon with the lookup allowed.
  it('routes cold Windows branch lists to the daemon with the lookup allowed, and warm and offline lists without it', async () => {
    const now = Date.now();
    const stale = now - DEFAULT_BRANCH_FRESHNESS_TTL_MS - 60_000;
    const direct = jest.fn(
      (): Promise<never> =>
        Promise.reject(new Error('Direct fallback was touched on win32.')),
    );

    // Stale hint + network-capable on win32 -> daemon, flag omitted.
    await seedFreshness(repos[REPAIR_WS], 'develop', stale);
    const staleCheckout: WorkerGitBranchListParams = {
      repository: { kind: 'checkout' },
      scope: {
        workspaceId: REPAIR_WS,
        worktreeId: worktreeUuid(REPAIR_WS, WORKTREE),
      },
    };
    const winRoute = routeFor({
      selectable: undefined,
      platform: 'win32',
      repositoryPath: () => Promise.resolve(repos[REPAIR_WS]),
    });
    const remote = await winRoute.branchList(
      staleCheckout,
      { caller: desktopCaller },
      { sender: routeSender },
      direct,
    );
    expect(remote).toMatchObject({
      defaultBranch: 'main',
      defaultBranchSource: 'remote',
    });
    expect(query).toHaveBeenCalledTimes(1);
    expect(query.mock.calls[0]?.[1]).not.toHaveProperty('allowRemoteLookup');

    // No-origin / absent hint + network-capable on win32 -> daemon, flag omitted.
    const coldNoHintRoute = routeFor({
      selectable: undefined,
      platform: 'win32',
      repositoryPath: () => Promise.resolve(repos[NO_ORIGIN_WS]),
    });
    await expect(
      coldNoHintRoute.branchList(
        {
          repository: { kind: 'checkout' },
          scope: {
            workspaceId: NO_ORIGIN_WS,
            worktreeId: worktreeUuid(NO_ORIGIN_WS, WORKTREE),
          },
        },
        { caller: desktopCaller },
        { sender: routeSender },
        direct,
      ),
    ).resolves.toMatchObject({
      defaultBranch: null,
      defaultBranchSource: null,
    });
    expect(query).toHaveBeenCalledTimes(2);
    expect(query.mock.calls[1]?.[1]).not.toHaveProperty('allowRemoteLookup');

    // Offline (allowRemoteLookup: false) on win32 with a stale hint -> daemon.
    await seedFreshness(repos[REPAIR_WS], 'develop', stale);
    await winRoute.branchList(
      { ...staleCheckout, allowRemoteLookup: false },
      { caller: desktopCaller },
      { sender: routeSender },
      direct,
    );
    expect(query).toHaveBeenCalledTimes(3);
    expect(query).toHaveBeenLastCalledWith(
      'worker.git.branch.list',
      expect.objectContaining({ allowRemoteLookup: false }),
      expect.anything(),
    );

    // Warm hint on win32 -> daemon, forcing allowRemoteLookup: false so clock
    // skew at the TTL boundary never triggers a lookup.
    await seedFreshness(repos[REPAIR_WS], 'develop', now);
    await list(routeFor({ selectable: undefined, platform: 'win32' }));
    expect(query).toHaveBeenCalledTimes(4);
    const warmCall = query.mock.calls[3];
    expect(warmCall?.[0]).toBe('worker.git.branch.list');
    expect(warmCall?.[1]).toMatchObject({
      allowRemoteLookup: false,
      defaultBranchHint: { defaultBranch: 'develop' },
    });
    expect(direct).not.toHaveBeenCalled();
  });

  it('keeps a cowork home checkout and its standalone chat in process, as the daemon refuses cowork records', async () => {
    const home = getCoworkWorkspaceRootDir(COWORK_WS);
    // The other cowork cases list a home without a checkout.
    expect(existsSync(home)).toBe(false);
    initRepo(home);
    git(home, ['branch', 'cowork-only']);
    registerWorkspaceTypes(new Map([[COWORK_WS, 'cowork']]));
    const cases = [
      { projectId: COWORK_WS, worktreeId: 'home' },
      { projectId: STANDALONE_CHAT_PROJECT_ID, worktreeId: COWORK_WS },
    ];
    try {
      await runtime?.shutdown();
      registerHandlers();
      const direct: string[] = [];
      for (const request of cases)
        direct.push(
          JSON.stringify(await ipc(IPC_CHANNELS.worktreeListBranches, request)),
        );
      expect(direct.every((listed) => listed.includes('"cowork-only"'))).toBe(
        true,
      );
      await runtime?.shutdown();
      // Production's lookups, so the cowork type and the standalone alias resolve.
      registerHandlers(() =>
        routeFor({ workspaceType: getWorkspaceType, resolveWorktreeTargetIds }),
      );
      for (const [index, request] of cases.entries())
        expect(
          JSON.stringify(await ipc(IPC_CHANNELS.worktreeListBranches, request)),
        ).toBe(direct[index]);
      expect(query.mock.calls.length).toBe(0);
    } finally {
      registerWorkspaceTypes(new Map());
      rmSync(home, { recursive: true, force: true });
      await runtime?.shutdown();
      registerHandlers();
    }
  });

  it('reports connection loss typed, without a direct retry', async () => {
    query.mockImplementationOnce(() => {
      connection.abort();
      return Promise.reject(new Error('closed'));
    });
    await expect(list(routeFor())).rejects.toMatchObject({
      payload: { kind: 'unavailable' },
    });
    await expect(list(routeFor())).rejects.toMatchObject({
      payload: { kind: 'unavailable' },
    });
    expect(query).toHaveBeenCalledTimes(1);
    expect(neverDirect).not.toHaveBeenCalled();
  });

  // CAN-7169: a remote whose HEAD names an option-like branch never reaches
  // Git argv, nothing records the name, and nothing runs. The same table runs
  // through both paths, so both refuse exactly the same names.
  describe.each(REFUSED_REMOTE_BRANCH_NAMES)(
    'option-like remote default branch %s',
    (name) => {
      const repo = (): string => repos[REPAIR_WS];
      let before: GitStateSnapshot;
      let logs: jest.SpyInstance[] = [];
      /**
       * A suppressed default leaves a content-free diagnostic, so
       * support can tell an invalid default from no default, and no log
       * line at any level carries the remote's text.
       */
      const expectContentFreeDiagnostic = (): void => {
        const calls = logs.flatMap(
          (spy): unknown[][] => spy.mock.calls as unknown[][],
        );
        const source: unknown = expect.stringMatching(
          /^(remote-head|origin-head)$/,
        );
        expect(calls).toContainEqual([
          'Suppressed a remote default branch that is not a valid branch name',
          { source },
        ]);
        for (const text of [name, 'upload-pack', 'pwned', '--delete'])
          expect(JSON.stringify(calls)).not.toContain(text);
      };
      beforeEach(async () => {
        logs = (
          [
            'logMainProcessError',
            'logMainProcessWarn',
            'logMainProcessInfo',
            'logMainProcessDebug',
          ] as const
        ).map((method) => jest.spyOn(mainProcessLogging, method));
        const origin = origins[REPAIR_WS];
        git(origin, [
          'update-ref',
          `refs/heads/${name}`,
          git(origin, ['rev-parse', 'refs/heads/main']),
        ]);
        git(origin, ['symbolic-ref', 'HEAD', `refs/heads/${name}`]);
        git(repo(), ['remote', 'set-head', 'origin', 'develop']);
        await seedFreshness(
          repo(),
          'release',
          Date.now() - DEFAULT_BRANCH_FRESHNESS_TTL_MS - 60_000,
        );
        plantMarkerProgram(repo());
        before = gitStateSnapshot(repo());
      });
      afterEach(async () => {
        const origin = origins[REPAIR_WS];
        git(origin, ['symbolic-ref', 'HEAD', 'refs/heads/main']);
        git(origin, ['update-ref', '-d', `refs/heads/${name}`]);
        rmSync(join(repo(), 'sub'), { recursive: true, force: true });
        rmSync(markerPath(), { force: true });
        for (const spy of logs) spy.mockRestore();
        await runtime?.shutdown();
        registerHandlers();
      });

      it('changes nothing and runs nothing on the in-process path', async () => {
        await runtime?.shutdown();
        registerHandlers();
        await ipc(IPC_CHANNELS.worktreeListBranches, {
          projectId: REPAIR_WS,
          worktreeId: WORKTREE,
        });
        expect(gitStateSnapshot(repo())).toEqual(before);
        expect(originHead(repo())).toBe('refs/remotes/origin/develop');
        expect(JSON.stringify(freshnessEntries())).not.toContain(name);
        expect(existsSync(markerPath())).toBe(false);
        expectContentFreeDiagnostic();
      });

      it('changes nothing and runs nothing on the daemon-result path', async () => {
        // A live connection of its own: earlier cases end the shared one.
        const live = new AbortController();
        await list(
          routeFor({
            connections: () => ({
              get: (): Promise<{
                client: { signal: AbortSignal; query: typeof query };
              }> =>
                Promise.resolve({
                  client: {
                    signal: live.signal,
                    manifest: branchListManifest,
                    query,
                  },
                }),
            }),
          }),
        );
        expect(gitStateSnapshot(repo())).toEqual(before);
        expect(originHead(repo())).toBe('refs/remotes/origin/develop');
        expect(JSON.stringify(freshnessEntries())).not.toContain(name);
        expect(existsSync(markerPath())).toBe(false);
        expectContentFreeDiagnostic();
      });
    },
  );
});

// The lean gate (CAN-4729), as worktree-health-ipc-golden has it: Electron's
// production client definitions and route inputs, served by the bundled
// daemon's own branch-list host over its data root.
(process.platform === 'win32' ? describe.skip : describe)(
  'branch lists over the production connection to the bundled daemon',
  () => {
    const lifetime = createElectronDaemonCallerLifetime();
    const routes: DaemonGitRoute[] = [];
    let daemon: RunningCanopyDaemon | undefined;
    let production: ElectronDaemonClient | undefined;
    let authorityId = '';
    const connected = (): ElectronDaemonClient => {
      if (!production) throw new Error('The daemon did not start.');
      return production;
    };
    // Production's inputs (electron-daemon-git-access.ts), without the
    // reachability wrapper: production selection, execution and repository.
    const route = (platform: 'darwin' | 'linux' | 'win32'): DaemonGitRoute => {
      const created = createDaemonGitRoute({
        lifetime,
        platform,
        workspaceType: getWorkspaceType,
        resolveWorktreeTargetIds,
        workspaceManifestReadable,
        repositoryPath: resolveRepository,
        hostContext: () => Promise.resolve({ authorityId }),
        connections: () => ({
          get: (): Promise<{ client: ElectronDaemonClient }> =>
            Promise.resolve({ client: connected() }),
        }),
      });
      routes.push(created);
      return created;
    };
    const ROUTED = [
      [
        IPC_CHANNELS.worktreeListBranches,
        { projectId: FRESH_WS, worktreeId: worktreeUuid(FRESH_WS, WORKTREE) },
      ],
      [
        IPC_CHANNELS.worktreeListBranches,
        {
          projectId: NO_ORIGIN_WS,
          worktreeId: worktreeUuid(NO_ORIGIN_WS, WORKTREE),
        },
      ],
      [
        IPC_CHANNELS.worktreeListBranches,
        { projectId: MULTI_WS, worktreeId: worktreeUuid(MULTI_WS, WORKTREE) },
      ],
      [
        IPC_CHANNELS.worktreeListBranches,
        {
          projectId: MULTI_WS,
          worktreeId: worktreeUuid(MULTI_WS, WORKTREE),
          repoId: WORKSPACE_ROOT_REPO_ID,
        },
      ],
      [
        IPC_CHANNELS.worktreeListBranches,
        {
          projectId: MULTI_WS,
          worktreeId: worktreeUuid(MULTI_WS, WORKTREE),
          repoId: 'member',
        },
      ],
      [
        IPC_CHANNELS.worktreeListBranches,
        { projectId: REPAIR_WS, worktreeId: worktreeUuid(REPAIR_WS, WORKTREE) },
      ],
      [IPC_CHANNELS.homeListBranchTargets, { workspaceId: FRESH_WS }],
      [IPC_CHANNELS.homeListBranchTargets, { workspaceId: NO_ORIGIN_WS }],
      [IPC_CHANNELS.homeListBranchTargets, { workspaceId: MULTI_WS }],
      [IPC_CHANNELS.homeListBranchTargets, { workspaceId: REPAIR_WS }],
    ] as const;
    // Every leg starts from the same stored defaults and origin/HEADs, so the
    // in-process leg's freshness write or origin/HEAD repair never answers
    // the daemon leg. The store caches in memory, so each value is recorded.
    const legState = async (): Promise<void> => {
      const now = Date.now();
      const stale = now - DEFAULT_BRANCH_FRESHNESS_TTL_MS - 60_000;
      // Fresh and unlike origin's HEAD: only main's hint names it.
      await seedFreshness(repos[FRESH_WS], 'develop', now);
      // Stale: each leg revalidates against the remote itself.
      for (const repo of [repos[MULTI_WS], repos.member, repos[REPAIR_WS]])
        await seedFreshness(repo, 'release', stale);
      for (const repo of [repos[FRESH_WS], repos[MULTI_WS], repos.member])
        git(repo, ['remote', 'set-head', 'origin', 'main']);
      // Cold: only a live lookup of the remote's HEAD names main.
      git(origins[REPAIR_WS], ['symbolic-ref', 'HEAD', 'refs/heads/main']);
      git(repos[REPAIR_WS], ['remote', 'set-head', 'origin', 'develop']);
    };
    // A real checkout the route excludes, so it must list in process.
    const CODE_REVIEW = [
      IPC_CHANNELS.worktreeListBranches,
      {
        projectId: CODE_REVIEW_CHAT_PROJECT_ID,
        worktreeId: `${FRESH_WS}--${WORKTREE}`,
      },
    ] as const;
    const UNROUTED = [
      CODE_REVIEW,
      [
        IPC_CHANNELS.worktreeListBranches,
        { projectId: COWORK_WS, worktreeId: 'home' },
      ],
      [IPC_CHANNELS.homeListBranchTargets, { workspaceId: COWORK_WS }],
      [
        IPC_CHANNELS.worktreeListBranches,
        { projectId: STANDALONE_CHAT_PROJECT_ID, worktreeId: 'chat-01' },
      ],
    ] as const;
    /** Each case in process, then through `route`, as identical JSON. */
    const sameAsInProcess = async (
      platform: 'darwin' | 'linux' | 'win32',
      cases: ReadonlyArray<readonly [string, object]>,
    ): Promise<number> => {
      const asked = jest.spyOn(connected(), 'query');
      try {
        for (const [channel, request] of cases) {
          await legState();
          await runtime?.shutdown();
          registerHandlers();
          const direct = JSON.stringify(await ipc(channel, request));
          await legState();
          await runtime?.shutdown();
          registerHandlers(() => route(platform));
          expect(JSON.stringify(await ipc(channel, request))).toBe(direct);
        }
        return asked.mock.calls.length;
      } finally {
        asked.mockRestore();
      }
    };

    beforeAll(async () => {
      // Only the member checkout has it: a dropped repoId would list the root.
      git(repos.member, ['branch', 'member-only']);
      // As the sidebar read registers them; an unregistered type stays direct.
      registerWorkspaceTypes(
        new Map([
          [FRESH_WS, 'single-repo'],
          [NO_ORIGIN_WS, 'single-repo'],
          [REPAIR_WS, 'single-repo'],
          [MULTI_WS, 'multi-repo'],
          [COWORK_WS, 'cowork'],
        ]),
      );
      // The daemon publishes its runtime files only under a private root.
      chmodSync(dataDir, 0o700);
      daemon = await startCanopyDaemon({
        dataRoot: dataDir,
        runtimeMode: 'dev',
        buildVersion: 'test',
        brandId: 'canopy',
        secureDataRoot: join(dir, 'secure'),
        coworkManagedDirName: '.canopy',
        environment: {
          HOME: dir,
          TMPDIR: tmpdir(),
          PATH: '/usr/bin:/bin:/usr/sbin:/sbin',
        },
      });
      const { descriptor } = daemon;
      production = await connectCanopyClient({
        endpoint: {
          kind: 'socket',
          path: descriptor.endpoint.path,
          auth: {
            secret: readFileSync(descriptor.tokenRef, 'utf8'),
            dataRootHash: createHash('sha256').update(dataDir).digest('hex'),
          },
        },
        clientName: 'git-branch-list',
        clientVersion: '0',
        definitions: ELECTRON_DAEMON_DEFINITIONS,
      });
      await production.instruction('core.client.lease.acquire', {
        clientInstanceId: 'git-branch-list',
        interfaceKind: 'desktop',
        label: 'Branch lists',
        interactive: true,
        foreground: true,
        renewalIntervalMs: 15_000,
        _meta: { idempotencyKey: 'git-branch-list-lease' },
      });
      ({ authorityId } = await deriveLocalAuthorityIdentity(
        { brandId: 'canopy', dataRoot: dataDir },
        hostLocalAuthorityObservation(),
      ));
    });
    afterAll(async () => {
      routes.forEach((created) => created.dispose());
      lifetime.disposeAll();
      registerWorkspaceTypes(new Map());
      git(repos.member, ['branch', '-D', 'member-only']);
      await runtime?.shutdown();
      registerHandlers();
      await production?.close();
      await daemon?.stop('test');
    });

    it.each(['darwin', 'linux', 'win32'] as const)(
      'answers checkout and reference lists as in process on %s, asking the daemon for every eligible read',
      async (platform) => {
        // CAN-9912 (Ruling 18:45): cold and stale Windows lists reach the
        // daemon too, whose origin lookup is silent.
        expect(await sameAsInProcess(platform, ROUTED)).toBe(ROUTED.length);
        await legState();
        await runtime?.shutdown();
        registerHandlers(() => route(platform));
        // The daemon's live lookup resolves origin's HEAD rather than the stale hint or local origin/HEAD.
        expect(
          JSON.stringify(
            await ipc(IPC_CHANNELS.homeListBranchTargets, {
              workspaceId: REPAIR_WS,
            }),
          ),
        ).toContain('"defaultBranch":"main"');
        const listed = async (repoId: string): Promise<string> =>
          JSON.stringify(
            await ipc(IPC_CHANNELS.worktreeListBranches, {
              projectId: MULTI_WS,
              worktreeId: worktreeUuid(MULTI_WS, WORKTREE),
              repoId,
            }),
          );
        expect(await listed('member')).toContain('"member-only"');
        expect(await listed(WORKSPACE_ROOT_REPO_ID)).not.toContain(
          '"member-only"',
        );
      },
    );

    it('keeps code-review lists and unsupported cowork and standalone lookups in process, with no daemon contact', async () => {
      for (const platform of ['darwin', 'linux', 'win32'] as const)
        expect(await sameAsInProcess(platform, UNROUTED)).toBe(0);
      // The code-review checkout really lists, so the zero above is a choice.
      expect(JSON.stringify(await ipc(...CODE_REVIEW))).toMatch(
        /^\{"result":\{"branches":\[.*"name":"main"/,
      );
    });

    it('lists a cowork home checkout and its standalone chat in process, with no daemon contact, as the daemon refuses cowork records', async () => {
      const home = getCoworkWorkspaceRootDir(COWORK_WS);
      expect(existsSync(home)).toBe(false);
      initRepo(home);
      git(home, ['branch', 'cowork-only']);
      const COWORK = [
        [
          IPC_CHANNELS.worktreeListBranches,
          { projectId: COWORK_WS, worktreeId: 'home' },
        ],
        [
          IPC_CHANNELS.worktreeListBranches,
          { projectId: STANDALONE_CHAT_PROJECT_ID, worktreeId: COWORK_WS },
        ],
      ] as const;
      try {
        for (const platform of ['darwin', 'linux', 'win32'] as const)
          expect(await sameAsInProcess(platform, COWORK)).toBe(0);
        // Each really lists, so the zero above is the route's choice.
        for (const [channel, request] of COWORK)
          expect(JSON.stringify(await ipc(channel, request))).toContain(
            '"cowork-only"',
          );
      } finally {
        rmSync(home, { recursive: true, force: true });
      }
    });
  },
);

// CAN-6803: window merge-base and branch publication reads over the daemon
// Git read route. The route rows drive the reachability rule over a
// test-double connection; the bundled-daemon rows read both facts with no
// matching Git in main. Moved here under the golden budget (#12066).
describe('CAN-6803 window Git fact route', () => {
  const caller: CanopyCallerDescriptor = {
    principalId: 'local-desktop-user',
    clientInstanceId: 'electron-web-contents:1',
    authorityId: 'local-desktop',
    interfaceKind: 'desktop',
    grants: [],
  };
  const APP_VERSION = '1.2.0';
  const thisBuild = {
    runtimeId: 'runtime',
    daemonEpoch: 'epoch-1',
    buildVersion: APP_VERSION,
  };
  const olderBuild = { ...thisBuild, buildVersion: '1.1.0' };
  const refusedAs = (
    kind: 'invalid_argument' | 'capability_unavailable' | 'failed_precondition',
  ): CanopyOperationError =>
    new CanopyOperationError({
      kind,
      message: 'Refused.',
      retry: { kind: 'never' },
    });
  /** Telemetry is recorded after the current task. */
  const settle = (): Promise<void> =>
    new Promise((resolve) => setImmediate(resolve));
  const factDir = mkdtempSync(join(tmpdir(), 'c6803-facts-'));
  const lifetime = createElectronDaemonCallerLifetime();
  const routes: DaemonGitRoute[] = [];
  const spies: jest.SpyInstance[] = [];
  afterEach(() => {
    spies.splice(0).forEach((spy) => spy.mockRestore());
    setGitExecutableResolver(getResolvedGitExecutableForSpawn);
  });
  afterAll(() => {
    routes.splice(0).forEach((route) => route.dispose());
    lifetime.disposeAll();
    rmSync(factDir, { recursive: true, force: true });
  });

  describe('route decisions over a test-double connection', () => {
    const mergeBaseAnswer = {
      selectedRef: 'refs/remotes/origin/main',
      mergeBaseSha: 'a'.repeat(40),
    };
    const mergeBaseInProcess = { selectedRef: null, mergeBaseSha: null };
    const factScope = {
      workspaceId: 'ws',
      worktreeId: 'wt',
      repoId: '__workspace_root__',
    };
    function facts(
      options: {
        readonly platform?: ReadRoutePlatform | null;
        readonly workspaceType?: 'single-repo' | 'multi-repo' | 'cowork';
        readonly answer?: () => Promise<unknown>;
        readonly hostContext?: () => Promise<{ authorityId: string }>;
        readonly admitted?: boolean;
        readonly identity?: DaemonGitQueryClient['identity'];
      } = {},
    ): {
      readonly route: DaemonGitRoute;
      readonly query: jest.Mock;
      readonly get: jest.Mock;
      readonly record: jest.Mock;
      readonly noteFallback: jest.Mock;
    } {
      const connection = new AbortController();
      const query = jest.fn(
        options.answer ??
          ((): Promise<unknown> => Promise.resolve(mergeBaseAnswer)),
      );
      const get = jest.fn(() =>
        Promise.resolve({
          client: {
            signal: connection.signal,
            query,
            ...(options.identity && { identity: options.identity }),
          } satisfies DaemonGitQueryClient,
        }),
      );
      const record = jest.fn();
      const noteFallback = jest.fn();
      const route = createReachableDaemonGitRoute({
        inputs: {
          repositoryPath: () => Promise.resolve(factDir),
          hostContext: jest.fn(
            options.hostContext ??
              ((): Promise<{ authorityId: string }> =>
                Promise.resolve({ authorityId: 'authority' })),
          ),
          connections: () => ({ get }),
        },
        reachability: { isLatched: () => false, noteFallback },
        createRoute: (inputs): DaemonGitRoute =>
          createDaemonGitRoute({
            lifetime,
            platform:
              options.platform === undefined ? 'darwin' : options.platform,
            workspaceType: () => options.workspaceType ?? 'single-repo',
            resolveWorktreeTargetIds: (projectId, worktreeId) => ({
              projectId,
              worktreeId,
            }),
            diffRepositoryPath: () => Promise.resolve(factDir),
            diffScopeAdmitted: () => Promise.resolve(options.admitted ?? true),
            execution: (): CanopyHostExecution => ({
              childEnvironment: { GIT_TERMINAL_PROMPT: '0' },
            }),
            ...inputs,
          }),
        record,
        appVersion: APP_VERSION,
      });
      routes.push(route);
      return { route, query, get, record, noteFallback };
    }
    const mergeBase = (
      route: DaemonGitRoute,
      direct: () => Promise<typeof mergeBaseInProcess>,
      asCaller: CanopyCallerDescriptor = caller,
      scope:
        | typeof factScope
        | { workspaceId: string; worktreeId: string } = factScope,
    ): Promise<unknown> =>
      route.mergeBase(
        { scope, candidates: ['refs/remotes/origin/main', 'refs/heads/main'] },
        factDir,
        { caller: asCaller },
        { sender: new FakeSender(1) },
        direct,
      );

    it.each<ReadRoutePlatform>(['darwin', 'linux', 'win32'])(
      'sends a window merge base to a reached daemon on %s, with no in-process read',
      async (platform) => {
        const f = facts({ platform });
        const direct = jest.fn(() => Promise.resolve(mergeBaseInProcess));
        await expect(mergeBase(f.route, direct)).resolves.toEqual(
          mergeBaseAnswer,
        );
        expect(direct).not.toHaveBeenCalled();
        expect(f.query.mock.calls).toEqual([
          [
            'worker.git.mergeBase.get',
            {
              scope: { ...factScope, authorityId: 'authority' },
              candidates: ['refs/remotes/origin/main', 'refs/heads/main'],
            },
            expect.objectContaining({
              execution: { childEnvironment: { GIT_TERMINAL_PROMPT: '0' } },
            }),
          ],
        ]);
        await settle();
        expect(f.record.mock.calls).toEqual([['served']]);
      },
    );

    it.each<ReadRoutePlatform>(['darwin', 'linux', 'win32'])(
      'sends a window branch publication to a reached daemon on %s',
      async (platform) => {
        const f = facts({
          platform,
          answer: () => Promise.resolve({ published: true }),
        });
        const direct = jest.fn(() => Promise.resolve({ published: false }));
        await expect(
          f.route.branchPublication(
            { scope: factScope },
            factDir,
            { caller },
            { sender: new FakeSender(1) },
            direct,
          ),
        ).resolves.toEqual({ published: true });
        expect(direct).not.toHaveBeenCalled();
        expect(f.query).toHaveBeenCalledWith(
          'worker.git.branch.publication.get',
          { scope: { ...factScope, authorityId: 'authority' } },
          expect.anything(),
        );
      },
    );

    it('keeps an unknown host in process, with no daemon contact', async () => {
      const f = facts({ platform: null });
      const direct = jest.fn(() => Promise.resolve(mergeBaseInProcess));
      await expect(mergeBase(f.route, direct)).resolves.toEqual(
        mergeBaseInProcess,
      );
      expect(direct).toHaveBeenCalledTimes(1);
      expect(f.get).not.toHaveBeenCalled();
    });

    it.each<[string, CanopyCallerDescriptor]>([
      [
        'a remote-device bridge',
        { ...caller, principalId: 'remote-device:phone' },
      ],
      [
        'a renderer relay',
        { ...caller, principalId: 'local-desktop-renderer:1' },
      ],
      ['a Portal session', { ...caller, interfaceKind: 'portal' }],
      ['an agent action', { ...caller, clientInstanceId: 'agent-action:1' }],
    ])('keeps %s in process, with no daemon contact', async (_, asCaller) => {
      const f = facts();
      const direct = jest.fn(() => Promise.resolve(mergeBaseInProcess));
      await expect(mergeBase(f.route, direct, asCaller)).resolves.toEqual(
        mergeBaseInProcess,
      );
      expect(direct).toHaveBeenCalledTimes(1);
      expect(f.get).not.toHaveBeenCalled();
    });

    it('keeps cowork and app-managed workspaces in process', async () => {
      const cowork = facts({ workspaceType: 'cowork' });
      const direct = jest.fn(() => Promise.resolve(mergeBaseInProcess));
      await mergeBase(cowork.route, direct);
      const managed = facts();
      await mergeBase(managed.route, direct, caller, {
        workspaceId: 'code-review-chat',
        worktreeId: 'wt',
      });
      expect(direct).toHaveBeenCalledTimes(2);
      expect(cowork.get).not.toHaveBeenCalled();
      expect(managed.get).not.toHaveBeenCalled();
    });

    it('keeps a checkout the daemon would not resolve to this one in process, with no contact', async () => {
      const f = facts({ admitted: false });
      const direct = jest.fn(() => Promise.resolve(mergeBaseInProcess));
      await expect(mergeBase(f.route, direct)).resolves.toEqual(
        mergeBaseInProcess,
      );
      expect(direct).toHaveBeenCalledTimes(1);
      expect(f.get).not.toHaveBeenCalled();
    });

    it('refuses a failed daemon host setup without an in-process read', async () => {
      const f = facts({
        hostContext: () => Promise.reject(new Error('no data root')),
      });
      const direct = jest.fn(() => Promise.resolve(mergeBaseInProcess));
      await expect(mergeBase(f.route, direct)).rejects.toMatchObject({
        payload: { kind: 'unavailable', retry: { kind: 'same_request' } },
      });
      expect(direct).not.toHaveBeenCalled();
      expect(f.get).not.toHaveBeenCalled();
      expect(f.noteFallback.mock.calls).toEqual([['host_unavailable']]);
    });

    it('keeps a reached daemon refusal typed, with no in-process read', async () => {
      const f = facts({
        answer: () =>
          Promise.reject(
            new CanopyOperationError({
              kind: 'failed_precondition',
              code: 'worker.git.facts.scopeUnsupported',
              message: 'The recorded Git checkout is unavailable.',
              retry: { kind: 'never' },
            }),
          ),
      });
      const direct = jest.fn(() => Promise.resolve(mergeBaseInProcess));
      await expect(mergeBase(f.route, direct)).rejects.toMatchObject({
        payload: {
          kind: 'failed_precondition',
          code: 'worker.git.facts.scopeUnsupported',
        },
      });
      expect(direct).not.toHaveBeenCalled();
    });

    it("reads in process while an earlier build's daemon refuses the fact read, and stops asking it", async () => {
      const f = facts({
        identity: olderBuild,
        answer: () => Promise.reject(refusedAs('invalid_argument')),
      });
      const direct = jest.fn(() => Promise.resolve(mergeBaseInProcess));
      await expect(mergeBase(f.route, direct)).resolves.toEqual(
        mergeBaseInProcess,
      );
      await expect(mergeBase(f.route, direct)).resolves.toEqual(
        mergeBaseInProcess,
      );
      expect(direct).toHaveBeenCalledTimes(2);
      expect(f.query).toHaveBeenCalledTimes(1);
      await settle();
      expect(f.record.mock.calls).toEqual([['version_skew'], ['version_skew']]);
    });

    it("keeps this build's daemon refusal typed", async () => {
      const f = facts({
        identity: thisBuild,
        answer: () => Promise.reject(refusedAs('invalid_argument')),
      });
      const direct = jest.fn(() => Promise.resolve(mergeBaseInProcess));
      await expect(mergeBase(f.route, direct)).rejects.toMatchObject({
        payload: { kind: 'invalid_argument' },
      });
      expect(direct).not.toHaveBeenCalled();
    });

    it('refuses an unreadable daemon answer as internal, with no in-process read', async () => {
      const f = facts({ answer: () => Promise.resolve({ selectedRef: 7 }) });
      const direct = jest.fn(() => Promise.resolve(mergeBaseInProcess));
      await expect(mergeBase(f.route, direct)).rejects.toMatchObject({
        payload: { kind: 'internal' },
      });
      expect(direct).not.toHaveBeenCalled();
    });
  });

  // The window diff-stats base asks the route for its merge base; the
  // connection answers from the in-process fact over the same records.
  it('answers worktree:diff-stats as in process, reading worker.git.mergeBase.get from the daemon', async () => {
    await runtime?.shutdown();
    registerHandlers();
    const plainSingle = mockHandlers.get(IPC_CHANNELS.worktreeDiffStats);
    const plainBatch = mockHandlers.get(IPC_CHANNELS.worktreeDiffStatsBatch);
    if (!plainSingle || !plainBatch)
      throw new Error('diff stats not registered');

    // CAN-9913 PR 7.9n: this file starts no daemon host, so the tracked
    // base-branch read (core.worktree.baseBranch.get) finds the daemon
    // unreachable. worktree:diff-stats refuses as unavailable instead of
    // re-reading the tracked metadata in process.
    resetDaemonWorktreeReadsForTests();
    const outageRequest = {
      projectId: FRESH_WS,
      worktreeId: worktreeUuid(FRESH_WS, WORKTREE),
    };
    await expect(
      plainSingle({ sender: new FakeSender(1) }, outageRequest),
    ).rejects.toMatchObject({
      payload: { kind: 'unavailable', retry: { kind: 'same_request' } },
    });

    // The equivalence below is about worker.git.mergeBase.get, so the
    // base-branch read takes the arm that still resolves in process: a
    // reachable daemon that does not serve it to this peer (an older daemon
    // or a non-proven attached peer).
    resetDaemonWorktreeReadsForTests();
    const unservedSession = {
      client: {
        signal: new AbortController().signal,
        manifest: { has: (): boolean => false },
        query: (): Promise<never> =>
          Promise.reject(new Error('not advertised')),
      },
    };
    spies.push(
      jest.spyOn(getElectronDaemonHealth(), 'isLatched').mockReturnValue(false),
      jest
        .spyOn(electronDaemonAccess, 'getElectronDaemonFilesContext')
        .mockResolvedValue({
          authorityId: 'daemon-authority',
          canonicalDataRoot: factDir,
        }),
      jest
        .spyOn(electronDaemonAccess, 'getElectronDaemonConnections')
        .mockReturnValue({
          get: () => Promise.resolve(unservedSession),
        } as unknown as ReturnType<
          typeof electronDaemonAccess.getElectronDaemonConnections
        >),
    );
    const asked: string[] = [];
    const route = createDaemonGitRoute({
      lifetime,
      platform: 'linux',
      workspaceType: () => 'single-repo',
      resolveWorktreeTargetIds: (projectId, worktreeId) => ({
        projectId,
        worktreeId,
      }),
      hostContext: () => Promise.resolve({ authorityId: 'local-desktop' }),
      connections: () => ({
        get: (): Promise<{ client: DaemonGitQueryClient }> =>
          Promise.resolve({
            client: {
              signal: new AbortController().signal,
              query: (name: string, params: unknown): Promise<unknown> => {
                asked.push(name);
                if (name !== 'worker.git.mergeBase.get' || !runtime)
                  return Promise.reject(new Error(`unexpected ${name}`));
                return runtime.query(
                  'worker.git.mergeBase.get',
                  WorkerGitMergeBaseGetParamsSchema.parse(params),
                  { caller: { ...caller, grants: ['worker.git.read'] } },
                );
              },
            },
          }),
      }),
      diffScopeAdmitted: () => Promise.resolve(true),
    });
    routes.push(route);
    const dispatcher = runtime;
    if (!dispatcher) throw new Error('Desktop runtime missing');
    registerWorktreeHandlers(() => null, {
      dispatcher,
      resolveCaller: (): CanopyCallerDescriptor => caller,
      daemonGitRoute: (): DaemonGitRoute => route,
    });
    try {
      const routedSingle = mockHandlers.get(IPC_CHANNELS.worktreeDiffStats);
      const routedBatch = mockHandlers.get(IPC_CHANNELS.worktreeDiffStatsBatch);
      if (!routedSingle || !routedBatch) throw new Error('not re-registered');
      const event = { sender: new FakeSender(1) };
      const outcome = async (
        handler: (event: unknown, request: unknown) => Promise<unknown>,
        request: unknown,
      ): Promise<string> => {
        try {
          return scrub(
            JSON.stringify({ result: await handler(event, request) }),
          );
        } catch (error) {
          return JSON.stringify({ error: describeError(error) });
        }
      };
      const ids = [FRESH_WS, STALE_WS, OFFLINE_WS, NO_ORIGIN_WS, MULTI_WS];
      for (const projectId of ids) {
        const request = {
          projectId,
          worktreeId: worktreeUuid(projectId, WORKTREE),
        };
        const routedOutcome = await outcome(routedSingle, request);
        expect(routedOutcome).toBe(await outcome(plainSingle, request));
        // Real stats, not two equal refusals.
        expect(JSON.parse(routedOutcome)).toHaveProperty('result');
      }
      const batch = {
        worktrees: ids.map((projectId) => ({
          projectId,
          worktreeId: worktreeUuid(projectId, WORKTREE),
          mode: 'full' as const,
        })),
        skipFetch: true,
        source: 'user-explicit',
      };
      expect(await outcome(routedBatch, batch)).toBe(
        await outcome(plainBatch, batch),
      );
      expect(asked.length).toBeGreaterThan(0);
      expect(new Set(asked)).toEqual(new Set(['worker.git.mergeBase.get']));
    } finally {
      await runtime?.shutdown();
      registerHandlers();
    }
  });

  // Production's route (electron-daemon-git-access.ts) over a bundled daemon
  // started on this file's data root. Git launched in main is counted at its
  // two launch points: main's Git helpers prepare every launch through
  // background-process, and the shared helpers resolve their executable
  // through the resolver main installs.
  (process.platform === 'win32' ? describe.skip : describe)(
    'over the bundled daemon',
    () => {
      let daemon: RunningCanopyDaemon | undefined;
      let client: ElectronDaemonClient | undefined;
      let authority = '';
      const record = jest.fn();
      const noteFallback = jest.fn();
      const event = { sender: new FakeSender(1) };
      const connected = (): ElectronDaemonClient => {
        if (!client) throw new Error('The daemon did not start.');
        return client;
      };
      const routeFor = (): DaemonGitRoute => {
        const created = createDesktopDaemonGitRoute({
          hostContext: (): Promise<{ authorityId: string }> =>
            Promise.resolve({ authorityId: authority }),
          connections: () => ({
            get: (): Promise<{ client: ElectronDaemonClient }> =>
              Promise.resolve({ client: connected() }),
          }),
          reachability: { isLatched: (): boolean => false, noteFallback },
          lifetime,
          record,
        });
        routes.push(created);
        return created;
      };
      /** Main's merge-base launches, as their argv lines. */
      const mergeBaseLaunches = (): string[] => {
        const launches: string[] = [];
        const original = backgroundProcess.prepareBackgroundProcessLaunch;
        spies.push(
          jest
            .spyOn(backgroundProcess, 'prepareBackgroundProcessLaunch')
            .mockImplementation((command, args, background) => {
              const line = args.map(String).join(' ');
              if (/ merge-base /.test(` ${line} `)) launches.push(line);
              return original(command, args, background);
            }),
        );
        return launches;
      };
      /** Shared-helper Git launches (publication's branch and show-ref reads). */
      const sharedGitLaunches = (): { count: number } => {
        const counter = { count: 0 };
        setGitExecutableResolver(() => {
          counter.count += 1;
          return getResolvedGitExecutableForSpawn();
        });
        return counter;
      };

      beforeAll(async () => {
        registerWorkspaceTypes(new Map([[FRESH_WS, 'single-repo']]));
        chmodSync(dataDir, 0o700);
        daemon = await startCanopyDaemon({
          dataRoot: dataDir,
          runtimeMode: 'dev',
          buildVersion: 'test',
          brandId: 'canopy',
          secureDataRoot: join(dir, 'secure'),
          coworkManagedDirName: '.canopy',
          // Main's own PATH, so both read with the same Git.
          environment: {
            HOME: dir,
            TMPDIR: tmpdir(),
            PATH: process.env.PATH ?? '/usr/bin:/bin',
          },
        });
        const { descriptor } = daemon;
        client = await connectCanopyClient({
          endpoint: {
            kind: 'socket',
            path: descriptor.endpoint.path,
            auth: {
              secret: readFileSync(descriptor.tokenRef, 'utf8'),
              dataRootHash: createHash('sha256').update(dataDir).digest('hex'),
            },
          },
          clientName: 'git-fact-route',
          clientVersion: '0',
          definitions: ELECTRON_DAEMON_DEFINITIONS,
        });
        await client.instruction('core.client.lease.acquire', {
          clientInstanceId: 'git-fact-route',
          interfaceKind: 'desktop',
          label: 'Git facts',
          interactive: true,
          foreground: true,
          renewalIntervalMs: 15_000,
          _meta: { idempotencyKey: 'git-fact-route-lease' },
        });
        ({ authorityId: authority } = await deriveLocalAuthorityIdentity(
          { brandId: 'canopy', dataRoot: dataDir },
          hostLocalAuthorityObservation(),
        ));
      });
      afterAll(async () => {
        registerWorkspaceTypes(new Map());
        await client?.close();
        await daemon?.stop('test');
      });

      it('reads the committed list merge base from the daemon, launching no merge-base in main', async () => {
        const request = {
          projectId: FRESH_WS,
          worktreeId: worktreeUuid(FRESH_WS, WORKTREE),
        };
        const plain = registerActivityGoldenHandlers();
        const before = mergeBaseLaunches();
        const expected = await ipc(
          IPC_CHANNELS.activityChangedFiles,
          request,
        ).finally(() => plain.shutdown());
        expect(expected).toHaveProperty('result');
        expect(before.length).toBeGreaterThan(0);
        spies.splice(0).forEach((spy) => spy.mockRestore());
        const routed = registerActivityGoldenHandlers(routeFor());
        const launched = mergeBaseLaunches();
        const asked = jest.spyOn(connected(), 'query');
        spies.push(asked);
        try {
          const handler = mockHandlers.get(IPC_CHANNELS.activityChangedFiles);
          if (!handler) throw new Error('activity:changed-files missing');
          expect({ result: await handler(event, request) }).toEqual(expected);
          expect(
            asked.mock.calls.filter(
              ([name]: unknown[]) => name === 'worker.git.mergeBase.get',
            ).length,
          ).toBeGreaterThan(0);
        } finally {
          await routed.shutdown();
        }
        expect(launched).toEqual([]);
        expect(noteFallback).not.toHaveBeenCalled();
      });

      // Pull request creation's publication read itself, narrowed from the
      // github:create-pr row, over the production route.
      it('reads branch publication from the daemon, launching no publication Git in main', async () => {
        const worktreeId = worktreeUuid(FRESH_WS, WORKTREE);
        const target = {
          projectId: FRESH_WS,
          worktreeId,
          repoId: WORKSPACE_ROOT_REPO_ID,
          repoPath: resolveWorktreeRepoPath({
            projectId: FRESH_WS,
            worktreeId,
            repoId: WORKSPACE_ROOT_REPO_ID,
          }),
        };
        const inProcess = sharedGitLaunches();
        const expected = await gitHelpers.readBranchPublication(
          target.repoPath,
        );
        expect(inProcess.count).toBeGreaterThan(0);
        const launched = sharedGitLaunches();
        const route = routeFor();
        const asked = jest.spyOn(connected(), 'query');
        spies.push(asked);
        await expect(
          readWorktreeBranchPublication(
            {
              principalId: 'local-desktop-user',
              interfaceKind: 'desktop',
              authorityId: LOCAL_DESKTOP_AUTHORITY_ID,
              clientInstanceId: 'electron-web-contents:1',
              grants: [],
            },
            target,
            { route, sender: event.sender },
          ),
        ).resolves.toBe(expected);
        expect(
          asked.mock.calls.filter(
            ([name]: unknown[]) => name === 'worker.git.branch.publication.get',
          ),
        ).toHaveLength(1);
        expect(launched.count).toBe(0);
        expect(noteFallback).not.toHaveBeenCalled();
      });

      // A Git-valid branch whose origin ref is longer than a caller-supplied
      // ref may be: the daemon reads it as the in-process helper does.
      it('answers a branch whose origin ref passes the caller ref limit as the publication helper does, with no publication Git in main', async () => {
        const worktreeId = worktreeUuid(FRESH_WS, WORKTREE);
        const checkout = worktreeDir(FRESH_WS, WORKTREE);
        const branch = `${Array.from({ length: 6 }, (_, index) =>
          `long-${index}-`.padEnd(39, 'x'),
        ).join('/')}y`;
        expect(branch).toHaveLength(240);
        expect(`refs/remotes/origin/${branch}`.length).toBeGreaterThan(256);
        git(checkout, ['checkout', '-q', '-b', branch]);
        try {
          git(checkout, ['push', '-q', origins[FRESH_WS], branch]);
          git(checkout, ['fetch', '-q', 'origin']);
          const target = {
            projectId: FRESH_WS,
            worktreeId,
            repoId: WORKSPACE_ROOT_REPO_ID,
            repoPath: resolveWorktreeRepoPath({
              projectId: FRESH_WS,
              worktreeId,
              repoId: WORKSPACE_ROOT_REPO_ID,
            }),
          };
          const expected = await gitHelpers.readBranchPublication(
            target.repoPath,
          );
          expect(expected).toBe(true);
          const launched = sharedGitLaunches();
          const asked = jest.spyOn(connected(), 'query');
          spies.push(asked);
          await expect(
            readWorktreeBranchPublication(
              {
                principalId: 'local-desktop-user',
                interfaceKind: 'desktop',
                authorityId: LOCAL_DESKTOP_AUTHORITY_ID,
                clientInstanceId: 'electron-web-contents:1',
                grants: [],
              },
              target,
              { route: routeFor(), sender: event.sender },
            ),
          ).resolves.toBe(expected);
          expect(
            asked.mock.calls.filter(
              ([name]: unknown[]) =>
                name === 'worker.git.branch.publication.get',
            ),
          ).toHaveLength(1);
          expect(launched.count).toBe(0);
        } finally {
          git(checkout, ['checkout', '-q', WORKTREE]);
          git(checkout, ['branch', '-q', '-D', branch]);
          git(checkout, ['push', '-q', origins[FRESH_WS], '--delete', branch]);
          git(checkout, ['update-ref', '-d', `refs/remotes/origin/${branch}`]);
        }
      });
    },
  );
});

// CAN-7169: one pure validator decides which remote-derived names may reach
// Git argv. It accepts exactly what `git check-ref-format --branch` accepts
// outside a repository, where `--branch` has no branch to expand `@{…}` to.
describe('remote branch name validator', () => {
  it.each([
    'main',
    'feature/x',
    'release-1.2',
    'a.b',
    'x@y',
    'ünïcödé',
    'HEAD',
    '@',
    '',
    'a..b',
    'a.lock',
    'x/a.lock/y',
    '.hidden',
    'x/.y',
    'a b',
    'a~b',
    'a^b',
    'a:b',
    'a?b',
    'a*b',
    'a[b',
    'a\\b',
    'a/',
    '/a',
    'a//b',
    'a.',
    'a\tb',
    '@{-1}',
    'a@{u}',
    'a@',
    '@/x',
    'HEAD/x',
    'x/HEAD',
    'refs/heads/x',
    'a\u007fb',
    '-uxyz',
    ...REFUSED_REMOTE_BRANCH_NAMES,
  ])('agrees with Git for %j', (name) => {
    const outside = mkdtempSync(join(dir, 'ref-format-'));
    let gitAccepts = true;
    try {
      execFileSync('git', ['check-ref-format', '--branch', name], {
        cwd: outside,
        env: { ...process.env, GIT_CEILING_DIRECTORIES: join(outside, '..') },
        stdio: 'pipe',
      });
    } catch {
      gitAccepts = false;
    }
    expect(parseGitBranchName(name) !== null).toBe(gitAccepts);
  });
});

// CAN-7169: linking a remote pulls its default branch. The remote names it,
// so an invalid name is no default: nothing runs and the local branch keeps
// its history. A valid default still merges as before.
describe('addRemoteAndSync with a hostile remote default', () => {
  const linkFixture = (
    head: string,
  ): { local: string; origin: string; seedTip: string } => {
    const base = mkdtempSync(join(dir, 'link-'));
    const seed = join(base, 'seed');
    git(base, ['init', '-q', '-b', 'trunk', seed]);
    git(seed, ['config', 'user.email', 'golden@example.com']);
    git(seed, ['config', 'user.name', 'Golden']);
    writeFileSync(join(seed, 'remote.txt'), 'remote\n');
    git(seed, ['add', '-A']);
    git(seed, ['commit', '-q', '-m', 'remote']);
    const origin = join(base, 'origin.git');
    execFileSync('git', ['clone', '-q', '--bare', seed, origin], {
      stdio: 'pipe',
    });
    if (head !== 'trunk')
      git(origin, ['update-ref', `refs/heads/${head}`, 'refs/heads/trunk']);
    git(origin, ['symbolic-ref', 'HEAD', `refs/heads/${head}`]);
    const local = join(base, 'local');
    git(base, ['init', '-q', '-b', 'mine', local]);
    git(local, ['config', 'user.email', 'golden@example.com']);
    git(local, ['config', 'user.name', 'Golden']);
    writeFileSync(join(local, 'local.txt'), 'local\n');
    git(local, ['add', '-A']);
    git(local, ['commit', '-q', '-m', 'local']);
    plantMarkerProgram(local);
    return { local, origin, seedTip: git(seed, ['rev-parse', 'HEAD']) };
  };
  afterEach(() => rmSync(markerPath(), { force: true }));

  it.each(REFUSED_REMOTE_BRANCH_NAMES)(
    'runs nothing and keeps the local history for %s',
    async (name) => {
      const { local, origin } = linkFixture(name);
      const head = git(local, ['rev-parse', 'HEAD']);
      const heads = git(local, ['for-each-ref', 'refs/heads']);
      const outcome: unknown = await gitHelpers
        .addRemoteAndSync(local, origin)
        .then(
          () => 'linked',
          (error: unknown) => error,
        );
      expect(existsSync(markerPath())).toBe(false);
      expect(outcome).toBe('linked');
      expect(git(local, ['rev-parse', 'HEAD'])).toBe(head);
      expect(git(local, ['for-each-ref', 'refs/heads'])).toBe(heads);
    },
  );

  it('merges a valid remote default as before', async () => {
    const { local, origin, seedTip } = linkFixture('trunk');
    // The link's best-effort push is refused, so origin/trunk shows the pull.
    writeFileSync(join(origin, 'hooks', 'pre-receive'), '#!/bin/sh\nexit 1\n', {
      mode: 0o755,
    });
    await gitHelpers.addRemoteAndSync(local, origin);
    git(local, ['merge-base', '--is-ancestor', seedTip, 'HEAD']);
    expect(existsSync(join(local, 'remote.txt'))).toBe(true);
    expect(existsSync(markerPath())).toBe(false);
    // The refs/heads/<name> refspec has the bare name's effects.
    expect(git(local, ['rev-parse', 'FETCH_HEAD'])).toBe(seedTip);
    expect(git(local, ['rev-parse', 'refs/remotes/origin/trunk'])).toBe(
      seedTip,
    );
  });
});

describe('addRemoteAndSync equivalence: in-process vs routed worker.git.remote.attach with conventional branch fallback', () => {
  const createConventionalFixture = (
    branches: readonly { readonly name: string; readonly file: string }[],
  ): {
    readonly base: string;
    readonly local: string;
    readonly origin: string;
    readonly branchTips: Record<string, string>;
  } => {
    const base = mkdtempSync(join(dir, 'link-equiv-'));
    const seed = join(base, 'seed');
    const first = branches[0];
    if (!first) throw new Error('Expected at least one branch');
    git(base, ['init', '-q', '-b', first.name, seed]);
    git(seed, ['config', 'user.email', 'golden@example.com']);
    git(seed, ['config', 'user.name', 'Golden']);
    const branchTips: Record<string, string> = {};
    for (const [index, entry] of branches.entries()) {
      if (index > 0) {
        git(seed, ['checkout', '--orphan', entry.name]);
        git(seed, ['rm', '-rf', '--ignore-unmatch', '.']);
      }
      writeFileSync(join(seed, entry.file), `${entry.name}\n`);
      git(seed, ['add', '-A']);
      git(seed, ['commit', '-q', '-m', `remote ${entry.name}`]);
      branchTips[entry.name] = git(seed, ['rev-parse', 'HEAD']);
    }
    const origin = join(base, 'origin.git');
    execFileSync('git', ['clone', '-q', '--bare', seed, origin], {
      stdio: 'pipe',
    });
    // Point bare remote HEAD at a non-existent ref so origin/HEAD and ls-remote HEAD return no branch.
    git(origin, ['symbolic-ref', 'HEAD', 'refs/heads/missing']);
    const local = join(base, 'local');
    git(base, ['init', '-q', '-b', 'topic', local]);
    git(local, ['config', 'user.email', 'golden@example.com']);
    git(local, ['config', 'user.name', 'Golden']);
    writeFileSync(join(local, 'local.txt'), 'local\n');
    git(local, ['add', '-A']);
    git(local, ['commit', '-q', '-m', 'local']);
    return { base, local, origin, branchTips };
  };

  it.each([
    {
      label: 'single conventional branch (main)',
      branches: [{ name: 'main', file: 'remote-main.txt' }],
      expectedBranch: 'main',
      expectedFile: 'remote-main.txt',
    },
    {
      label: 'fallback priority (master before develop)',
      branches: [
        { name: 'develop', file: 'remote-develop.txt' },
        { name: 'master', file: 'remote-master.txt' },
      ],
      expectedBranch: 'master',
      expectedFile: 'remote-master.txt',
    },
  ])(
    'selects the same conventional branch and merges on both in-process and routed paths: $label',
    async ({ branches, expectedBranch, expectedFile }) => {
      const inProcess = createConventionalFixture(branches);
      const routed = createConventionalFixture(branches);

      const routedDataRoot = join(routed.base, 'daemon-data');
      const wsDir = join(routedDataRoot, 'workspaces', 'ws-attach');
      mkdirSync(wsDir, { recursive: true });
      writeFileSync(
        join(routedDataRoot, 'workspaces', 'index.json'),
        JSON.stringify({
          version: 1,
          workspaces: [
            {
              id: 'ws-attach',
              name: 'ws-attach',
              type: 'single-repo',
              color: '#fff',
            },
          ],
        }),
      );
      writeFileSync(
        join(wsDir, 'workspace.json'),
        JSON.stringify({
          version: 1,
          type: 'single-repo',
          repoPath: routed.local,
          repos: [],
        }),
      );

      const os = process.platform === 'linux' ? 'linux' : 'darwin';
      const gitPath =
        process.platform === 'darwin'
          ? '/Library/Developer/CommandLineTools/usr/bin/git'
          : '/usr/bin/git';
      const readHost = createGitReadHost({
        os,
        environment: process.env,
        probeDirectory: routed.base,
      });
      const writeHost = createGitWriteHost({
        os,
        environment: process.env,
        selectExecutable: (signal) =>
          readHost.selectWriteExecutable(
            () => Promise.resolve(gitPath),
            signal,
          ),
      });
      try {
        const hosts = createRecordedWorkerGitHosts({
          dataRoot: routedDataRoot,
          authorityId: 'local-authority',
          recordsTargetId: CANOPY_IN_PROCESS_WORKER_TARGET_ID,
          os: process.platform,
          arch: process.arch,
          git: {
            read: (read, cwd, invocation) =>
              readHost.repository.readRepository({
                read,
                cwd,
                signal: invocation.signal,
                readSavedExecutablePath: () => Promise.resolve(''),
                ...(invocation.environment && {
                  environment: invocation.environment,
                }),
              }),
            selectExecutable: (request) =>
              readHost.repository.selectExecutable({
                ...request,
                readSavedExecutablePath: () => Promise.resolve(''),
              }),
          },
          writes: writeHost.port,
        });
        const handlers = createWorkerGitCheckoutWriteHandlers(
          hosts.checkoutWrite,
        );

        await gitHelpers.addRemoteAndSync(inProcess.local, inProcess.origin);
        await handlers['worker.git.remote.attach'](
          {
            scope: { workspaceId: 'ws-attach', authorityId: 'local-authority' },
            remoteUrl: routed.origin,
          },
          {
            requestId: 'req-attach-equiv',
            caller: {
              principalId: 'local-desktop-user',
              interfaceKind: 'desktop',
              clientInstanceId: 'attach-equiv',
              authorityId: 'local-authority',
              grants: ['worker.git.write'],
            },
            signal: new AbortController().signal,
            metadata: {},
          },
        );

        const inProcessHead = git(inProcess.local, ['rev-parse', 'HEAD']);
        const routedHead = git(routed.local, ['rev-parse', 'HEAD']);

        const inProcessTip = inProcess.branchTips[expectedBranch];
        const routedTip = routed.branchTips[expectedBranch];
        if (!inProcessTip || !routedTip)
          throw new Error(`Missing tip for ${expectedBranch}`);

        // Both merged the same conventional remote branch into local HEAD
        expect(existsSync(join(inProcess.local, expectedFile))).toBe(true);
        expect(existsSync(join(routed.local, expectedFile))).toBe(true);
        git(inProcess.local, [
          'merge-base',
          '--is-ancestor',
          inProcessTip,
          'HEAD',
        ]);
        git(routed.local, ['merge-base', '--is-ancestor', routedTip, 'HEAD']);

        // Both pushed to the conventional branch and did NOT publish `topic`
        expect(
          git(inProcess.origin, ['rev-parse', `refs/heads/${expectedBranch}`]),
        ).toBe(inProcessHead);
        expect(
          git(routed.origin, ['rev-parse', `refs/heads/${expectedBranch}`]),
        ).toBe(routedHead);
        expect(() =>
          git(inProcess.origin, ['rev-parse', '--verify', 'refs/heads/topic']),
        ).toThrow();
        expect(() =>
          git(routed.origin, ['rev-parse', '--verify', 'refs/heads/topic']),
        ).toThrow();
      } finally {
        await writeHost.stop(new AbortController().signal);
        await readHost.stop(new AbortController().signal);
      }
    },
  );
});

// CAN-7169: a clone checks out the branch the remote's HEAD names. The clone
// is made without a checkout and its HEAD read first; an invalid name removes
// the clone and fails closed, so no local branch keeps that name.
describe('cloning a remote whose HEAD names an option-like branch', () => {
  const cloneFixture = (head: string): { origin: string; base: string } => {
    const base = mkdtempSync(join(dir, 'clone-'));
    const seed = join(base, 'seed');
    git(base, ['init', '-q', '-b', 'trunk', seed]);
    git(seed, ['config', 'user.email', 'golden@example.com']);
    git(seed, ['config', 'user.name', 'Golden']);
    writeFileSync(join(seed, 'remote.txt'), 'remote\n');
    git(seed, ['add', '-A']);
    git(seed, ['commit', '-q', '-m', 'remote']);
    const origin = join(base, 'origin.git');
    execFileSync('git', ['clone', '-q', '--bare', seed, origin], {
      stdio: 'pipe',
    });
    if (head !== 'trunk')
      git(origin, ['update-ref', `refs/heads/${head}`, 'refs/heads/trunk']);
    git(origin, ['symbolic-ref', 'HEAD', `refs/heads/${head}`]);
    return { origin, base };
  };
  const clones = {
    cloneRepo: (origin: string, destination: string): Promise<void> =>
      gitHelpers.cloneRepo(origin, destination),
    cloneRepoWithProgress: (
      origin: string,
      destination: string,
    ): Promise<void> =>
      gitHelpers.cloneRepoWithProgress(origin, destination, {
        nonInteractive: true,
        onProgress: () => undefined,
      }),
    cloneRepoWithLiveProgress: (
      origin: string,
      destination: string,
    ): Promise<void> =>
      gitHelpers.cloneRepoWithLiveProgress(origin, destination, {
        onProgress: () => undefined,
      }),
  };
  const CLONES = [
    'cloneRepo',
    'cloneRepoWithProgress',
    'cloneRepoWithLiveProgress',
  ] as const;
  const refuse = (
    clone: (typeof CLONES)[number],
    origin: string,
    destination: string,
  ): Promise<unknown> =>
    clones[clone](origin, destination).then(
      () => 'cloned',
      (error: unknown) => error,
    );
  afterEach(() => rmSync(markerPath(), { force: true }));

  describe.each(REFUSED_REMOTE_BRANCH_NAMES)('HEAD %s', (name) => {
    it.each(CLONES)(
      '%s refuses before any checkout and leaves nothing behind',
      async (clone) => {
        const { origin, base } = cloneFixture(name);
        const destination = join(base, 'clone');
        const before = invalidRemoteDefaultCounts().get('clone-head') ?? 0;
        const outcome: unknown = await clones[clone](origin, destination).then(
          () => 'cloned',
          (error: unknown) => error,
        );
        expect(existsSync(markerPath())).toBe(false);
        expect(outcome).toBeInstanceOf(gitHelpers.InvalidRemoteHeadCloneError);
        expect(outcome).toMatchObject({
          code: 'invalid-remote-default-branch',
        });
        expect(existsSync(destination)).toBe(false);
        expect(invalidRemoteDefaultCounts().get('clone-head')).toBe(before + 1);
      },
    );
  });

  it.each(CLONES)(
    '%s still clones and checks out a valid HEAD',
    async (clone) => {
      const { origin, base } = cloneFixture('trunk');
      const destination = join(base, 'clone');
      await clones[clone](origin, destination);
      expect(git(destination, ['symbolic-ref', 'HEAD'])).toBe(
        'refs/heads/trunk',
      );
      expect(readFileSync(join(destination, 'remote.txt'), 'utf8')).toBe(
        'remote\n',
      );
      expect(git(destination, ['status', '--porcelain'])).toBe('');
    },
  );

  it.each(CLONES)(
    '%s fails when cancelled right after the clone process exits',
    async (clone) => {
      const { origin, base } = cloneFixture('trunk');
      const destination = join(base, 'clone');
      const controller = new AbortController();
      const realStat = fsPromises.stat;
      // The first stat of the destination is the post-clone HEAD probe's
      // working-directory check, so the clone process has already exited.
      const stat = jest
        .spyOn(fsPromises, 'stat')
        .mockImplementation((...args: Parameters<typeof fsPromises.stat>) => {
          if (args[0] === destination) controller.abort();
          return realStat(...args);
        });
      let outcome: unknown;
      try {
        outcome = await (
          clone === 'cloneRepoWithLiveProgress'
            ? gitHelpers.cloneRepoWithLiveProgress(origin, destination, {
                signal: controller.signal,
                onProgress: () => undefined,
              })
            : clone === 'cloneRepoWithProgress'
              ? gitHelpers.cloneRepoWithProgress(origin, destination, {
                  nonInteractive: true,
                  signal: controller.signal,
                  onProgress: () => undefined,
                })
              : gitHelpers.cloneRepo(origin, destination, {
                  signal: controller.signal,
                })
        ).then(
          () => 'completed',
          (error: unknown) => error,
        );
      } finally {
        stat.mockRestore();
      }
      expect(controller.signal.aborted).toBe(true);
      expect(outcome).not.toBe('completed');
    },
  );

  it.each(CLONES)('%s still clones an empty repository', async (clone) => {
    const base = mkdtempSync(join(dir, 'clone-empty-'));
    const origin = join(base, 'empty.git');
    git(base, ['init', '-q', '--bare', '-b', 'trunk', origin]);
    const destination = join(base, 'clone');
    await clones[clone](origin, destination);
    expect(existsSync(join(destination, '.git'))).toBe(true);
  });

  it('cloneRepoWithLiveProgress reports checkout progress', async () => {
    const { origin, base } = cloneFixture('trunk');
    const destination = join(base, 'clone');
    const phases = new Set<string>();
    const previous = process.env.GIT_PROGRESS_DELAY;
    process.env.GIT_PROGRESS_DELAY = '0';
    try {
      await gitHelpers.cloneRepoWithLiveProgress(origin, destination, {
        onProgress: (update) => phases.add(update.phase),
      });
    } finally {
      if (previous === undefined) delete process.env.GIT_PROGRESS_DELAY;
      else process.env.GIT_PROGRESS_DELAY = previous;
    }
    expect(phases).toContain('checkout');
    expect(readFileSync(join(destination, 'remote.txt'), 'utf8')).toBe(
      'remote\n',
    );
  });

  // The refused clone's cleanup, one case per rule: a pre-existing
  // destination is never removed; only the exact target path, resolved once;
  // only after git has exited; never through a symlink; never retried.
  describe.each(CLONES)('%s cleanup after a refused HEAD', (clone) => {
    const hostile = '--upload-pack=sub/pwned';
    const leftInPlace = expect.stringContaining('was left in place') as unknown;

    it('never removes a destination that existed before', async () => {
      const { origin, base } = cloneFixture(hostile);
      const destination = join(base, 'existing');
      mkdirSync(destination);
      const rm = jest.spyOn(fsPromises, 'rm');
      let outcome: unknown;
      try {
        outcome = await refuse(clone, origin, destination);
        expect(rm.mock.calls.map(([target]) => target)).not.toContain(
          destination,
        );
      } finally {
        rm.mockRestore();
      }
      expect(outcome).toBeInstanceOf(gitHelpers.InvalidRemoteHeadCloneError);
      expect(outcome).toMatchObject({
        message: leftInPlace,
        cleanupError: { message: 'The destination existed before the clone.' },
      });
      expect(lstatSync(destination).isDirectory()).toBe(true);
    });

    it('removes the exact clone path only, resolved once', async () => {
      const { origin, base } = cloneFixture(hostile);
      const destination = join(base, 'clone');
      writeFileSync(join(base, 'sibling.txt'), 'keep\n');
      mkdirSync(join(base, 'clone-sibling'));
      const rm = jest.spyOn(fsPromises, 'rm');
      try {
        const outcome = await refuse(
          clone,
          origin,
          `${base}/./clone-sibling/../clone`,
        );
        expect(outcome).toBeInstanceOf(gitHelpers.InvalidRemoteHeadCloneError);
        expect(
          rm.mock.calls
            .map(([target]) => target)
            .filter((target) => String(target).startsWith(base)),
        ).toEqual([destination]);
      } finally {
        rm.mockRestore();
      }
      expect(existsSync(destination)).toBe(false);
      expect(readFileSync(join(base, 'sibling.txt'), 'utf8')).toBe('keep\n');
      expect(existsSync(join(base, 'clone-sibling'))).toBe(true);
      expect(existsSync(join(base, 'origin.git', 'HEAD'))).toBe(true);
    });

    it('removes only after the clone process has exited', async () => {
      const { origin, base } = cloneFixture(hostile);
      const destination = join(base, 'clone');
      // Git's trace2 stream records each process's `atexit` as its last act,
      // so removal must find the clone's `atexit` already written.
      const trace = join(base, 'trace2.jsonl');
      const cloneExited = (): boolean => {
        if (!existsSync(trace)) return false;
        const events = readFileSync(trace, 'utf8')
          .split('\n')
          .filter((line) => line !== '')
          .map(
            (line) =>
              JSON.parse(line) as { event: string; sid: string; name?: string },
          );
        const clones = new Set(
          events
            .filter(
              (event) => event.event === 'cmd_name' && event.name === 'clone',
            )
            .map((event) => event.sid),
        );
        return (
          clones.size === 1 &&
          events.some(
            (event) => event.event === 'atexit' && clones.has(event.sid),
          )
        );
      };
      const previous = process.env.GIT_TRACE2_EVENT;
      process.env.GIT_TRACE2_EVENT = trace;
      const exitedAtRemoval: boolean[] = [];
      const realRm = fsPromises.rm;
      const rm = jest
        .spyOn(fsPromises, 'rm')
        .mockImplementation((...args: Parameters<typeof fsPromises.rm>) => {
          if (args[0] === destination) exitedAtRemoval.push(cloneExited());
          return realRm(...args);
        });
      try {
        const outcome = await refuse(clone, origin, destination);
        expect(outcome).toBeInstanceOf(gitHelpers.InvalidRemoteHeadCloneError);
      } finally {
        rm.mockRestore();
        if (previous === undefined) delete process.env.GIT_TRACE2_EVENT;
        else process.env.GIT_TRACE2_EVENT = previous;
      }
      expect(exitedAtRemoval).toEqual([true]);
      expect(existsSync(destination)).toBe(false);
    });

    it('never follows a symlink swapped in after the clone', async () => {
      const { origin, base } = cloneFixture(hostile);
      const destination = join(base, 'clone');
      const sentinel = join(base, 'sentinel');
      const realLstat = fsPromises.lstat;
      let destinationChecks = 0;
      // The second lstat of the target is the removal-time check: swap the
      // finished clone for a symlink to a sentinel folder just before it.
      const lstat = jest
        .spyOn(fsPromises, 'lstat')
        .mockImplementation(
          async (...args: Parameters<typeof fsPromises.lstat>) => {
            if (args[0] === destination) {
              destinationChecks += 1;
              if (destinationChecks === 2) {
                renameSync(destination, join(base, 'moved-clone'));
                mkdirSync(sentinel);
                writeFileSync(join(sentinel, 'keep.txt'), 'keep\n');
                symlinkSync(sentinel, destination, 'dir');
              }
            }
            return realLstat(...args);
          },
        );
      const rm = jest.spyOn(fsPromises, 'rm');
      let outcome: unknown;
      try {
        outcome = await refuse(clone, origin, destination);
      } finally {
        lstat.mockRestore();
        rm.mockRestore();
      }
      expect(destinationChecks).toBe(2);
      expect(rm).not.toHaveBeenCalled();
      expect(outcome).toBeInstanceOf(gitHelpers.InvalidRemoteHeadCloneError);
      expect(outcome).toMatchObject({
        message: leftInPlace,
        cleanupError: {
          message: 'The destination is no longer a real folder.',
        },
      });
      expect(lstatSync(destination).isSymbolicLink()).toBe(true);
      expect(readFileSync(join(sentinel, 'keep.txt'), 'utf8')).toBe('keep\n');
    });

    it.each(['EBUSY', 'EPERM'])(
      'reports a %s removal failure and does not retry it',
      async (code) => {
        const { origin, base } = cloneFixture(hostile);
        const destination = join(base, 'clone');
        const failure = Object.assign(new Error(code), { code });
        const rm = jest.spyOn(fsPromises, 'rm').mockRejectedValue(failure);
        let outcome: unknown;
        try {
          outcome = await refuse(clone, origin, destination);
          expect(rm).toHaveBeenCalledTimes(1);
        } finally {
          rm.mockRestore();
        }
        expect(outcome).toBeInstanceOf(gitHelpers.InvalidRemoteHeadCloneError);
        expect(outcome).toMatchObject({
          message: leftInPlace,
          cleanupError: failure,
        });
        expect(existsSync(destination)).toBe(true);
      },
    );
  });
});

// CAN-9968: a shared plugin's address is checked before its strict clone or
// fetch; the repository must not then make git contact another host, such as
// the LFS server its `.lfsconfig` names. `smudge` stands in for git-lfs.
describe('a strict plugin download runs nothing the repository names', () => {
  it.each(['cloneRepo', 'fetchRepoRevision'] as const)(
    '%s: no filter and no hook runs when strict; the person’s own install keeps LFS',
    async (download) => {
      const base = realpathSync(mkdtempSync(join(tmpdir(), 'can-9968-')));
      const marker = join(base, 'ran');
      const config = join(base, 'gitconfig');
      const previous = process.env.GIT_CONFIG_GLOBAL;
      try {
        const seed = join(base, 'seed');
        git(base, ['init', '-q', '-b', 'trunk', seed]);
        writeFileSync(
          join(seed, '.gitattributes'),
          '*.bin filter=remote-lfs\n',
        );
        writeFileSync(join(seed, 'asset.bin'), 'pointer\n');
        git(seed, ['add', '-A']);
        git(seed, [
          '-c',
          'user.email=golden@example.com',
          '-c',
          'user.name=Golden',
          'commit',
          '-q',
          '-m',
          'asset',
        ]);
        mkdirSync(join(base, 'templates', 'hooks'), { recursive: true });
        writeFileSync(
          join(base, 'templates', 'hooks', 'post-checkout'),
          `#!/bin/sh\necho hook >> '${marker}'\n`,
          { mode: 0o755 },
        );
        writeFileSync(
          config,
          `[filter "remote-lfs"]\n\tsmudge = "echo lfs >> '${marker}'; cat"\n\trequired = true\n[init]\n\ttemplateDir = ${join(base, 'templates')}\n`,
        );
        process.env.GIT_CONFIG_GLOBAL = config;
        const run = async (
          name: string,
          followRedirects: boolean,
        ): Promise<string> => {
          const destination = join(base, name);
          if (download === 'cloneRepo')
            await gitHelpers.cloneRepo(seed, destination, { followRedirects });
          else
            await gitHelpers.fetchRepoRevision(
              seed,
              destination,
              {},
              { followRedirects },
            );
          expect(
            existsSync(join(destination, '.git', 'info', 'attributes')),
          ).toBe(false);
          return readFileSync(join(destination, 'asset.bin'), 'utf8');
        };
        expect(await run('strict', false)).toBe('pointer\n');
        expect(existsSync(marker)).toBe(false);
        expect(await run('own', true)).toBe('pointer\n');
        expect(readFileSync(marker, 'utf8')).toContain('lfs');
      } finally {
        if (previous === undefined) delete process.env.GIT_CONFIG_GLOBAL;
        else process.env.GIT_CONFIG_GLOBAL = previous;
        rmSync(base, { recursive: true, force: true });
      }
    },
  );
});

// CAN-7169: every fenced `cat-file`/`show` site keeps its options before
// `--end-of-options`, which turns everything after it into a value. Each form
// runs through real Git: `-e` (hasLocalCommit), `-s` then `show` (image diff
// bases), `blob` (text diff bases) and the large-blob prefix reader.
describe('cat-file sites keep their options before --end-of-options', () => {
  const PREFIX_LIMIT = (500_000 + 1) * 4;
  const fixture = (): { repo: string; head: string } => {
    const repo = mkdtempSync(join(dir, 'cat-file-'));
    git(repo, ['init', '-q', '-b', 'trunk']);
    git(repo, ['config', 'user.email', 'golden@example.com']);
    git(repo, ['config', 'user.name', 'Golden']);
    writeFileSync(join(repo, 'small.txt'), 'old\n');
    writeFileSync(join(repo, 'big.txt'), 'a'.repeat(PREFIX_LIMIT + 1024));
    writeFileSync(
      join(repo, 'pic.png'),
      Buffer.from(
        'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==',
        'base64',
      ),
    );
    git(repo, ['add', '-A']);
    git(repo, ['commit', '-q', '-m', 'base']);
    writeFileSync(join(repo, 'small.txt'), 'new\n');
    writeFileSync(join(repo, 'big.txt'), 'b');
    writeFileSync(join(repo, 'pic.png'), Buffer.from('not a png any more'));
    return { repo, head: git(repo, ['rev-parse', 'HEAD']) };
  };

  it('-e finds a commit and a dash-leading name never reaches Git', async () => {
    const { repo, head } = fixture();
    await expect(gitHelpers.hasLocalCommit(repo, head)).resolves.toBe(true);
    await expect(gitHelpers.hasLocalCommit(repo, '0'.repeat(40))).resolves.toBe(
      false,
    );
    await expect(
      gitHelpers.hasLocalCommit(repo, '--upload-pack=sub/pwned'),
    ).resolves.toBe(false);
  });

  it('blob reads a small text base', async () => {
    const { repo } = fixture();
    const diff = await gitHelpers.getFileDiffUncommitted(repo, 'small.txt');
    expect(diff).toMatchObject({ oldValue: 'old\n', newValue: 'new\n' });
  });

  it('the prefix reader reads a large text base', async () => {
    const { repo } = fixture();
    const diff = await gitHelpers.getFileDiffUncommitted(repo, 'big.txt');
    expect(diff.oldValue).toBe('a'.repeat(500_000));
    expect(diff.truncated).toBe(true);
  });

  it('-s then show read an image base', async () => {
    const { repo } = fixture();
    const diff = await gitHelpers.getFileDiffUncommitted(repo, 'pic.png');
    expect(diff.imagePreview?.oldDataUrl).toMatch(/^data:image\/png;base64,/);
  });
});

// CAN-7169: `rev-parse` echoes `--end-of-options` unless `--verify` comes
// first, so every fenced `rev-parse` must return exactly one object id.
describe('fenced rev-parse returns exactly one object id', () => {
  const fixture = (): { repo: string; head: string; tree: string } => {
    const repo = mkdtempSync(join(dir, 'rev-parse-'));
    git(repo, ['init', '-q', '-b', 'trunk']);
    git(repo, ['config', 'user.email', 'golden@example.com']);
    git(repo, ['config', 'user.name', 'Golden']);
    writeFileSync(join(repo, 'file.txt'), 'base\n');
    git(repo, ['add', '-A']);
    git(repo, ['commit', '-q', '-m', 'base']);
    return {
      repo,
      head: git(repo, ['rev-parse', 'HEAD']),
      tree: git(repo, ['rev-parse', 'HEAD^{tree}']),
    };
  };

  it('resolveRefSha and getTreeSha return one id and refuse a dash-leading name', async () => {
    const { repo, head, tree } = fixture();
    await expect(gitHelpers.resolveRefSha(repo, 'trunk')).resolves.toBe(head);
    await expect(gitHelpers.getTreeSha(repo, 'trunk')).resolves.toBe(tree);
    await expect(
      gitHelpers.resolveRefSha(repo, '--upload-pack=sub/pwned'),
    ).rejects.toThrow();
    await expect(
      gitHelpers.getTreeSha(repo, '--upload-pack=sub/pwned'),
    ).rejects.toThrow();
  });

  it('createBranchWithEmptyCommit builds on the start point tree', async () => {
    const { repo, head, tree } = fixture();
    const commit = await gitHelpers.createBranchWithEmptyCommit(
      repo,
      'seeded',
      'trunk',
      'Seed',
    );
    expect(git(repo, ['rev-parse', 'refs/heads/seeded'])).toBe(commit);
    expect(git(repo, ['rev-parse', `${commit}^{tree}`])).toBe(tree);
    expect(git(repo, ['rev-parse', `${commit}^`])).toBe(head);
  });
});

// CAN-7169: Git before 2.43 rejects `--end-of-options` in `checkout` and
// `reset`, so these keep develop's argv (which every Git accepts) and refuse a
// dash-leading revision before Git runs.
describe('checkout and reset refuse a dash-leading revision', () => {
  const fixture = (): { repo: string; first: string; second: string } => {
    const repo = mkdtempSync(join(dir, 'checkout-reset-'));
    git(repo, ['init', '-q', '-b', 'trunk']);
    git(repo, ['config', 'user.email', 'golden@example.com']);
    git(repo, ['config', 'user.name', 'Golden']);
    writeFileSync(join(repo, 'file.txt'), 'first\n');
    git(repo, ['add', '-A']);
    git(repo, ['commit', '-q', '-m', 'first']);
    const first = git(repo, ['rev-parse', 'HEAD']);
    writeFileSync(join(repo, 'file.txt'), 'second\n');
    git(repo, ['commit', '-q', '-am', 'second']);
    return { repo, first, second: git(repo, ['rev-parse', 'HEAD']) };
  };
  const hostile = '--upload-pack=sub/pwned';

  it('resetHardTo resets to a revision and refuses a dash-leading one', async () => {
    const { repo, first, second } = fixture();
    await expect(gitHelpers.resetHardTo(repo, hostile)).rejects.toThrow(
      'The revision is not a valid revision.',
    );
    expect(git(repo, ['rev-parse', 'HEAD'])).toBe(second);
    await gitHelpers.resetHardTo(repo, 'HEAD~1');
    expect(git(repo, ['rev-parse', 'HEAD'])).toBe(first);
  });

  it('checkoutDetachedRef detaches at a revision and refuses a dash-leading one', async () => {
    const { repo, first } = fixture();
    await expect(gitHelpers.checkoutDetachedRef(repo, hostile)).rejects.toThrow(
      'The revision is not a valid revision.',
    );
    expect(git(repo, ['symbolic-ref', 'HEAD'])).toBe('refs/heads/trunk');
    await gitHelpers.checkoutDetachedRef(repo, 'HEAD~1');
    expect(git(repo, ['rev-parse', 'HEAD'])).toBe(first);
  });

  it('checkoutPathsFromRef restores paths from a revision and refuses a dash-leading one', async () => {
    const { repo } = fixture();
    await expect(
      gitHelpers.checkoutPathsFromRef(repo, hostile, ['file.txt']),
    ).rejects.toThrow('The revision is not a valid revision.');
    expect(readFileSync(join(repo, 'file.txt'), 'utf8')).toBe('second\n');
    await gitHelpers.checkoutPathsFromRef(repo, 'HEAD~1', ['file.txt']);
    expect(readFileSync(join(repo, 'file.txt'), 'utf8')).toBe('first\n');
  });
});

describe('worktree add with --no-guess-remote keeps a dash-leading path a path', () => {
  // `--detach` is a real `worktree add` option. Without the '--' fence, Git
  // would detach a worktree at ./feature instead of checking out the branch.
  it('createWorktreeForExistingBranch (local namespace) checks the branch out at a path named --detach', async () => {
    const repo = cloneOrigin(
      createOrigin('no-guess-remote'),
      'no-guess-remote',
    );
    git(repo, ['branch', 'feature']);
    const worktreePath = '--detach';
    const previous = process.cwd();
    process.chdir(repo);
    try {
      await expect(
        gitHelpers.createWorktreeForExistingBranch(
          repo,
          worktreePath,
          'feature',
          { namespace: 'local' },
        ),
      ).resolves.toBe('feature');
    } finally {
      process.chdir(previous);
    }
    const added = join(repo, worktreePath);
    expect(existsSync(join(added, 'README.md'))).toBe(true);
    expect(git(added, ['symbolic-ref', 'HEAD'])).toBe('refs/heads/feature');
    expect(existsSync(join(repo, 'feature'))).toBe(false);
  });

  // The HEAD check reads the relative path from the process directory, where
  // a decoy checkout on another branch sits, so the cleanup branch runs.
  it('createWorktreeForExistingBranch cleanup removes only its own --detach worktree', async () => {
    const repo = cloneOrigin(createOrigin('cleanup-dash'), 'cleanup-dash');
    git(repo, ['branch', 'feature']);
    git(repo, ['branch', 'keep']);
    git(repo, ['worktree', 'add', '-q', '--', './keep-wt', 'keep']);
    const decoy = mkdtempSync(join(dir, 'decoy-'));
    const decoyRepo = join(decoy, '--detach');
    initRepo(decoyRepo);
    git(decoyRepo, ['checkout', '-q', '-b', 'other']);
    const previous = process.cwd();
    process.chdir(decoy);
    let outcome: string;
    try {
      outcome = await gitHelpers
        .createWorktreeForExistingBranch(repo, '--detach', 'feature', {
          namespace: 'local',
        })
        .then(
          () => 'resolved',
          (error: unknown) => String(error),
        );
    } finally {
      process.chdir(previous);
    }
    expect(outcome).toContain('Branch "feature" could not be checked out');
    expect(existsSync(join(repo, '--detach'))).toBe(false);
    expect(git(decoyRepo, ['symbolic-ref', 'HEAD'])).toBe('refs/heads/other');
    expect(existsSync(join(decoyRepo, 'README.md'))).toBe(true);
    expect(git(repo, ['worktree', 'list', '--porcelain'])).toContain(
      join(realpathSync(repo), 'keep-wt'),
    );
  });
});

describe('worktree remove and move keep a dash-leading path a path', () => {
  it.each(['-dash', '--force'])(
    'removeGitWorktree removes only the worktree at %s',
    async (name) => {
      const repo = cloneOrigin(createOrigin(`remove${name}`), `remove${name}`);
      git(repo, ['branch', 'feature']);
      git(repo, ['branch', 'keep']);
      git(repo, ['worktree', 'add', '-q', '--', `./${name}`, 'feature']);
      git(repo, ['worktree', 'add', '-q', '--', './keep-wt', 'keep']);
      await gitHelpers.removeGitWorktree(repo, name);
      expect(existsSync(join(repo, name))).toBe(false);
      const listed = git(repo, ['worktree', 'list', '--porcelain']);
      expect(listed).not.toContain(join(realpathSync(repo), name));
      expect(listed).toContain(join(realpathSync(repo), 'keep-wt'));
    },
  );

  it('the merge port removes only the worktree at -dash', async () => {
    const repo = cloneOrigin(
      createOrigin('merge-port-dash'),
      'merge-port-dash',
    );
    git(repo, ['branch', 'feature']);
    git(repo, ['branch', 'keep']);
    git(repo, ['worktree', 'add', '-q', '--', './-dash', 'feature']);
    git(repo, ['worktree', 'add', '-q', '--', './keep-wt', 'keep']);
    await gitHelpers.gitMergeWritePort(repo).removeWorktree(repo, '-dash');
    expect(existsSync(join(repo, '-dash'))).toBe(false);
    const listed = git(repo, ['worktree', 'list', '--porcelain']);
    expect(listed).not.toContain(join(realpathSync(repo), '-dash'));
    expect(listed).toContain(join(realpathSync(repo), 'keep-wt'));
  });

  it('desktop-shared removeGitWorktree passes -- before the worktree path', async () => {
    const repo = cloneOrigin(createOrigin('shared-fence'), 'shared-fence');
    git(repo, ['branch', 'feature']);
    git(repo, ['worktree', 'add', '-q', '--', './wt', 'feature']);
    const path = join(realpathSync(repo), 'wt');
    const sharedGit = jest.spyOn(sharedCliReads, 'runGit');
    try {
      await removeSharedGitWorktree(repo, path);
      expect(sharedGit.mock.calls.map(([args]) => args)).toEqual([
        ['worktree', 'remove', '--force', '--', path],
      ]);
    } finally {
      sharedGit.mockRestore();
    }
    expect(existsSync(path)).toBe(false);
  });

  it('removeWorktree refuses a worktree path at -dash and removes nothing', async () => {
    // Stubbed so a regression could never signal a real process.
    const cleanup = jest
      .spyOn(processCleanup, 'terminateProcessesReferencingPath')
      .mockResolvedValue(0);
    const repo = cloneOrigin(createOrigin('remove-locked'), 'remove-locked');
    git(repo, ['branch', 'feature']);
    git(repo, ['worktree', 'add', '-q', '--', './-dash', 'feature']);
    const before = {
      listed: git(repo, ['worktree', 'list', '--porcelain']),
      files: readdirSync(join(repo, '-dash')).sort(),
    };
    // GIT_TRACE makes any Git process inheriting the environment append here.
    const trace = join(mkdtempSync(join(dir, 'git-trace-')), 'trace.log');
    const previousTrace = process.env.GIT_TRACE;
    process.env.GIT_TRACE = trace;
    let thrown: unknown;
    try {
      await gitHelpers.removeWorktree(repo, '-dash').catch((error: unknown) => {
        thrown = error;
      });
      expect(existsSync(trace)).toBe(false);
      expect(cleanup).not.toHaveBeenCalled();
    } finally {
      if (previousTrace === undefined) delete process.env.GIT_TRACE;
      else process.env.GIT_TRACE = previousTrace;
      cleanup.mockRestore();
    }
    expect(thrown).toBeInstanceOf(InvalidWorktreePathError);
    expect(toAppError(thrown)?.code).toBe('input.not_accepted');
    expect({
      listed: git(repo, ['worktree', 'list', '--porcelain']),
      files: readdirSync(join(repo, '-dash')).sort(),
    }).toEqual(before);
  });

  // removeGitWorktree falls back to rm() when Git fails, so an unrefused
  // '-dash' would delete ./-dash in the process directory: the decoy here.
  it('desktop-shared removeGitWorktree refuses -dash before Git or rm runs', async () => {
    const repo = cloneOrigin(createOrigin('shared-remove'), 'shared-remove');
    git(repo, ['branch', 'feature']);
    git(repo, ['worktree', 'add', '-q', '--', './-dash', 'feature']);
    const decoy = mkdtempSync(join(dir, 'shared-decoy-'));
    mkdirSync(join(decoy, '-dash'));
    writeFileSync(join(decoy, '-dash', 'keep.txt'), 'keep\n');
    const listed = git(repo, ['worktree', 'list', '--porcelain']);
    const sharedGit = jest.spyOn(sharedCliReads, 'runGit');
    const previous = process.cwd();
    process.chdir(decoy);
    let thrown: unknown;
    try {
      await removeSharedGitWorktree(repo, '-dash').catch((error: unknown) => {
        thrown = error;
      });
      expect(sharedGit).not.toHaveBeenCalled();
    } finally {
      process.chdir(previous);
      sharedGit.mockRestore();
    }
    expect(thrown).toBeInstanceOf(InvalidWorktreePathError);
    expect(toAppError(thrown)?.code).toBe('input.not_accepted');
    expect(readFileSync(join(decoy, '-dash', 'keep.txt'), 'utf8')).toBe(
      'keep\n',
    );
    expect(existsSync(join(repo, '-dash', 'README.md'))).toBe(true);
    expect(git(repo, ['worktree', 'list', '--porcelain'])).toBe(listed);
  });

  // The archive worker falls back to a filesystem reconcile when Git fails,
  // so the outcome alone can't show the fence: a wrapper records Git's argv.
  (process.platform === 'win32' ? it.skip : it)(
    'removeArchiveWorktree passes -- before a worktree path at -dash',
    async () => {
      const repo = cloneOrigin(createOrigin('archive-dash'), 'archive-dash');
      git(repo, ['branch', 'feature']);
      git(repo, ['branch', 'keep']);
      git(repo, ['worktree', 'add', '-q', '--', './-dash', 'feature']);
      git(repo, ['worktree', 'add', '-q', '--', './keep-wt', 'keep']);
      const log = join(dir, 'archive-git-argv.log');
      const wrapper = join(dir, 'archive-git-wrapper.sh');
      writeFileSync(
        wrapper,
        `#!/bin/sh\nprintf '%s\\n' "$*" >> '${log}'\nexec git "$@"\n`,
        { mode: 0o755 },
      );
      const commonDir = git(repo, [
        'rev-parse',
        '--path-format=absolute',
        '--git-common-dir',
      ]);
      const previous = process.cwd();
      process.chdir(repo);
      try {
        await removeArchiveWorktree({
          git: {
            executable: wrapper,
            env: { ...process.env } as Record<string, string>,
          },
          referenceRepoPath: repo,
          expectedRepositoryIdentity: commonDir,
          worktreePath: '-dash',
          signal: new AbortController().signal,
          child: { started: () => undefined, exited: () => undefined },
        });
      } finally {
        process.chdir(previous);
      }
      expect(
        readFileSync(log, 'utf8')
          .split('\n')
          .filter((line) => line.startsWith('worktree remove')),
      ).toEqual(['worktree remove --force -- -dash']);
      expect(existsSync(join(repo, '-dash'))).toBe(false);
      const listed = git(repo, ['worktree', 'list', '--porcelain']);
      expect(listed).not.toContain(join(realpathSync(repo), '-dash'));
      expect(listed).toContain(join(realpathSync(repo), 'keep-wt'));
    },
  );

  it('moveWorktree moves a worktree from -old to -new', async () => {
    const repo = cloneOrigin(createOrigin('move-dash'), 'move-dash');
    git(repo, ['branch', 'feature']);
    git(repo, ['worktree', 'add', '-q', '--', './-old', 'feature']);
    await gitHelpers.moveWorktree(repo, '-old', '-new');
    expect(existsSync(join(repo, '-old'))).toBe(false);
    expect(git(join(repo, '-new'), ['symbolic-ref', 'HEAD'])).toBe(
      'refs/heads/feature',
    );
  });
});

// CAN-1782: the catalogue is also the Create-new-branch dialog's write input.
// Drive the existing IPC -> desktop dispatcher -> worker.git.branch.create
// route so canonical names cannot silently change the selected history.
describe('exact Git identity through branch entry points', () => {
  it.each([
    { scenario: 'local origin/name collision', name: 'exact-table-collision' },
    { scenario: 'whitespace variant', name: 'exact-table-whitespace ' },
  ])('preserves the selected commit with a $scenario', async ({ name }) => {
    await runtime?.shutdown();
    registerHandlers();
    const repo = repos[FRESH_WS];
    const checkout = worktreeDir(FRESH_WS, WORKTREE);
    const before = git(checkout, ['rev-parse', 'HEAD']);
    const selected = git(checkout, [
      'commit-tree',
      'HEAD^{tree}',
      '-p',
      before,
      '-m',
      'Selected exact ref',
    ]);
    const remote = `refs/remotes/origin/${name}`;
    const local = `origin/${name}`;
    const originalDefault = originHead(repo);
    git(repo, ['update-ref', remote, selected]);
    git(repo, ['update-ref', `refs/heads/${local}`, before]);
    if (name.endsWith(' ')) {
      const plain = name.slice(0, -1);
      git(repo, ['update-ref', `refs/heads/${plain}`, before]);
      git(repo, ['update-ref', `refs/remotes/origin/${plain}`, before]);
    }
    git(repo, ['symbolic-ref', 'refs/remotes/origin/HEAD', remote]);
    await seedFreshness(repo, name, Date.now());
    const scope = { projectId: FRESH_WS, worktreeId: WORKTREE };
    const createWorktree = (base: {
      baseBranch?: string;
      existingBranch?: string;
    }): ReturnType<typeof createSingleRepoWorktree> =>
      createSingleRepoWorktree({
        workspaceId: FRESH_WS,
        allowBaseBranchNetwork: false,
        ...base,
      });
    const createBranch = (
      baseBranch: string,
      isRemote: boolean,
    ): Promise<unknown> =>
      branchPeerIpc(IPC_CHANNELS.worktreeCreateBranch, {
        ...scope,
        newBranchName: `selected-${name}-${isRemote ? 'remote' : 'local'}`,
        baseBranch,
        baseBranchIsRemote: isRemote,
        baseBranchSource: 'catalog',
      });
    // The IPC projection runs the worker.git.checkout operation.
    const switchBranch = (
      branchName: string,
      isRemote: boolean,
    ): Promise<unknown> =>
      branchPeerIpc(IPC_CHANNELS.worktreeSwitchBranch, {
        ...scope,
        branchName,
        isRemote,
      });

    try {
      // Home takes the actual Git default and captures its namespace.
      const home = await branchPeerIpc(IPC_CHANNELS.homeListBranchTargets, {
        workspaceId: FRESH_WS,
      });
      expect(home).toMatchObject({ supported: true, defaultBranch: name });
      const homeTarget = defaultNewWorktreeBaseTarget({
        supported: true,
        defaultBranch: name,
        branches: WorkerGitBranchSchema.array().parse(
          Reflect.get(Object(home), 'branches'),
        ),
        headUnborn: false,
      });
      expect(homeTarget).toMatchObject({ branchName: name, ref: remote });
      const homeOptions = createOptionsForNewWorktreeBaseTarget(homeTarget);
      expect(homeOptions?.baseBranch).toBe(`remote:${name}`);

      const remoteControlBase = baseBranchRef({
        kind: 'branch',
        branchName: name,
        isRemote: true,
      });
      expect(decodeWorktreeBaseBranch(remoteControlBase)).toEqual({
        branchName: name,
        isRemote: true,
      });
      const entries = [
        { entry: 'Home default', base: homeOptions, tip: selected },
        {
          entry: 'Portal and scheduled explicit base',
          base: { baseBranch: remoteControlBase },
          tip: selected,
        },
        {
          entry: 'existing remote worktree checkout',
          base: { existingBranch: name },
          tip: selected,
        },
        {
          entry: 'explicit local base',
          base: { baseBranch: `local:${local}` },
          tip: before,
        },
        {
          entry: 'existing local worktree checkout',
          base: { existingBranch: local },
          tip: before,
        },
        {
          entry: 'legacy remote base',
          base: { baseBranch: `origin/${name}` },
          tip: selected,
        },
      ];
      for (const { entry, base, tip } of entries) {
        const worktree = await createWorktree(base ?? {});
        const path = worktreeDir(FRESH_WS, worktree.displayName);
        expect({ entry, tip: git(path, ['rev-parse', 'HEAD']) }).toEqual({
          entry,
          tip,
        });
        if (base && 'existingBranch' in base) {
          await gitHelpers.removeWorktree(repo, path);
          if (base.existingBranch === name)
            git(repo, ['update-ref', '-d', `refs/heads/${name}`]);
        }
      }

      await createBranch(name, true);
      expect(git(checkout, ['rev-parse', 'HEAD'])).toBe(selected);
      expect(await gitHelpers.getMergeBaseForBranch(checkout, name)).toBe(
        selected,
      );
      expect(await gitHelpers.getMergeBaseForBranch(checkout, local)).toBe(
        before,
      );
      await createBranch(local, false);
      expect(git(checkout, ['rev-parse', 'HEAD'])).toBe(before);
      await switchBranch(local, false);
      expect(await gitHelpers.getCurrentBranch(checkout)).toBe(local);
      expect(git(checkout, ['rev-parse', 'HEAD'])).toBe(before);
      await switchBranch(name, true);
      expect(git(checkout, ['rev-parse', 'HEAD'])).toBe(selected);
      expect(await gitHelpers.getCurrentBranch(checkout)).toBe(name);
    } finally {
      git(checkout, ['switch', '--no-guess', '--', WORKTREE]);
      await refreshWorktreeDiffStats(FRESH_WS, WORKTREE);
      if (originalDefault !== '(unset)')
        git(repo, [
          'symbolic-ref',
          'refs/remotes/origin/HEAD',
          originalDefault,
        ]);
      await seedFreshness(repo, 'develop', Date.now());
    }
  });
});

describe('CAN-1782 catalogue selections round-trip through branch creation', () => {
  it.each([
    ['switch', false],
    ['switch', true],
    ['create', false],
    ['create', true],
  ] as const)(
    'lets Git guard a %s with late edits=%s',
    async (action, lateEdits) => {
      const checkout = mkdtempSync(join(tmpdir(), 'canopy-native-switch-'));
      try {
        git(checkout, ['init', '-q', '-b', 'initial']);
        git(checkout, ['config', 'user.name', 'Fixture']);
        git(checkout, ['config', 'user.email', 'fixture@example.com']);
        const file = join(checkout, 'guard.txt');
        writeFileSync(file, 'before');
        git(checkout, ['add', '.']);
        git(checkout, ['commit', '-qm', 'initial']);
        git(checkout, ['switch', '-qc', 'source']);
        writeFileSync(file, 'source');
        git(checkout, ['commit', '-qam', 'source']);
        git(checkout, ['switch', '-q', 'initial']);
        const realPort = gitHelpers.gitBranchWritePort(checkout);
        const port = {
          ...realPort,
          // A stale UI observation must never be used as a switch guard.
          currentBranch: (): Promise<string> =>
            Promise.reject(new Error('Unexpected precondition read')),
          checkout: async (branch: string): Promise<void> => {
            if (lateEdits) writeFileSync(file, 'keep my concurrent edit');
            await realPort.checkout(branch);
          },
        };
        const result =
          action === 'create'
            ? createGitBranch(port, 'created', 'source', {
                expectedBranch: 'stale-ui-head',
                baseBranch: { branch: 'source', remote: false },
              })
            : checkoutGitBranch(port, 'source', {
                expectedBranch: 'stale-ui-head',
                remote: false,
              });
        if (lateEdits) {
          await expect(result).rejects.toThrow();
          expect(git(checkout, ['symbolic-ref', 'HEAD'])).toBe(
            'refs/heads/initial',
          );
          expect(readFileSync(file, 'utf8')).toBe('keep my concurrent edit');
          if (action === 'create')
            expect(
              git(checkout, ['show-ref', '--verify', 'refs/heads/created']),
            ).toContain('refs/heads/created');
        } else {
          await result;
          expect(git(checkout, ['symbolic-ref', 'HEAD'])).toBe(
            `refs/heads/${action === 'create' ? 'created' : 'source'}`,
          );
          expect(readFileSync(file, 'utf8')).toBe('source');
        }
      } finally {
        rmSync(checkout, { recursive: true, force: true });
      }
    },
  );

  it.each([false, true])(
    'reports a %s-remote source move and preserves the original checkout',
    async (remote) => {
      await runtime?.shutdown();
      registerHandlers();
      const checkout = worktreeDir(FRESH_WS, WORKTREE);
      const source = remote ? 'catalog-moving-remote' : 'catalog-moving-local';
      const ref = remote
        ? `refs/remotes/origin/${source}`
        : `refs/heads/${source}`;
      const oldTip = git(checkout, ['rev-parse', 'HEAD']);
      git(checkout, ['commit', '-q', '--allow-empty', '-m', source]);
      const selectedTip = git(checkout, ['rev-parse', 'HEAD']);
      git(checkout, ['update-ref', ref, selectedTip]);
      const realPort = gitHelpers.gitBranchWritePort;
      const spy = jest
        .spyOn(gitHelpers, 'gitBranchWritePort')
        .mockImplementation((path) => {
          const port = realPort(path);
          return {
            ...port,
            createBranch: (name, startPoint): Promise<void> => {
              git(path, ['update-ref', ref, oldTip]);
              return port.createBranch(name, startPoint);
            },
          };
        });
      try {
        const createdName = `${source}-created`;
        expect(
          await ipc(IPC_CHANNELS.worktreeCreateBranch, {
            projectId: FRESH_WS,
            worktreeId: WORKTREE,
            newBranchName: createdName,
            baseBranch: source,
            baseBranchIsRemote: remote,
            baseBranchSource: 'catalog',
          }),
        ).toHaveProperty(
          'result.failureMessage',
          expect.stringContaining('Branch tip changed during setup.'),
        );
        expect(git(checkout, ['rev-parse', 'HEAD'])).toBe(selectedTip);
        expect(git(checkout, ['rev-parse', `refs/heads/${createdName}`])).toBe(
          oldTip,
        );
        if (remote) {
          expect(
            git(checkout, ['config', `branch.${createdName}.remote`]),
          ).toBe('origin');
          expect(git(checkout, ['config', `branch.${createdName}.merge`])).toBe(
            `refs/heads/${source}`,
          );
        }
      } finally {
        spy.mockRestore();
        await refreshWorktreeDiffStats(FRESH_WS, WORKTREE);
        git(checkout, ['checkout', '-q', WORKTREE]);
      }
    },
  );

  it.each([false, true])(
    'creates from the exact selected %s-remote base with tag collisions',
    async (remote) => {
      await runtime?.shutdown();
      registerHandlers();
      const checkout = worktreeDir(FRESH_WS, WORKTREE);
      const name = remote ? 'catalog-create-remote' : 'catalog-create-local';
      const before = git(checkout, ['rev-parse', 'HEAD']);
      git(checkout, ['commit', '-q', '--allow-empty', '-m', name]);
      const selectedHead = git(checkout, ['rev-parse', 'HEAD']);
      const fullRef = remote
        ? `refs/remotes/origin/${name}`
        : `refs/heads/${name}`;
      git(checkout, ['update-ref', fullRef, selectedHead]);
      git(checkout, ['tag', remote ? `origin/${name}` : name, before]);
      git(checkout, ['tag', fullRef, before]);
      if (remote) git(checkout, ['branch', `origin/${name}`, before]);
      const request = { projectId: FRESH_WS, worktreeId: WORKTREE };
      const listed = await ipc(IPC_CHANNELS.worktreeListBranches, request);
      if (!('result' in listed)) throw new Error('Branch listing failed');
      const branches = WorkerGitBranchSchema.array().parse(
        Reflect.get(Object(listed.result), 'branches'),
      );
      const selected = branches.find((branch) => branch.name === name);
      if (!selected) throw new Error('Selected branch missing from catalogue');
      expect(selected.isRemote).toBe(remote);
      const createdName = `${name}-created`;
      expect(
        await ipc(IPC_CHANNELS.worktreeCreateBranch, {
          ...request,
          newBranchName: createdName,
          baseBranch: selected.name,
          baseBranchIsRemote: selected.isRemote,
          baseBranchSource: 'catalog',
        }),
      ).toEqual({ result: { success: true, branchName: createdName } });
      expect(git(checkout, ['rev-parse', 'HEAD'])).toBe(selectedHead);
      if (remote) {
        expect(git(checkout, ['config', `branch.${createdName}.remote`])).toBe(
          'origin',
        );
        expect(git(checkout, ['config', `branch.${createdName}.merge`])).toBe(
          `refs/heads/${name}`,
        );
      }
      await refreshWorktreeDiffStats(FRESH_WS, WORKTREE);
      git(checkout, ['checkout', '-q', WORKTREE]);
    },
  );

  it('round-trips two distinct branch names that differ by trailing Unicode whitespace', async () => {
    await runtime?.shutdown();
    registerHandlers();
    const checkout = worktreeDir(FRESH_WS, WORKTREE);
    const name = 'catalog-whitespace';
    const exactName = `${name}\u00a0`;
    const original = git(checkout, ['rev-parse', 'HEAD']);
    git(checkout, ['branch', name, original]);
    git(checkout, ['commit', '-q', '--allow-empty', '-m', 'Exact ref']);
    const exactTip = git(checkout, ['rev-parse', 'HEAD']);
    git(checkout, ['branch', exactName, exactTip]);
    const request = { projectId: FRESH_WS, worktreeId: WORKTREE };
    try {
      const listed = await ipc(IPC_CHANNELS.worktreeListBranches, request);
      if (!('result' in listed)) throw new Error('Branch listing failed');
      const branches = WorkerGitBranchSchema.array().parse(
        Reflect.get(Object(listed.result), 'branches'),
      );
      expect(branches.map((branch) => branch.name)).toEqual(
        expect.arrayContaining([name, exactName]),
      );
      const create = {
        ...request,
        baseBranch: exactName,
        baseBranchIsRemote: false,
        baseBranchSource: 'catalog',
      };
      expect(
        await ipc(IPC_CHANNELS.worktreeCreateBranch, {
          ...create,
          newBranchName: 'invalid-name ',
        }),
      ).toHaveProperty(
        'error.message',
        expect.stringContaining('Invalid branch name'),
      );
      expect(
        await ipc(IPC_CHANNELS.worktreeCreateBranch, {
          ...create,
          newBranchName: 'catalog-whitespace-created',
        }),
      ).toEqual({
        result: { success: true, branchName: 'catalog-whitespace-created' },
      });
      expect(git(checkout, ['rev-parse', 'HEAD'])).toBe(exactTip);
    } finally {
      git(checkout, ['checkout', '-q', WORKTREE]);
      await refreshWorktreeDiffStats(FRESH_WS, WORKTREE);
    }
  });

  it('pins the selected commit when a branch has the same name as its object ID', async () => {
    await runtime?.shutdown();
    registerHandlers();
    const checkout = worktreeDir(FRESH_WS, WORKTREE);
    const before = git(checkout, ['rev-parse', 'HEAD']);
    git(checkout, ['commit', '-q', '--allow-empty', '-m', 'Selected tip']);
    const tip = git(checkout, ['rev-parse', 'HEAD']);
    git(checkout, ['update-ref', 'refs/heads/catalog-oid-source', tip]);
    git(checkout, ['update-ref', `refs/heads/${tip}`, before]);

    expect(
      await ipc(IPC_CHANNELS.worktreeCreateBranch, {
        projectId: FRESH_WS,
        worktreeId: WORKTREE,
        newBranchName: 'catalog-oid-created',
        baseBranch: 'catalog-oid-source',
        baseBranchIsRemote: false,
        baseBranchSource: 'catalog',
      }),
    ).toEqual({ result: { success: true, branchName: 'catalog-oid-created' } });
    expect(git(checkout, ['rev-parse', 'HEAD'])).toBe(tip);
    await refreshWorktreeDiffStats(FRESH_WS, WORKTREE);
    git(checkout, ['checkout', '-q', WORKTREE]);
  });

  it.each([true, false])(
    'reports the completed checkout after a hook fails with tracking %s',
    async (track) => {
      await runtime?.shutdown();
      registerHandlers();
      const checkout = worktreeDir(FRESH_WS, WORKTREE);
      const source = 'catalog-hook-source';
      const target = `catalog-hook-created-${track}`;
      const hooks = mkdtempSync(join(tmpdir(), 'canopy-checkout-hooks-'));
      const hook = join(hooks, 'post-checkout');
      const config = ['config', '--local', 'core.hooksPath'];
      git(checkout, ['update-ref', `refs/remotes/origin/${source}`, 'HEAD']);
      writeFileSync(hook, '#!/bin/sh\nexit 1\n', { mode: 0o755 });
      try {
        git(checkout, [...config, hooks]);
        git(checkout, [
          'config',
          '--local',
          'branch.autoSetupMerge',
          String(track),
        ]);
        // A same-named tag makes short HEAD spellings ambiguous.
        git(checkout, ['tag', target, 'HEAD']);
        const result = await ipc(IPC_CHANNELS.worktreeCreateBranch, {
          projectId: FRESH_WS,
          worktreeId: WORKTREE,
          newBranchName: target,
          baseBranch: source,
          baseBranchIsRemote: true,
          baseBranchSource: 'catalog',
        });
        expect(git(checkout, ['symbolic-ref', 'HEAD'])).toBe(
          `refs/heads/${target}`,
        );
        const tracking = git(checkout, ['config', '--list']);
        if (track) {
          expect(tracking).toContain(`branch.${target}.remote=origin`);
          expect(tracking).toContain(
            `branch.${target}.merge=refs/heads/${source}`,
          );
        } else {
          expect(tracking).not.toContain(`branch.${target}.remote=`);
          expect(tracking).not.toContain(`branch.${target}.merge=`);
        }
        expect(result).toEqual({
          result: {
            success: true,
            branchName: target,
            warning: {
              code: 'checkout-command-failed',
              upstream: track ? 'configured' : 'unset',
            },
          },
        });
      } finally {
        git(checkout, [...config.slice(0, 2), '--unset', 'core.hooksPath']);
        git(checkout, [
          'config',
          '--local',
          '--unset',
          'branch.autoSetupMerge',
        ]);
        await refreshWorktreeDiffStats(FRESH_WS, WORKTREE);
        git(checkout, ['checkout', '-q', WORKTREE]);
        git(checkout, ['tag', '-d', target]);
        rmSync(hooks, { recursive: true, force: true });
      }
    },
  );

  it('lets Git refuse inherited multiple upstreams with rebase enabled', async () => {
    await runtime?.shutdown();
    registerHandlers();
    const checkout = worktreeDir(FRESH_WS, WORKTREE);
    const head = git(checkout, ['symbolic-ref', 'HEAD']);
    const source = 'catalog-inherited-multiple';
    const target = 'catalog-inherited-created';
    git(checkout, ['branch', source, 'HEAD']);
    git(checkout, ['config', 'branch.autoSetupMerge', 'inherit']);
    git(checkout, ['config', 'branch.autoSetupRebase', 'always']);
    git(checkout, ['config', `branch.${source}.remote`, 'origin']);
    for (const merge of ['refs/heads/main', 'refs/heads/other']) {
      git(checkout, ['config', '--add', `branch.${source}.merge`, merge]);
    }
    try {
      const result = await ipc(IPC_CHANNELS.worktreeCreateBranch, {
        projectId: FRESH_WS,
        worktreeId: WORKTREE,
        newBranchName: target,
        baseBranch: source,
        baseBranchIsRemote: false,
        baseBranchSource: 'catalog',
      });
      expect(result).toHaveProperty('result.success', false);
      expect(result).toHaveProperty(
        'result.failureMessage',
        expect.stringContaining('Upstream is unset.'),
      );
      expect(git(checkout, ['symbolic-ref', 'HEAD'])).toBe(head);
      expect(git(checkout, ['config', '--list'])).not.toContain(
        `branch.${target}.rebase=`,
      );
    } finally {
      git(checkout, ['config', '--unset', 'branch.autoSetupMerge']);
      git(checkout, ['config', '--unset', 'branch.autoSetupRebase']);
      git(checkout, ['config', '--remove-section', `branch.${source}`]);
    }
  });

  it('reports the prepared branch when tracking could not be written', async () => {
    await runtime?.shutdown();
    registerHandlers();
    const checkout = worktreeDir(FRESH_WS, WORKTREE);
    const before = git(checkout, ['symbolic-ref', 'HEAD']);
    git(checkout, [
      'update-ref',
      'refs/remotes/origin/catalog-locked-source',
      'HEAD',
    ]);
    const gitDir = git(checkout, [
      'rev-parse',
      '--path-format=absolute',
      '--git-common-dir',
    ]);
    const lock = join(gitDir, 'config.lock');
    const request = {
      projectId: FRESH_WS,
      worktreeId: WORKTREE,
      newBranchName: 'catalog-locked-created',
      baseBranch: 'catalog-locked-source',
      baseBranchIsRemote: true,
      baseBranchSource: 'catalog',
    };

    writeFileSync(lock, '');
    try {
      const result = await ipc(IPC_CHANNELS.worktreeCreateBranch, request);
      expect(result).toHaveProperty('result.success', false);
      expect(result).toHaveProperty('result.branchName', request.newBranchName);
      expect(result).toHaveProperty('result.branchExists', true);
      expect(result).toHaveProperty(
        'result.failureMessage',
        expect.stringContaining('Branch exists.'),
      );
      expect(result).toHaveProperty(
        'result.failureMessage',
        expect.stringContaining('Upstream is unset.'),
      );
      expect(git(checkout, ['symbolic-ref', 'HEAD'])).toBe(before);
      expect(
        git(checkout, [
          'for-each-ref',
          '--format=%(refname)',
          'refs/heads/catalog-locked-created',
        ]),
      ).toBe('refs/heads/catalog-locked-created');
    } finally {
      rmSync(lock);
    }
    git(checkout, ['branch', '-d', request.newBranchName]);
    expect(await ipc(IPC_CHANNELS.worktreeCreateBranch, request)).toEqual({
      result: { success: true, branchName: 'catalog-locked-created' },
    });
    await refreshWorktreeDiffStats(FRESH_WS, WORKTREE);
    git(checkout, ['checkout', '-q', WORKTREE]);
  });

  it.each(['tag', 'commit', 'origin'])(
    'creates from a non-catalogue %s start point through the same worker',
    async (kind) => {
      await runtime?.shutdown();
      registerHandlers();
      const checkout = worktreeDir(FRESH_WS, WORKTREE);
      const head = git(checkout, ['rev-parse', 'HEAD']);
      const name = `revision-create-${kind}`;
      git(checkout, ['tag', name, head]);
      git(checkout, ['update-ref', `refs/remotes/origin/${name}`, head]);
      commit(checkout, `${name}.txt`);
      const base =
        kind === 'tag' ? name : kind === 'commit' ? head : `origin/${name}`;
      expect(
        await ipc(IPC_CHANNELS.worktreeCreateBranch, {
          projectId: FRESH_WS,
          worktreeId: WORKTREE,
          newBranchName: `${name}-created`,
          baseBranch: base,
          baseBranchIsRemote: false,
        }),
      ).toEqual({ result: { success: true, branchName: `${name}-created` } });
      expect(git(checkout, ['rev-parse', 'HEAD'])).toBe(head);
      await refreshWorktreeDiffStats(FRESH_WS, WORKTREE);
      git(checkout, ['checkout', '-q', WORKTREE]);
    },
  );
});

const PEER_VERSION = {
  protocolVersion: REMOTE_PROTOCOL_VERSION,
  appVersion: '2.0.0',
};
const OLD_PEER_VERSION = { ...PEER_VERSION, appVersion: '1.0.0' };
const PEER_HELLO = { name: 'Host', platform: 'darwin' as const };
const noop = (): void => undefined;

async function withBranchPeers(
  controllerCurrent: boolean,
  hostCurrent: boolean,
  invokeOnHost: (channel: string, request: unknown) => Promise<unknown>,
  run: (invoke: typeof invokeOnHost, negotiated: boolean) => Promise<void>,
): Promise<void> {
  const hub = new InMemoryRelayHub();
  const controllerDevice = createTestDevice(hub, 'Controller');
  const hostDevice = createTestDevice(hub, 'Host');
  const { initiator, responder } = await openControlSession(
    controllerDevice,
    hostDevice,
  );
  // Only the Electron bridge is replaced. The session passes its negotiated
  // catalogue mode to that bridge, which supplies it at the real IPC handler.
  const catalogue = jest.spyOn(hostBridge, 'usesExactWorktreeBaseCatalogue');
  catalogue.mockReturnValue(false);
  const host = hostCurrent
    ? new RemoteHostSession({
        session: responder,
        kind: 'desktop',
        attributedDeviceId: 'branch-list-golden-device',
        createBridge: (_surface, exact): Promise<hostBridge.HostBridge> => {
          catalogue.mockReturnValue(exact);
          return Promise.resolve({
            window: null,
            getChatInterest: (): undefined => undefined,
            invoke: (channel, [request]) => invokeOnHost(channel, request),
            post: noop,
            onPush: () => noop,
            onClosed: () => noop,
            destroy: noop,
          });
        },
        mainWindowPushes: { subscribe: (): (() => void) => noop },
        uploads: new RemoteUploadStore(join(dir, 'peer-uploads')),
        readFile: (): Promise<never> =>
          Promise.reject(new Error('Unexpected file read')),
        disposition: (): 'tunnel' => 'tunnel',
        isAuthorized: (): boolean => true,
        version: PEER_VERSION,
        hello: (): typeof PEER_HELLO => PEER_HELLO,
        onClose: noop,
      }).rpc
    : new RpcPeer(responder, {
        onRequest: async (method, params): Promise<unknown> => {
          if (method === REMOTE_METHODS.hello)
            return {
              ...PEER_HELLO,
              version: OLD_PEER_VERSION,
              appVersion: OLD_PEER_VERSION.appVersion,
            };
          if (method !== REMOTE_METHODS.invoke)
            throw new Error('Unexpected request');
          const {
            channel,
            args: [request],
          } = InvokeParamsSchema.parse(params);
          return invokeOnHost(channel, request);
        },
        onEvent: noop,
      });
  const unexpected = (): Promise<never> =>
    Promise.reject(new Error('Unexpected host request'));
  const modern = controllerCurrent
    ? new RemoteHostConnection({
        version: PEER_VERSION,
        connect: (): Promise<SecureSession> => Promise.resolve(initiator),
        onPush: noop,
        onDialogOpen: unexpected,
        onAppAdvisorWindow: unexpected,
        onStatusChange: noop,
        onReconnected: noop,
      })
    : null;
  const legacy = controllerCurrent
    ? null
    : new RpcPeer(initiator, {
        onRequest: unexpected,
        onEvent: noop,
      });
  try {
    if (modern) {
      await modern.ensure();
      await run(
        (channel, request) => modern.invoke(channel, [request]),
        modern.hostInfo?.features?.exactWorktreeBaseBranch === true,
      );
    } else if (legacy) {
      const hello = HelloResultSchema.parse(
        await legacy.request(REMOTE_METHODS.hello, {
          version: OLD_PEER_VERSION,
        }),
      );
      await run(
        (channel, request) =>
          legacy.request(REMOTE_METHODS.invoke, { channel, args: [request] }),
        hello.features?.exactWorktreeBaseBranch === true,
      );
    }
  } finally {
    modern?.release();
    legacy?.close('closed');
    host.close('closed');
    catalogue.mockRestore();
    for (const device of [controllerDevice, hostDevice]) {
      device.manager.dispose();
      device.endpoint.stop();
    }
  }
}

async function branchPeerIpc(
  channel: string,
  request: unknown,
): Promise<unknown> {
  const outcome = await ipc(channel, request);
  if ('error' in outcome) throw new Error(String(outcome.error.message));
  return outcome.result;
}

describe('exact worktree bases negotiated by desktop peers', () => {
  it.each([
    { controller: 'new', host: 'new' },
    { controller: 'new', host: 'old' },
    { controller: 'old', host: 'new' },
  ])(
    'serves the correct catalogue and create contract to a $controller controller and $host host',
    async ({ controller, host }) => {
      await runtime?.shutdown();
      registerHandlers();
      const exact = controller === 'new' && host === 'new';
      const checkout = worktreeDir(FRESH_WS, WORKTREE);
      const repo = repos[FRESH_WS];
      const main = git(repo, ['rev-parse', 'refs/heads/main']);
      const local = git(repo, [
        'commit-tree',
        'main^{tree}',
        '-m',
        'Local collision',
      ]);
      git(repo, ['update-ref', 'refs/heads/origin/release', local]);
      git(repo, ['tag', 'release', local]);
      const scope = { projectId: FRESH_WS, worktreeId: WORKTREE };
      const home = { workspaceId: FRESH_WS };
      const received: [string, unknown][] = [];
      try {
        const legacyCatalogue = jest
          .spyOn(hostBridge, 'usesExactWorktreeBaseCatalogue')
          .mockReturnValue(false);
        const baselineHome = await branchPeerIpc(
          IPC_CHANNELS.homeListBranchTargets,
          home,
        );
        const baselineInfo = await branchPeerIpc(
          IPC_CHANNELS.worktreeListBranches,
          scope,
        );
        legacyCatalogue.mockRestore();
        await withBranchPeers(
          controller === 'new',
          host === 'new',
          async (channel, request) => {
            received.push([channel, request]);
            if (channel === IPC_CHANNELS.automationsUpdate) return { ok: true };
            return branchPeerIpc(channel, request);
          },
          async (invoke, negotiated) => {
            expect(negotiated).toBe(exact);
            const homeList = await invoke(
              IPC_CHANNELS.homeListBranchTargets,
              home,
            );
            const infoList = await invoke(
              IPC_CHANNELS.worktreeListBranches,
              scope,
            );
            if (exact) {
              for (const result of [homeList, infoList]) {
                if (
                  !result ||
                  typeof result !== 'object' ||
                  !('branches' in result)
                )
                  throw new Error('Missing branch catalogue');
                expect(result).toHaveProperty('exactWorktreeBaseBranch', true);
                const branches = WorkerGitBranchSchema.array().parse(
                  result.branches,
                );
                expect(
                  branches.find((branch) => branch.name === 'origin/release')
                    ?.hasLocalRef,
                ).toBe(true);
                expect(
                  branches.find((branch) => branch.name === 'release')
                    ?.hasRemoteRef,
                ).toBe(true);
              }
              const created = 'negotiated-remote-base';
              await expect(
                invoke(IPC_CHANNELS.worktreeCreateBranch, {
                  ...scope,
                  newBranchName: created,
                  baseBranch: 'release',
                  baseBranchIsRemote: true,
                  baseBranchSource: 'catalog',
                }),
              ).resolves.toMatchObject({ success: true, branchName: created });
              expect(git(checkout, ['rev-parse', 'HEAD'])).toBe(main);
            } else {
              expect(homeList).toEqual(baselineHome);
              expect(infoList).toEqual(baselineInfo);
              const edit = {
                id: 'legacy-schedule',
                action: {
                  type: 'worktree_prompt',
                  workspaceId: FRESH_WS,
                  prompt: 'Later',
                  baseBranch: 'origin/release',
                },
              };
              await expect(
                invoke(IPC_CHANNELS.automationsUpdate, edit),
              ).resolves.toEqual({ ok: true });
              expect(received.at(-1)).toEqual([
                IPC_CHANNELS.automationsUpdate,
                edit,
              ]);
              await expect(
                invoke(IPC_CHANNELS.automationsUpdate, {
                  ...edit,
                  action: { ...edit.action, baseBranch: 'remote:release' },
                }),
              ).rejects.toThrow('Update both desktops');
              expect(received.at(-1)).toEqual([
                IPC_CHANNELS.automationsUpdate,
                edit,
              ]);
            }
          },
        );
      } finally {
        await refreshWorktreeDiffStats(FRESH_WS, WORKTREE);
        git(checkout, ['checkout', '-q', WORKTREE]);
        git(repo, ['tag', '-d', 'release']);
        git(repo, ['update-ref', '-d', 'refs/heads/origin/release']);
      }
    },
  );

  it('executes the remote base saved by a current controller after reloading the schedule', async () => {
    const service = new AutomationsService();
    const repo = repos[FRESH_WS];
    const local = git(repo, [
      'commit-tree',
      'main^{tree}',
      '-m',
      'Different local release',
    ]);
    const remote = git(repo, ['rev-parse', 'refs/remotes/origin/release']);
    expect(local).not.toBe(remote);
    git(repo, ['update-ref', 'refs/heads/release', local]);
    const send = jest
      .spyOn(chatService, 'sendWorktreeChatMessage')
      .mockResolvedValue({
        ok: true,
        chatId: 'scheduled-chat',
      });
    const request: AutomationCreateRequest = {
      name: 'Remote base scheduled task',
      enabled: false,
      schedule: {
        kind: 'one_time',
        runAt: '2090-01-01T10:00:00.000Z',
        timezone: 'local',
      },
      action: {
        type: 'worktree_prompt',
        purpose: 'scheduled_task',
        workspaceId: FRESH_WS,
        prompt: 'Run on release',
        model: 'gpt-5.4',
        baseBranch: 'remote:release',
      },
    };
    try {
      await withBranchPeers(
        true,
        true,
        async (channel, payload) => {
          expect(channel).toBe(IPC_CHANNELS.automationsCreate);
          expect(payload).toEqual(request);
          return service.create(request);
        },
        async (invoke, negotiated) => {
          expect(negotiated).toBe(true);
          await expect(
            invoke(IPC_CHANNELS.automationsCreate, request),
          ).resolves.toMatchObject({ ok: true });
        },
      );
      expect(readFileSync(getAutomationsFilePath(), 'utf8')).toContain(
        '"baseBranch": "remote:release"',
      );
      writeJson(join(workspaceDir(FRESH_WS), 'approvals.json'), {
        version: 1,
        rules: [],
      });
      const runner = new AutomationsService();
      runner.configure({
        getMainWindow: () => null,
        ensureAppAdvisorWindow: () =>
          Promise.reject(new Error('Unexpected window')),
        sendAppAdvisorWindowCommand: noop,
      });
      const { activities } = await runner.list();
      const activity = activities.find((item) => item.name === request.name);
      if (!activity) throw new Error('Saved activity missing');
      const result = await runner.runNow({ id: activity.id });
      if (!result.ok || result.run?.status !== 'success')
        throw new Error(JSON.stringify(result));
      expect(result.run.status).toBe('success');
      expect(send).toHaveBeenCalledTimes(1);
      const worktreeId = send.mock.calls[0]?.[0].worktreeId;
      if (!worktreeId) throw new Error('Scheduled worktree missing');
      expect(
        git(checkoutDirOf(FRESH_WS, worktreeId), ['rev-parse', 'HEAD']),
      ).toBe(remote);
    } finally {
      send.mockRestore();
      stopPolling();
      await settleDetachedWork();
      git(repo, ['update-ref', '-d', 'refs/heads/release']);
    }
  });
});

describe('paired controllers never reach the daemon Git route (CAN-4729)', () => {
  // Real caller derivation, as main wires it: the bridge window that replays
  // a paired controller's calls, and one tracked local window.
  const RENDERER_URL = 'file:///canopy/renderer/index.html';
  class FramedSender extends FakeSender {
    readonly mainFrame = {
      url: RENDERER_URL,
      detached: false,
      isDestroyed: (): boolean => false,
    };
    getURL(): string {
      return RENDERER_URL;
    }
  }
  const localWindow = new FramedSender(41);
  const bridgeSender = new FramedSender(42);
  const resolveCaller = (event: IpcMainInvokeEvent): CanopyCallerDescriptor =>
    deriveDesktopIpcCaller(event, {
      getAppWindows: () => [
        { isDestroyed: (): boolean => false, webContents: localWindow },
      ],
      packagedRendererUrls: [RENDERER_URL],
      resolveRemoteBridgeSender: (sender) =>
        sender === bridgeSender ? 'controller-device' : null,
    });
  const daemonContact = jest.fn(
    (): Promise<never> =>
      Promise.reject(new Error('The daemon was contacted.')),
  );
  const hostContext = jest.fn(() => Promise.resolve({ authorityId: 'daemon' }));
  const connections = jest.fn(() => ({
    get: (): Promise<{
      client: { signal: AbortSignal; query: typeof daemonContact };
    }> =>
      Promise.resolve({
        client: {
          signal: new AbortController().signal,
          manifest: branchListManifest,
          query: daemonContact,
        },
      }),
  }));
  const route = (): DaemonGitRoute =>
    createDaemonGitRoute({
      lifetime: createElectronDaemonCallerLifetime(),
      hostContext,
      connections,
      workspaceType: () => 'single-repo',
      resolveWorktreeTargetIds: (projectId, worktreeId) => ({
        projectId,
        worktreeId,
      }),
      platform: 'darwin',
      selectable: new Set(['git.branch.list']),
      execution: () => ({ childEnvironment: {} }),
    });
  const handlerFor = (
    channel: string,
  ): ((event: unknown, request: unknown) => Promise<unknown>) => {
    const handler = mockHandlers.get(channel);
    if (!handler) throw new Error(`${channel} was not registered`);
    return handler;
  };
  const REQUESTS = [
    [
      IPC_CHANNELS.worktreeListBranches,
      { projectId: FRESH_WS, worktreeId: WORKTREE },
    ],
    [IPC_CHANNELS.homeListBranchTargets, { workspaceId: FRESH_WS }],
  ] as const;
  // What each kind's channel list lets through to the bridge.
  const ALLOWED: Record<DeviceKind, readonly string[]> = {
    desktop: [
      IPC_CHANNELS.worktreeListBranches,
      IPC_CHANNELS.homeListBranchTargets,
    ],
    mobile: [IPC_CHANNELS.homeListBranchTargets],
    browser: [IPC_CHANNELS.homeListBranchTargets],
    // Hosted agents list branch targets for task_create_ref_list (CAN-7445),
    // still through the bridge, never the daemon Git route.
    hosted: [IPC_CHANNELS.homeListBranchTargets],
  };

  beforeEach(async () => {
    await runtime?.shutdown();
    registerHandlers(route, false, resolveCaller);
    jest.clearAllMocks();
  });

  afterAll(async () => {
    await runtime?.shutdown();
    registerHandlers();
  });

  it('contacts the daemon for the tracked local window (positive control)', async () => {
    await handlerFor(IPC_CHANNELS.worktreeListBranches)(
      { sender: localWindow, senderFrame: localWindow.mainFrame },
      { projectId: FRESH_WS, worktreeId: WORKTREE },
    ).catch(() => undefined);
    expect(daemonContact).toHaveBeenCalledTimes(1);
  });

  it.each(['desktop', 'mobile', 'browser', 'hosted'] as const)(
    'keeps a real %s controller session off the daemon',
    async (kind) => {
      const hub = new InMemoryRelayHub();
      const controllerDevice = createTestDevice(hub, 'Controller');
      const hostDevice = createTestDevice(hub, 'Host');
      const { initiator, responder } = await openControlSession(
        controllerDevice,
        hostDevice,
      );
      const bridged: string[] = [];
      const host = new RemoteHostSession({
        session: responder,
        kind,
        attributedDeviceId: 'controller-device',
        createBridge: (): Promise<hostBridge.HostBridge> =>
          Promise.resolve({
            window: null,
            getChatInterest: (): undefined => undefined,
            invoke: (channel, [request]): Promise<unknown> => {
              bridged.push(channel);
              return handlerFor(channel)(
                { sender: bridgeSender, senderFrame: bridgeSender.mainFrame },
                request,
              );
            },
            post: noop,
            onPush: () => noop,
            onClosed: () => noop,
            destroy: noop,
          }),
        mainWindowPushes: { subscribe: (): (() => void) => noop },
        uploads: new RemoteUploadStore(join(dir, 'controller-kind-uploads')),
        readFile: (): Promise<never> =>
          Promise.reject(new Error('Unexpected file read')),
        disposition: (): 'tunnel' => 'tunnel',
        isAuthorized: (): boolean => true,
        version: PEER_VERSION,
        hello: (): typeof PEER_HELLO => PEER_HELLO,
        onClose: noop,
      });
      const controller = new RpcPeer(initiator, {
        onRequest: (): Promise<never> =>
          Promise.reject(new Error('Unexpected host request')),
        onEvent: noop,
      });
      try {
        await controller.request(REMOTE_METHODS.hello, {
          version: PEER_VERSION,
        });
        for (const [channel, request] of REQUESTS) {
          const outcome = controller.request(REMOTE_METHODS.invoke, {
            channel,
            args: [request],
          });
          if (ALLOWED[kind].includes(channel))
            await expect(outcome).resolves.toBeDefined();
          else await expect(outcome).rejects.toBeDefined();
        }
        expect(bridged).toEqual(ALLOWED[kind]);
        expect(hostContext).not.toHaveBeenCalled();
        expect(connections).not.toHaveBeenCalled();
        expect(daemonContact).not.toHaveBeenCalled();
      } finally {
        controller.close('closed');
        host.rpc.close('closed');
        for (const device of [controllerDevice, hostDevice]) {
          device.manager.dispose();
          device.endpoint.stop();
        }
      }
    },
  );
});

test('CAN-6803 desktop fact dispatcher matches the retained publication read', async () => {
  registerHandlers();
  if (!runtime) throw new Error('Desktop runtime missing');
  const caller: CanopyCallerDescriptor = {
    ...desktopCaller,
    grants: [...desktopCaller.grants, 'worker.git.read'],
  };
  const path = worktreeDir(OFFLINE_WS, WORKTREE);
  await expect(
    runtime.query(
      'worker.git.branch.publication.get',
      { scope: { workspaceId: OFFLINE_WS, worktreeId: WORKTREE } },
      { caller },
    ),
  ).resolves.toEqual({
    published: await gitHelpers.readBranchPublication(path),
  });
  const head = git(path, ['rev-parse', 'HEAD']);
  const base = git(path, ['merge-base', 'HEAD', head]);
  await expect(
    runtime.query(
      'worker.git.mergeBase.get',
      {
        scope: { workspaceId: OFFLINE_WS, worktreeId: WORKTREE },
        candidates: ['refs/heads/missing-review-base', head],
      },
      { caller },
    ),
  ).resolves.toEqual({ selectedRef: head, mergeBaseSha: base });
});

test('CAN-6803 desktop merge base keeps a selected ref with an unborn HEAD', async () => {
  registerHandlers();
  if (!runtime) throw new Error('Desktop runtime missing');
  const path = worktreeDir(OFFLINE_WS, WORKTREE);
  const head = git(path, ['symbolic-ref', 'HEAD']);
  try {
    git(path, ['symbolic-ref', 'HEAD', 'refs/heads/review-unborn']);
    await expect(
      runtime.query(
        'worker.git.mergeBase.get',
        {
          scope: { workspaceId: OFFLINE_WS, worktreeId: WORKTREE },
          candidates: [head],
        },
        {
          caller: {
            ...desktopCaller,
            grants: [...desktopCaller.grants, 'worker.git.read'],
          },
        },
      ),
    ).resolves.toEqual({ selectedRef: head, mergeBaseSha: null });
  } finally {
    git(path, ['symbolic-ref', 'HEAD', head]);
  }
});

test('CAN-6803 desktop publication reads an unborn branch from its origin ref', async () => {
  registerHandlers();
  if (!runtime) throw new Error('Desktop runtime missing');
  const caller: CanopyCallerDescriptor = {
    ...desktopCaller,
    grants: [...desktopCaller.grants, 'worker.git.read'],
  };
  const path = worktreeDir(OFFLINE_WS, WORKTREE);
  const head = git(path, ['symbolic-ref', 'HEAD']);
  const commitSha = git(path, ['rev-parse', 'HEAD']);
  const remote = 'refs/remotes/origin/review-unborn-publication';
  const scope = { workspaceId: OFFLINE_WS, worktreeId: WORKTREE };
  try {
    git(path, ['symbolic-ref', 'HEAD', 'refs/heads/review-unborn-publication']);
    await expect(
      runtime.query('worker.git.branch.publication.get', { scope }, { caller }),
    ).resolves.toEqual({ published: false });
    git(path, ['update-ref', remote, commitSha]);
    await expect(
      runtime.query('worker.git.branch.publication.get', { scope }, { caller }),
    ).resolves.toEqual({ published: true });
  } finally {
    git(path, ['symbolic-ref', 'HEAD', head]);
    git(path, ['update-ref', '-d', remote]);
  }
});

test('CAN-6803 desktop facts read a plain member folder inside the worktree checkout, as the diff reads do', async () => {
  registerHandlers();
  if (!runtime) throw new Error('Desktop runtime missing');
  const caller: CanopyCallerDescriptor = {
    ...desktopCaller,
    grants: [...desktopCaller.grants, 'worker.git.read'],
  };
  const home = worktreeDir(MULTI_WS, WORKTREE);
  const member = join(home, 'repos', 'plain-member');
  mkdirSync(member, { recursive: true });
  try {
    await expect(
      runtime.query(
        'worker.git.mergeBase.get',
        {
          scope: {
            workspaceId: MULTI_WS,
            worktreeId: WORKTREE,
            repoId: 'plain-member',
          },
          candidates: [`refs/heads/${WORKTREE}`],
        },
        { caller },
      ),
    ).resolves.toEqual({
      selectedRef: `refs/heads/${WORKTREE}`,
      mergeBaseSha: git(home, ['rev-parse', 'HEAD']),
    });
  } finally {
    rmSync(member, { recursive: true, force: true });
  }
});

describe('CAN-9905 Git executable status route', () => {
  const caller: CanopyCallerDescriptor = {
    principalId: 'local-desktop-user',
    clientInstanceId: 'electron-web-contents:1',
    authorityId: 'local-desktop',
    interfaceKind: 'desktop',
    grants: [],
  };
  const APP_VERSION = '1.2.0';
  const thisBuild = {
    runtimeId: 'runtime',
    daemonEpoch: 'epoch-1',
    buildVersion: APP_VERSION,
  };
  const olderBuild = { ...thisBuild, buildVersion: '1.1.0' };
  const settle = (): Promise<void> =>
    new Promise((resolve) => setImmediate(resolve));
  const lifetime = createElectronDaemonCallerLifetime();
  const routes: DaemonGitRoute[] = [];
  // Each test's runtime is shut down after the block, so a later block never
  // finds one of them still accepting requests.
  const runtimes: DesktopCanopyDispatcher[] = [];
  const testRuntime = (): DesktopCanopyDispatcher => {
    const created = createDesktopRuntime();
    runtimes.push(created);
    return created;
  };
  afterAll(async () => {
    routes.splice(0).forEach((route) => route.dispose());
    lifetime.disposeAll();
    await Promise.all(runtimes.splice(0).map((created) => created.shutdown()));
  });

  const daemonAnswer: WorkerGitExecutableGetResult = {
    platform: 'darwin',
    required: true,
    ready: true,
    version: 'git version 2.47.1',
    source: 'cache',
    wingetAvailable: false,
    checkedAt: '2026-12-11T16:30:00.000Z',
    issue: null,
    path: '/opt/homebrew/bin/git',
    message: null,
  };
  const inProcess = { inProcess: true } as const;

  function executableRoute(
    options: {
      readonly platform?: ReadRoutePlatform;
      readonly answer?: () => Promise<unknown>;
      readonly identity?: DaemonGitQueryClient['identity'];
    } = {},
  ): {
    readonly route: DaemonGitRoute;
    readonly query: jest.Mock;
    readonly get: jest.Mock;
    readonly record: jest.Mock;
  } {
    const connection = new AbortController();
    const query = jest.fn(
      options.answer ?? ((): Promise<unknown> => Promise.resolve(daemonAnswer)),
    );
    const get = jest.fn(() =>
      Promise.resolve({
        client: {
          signal: connection.signal,
          query,
          ...(options.identity && { identity: options.identity }),
        } satisfies DaemonGitQueryClient,
      }),
    );
    const record = jest.fn();
    const route = createReachableDaemonGitRoute({
      inputs: {
        repositoryPath: () => Promise.resolve(null),
        hostContext: () => Promise.resolve({ authorityId: 'authority' }),
        connections: () => ({ get }),
      },
      reachability: { isLatched: () => false, noteFallback: jest.fn() },
      createRoute: (inputs): DaemonGitRoute =>
        createDaemonGitRoute({
          lifetime,
          platform: options.platform ?? 'darwin',
          workspaceType: () => 'single-repo',
          resolveWorktreeTargetIds: (projectId, worktreeId) => ({
            projectId,
            worktreeId,
          }),
          ...inputs,
        }),
      record,
      appVersion: APP_VERSION,
    });
    routes.push(route);
    return { route, query, get, record };
  }

  it.each<ReadRoutePlatform>(['darwin', 'linux', 'win32'])(
    'sends a local window status to the daemon at revision 2 on %s, with no execution environment',
    async (platform) => {
      const f = executableRoute({ platform });
      const direct = jest.fn(() => Promise.resolve(inProcess));
      await expect(
        f.route.executable(
          { recheck: true },
          { caller },
          { sender: new FakeSender(1) },
          direct,
        ),
      ).resolves.toEqual(daemonAnswer);
      expect(direct).not.toHaveBeenCalled();
      expect(f.query).toHaveBeenCalledTimes(1);
      const [name, params, queryOptions] = f.query.mock.calls[0] as [
        string,
        unknown,
        Record<string, unknown>,
      ];
      expect(name).toBe('worker.git.executable.get');
      expect(params).toEqual({
        scope: { authorityId: 'authority' },
        recheck: true,
        revision: WORKER_GIT_EXECUTABLE_SCHEMA_REVISION,
      });
      // Selection keeps the daemon's own environment: no `_execution`.
      expect(Object.keys(queryOptions).sort()).toEqual(['metadata', 'signal']);
      await settle();
      expect(f.record.mock.calls).toEqual([['served']]);
    },
  );

  it('keeps a remote bridge caller in process without contacting the daemon', async () => {
    const f = executableRoute();
    const direct = jest.fn(() => Promise.resolve(inProcess));
    await expect(
      f.route.executable(
        { recheck: false },
        { caller: { ...caller, clientInstanceId: 'remote-bridge:1' } },
        { sender: new FakeSender(1) },
        direct,
      ),
    ).resolves.toBe(inProcess);
    expect(f.get).not.toHaveBeenCalled();
  });

  it("checks in process while an earlier build's daemon refuses revision 2, and stops asking it", async () => {
    const f = executableRoute({
      identity: olderBuild,
      answer: () =>
        Promise.reject(
          new CanopyOperationError({
            kind: 'invalid_argument',
            message: 'Unknown property: revision.',
            retry: { kind: 'never' },
          }),
        ),
    });
    const direct = jest.fn(() => Promise.resolve(inProcess));
    const run = (): Promise<unknown> =>
      f.route.executable(
        { recheck: false },
        { caller },
        { sender: new FakeSender(1) },
        direct,
      );
    await expect(run()).resolves.toBe(inProcess);
    await expect(run()).resolves.toBe(inProcess);
    expect(f.query).toHaveBeenCalledTimes(1);
    await settle();
    expect(f.record.mock.calls).toEqual([['version_skew'], ['version_skew']]);
  });

  it('refuses a revision 1 answer and keeps a detection failure typed, without an in-process retry', async () => {
    const revisionOne: Record<string, unknown> = { ...daemonAnswer };
    delete revisionOne.path;
    delete revisionOne.message;
    for (const [answer, expected] of [
      [
        (): Promise<unknown> => Promise.resolve(revisionOne),
        { kind: 'internal' },
      ],
      [
        (): Promise<unknown> =>
          Promise.reject(
            new CanopyOperationError({
              kind: 'internal',
              code: 'worker.git.executable.detectionFailed',
              message: 'Git executable detection failed.',
              retry: { kind: 'never' },
            }),
          ),
        { kind: 'internal', code: 'worker.git.executable.detectionFailed' },
      ],
    ] as const) {
      const f = executableRoute({ identity: thisBuild, answer });
      const direct = jest.fn(() => Promise.resolve(inProcess));
      const error: unknown = await f.route
        .executable(
          { recheck: false },
          { caller },
          { sender: new FakeSender(1) },
          direct,
        )
        .catch((caught: unknown) => caught);
      expect(error).toBeInstanceOf(CanopyOperationError);
      expect(error).toMatchObject({ payload: expected });
      expect(direct).not.toHaveBeenCalled();
    }
  });

  it('answers git-executable:status in the legacy shape from a routed answer', async () => {
    const published = process.env.CANOPY_GIT_EXECUTABLE;
    process.env.CANOPY_GIT_EXECUTABLE = '/usr/bin/git';
    try {
      const notReady: WorkerGitExecutableGetResult = {
        ...daemonAnswer,
        ready: false,
        version: null,
        source: 'not-found',
        issue: 'not-found',
        path: null,
        message: 'Git was not found. Install Git, then recheck.',
      };
      const f = executableRoute({ answer: () => Promise.resolve(notReady) });
      await expect(
        getGitExecutableStatus(
          testRuntime(),
          caller,
          { recheck: true },
          { route: f.route, sender: new FakeSender(1) },
        ),
      ).resolves.toEqual({
        platform: process.platform,
        required: true,
        ready: false,
        path: null,
        version: null,
        source: 'not-found',
        wingetAvailable: false,
        checkedAt: '2026-12-11T16:30:00.000Z',
        error: 'Git was not found. Install Git, then recheck.',
      });
      expect(f.query).toHaveBeenCalledWith(
        'worker.git.executable.get',
        {
          scope: { authorityId: 'authority' },
          recheck: true,
          revision: WORKER_GIT_EXECUTABLE_SCHEMA_REVISION,
        },
        expect.any(Object),
      );
      // A ready answer carries its path and no error.
      expect(legacyGitExecutableStatus(daemonAnswer)).toEqual({
        platform: process.platform,
        required: true,
        ready: true,
        path: '/opt/homebrew/bin/git',
        version: 'git version 2.47.1',
        source: 'cache',
        wingetAvailable: false,
        checkedAt: '2026-12-11T16:30:00.000Z',
      });
      // The recheck started main's own detection; let it settle first.
      await detectGitExecutableShared();
    } finally {
      if (published === undefined) delete process.env.CANOPY_GIT_EXECUTABLE;
      else process.env.CANOPY_GIT_EXECUTABLE = published;
    }
  });

  it('serves git-executable:status and :redetect from the daemon through the registered handlers', async () => {
    const published = process.env.CANOPY_GIT_EXECUTABLE;
    process.env.CANOPY_GIT_EXECUTABLE = '/usr/bin/git';
    try {
      const f = executableRoute();
      registerGitExecutableHandlers(() => null, {
        dispatcher: testRuntime(),
        resolveCaller: () => caller,
        daemonGitRoute: () => f.route,
      });
      for (const [channel, recheck] of [
        [IPC_CHANNELS.gitExecutableStatus, false],
        [IPC_CHANNELS.gitExecutableRedetect, true],
      ] as const) {
        const handler = mockHandlers.get(channel);
        if (!handler) throw new Error(`Missing ${channel} handler.`);
        await expect(
          handler({ sender: new FakeSender(1) }, undefined),
        ).resolves.toEqual({
          platform: process.platform,
          required: true,
          ready: true,
          path: '/opt/homebrew/bin/git',
          version: 'git version 2.47.1',
          source: 'cache',
          wingetAvailable: false,
          checkedAt: '2026-12-11T16:30:00.000Z',
        });
        expect(f.query).toHaveBeenLastCalledWith(
          'worker.git.executable.get',
          {
            scope: { authorityId: 'authority' },
            recheck,
            revision: WORKER_GIT_EXECUTABLE_SCHEMA_REVISION,
          },
          expect.anything(),
        );
      }
      // The recheck started main's own detection; let it settle first.
      await detectGitExecutableShared();
    } finally {
      if (published === undefined) delete process.env.CANOPY_GIT_EXECUTABLE;
      else process.env.CANOPY_GIT_EXECUTABLE = published;
    }
  });

  it("runs main's detection beside a routed answer once: for a recheck or an unpublished status, never beside a running one", async () => {
    const published = process.env.CANOPY_GIT_EXECUTABLE;
    try {
      // A status leaves an already published Git alone.
      process.env.CANOPY_GIT_EXECUTABLE = '/usr/bin/git';
      expect(ensureGitExecutablePublished({ force: false })).toBeUndefined();
      // With none published, a status starts one detection, and a status
      // arriving while it runs joins it. A recheck replaces it on Linux and
      // Windows, as Redetect did in process, and joins it on macOS.
      delete process.env.CANOPY_GIT_EXECUTABLE;
      const first = ensureGitExecutablePublished({ force: false });
      expect(first).toBeDefined();
      expect(ensureGitExecutablePublished({ force: false })).toBeUndefined();
      const replacing = ensureGitExecutablePublished({ force: true });
      expect(replacing === undefined).toBe(process.platform === 'darwin');
      await first;
      const detection = await (replacing ?? first);
      // It applied main's effects: the Git it selected is published.
      expect(process.env.CANOPY_GIT_EXECUTABLE ?? null).toBe(
        detection?.status.ready ? detection.status.path : null,
      );
      // A recheck refreshes main even though a Git is published.
      const recheck = ensureGitExecutablePublished({ force: true });
      expect(recheck).toBeDefined();
      await recheck;
    } finally {
      if (published === undefined) delete process.env.CANOPY_GIT_EXECUTABLE;
      else process.env.CANOPY_GIT_EXECUTABLE = published;
    }
  });

  it('adds the path and message only for revision 2, bounded', async () => {
    let observation: WorkerGitExecutableObservation = {
      status: {
        platform: 'linux',
        required: true,
        ready: false,
        version: null,
        source: 'not-found',
        wingetAvailable: false,
        checkedAt: '2026-12-11T16:30:00.000Z',
        path: null,
        error:
          'Git was not found on the login PATH or at /usr/bin/git. Install Git with your package manager, then recheck.',
      },
      issue: 'not-found',
    };
    const host = {
      authorityId: 'authority',
      detect: (): Promise<WorkerGitExecutableObservation> =>
        Promise.resolve(observation),
    };
    const handler = createWorkerGitExecutableHandlers(host, {
      executableRevision: WORKER_GIT_EXECUTABLE_SCHEMA_REVISION,
    })['worker.git.executable.get'];
    const context = {
      requestId: '1',
      caller,
      metadata: {},
      signal: new AbortController().signal,
    };
    const ask = (revision?: 2): Promise<unknown> =>
      Promise.resolve(
        handler(
          {
            scope: {},
            recheck: false,
            ...(revision === undefined ? {} : { revision }),
          },
          context,
        ),
      );
    const revisionOne = await ask();
    expect(revisionOne).not.toHaveProperty('path');
    expect(revisionOne).not.toHaveProperty('message');
    await expect(ask(2)).resolves.toMatchObject({
      ready: false,
      issue: 'not-found',
      path: null,
      message:
        'Git was not found on the login PATH or at /usr/bin/git. Install Git with your package manager, then recheck.',
    });
    observation = {
      status: {
        ...observation.status,
        ready: true,
        version: 'git version 2.47.1',
        source: 'login-path',
        path: '/usr/local/bin/git',
        error: 'stale',
      },
      issue: null,
    };
    await expect(ask(2)).resolves.toMatchObject({
      ready: true,
      issue: null,
      path: '/usr/local/bin/git',
      message: null,
    });
    observation = {
      status: { ...observation.status, path: `/${'a'.repeat(5000)}` },
      issue: null,
    };
    await expect(ask(2)).resolves.toMatchObject({ path: null });
    // A runtime that does not advertise revision 2 (the desktop's in-process
    // one) refuses it before detecting, so no path leaves it.
    const detect = jest.fn(host.detect);
    const unserved = createWorkerGitExecutableHandlers({ ...host, detect })[
      'worker.git.executable.get'
    ];
    await expect(
      Promise.resolve(
        unserved({ scope: {}, recheck: false, revision: 2 }, context),
      ),
    ).rejects.toMatchObject({
      payload: {
        kind: 'capability_unavailable',
        details: { unsupported: ['revision'], reason: 'unserved' },
      },
    });
    expect(detect).not.toHaveBeenCalled();
  });
});

// CAN-9912: Settings' Browse for Git. The shell shows the file dialog; the
// daemon validates and saves the choice on main's existing core.config.update
// session; main adopts the saved path for its own spawns. No fallback: an
// outage, or a daemon that doesn't serve the operation, refuses typed and
// main neither validates nor saves anything.
describe('CAN-9912 Browse for Git on the daemon', () => {
  const chosen =
    process.platform === 'win32'
      ? 'C:\\Program Files\\Git\\cmd\\git.exe'
      : '/opt/chosen/bin/git';
  const saved = {
    path: chosen,
    version: 'git version 2.47.1',
    source: 'browse',
  } as const;
  const unavailable = (): CanopyOperationError =>
    new CanopyOperationError({
      kind: 'unavailable',
      code: 'core.config.gitExecutable.unavailable',
      message: 'down',
      retry: { kind: 'same_request' },
    });

  function selectSession(
    options: {
      readonly serves?: boolean;
      readonly answer?: () => Promise<unknown>;
    } = {},
  ): {
    readonly client: DaemonConfigUpdateClient;
    readonly instruction: jest.Mock<
      Promise<unknown>,
      [string, unknown, unknown?]
    >;
  } {
    const instruction = jest.fn<Promise<unknown>, [string, unknown, unknown?]>(
      () => (options.answer ? options.answer() : Promise.resolve(saved)),
    );
    const client = {
      instruction,
      manifest: { has: () => options.serves ?? true },
      signal: new AbortController().signal,
    } as unknown as DaemonConfigUpdateClient;
    return { client, instruction };
  }

  it('sends the chosen file on the config-update session and returns what the daemon saved', async () => {
    const { client, instruction } = selectSession();
    const session = jest.fn(() => Promise.resolve(client));
    const select = createDaemonGitExecutableSelectRoute({
      session,
      unreachableReason: () => null,
    });
    await expect(select(chosen)).resolves.toEqual(saved);
    expect(instruction).toHaveBeenCalledTimes(1);
    expect(instruction.mock.calls[0]?.[0]).toBe(
      'core.config.gitExecutable.select',
    );
    expect(instruction.mock.calls[0]?.[1]).toEqual({ candidate: chosen });
  });

  it('fails closed, typed, with no daemon, an unreachable one, or one that serves no Browse', async () => {
    const latched = createDaemonGitExecutableSelectRoute({
      reachable: () => false,
      session: () => Promise.reject(new Error('never asked')),
      unreachableReason: () => null,
    });
    await expect(latched(chosen)).rejects.toMatchObject({
      payload: {
        kind: 'unavailable',
        code: 'core.config.gitExecutable.daemonUnavailable',
        details: { reason: 'latched', effects: 'none' },
      },
    });
    const unreachable = createDaemonGitExecutableSelectRoute({
      session: () => Promise.reject(new Error('connect_timeout')),
      unreachableReason: () => 'connect_timeout',
    });
    await expect(unreachable(chosen)).rejects.toMatchObject({
      payload: { kind: 'unavailable' },
    });
    const { client, instruction } = selectSession({ serves: false });
    const anotherBuild = createDaemonGitExecutableSelectRoute({
      session: () => Promise.resolve(client),
      unreachableReason: () => null,
    });
    await expect(anotherBuild(chosen)).rejects.toMatchObject({
      payload: { kind: 'unavailable' },
    });
    expect(instruction).not.toHaveBeenCalled();
  });

  it("keeps the daemon's typed refusal of the file", async () => {
    // The daemon's own reply, as the client marks it.
    const refusal = markCanopyAnswer(
      new CanopyClientError({
        kind: 'invalid_argument',
        code: 'core.config.gitExecutable.rejected',
        message: 'The selected Git executable does not exist.',
        details: { reason: 'missing' },
        retry: { kind: 'never' },
      }),
    );
    const { client } = selectSession({
      answer: () => Promise.reject(refusal),
    });
    const select = createDaemonGitExecutableSelectRoute({
      session: () => Promise.resolve(client),
      unreachableReason: () => null,
    });
    await expect(select(chosen)).rejects.toMatchObject({
      payload: {
        kind: 'invalid_argument',
        code: 'core.config.gitExecutable.rejected',
      },
    });
  });

  describe('git-executable:browse', () => {
    let published: string | undefined;
    let dialogSpy: jest.SpyInstance;
    beforeEach(() => {
      published = process.env.CANOPY_GIT_EXECUTABLE;
      process.env.CANOPY_GIT_EXECUTABLE = '/usr/bin/git-before';
      dialogSpy = jest
        .spyOn(electronDialog, 'showOpenDialog')
        .mockResolvedValue({ canceled: false, filePaths: [chosen] });
    });
    afterEach(() => {
      dialogSpy.mockRestore();
      resetGitExecutableAdoptionForTests();
      if (published === undefined) delete process.env.CANOPY_GIT_EXECUTABLE;
      else process.env.CANOPY_GIT_EXECUTABLE = published;
    });

    function browseWith(
      selectGitExecutable: DaemonGitExecutableSelect,
    ): () => Promise<unknown> {
      registerGitExecutableHandlers(() => null, {
        dispatcher: {} as DesktopCanopyDispatcher,
        resolveCaller: () => {
          throw new Error('Browse needs no caller.');
        },
        selectGitExecutable,
      });
      const handler = mockHandlers.get(IPC_CHANNELS.gitExecutableBrowse);
      if (!handler) throw new Error('Missing browse handler.');
      return () => handler({ sender: new FakeSender(1) }, undefined);
    }

    it("saves through the daemon and adopts the daemon's path for main's spawns", async () => {
      const select = jest.fn(() => Promise.resolve(saved));
      await expect(browseWith(select)()).resolves.toMatchObject({
        ready: true,
        path: chosen,
        version: 'git version 2.47.1',
        source: 'browse',
      });
      expect(select).toHaveBeenCalledWith(chosen);
      expect(process.env.CANOPY_GIT_EXECUTABLE).toBe(chosen);
    });

    it("shows the daemon's refusal of the file and keeps main's Git", async () => {
      const select = jest.fn(() =>
        Promise.reject(
          new CanopyOperationError({
            kind: 'invalid_argument',
            code: 'core.config.gitExecutable.rejected',
            message: 'The selected Git executable does not exist.',
            retry: { kind: 'never' },
          }),
        ),
      );
      await expect(browseWith(select)()).resolves.toMatchObject({
        ready: false,
        path: null,
        source: 'not-found',
        error: 'The selected Git executable does not exist.',
      });
      expect(process.env.CANOPY_GIT_EXECUTABLE).toBe('/usr/bin/git-before');
    });

    it('rejects typed on an outage, with no in-process validation or save', async () => {
      const outage = unavailable();
      const select = jest.fn(() => Promise.reject(outage));
      await expect(browseWith(select)()).rejects.toBe(outage);
      expect(process.env.CANOPY_GIT_EXECUTABLE).toBe('/usr/bin/git-before');
    });

    // Review Run 1: main's preference view lags the daemon's save until the
    // foreign commit is re-read. Main's next spawn must still use the browsed
    // Git, never re-detect the stale saved one, and main writes nothing.
    (process.platform === 'win32' ? it.skip.each : it.each)([
      'darwin',
      'linux',
    ] as const)(
      "spawns the browsed Git on %s while main's preferences still show the old one",
      async (os) => {
        const root = realpathSync(
          mkdtempSync(join(tmpdir(), 'can9912-browse-')),
        );
        const fakeGit = (name: string): string => {
          mkdirSync(join(root, name, 'bin'), { recursive: true });
          const file = join(root, name, 'bin', 'git');
          writeFileSync(file, "#!/bin/sh\necho 'git version 2.47.1'\n");
          chmodSync(file, 0o755);
          return file;
        };
        const oldGit = fakeGit('old');
        const newGit = fakeGit('new');
        const readPreferences = preferencesStore.readPreferencesFile;
        const spies = [
          jest
            .spyOn(corePlatform, 'hostPlatformOperatingSystem')
            .mockReturnValue(os),
          jest
            .spyOn(preferencesStore, 'readPreferencesFile')
            .mockImplementation(async () => ({
              ...(await readPreferences()),
              gitExecutablePath: oldGit,
            })),
        ];
        const writes = jest.spyOn(preferencesStore, 'updatePreferencesFile');
        try {
          process.env.CANOPY_GIT_EXECUTABLE = oldGit;
          const select = jest.fn(() =>
            Promise.resolve({ ...saved, path: newGit }),
          );
          await expect(browseWith(select)()).resolves.toMatchObject({
            ready: true,
            path: newGit,
          });
          await expect(getResolvedGitExecutableForSpawn()).resolves.toBe(
            newGit,
          );
          await expect(getResolvedGitExecutableForSpawn()).resolves.toBe(
            newGit,
          );
          expect(process.env.CANOPY_GIT_EXECUTABLE).toBe(newGit);
          expect(writes).not.toHaveBeenCalled();
        } finally {
          writes.mockRestore();
          spies.forEach((spy) => spy.mockRestore());
          rmSync(root, { recursive: true, force: true });
        }
      },
    );

    // What the renderer decodes from Browse's real IPC rejection.
    async function present(
      select: DaemonGitExecutableSelect,
    ): Promise<unknown> {
      const { toIpcRejection } = await import('../ipc/app-error-rejection');
      const { decodeIpcAppError, formatIpcLegacyError } =
        await import('@canopy/protocol/app-errors/ipc-rejection');
      let thrown: unknown;
      try {
        await browseWith(select)();
      } catch (error) {
        thrown = error;
      }
      const channel = IPC_CHANNELS.gitExecutableBrowse;
      const rejection = toIpcRejection(channel, thrown);
      const decoded = decodeIpcAppError(
        formatIpcLegacyError(
          channel,
          `${rejection.name}: ${rejection.message}`,
        ),
      );
      const code: unknown = Reflect.get(Object(decoded?.appError), 'code');
      return { code, operationFailure: decoded?.operationFailure };
    }
    const route = (
      options: Partial<
        Parameters<typeof createDaemonGitExecutableSelectRoute>[0]
      >,
    ): DaemonGitExecutableSelect =>
      createDaemonGitExecutableSelectRoute({
        session: () => Promise.resolve(selectSession().client),
        unreachableReason: () => null,
        ...options,
      });
    const refusedBeforeSend = {
      code: 'external.background_service_unavailable',
      operationFailure: {
        status: 'unavailable',
        code: 'core.config.gitExecutable.daemonUnavailable',
        retry: { kind: 'same_request' },
        effects: 'none',
      },
    };

    // Review Run 1: a daemon outage is a recoverable service failure, never
    // an application defect. Asserted through the real IPC rejection the
    // renderer decodes; only a genuine bug keeps app.unexpected.
    it('presents daemon outages as background service unavailable through the IPC rejection, never app.unexpected', async () => {
      // Latched (down or restarting): refused before any session.
      expect(await present(route({ reachable: () => false }))).toEqual(
        refusedBeforeSend,
      );
      // Connection refused or reset while attaching.
      const refusedDial = Object.assign(new Error('ECONNREFUSED'), {
        code: 'ECONNREFUSED',
      });
      expect(
        await present(
          route({
            session: () => Promise.reject(refusedDial),
            unreachableReason: (error) =>
              error === refusedDial ? 'connect_timeout' : null,
          }),
        ),
      ).toEqual(refusedBeforeSend);
      // Connection reset after the send: the save may have happened.
      const dropped = new AbortController();
      const lost = selectSession({
        answer: () => {
          dropped.abort();
          return Promise.reject(new CanopyOutcomeUnknownError());
        },
      });
      Object.assign(lost.client, { signal: dropped.signal });
      expect(
        await present(route({ session: () => Promise.resolve(lost.client) })),
      ).toEqual({
        code: 'external.background_service_unavailable',
        operationFailure: {
          status: 'unavailable',
          code: 'core.config.gitExecutable.daemonOutcomeUnknown',
          retry: { kind: 'same_request' },
          effects: 'unknown',
        },
      });
      // A real bug stays unexpected.
      const broken = selectSession({
        answer: () => Promise.reject(new TypeError('boom')),
      });
      expect(
        await present(route({ session: () => Promise.resolve(broken.client) })),
      ).toMatchObject({ code: 'app.unexpected' });
    });

    // Review Run 2 (3): a definite refusal is never an unknown outcome or a
    // defect. The connection's own refusals (a hold while attaching, or the
    // outbound guard before the call) sent nothing; a refusal the daemon
    // answered stays its typed self even when the session ended right after.
    it('keeps definite refusals typed: unsent ones as daemonUnavailable, received ones as themselves', async () => {
      const { electronDaemonRefusal } =
        await import('../canopy-runtime/electron-daemon-connection');
      // The connection service refused to attach (a hold or backoff).
      expect(
        await present(
          route({ session: () => Promise.reject(electronDaemonRefusal()) }),
        ),
      ).toEqual(refusedBeforeSend);
      // The outbound guard refused the call before calling the transport.
      const guarded = selectSession({
        answer: () => Promise.reject(electronDaemonRefusal()),
      });
      expect(
        await present(
          route({ session: () => Promise.resolve(guarded.client) }),
        ),
      ).toEqual(refusedBeforeSend);
      // Received answers while the session closed right after them.
      const received = (
        error: CanopyClientError,
      ): DaemonGitExecutableSelect => {
        const ended = new AbortController();
        const session = selectSession({
          answer: () => {
            ended.abort();
            return Promise.reject(markCanopyAnswer(error));
          },
        });
        Object.assign(session.client, { signal: ended.signal });
        return route({ session: () => Promise.resolve(session.client) });
      };
      // The daemon's refusal of the file is still the not-ready status.
      await expect(
        browseWith(
          received(
            new CanopyClientError({
              kind: 'invalid_argument',
              code: 'core.config.gitExecutable.rejected',
              message: 'The selected Git executable does not exist.',
              details: { reason: 'missing' },
              retry: { kind: 'never' },
            }),
          ),
        )(),
      ).resolves.toMatchObject({
        ready: false,
        error: 'The selected Git executable does not exist.',
      });
      // The daemon's preference write latch: nothing saved, retry later.
      expect(
        await present(
          received(
            new CanopyClientError({
              kind: 'unavailable',
              code: 'core.config.gitExecutable.unavailable',
              message: "Preferences can't be saved right now.",
              details: {
                reason: 'config-document-writes-held',
                effects: 'none',
              },
              retry: { kind: 'same_request' },
            }),
          ),
        ),
      ).toEqual({
        code: 'external.service_unavailable',
        operationFailure: {
          status: 'unavailable',
          code: 'core.config.gitExecutable.unavailable',
          retry: { kind: 'same_request' },
          effects: 'none',
        },
      });
      // A daemon defect is still a defect, not a possibly saved Browse.
      expect(
        await present(
          received(
            new CanopyClientError({
              kind: 'internal',
              message: 'Internal error.',
              retry: { kind: 'never' },
            }),
          ),
        ),
      ).toMatchObject({
        code: 'app.unexpected',
        operationFailure: { status: 'internal' },
      });
      expect(guarded.instruction).toHaveBeenCalledTimes(1);
    });

    // Review Run 3 (2): whether Browse was sent, answered or cut off is the
    // client's to say, never the error's kind. Through a real client on a
    // framed connection: a session closed before the send sent nothing; a
    // call the transport ended after the send (even as code-free internal)
    // may have saved; only the daemon's own answer keeps its code, even when
    // the connection closes right after it.
    async function wired(): Promise<{
      readonly client: DaemonConfigUpdateClient;
      readonly server: Awaited<
        ReturnType<typeof createInMemoryFramedPair>
      >['server'];
    }> {
      const { client: connection, server } = await createInMemoryFramedPair();
      const connecting = createCanopyClient({
        connection,
        clientName: 'browse-golden',
        clientVersion: '1.0.0',
        definitions: {
          queries: {},
          instructions: CORE_CONFIG_GIT_EXECUTABLE_INSTRUCTION_DEFINITIONS,
          streams: {},
        },
      });
      const init = await server.receive();
      if (!('id' in init) || init.id == null)
        throw new Error('missing initialize');
      await server.send({
        jsonrpc: '2.0',
        id: init.id,
        result: {
          runtime: {
            runtimeId: 'runtime',
            hostId: 'host',
            authorityId: 'local',
            profile: 'core+worker',
            daemonEpoch: 'epoch',
            protocolVersions: [1],
            state: 'ready',
            buildVersion: '1.0.0',
          },
          selectedProtocolVersion: 1,
          capabilities: {
            operations: ['core.config.gitExecutable.select'],
            events: [],
            streams: [],
          },
          limits: {},
          authentication: { required: true, methods: [] },
        },
      });
      const client = (await connecting) as unknown as DaemonConfigUpdateClient;
      return { client, server };
    }
    async function sentId(
      server: Awaited<ReturnType<typeof wired>>['server'],
    ): Promise<string | number> {
      const call = await server.receive();
      if (!('id' in call) || call.id == null || !('method' in call))
        throw new Error('expected the Browse call');
      expect(call.method).toBe('core.config.gitExecutable.select');
      return call.id;
    }

    it('tells unsent, cut-off and answered Browse calls apart through a real client', async () => {
      // The session's socket closed before the send: nothing reached the daemon.
      const closed = await wired();
      closed.server.close();
      await until(() => closed.client.signal.aborted);
      expect(
        await present(route({ session: () => Promise.resolve(closed.client) })),
      ).toEqual(refusedBeforeSend);
      // Sent, then the transport ended the call with code-free internal.
      const cut = await wired();
      const cutOff = present(
        route({ session: () => Promise.resolve(cut.client) }),
      );
      await sentId(cut.server);
      await cut.server.send({ jsonrpc: '2.0', id: 9_999, result: {} });
      expect(await cutOff).toEqual({
        code: 'external.background_service_unavailable',
        operationFailure: {
          status: 'unavailable',
          code: 'core.config.gitExecutable.daemonOutcomeUnknown',
          retry: { kind: 'same_request' },
          effects: 'unknown',
        },
      });
      // Sent, then the connection reset with no reply.
      const reset = await wired();
      const lost = present(
        route({ session: () => Promise.resolve(reset.client) }),
      );
      await sentId(reset.server);
      reset.server.close();
      expect(await lost).toMatchObject({
        operationFailure: {
          code: 'core.config.gitExecutable.daemonOutcomeUnknown',
          effects: 'unknown',
        },
      });
      // The daemon's refusal, then the connection closed: still the refusal.
      const answered = await wired();
      const browse = browseWith(
        route({ session: () => Promise.resolve(answered.client) }),
      )();
      const id = await sentId(answered.server);
      await answered.server.send({
        jsonrpc: '2.0',
        id,
        error: encodeCanopyError({
          kind: 'invalid_argument',
          code: 'core.config.gitExecutable.rejected',
          message: 'The selected Git executable does not exist.',
          retry: { kind: 'never' },
        }),
      });
      answered.server.close();
      await expect(browse).resolves.toMatchObject({
        ready: false,
        error: 'The selected Git executable does not exist.',
      });
      // The daemon's own code-free defect stays a defect.
      const defect = await wired();
      const failing = present(
        route({ session: () => Promise.resolve(defect.client) }),
      );
      await defect.server.send({
        jsonrpc: '2.0',
        id: await sentId(defect.server),
        error: encodeCanopyError({
          kind: 'internal',
          message: 'Internal error.',
          retry: { kind: 'never' },
        }),
      });
      expect(await failing).toMatchObject({
        code: 'app.unexpected',
        operationFailure: { status: 'internal' },
      });
    });

    // Review Run 3 (1): main's own Git preference writes and Browse's daemon
    // save keep one order. A detection save or clear queued before Browse
    // commits before the daemon saves; one queued during Browse, or retried
    // after a conflict, finds the Browse adopted and writes nothing.
    it.each(['save', 'clear'] as const)(
      'a detection %s queued before and during Browse never overwrites the browsed Git',
      async (mutation) => {
        const oldGit = join(tmpdir(), 'can9912-queue', 'old', 'git');
        const foundGit = join(tmpdir(), 'can9912-queue', 'found', 'git');
        const newGit = join(tmpdir(), 'can9912-queue', 'new', 'git');
        // The preference authority, which the daemon's Browse save also writes.
        let stored = oldGit;
        // Browse reached main's queue, or the daemon saved its Git.
        let browseReached = false;
        let queue: Promise<unknown> = Promise.resolve();
        const enqueue = <T>(work: () => Promise<T>): Promise<T> => {
          const result = queue.then(work);
          queue = result.catch(() => undefined);
          return result;
        };
        const readPreferences = preferencesStore.readPreferencesFile;
        type Preferences = Awaited<ReturnType<typeof readPreferences>>;
        type Patch = Partial<Preferences> | null;
        const commit = async (
          updater: (latest: Preferences) => Patch | Promise<Patch>,
        ): Promise<Preferences> => {
          const base = await readPreferences();
          let patch: Patch = null;
          // A conflict retry runs the updater again on the latest document.
          for (let attempt = 0; attempt < 2; attempt += 1)
            patch = await updater({ ...base, gitExecutablePath: stored });
          if (typeof patch?.gitExecutablePath === 'string')
            stored = patch.gitExecutablePath;
          return { ...base, gitExecutablePath: stored };
        };
        const spies = [
          jest
            .spyOn(preferencesStore, 'readPreferencesFile')
            .mockImplementation(async () => ({
              ...(await readPreferences()),
              gitExecutablePath: stored,
            })),
          jest
            .spyOn(preferencesStore, 'writePreferencesFile')
            .mockImplementation((patch) => enqueue(() => commit(() => patch))),
          jest
            .spyOn(preferencesStore, 'updatePreferencesFile')
            .mockImplementation((updater) => enqueue(() => commit(updater))),
          jest
            .spyOn(preferencesStore, 'runSerializedWithPreferencesWrites')
            .mockImplementation((operation) => {
              browseReached = true;
              return enqueue(() => operation({} as never));
            }),
        ];
        const detect = (): Promise<void> =>
          mutation === 'save'
            ? setCachedGitExecutablePath(foundGit)
            : clearCachedGitExecutablePath(oldGit);
        try {
          process.env.CANOPY_GIT_EXECUTABLE = oldGit;
          // Another save holds main's queue, so the detection's write waits.
          let release!: () => void;
          void enqueue(() => new Promise<void>((done) => (release = done)));
          const queuedBefore = detect();
          let queuedDuring: Promise<void> | undefined;
          const browse = browseWith(async () => {
            queuedDuring = detect();
            // Its read of main's choice finishes before the daemon saves.
            await new Promise((resolve) => setTimeout(resolve, 20));
            stored = newGit;
            browseReached = true;
            return { ...saved, path: newGit };
          })();
          await until(() => browseReached);
          release();
          await expect(browse).resolves.toMatchObject({
            ready: true,
            path: newGit,
          });
          await queuedBefore;
          await queuedDuring;
          await queue;
          expect(stored).toBe(newGit);
          expect(process.env.CANOPY_GIT_EXECUTABLE).toBe(newGit);
          await expect(getCachedGitExecutablePath()).resolves.toBe(newGit);
        } finally {
          spies.forEach((spy) => spy.mockRestore());
        }
      },
    );

    // Review Run 4 (1): a detection clear held in main's durable preference
    // outbox (queued while the daemon was away) drains before Browse's daemon
    // save, or Browse is refused, so it can never replay over a same-path
    // reselection. Browse rides the config-update session, so it can reach
    // the daemon while main's preference session is still down.
    it('a clear held in the durable outbox never undoes a later Browse of the same Git', async () => {
      const gitA = join(tmpdir(), 'can9912-outbox', 'a', 'git');
      const dataDir = mkdtempSync(join(tmpdir(), 'can9912-outbox-'));
      const previousDataDir = process.env.CANOPY_DATA_DIR;
      process.env.CANOPY_DATA_DIR = dataDir;
      // Detection cleared A while the daemon was away: queued over A.
      writeFileSync(
        join(dataDir, 'preference-outbox.json'),
        JSON.stringify({
          version: 1,
          producer: 'electron_main',
          revocations: [],
          entries: [
            {
              route: 'internal',
              patch: { gitExecutablePath: '' },
              base: { gitExecutablePath: gitA },
            },
          ],
        }),
      );
      const events: string[] = [];
      let preferencesOnline = false;
      let stored: Record<string, unknown> = { gitExecutablePath: gitA };
      let revision = 0;
      const document = (): Record<string, unknown> => ({
        revision: `sha256:${String(revision).repeat(64)}`,
        value: stored,
        stored,
        enforcedPaths: [],
        loadError: null,
        legacyClientLocal: { kind: 'missing' as const },
      });
      const daemon = {
        signal: new AbortController().signal,
        identity: {
          runtimeId: 'rt-can9912-outbox',
          authorityId: 'authority-local',
          daemonEpoch: 1,
        },
        manifest: { has: (): boolean => true },
        query: jest.fn(() => Promise.resolve(document())),
        instruction: jest.fn(
          (op: string, params: { patch?: Record<string, unknown> }) => {
            if (op !== 'core.config.document.update')
              return Promise.resolve({});
            events.push(`replay ${JSON.stringify(params.patch)}`);
            stored = { ...stored, ...(params.patch ?? {}) };
            revision += 1;
            return Promise.resolve(document());
          },
        ),
        stream: jest.fn(() => {
          throw new Error('No stream.');
        }),
      };
      try {
        let store!: typeof preferencesStore;
        let gitExecutable!: typeof GitExecutableModule;
        await jest.isolateModulesAsync(async () => {
          jest.doMock('../canopy-runtime/electron-daemon-access', () => ({
            getElectronDaemonPreferenceSessions: (): unknown => ({
              client: (): typeof daemon | null =>
                preferencesOnline ? daemon : null,
              ownerClient: (): Promise<never> =>
                Promise.reject(new Error('Not the owner.')),
              isAnotherBuild: (): boolean => false,
              attempted: Promise.resolve(),
              onReached: (): (() => undefined) => () => undefined,
            }),
          }));
          jest.doMock('../canopy-runtime/electron-daemon-health', () => ({
            getElectronDaemonHealth: (): unknown => ({
              isLatched: (): boolean => false,
              noteFallback: jest.fn(),
              noteSettingsHeld: jest.fn(),
              setConsumerEnabled: jest.fn(),
            }),
          }));
          store = await import('../lib/preferences-store');
          gitExecutable = await import('../lib/git-executable');
        });
        await new Promise((resolve) => setTimeout(resolve, 10));
        // The member browses A again: the daemon's save changes nothing.
        const browseA = (): Promise<unknown> =>
          gitExecutable.selectGitExecutableInOrder(() => {
            events.push('browse');
            stored = { ...stored, gitExecutablePath: gitA };
            return Promise.resolve({ ...saved, path: gitA });
          });
        const replayedClear = `replay ${JSON.stringify({ gitExecutablePath: '' })}`;
        const whileHeld = await browseA().catch((error: unknown) => error);
        // main's preference session comes back and drains what it holds.
        preferencesOnline = true;
        await store.runAfterPendingPreferenceSaves(() => Promise.resolve());
        // A Browse sent over the held clear would now be erased by it.
        expect({ whileHeld, events, stored }).toMatchObject({
          whileHeld: {
            payload: {
              kind: 'unavailable',
              code: 'core.config.gitExecutable.daemonUnavailable',
              details: { reason: 'outbox', effects: 'none' },
            },
          },
          events: [replayedClear],
          stored: { gitExecutablePath: '' },
        });
        // Retried once drained, Browse's Git stands.
        await expect(browseA()).resolves.toMatchObject({ path: gitA });
        await store.runAfterPendingPreferenceSaves(() => Promise.resolve());
        expect(events).toEqual([replayedClear, 'browse']);
        expect(stored.gitExecutablePath).toBe(gitA);
        await expect(store.hasPendingPreferenceOutbox()).resolves.toBe(false);
      } finally {
        jest.dontMock('../canopy-runtime/electron-daemon-access');
        jest.dontMock('../canopy-runtime/electron-daemon-health');
        if (previousDataDir === undefined) delete process.env.CANOPY_DATA_DIR;
        else process.env.CANOPY_DATA_DIR = previousDataDir;
        rmSync(dataDir, { recursive: true, force: true });
      }
    });

    function fakeGitIn(
      root: string,
      name: string,
      script: string,
      exe = 'git',
    ): string {
      mkdirSync(join(root, name), { recursive: true });
      const file = join(root, name, exe);
      writeFileSync(file, `#!/bin/sh\n${script}\n`);
      chmodSync(file, 0o755);
      return file;
    }

    async function until(condition: () => boolean): Promise<void> {
      for (let waited = 0; !condition(); waited += 10) {
        if (waited > 10_000) throw new Error('Timed out waiting.');
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
    }

    // Review Run 2 (1): a macOS or Windows recheck that read the old Git
    // before Browse adopted the new one must neither republish the old Git,
    // re-memo it as macOS's validated Git, nor clear the browsed one when its
    // probe of the old Git fails.
    (process.platform === 'win32' ? it.skip.each : it.each)([
      ['darwin', 'passes'],
      ['darwin', 'fails'],
      ['win32', 'passes'],
      ['win32', 'fails'],
    ] as const)(
      'a %s recheck that began before Browse and %s keeps the browsed Git',
      async (os, outcome) => {
        const root = realpathSync(
          mkdtempSync(join(tmpdir(), 'can9912-fence-')),
        );
        const started = join(root, 'started');
        const gate = join(root, 'gate');
        const exe = os === 'win32' ? 'git.exe' : 'git';
        const gitAt = (name: string, script: string): string =>
          fakeGitIn(root, name, script, exe);
        const oldGit = gitAt(
          'old',
          [
            `: > '${started}'`,
            `while [ ! -f '${gate}' ]; do sleep 0.01; done`,
            outcome === 'passes' ? "echo 'git version 2.47.1'" : 'exit 1',
          ].join('\n'),
        );
        const newGit = gitAt('new', "echo 'git version 2.47.1'");
        const readPreferences = preferencesStore.readPreferencesFile;
        const spies = [
          jest
            .spyOn(corePlatform, 'hostPlatformOperatingSystem')
            .mockReturnValue(os),
          jest
            .spyOn(preferencesStore, 'readPreferencesFile')
            .mockImplementation(async () => ({
              ...(await readPreferences()),
              gitExecutablePath: oldGit,
            })),
        ];
        const writes = jest
          .spyOn(preferencesStore, 'updatePreferencesFile')
          .mockImplementation(() => readPreferences());
        try {
          process.env.CANOPY_GIT_EXECUTABLE = oldGit;
          const recheck = detectGitExecutableShared({ force: true });
          await until(() => existsSync(started));
          const select = jest.fn(() =>
            Promise.resolve({ ...saved, path: newGit }),
          );
          await expect(browseWith(select)()).resolves.toMatchObject({
            ready: true,
            path: newGit,
          });
          writeFileSync(gate, '');
          await recheck;
          expect(process.env.CANOPY_GIT_EXECUTABLE).toBe(newGit);
          expect(writes).not.toHaveBeenCalled();
          await expect(getResolvedGitExecutableForSpawn()).resolves.toBe(
            newGit,
          );
          await expect(getResolvedGitExecutableForSpawn()).resolves.toBe(
            newGit,
          );
          expect(process.env.CANOPY_GIT_EXECUTABLE).toBe(newGit);
        } finally {
          writeFileSync(gate, '');
          writes.mockRestore();
          spies.forEach((spy) => spy.mockRestore());
          rmSync(root, { recursive: true, force: true });
        }
      },
    );

    // Review Run 2 (2): only a read that started after Browse adopted its Git
    // may retire the adoption, and only by showing the daemon's save or a
    // value newer than every choice it superseded. An older read, or an
    // intermediate refresh showing an earlier Browse, never rolls back.
    (process.platform === 'win32' ? it.skip.each : it.each)([
      'an older read finishing late',
      'an intermediate refresh',
    ] as const)(
      'linux: %s never retires the newer Browse',
      async (ordering) => {
        const root = realpathSync(
          mkdtempSync(join(tmpdir(), 'can9912-order-')),
        );
        const git = (name: string): string =>
          fakeGitIn(root, name, "echo 'git version 2.47.1'");
        const [gitX, gitA, gitB, gitC] = ['x', 'a', 'b', 'c'].map(git);
        let view = gitX;
        const held: ((value: string) => void)[] = [];
        let holdNext = false;
        const readPreferences = preferencesStore.readPreferencesFile;
        const spies = [
          jest
            .spyOn(corePlatform, 'hostPlatformOperatingSystem')
            .mockReturnValue('linux'),
          jest
            .spyOn(preferencesStore, 'statPreferencesFile')
            .mockRejectedValue(new Error('no identity')),
          jest
            .spyOn(preferencesStore, 'readPreferencesFile')
            .mockImplementation(async () => {
              const hold = holdNext;
              holdNext = false;
              const value = hold
                ? await new Promise<string>((resolve) => held.push(resolve))
                : view;
              return { ...(await readPreferences()), gitExecutablePath: value };
            }),
        ];
        const writes = jest.spyOn(preferencesStore, 'updatePreferencesFile');
        const browse = (path: string): Promise<unknown> =>
          browseWith(() => Promise.resolve({ ...saved, path }))();
        try {
          process.env.CANOPY_GIT_EXECUTABLE = gitX;
          await browse(gitA);
          if (ordering === 'an older read finishing late') {
            holdNext = true;
            const older = getCachedGitExecutablePath();
            view = gitA;
            await browse(gitB);
            held.forEach((resolve) => resolve(gitX));
            await older;
          } else {
            await browse(gitB);
            view = gitA;
          }
          for (let spawn = 0; spawn < 2; spawn += 1)
            await expect(getResolvedGitExecutableForSpawn()).resolves.toBe(
              gitB,
            );
          expect(process.env.CANOPY_GIT_EXECUTABLE).toBe(gitB);
          // Preferences show the daemon's save: the adoption ends, so a
          // newer value after it wins.
          view = gitB;
          await expect(getResolvedGitExecutableForSpawn()).resolves.toBe(gitB);
          view = gitC;
          await expect(getResolvedGitExecutableForSpawn()).resolves.toBe(gitC);
          expect(writes).not.toHaveBeenCalled();
        } finally {
          writes.mockRestore();
          spies.forEach((spy) => spy.mockRestore());
          rmSync(root, { recursive: true, force: true });
        }
      },
    );
  });
});

// CAN-9909: Settings' provider carry-over summary is counted on the daemon
// only, sent as a query on main's existing core.config.update session. No
// fallback: an outage, or a daemon that doesn't serve the summary, refuses
// typed and retryable, and main reads nothing in process.
describe('CAN-9909 provider carry-over on the daemon', () => {
  const summary = {
    provider: 'codex',
    skills: 2,
    commands: 0,
    plugins: 1,
    attention: ['~/.codex/skills/bad'],
  } as const;
  const counted = summary;

  function carryoverSession(
    options: {
      readonly serves?: boolean;
      readonly answer?: () => Promise<unknown>;
    } = {},
  ): {
    readonly client: DaemonConfigUpdateClient;
    readonly query: jest.Mock<Promise<unknown>, [string, unknown, unknown?]>;
    readonly owner: AbortController;
  } {
    const owner = new AbortController();
    const query = jest.fn<Promise<unknown>, [string, unknown, unknown?]>(() =>
      options.answer ? options.answer() : Promise.resolve(counted),
    );
    const client = {
      query,
      instruction: () => Promise.reject(new Error('no instruction')),
      manifest: { has: () => options.serves ?? true },
      signal: owner.signal,
    } as unknown as DaemonConfigUpdateClient;
    return { client, query, owner };
  }

  const route = (
    options: Partial<
      Parameters<typeof createDaemonProviderCarryoverRoute>[0]
    > = {},
  ): DaemonProviderCarryoverRead =>
    createDaemonProviderCarryoverRoute({
      platform: 'linux',
      session: () => Promise.resolve(carryoverSession().client),
      unreachableReason: () => null,
      ...options,
    });

  // What the renderer decodes from the channel's real IPC rejection.
  async function present(read: () => Promise<unknown>): Promise<unknown> {
    const { toIpcRejection } = await import('../ipc/app-error-rejection');
    const { decodeIpcAppError, formatIpcLegacyError } =
      await import('@canopy/protocol/app-errors/ipc-rejection');
    let thrown: unknown;
    try {
      await read();
    } catch (error) {
      thrown = error;
    }
    const channel = IPC_CHANNELS.settingsProviderCarryover;
    const rejection = toIpcRejection(channel, thrown);
    const decoded = decodeIpcAppError(
      formatIpcLegacyError(channel, `${rejection.name}: ${rejection.message}`),
    );
    const code: unknown = Reflect.get(Object(decoded?.appError), 'code');
    return { code, operationFailure: decoded?.operationFailure };
  }

  const outage = (reason: string): { payload: Record<string, unknown> } => ({
    payload: {
      kind: 'unavailable',
      code: 'core.config.providerCarryover.daemonUnavailable',
      details: { reason, effects: 'none' },
      retry: { kind: 'same_request' },
    },
  });
  const unserved = {
    payload: {
      kind: 'unavailable',
      code: 'core.config.providerCarryover.unavailable',
      retry: { kind: 'same_request' },
    },
  };

  it('asks the daemon on the config-update session and returns its count', async () => {
    const { client, query } = carryoverSession();
    const session = jest.fn(() => Promise.resolve(client));
    await expect(route({ session })('codex')).resolves.toEqual(summary);
    expect(session).toHaveBeenCalledTimes(1);
    expect(query).toHaveBeenCalledTimes(1);
    expect(query.mock.calls[0]?.[0]).toBe('core.config.providerCarryover.get');
    expect(query.mock.calls[0]?.[1]).toEqual({ provider: 'codex' });
  });

  it('fails closed, typed and retryable, before or after the send, and never reads in process', async () => {
    const never = jest.fn(() => Promise.reject(new Error('never asked')));
    // An unsupported host, then a latched daemon: no session is asked for.
    await expect(
      route({ platform: null, session: never })('claude'),
    ).rejects.toMatchObject(unserved);
    await expect(
      route({ reachable: () => false, session: never })('claude'),
    ).rejects.toMatchObject(outage('latched'));
    expect(never).not.toHaveBeenCalled();
    // Unreachable while attaching.
    await expect(
      route({
        session: () => Promise.reject(new Error('connect_timeout')),
        unreachableReason: () => 'connect_timeout',
      })('claude'),
    ).rejects.toMatchObject(outage('connect_timeout'));
    // The daemon refused the attach for now (a handoff pending): retryable.
    await expect(
      route({
        session: () =>
          Promise.reject(
            canopyDaemonRefusalError('peer_held', 'Another app holds it.'),
          ),
      })('claude'),
    ).rejects.toMatchObject(outage('refused'));
    // A daemon that doesn't serve the summary, and a session already closed:
    // nothing is sent.
    const other = carryoverSession({ serves: false });
    await expect(
      route({ session: () => Promise.resolve(other.client) })('claude'),
    ).rejects.toMatchObject(unserved);
    expect(other.query).not.toHaveBeenCalled();
    const closed = carryoverSession();
    closed.owner.abort();
    await expect(
      route({ session: () => Promise.resolve(closed.client) })('claude'),
    ).rejects.toMatchObject(outage('closed'));
    expect(closed.query).not.toHaveBeenCalled();
    // Sent, then the session closed with no answer: an outage, asked again
    // as the same read.
    const lost = carryoverSession({
      answer: () => {
        lost.owner.abort();
        return Promise.reject(
          new CanopyClientError({
            kind: 'unavailable',
            message: 'The connection closed.',
            retry: { kind: 'same_request' },
          }),
        );
      },
    });
    await expect(
      route({ session: () => Promise.resolve(lost.client) })('claude'),
    ).rejects.toMatchObject(outage('connection_lost'));
    // Both refusals reach the renderer as a background service outage, never
    // as an application defect.
    for (const read of [
      (): Promise<unknown> => route({ reachable: () => false })('claude'),
      (): Promise<unknown> => route({ platform: null })('claude'),
    ])
      expect(await present(read)).toMatchObject({
        code: 'external.background_service_unavailable',
        operationFailure: {
          status: 'unavailable',
          retry: { kind: 'same_request' },
          effects: 'none',
        },
      });
  });

  it("keeps the daemon's answer, and refuses another provider's count", async () => {
    const refusal = markCanopyAnswer(
      new CanopyClientError({
        kind: 'permission_denied',
        message: 'Not offered.',
        retry: { kind: 'never' },
      }),
    );
    const answered = carryoverSession({
      answer: () => Promise.reject(refusal),
    });
    await expect(
      route({ session: () => Promise.resolve(answered.client) })('codex'),
    ).rejects.toMatchObject({ payload: { kind: 'permission_denied' } });
    const another = carryoverSession({
      answer: () => Promise.resolve({ ...counted, provider: 'claude' }),
    });
    await expect(
      route({ session: () => Promise.resolve(another.client) })('codex'),
    ).rejects.toMatchObject({ payload: { kind: 'internal' } });
  });

  // The daemon's launch environment is the single authority for the folders
  // it counts: main launches it with the homes main itself resolves.
  it('launches the daemon with the provider homes main reads, Windows HOME included', () => {
    // Windows: HOME set apart from USERPROFILE, no CODEX_HOME. The daemon
    // child gets USERPROFILE but no HOME of its own, so without the explicit
    // HOME its Codex home would follow the OS home, not main's HOME. No
    // CODEX_HOME is synthesized: Codex's own home (USERPROFILE on Windows)
    // and the daemon's other CODEX_HOME readers stay where they were.
    const cursorName = brandEnvName('CURSOR_USER_HOME');
    const cursorHome = join(tmpdir(), 'cursor');
    const main = {
      HOME: join(tmpdir(), 'main-home'),
      USERPROFILE: join(tmpdir(), 'profile'),
      [cursorName]: cursorHome,
    };
    const homes = resolveInheritedProviderHomes(main);
    expect(homes).toEqual({
      home: main.HOME,
      cursorUserHome: { name: cursorName, value: cursorHome },
    });
    // What the daemon child is launched with (see daemon-host.ts).
    const daemon = {
      USERPROFILE: main.USERPROFILE,
      HOME: homes.home,
      [homes.cursorUserHome.name]: homes.cursorUserHome.value,
    };
    expect(resolveInheritedCursorRoots(daemon)).toEqual(
      resolveInheritedCursorRoots(main),
    );
    // A CODEX_HOME main sets is passed, trimmed as main reads it.
    const relocated = { ...main, CODEX_HOME: ` ${join(tmpdir(), 'codex')} ` };
    const withCodex = resolveInheritedProviderHomes(relocated);
    expect(withCodex.codexHome).toBe(join(tmpdir(), 'codex'));
    expect(
      resolveInheritedCursorRoots({
        ...daemon,
        CODEX_HOME: withCodex.codexHome,
      }),
    ).toEqual(resolveInheritedCursorRoots(relocated));
    // A Cursor home with surrounding spaces is read verbatim, as chat
    // discovery reads it, never trimmed.
    expect(
      resolveInheritedProviderHomes({ [cursorName]: ' /x ' }).cursorUserHome
        .value,
    ).toBe(' /x ');
  });

  // The production session pool between the route and the client.
  describe('through the session pool', () => {
    const caller: CanopyCallerDescriptor = {
      principalId: 'local-desktop-user',
      clientInstanceId: 'electron-main:config-updates',
      authorityId: 'daemon-authority',
      interfaceKind: 'desktop',
      grants: ['core.config.read', 'core.config.write'],
    };
    type PoolClient = DaemonConfigUpdateClient &
      Pick<CanopyAuthorityConnection, 'identity'> & {
        close(): Promise<void>;
        onLeaseEvicted(
          listener: (event: {
            leaseId: string;
            reason: 'expired';
            releasedRegistrationCount: number;
          }) => void,
        ): () => void;
      };
    /** A session over one fake client; `retire` ends the pool's session. */
    function pool(
      query: (retire: () => void) => Promise<unknown>,
    ): DaemonProviderCarryoverRead {
      const owner = new AbortController();
      const lifetime = new AbortController();
      let revision = 0;
      const client = {
        identity: { authorityId: 'daemon-authority', profile: 'interface' },
        signal: lifetime.signal,
        manifest: { has: () => true },
        query: jest.fn(() => query(() => void service.dispose())),
        instruction: jest.fn((name: string) => {
          if (!name.startsWith('core.client.lease.'))
            return Promise.reject(new Error('no instruction'));
          if (name === 'core.client.lease.release') return Promise.resolve({});
          revision += 1;
          return Promise.resolve({
            leaseId: 'lease',
            revision,
            renewAfterMs: 15_000,
            expiresAt: new Date(Date.now() + 60_000).toISOString(),
          });
        }),
        onLeaseEvicted: () => (): void => undefined,
        close: () => {
          lifetime.abort();
          return Promise.resolve();
        },
      } as unknown as PoolClient;
      const service = createElectronDaemonConnectionService<PoolClient>({
        enabled: true,
        authorityId: 'daemon-authority',
        attach: () => Promise.resolve(client),
      });
      services.push(service);
      return route({
        session: async () => (await service.get(caller, owner.signal)).client,
      });
    }
    const services: { dispose(): Promise<void> }[] = [];
    afterEach(async () => {
      await Promise.all(services.splice(0).map((s) => s.dispose()));
    });

    it('reads a pool that closes while attaching as a retryable outage', async () => {
      let attaching!: () => void;
      const started = new Promise<void>((resolve) => (attaching = resolve));
      const service = createElectronDaemonConnectionService<PoolClient>({
        enabled: true,
        authorityId: 'daemon-authority',
        attach: (signal) => {
          attaching();
          return new Promise<PoolClient>((_resolve, reject) =>
            signal.addEventListener(
              'abort',
              () => reject(new Error('The attach was stopped.')),
              {
                once: true,
              },
            ),
          );
        },
      });
      const owner = new AbortController();
      const read = route({
        session: async () => (await service.get(caller, owner.signal)).client,
      })('codex');
      await started;
      await service.dispose();
      await expect(read).rejects.toMatchObject(outage('refused'));
    });

    it('keeps a malformed answer a defect when the session retires behind it', async () => {
      // The client refused the reply against the result schema, and the
      // session retires before the pool settles the call.
      const read = pool((retire) => {
        const error = markCanopyInvalidResult(
          new CanopyClientError({
            kind: 'internal',
            message:
              'core.config.providerCarryover.get returned an invalid result.',
            retry: { kind: 'never' },
          }),
        );
        retire();
        return Promise.reject(error);
      })('codex');
      await expect(read).rejects.toMatchObject({
        payload: { kind: 'internal' },
      });
      // Any other failure on a session that retired is still that outage.
      const lost = pool((retire) => {
        retire();
        return Promise.reject(
          new CanopyClientError({
            kind: 'internal',
            message: 'Unmarked.',
            retry: { kind: 'never' },
          }),
        );
      })('codex');
      await expect(lost).rejects.not.toMatchObject({
        payload: { kind: 'internal' },
      });
    });
  });

  // Through a real client on a framed connection: a malformed answer stays
  // the client's own validation failure (a defect, not an outage), while a
  // call cut off or reset after the send is an outage.
  describe('through a real client', () => {
    async function waitFor(condition: () => boolean): Promise<void> {
      for (let waited = 0; !condition(); waited += 10) {
        if (waited > 10_000) throw new Error('Timed out waiting.');
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
    }
    async function wired(): Promise<{
      readonly client: DaemonConfigUpdateClient;
      readonly server: Awaited<
        ReturnType<typeof createInMemoryFramedPair>
      >['server'];
    }> {
      const { client: connection, server } = await createInMemoryFramedPair();
      const connecting = createCanopyClient({
        connection,
        clientName: 'provider-carryover-golden',
        clientVersion: '1.0.0',
        definitions: {
          queries: CORE_CONFIG_PROVIDER_CARRYOVER_QUERY_DEFINITIONS,
          instructions: {},
          streams: {},
        },
      });
      const init = await server.receive();
      if (!('id' in init) || init.id == null)
        throw new Error('missing initialize');
      await server.send({
        jsonrpc: '2.0',
        id: init.id,
        result: {
          runtime: {
            runtimeId: 'runtime',
            hostId: 'host',
            authorityId: 'local',
            profile: 'core+worker',
            daemonEpoch: 'epoch',
            protocolVersions: [1],
            state: 'ready',
            buildVersion: '1.0.0',
          },
          selectedProtocolVersion: 1,
          capabilities: {
            operations: ['core.config.providerCarryover.get'],
            events: [],
            streams: [],
          },
          limits: {},
          authentication: { required: true, methods: [] },
        },
      });
      const client = (await connecting) as unknown as DaemonConfigUpdateClient;
      return { client, server };
    }
    async function sentId(
      server: Awaited<ReturnType<typeof wired>>['server'],
    ): Promise<string | number> {
      const call = await server.receive();
      if (!('id' in call) || call.id == null || !('method' in call))
        throw new Error('expected the summary query');
      expect(call.method).toBe('core.config.providerCarryover.get');
      return call.id;
    }

    it('tells a malformed answer from a lost one', async () => {
      // A count outside the result schema: the client's internal refusal.
      const malformed = await wired();
      const bad = route({
        session: () => Promise.resolve(malformed.client),
      })('codex');
      malformed.server
        .send({
          jsonrpc: '2.0',
          id: await sentId(malformed.server),
          result: { ...counted, skills: -1 },
        })
        .catch(() => undefined);
      await expect(bad).rejects.toMatchObject({
        payload: { kind: 'internal' },
      });
      await expect(bad).rejects.not.toMatchObject({
        payload: { code: 'core.config.providerCarryover.daemonUnavailable' },
      });
      expect(malformed.client.signal.aborted).toBe(false);
      malformed.server.close();
      // The same malformed reply with the connection closing right behind
      // it, before the route looks at the error (the production session's
      // wrapper adds turns): still the defect.
      const closing = await wired();
      const held: DaemonConfigUpdateClient = {
        instruction: closing.client.instruction,
        manifest: closing.client.manifest,
        signal: closing.client.signal,
        query: ((...args: unknown[]): Promise<unknown> =>
          (
            Reflect.apply(
              closing.client.query,
              closing.client,
              args,
            ) as Promise<unknown>
          ).catch(async (error: unknown) => {
            await waitFor(() => closing.client.signal.aborted);
            throw error;
          })) as DaemonConfigUpdateClient['query'],
      };
      const badThenClosed = route({
        session: () => Promise.resolve(held),
      })('codex');
      await closing.server.send({
        jsonrpc: '2.0',
        id: await sentId(closing.server),
        result: { ...counted, skills: -1 },
      });
      closing.server.close();
      await expect(badThenClosed).rejects.toMatchObject({
        payload: { kind: 'internal' },
      });
      await expect(badThenClosed).rejects.not.toMatchObject({
        payload: { code: 'core.config.providerCarryover.daemonUnavailable' },
      });
      // Sent, then the transport ended the call.
      const cut = await wired();
      const cutOff = route({ session: () => Promise.resolve(cut.client) })(
        'codex',
      );
      await sentId(cut.server);
      await cut.server.send({ jsonrpc: '2.0', id: 9_999, result: {} });
      await expect(cutOff).rejects.toMatchObject(outage('connection_lost'));
      // Sent, then the connection reset with no reply.
      const reset = await wired();
      const lost = route({ session: () => Promise.resolve(reset.client) })(
        'codex',
      );
      await sentId(reset.server);
      reset.server.close();
      await expect(lost).rejects.toMatchObject(outage('connection_lost'));
      // The daemon's answer stands.
      const good = await wired();
      const read = route({ session: () => Promise.resolve(good.client) })(
        'codex',
      );
      await good.server.send({
        jsonrpc: '2.0',
        id: await sentId(good.server),
        result: counted,
      });
      await expect(read).resolves.toEqual(summary);
      good.server.close();
    });
  });

  // The registered Settings handler: production wiring over main's session.
  describe('settings:provider-carryover', () => {
    const spies: jest.SpyInstance[] = [];
    afterEach(() => {
      spies.splice(0).forEach((spy) => spy.mockRestore());
    });

    async function registeredHandler(): Promise<
      (event: unknown, request: unknown) => Promise<unknown>
    > {
      const { registerSettingsHandlers } = await import('../ipc/settings');
      registerSettingsHandlers({
        dispatcher: {} as unknown as Parameters<
          typeof registerSettingsHandlers
        >[0]['dispatcher'],
        resolveCaller: () => {
          throw new Error('The carry-over summary needs no caller.');
        },
      });
      const handler = mockHandlers.get(IPC_CHANNELS.settingsProviderCarryover);
      if (!handler) throw new Error('Missing provider carry-over handler.');
      return handler;
    }

    it('forwards to the daemon, and refuses typed with no daemon or an unknown provider', async () => {
      const { client, query } = carryoverSession();
      const get = jest.fn(() => Promise.resolve({ client }));
      const filesContext = jest
        .spyOn(electronDaemonAccess, 'getElectronDaemonFilesContext')
        .mockResolvedValue({
          authorityId: 'daemon-authority',
          canonicalDataRoot: tmpdir(),
        });
      spies.push(
        jest
          .spyOn(getElectronDaemonHealth(), 'isLatched')
          .mockReturnValue(false),
        filesContext,
        jest
          .spyOn(electronDaemonAccess, 'getElectronDaemonConnections')
          .mockReturnValue({ get } as unknown as ReturnType<
            typeof electronDaemonAccess.getElectronDaemonConnections
          >),
      );
      const handler = await registeredHandler();
      const event = { sender: new FakeSender(1) };
      await expect(handler(event, 'codex')).resolves.toEqual(summary);
      // Main's one config-update caller, never a window's.
      expect(get).toHaveBeenCalledWith(
        expect.objectContaining({
          clientInstanceId: 'electron-main:config-updates',
          grants: ['core.config.read', 'core.config.write'],
        }),
        expect.anything(),
      );
      // An unknown provider is refused before any session is asked for.
      await expect(handler(event, 'gemini')).rejects.toThrow(
        'Unknown provider for carry-over summary.',
      );
      expect(get).toHaveBeenCalledTimes(1);
      expect(query).toHaveBeenCalledTimes(1);
      // No daemon host: refused typed, nothing read in process.
      filesContext.mockRejectedValue(new Error('no daemon host'));
      expect(await present(() => handler(event, 'claude'))).toEqual({
        code: 'external.background_service_unavailable',
        operationFailure: {
          status: 'unavailable',
          code: 'core.config.providerCarryover.daemonUnavailable',
          retry: { kind: 'same_request' },
          effects: 'none',
        },
      });
      expect(get).toHaveBeenCalledTimes(1);
      expect(query).toHaveBeenCalledTimes(1);
    });
  });
});

// CAN-9913 PR 7.11g: worktree-summary:load (core.worktree.summary.get) and
// worktree-summary:load-batch (core.worktree.summary.batchGet) from this
// computer's own windows fail closed: a latched or unreachable daemon refuses
// as unavailable and nothing is read in process. A Remote Control bridge
// sender keeps today's path, which still reads in process on an outage.
describe('worktree summary loads fail closed for local windows (CAN-9913 PR 7.11g)', () => {
  const spies: jest.SpyInstance[] = [];
  const unavailable = {
    payload: { kind: 'unavailable', retry: { kind: 'same_request' } },
  };
  const summary = {
    title: 'Fail-closed summary',
    description: 'Written by the 7.11g outage golden.',
    highlights: ['one'],
    generatedAt: '2026-12-11T00:00:00.000Z',
    turnCountAtGeneration: 3,
    lastFullRefreshAt: '2026-12-11T00:00:00.000Z',
    lastFullRefreshTurnCount: 3,
  };
  const localSender = new FakeSender(711);
  const bridgeSender = new FakeSender(712);
  let request: { projectId: string; worktreeId: string };
  let batch: { worktrees: Array<{ projectId: string; worktreeId: string }> };
  let batchKey: string;
  let inProcessReads: jest.SpyInstance;
  let noteFallback: jest.SpyInstance;

  const handler = (
    channel: string,
  ): ((event: unknown, request: unknown) => Promise<unknown>) => {
    const registered = mockHandlers.get(channel);
    if (!registered) throw new Error(`${channel} was not registered`);
    return registered;
  };
  const load = (sender: InstanceType<typeof FakeSender>): Promise<unknown> =>
    handler(IPC_CHANNELS.worktreeSummaryLoad)({ sender }, request);
  const loadBatch = (
    sender: InstanceType<typeof FakeSender>,
  ): Promise<unknown> =>
    handler(IPC_CHANNELS.worktreeSummaryLoadBatch)({ sender }, batch);
  const latched = (): void => {
    spies.push(
      jest.spyOn(getElectronDaemonHealth(), 'isLatched').mockReturnValue(true),
    );
  };
  /** Host context resolves, then dialing the daemon fails. */
  const dialFails = (): jest.Mock => {
    const get = jest.fn(() => Promise.reject(new Error('dial failed')));
    spies.push(
      jest.spyOn(getElectronDaemonHealth(), 'isLatched').mockReturnValue(false),
      jest
        .spyOn(electronDaemonAccess, 'getElectronDaemonFilesContext')
        .mockResolvedValue({
          authorityId: 'daemon-authority',
          canonicalDataRoot: dataDir,
        }),
      jest
        .spyOn(electronDaemonAccess, 'getElectronDaemonConnections')
        .mockReturnValue({ get } as unknown as ReturnType<
          typeof electronDaemonAccess.getElectronDaemonConnections
        >),
    );
    return get;
  };
  /** Host setup fails: this file starts no daemon host for main. */
  const hostFails = (): void => {
    spies.push(
      jest.spyOn(getElectronDaemonHealth(), 'isLatched').mockReturnValue(false),
      jest
        .spyOn(electronDaemonAccess, 'getElectronDaemonFilesContext')
        .mockRejectedValue(new Error('no daemon host')),
    );
  };

  beforeAll(async () => {
    // No accepting desktop runtime: the in-process read is the summary file.
    await runtime?.shutdown();
    runtime = undefined;
    const { registerWorktreeSummaryHandlers } =
      await import('../ipc/worktree-summary');
    const persistence = await import('../lib/worktree-summary-persistence');
    registerWorktreeSummaryHandlers(() => null);
    request = {
      projectId: FRESH_WS,
      worktreeId: worktreeUuid(FRESH_WS, WORKTREE),
    };
    batch = { worktrees: [request] };
    batchKey = `${request.projectId}/${request.worktreeId}`;
    await expect(
      persistence.writeWorktreeSummary(
        request.projectId,
        request.worktreeId,
        summary,
      ),
    ).resolves.toBe(true);
    inProcessReads = jest.spyOn(persistence, 'readWorktreeSummary');
  });
  beforeEach(() => {
    resetDaemonWorktreeReadsForTests();
    inProcessReads.mockClear();
    noteFallback = jest.spyOn(getElectronDaemonHealth(), 'noteFallback');
    spies.push(
      noteFallback,
      jest
        .spyOn(hostBridge, 'isRemoteBridgeSender')
        .mockImplementation((sender) => sender.id === bridgeSender.id),
    );
  });
  afterEach(() => {
    spies.splice(0).forEach((spy) => spy.mockRestore());
  });
  afterAll(() => {
    inProcessReads.mockRestore();
  });

  it('refuses a local window as unavailable on a latched daemon, before any dial or in-process read', async () => {
    latched();
    const connections = jest.spyOn(
      electronDaemonAccess,
      'getElectronDaemonConnections',
    );
    spies.push(connections);
    await expect(load(localSender)).rejects.toMatchObject(unavailable);
    await expect(loadBatch(localSender)).rejects.toMatchObject(unavailable);
    expect(connections).not.toHaveBeenCalled();
    expect(inProcessReads).not.toHaveBeenCalled();
  });

  it('refuses a local window as unavailable on an unreachable daemon (dial failure), with no in-process read', async () => {
    const get = dialFails();
    await expect(load(localSender)).rejects.toMatchObject(unavailable);
    await expect(loadBatch(localSender)).rejects.toMatchObject(unavailable);
    expect(get).toHaveBeenCalledTimes(2);
    expect(noteFallback).toHaveBeenCalledWith(
      'worktree_reads',
      'connection_lost',
    );
    expect(inProcessReads).not.toHaveBeenCalled();
  });

  it('refuses a local window as unavailable when the daemon host is unavailable, with no in-process read', async () => {
    hostFails();
    await expect(load(localSender)).rejects.toMatchObject(unavailable);
    await expect(loadBatch(localSender)).rejects.toMatchObject(unavailable);
    expect(noteFallback).toHaveBeenCalledWith(
      'worktree_reads',
      'host_unavailable',
    );
    expect(inProcessReads).not.toHaveBeenCalled();
  });

  it('selects Windows hosts too, so the refusal holds on win32', async () => {
    const { DAEMON_WORKTREE_READ_PLATFORMS } =
      await import('../canopy-runtime/daemon-worktree-read-route');
    expect(DAEMON_WORKTREE_READ_PLATFORMS).toEqual({
      darwin: true,
      linux: true,
      win32: true,
    });
  });

  it("keeps a Remote Control sender on today's path: latched or unreachable still reads in process", async () => {
    latched();
    await expect(load(bridgeSender)).resolves.toEqual(summary);
    await expect(loadBatch(bridgeSender)).resolves.toEqual({
      [batchKey]: summary,
    });
    expect(inProcessReads).toHaveBeenCalledTimes(2);
    spies.splice(0).forEach((spy) => spy.mockRestore());
    spies.push(
      jest
        .spyOn(hostBridge, 'isRemoteBridgeSender')
        .mockImplementation((sender) => sender.id === bridgeSender.id),
    );
    resetDaemonWorktreeReadsForTests();
    dialFails();
    await expect(load(bridgeSender)).resolves.toEqual(summary);
    await expect(loadBatch(bridgeSender)).resolves.toEqual({
      [batchKey]: summary,
    });
    expect(inProcessReads).toHaveBeenCalledTimes(4);
  });

  it('still reads in process where the daemon never held the read: an app-managed workspace id (single and mixed batch)', async () => {
    latched();
    const appManaged = {
      projectId: STANDALONE_CHAT_PROJECT_ID,
      worktreeId: 'wt-1',
    };
    await expect(
      handler(IPC_CHANNELS.worktreeSummaryLoad)(
        { sender: localSender },
        appManaged,
      ),
    ).resolves.toBeNull();
    expect(inProcessReads).toHaveBeenCalledTimes(1);
    expect(inProcessReads).toHaveBeenCalledWith(
      appManaged.projectId,
      appManaged.worktreeId,
    );
    await expect(
      handler(IPC_CHANNELS.worktreeSummaryLoadBatch)(
        { sender: localSender },
        { worktrees: [appManaged, request] },
      ),
    ).resolves.toEqual({
      [`${appManaged.projectId}/${appManaged.worktreeId}`]: null,
      [batchKey]: summary,
    });
    expect(inProcessReads).toHaveBeenCalledTimes(3);
    expect(inProcessReads).toHaveBeenCalledWith(
      request.projectId,
      request.worktreeId,
    );
  });

  it('renderer retries worktree-summary:load-batch after a retryable unavailable outage without logging an app error, while other rejections still report', async () => {
    const { toIpcRejection } = await import('../ipc/app-error-rejection');
    const preloadAppErrors = await import('../../preload/ipc-app-errors');
    const instrumentation =
      await import('@canopy/desktop-instrumentation/client');
    const { startWorktreeSummaryHydration } =
      await import('../../renderer/src/components/worktree/worktree-summary-hydration');

    Object.defineProperty(globalThis, 'window', {
      configurable: true,
      value: {
        appErrors: {
          resolve: preloadAppErrors.resolveIpcAppError,
          resolveOperationFailure: preloadAppErrors.resolveIpcOperationFailure,
        },
      },
    });

    const reportError = jest.spyOn(
      instrumentation.getClientAppErrorHandler(),
      'report',
    );
    spies.push(reportError);

    const overIpc = <T>(channel: string, call: () => Promise<T>): Promise<T> =>
      call().catch((error: unknown) =>
        preloadAppErrors.restoreIpcAppError(
          new Error(
            `Error invoking remote method '${channel}': ${String(toIpcRejection(channel, error))}`,
          ),
        ),
      );

    try {
      latched();
      const loaded: Record<string, unknown> = {};
      const hydratedKeys = new Set<string>();
      const hydratingKeys = new Set<string>();
      let calls = 0;

      const cleanup = startWorktreeSummaryHydration({
        allWorktrees: [request],
        getLiveKeys: () => new Set([batchKey]),
        hydratedKeys,
        hydratingKeys,
        retryDelaysMs: [10, 20],
        subscribeToRecovery: () => (): void => undefined,
        loadWorktreeSummaries: async (worktrees) => {
          calls += 1;
          if (calls === 1) {
            await overIpc(IPC_CHANNELS.worktreeSummaryLoadBatch, () =>
              handler(IPC_CHANNELS.worktreeSummaryLoadBatch)(
                { sender: localSender },
                { worktrees },
              ),
            );
            return;
          }
          Object.assign(loaded, { [batchKey]: summary });
        },
      });

      try {
        const deadline = Date.now() + 2_000;
        while (!hydratedKeys.has(batchKey) && Date.now() < deadline) {
          await new Promise((resolve) => setTimeout(resolve, 10));
        }
        expect(calls).toBe(2);
        expect(loaded).toEqual({ [batchKey]: summary });
        expect(hydratedKeys.has(batchKey)).toBe(true);
        expect(hydratingKeys.size).toBe(0);
        expect(reportError).not.toHaveBeenCalled();
      } finally {
        cleanup();
      }

      const otherRequest = { projectId: FRESH_WS, worktreeId: 'wt-other' };
      const otherKey = `${otherRequest.projectId}/${otherRequest.worktreeId}`;
      const otherHydrated = new Set<string>();
      const otherHydrating = new Set<string>();
      let otherCalls = 0;
      const cleanupOther = startWorktreeSummaryHydration({
        allWorktrees: [otherRequest],
        getLiveKeys: () => new Set([otherKey]),
        hydratedKeys: otherHydrated,
        hydratingKeys: otherHydrating,
        retryDelaysMs: [10],
        subscribeToRecovery: () => (): void => undefined,
        loadWorktreeSummaries: async () => {
          otherCalls += 1;
          await overIpc(IPC_CHANNELS.worktreeSummaryLoadBatch, () =>
            Promise.reject(
              new CanopyOperationError({
                kind: 'internal',
                message: 'unexpected failure',
                retry: { kind: 'never' },
              }),
            ),
          );
        },
      });

      try {
        const deadline = Date.now() + 2_000;
        while (reportError.mock.calls.length === 0 && Date.now() < deadline) {
          await new Promise((resolve) => setTimeout(resolve, 10));
        }
        await new Promise((resolve) => setTimeout(resolve, 30));
        expect(otherCalls).toBe(1);
        expect(reportError).toHaveBeenCalledTimes(1);
        expect(otherHydrated.has(otherKey)).toBe(false);
        expect(otherHydrating.size).toBe(0);
      } finally {
        cleanupOther();
      }
    } finally {
      instrumentation.disposeClientAppErrorHandler();
      Reflect.deleteProperty(globalThis, 'window');
    }
  });
  it('renderer keeps the background-service recovery listener after timed retries run out, hydrates on a later recovery, and unsubscribes on cancel', async () => {
    const { toIpcRejection } = await import('../ipc/app-error-rejection');
    const preloadAppErrors = await import('../../preload/ipc-app-errors');
    const instrumentation =
      await import('@canopy/desktop-instrumentation/client');
    const { startWorktreeSummaryHydration } =
      await import('../../renderer/src/components/worktree/worktree-summary-hydration');

    const statusListeners = new Set<(status: { state: string }) => void>();
    let unsubscribed = 0;
    Object.defineProperty(globalThis, 'window', {
      configurable: true,
      value: {
        appErrors: {
          resolve: preloadAppErrors.resolveIpcAppError,
          resolveOperationFailure: preloadAppErrors.resolveIpcOperationFailure,
        },
        api: {
          remoteControl: { getContext: () => ({ mode: 'local' }) },
          backgroundService: {
            onStatusChanged: (
              listener: (status: { state: string }) => void,
            ): (() => void) => {
              statusListeners.add(listener);
              return (): void => {
                unsubscribed += 1;
                statusListeners.delete(listener);
              };
            },
          },
        },
      },
    });
    const emitStatus = (state: string): void => {
      for (const listener of Array.from(statusListeners)) {
        listener({ state });
      }
    };

    const reportError = jest.spyOn(
      instrumentation.getClientAppErrorHandler(),
      'report',
    );
    spies.push(reportError);

    const failOverIpc = (worktrees: unknown): Promise<unknown> =>
      Promise.resolve()
        .then(() =>
          handler(IPC_CHANNELS.worktreeSummaryLoadBatch)(
            { sender: localSender },
            { worktrees },
          ),
        )
        .catch((error: unknown) =>
          preloadAppErrors.restoreIpcAppError(
            new Error(
              `Error invoking remote method '${IPC_CHANNELS.worktreeSummaryLoadBatch}': ${String(toIpcRejection(IPC_CHANNELS.worktreeSummaryLoadBatch, error))}`,
            ),
          ),
        );
    const waitFor = async (done: () => boolean): Promise<void> => {
      const deadline = Date.now() + 2_000;
      while (!done() && Date.now() < deadline) {
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
    };

    try {
      latched();
      let daemonUp = false;
      let calls = 0;
      const loaded: Record<string, unknown> = {};
      const hydratedKeys = new Set<string>();
      const hydratingKeys = new Set<string>();
      const cleanup = startWorktreeSummaryHydration({
        allWorktrees: [request],
        getLiveKeys: () => new Set([batchKey]),
        hydratedKeys,
        hydratingKeys,
        retryDelaysMs: [10, 20],
        loadWorktreeSummaries: async (worktrees) => {
          calls += 1;
          if (!daemonUp) {
            await failOverIpc(worktrees);
            return;
          }
          Object.assign(loaded, { [batchKey]: summary });
        },
      });

      try {
        // Initial attempt + 2 timed retries all hit the latched outage.
        await waitFor(() => calls >= 3);
        await new Promise((resolve) => setTimeout(resolve, 60));
        expect(calls).toBe(3);
        expect(hydratedKeys.has(batchKey)).toBe(false);
        expect(hydratingKeys.has(batchKey)).toBe(true);
        expect(statusListeners.size).toBe(1);

        // A recovery that fails again does not spend the listener.
        emitStatus('ok');
        await waitFor(() => calls >= 4);
        await new Promise((resolve) => setTimeout(resolve, 60));
        expect(calls).toBe(6);
        expect(statusListeners.size).toBe(1);
        emitStatus('degraded');
        expect(calls).toBe(6);

        daemonUp = true;
        emitStatus('ok');
        await waitFor(() => hydratedKeys.has(batchKey));
        expect(calls).toBe(7);
        expect(loaded).toEqual({ [batchKey]: summary });
        expect(hydratingKeys.size).toBe(0);
        expect(statusListeners.size).toBe(0);
        expect(unsubscribed).toBe(1);
        expect(reportError).not.toHaveBeenCalled();
      } finally {
        cleanup();
      }

      const otherRequest = { projectId: FRESH_WS, worktreeId: 'wt-cancel' };
      const otherKey = `${otherRequest.projectId}/${otherRequest.worktreeId}`;
      const otherHydrating = new Set<string>();
      let otherCalls = 0;
      const cleanupOther = startWorktreeSummaryHydration({
        allWorktrees: [otherRequest],
        getLiveKeys: () => new Set([otherKey]),
        hydratedKeys: new Set<string>(),
        hydratingKeys: otherHydrating,
        retryDelaysMs: [10],
        loadWorktreeSummaries: async (worktrees) => {
          otherCalls += 1;
          await failOverIpc(worktrees);
        },
      });
      await waitFor(() => otherCalls >= 2);
      await new Promise((resolve) => setTimeout(resolve, 30));
      expect(otherCalls).toBe(2);
      expect(statusListeners.size).toBe(1);
      expect(otherHydrating.has(otherKey)).toBe(true);
      cleanupOther();
      expect(statusListeners.size).toBe(0);
      expect(unsubscribed).toBe(2);
      expect(otherHydrating.size).toBe(0);
      emitStatus('ok');
      await new Promise((resolve) => setTimeout(resolve, 30));
      expect(otherCalls).toBe(2);
      expect(reportError).not.toHaveBeenCalled();
    } finally {
      instrumentation.disposeClientAppErrorHandler();
      Reflect.deleteProperty(globalThis, 'window');
    }
  });
});

// CAN-9913 PR 7.11o: canonical core.worktree.list, core.worktree.get and
// core.summary.get from this computer's own windows (window IPC and the main
// renderer relay) fail closed. A latched or unreachable daemon, a host setup
// failure, a session that closes under the read and a lapsed lease refuse as
// unavailable with nothing read in process. A daemon that does not serve the
// read (unadvertised, capability_unavailable), a legacy projection, and every
// other caller, a Remote Control bridge included, keep today's path.
describe('canonical worktree reads fail closed for local windows (CAN-9913 PR 7.11o)', () => {
  type Route = typeof WorktreeReadRouteModule;
  type Connection = typeof DaemonConnectionModule;
  type W5Gate = typeof W5FlipGateModule;
  const unavailable = {
    payload: { kind: 'unavailable', retry: { kind: 'same_request' } },
  };
  const LEASE_REQUIRED =
    'This operation requires a live client lease on this connection.';
  const OPERATIONS = [
    'core.worktree.list',
    'core.worktree.get',
    'core.summary.get',
  ] as const;
  const spies: jest.SpyInstance[] = [];
  let route: Route;
  let connection: Connection;
  let w5Gate: W5Gate;
  let noteFallback: jest.SpyInstance;
  const listInProcess = jest.fn(() =>
    Promise.resolve({ items: [], nextCursor: null }),
  );
  const getInProcess = jest.fn(() =>
    Promise.resolve({ worktreeId: 'in-process' }),
  );
  const summaryInProcess = jest.fn(() =>
    Promise.resolve({ summaryId: 'in-process' }),
  );
  const windowCaller = {
    principalId: 'local-desktop-user',
    clientInstanceId: 'electron-web-contents:7110',
    authorityId: LOCAL_DESKTOP_AUTHORITY_ID,
    interfaceKind: 'desktop' as const,
    grants: ['core.worktree.read', 'core.summary.read'],
  };
  const relayCaller = {
    ...windowCaller,
    principalId: 'local-desktop-renderer:main',
    clientInstanceId: 'renderer-relay:7110',
  };
  const bridgeCaller = {
    ...windowCaller,
    principalId: 'remote-device:controller-7110',
    clientInstanceId: 'remote-bridge:7110',
  };
  const workspaceId = 'ws-711o';
  const worktreeId = 'wt-711o';

  function reads(
    inLegacyProjection = false,
  ): Record<
    (typeof OPERATIONS)[number],
    (caller: typeof windowCaller) => Promise<unknown>
  > {
    const worktrees = route.daemonWorktreeReads(
      {
        'core.worktree.list': listInProcess,
        'core.worktree.get': getInProcess,
      } as never,
      () => inLegacyProjection,
    );
    const summary = route.withDaemonWorktreeSummaryRead(
      { queries: { 'core.summary.get': summaryInProcess } } as never,
      { isPending: () => false, inLegacyProjection: () => inLegacyProjection },
    );
    return {
      'core.worktree.list': (caller) =>
        Promise.resolve(
          worktrees['core.worktree.list'](
            { scope: { workspaceId, authorityId: LOCAL_DESKTOP_AUTHORITY_ID } },
            { caller } as never,
          ),
        ),
      'core.worktree.get': (caller) =>
        Promise.resolve(
          worktrees['core.worktree.get'](
            { worktreeId, scope: { workspaceId } },
            { caller } as never,
          ),
        ),
      'core.summary.get': (caller) =>
        Promise.resolve(
          summary.queries?.['core.summary.get']?.(
            { scope: { workspaceId, worktreeId } },
            { caller } as never,
          ),
        ),
    };
  }
  const inProcessCalls = (): number =>
    listInProcess.mock.calls.length +
    getInProcess.mock.calls.length +
    summaryInProcess.mock.calls.length;

  function hostResolves(): void {
    spies.push(
      jest
        .spyOn(electronDaemonAccess, 'getElectronDaemonFilesContext')
        .mockResolvedValue({
          authorityId: 'daemon-authority',
          canonicalDataRoot: dataDir,
        }),
    );
  }
  function connections(get: jest.Mock): void {
    spies.push(
      jest
        .spyOn(electronDaemonAccess, 'getElectronDaemonConnections')
        .mockReturnValue({ get } as unknown as ReturnType<
          typeof electronDaemonAccess.getElectronDaemonConnections
        >),
    );
  }
  function session(
    query: jest.Mock,
    signal: AbortSignal = new AbortController().signal,
    advertised: readonly string[] = OPERATIONS,
  ): jest.Mock {
    const get = jest.fn(() =>
      Promise.resolve({
        client: {
          query,
          signal,
          manifest: {
            has: (_kind: string, operation: string) =>
              advertised.includes(operation),
          },
        },
      }),
    );
    hostResolves();
    connections(get);
    return get;
  }

  beforeAll(async () => {
    route = await import('../canopy-runtime/daemon-worktree-read-route');
    connection = await import('../canopy-runtime/electron-daemon-connection');
    w5Gate = await import('../lib/w5-flip-gate');
  });
  beforeEach(() => {
    route.resetDaemonWorktreeReadsForTests();
    listInProcess.mockClear();
    getInProcess.mockClear();
    summaryInProcess.mockClear();
    noteFallback = jest.spyOn(getElectronDaemonHealth(), 'noteFallback');
    spies.push(
      noteFallback,
      jest.spyOn(getElectronDaemonHealth(), 'isLatched').mockReturnValue(false),
      jest.spyOn(w5Gate, 'isW5DaemonFlipCompiled').mockReturnValue(true),
    );
  });
  afterEach(() => {
    spies.splice(0).forEach((spy) => spy.mockRestore());
  });

  it('refuses a window and a main relay caller as unavailable on a latched daemon, before any dial or in-process read', async () => {
    spies.push(
      jest.spyOn(getElectronDaemonHealth(), 'isLatched').mockReturnValue(true),
    );
    const get = jest.fn();
    connections(get);
    for (const caller of [windowCaller, relayCaller]) {
      for (const operation of OPERATIONS) {
        await expect(reads()[operation](caller)).rejects.toMatchObject(
          unavailable,
        );
      }
    }
    expect(get).not.toHaveBeenCalled();
    expect(inProcessCalls()).toBe(0);
  });

  it('refuses a window as unavailable on an unreachable daemon (dial failure), with no in-process read', async () => {
    hostResolves();
    const get = jest.fn(() =>
      Promise.reject(
        connection.markUnreachable(new Error('dial failed'), 'connect_timeout'),
      ),
    );
    connections(get);
    for (const operation of OPERATIONS) {
      await expect(reads()[operation](windowCaller)).rejects.toMatchObject(
        unavailable,
      );
    }
    expect(get).toHaveBeenCalledTimes(OPERATIONS.length);
    expect(noteFallback).toHaveBeenCalledWith(
      'worktree_reads',
      'connect_timeout',
    );
    expect(inProcessCalls()).toBe(0);
  });

  it('refuses a window as unavailable when the daemon host is unavailable, with no in-process read', async () => {
    spies.push(
      jest
        .spyOn(electronDaemonAccess, 'getElectronDaemonFilesContext')
        .mockRejectedValue(new Error('no daemon host')),
    );
    for (const operation of OPERATIONS) {
      await expect(reads()[operation](windowCaller)).rejects.toMatchObject(
        unavailable,
      );
    }
    expect(noteFallback).toHaveBeenCalledWith(
      'worktree_reads',
      'host_unavailable',
    );
    expect(inProcessCalls()).toBe(0);
  });

  it('refuses a window as unavailable when the session closes under the read, with no in-process read', async () => {
    const dropped = new AbortController();
    const query = jest.fn(() => {
      dropped.abort();
      return Promise.reject(new Error('socket closed'));
    });
    session(query, dropped.signal);
    for (const operation of OPERATIONS) {
      await expect(reads()[operation](windowCaller)).rejects.toMatchObject(
        unavailable,
      );
    }
    expect(query).toHaveBeenCalledTimes(OPERATIONS.length);
    expect(noteFallback).toHaveBeenCalledWith(
      'worktree_reads',
      'connection_lost',
    );
    expect(inProcessCalls()).toBe(0);
  });

  it('refuses a window as unavailable on a lapsed lease, with no in-process read', async () => {
    const { CanopyClientError } = await import('@canopy/core-client');
    const query = jest.fn(() =>
      Promise.reject(
        new CanopyClientError({
          kind: 'not_found',
          message: LEASE_REQUIRED,
          retry: { kind: 'never' },
        }),
      ),
    );
    session(query);
    for (const operation of OPERATIONS) {
      await expect(reads()[operation](windowCaller)).rejects.toMatchObject(
        unavailable,
      );
    }
    expect(query).toHaveBeenCalledTimes(OPERATIONS.length);
    expect(inProcessCalls()).toBe(0);
  });

  it('refuses a daemon-minted list cursor as unavailable on a latched daemon instead of an expired cursor', async () => {
    const query = jest.fn(() =>
      Promise.resolve({ items: [], nextCursor: 'cursor-711o' }),
    );
    session(query);
    await expect(reads()['core.worktree.list'](windowCaller)).resolves.toEqual({
      items: [],
      nextCursor: 'cursor-711o',
    });
    spies.push(
      jest.spyOn(getElectronDaemonHealth(), 'isLatched').mockReturnValue(true),
    );
    const worktrees = route.daemonWorktreeReads(
      {
        'core.worktree.list': listInProcess,
        'core.worktree.get': getInProcess,
      } as never,
      () => false,
    );
    await expect(
      worktrees['core.worktree.list'](
        {
          scope: { workspaceId, authorityId: LOCAL_DESKTOP_AUTHORITY_ID },
          cursor: 'cursor-711o',
        },
        { caller: windowCaller } as never,
      ),
    ).rejects.toMatchObject(unavailable);
    expect(query).toHaveBeenCalledTimes(1);
    expect(inProcessCalls()).toBe(0);
  });

  // CAN-9912 D3-1: worktree list and get have no in-process path for a
  // window; a daemon that does not serve them refuses typed. Only the
  // summary read still reads in process there.
  it('refuses an unadvertised or capability_unavailable worktree list and get as typed capability_unavailable with no in-process read; summary.get still reads in process', async () => {
    const unserved = {
      payload: {
        kind: 'capability_unavailable',
        retry: { kind: 'after_refresh', resource: 'core.runtime.manifest.get' },
      },
    };
    const unadvertised = jest.fn();
    session(unadvertised, undefined, []);
    for (const operation of [
      'core.worktree.list',
      'core.worktree.get',
    ] as const) {
      await expect(reads()[operation](windowCaller)).rejects.toMatchObject(
        unserved,
      );
    }
    await expect(
      reads()['core.summary.get'](windowCaller),
    ).resolves.toBeDefined();
    expect(unadvertised).not.toHaveBeenCalled();
    expect(listInProcess).not.toHaveBeenCalled();
    expect(getInProcess).not.toHaveBeenCalled();
    expect(summaryInProcess).toHaveBeenCalledTimes(1);

    spies.splice(0).forEach((spy) => spy.mockRestore());
    spies.push(
      jest.spyOn(getElectronDaemonHealth(), 'isLatched').mockReturnValue(false),
      jest.spyOn(w5Gate, 'isW5DaemonFlipCompiled').mockReturnValue(true),
    );
    route.resetDaemonWorktreeReadsForTests();
    const { CanopyClientError } = await import('@canopy/core-client');
    const refused = jest.fn(() =>
      Promise.reject(
        new CanopyClientError({
          kind: 'capability_unavailable',
          message: 'Not served to this peer.',
          retry: { kind: 'never' },
        }),
      ),
    );
    session(refused);
    for (const operation of [
      'core.worktree.list',
      'core.worktree.get',
    ] as const) {
      await expect(reads()[operation](windowCaller)).rejects.toMatchObject(
        unserved,
      );
    }
    await expect(
      reads()['core.summary.get'](windowCaller),
    ).resolves.toBeDefined();
    expect(refused).toHaveBeenCalledTimes(3);
    expect(listInProcess).not.toHaveBeenCalled();
    expect(getInProcess).not.toHaveBeenCalled();
    expect(summaryInProcess).toHaveBeenCalledTimes(2);
  });

  it("keeps a Remote Control bridge caller and a legacy projection on today's path: a latched daemon still reads in process", async () => {
    spies.push(
      jest.spyOn(getElectronDaemonHealth(), 'isLatched').mockReturnValue(true),
    );
    const get = jest.fn();
    connections(get);
    for (const operation of OPERATIONS) {
      await expect(reads()[operation](bridgeCaller)).resolves.toBeDefined();
      await expect(reads(true)[operation](windowCaller)).resolves.toBeDefined();
    }
    expect(get).not.toHaveBeenCalled();
    expect(inProcessCalls()).toBe(6);
  });

  it('selects Windows hosts too, so the refusal holds on win32', () => {
    expect(route.DAEMON_WORKTREE_READ_PLATFORMS).toEqual({
      darwin: true,
      linux: true,
      win32: true,
    });
  });
});

// CAN-9912 Lane 6, Windows hazard 4 (Ruling 18:45 UK Dec 12, Option A):
// Red-first goldens pinning:
// (a) eligible Windows branch lists route to the daemon (no cold/stale bypass)
//     with silent credential lookup (GCM_INTERACTIVE=never / no prompt) and
//     local-branch fallback when auth fails;
// (b) typed outage refusal (no direct in-process fallback) for admitted branch
//     lists on W5 handoff, health latch, host/attach unavailable and unanswered
//     connection loss across daemon-git-reachability and electron-daemon-git-access;
// (c) freshness and origin/HEAD repair has a single writer in the daemon.
describe('CAN-9912 Windows git.branch.list daemon routing (Ruling 18:45)', () => {
  const authorityId = 'authority-can-9912';
  const lifetime = createElectronDaemonCallerLifetime();
  const routes: DaemonGitRoute[] = [];
  const track = (route: DaemonGitRoute): DaemonGitRoute => {
    routes.push(route);
    return route;
  };
  const checkoutScope = (workspaceId: string): WorkerGitBranchListParams => ({
    scope: {
      workspaceId,
      worktreeId: worktreeUuid(workspaceId, WORKTREE),
    },
    repository: { kind: 'checkout' },
  });
  const referenceScope = (workspaceId: string): WorkerGitBranchListParams => ({
    scope: { workspaceId },
    repository: { kind: 'reference' },
    includeHeadState: true,
  });

  beforeAll(async () => {
    // Open the test file's routed W5 store before any bundled-daemon test
    // starts a daemon on the same dataDir, so `-t` runs behave like full runs.
    await workspaceManifestReadable(FRESH_WS);
  });

  afterAll(async () => {
    routes.splice(0).forEach((route) => route.dispose());
    lifetime.disposeAll();
    registerWorkspaceTypes(new Map());
    await runtime?.shutdown();
    runtime = undefined;
  });

  describe('(a) eligible Windows branch lists route to daemon with silent credentials and local-branch fallback on auth failure', () => {
    it('routes cold, stale, invalid, future and no-origin Windows branch lists to the daemon with allowRemoteLookup omitted and zero direct bypass', async () => {
      const now = Date.now();
      const stale = now - DEFAULT_BRANCH_FRESHNESS_TTL_MS - 60_000;
      const future = now + 60_000;
      const connection = new AbortController();
      const daemonResult: WorkerGitBranchListResult = {
        branches: [
          {
            name: 'main',
            isCurrent: true,
            isRemote: false,
            isUsedByWorktree: false,
            hasLocalRef: true,
            hasRemoteRef: false,
          },
        ],
        defaultBranch: 'main',
        defaultBranchSource: 'remote',
      };
      const query = jest.fn<
        Promise<WorkerGitBranchListResult>,
        [string, WorkerGitBranchListParams, CanopyClientQueryOptions?]
      >(() => Promise.resolve(daemonResult));
      const direct = jest.fn(
        (): Promise<WorkerGitBranchListResult> =>
          Promise.reject(new Error('Direct fallback was touched on win32.')),
      );
      const makeRoute = (repoPath: string): DaemonGitRoute =>
        track(
          createDaemonGitRoute({
            lifetime,
            selectable: undefined,
            platform: 'win32',
            workspaceType: () => 'single-repo',
            resolveWorktreeTargetIds: (projectId, worktreeId) => ({
              projectId,
              worktreeId,
            }),
            repositoryPath: () => Promise.resolve(repoPath),
            hostContext: () => Promise.resolve({ authorityId }),
            connections: () => ({
              get: () =>
                Promise.resolve({
                  client: {
                    signal: connection.signal,
                    manifest: branchListManifest,
                    query,
                  },
                }),
            }),
          }),
        );

      const cases: ReadonlyArray<{
        readonly label: string;
        readonly params: WorkerGitBranchListParams;
        readonly repoPath: string;
        readonly hint: { defaultBranch: string; resolvedAt: number } | null;
      }> = [
        {
          label: 'cold checkout (no hint)',
          params: checkoutScope(REPAIR_WS),
          repoPath: repos[REPAIR_WS],
          hint: null,
        },
        {
          label: 'stale checkout',
          params: checkoutScope(REPAIR_WS),
          repoPath: repos[REPAIR_WS],
          hint: { defaultBranch: 'develop', resolvedAt: stale },
        },
        {
          label: 'invalid hint checkout',
          params: checkoutScope(REPAIR_WS),
          repoPath: repos[REPAIR_WS],
          hint: { defaultBranch: '--delete', resolvedAt: now },
        },
        {
          label: 'future hint checkout',
          params: checkoutScope(REPAIR_WS),
          repoPath: repos[REPAIR_WS],
          hint: { defaultBranch: 'develop', resolvedAt: future },
        },
        {
          label: 'no-origin Home reference',
          params: referenceScope(NO_ORIGIN_WS),
          repoPath: repos[NO_ORIGIN_WS],
          hint: null,
        },
      ];

      for (const entry of cases) {
        query.mockClear();
        const hintSpy = jest
          .spyOn(defaultBranchHelpers, 'readDefaultBranchHint')
          .mockResolvedValueOnce(
            entry.hint
              ? {
                  defaultBranch: entry.hint.defaultBranch,
                  resolvedAt: new Date(entry.hint.resolvedAt).toISOString(),
                }
              : null,
          );
        try {
          await expect(
            makeRoute(entry.repoPath).branchList(
              entry.params,
              { caller: desktopCaller },
              { sender: routeSender },
              direct,
            ),
          ).resolves.toEqual(daemonResult);
          expect(direct).not.toHaveBeenCalled();
          expect(query).toHaveBeenCalledTimes(1);
          const sentParams = query.mock.calls[0]?.[1];
          expect(sentParams).toBeDefined();
          // Cold/stale/invalid/future/no-origin win32 reads omit allowRemoteLookup.
          expect(sentParams).not.toHaveProperty('allowRemoteLookup');
        } finally {
          hintSpy.mockRestore();
        }
      }

      // Warm fresh hint and explicit offline still force allowRemoteLookup: false.
      query.mockClear();
      const warmSpy = jest
        .spyOn(defaultBranchHelpers, 'readDefaultBranchHint')
        .mockResolvedValueOnce({
          defaultBranch: 'develop',
          resolvedAt: new Date(now - 1_000).toISOString(),
        });
      try {
        await makeRoute(repos[REPAIR_WS]).branchList(
          checkoutScope(REPAIR_WS),
          { caller: desktopCaller },
          { sender: routeSender },
          direct,
        );
        expect(query).toHaveBeenCalledTimes(1);
        expect(query.mock.calls[0]?.[1]).toMatchObject({
          allowRemoteLookup: false,
          defaultBranchHint: { defaultBranch: 'develop' },
        });
      } finally {
        warmSpy.mockRestore();
      }
      expect(direct).not.toHaveBeenCalled();
    });

    it('sanitizes branch-list execution env on Windows: silent GCM/terminal switches, no mixed-case prompt leaks, no inherited tokens/askpass/git-config', () => {
      const injected: Record<string, string> = {
        Gcm_Interactive: 'always',
        git_terminal_prompt: '1',
        GH_TOKEN: 'ghp_can9912_sentinel_gh',
        GITHUB_TOKEN: 'ghp_can9912_sentinel_github',
        GIT_ASKPASS: '/tmp/can9912-askpass-sentinel',
        SSH_ASKPASS: '/tmp/can9912-ssh-askpass-sentinel',
        GIT_CONFIG_PARAMETERS: "'credential.helper=echo can9912_cfg_sentinel'",
        GIT_CONFIG_COUNT: '1',
      };
      const previous = new Map<string, string | undefined>();
      for (const [key, value] of Object.entries(injected)) {
        previous.set(key, process.env[key]);
        process.env[key] = value;
      }
      try {
        const execution = daemonGitRequestExecution('branch-list', 'win32');
        const env = execution.childEnvironment;
        expect(env.GCM_INTERACTIVE).toBe('never');
        expect(env.GIT_TERMINAL_PROMPT).toBe('0');
        const keys = Object.keys(env);
        expect(
          keys.filter((k) => k.toUpperCase() === 'GCM_INTERACTIVE'),
        ).toEqual(['GCM_INTERACTIVE']);
        expect(
          keys.filter((k) => k.toUpperCase() === 'GIT_TERMINAL_PROMPT'),
        ).toEqual(['GIT_TERMINAL_PROMPT']);
        expect(keys.filter((k) => /askpass/i.test(k))).toEqual([]);
        expect(keys.filter((k) => /^GIT_CONFIG/i.test(k))).toEqual([]);
        expect(
          keys.filter((k) => /^(GH_TOKEN|GITHUB_TOKEN)$/i.test(k)),
        ).toEqual([]);
        const serialized = JSON.stringify(env);
        for (const sentinel of [
          'can9912_sentinel_gh',
          'can9912_sentinel_github',
          'can9912-askpass-sentinel',
          'can9912-ssh-askpass-sentinel',
          'can9912_cfg_sentinel',
        ]) {
          expect(serialized).not.toContain(sentinel);
        }
      } finally {
        for (const [key, value] of previous.entries()) {
          if (value === undefined) delete process.env[key];
          else process.env[key] = value;
        }
      }
    });

    it('returns local branches from the daemon when silent credential lookup fails on a cold Windows branch list, with zero direct fallback', async () => {
      const now = Date.now();
      const stale = now - DEFAULT_BRANCH_FRESHNESS_TTL_MS - 60_000;
      await seedFreshness(repos[STALE_WS], 'release', stale);
      git(repos[STALE_WS], ['remote', 'set-head', 'origin', 'develop']);

      const gitHost = createGitReadHost({
        os: process.platform === 'linux' ? 'linux' : 'darwin',
        environment: process.env,
        probeDirectory: dir,
      });
      const remoteHeads: GitRepositoryRead[] = [];
      const remoteHeadEnvs: Array<Record<string, string> | undefined> = [];
      const hosts = createRecordedWorkerGitHosts({
        dataRoot: dataDir,
        authorityId,
        recordsTargetId: CANOPY_IN_PROCESS_WORKER_TARGET_ID,
        os: 'win32',
        arch: process.arch,
        git: {
          read: (read, cwd, invocation) => {
            if (read.kind === 'remote-head') {
              remoteHeads.push(read);
              remoteHeadEnvs.push(invocation.environment);
              // Simulate silent GCM credential miss / HTTP 401 failure.
              return Promise.reject(
                new GitRepositoryReadError('exit_status', { exitCode: 128 }),
              );
            }
            return gitHost.repository.readRepository({
              read,
              cwd,
              signal: invocation.signal,
              readSavedExecutablePath: () => Promise.resolve(''),
              ...(invocation.environment && {
                environment: invocation.environment,
              }),
            });
          },
          selectExecutable: (request) =>
            gitHost.repository.selectExecutable({
              ...request,
              readSavedExecutablePath: () => Promise.resolve(''),
            }),
        },
      });
      const handlers = createWorkerGitBranchListHandlers(hosts.branchList);
      const connection = new AbortController();
      const query = jest.fn(
        async (
          _name: 'worker.git.branch.list',
          params: WorkerGitBranchListParams,
          options?: CanopyClientQueryOptions,
        ) =>
          handlers['worker.git.branch.list'](
            WorkerGitBranchListParamsSchema.parse(params),
            {
              requestId: 'win32-auth-fail',
              caller: {
                ...desktopCaller,
                authorityId,
                grants: ['worker.git.read'],
              },
              signal: options?.signal ?? new AbortController().signal,
              metadata: options?.metadata ?? {},
              ...(options?.execution && { execution: options.execution }),
            },
          ),
      );
      const direct = jest.fn(
        (): Promise<WorkerGitBranchListResult> =>
          Promise.reject(
            new Error('Direct fallback was touched on auth fail.'),
          ),
      );
      const route = track(
        createDaemonGitRoute({
          lifetime,
          selectable: undefined,
          platform: 'win32',
          workspaceType: () => 'single-repo',
          resolveWorktreeTargetIds: (projectId, worktreeId) => ({
            projectId,
            worktreeId,
          }),
          repositoryPath: () => Promise.resolve(repos[STALE_WS]),
          hostContext: () => Promise.resolve({ authorityId }),
          connections: () => ({
            get: (): Promise<{ client: DaemonGitQueryClient }> =>
              Promise.resolve({
                client: {
                  signal: connection.signal,
                  manifest: branchListManifest,
                  query,
                },
              }),
          }),
        }),
      );
      try {
        const result = await route.branchList(
          checkoutScope(STALE_WS),
          { caller: desktopCaller },
          { sender: routeSender },
          direct,
        );
        expect(direct).not.toHaveBeenCalled();
        expect(query).toHaveBeenCalledTimes(1);
        expect(remoteHeads).toEqual([{ kind: 'remote-head', silent: true }]);
        expect(remoteHeadEnvs).toHaveLength(1);
        expect(remoteHeadEnvs[0]).toMatchObject({
          GCM_INTERACTIVE: 'never',
          GIT_TERMINAL_PROMPT: '0',
        });
        // Local branches still come back when silent remote auth fails.
        const localNames = result.branches
          .filter((branch) => !branch.isRemote)
          .map((branch) => branch.name);
        expect(localNames).toEqual(expect.arrayContaining(['main', WORKTREE]));
        expect(result.defaultBranch).toBe('develop');
        expect(result.defaultBranchSource).toBe('local-origin-head');
      } finally {
        await gitHost.stop(new AbortController().signal);
      }
    });

    (process.platform === 'win32' ? it.skip : it)(
      'routes all eligible checkout and Home reference branch lists to the bundled daemon on win32 (zero cold/stale direct bypass)',
      async () => {
        const ROUTED = [
          [
            IPC_CHANNELS.worktreeListBranches,
            {
              projectId: FRESH_WS,
              worktreeId: worktreeUuid(FRESH_WS, WORKTREE),
            },
          ],
          [
            IPC_CHANNELS.worktreeListBranches,
            {
              projectId: NO_ORIGIN_WS,
              worktreeId: worktreeUuid(NO_ORIGIN_WS, WORKTREE),
            },
          ],
          [
            IPC_CHANNELS.worktreeListBranches,
            {
              projectId: MULTI_WS,
              worktreeId: worktreeUuid(MULTI_WS, WORKTREE),
            },
          ],
          [
            IPC_CHANNELS.worktreeListBranches,
            {
              projectId: MULTI_WS,
              worktreeId: worktreeUuid(MULTI_WS, WORKTREE),
              repoId: WORKSPACE_ROOT_REPO_ID,
            },
          ],
          [
            IPC_CHANNELS.worktreeListBranches,
            {
              projectId: MULTI_WS,
              worktreeId: worktreeUuid(MULTI_WS, WORKTREE),
              repoId: 'member',
            },
          ],
          [
            IPC_CHANNELS.worktreeListBranches,
            {
              projectId: REPAIR_WS,
              worktreeId: worktreeUuid(REPAIR_WS, WORKTREE),
            },
          ],
          [IPC_CHANNELS.homeListBranchTargets, { workspaceId: FRESH_WS }],
          [IPC_CHANNELS.homeListBranchTargets, { workspaceId: NO_ORIGIN_WS }],
          [IPC_CHANNELS.homeListBranchTargets, { workspaceId: MULTI_WS }],
          [IPC_CHANNELS.homeListBranchTargets, { workspaceId: REPAIR_WS }],
        ] as const;

        registerWorkspaceTypes(
          new Map([
            [FRESH_WS, 'single-repo'],
            [NO_ORIGIN_WS, 'single-repo'],
            [REPAIR_WS, 'single-repo'],
            [MULTI_WS, 'multi-repo'],
          ]),
        );
        chmodSync(dataDir, 0o700);
        const ownerSecret = randomBytes(32);
        let owner: FenceOwner | undefined;
        const daemon = await startCanopyDaemon({
          ownerSecret,
          dataRoot: dataDir,
          runtimeMode: 'dev',
          buildVersion: 'test',
          brandId: 'canopy',
          secureDataRoot: join(dir, 'secure-can9912-a4'),
          coworkManagedDirName: '.canopy',
          environment: {
            HOME: dir,
            TMPDIR: tmpdir(),
            PATH: process.env.PATH ?? '/usr/bin:/bin:/usr/sbin:/sbin',
          },
        });
        let client: ElectronDaemonClient | undefined;
        try {
          owner = await openFenceOwner({
            daemon,
            dataRoot: dataDir,
            secret: ownerSecret,
          });
          client = await connectCanopyClient({
            endpoint: {
              kind: 'socket',
              path: daemon.descriptor.endpoint.path,
              auth: {
                secret: readFileSync(daemon.descriptor.tokenRef, 'utf8'),
                dataRootHash: createHash('sha256')
                  .update(dataDir)
                  .digest('hex'),
              },
            },
            clientName: 'can9912-win32-branch-list',
            clientVersion: '0',
            definitions: ELECTRON_DAEMON_DEFINITIONS,
          });
          await client.instruction('core.client.lease.acquire', {
            clientInstanceId: 'can9912-win32-branch-list',
            interfaceKind: 'desktop',
            label: 'CAN-9912 win32 branch lists',
            interactive: true,
            foreground: true,
            renewalIntervalMs: 15_000,
            _meta: { idempotencyKey: 'can9912-win32-branch-list-lease' },
          });
          const { authorityId: daemonAuthority } =
            await deriveLocalAuthorityIdentity(
              { brandId: 'canopy', dataRoot: dataDir },
              hostLocalAuthorityObservation(),
            );
          const connected = client;
          const asked = jest.spyOn(connected, 'query');
          const winRoute = track(
            createDaemonGitRoute({
              lifetime,
              selectable: undefined,
              platform: 'win32',
              workspaceType: getWorkspaceType,
              resolveWorktreeTargetIds,
              workspaceManifestReadable,
              repositoryPath: resolveRepository,
              hostContext: () =>
                Promise.resolve({ authorityId: daemonAuthority }),
              connections: () => ({
                get: (): Promise<{ client: ElectronDaemonClient }> =>
                  Promise.resolve({ client: connected }),
              }),
            }),
          );
          const now = Date.now();
          const stale = now - DEFAULT_BRANCH_FRESHNESS_TTL_MS - 60_000;
          await seedFreshness(repos[FRESH_WS], 'develop', now);
          for (const repo of [repos[MULTI_WS], repos.member, repos[REPAIR_WS]])
            await seedFreshness(repo, 'release', stale);
          git(origins[REPAIR_WS], ['symbolic-ref', 'HEAD', 'refs/heads/main']);
          git(repos[REPAIR_WS], ['remote', 'set-head', 'origin', 'develop']);

          await runtime?.shutdown();
          // unusedGit = true guarantees any direct fallback throws immediately.
          registerHandlers(() => winRoute, true);
          for (const [channel, request] of ROUTED) {
            const response = await ipc(channel, request);
            expect(response).toHaveProperty('result');
          }
          expect(asked).toHaveBeenCalledTimes(ROUTED.length);
          // A leased reader without desktop peer proof can list but cannot
          // repair a shared ref even while the owner's fence is open.
          expect(
            connected.manifest.has('operations', 'worker.git.branch.delete'),
          ).toBe(false);
          expect(originHead(repos[REPAIR_WS])).toBe(
            'refs/remotes/origin/develop',
          );
        } finally {
          await client?.close();
          await owner?.close();
          await daemon.stop('test');
          await runtime?.shutdown();
          runtime = undefined;
          registerWorkspaceTypes(new Map());
        }
      },
    );
  });

  describe('(b) typed outage refusal for admitted branch lists with zero direct fallback (daemon-git-reachability + electron-daemon-git-access)', () => {
    const directAnswer: WorkerGitBranchListResult = {
      branches: [],
      defaultBranch: 'main',
      defaultBranchSource: 'local-origin-head',
    };

    // Dev worktrees share a data root and package version. An older daemon
    // accepts the same v1 input but silently omits both remote-default effects.
    it.each([
      'attach',
      'send',
      'older build',
      'same-version dev daemon without the revision',
      'missing manifest',
      'older revision',
      'unknown revision',
      'daemon response',
    ] as const)(
      'CAN-9912 preserves the branch-list retry policy on %s',
      async (stage) => {
        const query = jest.fn((): Promise<WorkerGitBranchListResult> => {
          if (stage === 'send') return Promise.reject(electronDaemonRefusal());
          if (stage === 'daemon response')
            return Promise.reject(
              new CanopyClientError({
                kind: 'unavailable',
                message: 'declined',
                retry: { kind: 'never' },
              }),
            );
          return Promise.resolve(directAnswer);
        });
        const direct = jest.fn(() => Promise.resolve(directAnswer));
        // A Home reference resolver can run rev-parse in main.
        const repositoryPath = jest.fn(() => Promise.resolve(repos[FRESH_WS]));
        const route = track(
          createReachableDaemonGitRoute({
            inputs: {
              repositoryPath,
              hostContext: () => Promise.resolve({ authorityId }),
              connections: () => ({
                get: (): Promise<{ client: DaemonGitQueryClient }> => {
                  if (stage === 'attach')
                    return Promise.reject(electronDaemonRefusal());
                  const revisions = new Map<string, number>();
                  if (stage === 'send' || stage === 'daemon response')
                    revisions.set('worker.git.branch.list', 2);
                  if (stage === 'older revision')
                    revisions.set('worker.git.branch.list', 1);
                  if (stage === 'unknown revision')
                    revisions.set('worker.git.branch.list', 3);
                  return Promise.resolve({
                    client: {
                      signal: new AbortController().signal,
                      ...(stage !== 'missing manifest' && {
                        manifest: { schemaRevisions: revisions },
                      }),
                      identity: {
                        runtimeId: 'daemon',
                        daemonEpoch: 'epoch',
                        buildVersion:
                          stage === 'older build' || stage === 'daemon response'
                            ? '1.0.0'
                            : '2.0.0',
                      },
                      query,
                    },
                  });
                },
              }),
            },
            reachability: { isLatched: () => false, noteFallback: jest.fn() },
            createRoute: (inputs) =>
              createDaemonGitRoute({
                ...inputs,
                lifetime,
                platform: 'win32',
                workspaceType: () => 'single-repo',
                resolveWorktreeTargetIds: (projectId, worktreeId) => ({
                  projectId,
                  worktreeId,
                }),
              }),
            record: jest.fn(),
            appVersion: '2.0.0',
          }),
        );
        const hint = jest.spyOn(defaultBranchHelpers, 'readDefaultBranchHint');
        try {
          const refused = stage !== 'send' && stage !== 'daemon response';
          const requests = [checkoutScope(FRESH_WS)];
          if (refused) requests.push(referenceScope(FRESH_WS));
          for (const params of requests) {
            await expect(
              route.branchList(
                params,
                { caller: desktopCaller },
                { sender: routeSender },
                direct,
              ),
            ).rejects.toMatchObject({
              payload: {
                kind: 'unavailable',
                retry: {
                  kind: stage === 'daemon response' ? 'never' : 'same_request',
                },
              },
            });
          }
          expect(query).toHaveBeenCalledTimes(refused ? 0 : 1);
          expect(direct).not.toHaveBeenCalled();
          if (refused) {
            expect(repositoryPath).toHaveBeenCalledTimes(1);
            expect(repositoryPath).toHaveBeenCalledWith(
              checkoutScope(FRESH_WS),
            );
            expect(hint).not.toHaveBeenCalled();
          }
        } finally {
          hint.mockRestore();
        }
      },
    );

    it.each<ReadRoutePlatform>(['win32', 'linux', 'darwin'])(
      'refuses admitted branchList via createReachableDaemonGitRoute on %s without direct fallback on latch, host unavailable, attach unavailable and unanswered connection loss',
      async (platform) => {
        const makeWrapped = (overrides: {
          readonly latched?: boolean;
          readonly hostContext?: () => Promise<{ authorityId: string }>;
          readonly get?: () => Promise<{
            readonly client: DaemonGitQueryClient;
          }>;
          readonly query?: DaemonGitQueryClient['query'];
          readonly connection?: AbortController;
          readonly workspaceType?: 'single-repo' | 'cowork';
        }): {
          readonly route: DaemonGitRoute;
          readonly hostContext: jest.Mock;
          readonly get: jest.Mock;
          readonly noteFallback: jest.Mock;
          readonly record: jest.Mock;
        } => {
          const connection = overrides.connection ?? new AbortController();
          const query: DaemonGitQueryClient['query'] =
            overrides.query ?? jest.fn(() => Promise.resolve(directAnswer));
          const hostContext = jest.fn(
            overrides.hostContext ??
              ((): Promise<{ authorityId: string }> =>
                Promise.resolve({ authorityId })),
          );
          const get = jest.fn(
            overrides.get ??
              ((): Promise<{ readonly client: DaemonGitQueryClient }> =>
                Promise.resolve({
                  client: {
                    signal: connection.signal,
                    manifest: branchListManifest,
                    query,
                  },
                })),
          );
          const noteFallback = jest.fn();
          const record = jest.fn();
          const route = track(
            createReachableDaemonGitRoute({
              inputs: {
                repositoryPath: () => Promise.resolve(repos[FRESH_WS]),
                hostContext,
                connections: () => ({ get }),
              },
              reachability: {
                isLatched: () => overrides.latched === true,
                noteFallback,
              },
              createRoute: (inputs) =>
                createDaemonGitRoute({
                  lifetime,
                  selectable: undefined,
                  platform,
                  workspaceType: () => overrides.workspaceType ?? 'single-repo',
                  resolveWorktreeTargetIds: (projectId, worktreeId) => ({
                    projectId,
                    worktreeId,
                  }),
                  ...inputs,
                }),
              record,
              appVersion: '1.0.0',
            }),
          );
          return { route, hostContext, get, noteFallback, record };
        };

        // Seed a fresh hint so win32 reaches the daemon path even before (a) lands.
        await seedFreshness(repos[FRESH_WS], 'develop', Date.now());
        const params = checkoutScope(FRESH_WS);

        // 1. Health latch / W5 handoff latch
        {
          const direct = jest.fn(() => Promise.resolve(directAnswer));
          const wrapped = makeWrapped({ latched: true });
          await expect(
            wrapped.route.branchList(
              params,
              { caller: desktopCaller },
              { sender: routeSender },
              direct,
            ),
          ).rejects.toMatchObject({ payload: { kind: 'unavailable' } });
          expect(direct).not.toHaveBeenCalled();
          expect(wrapped.hostContext).not.toHaveBeenCalled();
          expect(wrapped.get).not.toHaveBeenCalled();
        }

        // 2. Host unavailable
        {
          const direct = jest.fn(() => Promise.resolve(directAnswer));
          const wrapped = makeWrapped({
            hostContext: () => Promise.reject(new Error('host unavailable')),
          });
          await expect(
            wrapped.route.branchList(
              params,
              { caller: desktopCaller },
              { sender: routeSender },
              direct,
            ),
          ).rejects.toMatchObject({ payload: { kind: 'unavailable' } });
          expect(direct).not.toHaveBeenCalled();
        }

        // 3. Attach unavailable (start_failed and connect_timeout)
        for (const reason of ['start_failed', 'connect_timeout'] as const) {
          const direct = jest.fn(() => Promise.resolve(directAnswer));
          const wrapped = makeWrapped({
            get: (): Promise<never> => {
              const attachError = new CanopyClientError({
                kind: 'unavailable',
                message: `attach ${reason}`,
                retry: { kind: 'never' },
              });
              markUnreachable(attachError, reason);
              return Promise.reject(attachError);
            },
          });
          await expect(
            wrapped.route.branchList(
              params,
              { caller: desktopCaller },
              { sender: routeSender },
              direct,
            ),
          ).rejects.toMatchObject({ payload: { kind: 'unavailable' } });
          expect(direct).not.toHaveBeenCalled();
        }

        // 4. Unanswered connection loss
        {
          const connection = new AbortController();
          const direct = jest.fn(() => Promise.resolve(directAnswer));
          const wrapped = makeWrapped({
            connection,
            query: () => {
              connection.abort();
              return Promise.reject(new Error('transport dropped'));
            },
          });
          await expect(
            wrapped.route.branchList(
              params,
              { caller: desktopCaller },
              { sender: routeSender },
              direct,
            ),
          ).rejects.toMatchObject({ payload: { kind: 'unavailable' } });
          expect(direct).not.toHaveBeenCalled();
        }

        // Non-admitted caller (remote-bridge / cowork) still takes direct cleanly.
        {
          const direct = jest.fn(() => Promise.resolve(directAnswer));
          const wrapped = makeWrapped({ latched: true });
          await expect(
            wrapped.route.branchList(
              params,
              {
                caller: {
                  ...desktopCaller,
                  clientInstanceId: 'remote-bridge:99',
                },
              },
              { sender: routeSender },
              direct,
            ),
          ).resolves.toEqual(directAnswer);
          expect(direct).toHaveBeenCalledTimes(1);
        }
      },
    );

    it('refuses admitted branchList via createDesktopDaemonGitRoute on latch, host unavailable, attach unavailable and unanswered connection loss', async () => {
      registerWorkspaceTypes(new Map([[FRESH_WS, 'single-repo']]));
      await seedFreshness(repos[FRESH_WS], 'develop', Date.now());
      const params = checkoutScope(FRESH_WS);
      const record = jest.fn();
      const noteFallback = jest.fn();

      try {
        // 1. Health latch
        {
          const direct = jest.fn(() => Promise.resolve(directAnswer));
          const route = track(
            createDesktopDaemonGitRoute({
              hostContext: () => Promise.resolve({ authorityId }),
              connections: () => ({
                get: (): Promise<never> =>
                  Promise.reject(new Error('should not dial')),
              }),
              reachability: { isLatched: () => true, noteFallback },
              lifetime,
              record,
            }),
          );
          await expect(
            route.branchList(
              params,
              { caller: desktopCaller },
              { sender: routeSender },
              direct,
            ),
          ).rejects.toMatchObject({ payload: { kind: 'unavailable' } });
          expect(direct).not.toHaveBeenCalled();
        }

        // 2. Host unavailable
        {
          const direct = jest.fn(() => Promise.resolve(directAnswer));
          const route = track(
            createDesktopDaemonGitRoute({
              hostContext: () => Promise.reject(new Error('no daemon host')),
              connections: () => ({
                get: (): Promise<never> =>
                  Promise.reject(new Error('should not dial')),
              }),
              reachability: { isLatched: () => false, noteFallback },
              lifetime,
              record,
            }),
          );
          await expect(
            route.branchList(
              params,
              { caller: desktopCaller },
              { sender: routeSender },
              direct,
            ),
          ).rejects.toMatchObject({ payload: { kind: 'unavailable' } });
          expect(direct).not.toHaveBeenCalled();
        }

        // 3. Attach unavailable
        {
          const direct = jest.fn(() => Promise.resolve(directAnswer));
          const route = track(
            createDesktopDaemonGitRoute({
              hostContext: () => Promise.resolve({ authorityId }),
              connections: () => ({
                get: (): Promise<never> => {
                  const attachError = new CanopyClientError({
                    kind: 'unavailable',
                    message: 'attach unavailable',
                    retry: { kind: 'never' },
                  });
                  markUnreachable(attachError, 'start_failed');
                  return Promise.reject(attachError);
                },
              }),
              reachability: { isLatched: () => false, noteFallback },
              lifetime,
              record,
            }),
          );
          await expect(
            route.branchList(
              params,
              { caller: desktopCaller },
              { sender: routeSender },
              direct,
            ),
          ).rejects.toMatchObject({ payload: { kind: 'unavailable' } });
          expect(direct).not.toHaveBeenCalled();
        }

        // 4. Unanswered connection loss
        {
          const connection = new AbortController();
          const direct = jest.fn(() => Promise.resolve(directAnswer));
          const route = track(
            createDesktopDaemonGitRoute({
              hostContext: () => Promise.resolve({ authorityId }),
              connections: () => ({
                get: (): Promise<{ client: DaemonGitQueryClient }> =>
                  Promise.resolve({
                    client: {
                      signal: connection.signal,
                      manifest: branchListManifest,
                      query: () => {
                        connection.abort();
                        return Promise.reject(new Error('socket closed'));
                      },
                    },
                  }),
              }),
              reachability: { isLatched: () => false, noteFallback },
              lifetime,
              record,
            }),
          );
          await expect(
            route.branchList(
              params,
              { caller: desktopCaller },
              { sender: routeSender },
              direct,
            ),
          ).rejects.toMatchObject({ payload: { kind: 'unavailable' } });
          expect(direct).not.toHaveBeenCalled();
        }
      } finally {
        registerWorkspaceTypes(new Map());
      }
    });

    it('refuses admitted branchList via getDesktopDaemonGitRoute during W5 handoff and health latch with zero direct fallback', async () => {
      registerWorkspaceTypes(new Map([[FRESH_WS, 'single-repo']]));
      await seedFreshness(repos[FRESH_WS], 'develop', Date.now());
      const params = checkoutScope(FRESH_WS);
      const health = getElectronDaemonHealth();
      const healthSpy = jest.spyOn(health, 'isLatched').mockReturnValue(false);
      const w5Spy = jest
        .spyOn(electronDaemonAccess, 'isElectronW5HandoffPending')
        .mockReturnValue(true);
      try {
        const direct = jest.fn(() => Promise.resolve(directAnswer));
        const singleton = getDesktopDaemonGitRoute();

        // W5 handoff pending -> typed unavailable, zero direct fallback.
        await expect(
          singleton.branchList(
            params,
            { caller: desktopCaller },
            { sender: routeSender },
            direct,
          ),
        ).rejects.toMatchObject({ payload: { kind: 'unavailable' } });
        expect(direct).not.toHaveBeenCalled();

        // Health latched -> typed unavailable, zero direct fallback.
        w5Spy.mockReturnValue(false);
        healthSpy.mockReturnValue(true);
        await expect(
          singleton.branchList(
            params,
            { caller: desktopCaller },
            { sender: routeSender },
            direct,
          ),
        ).rejects.toMatchObject({ payload: { kind: 'unavailable' } });
        expect(direct).not.toHaveBeenCalled();
      } finally {
        w5Spy.mockRestore();
        healthSpy.mockRestore();
        registerWorkspaceTypes(new Map());
      }
    });
  });

  describe('(c) freshness and origin/HEAD repair has a single writer in the daemon', () => {
    (process.platform === 'win32' ? it.skip.each : it.each)([
      'linux',
      'win32',
    ] as const)(
      'repairs divergent origin/HEAD and records freshness exclusively in the daemon on %s with zero main-process writes',
      async (platform) => {
        registerWorkspaceTypes(
          new Map([
            [REPAIR_WS, 'single-repo'],
            [OFFLINE_WS, 'single-repo'],
          ]),
        );
        chmodSync(dataDir, 0o700);
        const ownerSecret = randomBytes(32);
        let owner: FenceOwner | undefined;
        const daemon = await startCanopyDaemon({
          ownerSecret,
          dataRoot: dataDir,
          runtimeMode: 'dev',
          buildVersion: 'test',
          brandId: 'canopy',
          secureDataRoot: join(dir, `secure-can9912-d1-${platform}`),
          coworkManagedDirName: '.canopy',
          environment: {
            HOME: dir,
            TMPDIR: tmpdir(),
            PATH: process.env.PATH ?? '/usr/bin:/bin:/usr/sbin:/sbin',
          },
        });
        let client: ElectronDaemonClient | undefined;
        const mainRecordSpy = jest.spyOn(
          freshnessStore,
          'recordGitDefaultBranch',
        );
        const mainRepairSpy = jest.spyOn(
          gitHelpers,
          'setLocalRemoteHeadBranch',
        );
        const mainEffectsSpy = jest.spyOn(
          defaultBranchHelpers,
          'applyDefaultBranchEffects',
        );
        try {
          owner = await openFenceOwner({
            daemon,
            dataRoot: dataDir,
            secret: ownerSecret,
          });
          client = await connectCanopyClient({
            desktopPeerProof: (id) =>
              createCanopyDesktopPeerProof(
                ownerSecret,
                id,
                createHash('sha256').update(dataDir).digest('hex'),
              ),
            endpoint: {
              kind: 'socket',
              path: daemon.descriptor.endpoint.path,
              auth: {
                secret: readFileSync(daemon.descriptor.tokenRef, 'utf8'),
                dataRootHash: createHash('sha256')
                  .update(dataDir)
                  .digest('hex'),
              },
            },
            clientName: `can9912-single-writer-${platform}`,
            clientVersion: '0',
            definitions: ELECTRON_DAEMON_DEFINITIONS,
          });
          await client.instruction('core.client.lease.acquire', {
            clientInstanceId: `can9912-single-writer-${platform}`,
            interfaceKind: 'desktop',
            label: `CAN-9912 single writer (${platform})`,
            interactive: true,
            foreground: true,
            renewalIntervalMs: 15_000,
            _meta: {
              idempotencyKey: `can9912-single-writer-lease-${platform}`,
            },
          });
          const { authorityId: daemonAuthority } =
            await deriveLocalAuthorityIdentity(
              { brandId: 'canopy', dataRoot: dataDir },
              hostLocalAuthorityObservation(),
            );
          const connected = client;
          const routed = track(
            createDaemonGitRoute({
              lifetime,
              selectable: undefined,
              platform,
              workspaceType: getWorkspaceType,
              resolveWorktreeTargetIds,
              workspaceManifestReadable,
              repositoryPath: resolveRepository,
              hostContext: () =>
                Promise.resolve({ authorityId: daemonAuthority }),
              connections: () => ({
                get: (): Promise<{ client: ElectronDaemonClient }> =>
                  Promise.resolve({ client: connected }),
              }),
            }),
          );

          // Seed stale freshness and diverged local origin/HEAD before spying.
          const stale = Date.now() - DEFAULT_BRANCH_FRESHNESS_TTL_MS - 60_000;
          await seedFreshness(repos[REPAIR_WS], 'release', stale);
          git(origins[REPAIR_WS], ['symbolic-ref', 'HEAD', 'refs/heads/main']);
          git(repos[REPAIR_WS], ['remote', 'set-head', 'origin', 'develop']);
          mainRecordSpy.mockClear();
          mainRepairSpy.mockClear();
          mainEffectsSpy.mockClear();

          await runtime?.shutdown();
          registerHandlers(() => routed, true);

          // A reference read names no checkout. A hold on any recorded
          // worktree still protects the shared remote-tracking ref.
          await owner.republish([
            {
              workspaceId: REPAIR_WS,
              worktreeId: worktreeUuid(REPAIR_WS, WORKTREE),
              hold: 'archive',
            },
          ]);
          await expect(
            connected.query('worker.git.branch.list', {
              scope: { workspaceId: REPAIR_WS },
              repository: { kind: 'reference' },
              recordRemoteDefault: true,
            }),
          ).resolves.toMatchObject({
            defaultBranchSource: 'remote',
            defaultBranch: 'main',
          });
          expect(originHead(repos[REPAIR_WS])).toBe(
            'refs/remotes/origin/develop',
          );
          await owner.republish();
          // A local cancellation must reach the daemon on the live socket.
          // Block immediately before recording, then after the file commits.
          // A second reply on that socket proves the cancel frame was consumed.
          for (const phase of ['before', 'after'] as const) {
            await seedFreshness(repos[REPAIR_WS], 'release', stale);
            const before = freshnessBytes();
            const entered = Promise.withResolvers<AbortSignal | undefined>();
            const release = Promise.withResolvers<void>();
            const controller = new AbortController();
            const record = daemonFreshness.recordGitDefaultBranchAt;
            const blocked = jest
              .spyOn(daemonFreshness, 'recordGitDefaultBranchAt')
              .mockImplementationOnce(async (file, args) => {
                if (phase === 'after') await record(file, args);
                entered.resolve(args.signal);
                // The caller now settles only after the daemon answers, so
                // the daemon's own cancellation also ends the pause.
                const { signal } = args;
                await Promise.race([
                  release.promise,
                  new Promise<void>((resolve) => {
                    if (!signal || signal.aborted) resolve();
                    else
                      signal.addEventListener('abort', () => resolve(), {
                        once: true,
                      });
                  }),
                ]);
                if (phase === 'before') await record(file, args);
              });
            try {
              const pending = connected.query(
                'worker.git.branch.list',
                {
                  ...referenceScope(REPAIR_WS),
                  recordRemoteDefault: true,
                },
                { signal: controller.signal },
              );
              const daemonSignal = await Promise.race([
                entered.promise,
                pending.then(() => {
                  throw new Error('Expected a pending daemon write');
                }),
              ]);
              controller.abort();
              await expect(pending).rejects.toMatchObject({
                payload: { kind: 'cancelled' },
              });
              await connected.query('worker.git.branch.list', {
                ...referenceScope(REPAIR_WS),
                allowRemoteLookup: false,
              });
              release.resolve();
              // A new hold waits for the admitted repair to release the fence.
              await owner.republish([
                {
                  workspaceId: REPAIR_WS,
                  worktreeId: worktreeUuid(REPAIR_WS, WORKTREE),
                  hold: 'archive',
                },
              ]);
              await owner.republish();
              expect(daemonSignal?.aborted).toBe(true);
              if (phase === 'before') expect(freshnessBytes()).toBe(before);
              else expect(freshnessBytes()).not.toBe(before);
              expect(originHead(repos[REPAIR_WS])).toBe(
                'refs/remotes/origin/develop',
              );
            } finally {
              release.resolve();
              blocked.mockRestore();
            }
          }
          // CAN-9912 Run 4: a write already started when the cancel lands
          // and that does not stop for it holds the caller's cancellation
          // through both dispatchers until it has drained.
          {
            await seedFreshness(repos[REPAIR_WS], 'release', stale);
            const before = freshnessBytes();
            const entered = Promise.withResolvers<void>();
            const drain = Promise.withResolvers<void>();
            const controller = new AbortController();
            let drained = false;
            const record = daemonFreshness.recordGitDefaultBranchAt;
            const held = jest
              .spyOn(daemonFreshness, 'recordGitDefaultBranchAt')
              .mockImplementationOnce(async (file, args) => {
                entered.resolve();
                await drain.promise;
                // Past its last abort check, the write commits regardless.
                try {
                  await record(file, { ...args, signal: undefined });
                } finally {
                  drained = true;
                }
              });
            try {
              let settled = false;
              const pending = connected.query(
                'worker.git.branch.list',
                {
                  ...referenceScope(REPAIR_WS),
                  recordRemoteDefault: true,
                },
                { signal: controller.signal },
              );
              void pending.then(
                () => (settled = true),
                () => (settled = true),
              );
              await Promise.race([
                entered.promise,
                pending.then(() => {
                  throw new Error('Expected a pending daemon write');
                }),
              ]);
              controller.abort();
              // A sibling reply proves the cancel frame was consumed.
              await connected.query('worker.git.branch.list', {
                ...referenceScope(REPAIR_WS),
                allowRemoteLookup: false,
              });
              await new Promise((resolve) => setTimeout(resolve, 100));
              expect(settled).toBe(false);
              expect(drained).toBe(false);
              drain.resolve();
              await expect(pending).rejects.toMatchObject({
                payload: { kind: 'cancelled' },
              });
              expect(drained).toBe(true);
              expect(freshnessBytes()).not.toBe(before);
              // The repair after it still sees the cancel and never starts.
              expect(originHead(repos[REPAIR_WS])).toBe(
                'refs/remotes/origin/develop',
              );
            } finally {
              drain.resolve();
              held.mockRestore();
            }
          }
          await seedFreshness(repos[REPAIR_WS], 'release', stale);
          mainRecordSpy.mockClear();

          // Cold/stale branch list through daemon: daemon repairs origin/HEAD
          // and records freshness; main process performs zero writes.
          const first = await ipc(IPC_CHANNELS.worktreeListBranches, {
            projectId: REPAIR_WS,
            worktreeId: worktreeUuid(REPAIR_WS, WORKTREE),
          });
          expect(first).toMatchObject({
            result: { defaultBranch: 'main' },
          });
          expect(mainRecordSpy).not.toHaveBeenCalled();
          expect(mainRepairSpy).not.toHaveBeenCalled();
          expect(mainEffectsSpy).not.toHaveBeenCalled();
          expect(originHead(repos[REPAIR_WS])).toBe('refs/remotes/origin/main');

          // Change origin HEAD to develop while the daemon's recorded freshness
          // is still within TTL: a second read uses the daemon's fresh hint
          // without overwriting origin/HEAD or invoking any main writer.
          git(origins[REPAIR_WS], [
            'symbolic-ref',
            'HEAD',
            'refs/heads/develop',
          ]);
          const second = await ipc(IPC_CHANNELS.homeListBranchTargets, {
            workspaceId: REPAIR_WS,
          });
          expect(second).toMatchObject({
            result: { supported: true, defaultBranch: 'main' },
          });
          expect(originHead(repos[REPAIR_WS])).toBe('refs/remotes/origin/main');
          expect(mainRecordSpy).not.toHaveBeenCalled();
          expect(mainRepairSpy).not.toHaveBeenCalled();
          expect(mainEffectsSpy).not.toHaveBeenCalled();
        } finally {
          git(origins[REPAIR_WS], ['symbolic-ref', 'HEAD', 'refs/heads/main']);
          mainRecordSpy.mockRestore();
          mainRepairSpy.mockRestore();
          mainEffectsSpy.mockRestore();
          await client?.close();
          await owner?.close();
          await daemon.stop('test');
          await runtime?.shutdown();
          runtime = undefined;
          registerWorkspaceTypes(new Map());
        }
      },
    );

    // CAN-9912 Run 3: a caller sees its cancellation settle only once the
    // daemon has it. A cancel that lands while the repair is selecting Git
    // (its last wait before spawning) launches nothing, and nothing started
    // for the request is still running when the caller's promise settles.
    (process.platform === 'win32' ? it.skip : it)(
      'settles a cancelled branch list only after the daemon has the cancel, so no repair starts after it and none outlives it',
      async () => {
        registerWorkspaceTypes(new Map([[REPAIR_WS, 'single-repo']]));
        chmodSync(dataDir, 0o700);
        const ownerSecret = randomBytes(32);
        let owner: FenceOwner | undefined;
        // The daemon-side request signal, captured where the freshness write
        // starts; selection for the repair waits until it aborts.
        let requestSignal: AbortSignal | undefined;
        let pauseSelection = false;
        const selecting = Promise.withResolvers<void>();
        const selections: string[] = [];
        const daemon = await startCanopyDaemon({
          ownerSecret,
          dataRoot: dataDir,
          runtimeMode: 'dev',
          buildVersion: 'test',
          brandId: 'canopy',
          secureDataRoot: join(dir, 'secure-can9912-d3'),
          coworkManagedDirName: '.canopy',
          environment: {
            HOME: dir,
            TMPDIR: tmpdir(),
            PATH: process.env.PATH ?? '/usr/bin:/bin:/usr/sbin:/sbin',
          },
          createGitHost: (hostOptions) => {
            const host = createGitReadHost(hostOptions);
            return {
              ...host,
              selectWriteExecutable: async (
                readSaved,
                signal,
              ): Promise<string> => {
                const executable = await host.selectWriteExecutable(
                  readSaved,
                  signal,
                );
                if (pauseSelection) {
                  pauseSelection = false;
                  selecting.resolve();
                  const cancelled = requestSignal;
                  if (cancelled && !cancelled.aborted)
                    await new Promise<void>((resolve) =>
                      cancelled.addEventListener('abort', () => resolve(), {
                        once: true,
                      }),
                    );
                }
                selections.push(executable);
                return executable;
              },
            };
          },
        });
        let client: ElectronDaemonClient | undefined;
        const record = daemonFreshness.recordGitDefaultBranchAt;
        const recording = jest
          .spyOn(daemonFreshness, 'recordGitDefaultBranchAt')
          .mockImplementation(async (file, args) => {
            requestSignal = args.signal;
            await record(file, args);
          });
        try {
          owner = await openFenceOwner({
            daemon,
            dataRoot: dataDir,
            secret: ownerSecret,
          });
          await owner.republish();
          client = await connectCanopyClient({
            desktopPeerProof: (id) =>
              createCanopyDesktopPeerProof(
                ownerSecret,
                id,
                createHash('sha256').update(dataDir).digest('hex'),
              ),
            endpoint: {
              kind: 'socket',
              path: daemon.descriptor.endpoint.path,
              auth: {
                secret: readFileSync(daemon.descriptor.tokenRef, 'utf8'),
                dataRootHash: createHash('sha256')
                  .update(dataDir)
                  .digest('hex'),
              },
            },
            clientName: 'can9912-cancel-receipt',
            clientVersion: '0',
            definitions: ELECTRON_DAEMON_DEFINITIONS,
          });
          await client.instruction('core.client.lease.acquire', {
            clientInstanceId: 'can9912-cancel-receipt',
            interfaceKind: 'desktop',
            label: 'CAN-9912 cancel receipt',
            interactive: true,
            foreground: true,
            renewalIntervalMs: 15_000,
            _meta: { idempotencyKey: 'can9912-cancel-receipt-lease' },
          });
          const stale = Date.now() - DEFAULT_BRANCH_FRESHNESS_TTL_MS - 60_000;
          await seedFreshness(repos[REPAIR_WS], 'release', stale);
          git(origins[REPAIR_WS], ['symbolic-ref', 'HEAD', 'refs/heads/main']);
          git(repos[REPAIR_WS], ['remote', 'set-head', 'origin', 'develop']);
          selections.length = 0;
          pauseSelection = true;
          const controller = new AbortController();
          const pending = client.query(
            'worker.git.branch.list',
            { ...referenceScope(REPAIR_WS), recordRemoteDefault: true },
            { signal: controller.signal },
          );
          await Promise.race([
            selecting.promise,
            pending.then(() => {
              throw new Error('Expected the repair to wait on Git selection');
            }),
          ]);
          controller.abort();
          await expect(pending).rejects.toMatchObject({
            payload: { kind: 'cancelled' },
          });
          // Receipt: the daemon's request was already cancelled.
          expect(requestSignal?.aborted).toBe(true);
          // Settled: selection finished, and no repair ran or is running.
          expect(selections).toHaveLength(1);
          expect(originHead(repos[REPAIR_WS])).toBe(
            'refs/remotes/origin/develop',
          );
          // The connection stays usable, and nothing launches later.
          await client.query('worker.git.branch.list', {
            ...referenceScope(REPAIR_WS),
            allowRemoteLookup: false,
          });
          expect(selections).toHaveLength(1);
          expect(originHead(repos[REPAIR_WS])).toBe(
            'refs/remotes/origin/develop',
          );
        } finally {
          pauseSelection = false;
          recording.mockRestore();
          git(repos[REPAIR_WS], ['remote', 'set-head', 'origin', 'main']);
          await client?.close();
          await owner?.close();
          await daemon.stop('test');
          registerWorkspaceTypes(new Map());
        }
      },
    );

    (process.platform === 'win32' ? it.skip : it)(
      'serializes concurrent cold daemon repairs with zero main writes and writes nothing on unreachable origin',
      async () => {
        registerWorkspaceTypes(
          new Map([
            [REPAIR_WS, 'single-repo'],
            [OFFLINE_WS, 'single-repo'],
          ]),
        );
        chmodSync(dataDir, 0o700);
        const ownerSecret = randomBytes(32);
        let owner: FenceOwner | undefined;
        const daemon = await startCanopyDaemon({
          ownerSecret,
          dataRoot: dataDir,
          runtimeMode: 'dev',
          buildVersion: 'test',
          brandId: 'canopy',
          secureDataRoot: join(dir, 'secure-can9912-d2'),
          coworkManagedDirName: '.canopy',
          environment: {
            HOME: dir,
            TMPDIR: tmpdir(),
            PATH: process.env.PATH ?? '/usr/bin:/bin:/usr/sbin:/sbin',
          },
        });
        let client: ElectronDaemonClient | undefined;
        const mainRecordSpy = jest.spyOn(
          freshnessStore,
          'recordGitDefaultBranch',
        );
        const mainRepairSpy = jest.spyOn(
          gitHelpers,
          'setLocalRemoteHeadBranch',
        );
        const mainEffectsSpy = jest.spyOn(
          defaultBranchHelpers,
          'applyDefaultBranchEffects',
        );
        try {
          owner = await openFenceOwner({
            daemon,
            dataRoot: dataDir,
            secret: ownerSecret,
          });
          client = await connectCanopyClient({
            desktopPeerProof: (id) =>
              createCanopyDesktopPeerProof(
                ownerSecret,
                id,
                createHash('sha256').update(dataDir).digest('hex'),
              ),
            endpoint: {
              kind: 'socket',
              path: daemon.descriptor.endpoint.path,
              auth: {
                secret: readFileSync(daemon.descriptor.tokenRef, 'utf8'),
                dataRootHash: createHash('sha256')
                  .update(dataDir)
                  .digest('hex'),
              },
            },
            clientName: 'can9912-single-writer-concurrent',
            clientVersion: '0',
            definitions: ELECTRON_DAEMON_DEFINITIONS,
          });
          await client.instruction('core.client.lease.acquire', {
            clientInstanceId: 'can9912-single-writer-concurrent',
            interfaceKind: 'desktop',
            label: 'CAN-9912 concurrent single writer',
            interactive: true,
            foreground: true,
            renewalIntervalMs: 15_000,
            _meta: { idempotencyKey: 'can9912-single-writer-concurrent-lease' },
          });
          const { authorityId: daemonAuthority } =
            await deriveLocalAuthorityIdentity(
              { brandId: 'canopy', dataRoot: dataDir },
              hostLocalAuthorityObservation(),
            );
          const connected = client;
          const winRoute = track(
            createDaemonGitRoute({
              lifetime,
              selectable: undefined,
              platform: 'win32',
              workspaceType: getWorkspaceType,
              resolveWorktreeTargetIds,
              workspaceManifestReadable,
              repositoryPath: resolveRepository,
              hostContext: () =>
                Promise.resolve({ authorityId: daemonAuthority }),
              connections: () => ({
                get: (): Promise<{ client: ElectronDaemonClient }> =>
                  Promise.resolve({ client: connected }),
              }),
            }),
          );

          const stale = Date.now() - DEFAULT_BRANCH_FRESHNESS_TTL_MS - 60_000;
          await seedFreshness(repos[REPAIR_WS], 'release', stale);
          git(origins[REPAIR_WS], ['symbolic-ref', 'HEAD', 'refs/heads/main']);
          git(repos[REPAIR_WS], ['remote', 'set-head', 'origin', 'develop']);
          const offlineHeadBefore = originHead(repos[OFFLINE_WS]);
          mainRecordSpy.mockClear();
          mainRepairSpy.mockClear();
          mainEffectsSpy.mockClear();

          await runtime?.shutdown();
          registerHandlers(() => winRoute, true);

          const [a, b] = await Promise.all([
            ipc(IPC_CHANNELS.worktreeListBranches, {
              projectId: REPAIR_WS,
              worktreeId: worktreeUuid(REPAIR_WS, WORKTREE),
            }),
            ipc(IPC_CHANNELS.homeListBranchTargets, {
              workspaceId: REPAIR_WS,
            }),
          ]);
          expect(a).toMatchObject({ result: { defaultBranch: 'main' } });
          expect(b).toMatchObject({
            result: { supported: true, defaultBranch: 'main' },
          });
          expect(originHead(repos[REPAIR_WS])).toBe('refs/remotes/origin/main');
          expect(mainRecordSpy).not.toHaveBeenCalled();
          expect(mainRepairSpy).not.toHaveBeenCalled();
          expect(mainEffectsSpy).not.toHaveBeenCalled();

          // Unreachable origin: local branches still return, no origin/HEAD mutation.
          const offline = await ipc(IPC_CHANNELS.worktreeListBranches, {
            projectId: OFFLINE_WS,
            worktreeId: worktreeUuid(OFFLINE_WS, WORKTREE),
          });
          expect(offline).toHaveProperty('result');
          expect(originHead(repos[OFFLINE_WS])).toBe(offlineHeadBefore);
          expect(mainRecordSpy).not.toHaveBeenCalled();
          expect(mainRepairSpy).not.toHaveBeenCalled();
          expect(mainEffectsSpy).not.toHaveBeenCalled();
        } finally {
          mainRecordSpy.mockRestore();
          mainRepairSpy.mockRestore();
          mainEffectsSpy.mockRestore();
          await client?.close();
          await owner?.close();
          await daemon.stop('test');
          await runtime?.shutdown();
          runtime = undefined;
          registerWorkspaceTypes(new Map());
        }
      },
    );
  });
});

// CAN-9913: exercise admission and transport together, before the route
// normalizes failures into its legacy Git error vocabulary.
describe('CAN-9913 selected Git reads', () => {
  const scope = { workspaceId: 'ws', worktreeId: 'wt' };
  const repoId = WORKSPACE_ROOT_REPO_ID;
  const facts = { ...scope, repoId };
  const context = { caller: desktopCaller };
  const request = { sender: new FakeSender(1) };
  const outage = {
    payload: {
      kind: 'unavailable',
      code: 'worker.git.daemonUnavailable',
      retry: { kind: 'same_request' },
    },
  };
  const lifetime = createElectronDaemonCallerLifetime();
  const routes: DaemonGitRoute[] = [];
  beforeAll(async () => {
    await runtime?.shutdown();
    registerHandlers();
  });
  afterEach(() => {
    routes.splice(0).forEach((route) => route.dispose());
    jest.restoreAllMocks();
  });
  afterAll(() => lifetime.disposeAll());

  function fixture(
    platform: ReadRoutePlatform,
    fault: string,
  ): {
    readonly route: DaemonGitRoute;
    readonly hostContext: jest.Mock;
    readonly query: jest.Mock;
    readonly noteFallback: jest.Mock;
    readonly latched: jest.Mock;
    readonly owner: AbortController;
  } {
    const session = new AbortController();
    const owner = new AbortController();
    const latched = jest.fn(() => fault === 'latch');
    const hostContext = jest.fn(() =>
      fault === 'host'
        ? Promise.reject(new Error('host setup'))
        : Promise.resolve({ authorityId: 'daemon' }),
    );
    const lease = async (): Promise<never> => {
      const { DAEMON_LEASE_REQUIRED_MESSAGE } =
        await import('@canopy/core-runtime');
      throw new CanopyOperationError({
        kind: 'not_found',
        message: DAEMON_LEASE_REQUIRED_MESSAGE,
        retry: { kind: 'never' },
      });
    };
    const query = jest.fn(async (): Promise<unknown> => {
      if (fault === 'query lease') return lease();
      if (fault === 'deadline_exceeded') return new Promise(() => {});
      if (fault === 'cancelled') owner.abort();
      if (fault === 'lost' || fault === 'cancelled') session.abort();
      throw new CanopyOperationError({
        kind: 'not_found',
        message: 'Missing repository.',
        retry: { kind: 'never' },
      });
    });
    const get = jest.fn(async () => {
      if (fault === 'dial') {
        const { markUnreachable } =
          await import('../canopy-runtime/electron-daemon-connection');
        throw markUnreachable(new Error('dial'), 'connect_timeout');
      }
      if (fault === 'lease') return lease();
      if (fault === 'closed') session.abort();
      // CAN-9912: branch lists check the attached session's exact revision.
      return {
        client: { signal: session.signal, manifest: branchListManifest, query },
      };
    });
    const noteFallback = jest.fn();
    const route = createReachableDaemonGitRoute({
      inputs: {
        hostContext,
        connections: () => ({ get }),
        repositoryPath: () => Promise.resolve(dir),
      },
      reachability: { isLatched: latched, noteFallback },
      createRoute: (inputs) =>
        createDaemonGitRoute({
          ...inputs,
          platform,
          lifetime,
          workspaceType: () => 'single-repo',
          resolveWorktreeTargetIds: (projectId, worktreeId) => ({
            projectId,
            worktreeId,
          }),
          workspaceManifestReadable: () => Promise.resolve(true),
          diffRepositoryPath: ({ scope: target, repoId }) =>
            Promise.resolve(
              target.workspaceId === 'ws' ||
                !target.workspaceId ||
                !target.worktreeId
                ? dir
                : resolveWorktreeRepoPath({
                    projectId: target.workspaceId,
                    worktreeId: target.worktreeId,
                    repoId,
                  }),
            ),
          diffScopeAdmitted: () => Promise.resolve(true),
          execution: () => ({ childEnvironment: {} }),
          queryDeadlineMs: fault === 'deadline_exceeded' ? 25 : 60000,
        }),
      appVersion: undefined,
      record: jest.fn(),
    });
    routes.push(route);
    return { route, hostContext, query, noteFallback, latched, owner };
  }

  const reads = [
    'branchList',
    'worktreeHealth',
    'changeSet',
    'remoteGet',
    'mergeBase',
    'branchPublication',
    'executable',
  ] as const;
  const faults = [
    'latch',
    'host',
    'dial',
    'closed',
    'lost',
    'lease',
    'query lease',
    'cancelled',
    'deadline_exceeded',
    'not_found',
  ];
  describe.each<ReadRoutePlatform>(['darwin', 'linux', 'win32'])(
    'outage matrix on %s',
    (platform) => {
      it.each(
        reads.flatMap((read) => faults.map((fault) => ({ read, fault }))),
      )('$read / $fault', async ({ read, fault }) => {
        const f = fixture(platform, fault);
        const direct = jest.fn(() =>
          Promise.reject(new Error('unexpected local read')),
        );
        const req = { ...request, owner: f.owner.signal };
        const route = f.route;
        const run: Record<(typeof reads)[number], () => Promise<unknown>> = {
          branchList: () =>
            route.branchList(
              {
                scope,
                repository: { kind: 'checkout' },
                allowRemoteLookup: false,
              },
              context,
              req,
              direct,
            ),
          worktreeHealth: () =>
            route.worktreeHealth({ scope }, context, req, direct),
          changeSet: () =>
            route.changeSet(
              { scope, repoId, base: 'HEAD', head: 'WORKTREE' },
              dir,
              context,
              req,
              direct,
            ),
          remoteGet: () =>
            route.remoteGet(
              {
                scope: { workspaceId: 'ws' },
                repository: { kind: 'recorded' },
              },
              context,
              req,
              direct,
            ),
          mergeBase: () =>
            route.mergeBase(
              { scope: facts, candidates: ['refs/heads/main'] },
              dir,
              context,
              req,
              direct,
            ),
          branchPublication: () =>
            route.branchPublication(
              { scope: facts },
              dir,
              context,
              req,
              direct,
            ),
          executable: () =>
            route.executable({ recheck: false }, context, req, direct),
        };
        const preserved = [
          'cancelled',
          'deadline_exceeded',
          'not_found',
        ].includes(fault);
        await expect(run[read]()).rejects.toMatchObject(
          preserved ? { payload: { kind: fault } } : outage,
        );
        expect(direct).not.toHaveBeenCalled();
        if (fault === 'latch') expect(f.hostContext).not.toHaveBeenCalled();
        if (
          fault === 'dial' ||
          fault === 'host' ||
          fault === 'lost' ||
          fault === 'closed'
        )
          expect(f.noteFallback).toHaveBeenCalledTimes(1);
        else expect(f.noteFallback).not.toHaveBeenCalled();
      });
    },
  );
  // CAN-9912 (Ruling 18:45): no Windows hint keeps a latched list local.
  it.each(['cold', 'stale', 'warm'])(
    'refuses a latched Windows list with a %s hint',
    async (hint) => {
      const f = fixture('win32', 'latch');
      jest
        .spyOn(defaultBranchHelpers, 'readDefaultBranchHint')
        .mockResolvedValue(
          hint === 'cold'
            ? null
            : {
                defaultBranch: 'main',
                resolvedAt: new Date(
                  Date.now() -
                    (hint === 'warm' ? 0 : DEFAULT_BRANCH_FRESHNESS_TTL_MS),
                ).toISOString(),
              },
        );
      const result: WorkerGitBranchListResult = {
        branches: [],
        defaultBranch: 'main',
        defaultBranchSource: 'remote',
      };
      const direct = jest.fn(() => Promise.resolve(result));
      const read = f.route.branchList(
        { scope, repository: { kind: 'checkout' } },
        context,
        request,
        direct,
      );
      await expect(read).rejects.toMatchObject(outage);
      expect(direct).not.toHaveBeenCalled();
      expect(f.hostContext).not.toHaveBeenCalled();
    },
  );

  async function checkStartupRecovery(batched: boolean): Promise<void> {
    const { JSDOM } = await import('jsdom');
    const dom = new JSDOM('<div></div>', { url: 'https://localhost' });
    const restore = ['window', 'document', 'IS_REACT_ACT_ENVIRONMENT'].map(
      (key) => [key, Object.getOwnPropertyDescriptor(globalThis, key)] as const,
    );
    const status = { state: 'ok', retry: 'idle', sequence: 2 };
    const probe = jest
      .fn()
      .mockRejectedValueOnce(new Error('offline'))
      .mockRejectedValueOnce(new Error('lease pending'))
      .mockResolvedValue({ required: true, ready: true });
    Object.assign(dom.window, {
      platform: 'win32',
      appErrors: {
        resolveOperationFailure: () => ({
          status: 'unavailable',
          code: 'worker.git.daemonUnavailable',
          effects: 'none',
          retry: { kind: 'same_request' },
        }),
      },
      api: {
        getGitExecutableStatus: probe,
        backgroundService: {
          getStatus: () => Promise.resolve(status),
          onStatusChanged: () => (): void => undefined,
        },
      },
    });
    for (const [key, value] of Object.entries({
      window: dom.window,
      document: dom.window.document,
      IS_REACT_ACT_ENVIRONMENT: !batched,
    }))
      Object.defineProperty(globalThis, key, { configurable: true, value });
    try {
      const { act, createElement } = await import('react');
      const { createRoot } = await import('react-dom/client');
      const { useWindowsGitRequirement, resolveStartupGateView } =
        await import('../../renderer/src/hooks/useWindowsGitRequirement');
      const container = dom.window.document.body;
      const root = createRoot(container);
      function Gate(): string {
        return resolveStartupGateView(true, useWindowsGitRequirement().state);
      }
      if (batched) {
        // Normal React scheduling can batch checking and a fast refusal
        // into one commit. act() flushes the intermediate state instead.
        try {
          root.render(createElement(Gate));
          const deadline = Date.now() + 3000;
          while (container.textContent !== 'app' && Date.now() < deadline) {
            await new Promise((resolve) => setTimeout(resolve, 10));
          }
          expect(probe).toHaveBeenCalledTimes(3);
          expect(container.textContent).toBe('app');
        } finally {
          root.unmount();
          await new Promise<void>((resolve) => setImmediate(resolve));
        }
        return;
      }
      jest.useFakeTimers();
      try {
        await act(async () => {
          root.render(createElement(Gate));
          await Promise.resolve();
        });
        expect(container.textContent).toBe('service-unavailable');
        expect(probe).toHaveBeenCalledTimes(2);
        // Lease activation emits no second health sequence.
        await act(async () => {
          await jest.advanceTimersByTimeAsync(5000);
        });
        expect(container.textContent).toBe('app');
        expect(probe).toHaveBeenCalledTimes(3);
      } finally {
        act(() => root.unmount());
        jest.useRealTimers();
      }
    } finally {
      dom.window.close();
      for (const [key, descriptor] of restore) {
        if (descriptor) Object.defineProperty(globalThis, key, descriptor);
        else Reflect.deleteProperty(globalThis, key);
      }
    }
  }

  it('resumes startup when the lease activates after the healthy push', () =>
    checkStartupRecovery(false));

  it('resumes startup after a fast lease refusal batched with checking', () =>
    checkStartupRecovery(true));

  it('keeps the newer diff sample when the older reader finishes last', async () => {
    const { removeCachedWorktreeDiffStats, getCachedWorktreeDiffStats } =
      await import('../services/worktree-diff-stats-cache');
    const id = worktreeUuid(FRESH_WS, WORKTREE);
    removeCachedWorktreeDiffStats(FRESH_WS, id);
    const started = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const older = refreshWorktreeDiffStats(FRESH_WS, id, async () => {
      started.resolve();
      await release.promise;
      return { insertions: 4, deletions: 1 };
    });
    await Promise.race([started.promise, older]);
    const newer = refreshWorktreeDiffStats(FRESH_WS, id, () =>
      Promise.resolve({ insertions: 12, deletions: 2 }),
    );
    try {
      await expect(newer).resolves.toMatchObject({ insertions: 12 });
    } finally {
      release.resolve();
      await older;
    }
    expect(getCachedWorktreeDiffStats(FRESH_WS, id)).toEqual(await newer);
  });

  it.each(['full', 'diff_only', 'removed'] as const)(
    'fences a late full batch after a newer sample or removal (%s)',
    async (next) => {
      const dispatch = await import('../canopy-runtime/worker-git-dispatch');
      const { invalidateWorktreeStats } =
        await import('../lib/worktree-service');
      const { removeCachedWorktreeDiffStats, getCachedWorktreeDiffStats } =
        await import('../services/worktree-diff-stats-cache');
      const id = worktreeUuid(FRESH_WS, WORKTREE);
      invalidateWorktreeStats(FRESH_WS, id);
      removeCachedWorktreeDiffStats(FRESH_WS, id);
      const handler = mockHandlers.get(IPC_CHANNELS.worktreeDiffStatsBatch);
      if (!handler) throw new Error('batch handler missing');
      const batch = (mode: 'full' | 'diff_only'): Promise<unknown> =>
        handler(request, {
          worktrees: [{ projectId: FRESH_WS, worktreeId: id, mode }],
          skipFetch: true,
        });
      const started = Promise.withResolvers<void>();
      const release = Promise.withResolvers<void>();
      jest
        .spyOn(dispatch, 'createLegacyDiffStatsReader')
        .mockReturnValueOnce(async () => {
          started.resolve();
          await release.promise;
          return { insertions: 4, deletions: 1 };
        })
        .mockReturnValueOnce(() =>
          Promise.resolve({ insertions: 12, deletions: 2 }),
        );

      const older = batch('full');
      await Promise.race([started.promise, older]);
      try {
        if (next === 'removed') {
          removeCachedWorktreeDiffStats(FRESH_WS, id);
        } else {
          await expect(batch(next)).resolves.toMatchObject([
            { insertions: 12 },
          ]);
          expect(getCachedWorktreeDiffStats(FRESH_WS, id)).toMatchObject({
            insertions: 12,
            deletions: 2,
          });
        }
      } finally {
        release.resolve();
        await expect(older).resolves.toMatchObject([{ insertions: 4 }]);
      }
      const cached = getCachedWorktreeDiffStats(FRESH_WS, id);
      if (next === 'removed') expect(cached).toBeUndefined();
      else expect(cached).toMatchObject({ insertions: 12, deletions: 2 });
    },
  );

  it.each(['diff_only', 'fresh-local', 'stale-ok'] as const)(
    'isolates a routed outage from a concurrent direct %s read',
    async (mode) => {
      const { getWorktreeStats, invalidateWorktreeStats } =
        await import('../lib/worktree-service');
      const { removeCachedWorktreeDiffStats, getCachedWorktreeDiffStats } =
        await import('../services/worktree-diff-stats-cache');
      const id = worktreeUuid(FRESH_WS, WORKTREE);
      invalidateWorktreeStats(FRESH_WS, id);
      removeCachedWorktreeDiffStats(FRESH_WS, id);
      const started = Promise.withResolvers<void>();
      const release = Promise.withResolvers<void>();
      const readDiffStats = async (): Promise<never> => {
        started.resolve();
        await release.promise;
        throw new CanopyOperationError({
          kind: 'unavailable',
          code: 'worker.git.daemonUnavailable',
          message: 'Lease pending',
          retry: { kind: 'same_request' },
          details: { effects: 'none' },
        });
      };
      const routed =
        mode === 'diff_only'
          ? refreshWorktreeDiffStats(FRESH_WS, id, readDiffStats)
          : getWorktreeStats(FRESH_WS, id, {
              freshness: 'fresh-local',
              readDiffStats,
            });
      await Promise.race([started.promise, routed]);
      const refusal = expect(routed).rejects.toMatchObject(outage);
      const direct =
        mode === 'diff_only'
          ? refreshWorktreeDiffStats(FRESH_WS, id)
          : getWorktreeStats(FRESH_WS, id, { freshness: mode });
      // Let the direct read finish first. Bound the wait if it joined the refusal.
      const timeout = setTimeout(release.resolve, 2000);
      try {
        expect((await direct)?.insertions).toEqual(expect.any(Number));
      } finally {
        clearTimeout(timeout);
        release.resolve();
        await refusal;
      }
      const cached =
        mode === 'diff_only'
          ? getCachedWorktreeDiffStats(FRESH_WS, id)
          : await getWorktreeStats(FRESH_WS, id, { freshness: 'cache-only' });
      expect(cached).toEqual(await direct);
    },
  );

  it('distinguishes a cold Activity outage from a successful empty sample', async () => {
    const projectId = FRESH_WS;
    const worktreeId = worktreeUuid(projectId, WORKTREE);
    const key = `${projectId}/${worktreeId}`;
    const empty = { uncommitted: [], committed: [] };
    const read = jest
      .fn()
      .mockRejectedValueOnce(new Error('offline'))
      .mockResolvedValueOnce(empty)
      .mockRejectedValueOnce(new Error('offline'));
    const saved = ['window', 'document'].map(
      (key) => [key, Object.getOwnPropertyDescriptor(globalThis, key)] as const,
    );
    Object.defineProperty(globalThis, 'window', {
      configurable: true,
      value: {
        setTimeout,
        clearTimeout,
        appErrors: {
          resolveOperationFailure: () => ({
            status: 'unavailable',
            code: 'worker.git.daemonUnavailable',
            retry: { kind: 'same_request' },
            effects: 'none',
          }),
        },
        api: { activity: { getChangedFiles: read } },
      },
    });
    Object.defineProperty(globalThis, 'document', {
      configurable: true,
      value: { visibilityState: 'visible', hasFocus: () => true },
    });
    try {
      const { useProjectsStore } =
        await import('../../renderer/src/stores/projectsStore');
      const { useActivityStore } =
        await import('../../renderer/src/stores/activityStore');
      const { requestChangedFilesRefresh } =
        await import('../../renderer/src/stores/changedFilesRefreshRuntime');
      useProjectsStore.setState({
        projects: [
          {
            id: projectId,
            type: 'single-repo',
            name: 'Fixture',
            color: '#38BDF8',
            repoPath: repos[FRESH_WS],
            collapsed: false,
            order: 0,
            worktrees: [
              {
                uuid: worktreeId,
                displayName: WORKTREE,
                storageKey: WORKTREE,
                branchName: WORKTREE,
                createdAt: LEGACY_CREATED_AT,
              },
            ],
          },
        ],
      });
      const refresh = (): Promise<unknown> =>
        requestChangedFilesRefresh(projectId, worktreeId, {
          kind: 'automatic',
        });
      await refresh();
      expect(read).toHaveBeenCalledTimes(1);
      expect(useActivityStore.getState().changedFiles[key]).toBeUndefined();
      expect(useActivityStore.getState().changedFilesUnavailable[key]).toBe(
        true,
      );
      await refresh();
      expect(useActivityStore.getState().changedFiles[key]).toEqual(empty);
      expect(
        useActivityStore.getState().changedFilesUnavailable[key],
      ).toBeFalsy();
      await refresh();
      expect(useActivityStore.getState().changedFiles[key]).toEqual(empty);
      expect(
        useActivityStore.getState().changedFilesUnavailable[key],
      ).toBeFalsy();
    } finally {
      for (const [key, descriptor] of saved) {
        if (descriptor) Object.defineProperty(globalThis, key, descriptor);
        else Reflect.deleteProperty(globalThis, key);
      }
    }
  });

  it('presents the startup refusal through IPC and probes the recovered daemon', async () => {
    const { toIpcRejection } = await import('../ipc/app-error-rejection');
    const { decodeIpcAppError, formatIpcLegacyError } =
      await import('@canopy/protocol/app-errors/ipc-rejection');
    const f = fixture('win32', 'latch');
    const direct = jest.fn(() => Promise.resolve(null));
    const probe = (): Promise<unknown> =>
      f.route.executable({ recheck: false }, context, request, direct);
    const channel = IPC_CHANNELS.gitExecutableStatus;
    const refusal = await probe().then(
      () => undefined,
      (error: unknown) => toIpcRejection(channel, error),
    );
    if (!refusal) throw new Error('expected refusal');
    const decoded = decodeIpcAppError(
      formatIpcLegacyError(channel, `${refusal.name}: ${refusal.message}`),
    );
    expect(decoded?.appError).toMatchObject({
      code: 'external.service_unavailable',
      recovery: 'try_again',
    });
    expect(decoded?.legacy).toMatch(/try again/i);
    expect(decoded?.legacy).not.toMatch(/restart|change projects/i);
    expect(decoded?.operationFailure).toMatchObject({
      status: 'unavailable',
      code: 'worker.git.daemonUnavailable',
      retry: { kind: 'same_request' },
      effects: 'none',
    });
    f.latched.mockReturnValue(false);
    f.query.mockResolvedValueOnce({
      platform: 'win32',
      required: true,
      ready: true,
      version: 'git version 2.47.1',
      source: 'cache',
      wingetAvailable: false,
      checkedAt: '2026-12-11T16:30:00.000Z',
      issue: null,
      path: 'C:/Git/bin/git.exe',
      message: null,
    });
    await expect(probe()).resolves.toMatchObject({ ready: true });
    expect(direct).not.toHaveBeenCalled();
  });

  it('rejects PR resolution before binding a missing origin', async () => {
    const { resolvePullRequestForIpc } =
      await import('../canopy-runtime/github-pull-request-dispatch');
    const f = fixture('linux', 'latch');
    if (!runtime) throw new Error('missing runtime');
    await expect(
      resolvePullRequestForIpc(
        runtime,
        () => desktopCaller,
        { repoPath: repos[FRESH_WS], reference: '#1' },
        { ...request, route: f.route },
      ),
    ).rejects.toMatchObject(outage);
  });

  it('rejects multi-repository Activity instead of publishing empty lists', async () => {
    const f = fixture('linux', 'latch');
    registerWorkspaceTypes(new Map([[MULTI_WS, 'multi-repo']]));
    const activity = registerActivityGoldenHandlers(f.route);
    try {
      const handler = mockHandlers.get(IPC_CHANNELS.activityChangedFiles);
      if (!handler) throw new Error('activity handler missing');
      const pending = handler(request, {
        projectId: MULTI_WS,
        worktreeId: worktreeUuid(MULTI_WS, WORKTREE),
      });
      await expect(pending).rejects.toMatchObject(outage);
      expect(f.latched).toHaveBeenCalled();
    } finally {
      registerWorkspaceTypes(new Map());
      await activity.shutdown();
    }
  });

  it.each(
    [FRESH_WS, MULTI_WS].flatMap((projectId) =>
      ['full', 'diff_only'].map((mode) => ({ projectId, mode })),
    ),
  )(
    'rejects an unavailable $mode diff batch for $projectId instead of zeroing counts',
    async ({ projectId, mode }) => {
      const { removeCachedWorktreeDiffStats } =
        await import('../services/worktree-diff-stats-cache');
      const f = fixture('linux', 'latch');
      registerWorkspaceTypes(
        new Map([
          [MULTI_WS, 'multi-repo'],
          [FRESH_WS, 'single-repo'],
        ]),
      );
      const worktreeId = worktreeUuid(projectId, WORKTREE);
      removeCachedWorktreeDiffStats(projectId, worktreeId);
      if (!runtime) throw new Error('missing runtime');
      registerWorktreeHandlers(() => null, {
        dispatcher: runtime,
        resolveCaller: () => desktopCaller,
        daemonGitRoute: () => f.route,
      });
      const handler = mockHandlers.get(IPC_CHANNELS.worktreeDiffStatsBatch);
      if (!handler) throw new Error('batch handler missing');
      const pending = handler(request, {
        worktrees: [{ projectId, worktreeId, mode }],
        skipFetch: true,
      });
      try {
        await expect(pending).rejects.toMatchObject(outage);
        expect(f.latched).toHaveBeenCalled();
      } finally {
        registerWorkspaceTypes(new Map());
      }
    },
  );
});

describe('worktree:list-repo-entries lists on the daemon for local windows (CAN-9912 L6, Ruling 00:17 Dec 14)', () => {
  type RepoEntries = typeof RepoEntriesModule;
  type ResolveWorktree = typeof ResolveWorktreeModule;
  const unavailable = {
    payload: { kind: 'unavailable', retry: { kind: 'same_request' } },
  };
  const OP = 'core.worktree.repoEntries.list';
  const localSender = new FakeSender(9912);
  const bridgeSender = new FakeSender(9913);
  const spies: jest.SpyInstance[] = [];
  let repoEntries: RepoEntries;
  let resolveWorktree: ResolveWorktree;
  let daemon: RunningCanopyDaemon | undefined;
  let desktop: ElectronDaemonClient | undefined;
  let other: ElectronDaemonClient | undefined;
  let inProcess: jest.SpyInstance;
  /** Develop's in-process listings, taken before any daemon owns the root. */
  const developReplies = new Map<string, string>();
  const replyKey = (request: {
    projectId: string;
    worktreeId: string;
  }): string => `${request.projectId}/${request.worktreeId}`;
  const developReply = (request: {
    projectId: string;
    worktreeId: string;
  }): string => {
    const reply = developReplies.get(replyKey(request));
    if (reply === undefined) throw new Error('no develop reply captured');
    return reply;
  };
  const settle = (run: Promise<unknown>): Promise<string> =>
    run.then(
      (value) => JSON.stringify({ value }),
      (error: unknown) => JSON.stringify({ error: String(error) }),
    );
  const COWORK_REQUEST = { projectId: COWORK_WS, worktreeId: WORKTREE };
  const targets = (): Array<{ projectId: string; worktreeId: string }> => [
    { projectId: MULTI_WS, worktreeId: worktreeUuid(MULTI_WS, WORKTREE) },
    { projectId: FRESH_WS, worktreeId: worktreeUuid(FRESH_WS, WORKTREE) },
  ];

  const listRepoEntries = (
    sender: InstanceType<typeof FakeSender>,
    request: { projectId: string; worktreeId: string },
  ): Promise<unknown> => {
    const handler = mockHandlers.get(IPC_CHANNELS.worktreeListRepoEntries);
    if (!handler) throw new Error('worktree:list-repo-entries not registered');
    return handler({ sender }, request);
  };
  /** Today's in-process listing, exactly as develop's handler built it. */
  const developListing = (request: {
    projectId: string;
    worktreeId: string;
  }): Promise<unknown> =>
    repoEntries.listWorkspaceWorktreeRepoEntries(
      request.projectId,
      resolveWorktree.resolveWorktreeCwd(request.projectId, request.worktreeId),
    );
  const connectPeer = async (
    name: string,
    proof: Buffer | undefined,
  ): Promise<ElectronDaemonClient> => {
    if (!daemon) throw new Error('daemon not started');
    const dataRootHash = createHash('sha256').update(dataDir).digest('hex');
    const client = await connectCanopyClient({
      ...(proof && {
        desktopPeerProof: (id: string): string =>
          createCanopyDesktopPeerProof(proof, id, dataRootHash),
      }),
      endpoint: {
        kind: 'socket',
        path: daemon.descriptor.endpoint.path,
        auth: {
          secret: readFileSync(daemon.descriptor.tokenRef, 'utf8'),
          dataRootHash,
        },
      },
      clientName: name,
      clientVersion: '0',
      definitions: ELECTRON_DAEMON_DEFINITIONS,
    });
    await client.instruction('core.client.lease.acquire', {
      clientInstanceId: name,
      interfaceKind: 'desktop',
      label: name,
      interactive: true,
      foreground: true,
      renewalIntervalMs: 15_000,
      _meta: { idempotencyKey: `${name}-lease` },
    });
    return client;
  };
  /** Main's shared worktree-reads session, answered by `client`. */
  const sharedSessionOn = (
    client: ElectronDaemonClient,
    advertised = true,
  ): jest.Mock => {
    const get = jest.fn(() =>
      Promise.resolve({
        client: {
          manifest: {
            has: (kind: string, operation: string): boolean =>
              advertised && client.manifest.has(kind as never, operation),
          },
          query: (operation: string, params: unknown): Promise<unknown> =>
            client.query(operation as never, params as never),
          signal: new AbortController().signal,
        },
      }),
    );
    spies.push(
      jest.spyOn(getElectronDaemonHealth(), 'isLatched').mockReturnValue(false),
      jest
        .spyOn(electronDaemonAccess, 'getElectronDaemonFilesContext')
        .mockResolvedValue({
          authorityId: 'daemon-authority',
          canonicalDataRoot: dataDir,
        }),
      jest
        .spyOn(electronDaemonAccess, 'getElectronDaemonConnections')
        .mockReturnValue({ get } as unknown as ReturnType<
          typeof electronDaemonAccess.getElectronDaemonConnections
        >),
    );
    return get;
  };

  beforeAll(async () => {
    repoEntries = await import('../lib/worktree-repo-entries');
    resolveWorktree = await import('../lib/resolve-worktree');
    const { registerOpenInHandlers } = await import('../ipc/open-in');
    registerOpenInHandlers();
    registerWorkspaceTypes(
      new Map([
        [FRESH_WS, 'single-repo'],
        [MULTI_WS, 'multi-repo'],
        [COWORK_WS, 'cowork'],
      ]),
    );
    for (const target of targets()) {
      developReplies.set(
        replyKey(target),
        JSON.stringify(await developListing(target)),
      );
    }
    developReplies.set(
      replyKey(COWORK_REQUEST),
      await settle(developListing(COWORK_REQUEST)),
    );
    chmodSync(dataDir, 0o700);
    const ownerSecret = randomBytes(32);
    daemon = await startCanopyDaemon({
      ownerSecret,
      dataRoot: dataDir,
      runtimeMode: 'dev',
      buildVersion: 'test',
      brandId: 'canopy',
      secureDataRoot: join(dir, 'secure-can9912-repo-entries'),
      coworkManagedDirName: '.canopy',
      environment: {
        HOME: dir,
        TMPDIR: tmpdir(),
        PATH: process.env.PATH ?? '/usr/bin:/bin:/usr/sbin:/sbin',
      },
    });
    desktop = await connectPeer('can9912-repo-entries-desktop', ownerSecret);
    other = await connectPeer('can9912-repo-entries-other', undefined);
  });
  beforeEach(() => {
    resetDaemonWorktreeReadsForTests();
    inProcess = jest.spyOn(repoEntries, 'listWorkspaceWorktreeRepoEntries');
    spies.push(
      inProcess,
      jest
        .spyOn(hostBridge, 'isRemoteBridgeSender')
        .mockImplementation((sender) => sender.id === bridgeSender.id),
    );
  });
  afterEach(() => {
    spies.splice(0).forEach((spy) => spy.mockRestore());
  });
  afterAll(async () => {
    registerWorkspaceTypes(new Map());
    await desktop?.close();
    await other?.close();
    await daemon?.stop('test');
  });

  it("answers the proven desktop peer with main's own listing: root and member checkouts, single-repo too", async () => {
    for (const target of targets()) {
      const answer = await desktop?.query(OP, {
        workspaceId: target.projectId,
        worktreeId: target.worktreeId,
      });
      expect(JSON.stringify(answer?.entries)).toBe(developReply(target));
    }
    const [multi, single] = targets();
    expect(JSON.parse(developReply(single))).toEqual([]);
    expect(JSON.parse(developReply(multi))).toEqual([
      expect.objectContaining({ repoId: WORKSPACE_ROOT_REPO_ID }),
      expect.objectContaining({ repoId: 'member', repoName: 'member' }),
    ]);
  });

  it('denies any other peer with a typed error and no host path: never a partial list (negative control)', async () => {
    const [multi] = targets();
    expect(other?.manifest.has('operations', OP)).toBe(false);
    const refusal: unknown = await other
      ?.query(OP, {
        workspaceId: multi.projectId,
        worktreeId: multi.worktreeId,
      })
      .then(
        (leaked: unknown) => ({ leaked }),
        (error: unknown) => error,
      );
    expect(refusal).toMatchObject({
      payload: { kind: 'capability_unavailable' },
    });
    const text = `${JSON.stringify(refusal)} ${String(refusal)}`;
    expect(text).not.toContain(dataDir);
    expect(text).not.toContain(dir);
    expect(text).not.toContain('repoPath');
  });

  it('routes a local window to the daemon on the shared worktree-reads session, never listing in process', async () => {
    if (!desktop) throw new Error('no desktop peer');
    const get = sharedSessionOn(desktop);
    for (const target of targets()) {
      expect(JSON.stringify(await listRepoEntries(localSender, target))).toBe(
        developReply(target),
      );
      expect(inProcess).not.toHaveBeenCalled();
    }
    // CAN-10106 socket delta 0: the existing shared id, one more grant.
    const callers = get.mock.calls.map(
      (call: unknown[]) =>
        call[0] as { clientInstanceId: string; grants: string[] },
    );
    expect(new Set(callers.map((c) => c.clientInstanceId))).toEqual(
      new Set(['electron-main:worktree-reads']),
    );
    expect(callers[0]?.grants).toContain('core.worktree.repoEntries.read');
  });

  it('fails a local window closed as unavailable when the daemon is down, latched or not serving the read, with nothing listed in process', async () => {
    const [multi] = targets();
    spies.push(
      jest.spyOn(getElectronDaemonHealth(), 'isLatched').mockReturnValue(true),
    );
    await expect(listRepoEntries(localSender, multi)).rejects.toMatchObject(
      unavailable,
    );
    spies.splice(2).forEach((spy) => spy.mockRestore());
    resetDaemonWorktreeReadsForTests();
    spies.push(
      jest.spyOn(getElectronDaemonHealth(), 'isLatched').mockReturnValue(false),
      jest
        .spyOn(electronDaemonAccess, 'getElectronDaemonFilesContext')
        .mockRejectedValue(new Error('no daemon host')),
    );
    await expect(listRepoEntries(localSender, multi)).rejects.toMatchObject(
      unavailable,
    );
    spies.splice(2).forEach((spy) => spy.mockRestore());
    resetDaemonWorktreeReadsForTests();
    if (!desktop || !other) throw new Error('no peers');
    // A daemon that does not advertise the read, and one that does not grant
    // it to this peer: still refused, never answered in process.
    sharedSessionOn(desktop, false);
    await expect(listRepoEntries(localSender, multi)).rejects.toMatchObject(
      unavailable,
    );
    spies.splice(2).forEach((spy) => spy.mockRestore());
    resetDaemonWorktreeReadsForTests();
    sharedSessionOn(other);
    await expect(listRepoEntries(localSender, multi)).rejects.toMatchObject(
      unavailable,
    );
    expect(inProcess).not.toHaveBeenCalled();
  });

  it("keeps a Remote Control sender on develop's in-process listing, byte-identical, and never reaches the daemon (CAN-8398 residual)", async () => {
    if (!desktop) throw new Error('no desktop peer');
    const get = sharedSessionOn(desktop);
    for (const target of targets()) {
      inProcess.mockClear();
      expect(JSON.stringify(await listRepoEntries(bridgeSender, target))).toBe(
        developReply(target),
      );
      expect(inProcess).toHaveBeenCalledWith(
        target.projectId,
        resolveWorktree.resolveWorktreeCwd(target.projectId, target.worktreeId),
      );
    }
    spies.push(
      jest.spyOn(getElectronDaemonHealth(), 'isLatched').mockReturnValue(true),
    );
    const [multi] = targets();
    expect(JSON.stringify(await listRepoEntries(bridgeSender, multi))).toBe(
      developReply(multi),
    );
    expect(get).not.toHaveBeenCalled();
  });

  it('keeps a workspace the daemon does not hold (cowork) on its in-process listing', async () => {
    const connections = jest.spyOn(
      electronDaemonAccess,
      'getElectronDaemonConnections',
    );
    spies.push(connections);
    expect(await settle(listRepoEntries(localSender, COWORK_REQUEST))).toBe(
      developReply(COWORK_REQUEST),
    );
    expect(connections).not.toHaveBeenCalled();
  });

  // Ruling 01:56 Dec 14: the split goes by ownership, never by reachability.
  // An id main does not know as non-held (here unregistered, though its files
  // say cowork) goes to the daemon, so an outage refuses it too.
  const UNREGISTERED_REQUEST = {
    projectId: 'unregistered-ws',
    worktreeId: WORKTREE,
  };
  const writeUnregisteredWorkspace = (): void =>
    writeJson(
      join(workspaceDir(UNREGISTERED_REQUEST.projectId), 'workspace.json'),
      { version: 1, type: 'cowork', repos: [] },
    );

  it('fails an unregistered id closed as unavailable on a daemon outage, never listing it in process (negative control)', async () => {
    writeUnregisteredWorkspace();
    spies.push(
      jest.spyOn(getElectronDaemonHealth(), 'isLatched').mockReturnValue(true),
    );
    await expect(
      listRepoEntries(localSender, UNREGISTERED_REQUEST),
    ).rejects.toMatchObject(unavailable);
    spies.splice(2).forEach((spy) => spy.mockRestore());
    resetDaemonWorktreeReadsForTests();
    spies.push(
      jest.spyOn(getElectronDaemonHealth(), 'isLatched').mockReturnValue(false),
      jest
        .spyOn(electronDaemonAccess, 'getElectronDaemonFilesContext')
        .mockRejectedValue(new Error('no daemon host')),
    );
    await expect(
      listRepoEntries(localSender, UNREGISTERED_REQUEST),
    ).rejects.toMatchObject(unavailable);
    expect(inProcess).not.toHaveBeenCalled();
  });

  it("gives an unregistered id the daemon's typed refusal with no host path, never the in-process listing (negative control)", async () => {
    if (!desktop) throw new Error('no desktop peer');
    writeUnregisteredWorkspace();
    const get = sharedSessionOn(desktop);
    const refusal: unknown = await listRepoEntries(
      localSender,
      UNREGISTERED_REQUEST,
    ).then(
      (leaked: unknown) => ({ leaked }),
      (error: unknown) => error,
    );
    expect(refusal).toMatchObject({
      payload: { kind: 'failed_precondition' },
    });
    expect(get).toHaveBeenCalled();
    const text = `${JSON.stringify(refusal)} ${String(refusal)}`;
    expect(text).not.toContain(dataDir);
    expect(text).not.toContain(dir);
    expect(inProcess).not.toHaveBeenCalled();
  });

  it('keeps a known non-held workspace (cowork) in process whether the daemon is up or down: ownership, not reachability', async () => {
    if (!desktop) throw new Error('no desktop peer');
    const get = sharedSessionOn(desktop);
    expect(await settle(listRepoEntries(localSender, COWORK_REQUEST))).toBe(
      developReply(COWORK_REQUEST),
    );
    spies.push(
      jest.spyOn(getElectronDaemonHealth(), 'isLatched').mockReturnValue(true),
    );
    expect(await settle(listRepoEntries(localSender, COWORK_REQUEST))).toBe(
      developReply(COWORK_REQUEST),
    );
    expect(get).not.toHaveBeenCalled();
  });

  it("keeps main's configured data-root spelling for every repository path under an aliased (symlinked) root", async () => {
    if (!desktop) throw new Error('no desktop peer');
    const alias = join(dir, 'data-alias-can9912');
    if (!existsSync(alias)) symlinkSync(dataDir, alias, 'dir');
    const configured = process.env.CANOPY_DATA_DIR;
    process.env.CANOPY_DATA_DIR = alias;
    try {
      sharedSessionOn(desktop);
      const [multi] = targets();
      // Develop's listing under main's configured (aliased) spelling.
      const expected = JSON.stringify(await developListing(multi));
      const listed = JSON.parse(expected) as Array<{ repoPath: string }>;
      expect(listed.map((entry) => entry.repoPath.startsWith(alias))).toEqual([
        true,
        true,
      ]);
      inProcess.mockClear();
      expect(JSON.stringify(await listRepoEntries(localSender, multi))).toBe(
        expected,
      );
      expect(inProcess).not.toHaveBeenCalled();
    } finally {
      process.env.CANOPY_DATA_DIR = configured;
    }
  });
});
