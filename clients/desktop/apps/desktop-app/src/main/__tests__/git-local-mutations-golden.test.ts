// CAN-5931: legacy effects captured before dispatcher routing. No PR6 adapter imports.
import { execFileSync } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { BrowserWindow as ElectronBrowserWindow } from 'electron';
import {
  IPC_CHANNELS,
  WORKSPACE_ROOT_REPO_ID,
  type ConfigurationComposerAdvisorEnvironmentResponse,
  type WorkspaceType,
} from '@canopy/desktop-shared/types';

const mockHandlers = new Map<
  string,
  (event: unknown, request: unknown) => Promise<unknown>
>();
jest.mock('../ipc/register', () => ({
  registerIpcHandler: (
    channel: string,
    handler: (event: unknown, request: unknown) => Promise<unknown>,
  ): void => {
    mockHandlers.set(channel, handler);
  },
}));
// CAN-9912: whether a paired controller's bridge may still commit, per test.
let mockBridgeMayCommit: boolean | undefined;
jest.mock('../remote-control/host/bridge-window', () => ({
  ...jest.requireActual<object>('../remote-control/host/bridge-window'),
  remoteBridgeCommitGuard: (): (() => boolean) | undefined =>
    mockBridgeMayCommit === undefined
      ? undefined
      : () => mockBridgeMayCommit === true,
}));
// CAN-9912: a worktree-level discovery is recorded by main's worktree list
// writer (the discovery sidecar), never by the daemon query.
const mockRecordWorktreeDiscovery = jest.fn<Promise<unknown>, [unknown]>(() =>
  Promise.resolve({ status: 'recorded' }),
);
jest.mock('../lib/worktree-repair', () => ({
  ...jest.requireActual<object>('../lib/worktree-repair'),
  recordWorktreeDiscovery: (record: unknown): Promise<unknown> =>
    mockRecordWorktreeDiscovery(record),
}));
import { createBranchAndCheckout, runGitStatusCoalesced } from '../lib/git';
import * as gitExecutable from '../lib/git-executable';
import {
  archiveGitEnv,
  captureWorkingTreeSha,
  diffTreeObjects,
  GIT_STATUS_COALESCE_TTL_MS,
  invalidateGitStatusCache,
  resolveEmptyTreeId,
  restoreIndexAndWorkingTreeSnapshot,
  runCoalescedGitStatus,
  setGitTreeSnapshotRuntime,
} from '../lib/git-tree-snapshot';
import {
  getEnhancedEnv,
  registerUserEnvironmentInjector,
  registerSecretsEnvInjector,
} from '@canopy/execution-engine/pipelines/config-paths';
import { registerWorkspaceTypes } from '../lib/workspace-registry';
import { registerActivityGoldenHandlers } from './helpers/activity-golden-registration';
import { registerHomeSurfaceHandlers } from '../ipc/home-surface';
import * as worktreeDiscovery from '../ipc/worktree-discovery';
import * as daemonAccess from '../canopy-runtime/electron-daemon-access';
import * as daemonHealth from '../canopy-runtime/electron-daemon-health';
import { LOCAL_DESKTOP_AUTHORITY_ID } from '../canopy-runtime/desktop-runtime-identity';
import { CanopyClientError } from '@canopy/core-client';
import type {
  CanopyCallerDescriptor,
  CanopyErrorPayload,
} from '@canopy/protocol/canopy-core';
import {
  installDaemonCheckoutWriteRoute,
  routeCoreCheckoutClean,
  routeCoreCheckoutPathsRemove,
  routeCoreCheckoutPathsRestore,
  routeCoreCheckoutReset,
  routeCorePatchApply,
  routeCoreSnapshotRestore,
  routeCoreTurnRefPersist,
} from '../canopy-runtime/daemon-checkout-write-route';
import * as chatTabsReader from '../lib/chat-tabs-reader';
import * as resolveWorktree from '../lib/resolve-worktree';
import * as botEntryGuard from '../bots/bot-entry-guard';
import {
  CODE_REVIEW_CHAT_PROJECT_ID,
  PLAN_EXPLORE_CHAT_PROJECT_ID,
} from '@canopy/protocol/chat-targets';
import {
  createDaemonGitWriteRoute,
  type DaemonGitWriteRouteOptions,
} from '../canopy-runtime/daemon-git-write-route';
import {
  createElectronDaemonCallerLifetime,
  type CallerLifetimeSender,
} from '../canopy-runtime/electron-daemon-caller-lifetime';
import { markUnreachable } from '../canopy-runtime/electron-daemon-connection';
import { CanopyOperationError } from '@canopy/core-runtime';
import * as fileSystemListing from '../lib/file-system-listing';
import * as filesService from '../services/files-service';
import * as appAdvisorRoute from '../lib/daemon-app-advisor-route';
import { buildFileGlobMatcher } from '../lib/file-glob-matcher';
import { listIgnoredPathEntries } from '../lib/git';
import {
  getCoworkWorkspaceRootDir,
  getWorkspaceWorktreeDir,
} from '../lib/paths';
import { desktopWorkspaceConfigNormalizer } from '../lib/workspace-persistence';
import {
  createDefaultFileIndexingPreferences,
  type FileIndexingPreferences,
} from '@canopy/protocol/file-indexing';
import type { FileIndexResponse } from '@canopy/desktop-shared/types';

jest.setTimeout(30_000);
let root: string;
let data: string;
let serial = 0;
let registration: ReturnType<typeof registerActivityGoldenHandlers>;
let savedEnvironment: NodeJS.ProcessEnv;
const workspace = 'local-mutations';
function git(path: string, args: string[]): string {
  return execFileSync('git', ['-C', path, ...args], {
    encoding: 'utf8',
    stdio: 'pipe',
  }).trim();
}
/** Puts a file back to HEAD with plain Git, outside lib/git.ts. */
function restoreFromHead(path: string, file: string): void {
  git(path, ['restore', '--source=HEAD', '--staged', '--worktree', '--', file]);
}
function json(path: string, value: unknown): void {
  mkdirSync(join(path, '..'), { recursive: true });
  writeFileSync(path, JSON.stringify(value));
}
function repository(unborn = false): string {
  const path = join(root, `repo-${serial++}`);
  mkdirSync(path);
  git(path, ['init', '-q', '-b', 'main']);
  git(path, ['config', 'user.email', 'golden@example.com']);
  git(path, ['config', 'user.name', 'Golden']);
  if (!unborn) {
    writeFileSync(join(path, 'file.txt'), 'original\n');
    writeFileSync(join(path, '.gitignore'), 'ignored\n');
    git(path, ['add', '.']);
    git(path, ['commit', '-qm', 'initial']);
  }
  return path;
}
async function revertIpc(
  worktreeId: string,
  fields: Record<string, unknown>,
  event: object = {},
): Promise<unknown> {
  const handler = mockHandlers.get(IPC_CHANNELS.activityRevertFile);
  if (!handler) throw new Error('revert handler missing');
  return handler(event, {
    projectId: workspace,
    worktreeId,
    filePath: 'file.txt',
    status: 'modified',
    ...fields,
  });
}
function ipcWorktree(): { path: string; id: string } {
  const source = repository();
  const id = `work-${serial++}`;
  const path = join(data, 'workspaces', workspace, 'worktrees', id);
  git(source, ['worktree', 'add', '-qb', id, path]);
  json(join(data, 'workspaces', workspace, 'workspace.json'), {
    version: 1,
    type: 'single-repo',
    repoPath: source,
    repos: [],
  });
  json(join(data, 'workspaces', workspace, 'worktrees.json'), {
    version: 1,
    worktrees: [{ id, name: id, branchName: id, createdAt: 'now' }],
  });
  return { path, id };
}
/**
 * CAN-9912 G3: core-daemon's own baseline file index handler, over the
 * test's recorded config and Git, with `ensure` standing in for the daemon's
 * dispatch of the shadow ensure. Loaded on first use.
 */
const daemonIndexCaller = {
  principalId: 'local-desktop-user',
  clientInstanceId: 'desktop-core-git',
  authorityId: 'daemon-auth',
  interfaceKind: 'desktop',
  grants: ['worker.git.write', 'core.workspace.read'],
} as CanopyCallerDescriptor;
type RecordedConfig = {
  type?: string;
  repoPath?: string;
  sourceRepoPath?: string;
  repos?: { id: string; name: string; repoPath: string }[];
};
function baselineIndexHandler(
  config: () => unknown,
  ensure: (scope: { workspaceId: string; repoId?: string }) => Promise<unknown>,
  walks: { count: number } = { count: 0 },
  limits: { pageFiles?: number } = {},
): (params: object, caller?: CanopyCallerDescriptor) => Promise<unknown> {
  let handler:
    | ((params: object, context: object) => Promise<unknown>)
    | undefined;
  const recorded = (): RecordedConfig & { repos: [] } =>
    ({ repos: [], ...(config() as RecordedConfig) }) as never;
  return (params, caller = daemonIndexCaller) => {
    handler ??= jest
      .requireActual<{
        createBaselineFileIndexHandler: (
          ports: object,
          limits: object,
        ) => (params: object, context: object) => Promise<unknown>;
      }>('@canopy/core-runtime/node/workspace/baseline-file-index')
      .createBaselineFileIndexHandler(
        {
          config: () => Promise.resolve(recorded()),
          referenceRoot: (configured: string) =>
            Promise.resolve().then(() => {
              try {
                return join(
                  configured,
                  git(configured, ['rev-parse', '--git-common-dir']),
                  '..',
                );
              } catch {
                return configured;
              }
            }),
          origin: (scope: { repoId?: string }) => {
            const config = recorded() as RecordedConfig;
            const path =
              scope.repoId === undefined
                ? (config.repoPath ?? config.sourceRepoPath ?? '')
                : (config.repos?.find(({ id }) => id === scope.repoId)
                    ?.repoPath ?? '');
            try {
              git(path, ['rev-parse', '--git-dir']);
            } catch {
              return Promise.resolve('notRepository');
            }
            try {
              git(path, ['config', '--get', 'remote.origin.url']);
              return Promise.resolve('present');
            } catch {
              return Promise.resolve('absent');
            }
          },
          ensureShadow: ensure,
          inputs: () => {
            walks.count++;
            return Promise.resolve({
              matcher: buildFileGlobMatcher(
                createDefaultFileIndexingPreferences(),
              ),
              listIgnoredPathEntries,
            });
          },
        },
        limits,
      );
    return handler(params, {
      requestId: 'golden',
      caller,
      metadata: {},
      signal: new AbortController().signal,
    });
  };
}
function homeDiscoveryHandlers(
  config: () => unknown,
  ensure: (scope: { workspaceId: string; repoId?: string }) => Promise<unknown>,
): {
  home: (params: object, caller?: CanopyCallerDescriptor) => Promise<unknown>;
  worktree: (
    params: object,
    caller?: CanopyCallerDescriptor,
  ) => Promise<unknown>;
} {
  let handlers:
    | {
        discoverHomeEnvironment: (
          params: object,
          context: object,
        ) => Promise<unknown>;
        discoverWorktreeEnvironment: (
          params: object,
          context: object,
        ) => Promise<unknown>;
      }
    | undefined;
  const recorded = (): RecordedConfig & { repos: [] } =>
    ({ repos: [], ...(config() as RecordedConfig) }) as never;
  const peerCaller: CanopyCallerDescriptor = {
    ...daemonIndexCaller,
    dispatchTagPrincipal: 'local-desktop',
  };
  const ensureHandlers = (): NonNullable<typeof handlers> => {
    handlers ??= jest
      .requireActual<{
        createHomeEnvironmentDiscoveryHandlers: (ports: object) => {
          discoverHomeEnvironment: (
            params: object,
            context: object,
          ) => Promise<unknown>;
          discoverWorktreeEnvironment: (
            params: object,
            context: object,
          ) => Promise<unknown>;
        };
      }>('@canopy/core-runtime/node/workspace/home-environment-discover')
      .createHomeEnvironmentDiscoveryHandlers({
        guardBotEntry: () => Promise.resolve(),
        ensureAppAdvisorHomeScaffold: () => Promise.resolve(),
        resolveBotWorktreeCwd: () => Promise.resolve(root),
        resolveWorktreeCwd: () => Promise.resolve(root),
        isWorktreeAvailable: () => Promise.resolve(true),
        resolveCoworkRoot: () => Promise.resolve(root),
        resolveBaselineConfig: () => Promise.resolve(recorded()),
        referenceRoot: (configured: string) =>
          Promise.resolve().then(() => {
            try {
              return join(
                configured,
                git(configured, ['rev-parse', '--git-common-dir']),
                '..',
              );
            } catch {
              return configured;
            }
          }),
        probeOrigin: (scope: { repoId?: string }) => {
          const cfg = recorded() as RecordedConfig;
          const repoPath =
            scope.repoId === undefined
              ? (cfg.repoPath ?? cfg.sourceRepoPath ?? '')
              : (cfg.repos?.find(({ id }) => id === scope.repoId)?.repoPath ??
                '');
          try {
            git(repoPath, ['rev-parse', '--git-dir']);
          } catch {
            return Promise.resolve('notRepository');
          }
          try {
            git(repoPath, ['config', '--get', 'remote.origin.url']);
            return Promise.resolve('present');
          } catch {
            return Promise.resolve('absent');
          }
        },
        ensureShadow: ensure,
        checkWorkingDirectory: () => Promise.resolve(true),
        computeDefaultsRevision: () => Promise.resolve('rev-0'),
        discoverProvider: ({ providerType }: { providerType: string }) =>
          Promise.resolve({
            slashCommands: [
              {
                name: 'daemon-cmd',
                description: 'Discovered on core-daemon',
              },
            ],
            mcpServers: [],
            discoveredAt: new Date().toISOString(),
            providerType,
          }),
      });
    return handlers;
  };
  return {
    home: (params, caller = peerCaller) =>
      ensureHandlers().discoverHomeEnvironment(params, {
        requestId: 'golden-home-discover',
        caller,
        metadata: {},
        signal: new AbortController().signal,
      }),
    worktree: (params, caller = peerCaller) =>
      ensureHandlers().discoverWorktreeEnvironment(params, {
        requestId: 'golden-worktree-discover',
        caller,
        metadata: {},
        signal: new AbortController().signal,
      }),
  };
}

/** Desktop main's baseline walk of `path`, as develop answered it. */
async function developBaselineFiles(
  path: string,
): ReturnType<typeof fileSystemListing.buildFileIndex> {
  return fileSystemListing.buildFileIndex(path, {
    gitAware: true,
    globMatcher: buildFileGlobMatcher(createDefaultFileIndexingPreferences()),
  });
}
/**
 * CAN-9912 (Ruling 08:25): core-daemon's own Cowork file index handler and
 * folder reader over `dataRoot` (main's data dir unless a test respells it).
 * Loaded on first use.
 */
function coworkIndexHandler(
  options: {
    pageFiles?: number;
    dataRoot?: string;
    fileIndexing?: FileIndexingPreferences;
  } = {},
): (params: object, caller?: CanopyCallerDescriptor) => Promise<unknown> {
  let handler:
    | ((params: object, context: object) => Promise<unknown>)
    | undefined;
  const reader: CanopyCallerDescriptor = {
    ...daemonIndexCaller,
    grants: [...daemonIndexCaller.grants, 'worker.filesystem.read'],
  };
  return (params, caller = reader) => {
    if (!handler) {
      const cowork = jest.requireActual<{
        createCoworkFileIndexHandler: (
          ports: object,
          limits: object,
        ) => (params: object, context: object) => Promise<unknown>;
        createCoworkFolderReader: (options: object) => unknown;
      }>('@canopy/core-runtime/node/workspace/cowork-file-index');
      handler = cowork.createCoworkFileIndexHandler(
        {
          folder: cowork.createCoworkFolderReader({
            dataRoot: options.dataRoot ?? data,
            normalizer: desktopWorkspaceConfigNormalizer,
          }),
          inputs: () =>
            Promise.resolve({
              matcher: buildFileGlobMatcher(
                options.fileIndexing ?? createDefaultFileIndexingPreferences(),
              ),
            }),
        },
        options.pageFiles === undefined ? {} : { pageFiles: options.pageFiles },
      );
    }
    return handler(params, {
      requestId: 'golden',
      caller,
      metadata: {},
      signal: new AbortController().signal,
    });
  };
}
/** Develop's `buildCoworkFileIndex` for the folder main resolved. */
async function developCoworkIndex(
  folder: string,
  fileIndexing = createDefaultFileIndexingPreferences(),
): Promise<FileIndexResponse> {
  return {
    repos: [
      {
        repoId: 'cowork',
        repoName: basename(folder),
        absolutePath: folder,
        rootKind: 'standalone',
        files: await fileSystemListing.buildFileIndex(folder, {
          gitAware: false,
          globMatcher: buildFileGlobMatcher(fileIndexing),
        }),
      },
    ],
  };
}
beforeAll(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), 'git-local-golden-')));
  data = join(root, 'data');
  savedEnvironment = { ...process.env };
  for (const key of Object.keys(process.env))
    if (key.startsWith('GIT_')) delete process.env[key];
  process.env.GIT_CONFIG_NOSYSTEM = '1';
  process.env.GIT_CONFIG_GLOBAL = join(root, 'empty-config');
  writeFileSync(process.env.GIT_CONFIG_GLOBAL, '');
  process.env.CANOPY_DATA_DIR = data;
  json(join(data, 'workspaces', 'index.json'), {
    version: 1,
    workspaces: [
      { id: workspace, name: workspace, type: 'single-repo', order: 0 },
    ],
  });
  registerWorkspaceTypes(
    new Map<string, WorkspaceType>([[workspace, 'single-repo']]),
  );
  registration = registerActivityGoldenHandlers();
});
afterAll(async () => {
  await registration?.shutdown();
  for (const key of Object.keys(process.env))
    if (!(key in savedEnvironment)) delete process.env[key];
  Object.assign(process.env, savedEnvironment);
  rmSync(root, { recursive: true, force: true });
});

describe('legacy activity:revert-file wire capture', () => {
  // CAN-9912 L6 revert-file (Ruling 08:20 Q1): a local revert the daemon
  // route cannot send (no window sender, no route installed) is refused and
  // never reverted in Electron. The live-status preference is pinned on the
  // routed window revert (daemon outage block below).
  it('refuses a local desktop revert with no window sender or route, and never reverts it in Electron', async () => {
    const { path, id } = ipcWorktree();
    writeFileSync(join(path, 'file.txt'), 'edited\n');
    await expect(
      revertIpc(id, { status: 'untracked' }, {}),
    ).rejects.toMatchObject({
      payload: { kind: 'unavailable', retry: { kind: 'never' } },
    });
    expect(readFileSync(join(path, 'file.txt'), 'utf8')).toBe('edited\n');
  });
  it('refuses a paired controller revert that cannot reach the daemon, and never reverts it in Electron (CAN-9912 Ruling 14:10)', async () => {
    const { path, id } = ipcWorktree();
    writeFileSync(join(path, 'file.txt'), 'edited\n');
    for (const event of [
      { remoteDeviceId: 'device-01' },
      { remoteDeviceId: 'device-01', remoteBridge: true, sender: { id: 9 } },
    ])
      for (const fields of [
        { status: 'modified' },
        // Not changed, so the request's unknown status is the one used.
        { status: 'unknown', filePath: 'other.txt' },
      ])
        await expect(revertIpc(id, fields, event)).rejects.toMatchObject({
          payload: { code: 'worker.git.checkoutWrite.callerRefused' },
        });
    expect(readFileSync(join(path, 'file.txt'), 'utf8')).toBe('edited\n');
  });
  it('pins request validation messages before Git effects', async () => {
    const { id } = ipcWorktree();
    await expect(revertIpc(id, { status: 'renamed' })).rejects.toThrow(
      'previousPath is required for renamed files',
    );
    await expect(revertIpc(id, { status: 'unknown' })).rejects.toThrow(
      'Cannot revert file "file.txt": unknown status is not supported',
    );
    // CAN-9912 L6 revert-file (Ruling 08:20 Q3): typed, with today's message.
    await expect(revertIpc(id, { status: 'unknown' })).rejects.toMatchObject({
      payload: { kind: 'invalid_argument', retry: { kind: 'never' } },
    });
    await expect(revertIpc(id, { filePath: '../outside' })).rejects.toThrow();
  });
});

// CAN-9912 L6 (Rulings 13:58 and 13:51): main's in-process file revert and
// snapshot restore are retired. Their real-Git effects (each status, a
// rename that keeps other edits, HEAD rollback, ignored files kept, hooks
// off) are pinned on the daemon's twins in
// apps/core-daemon/src/__tests__/git-worktree-golden.test.ts.

// CAN-9912: the repository shadow port left Electron main; its real-Git
// assertions moved with it to the daemon's shadow golden
// (apps/core-daemon/src/__tests__/git-worktree-golden.test.ts).

// CAN-9912 (G2b, Ruling 06:34): a Home baseline that needs a repository
// shadow is admitted in main and sent on main's own session, for a window
// and a paired device alike. Only main's window for the exact sender, or a
// bridge bound to it, is admitted; any other caller, a read-only or reserved
// project and a refused Bot are turned away before anything is sent. No
// shadow is ever built in process.
describe('Home baselines through core-daemon from windows and paired devices (CAN-9912 G2b)', () => {
  const desktop = (
    principalId: string,
    clientInstanceId: string,
  ): CanopyCallerDescriptor => ({
    principalId,
    clientInstanceId,
    authorityId: LOCAL_DESKTOP_AUTHORITY_ID,
    interfaceKind: 'desktop',
    grants: ['core.workspace.read'],
  });
  const bridge = desktop('remote-device:phone', 'remote-bridge:7');
  const window = desktop('local-desktop-user', 'electron-web-contents:7');
  const baseline = { kind: 'baseline' as const };
  interface Daemon {
    latched?: boolean;
    unadvertised?: boolean;
    lease?: boolean;
    /** The daemon's own refusal for one recorded repo, by repo id. */
    refuse?: (repoId: string | undefined) => CanopyErrorPayload | undefined;
    /** G3: a small page, so an index takes several (Ruling 08:25 Q8). */
    pageFiles?: number;
    /** Cowork: the daemon's own spelling of the data root. */
    dataRoot?: string;
    fileIndexing?: FileIndexingPreferences;
  }
  interface Sent {
    name: string;
    scope: { workspaceId: string; repoId?: string };
    purpose: string;
  }
  let recorded: unknown = {};
  beforeAll(() => {
    registerHomeSurfaceHandlers({
      // The recorded config main's W5 read would return.
      dispatcher: {
        query: () => undefined,
        queryWorkspaceGetForLegacyIpc: () =>
          Promise.resolve({ legacyResult: recorded }),
        // G3: the worktree target is `file-index:get`'s own projection.
        queryFileIndexForLegacyIpc: (
          ...args: Parameters<
            typeof registration.runtime.queryFileIndexForLegacyIpc
          >
        ) => registration.runtime.queryFileIndexForLegacyIpc(...args),
      } as never,
      resolveCaller: (event) => Reflect.get(event, 'caller') as never,
    });
  });
  /** A repository with an origin, so its baseline needs a shadow. */
  function originRepository(): { path: string; checkout: string } {
    const path = repository();
    const origin = join(root, `origin-${serial++}.git`);
    git(root, ['clone', '-q', '--bare', path, origin]);
    git(path, ['remote', 'add', 'origin', origin]);
    git(path, ['fetch', '-q', 'origin']);
    git(path, [
      'symbolic-ref',
      'refs/remotes/origin/HEAD',
      'refs/remotes/origin/main',
    ]);
    // What the fake daemon names as the shadow: outside main's data dir.
    const checkout = join(root, `daemon-shadow-${serial++}`);
    git(root, ['clone', '-q', origin, checkout]);
    return { path, checkout };
  }
  function record(id: string, config: object): void {
    recorded = { version: 1, ...config };
    json(join(data, 'workspaces', id, 'workspace.json'), recorded);
  }
  /** Main's real strict shadow route over a fake daemon session. */
  function fakeDaemon(
    daemon: Daemon,
    checkouts: Record<string, string>,
  ): { sent: Sent[]; queried: object[]; restore: () => void } {
    const sent: Sent[] = [];
    // CAN-9912 G3: the baseline file index is the daemon's query; its
    // shadow ensures are the daemon's own, recorded in `sent` as before.
    const queried: object[] = [];
    const ensureWithPurpose =
      (purpose: 'index' | 'discovery') =>
      (scope: Sent['scope']): Promise<unknown> => {
        sent.push({
          name: 'worker.git.checkout.repoShadow.ensure',
          scope,
          purpose,
        });
        const refusal = daemon.refuse?.(scope.repoId);
        if (refusal) return Promise.reject(new CanopyOperationError(refusal));
        return Promise.resolve({
          outcome: 'ready',
          checkoutPath: checkouts[scope.repoId ?? ''],
          defaultBranch: 'main',
          lastSyncAt: new Date().toISOString(),
        });
      };
    const daemonIndex = baselineIndexHandler(
      () => recorded,
      ensureWithPurpose('index'),
      undefined,
      daemon.pageFiles === undefined ? {} : { pageFiles: daemon.pageFiles },
    );
    const daemonDiscovery = homeDiscoveryHandlers(
      () => recorded,
      ensureWithPurpose('discovery'),
    );
    const queries: Record<string, (params: object) => Promise<unknown>> = {
      'core.workspace.baselineFileIndex.get': daemonIndex,
      'core.workspace.coworkFileIndex.get': coworkIndexHandler(daemon),
      'core.workspace.homeEnvironment.discover': daemonDiscovery.home,
      'core.workspace.worktreeEnvironment.discover': daemonDiscovery.worktree,
    };
    const client = {
      query: async (
        name: string,
        params: { workspaceId: string; repoId?: string },
      ): Promise<unknown> => {
        const query = queries[name];
        if (!query) throw new Error(`unexpected ${name}`);
        queried.push(params);
        try {
          return await query(params);
        } catch (error) {
          throw error instanceof CanopyOperationError
            ? new CanopyClientError(error.payload)
            : error;
        }
      },
      signal: new AbortController().signal,
      manifest: { has: (): boolean => daemon.unadvertised !== true },
      instruction: (
        name: string,
        params: { scope: Sent['scope']; purpose: string },
      ): Promise<unknown> => {
        sent.push({
          name,
          scope: {
            workspaceId: params.scope.workspaceId,
            ...(params.scope.repoId !== undefined && {
              repoId: params.scope.repoId,
            }),
          },
          purpose: params.purpose,
        });
        const refusal = daemon.refuse?.(params.scope.repoId);
        if (refusal) return Promise.reject(new CanopyClientError(refusal));
        return Promise.resolve({
          outcome: 'ready',
          checkoutPath: checkouts[params.scope.repoId ?? ''],
          defaultBranch: 'main',
          lastSyncAt: new Date().toISOString(),
        });
      },
    };
    const spies = [
      jest
        .spyOn(daemonAccess, 'getElectronDaemonConnections')
        .mockImplementation(
          () =>
            ({
              get: () =>
                daemon.lease === true
                  ? Promise.reject(
                      new CanopyClientError({
                        kind: 'not_found',
                        message: jest.requireActual<{
                          DAEMON_LEASE_REQUIRED_MESSAGE: string;
                        }>('@canopy/core-runtime/runtime/errors')
                          .DAEMON_LEASE_REQUIRED_MESSAGE,
                        retry: { kind: 'never' },
                      }),
                    )
                  : Promise.resolve({ client }),
            }) as never,
        ),
      jest
        .spyOn(daemonAccess, 'getElectronDaemonFilesContext')
        .mockImplementation(
          () => Promise.resolve({ authorityId: 'daemon-auth' }) as never,
        ),
      jest.spyOn(daemonHealth, 'getElectronDaemonHealth').mockImplementation(
        () =>
          ({
            isLatched: () => daemon.latched === true,
            setConsumerEnabled: jest.fn(),
            noteFallback: jest.fn(),
          }) as never,
      ),
    ];
    return {
      sent,
      queried,
      restore: (): void => {
        for (const spy of spies) spy.mockRestore();
      },
    };
  }
  function discover(
    caller: CanopyCallerDescriptor | undefined,
    senderId: number,
    workspaceId: string,
    target: object = baseline,
  ): Promise<unknown> {
    const handler = mockHandlers.get(IPC_CHANNELS.homeDiscoverEnvironment);
    if (!handler) throw new Error('home discovery handler missing');
    return handler(
      { caller, sender: { id: senderId } },
      { workspaceId, target },
    );
  }
  function fileIndex(
    caller: CanopyCallerDescriptor | undefined,
    senderId: number,
    workspaceId: string,
    target: object = baseline,
  ): Promise<unknown> {
    const handler = mockHandlers.get(IPC_CHANNELS.homeFileIndex);
    if (!handler) throw new Error('home file index handler missing');
    return handler(
      { caller, sender: { id: senderId } },
      { workspaceId, target },
    );
  }
  const noInProcessShadow = (): void => {
    expect(existsSync(join(data, 'repo-shadows'))).toBe(false);
  };
  beforeEach(() => {
    rmSync(join(data, 'repo-shadows'), { recursive: true, force: true });
  });

  it('routes a bridge bound to its sender exactly as a window, on both channels and both scopes', async () => {
    const top = originRepository();
    const child = originRepository();
    const id = workspace;
    const checkouts = { '': top.checkout, child: child.checkout };
    for (const caller of [window, bridge]) {
      record(id, { type: 'single-repo', repoPath: top.path, repos: [] });
      const { sent, queried, restore } = fakeDaemon({}, checkouts);
      let index: unknown;
      try {
        await expect(discover(caller, 7, id)).resolves.toBeDefined();
        index = await fileIndex(caller, 7, id);
        record(id, {
          type: 'multi-repo',
          sourceRepoPath: top.path,
          repos: [{ id: 'child', name: 'child', repoPath: child.path }],
        });
        await discover(caller, 7, id, { kind: 'baseline', repoId: 'child' });
        await fileIndex(caller, 7, id, { kind: 'baseline', repoId: 'child' });
      } finally {
        restore();
      }
      expect(sent).toEqual([
        {
          name: 'worker.git.checkout.repoShadow.ensure',
          scope: { workspaceId: id },
          purpose: 'discovery',
        },
        {
          name: 'worker.git.checkout.repoShadow.ensure',
          scope: { workspaceId: id },
          purpose: 'index',
        },
        {
          name: 'worker.git.checkout.repoShadow.ensure',
          scope: { workspaceId: id, repoId: 'child' },
          purpose: 'discovery',
        },
        {
          name: 'worker.git.checkout.repoShadow.ensure',
          scope: { workspaceId: id, repoId: 'child' },
          purpose: 'index',
        },
      ]);
      expect(index).toMatchObject({
        repos: [
          {
            repoId: 'baseline',
            absolutePath: top.checkout,
            rootKind: 'git-repo',
          },
        ],
      });
      // G3 + CAN-9912: each discovery and file index is one daemon query; its
      // shadow ensures are the daemon's own.
      expect(queried).toEqual([
        { workspaceId: id, target: baseline },
        { workspaceId: id },
        { workspaceId: id, target: { kind: 'baseline', repoId: 'child' } },
        { workspaceId: id, repoId: 'child' },
      ]);
      noInProcessShadow();
    }
  });

  it('refuses every caller main does not vouch for as permission_denied, sending nothing', async () => {
    const { path, checkout } = originRepository();
    const id = workspace;
    record(id, { type: 'single-repo', repoPath: path, repos: [] });
    const refusals: [CanopyCallerDescriptor | undefined, number][] = [
      // A bridge bound to another sender.
      [bridge, 8],
      // A paired device on no bridge, and a wire session.
      [desktop('remote-device:phone', 'remote-core:1'), 1],
      [desktop('local-desktop-user', 'remote-core:1'), 1],
      // A relay surface, which never carries the IPC sender.
      [desktop('local-desktop-renderer:main', 'renderer-relay:7'), 7],
      // A window caller derived for another sender.
      [window, 8],
      // No caller at all.
      [undefined, 7],
    ];
    const { sent, queried, restore } = fakeDaemon({}, { '': checkout });
    try {
      for (const [caller, senderId] of refusals)
        for (const call of [discover, fileIndex])
          await expect(call(caller, senderId, id)).rejects.toMatchObject({
            payload: { kind: 'permission_denied', retry: { kind: 'never' } },
          });
    } finally {
      restore();
    }
    expect(sent).toEqual([]);
    expect(queried).toEqual([]);
    noInProcessShadow();
  });

  it('refuses read-only, reserved and refused Bot projects before the send', async () => {
    const { path, checkout } = originRepository();
    const cases: [string, object][] = [
      [
        'shared-container-viewer',
        { kind: 'failed_precondition', details: { reason: 'read-only-scope' } },
      ],
      ['plan-explore-chat', { kind: 'invalid_argument' }],
    ];
    const { sent, queried, restore } = fakeDaemon({}, { '': checkout });
    try {
      for (const [id, payload] of cases) {
        record(id, { type: 'single-repo', repoPath: path, repos: [] });
        for (const caller of [window, bridge])
          for (const call of [discover, fileIndex])
            await expect(call(caller, 7, id)).rejects.toMatchObject({
              payload: { ...payload, retry: { kind: 'never' } },
            });
      }
      // A custom Bot with Bots off: refused by its entry guard on both.
      const bot = 'bot--01jabcdefghjkmnpqrstvwxyz0';
      record(bot, { type: 'single-repo', repoPath: path, repos: [] });
      for (const call of [discover, fileIndex])
        await expect(call(bridge, 7, bot)).rejects.toThrow();
    } finally {
      restore();
    }
    expect(sent).toEqual([]);
    expect(queried).toEqual([]);
    noInProcessShadow();
  });

  it.each<[string, Daemon]>([
    ['latched', { latched: true }],
    ['unadvertised', { unadvertised: true }],
    ['on a lapsed lease', { lease: true }],
  ])(
    'fails a bridge baseline closed on a %s daemon, never in process',
    async (_label, daemon) => {
      const { path, checkout } = originRepository();
      const id = workspace;
      record(id, { type: 'single-repo', repoPath: path, repos: [] });
      const { sent, queried, restore } = fakeDaemon(daemon, { '': checkout });
      const walk = jest.spyOn(fileSystemListing, 'buildFileIndexResult');
      try {
        for (const call of [discover, fileIndex])
          await expect(call(bridge, 7, id)).rejects.toMatchObject({
            payload: { kind: 'unavailable' },
          });
        // G3: never an empty index, and nothing walked in main.
        expect(walk).not.toHaveBeenCalled();
      } finally {
        walk.mockRestore();
        restore();
      }
      expect(sent).toEqual([]);
      expect(queried).toEqual([]);
      noInProcessShadow();
    },
  );

  it("passes the daemon's refusals through unchanged and keeps healthy siblings", async () => {
    const source = originRepository();
    const broken = originRepository();
    const local = repository();
    const id = workspace;
    const fetchFailed: CanopyErrorPayload = {
      kind: 'failed_precondition',
      code: 'worker.git.repoShadow.fetchFailed',
      message: 'fetch failed',
      retry: { kind: 'never' },
    };
    const unrecorded: CanopyErrorPayload = {
      kind: 'failed_precondition',
      code: 'worker.git.repoShadow.scopeUnsupported',
      message: 'not recorded',
      retry: { kind: 'never' },
    };
    for (const caller of [window, bridge]) {
      // The daemon refuses a repository it has not recorded (R3).
      record(id, { type: 'single-repo', repoPath: source.path, repos: [] });
      const r3 = fakeDaemon({ refuse: () => unrecorded }, {});
      try {
        for (const call of [discover, fileIndex])
          await expect(call(caller, 7, id)).rejects.toMatchObject({
            payload: { code: unrecorded.code },
          });
      } finally {
        r3.restore();
      }
      // One child's failed sync omits it; the others are served.
      record(id, {
        type: 'multi-repo',
        sourceRepoPath: source.path,
        repos: [
          { id: 'broken', name: 'broken', repoPath: broken.path },
          { id: 'local', name: 'local', repoPath: local },
        ],
      });
      const multi = fakeDaemon(
        { refuse: (repoId) => (repoId === 'broken' ? fetchFailed : undefined) },
        { '': source.checkout },
      );
      let index: unknown;
      try {
        index = await fileIndex(caller, 7, id);
      } finally {
        multi.restore();
      }
      expect(multi.queried).toEqual([{ workspaceId: id }]);
      expect(r3.queried).toEqual([
        { workspaceId: id, target: baseline },
        { workspaceId: id },
      ]);
      expect(
        (
          index as { repos: { repoId: string; absolutePath: string }[] }
        ).repos.map(({ repoId, absolutePath }) => [repoId, absolutePath]),
      ).toEqual([
        [WORKSPACE_ROOT_REPO_ID, source.checkout],
        ['local', local],
      ]);
      expect(
        multi.sent
          .map(({ scope }) => scope.repoId ?? WORKSPACE_ROOT_REPO_ID)
          .sort(),
      ).toEqual(['broken', WORKSPACE_ROOT_REPO_ID].sort());
      noInProcessShadow();
    }
  });

  // G3 + CAN-9912: both a local-only baseline's discovery and index are the
  // daemon's, so both are admitted like any baseline and need no shadow leg.
  it('serves a local-only baseline discovery and index from the daemon after admission, sending no shadow', async () => {
    const path = repository();
    const id = workspace;
    record(id, { type: 'single-repo', repoPath: path, repos: [] });
    const { sent, queried, restore } = fakeDaemon({}, {});
    try {
      await expect(discover(bridge, 7, id)).resolves.toMatchObject({
        discovery: {
          slashCommands: [{ name: 'daemon-cmd' }],
          providerType: 'claude',
        },
      });
      await expect(discover(bridge, 8, id)).rejects.toMatchObject({
        payload: { kind: 'permission_denied' },
      });
      await expect(fileIndex(bridge, 7, id)).resolves.toEqual({
        repos: [
          {
            repoId: 'baseline',
            repoName: basename(path),
            absolutePath: path,
            rootKind: 'git-repo',
            files: await developBaselineFiles(path),
          },
        ],
      });
      await expect(fileIndex(bridge, 8, id)).rejects.toMatchObject({
        payload: { kind: 'permission_denied' },
      });
    } finally {
      restore();
    }
    expect(sent).toEqual([]);
    expect(queried).toEqual([
      { workspaceId: id, target: baseline },
      { workspaceId: id },
    ]);
    const latched = fakeDaemon({ latched: true }, {});
    try {
      await expect(discover(window, 7, id)).rejects.toMatchObject({
        payload: { kind: 'unavailable' },
      });
      await expect(fileIndex(window, 7, id)).rejects.toMatchObject({
        payload: { kind: 'unavailable' },
      });
    } finally {
      latched.restore();
    }
    expect(latched.queried).toEqual([]);
  });

  // CAN-9912: worktree:discover and runProviderDiscovery route through
  // core-daemon (`core.workspace.worktreeEnvironment.discover`) with zero
  // Electron-main provider spawning and fail closed when the daemon is latched.
  it('routes worktree:discover and runProviderDiscovery through core.workspace.worktreeEnvironment.discover and fails closed when latched', async () => {
    const emitted: unknown[] = [];
    const fakeWindow = {
      isDestroyed: (): boolean => false,
      webContents: {
        isDestroyed: (): boolean => false,
        isCrashed: (): boolean => false,
        mainFrame: {
          isDestroyed: (): boolean => false,
          detached: false,
        },
        send: (_channel: string, payload: unknown): void => {
          emitted.push(payload);
        },
      },
    };
    worktreeDiscovery.registerWorktreeDiscoveryHandlers(
      () => fakeWindow as never,
    );
    const ipcHandler = mockHandlers.get(IPC_CHANNELS.worktreeDiscover);
    expect(ipcHandler).toBeDefined();
    if (!ipcHandler) throw new Error('missing worktree:discover handler');

    const { queried, restore } = fakeDaemon({}, {});
    const previousFromWebContents = Object.getOwnPropertyDescriptor(
      ElectronBrowserWindow,
      'fromWebContents',
    );
    Object.defineProperty(ElectronBrowserWindow, 'fromWebContents', {
      configurable: true,
      writable: true,
      value: () => fakeWindow,
    });
    try {
      const result = await worktreeDiscovery.runProviderDiscovery({
        cwd: root,
        providerType: 'codex',
        projectId: workspace,
        worktreeId: 'wt-1',
        chatId: 'chat-1',
        signal: new AbortController().signal,
      });
      expect(result).toMatchObject({
        slashCommands: [{ name: 'daemon-cmd' }],
        providerType: 'codex',
      });

      await ipcHandler(
        { sender: {} },
        { projectId: workspace, worktreeId: 'wt-1', providerType: 'claude' },
      );
      await new Promise((resolve) => setTimeout(resolve, 50));
    } finally {
      if (previousFromWebContents) {
        Object.defineProperty(
          ElectronBrowserWindow,
          'fromWebContents',
          previousFromWebContents,
        );
      } else {
        Reflect.deleteProperty(ElectronBrowserWindow, 'fromWebContents');
      }
      restore();
    }
    expect(queried).toEqual([
      {
        workspaceId: workspace,
        worktreeId: 'wt-1',
        chatId: 'chat-1',
        providerType: 'codex',
      },
      {
        workspaceId: workspace,
        worktreeId: 'wt-1',
        providerType: 'claude',
      },
    ]);
    // Only the worktree-level run is recorded, in main, without the Mod
    // forecast; the chat-scoped run is not.
    expect(mockRecordWorktreeDiscovery).toHaveBeenCalledTimes(1);
    const recorded: unknown = mockRecordWorktreeDiscovery.mock.calls[0]?.[0];
    expect(recorded).toMatchObject({
      kind: 'environment',
      workspaceId: workspace,
      worktreeId: 'wt-1',
      discovery: { slashCommands: [{ name: 'daemon-cmd' }] },
    });
    expect(recorded).not.toHaveProperty('discovery.skippedMods');
    expect(emitted[emitted.length - 1]).toMatchObject({
      projectId: workspace,
      worktreeId: 'wt-1',
      discovery: {
        slashCommands: [
          { name: 'daemon-cmd', description: 'Discovered on core-daemon' },
        ],
        providerType: 'claude',
      },
    });
    const latched = fakeDaemon({ latched: true }, {});
    try {
      await expect(
        worktreeDiscovery.runProviderDiscovery({
          cwd: root,
          providerType: 'claude',
          projectId: workspace,
          worktreeId: 'wt-1',
          chatId: 'chat-1',
          signal: new AbortController().signal,
        }),
      ).rejects.toMatchObject({
        payload: { kind: 'unavailable' },
      });
    } finally {
      latched.restore();
    }
    expect(latched.queried).toEqual([]);
  });

  // CAN-9909: configuration-composer:advisor-environment joins the daemon
  // scaffold, the daemon discovery and the daemon's Orchestrator home index;
  // Electron main walks and spawns nothing.
  it('serves configuration-composer:advisor-environment from core-daemon only', async () => {
    const handler = mockHandlers.get(
      IPC_CHANNELS.configurationComposerAdvisorEnvironment,
    );
    expect(handler).toBeDefined();
    if (!handler) throw new Error('missing advisor environment handler');
    const walk = jest.spyOn(filesService, 'buildFileIndexes');
    const pages: (string | undefined)[] = [];
    let scaffolds = 0;
    const file = (
      name: string,
    ): {
      relativePath: string;
      filename: string;
      absolutePath: string;
      isIgnored: boolean;
    } => ({
      relativePath: name,
      filename: name,
      absolutePath: join(root, name),
      isIgnored: false,
    });
    const page = (
      names: string[],
      nextCursor: string | null,
    ): Awaited<
      ReturnType<
        appAdvisorRoute.DaemonAppAdvisorWorkspaceSender['readFileIndex']
      >
    > => ({
      repos: [
        {
          repoId: 'app-advisor',
          repoName: 'app-advisor',
          absolutePath: root,
          rootKind: 'git-repo',
          truncated: false,
          files: names.map(file),
        },
      ],
      nextCursor,
    });
    const unused = (): Promise<never> =>
      Promise.reject(new Error('not part of this flow'));
    // The App Advisor proven-peer sender: `core.appAdvisor.instructions.scaffold`
    // and `core.appAdvisor.fileIndex.get` on core-daemon.
    appAdvisorRoute.setDaemonAppAdvisorWorkspaceSenderForTests({
      scaffold: () => {
        scaffolds += 1;
        return Promise.resolve();
      },
      loadInstructions: unused,
      saveInstructions: unused,
      loadSettings: unused,
      viewSettings: unused,
      readSettings: unused,
      saveSettings: unused,
      readFileIndex: (cursor) => {
        pages.push(cursor);
        return Promise.resolve(
          cursor === undefined
            ? page(['AGENTS.md'], 'page-2')
            : page(['notes/plan.md'], null),
        );
      },
    });
    const { queried, restore } = fakeDaemon({}, {});
    try {
      const withProvider = (await handler(
        {},
        { providerType: 'codex' },
      )) as ConfigurationComposerAdvisorEnvironmentResponse;
      expect(withProvider.discovery).toMatchObject({
        slashCommands: [{ name: 'daemon-cmd' }],
      });
      // Every index page comes from core-daemon, joined in main.
      expect(pages).toEqual([undefined, 'page-2']);
      expect(withProvider.repos).toHaveLength(1);
      expect(
        withProvider.repos[0]?.files.map(({ relativePath }) => relativePath),
      ).toEqual(['AGENTS.md', 'notes/plan.md']);
      expect(queried).toEqual([
        {
          workspaceId: 'app-advisor',
          worktreeId: 'global',
          chatId: 'configuration-composer-discovery',
          providerType: 'codex',
        },
      ]);

      // No provider: no discovery, the index still comes from the daemon.
      const withoutProvider = (await handler(
        {},
        {},
      )) as ConfigurationComposerAdvisorEnvironmentResponse;
      expect(withoutProvider.discovery).toBeNull();
      expect(withoutProvider.repos).toHaveLength(1);
      expect(queried).toHaveLength(1);
      expect(scaffolds).toBe(2);
      expect(walk).not.toHaveBeenCalled();

      // An unsupported provider is refused before any daemon call.
      await expect(handler({}, { providerType: 'ollama' })).rejects.toThrow(
        'Unsupported App Advisor discovery provider.',
      );
      expect(scaffolds).toBe(2);
    } finally {
      restore();
      walk.mockRestore();
      appAdvisorRoute.setDaemonAppAdvisorWorkspaceSenderForTests(undefined);
    }
  });

  // G2a: core-daemon is the only shadow writer. With no daemon, a local Home
  // baseline fails closed; Electron main never builds a shadow itself.
  it('fails a window baseline closed with no daemon, writing no shadow in process', async () => {
    const { path } = originRepository();
    const id = workspace;
    record(id, { type: 'single-repo', repoPath: path, repos: [] });
    await expect(discover(window, 7, id)).rejects.toMatchObject({
      payload: { kind: 'unavailable' },
    });
    await expect(fileIndex(window, 7, id)).rejects.toMatchObject({
      payload: { kind: 'unavailable' },
    });
    noInProcessShadow();
    expect(git(path, ['worktree', 'list', '--porcelain'])).not.toContain(
      'repo-shadows',
    );
  });

  // CAN-9912 G3 (Rulings 08:12, 08:20 option d): home:file-index leaves main
  // for its worktree and baseline targets. The worktree target is
  // `file-index:get`'s own projection, scoped before the cap; the baseline is
  // core.workspace.baselineFileIndex.get. The cowork folder is
  // core.workspace.coworkFileIndex.get (Ruling 08:25).
  describe('Home file index on core-daemon (CAN-9912 G3)', () => {
    /** Main's direct index walks: none may run for these targets. */
    function mainWalks(): { calls: () => number; restore: () => void } {
      const spies = [
        jest.spyOn(filesService, 'buildFileIndexes'),
        jest.spyOn(fileSystemListing, 'buildFileIndex'),
        jest.spyOn(fileSystemListing, 'buildFileIndexResult'),
      ];
      return {
        calls: () => spies.reduce((sum, spy) => sum + spy.mock.calls.length, 0),
        restore: () => spies.forEach((spy) => spy.mockRestore()),
      };
    }
    const reply = (value: unknown): string => JSON.stringify(value);

    it('answers a worktree through the file-index projection, byte-equal with develop, the child scoped before the cap', async () => {
      const single = ipcWorktree();
      writeFileSync(join(single.path, 'ignored'), 'x');
      mkdirSync(join(single.path, 'src'));
      writeFileSync(join(single.path, 'src', 'b.ts'), 'b');
      const multi = 'g3-multi';
      const worktreeId = `multi-${serial++}`;
      registerWorkspaceTypes(
        new Map<string, WorkspaceType>([
          [workspace, 'single-repo'],
          [multi, 'multi-repo'],
        ]),
      );
      json(join(data, 'workspaces', multi, 'workspace.json'), {
        version: 1,
        type: 'multi-repo',
        repos: [
          { id: 'api', name: 'api', repoPath: repository() },
          { id: 'web', name: 'web', repoPath: repository() },
        ],
      });
      const dir = getWorkspaceWorktreeDir(multi, worktreeId);
      for (const child of ['api', 'web']) {
        const path = join(dir, 'repos', child);
        mkdirSync(join(path, 'lib'), { recursive: true });
        git(root, ['init', '-q', path]);
        writeFileSync(join(path, 'lib', `${child}.ts`), child);
      }
      writeFileSync(join(dir, 'NOTES.md'), 'root');
      const projection = jest.spyOn(
        registration.runtime,
        'queryFileIndexForLegacyIpc',
      );
      const perRoot = jest.spyOn(filesService, 'fileIndexEntriesPerRoot');
      const cases: [string, string, string | undefined][] = [
        [workspace, single.id, undefined],
        [workspace, single.id, workspace],
        [workspace, single.id, 'no-such-repo'],
        [multi, worktreeId, undefined],
        [multi, worktreeId, WORKSPACE_ROOT_REPO_ID],
        [multi, worktreeId, 'web'],
      ];
      const answered: unknown[] = [];
      // A window's IPC caller holds the Files read (desktop-ipc-caller.ts).
      const reader = {
        ...window,
        grants: ['worker.filesystem.read', 'core.workspace.read'],
      } as CanopyCallerDescriptor;
      const walks = mainWalks();
      try {
        for (const [workspaceId, id, repoId] of cases)
          answered.push(
            await fileIndex(reader, 7, workspaceId, {
              kind: 'worktree',
              worktreeId: id,
              ...(repoId !== undefined && { repoId }),
            }),
          );
        expect(walks.calls()).toBe(0);
        expect(projection).toHaveBeenCalledTimes(cases.length);
        // The child scope is filtered before its share of the cap.
        expect(projection.mock.calls[5]?.[3]).toBe('web');
        expect(perRoot).toHaveBeenCalledWith(undefined, 1);
      } finally {
        walks.restore();
        projection.mockRestore();
        perRoot.mockRestore();
      }
      // Develop's direct walk, for the same requests: files, order, cap, keys.
      for (const [index, [workspaceId, id, repoId]] of cases.entries()) {
        const request = { projectId: workspaceId, worktreeId: id };
        const develop = await filesService.buildFileIndexes(
          request,
          repoId !== undefined && repoId !== WORKSPACE_ROOT_REPO_ID
            ? { repoId }
            : undefined,
        );
        expect(reply(answered[index])).toBe(reply(develop));
      }
      expect(
        (answered[0] as FileIndexResponse).repos[0]?.files.length,
      ).toBeGreaterThan(2);
      expect((answered[2] as FileIndexResponse).repos).toEqual([]);
      expect(
        (answered[5] as FileIndexResponse).repos.map(({ repoId }) => repoId),
      ).toEqual(['web']);
    });

    it('answers single-repo, multi-repo root and child baselines with one daemon query each, as develop walked them', async () => {
      const top = originRepository();
      const api = originRepository();
      const local = repository();
      writeFileSync(join(api.checkout, 'api.ts'), 'api');
      const id = workspace;
      const checkouts = { '': top.checkout, api: api.checkout };
      const walks = mainWalks();
      const { sent, queried, restore } = fakeDaemon({}, checkouts);
      const answered: FileIndexResponse[] = [];
      try {
        record(id, { type: 'single-repo', repoPath: top.path, repos: [] });
        answered.push((await fileIndex(window, 7, id)) as FileIndexResponse);
        record(id, {
          type: 'multi-repo',
          sourceRepoPath: top.path,
          repos: [
            { id: 'api', name: 'API', repoPath: api.path },
            { id: 'local', name: 'Local', repoPath: local },
          ],
        });
        answered.push((await fileIndex(window, 7, id)) as FileIndexResponse);
        answered.push(
          (await fileIndex(window, 7, id, {
            kind: 'baseline',
            repoId: 'api',
          })) as FileIndexResponse,
        );
        expect(walks.calls()).toBe(0);
      } finally {
        walks.restore();
        restore();
      }
      expect(queried).toEqual([
        { workspaceId: id },
        { workspaceId: id },
        { workspaceId: id, repoId: 'api' },
      ]);
      expect(sent.map(({ scope, purpose }) => [scope.repoId, purpose])).toEqual(
        [
          [undefined, 'index'],
          [undefined, 'index'],
          ['api', 'index'],
          ['api', 'index'],
        ],
      );
      const entry = (
        repoId: string,
        repoName: string,
        absolutePath: string,
        rootKind: string,
      ): Promise<object> =>
        developBaselineFiles(absolutePath).then((files) => ({
          repoId,
          repoName,
          absolutePath,
          rootKind,
          files,
        }));
      expect(reply(answered)).toBe(
        reply([
          {
            repos: [
              await entry(
                'baseline',
                basename(top.path),
                top.checkout,
                'git-repo',
              ),
            ],
          },
          {
            repos: [
              await entry(
                WORKSPACE_ROOT_REPO_ID,
                'Project root',
                top.checkout,
                'workspace-root',
              ),
              await entry('api', 'API', api.checkout, 'git-repo'),
              await entry('local', 'Local', local, 'git-repo'),
            ],
          },
          { repos: [await entry('api', 'API', api.checkout, 'git-repo')] },
        ]),
      );
    });

    it('caches one walk per checkout for 60 s; force walks again without forcing a fetch; a shared shadow walks once', async () => {
      const shared = originRepository();
      const walks = { count: 0 };
      const ensured: object[] = [];
      let config: object = {};
      const index = baselineIndexHandler(
        () => config,
        (scope) => {
          ensured.push(scope);
          return Promise.resolve({
            outcome: 'ready',
            checkoutPath: shared.checkout,
            defaultBranch: 'main',
            lastSyncAt: 'now',
          });
        },
        walks,
      );
      config = { type: 'single-repo', repoPath: shared.path };
      const first = await index({ workspaceId: 'one' });
      expect(walks.count).toBe(1);
      expect(await index({ workspaceId: 'one' })).toEqual(first);
      // Another project whose shadow is the same checkout reuses its walk.
      await index({ workspaceId: 'two' });
      expect(walks.count).toBe(1);
      writeFileSync(join(shared.checkout, 'late.txt'), 'late');
      const forced = (await index({ workspaceId: 'one', force: true })) as {
        repos: { files: { relativePath: string }[] }[];
      };
      expect(walks.count).toBe(2);
      expect(
        forced.repos[0]?.files.map(({ relativePath }) => relativePath),
      ).toContain('late.txt');
      // `force` never reaches the ensure: the daemon's `index` policy decides.
      expect(ensured).toEqual([
        { workspaceId: 'one' },
        { workspaceId: 'one' },
        { workspaceId: 'two' },
        { workspaceId: 'one' },
      ]);
    });

    // Ruling 08:25 Q8: the index is paged below one frame; main follows
    // `nextCursor` to null and answers develop's reply byte for byte.
    it('joins a multi-page baseline byte-equal with develop, and answers empty and single-page indexes in one query', async () => {
      const top = originRepository();
      const local = repository();
      for (const name of ['a', 'b', 'c', 'd', 'e'])
        writeFileSync(join(top.checkout, `${name}.md`), name);
      mkdirSync(join(local, 'docs'));
      writeFileSync(join(local, 'docs', 'x.md'), 'x');
      const id = workspace;
      const multiRepo = {
        type: 'multi-repo',
        sourceRepoPath: top.path,
        repos: [{ id: 'local', name: 'Local', repoPath: local }],
      };
      const develop = {
        repos: [
          {
            repoId: WORKSPACE_ROOT_REPO_ID,
            repoName: 'Project root',
            absolutePath: top.checkout,
            rootKind: 'workspace-root',
            files: await developBaselineFiles(top.checkout),
          },
          {
            repoId: 'local',
            repoName: 'Local',
            absolutePath: local,
            rootKind: 'git-repo',
            files: await developBaselineFiles(local),
          },
        ],
      };
      const total = develop.repos.reduce((n, r) => n + r.files.length, 0);
      expect(total).toBeGreaterThan(8);
      const cases: [string, object, number | undefined, object][] = [
        // Two files a page: pages cross from one repo into the next.
        ['multi-page', multiRepo, 2, develop],
        ['single-page', multiRepo, undefined, develop],
        ['empty', { type: 'multi-repo', repos: [] }, 2, { repos: [] }],
      ];
      for (const [label, config, pageFiles, expected] of cases) {
        record(id, config);
        const daemon = fakeDaemon(
          pageFiles === undefined ? {} : { pageFiles },
          { '': top.checkout },
        );
        let answered: unknown;
        try {
          answered = await fileIndex(window, 7, id);
        } finally {
          daemon.restore();
        }
        expect([label, reply(answered)]).toEqual([label, reply(expected)]);
        const pages = label === 'multi-page' ? Math.ceil(total / 2) : 1;
        expect([label, daemon.queried.length]).toEqual([label, pages]);
        expect(daemon.queried[0]).toEqual({ workspaceId: id });
        for (const later of daemon.queried.slice(1)) {
          expect(Object.keys(later).sort()).toEqual(['cursor', 'workspaceId']);
          expect(later).toMatchObject({ workspaceId: id });
          expect(typeof Reflect.get(later, 'cursor')).toBe('string');
        }
      }
    });

    it('continues a cursor only for the caller that opened it', async () => {
      const path = repository();
      const index = baselineIndexHandler(
        () => ({ type: 'single-repo', repoPath: path }),
        () => Promise.reject(new Error('no shadow for a local-only repo')),
        undefined,
        { pageFiles: 1 },
      );
      const first = (await index({ workspaceId: workspace })) as {
        nextCursor: string | null;
      };
      expect(first.nextCursor).toEqual(expect.any(String));
      await expect(
        index(
          { workspaceId: workspace, cursor: first.nextCursor },
          { ...daemonIndexCaller, clientInstanceId: 'someone-else' },
        ),
      ).rejects.toMatchObject({ payload: { kind: 'failed_precondition' } });
      await expect(
        index({ workspaceId: 'another-project', cursor: first.nextCursor }),
      ).rejects.toMatchObject({ payload: { kind: 'failed_precondition' } });
      await expect(
        index({ workspaceId: workspace, cursor: first.nextCursor }),
      ).resolves.toMatchObject({ repos: [{ repoId: 'baseline' }] });
    });

    // Ruling 08:25 (Q1, Q5, Q6): the Cowork folder is one uncapped root
    // walked on core-daemon as develop walked it in main, joined from pages.
    describe('Cowork folder (CAN-9912 Ruling 08:25)', () => {
      const cowork = { kind: 'cowork' as const };
      const coworkId = 'cowork-golden';
      /** Nested and unicode names, the managed folder, excluded and linked dirs. */
      function coworkFolder(folder: string): void {
        for (const [path, body] of [
          ['b.md', 'b'],
          ['A.md', 'a'],
          ['äpfel.md', 'u'],
          ['run.log', 'l'],
          ['src/index.ts', 'i'],
          ['src/deep/x.ts', 'x'],
          ['.canopy/notes/note.md', 'n'],
          ['.canopy/prompts/prompt.md', 'p'],
          ['.canopy/attachments/shot.png', 's'],
          ['node_modules/pkg/index.js', 'm'],
        ]) {
          mkdirSync(join(folder, path, '..'), { recursive: true });
          writeFileSync(join(folder, path), body);
        }
        symlinkSync(join(folder, 'src'), join(folder, 'linked-src'));
        symlinkSync(folder, join(folder, 'src', 'loop'));
      }
      function query(
        daemon: Daemon,
        workspaceId: string,
      ): Promise<{ answered: unknown; queried: object[]; walks: number }> {
        const walks = mainWalks();
        const fake = fakeDaemon(daemon, {});
        return fileIndex(window, 7, workspaceId, cowork)
          .then((answered) => ({
            answered,
            queried: fake.queried,
            walks: walks.calls(),
          }))
          .finally(() => {
            fake.restore();
            walks.restore();
          });
      }
      beforeAll(() => {
        coworkFolder(getCoworkWorkspaceRootDir(coworkId));
      });

      it('answers the managed folder byte-equal with develop, one page or many, walking nothing in main', async () => {
        const folder = getCoworkWorkspaceRootDir(coworkId);
        const logs: FileIndexingPreferences = {
          disabledBuiltinGlobIds: [],
          customGlobs: [{ id: 'logs', pattern: '**/*.log', enabled: true }],
        };
        const develop = await developCoworkIndex(folder);
        const files = develop.repos[0]?.files.map((f) => f.relativePath);
        // The managed notes, prompts and attachments are files of the one
        // root; excluded and linked folders are not walked.
        expect(files).toEqual(
          expect.arrayContaining([
            '.canopy/notes/note.md',
            '.canopy/prompts/prompt.md',
            '.canopy/attachments/shot.png',
            'src/deep/x.ts',
            'äpfel.md',
            'run.log',
          ]),
        );
        expect(
          files?.some((path) => /node_modules|linked-src|loop/.test(path)),
        ).toBe(false);
        const cases: [string, Daemon, FileIndexResponse, number][] = [
          ['one page', {}, develop, 1],
          [
            'two files a page',
            { pageFiles: 2 },
            develop,
            Math.ceil((files?.length ?? 0) / 2),
          ],
          [
            'custom exclude',
            { fileIndexing: logs },
            await developCoworkIndex(folder, logs),
            1,
          ],
        ];
        for (const [label, daemon, expected, pages] of cases) {
          const { answered, queried, walks } = await query(daemon, coworkId);
          expect([label, reply(answered)]).toEqual([label, reply(expected)]);
          expect([label, walks]).toEqual([label, 0]);
          expect([label, queried.length]).toEqual([label, pages]);
          expect(queried[0]).toEqual({ workspaceId: coworkId });
          for (const later of queried.slice(1))
            expect(Object.keys(later).sort()).toEqual([
              'cursor',
              'workspaceId',
            ]);
        }
        expect(
          (await developCoworkIndex(folder, logs)).repos[0]?.files.some(
            (f) => f.relativePath === 'run.log',
          ),
        ).toBe(false);
      });

      it('answers an attached folder from the recorded externalPath, as develop walked it', async () => {
        const id = 'cowork-attached';
        const attached = join(root, `attached-${serial++}`);
        coworkFolder(attached);
        const indexPath = join(data, 'workspaces', 'index.json');
        const saved = readFileSync(indexPath, 'utf8');
        json(indexPath, {
          version: 1,
          workspaces: [
            { id: workspace, name: workspace, type: 'single-repo', order: 0 },
            {
              id,
              name: 'Attached',
              type: 'cowork',
              color: '#336699',
              order: 1,
            },
          ],
        });
        json(join(data, 'workspaces', id, 'workspace.json'), {
          version: 1,
          type: 'cowork',
          externalPath: attached,
          repos: [],
        });
        try {
          const { answered, walks } = await query({}, id);
          expect(reply(answered)).toBe(
            reply(await developCoworkIndex(attached)),
          );
          expect(walks).toBe(0);
        } finally {
          writeFileSync(indexPath, saved);
        }
      });

      // Q6: a missing project (and one that is not Cowork) answers the
      // managed home folder with no files, exactly as develop did.
      it('answers a missing or non-Cowork project byte-equal with develop: the managed home, no files', async () => {
        for (const id of ['no-such-cowork', workspace]) {
          const folder = getCoworkWorkspaceRootDir(id);
          const { answered, walks } = await query({}, id);
          expect(answered).toEqual({
            repos: [
              {
                repoId: 'cowork',
                repoName: 'home',
                absolutePath: folder,
                rootKind: 'standalone',
                files: [],
              },
            ],
          });
          expect(reply(answered)).toBe(reply(await developCoworkIndex(folder)));
          expect(walks).toBe(0);
        }
      });

      it("keeps main's data-root spelling when the daemon's differs", async () => {
        const alias = join(root, `data-alias-${serial++}`);
        symlinkSync(data, alias);
        const { answered } = await query({ dataRoot: alias }, coworkId);
        expect(reply(answered)).toBe(
          reply(await developCoworkIndex(getCoworkWorkspaceRootDir(coworkId))),
        );
      });

      it('fails closed with no daemon or a latched one, walking nothing in main', async () => {
        const walks = mainWalks();
        try {
          await expect(
            fileIndex(window, 7, coworkId, cowork),
          ).rejects.toMatchObject({ payload: { kind: 'unavailable' } });
          const latched = fakeDaemon({ latched: true }, {});
          try {
            await expect(
              fileIndex(window, 7, coworkId, cowork),
            ).rejects.toMatchObject({ payload: { kind: 'unavailable' } });
          } finally {
            latched.restore();
          }
          expect(latched.queried).toEqual([]);
          expect(walks.calls()).toBe(0);
        } finally {
          walks.restore();
        }
      });

      it('serves only a Files reader, and a cursor only to the caller that opened it', async () => {
        const index = coworkIndexHandler({ pageFiles: 1 });
        await expect(
          index({ workspaceId: coworkId }, daemonIndexCaller),
        ).rejects.toMatchObject({ payload: { kind: 'permission_denied' } });
        const first = (await index({ workspaceId: coworkId })) as {
          nextCursor: string | null;
        };
        expect(first.nextCursor).toEqual(expect.any(String));
        const reader = {
          ...daemonIndexCaller,
          grants: ['worker.filesystem.read'],
        } as CanopyCallerDescriptor;
        await expect(
          index(
            { workspaceId: coworkId, cursor: first.nextCursor },
            { ...reader, clientInstanceId: 'someone-else' },
          ),
        ).rejects.toMatchObject({ payload: { kind: 'failed_precondition' } });
        await expect(
          index({ workspaceId: 'another-project', cursor: first.nextCursor }),
        ).rejects.toMatchObject({ payload: { kind: 'failed_precondition' } });
        await expect(
          index({ workspaceId: coworkId, cursor: first.nextCursor }),
        ).resolves.toMatchObject({ repos: [{ repoId: 'cowork' }] });
      });
    });
  });
});

describe('Git runner environment membership', () => {
  it('preserves inherited Git selectors while excluding user and secret overlays; archive runner strips selectors', async () => {
    const path = repository();
    const before = { ...process.env };
    try {
      Object.assign(process.env, {
        GIT_DIR: join(path, '.git'),
        GIT_INDEX_FILE: join(path, '.git', 'index'),
        GIT_CONFIG_COUNT: '1',
        GIT_CONFIG_KEY_0: 'canopy.golden',
        GIT_CONFIG_VALUE_0: 'inherited',
        GIT_TERMINAL_PROMPT: '1',
        GCM_INTERACTIVE: 'always',
      });
      registerUserEnvironmentInjector(() => ({
        CANOPY_GOLDEN_USER_OVERLAY: 'not-in-git',
      }));
      registerSecretsEnvInjector(() => ({
        CANOPY_GOLDEN_SECRET_OVERLAY: 'not-in-git',
      }));
      const env = getEnhancedEnv({
        includeCanopySecrets: false,
        environment: false,
      });
      expect(env.GIT_DIR).toBe(process.env.GIT_DIR);
      expect(env.GIT_INDEX_FILE).toBe(process.env.GIT_INDEX_FILE);
      expect(env.GIT_CONFIG_KEY_0).toBe('canopy.golden');
      expect(env.GIT_TERMINAL_PROMPT).toBe('1');
      expect(env.GCM_INTERACTIVE).toBe('always');
      expect(env.CANOPY_GOLDEN_USER_OVERLAY).toBeUndefined();
      expect(env.CANOPY_GOLDEN_SECRET_OVERLAY).toBeUndefined();
      expect(env.PATH).toBeTruthy();
      const archive = archiveGitEnv(process.env);
      expect(archive.GIT_DIR).toBeUndefined();
      expect(archive.GIT_INDEX_FILE).toBeUndefined();
      expect(archive.GIT_CONFIG_KEY_0).toBeUndefined();
      // A real lib/git.ts write must remain usable with the inherited selectors.
      await createBranchAndCheckout(path, 'inherited-selectors', 'HEAD');
      expect(git(path, ['rev-parse', '--abbrev-ref', 'HEAD'])).toBe(
        'inherited-selectors',
      );
    } finally {
      registerUserEnvironmentInjector(null);
      registerSecretsEnvInjector(null);
      for (const key of Object.keys(process.env))
        if (!(key in before)) delete process.env[key];
      Object.assign(process.env, before);
    }
  });
});

describe('per-repo git status coalescing and clean-repo turn-diff skip (CAN-9870)', () => {
  function withCountingSnapshotRuntime(): {
    getSpawnCount: () => number;
    resetCount: () => void;
  } {
    let spawns = 0;
    setGitTreeSnapshotRuntime({
      resolveExecutable: (): Promise<string> => Promise.resolve('git'),
      environment: (): NodeJS.ProcessEnv => process.env,
      childStarted: (): void => {
        spawns += 1;
      },
    });
    return {
      getSpawnCount: (): number => spawns,
      resetCount: (): void => {
        spawns = 0;
      },
    };
  }

  function createDeferred<T>(): {
    promise: Promise<T>;
    resolve: (value: T) => void;
    reject: (error: Error) => void;
  } {
    let resolveFn: ((value: T) => void) | undefined;
    let rejectFn: ((error: Error) => void) | undefined;
    const promise = new Promise<T>((resolvePromise, rejectPromise) => {
      resolveFn = resolvePromise;
      rejectFn = rejectPromise;
    });
    return {
      promise,
      resolve: (value: T): void => {
        resolveFn?.(value);
      },
      reject: (error: Error): void => {
        rejectFn?.(error);
      },
    };
  }

  afterEach(() => {
    setGitTreeSnapshotRuntime();
    invalidateGitStatusCache();
  });

  it('coalesces concurrent calls for the same repo and args, isolates distinct args/repos, and enforces short TTL', async () => {
    const repoA = repository();
    const repoB = repository();
    writeFileSync(join(repoA, 'file.txt'), 'dirty-a\n');
    writeFileSync(join(repoB, 'file.txt'), 'dirty-b\n');
    const counter = withCountingSnapshotRuntime();

    let clock = 1_000;
    const now = (): number => clock;
    const v1Args = ['status', '--porcelain=v1', '-z'];
    const v2Args = ['status', '--porcelain=v2', '-z'];

    const [a1, a2, a3, aV2, b1] = await Promise.all([
      runCoalescedGitStatus(repoA, v1Args, { now }),
      runCoalescedGitStatus(repoA, v1Args, { now }),
      runCoalescedGitStatus(repoA, v1Args, { now }),
      runCoalescedGitStatus(repoA, v2Args, { now }),
      runCoalescedGitStatus(repoB, v1Args, { now }),
    ]);

    expect(a1).toBe(' M file.txt\0');
    expect(a2).toBe(a1);
    expect(a3).toBe(a1);
    expect(aV2).toMatch(/^1 \.M /);
    expect(b1).toBe(' M file.txt\0');
    // 1 for repoA v1 (3 coalesced callers) + 1 for repoA v2 + 1 for repoB v1.
    expect(counter.getSpawnCount()).toBe(3);

    // Within TTL: reuses cached output with zero extra spawns.
    clock += GIT_STATUS_COALESCE_TTL_MS - 1;
    expect(await runCoalescedGitStatus(repoA, v1Args, { now })).toBe(a1);
    expect(counter.getSpawnCount()).toBe(3);

    // After TTL expires: spawns a fresh git status.
    clock += 1;
    expect(await runCoalescedGitStatus(repoA, v1Args, { now })).toBe(a1);
    expect(counter.getSpawnCount()).toBe(4);

    // lib/git.ts additive helper coalesces concurrent callers, reuses within TTL,
    // and spawns again after TTL expiry through the real runGit launch path.
    const libLaunchSpy = jest.spyOn(
      gitExecutable,
      'getResolvedGitExecutableForSpawn',
    );
    try {
      const [lib1, lib2] = await Promise.all([
        runGitStatusCoalesced(['status', '--porcelain=v1'], repoA, { now }),
        runGitStatusCoalesced(['status', '--porcelain=v1'], repoA, { now }),
      ]);
      expect(lib1).toBe('M file.txt');
      expect(lib2).toBe(lib1);
      expect(libLaunchSpy).toHaveBeenCalledTimes(1);

      clock += GIT_STATUS_COALESCE_TTL_MS - 1;
      expect(
        await runGitStatusCoalesced(['status', '--porcelain=v1'], repoA, {
          now,
        }),
      ).toBe('M file.txt');
      expect(libLaunchSpy).toHaveBeenCalledTimes(1);

      clock += 1;
      expect(
        await runGitStatusCoalesced(['status', '--porcelain=v1'], repoA, {
          now,
        }),
      ).toBe('M file.txt');
      expect(libLaunchSpy).toHaveBeenCalledTimes(2);
    } finally {
      libLaunchSpy.mockRestore();
    }
  });

  it('invalidates cached status after real Git writes without disturbing other repos', async () => {
    const repoA = repository();
    const repoB = repository();
    writeFileSync(join(repoA, 'file.txt'), 'dirty-a\n');
    writeFileSync(join(repoB, 'file.txt'), 'dirty-b\n');
    const counter = withCountingSnapshotRuntime();

    const fixedNow = (): number => 10_000;
    const args = ['status', '--porcelain=v1', '-z'];

    expect(await runCoalescedGitStatus(repoA, args, { now: fixedNow })).toBe(
      ' M file.txt\0',
    );
    expect(await runCoalescedGitStatus(repoB, args, { now: fixedNow })).toBe(
      ' M file.txt\0',
    );
    expect(counter.getSpawnCount()).toBe(2);

    // A Git write through main's snapshot runner invalidates repoA only.
    const headCommit = git(repoA, ['rev-parse', 'HEAD']);
    await restoreIndexAndWorkingTreeSnapshot({
      repoPath: repoA,
      headCommit,
      indexSnapshotCommit: headCommit,
      worktreeSnapshotCommit: headCommit,
    });
    // Only the status reads count: the restore's own Git runs are not reads.
    counter.resetCount();
    expect(await runCoalescedGitStatus(repoA, args, { now: fixedNow })).toBe(
      '',
    );
    // repoB still serves its cached status without spawning.
    expect(await runCoalescedGitStatus(repoB, args, { now: fixedNow })).toBe(
      ' M file.txt\0',
    );
    expect(counter.getSpawnCount()).toBe(1);

    // And again after a later edit.
    writeFileSync(join(repoA, 'file.txt'), 'before-restore\n');
    invalidateGitStatusCache(repoA);
    expect(await runCoalescedGitStatus(repoA, args, { now: fixedNow })).toBe(
      ' M file.txt\0',
    );
    await restoreIndexAndWorkingTreeSnapshot({
      repoPath: repoA,
      headCommit,
      indexSnapshotCommit: headCommit,
      worktreeSnapshotCommit: headCommit,
    });
    expect(await runCoalescedGitStatus(repoA, args, { now: fixedNow })).toBe(
      '',
    );
  });

  it('skips full snapshot and turn diff spawns for unchanged clean repos while preserving dirty results', async () => {
    const repo = repository();
    const counter = withCountingSnapshotRuntime();

    // First snapshot populates the clean snapshot entry.
    const startTree = await captureWorkingTreeSha(repo);
    expect(startTree).toBe(git(repo, ['rev-parse', 'HEAD^{tree}']));
    expect(counter.getSpawnCount()).toBeGreaterThan(1);

    // A turn-diff ref in refs/app/ (the daemon writes it) does not
    // invalidate the clean cache.
    git(repo, [
      'update-ref',
      `refs/app/turn-diff-trees/proj-clean/wt-clean/${startTree}`,
      startTree,
    ]);

    // Second snapshot on an unchanged clean repo runs only the single cheap
    // status check (no rev-parse, ls-files, config, add --all, or write-tree).
    counter.resetCount();
    const endTree = await captureWorkingTreeSha(repo);
    expect(endTree).toBe(startTree);
    expect(counter.getSpawnCount()).toBe(1);

    // Diffing identical tree SHAs skips both git diff spawns completely.
    counter.resetCount();
    expect(await diffTreeObjects(repo, startTree, endTree)).toEqual([]);
    expect(counter.getSpawnCount()).toBe(0);

    // A capture started after an external worktree write while an earlier clean
    // probe is still in flight must not join the earlier probe or return the
    // stale cached clean tree.
    const firstProbeEntered = createDeferred<void>();
    const releaseFirstProbe = createDeferred<string>();
    let holdNextResolve = false;
    setGitTreeSnapshotRuntime({
      resolveExecutable: (): Promise<string> => {
        if (holdNextResolve) {
          holdNextResolve = false;
          firstProbeEntered.resolve();
          return releaseFirstProbe.promise;
        }
        return Promise.resolve('git');
      },
      environment: (): NodeJS.ProcessEnv => process.env,
    });
    // Populate lastCleanSnapshots under the installed runtime before arming the gate.
    expect(await captureWorkingTreeSha(repo)).toBe(startTree);
    holdNextResolve = true;
    const overlappingFirstCapture = captureWorkingTreeSha(repo);
    await firstProbeEntered.promise;
    writeFileSync(join(repo, 'file.txt'), 'original\nedited-during-probe\n');
    const freshAfterEditTree = await captureWorkingTreeSha(repo);
    releaseFirstProbe.resolve('git');
    await overlappingFirstCapture;
    expect(freshAfterEditTree).not.toBe(startTree);
    expect(await diffTreeObjects(repo, startTree, freshAfterEditTree)).toEqual([
      {
        path: 'file.txt',
        status: 'modified',
        insertions: 1,
        deletions: 0,
      },
    ]);
    restoreFromHead(repo, 'file.txt');
    const counterAfterOverlap = withCountingSnapshotRuntime();
    expect(await captureWorkingTreeSha(repo)).toBe(startTree);
    counterAfterOverlap.resetCount();
    expect(await captureWorkingTreeSha(repo)).toBe(startTree);
    expect(counterAfterOverlap.getSpawnCount()).toBe(1);

    // External worktree edit immediately bypasses the clean shortcut and diffs accurately.
    writeFileSync(join(repo, 'file.txt'), 'original\nedited\n');
    const editedTree = await captureWorkingTreeSha(repo);
    expect(editedTree).not.toBe(startTree);
    expect(await diffTreeObjects(repo, startTree, editedTree)).toEqual([
      {
        path: 'file.txt',
        status: 'modified',
        insertions: 1,
        deletions: 0,
      },
    ]);

    // Reverting back to clean restores the fast path on subsequent snapshots.
    restoreFromHead(repo, 'file.txt');
    const cleanAgain1 = await captureWorkingTreeSha(repo);
    expect(cleanAgain1).toBe(startTree);
    counterAfterOverlap.resetCount();
    const cleanAgain2 = await captureWorkingTreeSha(repo);
    expect(cleanAgain2).toBe(startTree);
    expect(counterAfterOverlap.getSpawnCount()).toBe(1);

    // Untracked file breaks cleanliness and is captured accurately.
    writeFileSync(join(repo, 'untracked.txt'), 'hello\n');
    const untrackedTree = await captureWorkingTreeSha(repo);
    expect(untrackedTree).not.toBe(startTree);
    expect(await diffTreeObjects(repo, startTree, untrackedTree)).toEqual([
      {
        path: 'untracked.txt',
        status: 'added',
        insertions: 1,
        deletions: 0,
      },
    ]);
    rmSync(join(repo, 'untracked.txt'));

    // New commit moves HEAD: cache misses and returns the new HEAD tree.
    writeFileSync(join(repo, 'committed.txt'), 'v2\n');
    git(repo, ['add', 'committed.txt']);
    git(repo, ['commit', '-qm', 'second']);
    const afterCommitTree = await captureWorkingTreeSha(repo);
    expect(afterCommitTree).toBe(git(repo, ['rev-parse', 'HEAD^{tree}']));
    expect(afterCommitTree).not.toBe(startTree);

    // Setting assume-unchanged mutates the index fingerprint and forces a full capture.
    git(repo, ['update-index', '--assume-unchanged', 'file.txt']);
    writeFileSync(join(repo, 'file.txt'), 'hidden-edit\n');
    const assumeUnchangedTree = await captureWorkingTreeSha(repo);
    expect(assumeUnchangedTree).not.toBe(afterCommitTree);
    expect(
      await diffTreeObjects(repo, afterCommitTree, assumeUnchangedTree),
    ).toEqual([
      {
        path: 'file.txt',
        status: 'modified',
        insertions: 1,
        deletions: 1,
      },
    ]);

    // Attribute-source captures never reuse the default clean-repo cache.
    git(repo, ['update-index', '--no-assume-unchanged', 'file.txt']);
    restoreFromHead(repo, 'file.txt');
    const baselineClean = await captureWorkingTreeSha(repo);
    const emptyTree = await resolveEmptyTreeId(repo);
    counterAfterOverlap.resetCount();
    const attrTree = await captureWorkingTreeSha(repo, {
      attributeSource: emptyTree,
    });
    expect(attrTree).toBe(baselineClean);
    expect(counterAfterOverlap.getSpawnCount()).toBeGreaterThan(1);
  });

  it('propagates errors to all coalesced callers and never caches failed results', async () => {
    const nonRepo = join(root, `not-a-repo-${serial++}`);
    mkdirSync(nonRepo);
    const counter = withCountingSnapshotRuntime();
    const args = ['status', '--porcelain=v1', '-z'];

    const realResults = await Promise.allSettled([
      runCoalescedGitStatus(nonRepo, args),
      runCoalescedGitStatus(nonRepo, args),
      runCoalescedGitStatus(nonRepo, args),
    ]);

    expect(counter.getSpawnCount()).toBe(1);
    for (const outcome of realResults) {
      expect(outcome.status).toBe('rejected');
      if (outcome.status === 'rejected') {
        expect(String(outcome.reason)).toMatch(/not a git repository/i);
      }
    }

    // Subsequent call after initializing the repository retries and succeeds (failure was not cached).
    git(nonRepo, ['init', '-q']);
    expect(await runCoalescedGitStatus(nonRepo, args)).toBe('');
    expect(counter.getSpawnCount()).toBe(2);
  });
});

describe('CAN-9912 a paired controller reverts through the daemon (Ruling 14:10)', () => {
  const operation = 'worker.git.checkout.file.revert';
  const appLifetime = new AbortController().signal;
  beforeEach(() => {
    mockBridgeMayCommit = true;
  });
  afterEach(() => {
    mockBridgeMayCommit = undefined;
  });
  interface Sent {
    readonly session: CanopyCallerDescriptor;
    readonly owner: AbortSignal;
    readonly name: string;
    readonly params: Record<string, unknown>;
  }
  function bridgeSender(id: number): CallerLifetimeSender {
    return {
      id,
      isDestroyed: (): boolean => false,
      on: (): void => undefined,
      removeListener: (): void => undefined,
    } as unknown as CallerLifetimeSender;
  }
  /** Installs the real route over a fake daemon session; returns what it sent. */
  function installPairedRoute(daemon: {
    readonly revision?: number;
    readonly unreachable?: boolean;
    readonly selected?: boolean;
  }): { sent: Sent[]; uninstall: () => void } {
    const sent: Sent[] = [];
    const connections = {
      get: (
        session: CanopyCallerDescriptor,
        owner: AbortSignal,
      ): Promise<unknown> => {
        if (daemon.unreachable)
          return Promise.reject(
            markUnreachable(
              new CanopyClientError({
                kind: 'deadline_exceeded',
                message: 'Attach timed out.',
                retry: { kind: 'never' },
              }),
              'connect_timeout',
            ),
          );
        return Promise.resolve({
          client: {
            signal: new AbortController().signal,
            manifest: {
              has: (_kind: string, name: string): boolean => name === operation,
              schemaRevisions: new Map([[operation, daemon.revision ?? 2]]),
            },
            instruction: (name: string, params: Record<string, unknown>) => {
              sent.push({ session, owner, name, params });
              return Promise.resolve({});
            },
          },
        });
      },
    };
    const route = createDaemonGitWriteRoute({
      lifetime: createElectronDaemonCallerLifetime(),
      connections: () =>
        connections as unknown as ReturnType<
          DaemonGitWriteRouteOptions['connections']
        >,
      hostContext: () => Promise.resolve({ authorityId: 'daemon-auth' }),
      workspaceType: () => 'single-repo',
      resolveWorktreeTargetIds: (projectId, worktreeId) => ({
        projectId,
        worktreeId,
      }),
      platform: 'linux',
      checkoutWriteSelectable: new Set(
        daemon.selected === false ? [] : [operation],
      ),
      lifecycleOwner: appLifetime,
    });
    return { sent, uninstall: installDaemonCheckoutWriteRoute(route) };
  }
  const pairedEvent = (senderId = 9): object => ({
    remoteDeviceId: 'device-01',
    remoteBridge: true,
    sender: bridgeSender(senderId),
  });

  it("sends the revert on main's own peer session naming the paired device, and leaves the checkout to the daemon", async () => {
    const { path, id } = ipcWorktree();
    writeFileSync(join(path, 'file.txt'), 'edited\n');
    const { sent, uninstall } = installPairedRoute({});
    try {
      await expect(
        revertIpc(id, { status: 'modified' }, pairedEvent()),
      ).resolves.toBeUndefined();
    } finally {
      uninstall();
    }
    expect(sent).toHaveLength(1);
    expect(sent[0]?.session).toMatchObject({
      principalId: 'core',
      clientInstanceId: 'desktop-core-git',
      interfaceKind: 'desktop',
      authorityId: 'daemon-auth',
    });
    expect(
      sent.map(({ owner, name, params }) => ({ owner, name, params })),
    ).toEqual([
      {
        // The shared core Git session keeps the app's lifetime, never the
        // bridge's, so a paired revert cannot close another write's session.
        owner: appLifetime,
        name: operation,
        params: {
          scope: {
            workspaceId: workspace,
            worktreeId: id,
            authorityId: 'daemon-auth',
          },
          filePath: 'file.txt',
          status: 'modified',
          origin: {
            kind: 'remoteDevice',
            deviceId: 'device-01',
            clientInstanceId: 'remote-bridge:9',
          },
        },
      },
    ]);
    // Main ran no Git: the daemon owns the effect.
    expect(readFileSync(join(path, 'file.txt'), 'utf8')).toBe('edited\n');
  });

  it.each([
    ['a daemon without revision 2', { revision: 1 }, 9],
    ['an unreachable daemon', { unreachable: true }, 9],
    ['an unselected revert', { selected: false }, 9],
    ['a bridge that is not the sender', {}, 10],
  ] as const)(
    'refuses for %s, sending nothing and reverting nothing in Electron',
    async (_case, daemon, senderId) => {
      const { path, id } = ipcWorktree();
      writeFileSync(join(path, 'file.txt'), 'edited\n');
      const { sent, uninstall } = installPairedRoute(daemon);
      try {
        await expect(
          revertIpc(
            id,
            { status: 'modified' },
            {
              ...pairedEvent(senderId),
              sender: bridgeSender(senderId),
              ...(senderId !== 9 && {
                // The caller names bridge 9; the IPC sender is another.
                remoteBridgeId: 9,
              }),
            },
          ),
        ).rejects.toMatchObject({
          payload: { code: 'worker.git.checkoutWrite.callerRefused' },
        });
      } finally {
        uninstall();
      }
      expect(sent).toEqual([]);
      expect(readFileSync(join(path, 'file.txt'), 'utf8')).toBe('edited\n');
    },
  );

  it('refuses a controller that lost its pairing before the send, sending nothing', async () => {
    const { path, id } = ipcWorktree();
    writeFileSync(join(path, 'file.txt'), 'edited\n');
    const { sent, uninstall } = installPairedRoute({});
    try {
      for (const revoked of [false, undefined]) {
        mockBridgeMayCommit = revoked;
        await expect(
          revertIpc(id, { status: 'modified' }, pairedEvent()),
        ).rejects.toMatchObject({
          payload: { code: 'worker.git.checkoutWrite.callerRefused' },
        });
      }
    } finally {
      uninstall();
    }
    expect(sent).toEqual([]);
    expect(readFileSync(join(path, 'file.txt'), 'utf8')).toBe('edited\n');
  });

  it('keeps a local window revert on its own path, naming no device', async () => {
    const { path, id } = ipcWorktree();
    writeFileSync(join(path, 'file.txt'), 'edited\n');
    const { sent, uninstall } = installPairedRoute({});
    try {
      // No window sender, so it stays on the window path: refused there
      // (CAN-9912 L6 revert-file, Ruling 08:20 Q1), never in process.
      await expect(
        revertIpc(id, { status: 'modified' }, {}),
      ).rejects.toMatchObject({
        payload: { kind: 'unavailable', retry: { kind: 'never' } },
      });
    } finally {
      uninstall();
    }
    expect(sent).toEqual([]);
    expect(readFileSync(join(path, 'file.txt'), 'utf8')).toBe('edited\n');
  });

  // One kind per code (CAN-9912 #13633 follow-up): main's own refusal and the
  // daemon's admission refusal both read permission_denied, and the revert's
  // IPC reply presents the code with copy a paired controller may show.
  it('refuses a paired revert as permission_denied and replies with the same user-facing copy as the daemon refusal', async () => {
    const { toIpcRejection } = await import('../ipc/app-error-rejection');
    const { CanopyOperationError } =
      await import('@canopy/core-runtime/runtime/errors');
    const { remoteDisplayAppErrorCode } =
      await import('@canopy/protocol/app-errors');
    const { path, id } = ipcWorktree();
    writeFileSync(join(path, 'file.txt'), 'edited\n');
    const { sent, uninstall } = installPairedRoute({ unreachable: true });
    let desktopRefusal: unknown;
    try {
      desktopRefusal = await revertIpc(
        id,
        { status: 'modified' },
        pairedEvent(),
      ).then(
        () => undefined,
        (error: unknown) => error,
      );
    } finally {
      uninstall();
    }
    expect(sent).toEqual([]);
    expect(readFileSync(join(path, 'file.txt'), 'utf8')).toBe('edited\n');
    expect(desktopRefusal).toMatchObject({
      payload: {
        kind: 'permission_denied',
        code: 'worker.git.checkoutWrite.callerRefused',
        retry: { kind: 'never' },
      },
    });
    // As the daemon refuses an unadmitted origin (git-bridge-admission.ts).
    const daemonRefusal = new CanopyOperationError({
      kind: 'permission_denied',
      code: 'worker.git.checkoutWrite.callerRefused',
      message: 'The file revert names an unknown paired device.',
      retry: { kind: 'never' },
    });
    const replies = [desktopRefusal, daemonRefusal].map(
      (error) =>
        JSON.parse(
          toIpcRejection(IPC_CHANNELS.activityRevertFile, error).message,
        ) as {
          appError?: { code?: string; copy?: unknown };
          operationFailure?: { status?: string; code?: string };
        },
    );
    for (const reply of replies) {
      expect(reply.operationFailure).toMatchObject({
        status: 'permission_denied',
        code: 'worker.git.checkoutWrite.callerRefused',
      });
      expect(reply.appError).toMatchObject({
        code: 'input.remote_sidebar_change_refused',
        copy: {
          title: 'The paired session no longer authorizes this change.',
          description: 'Pair with that computer again, then make the change.',
        },
      });
      // A paired controller shows this copy, not the host's raw text.
      expect(remoteDisplayAppErrorCode(reply.appError?.code)).toBe(
        'input.remote_sidebar_change_refused',
      );
    }
  });
});

// CAN-9912 (boss Ruling 18:32 Dec 13): main's own checkout writes and a
// window's file revert refuse a daemon outage, as L7 #13649 does for window
// Git writes, and never run in Electron main.
describe('CAN-9912 core checkout writes and the window revert fail closed on a daemon outage', () => {
  type Outage =
    | 'latched'
    | 'host_unavailable'
    | 'start_failed'
    | 'connection_lost'
    | 'lease'
    | 'closed';
  const OUTAGES: readonly Outage[] = [
    'latched',
    'host_unavailable',
    'start_failed',
    'connection_lost',
    'lease',
    'closed',
  ];
  const appLifetime = new AbortController().signal;
  const sha = 'a'.repeat(40);
  const { DAEMON_LEASE_REQUIRED_MESSAGE } = jest.requireActual<{
    DAEMON_LEASE_REQUIRED_MESSAGE: string;
  }>('@canopy/core-runtime/runtime/errors');
  const { CanopyOperationError } = jest.requireActual<{
    CanopyOperationError: new (...args: never[]) => Error;
  }>('@canopy/core-runtime/runtime/errors');
  const outageRefusal = {
    payload: { kind: 'unavailable', retry: { kind: 'same_request' } },
  };
  function windowSender(id: number): CallerLifetimeSender {
    return {
      id,
      isDestroyed: (): boolean => false,
      on: (): void => undefined,
      removeListener: (): void => undefined,
    } as unknown as CallerLifetimeSender;
  }
  interface Daemon {
    outage?: Outage;
    unadvertised?: boolean;
    recovering?: boolean;
    workspaceType?: WorkspaceType | null;
  }
  /** Installs the production-shaped route (failClosed, health latch) over a fake daemon. */
  function installOutageRoute(
    platform: 'darwin' | 'linux' | 'win32',
    daemon: Daemon,
  ): {
    sent: string[];
    params: unknown[];
    get: jest.Mock;
    uninstall: () => void;
  } {
    const sent: string[] = [];
    const params: unknown[] = [];
    const connection = new AbortController();
    const get = jest.fn((): Promise<unknown> => {
      if (daemon.outage === 'closed') connection.abort();
      if (
        daemon.outage === 'start_failed' ||
        daemon.outage === 'connection_lost'
      )
        return Promise.reject(markUnreachable(new Error(), daemon.outage));
      if (daemon.outage === 'lease')
        return Promise.reject(
          new CanopyClientError({
            kind: 'not_found',
            message: DAEMON_LEASE_REQUIRED_MESSAGE,
            retry: { kind: 'never' },
          }),
        );
      return Promise.resolve({
        client: {
          signal: connection.signal,
          manifest: {
            has: (): boolean => daemon.unadvertised !== true,
            schemaRevisions: new Map<string, number>(),
          },
          instruction: (
            name: string,
            sentParams: unknown,
          ): Promise<unknown> => {
            sent.push(name);
            params.push(sentParams);
            return Promise.resolve(
              name === 'worker.git.patch.apply'
                ? { appliedWithConflicts: false }
                : {},
            );
          },
        },
      });
    });
    const route = createDaemonGitWriteRoute({
      platform,
      failClosed: true,
      reachable: (): boolean => daemon.outage !== 'latched',
      recovering: (): boolean => daemon.recovering === true,
      lifetime: createElectronDaemonCallerLifetime(),
      connections: () =>
        ({ get }) as unknown as ReturnType<
          DaemonGitWriteRouteOptions['connections']
        >,
      hostContext: () =>
        daemon.outage === 'host_unavailable'
          ? Promise.reject(new Error('Host setup failed'))
          : Promise.resolve({ authorityId: 'daemon-auth' }),
      workspaceType: () =>
        daemon.workspaceType === undefined
          ? 'single-repo'
          : daemon.workspaceType,
      resolveWorktreeTargetIds: (projectId, worktreeId) => ({
        projectId,
        worktreeId,
      }),
      lifecycleOwner: appLifetime,
    });
    return {
      sent,
      params,
      get,
      uninstall: installDaemonCheckoutWriteRoute(route),
    };
  }
  /** The seven core-caller writes through main's own route helpers. */
  function coreWrites(
    direct: jest.Mock,
  ): Record<string, () => Promise<unknown>> {
    const scope = { workspaceId: workspace, worktreeId: 'wt-core' };
    return {
      'worker.git.checkout.snapshot.restore': () =>
        routeCoreSnapshotRestore({ scope, treeSha: sha }, direct),
      'worker.git.checkout.turnRef.persist': () =>
        routeCoreTurnRefPersist({ scope, treeSha: sha }, direct),
      'worker.git.checkout.reset': () =>
        routeCoreCheckoutReset({ scope, ref: sha }, direct),
      'worker.git.checkout.clean': () =>
        routeCoreCheckoutClean({ scope }, direct),
      'worker.git.checkout.paths.restore': () =>
        routeCoreCheckoutPathsRestore(
          { scope, ref: sha, paths: ['file.txt'] },
          direct,
        ),
      'worker.git.checkout.paths.remove': () =>
        routeCoreCheckoutPathsRemove({ scope, paths: ['file.txt'] }, direct),
      'worker.git.patch.apply': () =>
        routeCorePatchApply(
          { scope, patch: 'diff --git a/x b/x\n', mode: 'index' },
          direct,
        ),
    };
  }
  const windowEvent = (): object => ({ sender: windowSender(1) });
  const windowRefusal = {
    payload: { kind: 'unavailable', retry: { kind: 'never' } },
  };

  for (const platform of ['darwin', 'linux', 'win32'] as const) {
    it.each(OUTAGES)(
      `${platform}: all eight writes refuse a %s daemon as unavailable, with nothing run in main`,
      async (outage) => {
        const { path, id } = ipcWorktree();
        writeFileSync(join(path, 'file.txt'), 'edited\n');
        const direct = jest.fn().mockResolvedValue(undefined);
        const { sent, uninstall } = installOutageRoute(platform, { outage });
        try {
          for (const write of Object.values(coreWrites(direct))) {
            const result = write();
            await expect(result).rejects.toBeInstanceOf(CanopyOperationError);
            await expect(result).rejects.toMatchObject(outageRefusal);
            await expect(result).rejects.not.toHaveProperty('payload.code');
          }
          // The window revert, through the registered activity:revert-file.
          const revert = revertIpc(id, { status: 'modified' }, windowEvent());
          await expect(revert).rejects.toMatchObject(outageRefusal);
          // A paired controller's revert keeps its own refusal (#13645).
          await expect(
            revertIpc(
              id,
              { status: 'modified' },
              {
                remoteDeviceId: 'device-01',
                remoteBridge: true,
                sender: windowSender(9),
              },
            ),
          ).rejects.toMatchObject({
            payload: { code: 'worker.git.checkoutWrite.callerRefused' },
          });
        } finally {
          uninstall();
        }
        expect(direct).not.toHaveBeenCalled();
        expect(sent).toEqual([]);
        expect(readFileSync(join(path, 'file.txt'), 'utf8')).toBe('edited\n');
      },
    );

    it(`${platform}: a healthy daemon gets each write once and main runs none`, async () => {
      const { path, id } = ipcWorktree();
      writeFileSync(join(path, 'file.txt'), 'edited\n');
      const direct = jest.fn().mockResolvedValue(undefined);
      const { sent, uninstall } = installOutageRoute(platform, {});
      try {
        for (const write of Object.values(coreWrites(direct))) await write();
        await revertIpc(id, { status: 'modified' }, windowEvent());
      } finally {
        uninstall();
      }
      expect(direct).not.toHaveBeenCalled();
      expect(sent).toEqual([
        ...Object.keys(coreWrites(direct)),
        'worker.git.checkout.file.revert',
      ]);
      // The fake daemon reverted nothing, so main did not either.
      expect(readFileSync(join(path, 'file.txt'), 'utf8')).toBe('edited\n');
    });
  }

  // CAN-9912 L6 revert-file (Ruling 08:20 Q1, Ruling 13:58): the route
  // helpers keep #13649's caller-supplied path for both; the window revert
  // runs nothing in process: an unadvertised daemon refuses it, and an
  // unrouted workspace's revert is sent to the daemon (here unreachable).
  it("keeps the helpers' caller path for an unadvertised write and an unrouted workspace, and never reverts a window file in main", async () => {
    for (const daemon of [
      { unadvertised: true },
      { outage: 'start_failed', workspaceType: null },
    ] as const) {
      const { path, id } = ipcWorktree();
      writeFileSync(join(path, 'file.txt'), 'edited\n');
      const direct = jest.fn().mockResolvedValue(undefined);
      const { sent, uninstall } = installOutageRoute('linux', daemon);
      const unrouted = 'workspaceType' in daemon;
      try {
        for (const write of Object.values(coreWrites(direct))) await write();
        const revert = revertIpc(id, { status: 'modified' }, windowEvent());
        await expect(revert).rejects.toMatchObject(
          unrouted ? outageRefusal : windowRefusal,
        );
      } finally {
        uninstall();
      }
      expect(direct).toHaveBeenCalledTimes(7);
      expect(sent).toEqual([]);
      expect(readFileSync(join(path, 'file.txt'), 'utf8')).toBe('edited\n');
    }
  });

  it('sends the live Git status of a window revert over the stale modal status', async () => {
    const { path, id } = ipcWorktree();
    writeFileSync(join(path, 'file.txt'), 'edited\n');
    const { params, uninstall } = installOutageRoute('linux', {});
    try {
      await expect(
        revertIpc(id, { status: 'untracked' }, windowEvent()),
      ).resolves.toBeUndefined();
    } finally {
      uninstall();
    }
    expect(params).toEqual([
      expect.objectContaining({ filePath: 'file.txt', status: 'modified' }),
    ]);
  });

  // CAN-9912 L6 revert-file (Ruling 08:20 Q1, Q3): a window revert the daemon
  // does not take is refused, and an unknown status or a malformed scope is
  // refused as invalid_argument; none reaches worker.git.file.revert.
  it('refuses an unsent window revert and an unknown or malformed one, with no in-process revert', async () => {
    const { path, id } = ipcWorktree();
    writeFileSync(join(path, 'file.txt'), 'edited\n');
    const invalid = {
      payload: { kind: 'invalid_argument', retry: { kind: 'never' } },
    };
    const sends: string[] = [];
    const unadvertised = installOutageRoute('linux', { unadvertised: true });
    try {
      for (const event of [windowEvent(), {}, { sender: windowSender(2) }])
        await expect(
          revertIpc(id, { status: 'modified' }, event),
        ).rejects.toMatchObject(windowRefusal);
    } finally {
      unadvertised.uninstall();
    }
    const healthy = installOutageRoute('linux', {});
    try {
      await expect(
        revertIpc(
          id,
          { status: 'unknown', filePath: 'other.txt' },
          windowEvent(),
        ),
      ).rejects.toMatchObject({
        ...invalid,
        message:
          'Cannot revert file "other.txt": unknown status is not supported',
      });
      await expect(
        revertIpc(id, { status: 'modified', repoId: '' }, windowEvent()),
      ).rejects.toMatchObject(invalid);
    } finally {
      healthy.uninstall();
    }
    sends.push(...unadvertised.sent, ...healthy.sent);
    // No route installed at all.
    await expect(
      revertIpc(id, { status: 'modified' }, windowEvent()),
    ).rejects.toMatchObject(windowRefusal);
    expect(sends).toEqual([]);
    expect(readFileSync(join(path, 'file.txt'), 'utf8')).toBe('edited\n');
  });

  it('still refuses every write during W5 recovery, never in main', async () => {
    for (const outage of [undefined, 'start_failed'] as const) {
      const direct = jest.fn().mockResolvedValue(undefined);
      const { uninstall } = installOutageRoute('linux', {
        ...(outage === undefined ? { unadvertised: true } : { outage }),
        recovering: true,
      });
      try {
        for (const write of Object.values(coreWrites(direct)))
          await expect(write()).rejects.toMatchObject({
            payload: { kind: 'unavailable' },
          });
      } finally {
        uninstall();
      }
      expect(direct).not.toHaveBeenCalled();
    }
  });

  // Boss condition (b): a turn ref that cannot be persisted leaves that turn
  // "diff unavailable" (null), never a partial or wrong diff, and the turn
  // still completes.
  it('marks the turn diff unavailable when its turn ref is refused, and the turn still completes', async () => {
    const { captureTurnStart, captureTurnEndAndDiffs } =
      await import('../lib/turn-diff-capture');
    const otherRefs = (path: string): string[] =>
      git(path, ['for-each-ref', '--format=%(refname)'])
        .split('\n')
        .filter((ref) => ref !== '' && !ref.startsWith('refs/heads/'));
    // Refused at the end: the start ref went to the daemon.
    {
      const { path, id } = ipcWorktree();
      const daemon: Daemon = {};
      const { sent, uninstall } = installOutageRoute('linux', daemon);
      try {
        await expect(
          captureTurnStart('turn-end-refused', workspace, id),
        ).resolves.toBeUndefined();
        writeFileSync(join(path, 'file.txt'), 'edited\n');
        daemon.outage = 'start_failed';
        await expect(
          captureTurnEndAndDiffs('turn-end-refused', { userMessageId: 'u1' }),
        ).resolves.toBeNull();
      } finally {
        uninstall();
      }
      expect(sent).toEqual(['worker.git.checkout.turnRef.persist']);
      expect(otherRefs(path)).toEqual([]);
    }
    // Refused at the start: no baseline, so no diff at the end either.
    {
      const { path, id } = ipcWorktree();
      const daemon: Daemon = { outage: 'latched' };
      const { sent, uninstall } = installOutageRoute('linux', daemon);
      try {
        await expect(
          captureTurnStart('turn-start-refused', workspace, id),
        ).resolves.toBeUndefined();
        writeFileSync(join(path, 'file.txt'), 'edited\n');
        delete daemon.outage;
        await expect(
          captureTurnEndAndDiffs('turn-start-refused', { userMessageId: 'u2' }),
        ).resolves.toBeNull();
      } finally {
        uninstall();
      }
      expect(sent).toEqual([]);
      expect(otherRefs(path)).toEqual([]);
    }
    // Control: a healthy daemon gives the turn its diff.
    {
      const { path, id } = ipcWorktree();
      const { uninstall } = installOutageRoute('linux', {});
      try {
        await captureTurnStart('turn-healthy', workspace, id);
        writeFileSync(join(path, 'file.txt'), 'edited\n');
        const diffs = await captureTurnEndAndDiffs('turn-healthy', {
          userMessageId: 'u3',
        });
        expect(diffs?.turn.files.map((file) => file.path)).toEqual([
          'file.txt',
        ]);
      } finally {
        uninstall();
      }
    }
  });

  // CAN-9912 G2b (Ruling 06:34 Q2): main never writes a turn ref. Where the
  // daemon does not take the write (no route, an unadvertised op, an unrouted
  // workspace), the ref is refused, logged and not written; the turn's diff
  // is still captured, so only remote pair reads of that turn are refused.
  it('writes no turn ref in process where the daemon does not take it, and still captures the diff', async () => {
    const { captureTurnStart, captureTurnEndAndDiffs } =
      await import('../lib/turn-diff-capture');
    const warn = jest
      .spyOn(console, 'warn')
      .mockImplementation(() => undefined);
    try {
      for (const daemon of [
        undefined,
        { unadvertised: true },
        { workspaceType: null },
      ] satisfies (Daemon | undefined)[]) {
        const { path, id } = ipcWorktree();
        const route =
          daemon === undefined
            ? undefined
            : installOutageRoute('linux', daemon);
        const sessionKey = `turn-ref-unrouted-${serial++}`;
        try {
          await captureTurnStart(sessionKey, workspace, id);
          writeFileSync(join(path, 'file.txt'), 'edited\n');
          const diffs = await captureTurnEndAndDiffs(sessionKey, {
            userMessageId: 'u1',
          });
          expect(diffs?.turn.files.map((file) => file.path)).toEqual([
            'file.txt',
          ]);
        } finally {
          route?.uninstall();
        }
        expect(route?.sent ?? []).toEqual([]);
        expect(
          git(path, ['for-each-ref', '--format=%(refname)', 'refs/app']),
        ).toBe('');
      }
      // Logged once per repo and capture: three turns, each start and end.
      const logged = warn.mock.calls.filter(
        ([message]) => message === '[turn-diff-capture] turn ref not written',
      );
      expect(logged).toHaveLength(6);
      for (const [, detail] of logged)
        expect(detail).toMatchObject({
          workspaceId: workspace,
          error: { payload: { kind: 'unavailable', retry: { kind: 'never' } } },
        });
    } finally {
      warn.mockRestore();
    }
  });

  // A refused end capture must not leave the last end as the next wake's
  // baseline: the next wake's own diff would then also carry the refused
  // wake's edits under the wrong turn.
  it("never files a refused wake's edits under the next wake after the daemon recovers", async () => {
    const { captureTurnStart, captureTurnEndAndDiffs } =
      await import('../lib/turn-diff-capture');
    const sessionKey = 'wake-baseline-refused';
    const { path, id } = ipcWorktree();
    const daemon: Daemon = {};
    const { uninstall } = installOutageRoute('linux', daemon);
    const paths = (
      diff: { files: { path: string }[] } | undefined,
    ): string[] | undefined => diff?.files.map((file) => file.path);
    try {
      await captureTurnStart(sessionKey, workspace, id);
      // The prompt's own end sets the first baseline.
      await expect(
        captureTurnEndAndDiffs(sessionKey, { userMessageId: 'u1' }),
      ).resolves.not.toBeNull();
      // Wake A edits, and its end is refused by the outage.
      writeFileSync(join(path, 'wake1.txt'), 'a\n');
      daemon.outage = 'start_failed';
      await expect(
        captureTurnEndAndDiffs(sessionKey, {
          userMessageId: 'u1',
          wakeTurnId: 'wake-a',
        }),
      ).resolves.toBeNull();
      // Wake B runs on a recovered daemon.
      delete daemon.outage;
      writeFileSync(join(path, 'wake2.txt'), 'b\n');
      const wakeB = await captureTurnEndAndDiffs(sessionKey, {
        userMessageId: 'u1',
        wakeTurnId: 'wake-b',
      });
      // The prompt's diff stays cumulative; wake B has no baseline of its
      // own, so it gets no per-wake diff rather than wake A's edits.
      expect(paths(wakeB?.turn)).toEqual(['wake1.txt', 'wake2.txt']);
      expect(wakeB?.sinceLastEnd).toBeUndefined();
      // Wake B's end is a fresh baseline: wake C's diff is its own.
      writeFileSync(join(path, 'wake3.txt'), 'c\n');
      const wakeC = await captureTurnEndAndDiffs(sessionKey, {
        userMessageId: 'u1',
        wakeTurnId: 'wake-c',
      });
      expect(paths(wakeC?.sinceLastEnd)).toEqual(['wake3.txt']);
    } finally {
      uninstall();
    }
  });

  // Boss condition (c): the PR splitter's own rollback still runs.
  it("surfaces a refused carve write and still runs the splitter's rollback through the daemon", async () => {
    const { carveChild, CarveError } =
      await import('../lib/github-pr-splitter');
    const repo = repository();
    const base = git(repo, ['rev-parse', 'HEAD']);
    git(repo, ['checkout', '-qb', 'head']);
    writeFileSync(join(repo, 'file.txt'), 'changed\n');
    git(repo, ['commit', '-qam', 'change']);
    const head = git(repo, ['rev-parse', 'HEAD']);
    git(repo, ['checkout', '-q', 'main']);
    const carve = (): Promise<unknown> =>
      carveChild({
        repoPath: repo,
        childBaseRef: base,
        headSha: head,
        child: {
          index: 1,
          title: 'refactor: change',
          type: 'refactor',
          dependsOn: [],
          changes: [{ file: 'file.txt', hunks: 'all' }],
          renames: [],
          testProof: '',
          risk: 'low',
          rationale: '',
        },
        snapshot: {
          baseRef: base,
          headRef: head,
          files: [
            {
              path: 'file.txt',
              kind: 'modified',
              isBinary: false,
              additions: 1,
              deletions: 1,
              hunks: [],
            },
          ],
          totalAdditions: 1,
          totalDeletions: 1,
        },
        buildTestCommand: '',
        commitMessage: 'carve',
        signal: new AbortController().signal,
        deps: { runVerifyCommand: jest.fn() },
        scope: { workspaceId: workspace, worktreeId: 'wt-split' },
      });
    // The daemon drops before the carve's write and is back for the rollback.
    {
      const { sent, get, uninstall } = installOutageRoute('linux', {});
      get.mockImplementationOnce(() =>
        Promise.reject(markUnreachable(new Error(), 'connection_lost')),
      );
      try {
        const result = carve();
        await expect(result).rejects.toBeInstanceOf(CarveError);
        await expect(result).rejects.toThrow(
          "Couldn't make the Git change because the background service is unavailable. Try again.",
        );
      } finally {
        uninstall();
      }
      expect(sent).toEqual([
        'worker.git.checkout.reset',
        'worker.git.checkout.clean',
      ]);
    }
    // The outage lasts: the rollback is refused too, the carve's own refusal
    // still surfaces, and main writes nothing.
    {
      const { sent, uninstall } = installOutageRoute('linux', {
        outage: 'latched',
      });
      try {
        await expect(carve()).rejects.toThrow(
          "Couldn't make the Git change because the background service is unavailable. Try again.",
        );
      } finally {
        uninstall();
      }
      expect(sent).toEqual([]);
    }
    expect(readFileSync(join(repo, 'file.txt'), 'utf8')).toBe('original\n');
    expect(git(repo, ['status', '--porcelain'])).toBe('');
    expect(git(repo, ['rev-parse', 'HEAD'])).toBe(base);
  });

  // Boss condition (a) at chat reset-to-point: with nothing restored yet, the
  // refusal reaches the window typed, not wrapped into an untyped Error.
  it('rejects a chat reset-to-point with the typed refusal and restores nothing in main', async () => {
    const { resetChatToPoint } = await import('../lib/chat-reset-to-point');
    const { toIpcRejection } = await import('../ipc/app-error-rejection');
    const { path, id } = ipcWorktree();
    const startTree = git(path, ['rev-parse', 'HEAD^{tree}']);
    writeFileSync(join(path, 'file.txt'), 'edited\n');
    const read = jest
      .spyOn(chatTabsReader, 'readChatTabsFile')
      .mockResolvedValue({
        tabs: [
          {
            id: 'chat-1',
            messages: [{ id: 'u1', role: 'user', blocks: [] }],
            turnDiffs: {
              u1: { treeRefs: [{ startTree, endTree: startTree }] },
            },
          },
        ],
      } as unknown as Awaited<
        ReturnType<typeof chatTabsReader.readChatTabsFile>
      >);
    const { uninstall } = installOutageRoute('linux', {
      outage: 'start_failed',
    });
    let refusal: unknown;
    try {
      refusal = await resetChatToPoint({
        projectId: workspace,
        worktreeId: id,
        chatId: 'chat-1',
        userMessageId: 'u1',
      }).then(
        () => undefined,
        (error: unknown) => error,
      );
    } finally {
      uninstall();
      read.mockRestore();
    }
    expect(refusal).toBeInstanceOf(CanopyOperationError);
    expect(refusal).toMatchObject(outageRefusal);
    const reply = JSON.parse(
      toIpcRejection(IPC_CHANNELS.chatResetToPoint, refusal).message,
    ) as { operationFailure?: { status?: string; retry?: { kind?: string } } };
    expect(reply.operationFailure).toMatchObject({
      status: 'unavailable',
      retry: { kind: 'same_request' },
    });
    expect(readFileSync(join(path, 'file.txt'), 'utf8')).toBe('edited\n');
  });
});

// CAN-9912 L6 (Rulings 13:58 and 13:51): worker.git.file.revert and
// worker.git.snapshot.restore are retired, so main reverts and restores
// nothing in process. A window revert reaches core-daemon for every home it
// may serve: code-review and plan-explore map to the worktree they borrow
// (an unregistered borrow is refused), Cowork, custom Bot and unregistered
// workspaces go as named for the daemon's records to serve or refuse, and
// the shared-container viewer stays refused. A chat reset the daemon does not
// take is refused as worker.git.checkoutWrite.restoreUnserved, never retried.
describe('CAN-9912 L6 window reverts and chat resets reach core-daemon in every home, never main', () => {
  const sha = 'a'.repeat(40);
  const appLifetime = new AbortController().signal;
  const restoreUnserved = {
    payload: {
      kind: 'unavailable',
      code: 'worker.git.checkoutWrite.restoreUnserved',
      retry: { kind: 'never' },
    },
  };
  const windowRefusal = {
    payload: { kind: 'unavailable', retry: { kind: 'never' } },
  };
  const sender = {
    id: 1,
    isDestroyed: (): boolean => false,
    on: (): void => undefined,
    removeListener: (): void => undefined,
  } as unknown as CallerLifetimeSender;
  interface Fake {
    borrows?: Record<string, { projectId: string; worktreeId: string }>;
    workspaceType?: WorkspaceType | null;
    unadvertised?: boolean;
    noOwner?: boolean;
    answer?: (name: string) => Promise<unknown>;
  }
  function install(
    platform: 'darwin' | 'linux' | 'win32',
    fake: Fake = {},
  ): { sent: [string, Record<string, unknown>][]; uninstall: () => void } {
    const sent: [string, Record<string, unknown>][] = [];
    const connection = new AbortController();
    const route = createDaemonGitWriteRoute({
      platform,
      failClosed: true,
      reachable: (): boolean => true,
      lifetime: createElectronDaemonCallerLifetime(),
      connections: () =>
        ({
          get: () =>
            Promise.resolve({
              client: {
                signal: connection.signal,
                manifest: {
                  has: (): boolean => fake.unadvertised !== true,
                  schemaRevisions: new Map<string, number>(),
                },
                instruction: (
                  name: string,
                  params: Record<string, unknown>,
                ): Promise<unknown> => {
                  sent.push([name, params]);
                  return fake.answer?.(name) ?? Promise.resolve({});
                },
              },
            }),
        }) as unknown as ReturnType<DaemonGitWriteRouteOptions['connections']>,
      hostContext: () => Promise.resolve({ authorityId: 'daemon-auth' }),
      workspaceType: () =>
        fake.workspaceType === undefined ? 'single-repo' : fake.workspaceType,
      resolveWorktreeTargetIds: (projectId, worktreeId) =>
        fake.borrows && projectId in fake.borrows
          ? (fake.borrows[projectId] ?? null)
          : { projectId, worktreeId },
      ...(fake.noOwner !== true && { lifecycleOwner: appLifetime }),
    });
    return { sent, uninstall: installDaemonCheckoutWriteRoute(route) };
  }
  async function revertAs(
    projectId: string,
    worktreeId: string,
    path: string,
  ): Promise<unknown> {
    const handler = mockHandlers.get(IPC_CHANNELS.activityRevertFile);
    if (!handler) throw new Error('revert handler missing');
    const cwd = jest
      .spyOn(resolveWorktree, 'resolveWorktreeCwd')
      .mockReturnValue(path);
    const guard = jest
      .spyOn(botEntryGuard, 'guardBotEntry')
      .mockResolvedValue(undefined);
    try {
      return await handler(
        { sender },
        { projectId, worktreeId, filePath: 'file.txt', status: 'modified' },
      );
    } finally {
      cwd.mockRestore();
      guard.mockRestore();
    }
  }
  const scopeOf = (sent: [string, Record<string, unknown>][]): unknown[] =>
    sent.map(([, params]) => params.scope);

  for (const platform of ['darwin', 'linux', 'win32'] as const) {
    it(`${platform}: a code-review or plan-explore revert goes to the worktree it borrows, and an unregistered borrow is refused`, async () => {
      const { path, id } = ipcWorktree();
      writeFileSync(join(path, 'file.txt'), 'edited\n');
      const borrowed = { projectId: workspace, worktreeId: id };
      for (const sentinel of [
        CODE_REVIEW_CHAT_PROJECT_ID,
        PLAN_EXPLORE_CHAT_PROJECT_ID,
      ]) {
        const registered = install(platform, {
          borrows: { [sentinel]: borrowed },
        });
        try {
          await revertAs(sentinel, 'scope-key', path);
        } finally {
          registered.uninstall();
        }
        expect(registered.sent.map(([name]) => name)).toEqual([
          'worker.git.checkout.file.revert',
        ]);
        expect(scopeOf(registered.sent)).toEqual([
          {
            workspaceId: workspace,
            worktreeId: id,
            authorityId: 'daemon-auth',
          },
        ]);
        const unregistered = install(platform, {
          borrows: { [sentinel]: null as never },
        });
        try {
          await expect(
            revertAs(sentinel, 'scope-key', path),
          ).rejects.toMatchObject(windowRefusal);
        } finally {
          unregistered.uninstall();
        }
        expect(unregistered.sent).toEqual([]);
      }
      // The fake daemon reverted nothing, and main did not either.
      expect(readFileSync(join(path, 'file.txt'), 'utf8')).toBe('edited\n');
    });
  }

  it("sends a Cowork, custom Bot and unregistered workspace revert as named, passing the daemon's refusal through typed", async () => {
    const { path, id } = ipcWorktree();
    writeFileSync(join(path, 'file.txt'), 'edited\n');
    const bot = `bot--${'0'.repeat(25)}1`;
    const scopeUnsupported = new CanopyClientError({
      kind: 'failed_precondition',
      code: 'worker.git.checkoutWrite.scopeUnsupported',
      message:
        'The selected scope cannot be resolved from trusted workspace records.',
      retry: { kind: 'never' },
    });
    const { sent, uninstall } = install('linux', {
      workspaceType: null,
      answer: (name) =>
        name === 'worker.git.checkout.file.revert'
          ? Promise.reject(scopeUnsupported)
          : Promise.resolve({}),
    });
    try {
      for (const [projectId, worktreeId] of [
        ['cowork-1', 'home'],
        [bot, 'home'],
        ['unregistered', id],
      ])
        await expect(
          revertAs(projectId, worktreeId, path),
        ).rejects.toMatchObject({
          payload: {
            kind: 'failed_precondition',
            code: 'worker.git.checkoutWrite.scopeUnsupported',
          },
        });
    } finally {
      uninstall();
    }
    expect(scopeOf(sent)).toEqual([
      {
        workspaceId: 'cowork-1',
        worktreeId: 'home',
        authorityId: 'daemon-auth',
      },
      { workspaceId: bot, worktreeId: 'home', authorityId: 'daemon-auth' },
      {
        workspaceId: 'unregistered',
        worktreeId: id,
        authorityId: 'daemon-auth',
      },
    ]);
    expect(readFileSync(join(path, 'file.txt'), 'utf8')).toBe('edited\n');
  });

  // CAN-9912 L6 NAMED RESIDUAL (Ruling 13:58 Q1, provisional, CAN-4735): the
  // default Bot's home has no core-daemon owner, so its revert is refused as
  // capability_unavailable before anything is sent, and main reverts nothing.
  it('refuses a default Bot revert as capability_unavailable, sending nothing', async () => {
    const { path } = ipcWorktree();
    writeFileSync(join(path, 'file.txt'), 'edited\n');
    const { sent, uninstall } = install('linux');
    try {
      await expect(
        revertAs('app-advisor', 'global', path),
      ).rejects.toMatchObject({
        payload: { kind: 'capability_unavailable', retry: { kind: 'never' } },
      });
    } finally {
      uninstall();
    }
    expect(sent).toEqual([]);
    expect(readFileSync(join(path, 'file.txt'), 'utf8')).toBe('edited\n');
  });

  describe('chat reset-to-point', () => {
    async function reset(
      projectId: string,
      worktreeId: string,
      path: string,
      treeRef: Record<string, unknown>,
    ): Promise<unknown> {
      const { resetChatToPoint } = await import('../lib/chat-reset-to-point');
      const read = jest
        .spyOn(chatTabsReader, 'readChatTabsFile')
        .mockResolvedValue({
          tabs: [
            {
              id: 'chat-1',
              messages: [{ id: 'u1', role: 'user', blocks: [] }],
              turnDiffs: { u1: { treeRefs: [treeRef] } },
            },
          ],
        } as unknown as Awaited<
          ReturnType<typeof chatTabsReader.readChatTabsFile>
        >);
      const cwd = jest
        .spyOn(resolveWorktree, 'resolveWorktreeCwd')
        .mockReturnValue(path);
      try {
        return await resetChatToPoint({
          projectId,
          worktreeId,
          chatId: 'chat-1',
          userMessageId: 'u1',
        }).then(
          () => undefined,
          (error: unknown) => error,
        );
      } finally {
        read.mockRestore();
        cwd.mockRestore();
      }
    }

    type TreeRef = (tree: string) => Record<string, unknown>;
    const same: TreeRef = (tree) => ({ startTree: tree, endTree: tree });
    const badTree: TreeRef = () => ({ startTree: 'not-a-tree', endTree: sha });
    const badHead: TreeRef = (tree) => ({
      startTree: tree,
      endTree: tree,
      startHeadCommitSha: '-HEAD',
    });
    it.each<[string, Fake | null, TreeRef]>([
      ['an unadvertised restore', { unadvertised: true }, same],
      ['no route', null, same],
      ['no lifecycle owner', { noOwner: true }, same],
      ['an unregistered workspace', { workspaceType: null }, same],
      ['a malformed start tree', {}, badTree],
      ['a malformed start HEAD', {}, badHead],
    ])(
      'refuses %s as restoreUnserved, restoring nothing in main',
      async (_label, fake, treeRef) => {
        const { path, id } = ipcWorktree();
        const tree = git(path, ['rev-parse', 'HEAD^{tree}']);
        writeFileSync(join(path, 'file.txt'), 'edited\n');
        const installed = fake === null ? null : install('linux', fake);
        let refusal: unknown;
        try {
          refusal = await reset(workspace, id, path, treeRef(tree));
        } finally {
          installed?.uninstall();
        }
        expect(refusal).toMatchObject(restoreUnserved);
        expect(installed?.sent ?? []).toEqual([]);
        expect(readFileSync(join(path, 'file.txt'), 'utf8')).toBe('edited\n');
      },
    );

    it('restores a code-review chat in the worktree it borrows', async () => {
      const { path, id } = ipcWorktree();
      const tree = git(path, ['rev-parse', 'HEAD^{tree}']);
      const borrow = jest
        .spyOn(resolveWorktree, 'resolveWorktreeTargetIds')
        .mockReturnValue({ projectId: workspace, worktreeId: id });
      // The daemon's own outage answer stops the reset before the transcript.
      const { sent, uninstall } = install('win32', {
        answer: () =>
          Promise.reject(
            new CanopyClientError({
              kind: 'unavailable',
              message: 'Busy.',
              retry: { kind: 'same_request' },
            }),
          ),
      });
      try {
        await reset(CODE_REVIEW_CHAT_PROJECT_ID, 'scope-key', path, {
          startTree: tree,
          endTree: tree,
        });
      } finally {
        uninstall();
        borrow.mockRestore();
      }
      expect(sent.map(([name]) => name)).toEqual([
        'worker.git.checkout.snapshot.restore',
      ]);
      expect(scopeOf(sent)).toEqual([
        { workspaceId: workspace, worktreeId: id, authorityId: 'daemon-auth' },
      ]);
    });
  });
});
