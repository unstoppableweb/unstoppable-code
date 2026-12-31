import { execFileSync } from 'node:child_process';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import {
  mkdir,
  mkdtemp,
  readFile,
  realpath,
  rm,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { inspect } from 'node:util';
import type * as BrokerErrorsModule from '@canopy/core-runtime/node/github/broker/errors';
import type * as PrSweepModule from '@canopy/core-runtime/node/github/pr-sweep';
import type * as PollerModule from '../github-poller';
import type { startCanopyDaemon as StartCanopyDaemon } from '../../../../../core-daemon/src/daemon';

const mockLeaseListeners = new Set<() => void>();
const mockGet = jest.fn<Promise<unknown>, [unknown, AbortSignal]>();
const mockContext = jest.fn<Promise<unknown>, []>();
jest.mock('../../canopy-runtime/electron-daemon-access', () => ({
  getElectronDaemonConnections: (): unknown => ({
    get: (caller: unknown, signal: AbortSignal): unknown =>
      mockGet(caller, signal),
  }),
  getElectronDaemonFilesContext: (): unknown => mockContext(),
  onElectronDaemonLeaseActive: (listener: () => void) => {
    mockLeaseListeners.add(listener);
    return (): unknown => mockLeaseListeners.delete(listener);
  },
}));

const mockAppRead = jest.fn<Promise<unknown>, [string, string]>();
const mockAppSweptRead = jest.fn<Promise<unknown>, unknown[]>();
const mockAppLookups = new Map<string, unknown>();
jest.mock('../github-pr', () => ({
  fetchRepoPrTrackingData: (...args: [string, string]): unknown =>
    mockAppRead(...args),
  fetchTrackedPullRequestData: (...args: unknown[]): unknown =>
    mockAppSweptRead(...args),
  resolveGitHubRemoteForRepo: (): unknown =>
    Promise.resolve({ owner: 'acme', repo: 'app' }),
}));
jest.mock('../github-pr-sweep', () => ({
  emitPullRequestSwept: jest.fn(),
  fetchPullRequestSweep: (): unknown => Promise.resolve(mockAppLookups),
  isGitHubRateLimitError: (): unknown => false,
  planPullRequestRead: jest.requireActual<typeof PrSweepModule>(
    '@canopy/core-runtime/node/github/pr-sweep',
  ).planPullRequestRead,
}));
jest.mock('../github-client', () => ({
  getGitHubClient: (): unknown => ({
    enqueue: (): unknown => Promise.reject(new Error('No GitHub here.')),
  }),
}));
jest.mock('../github-broker', () => ({
  getGitHubBroker: (): unknown => ({
    getCredentialGeneration: (): unknown => 1,
  }),
}));
jest.mock('../github-preview-credential', () => ({
  getCloudAccountIdentityGeneration: (): unknown => 1,
  readGitHubTrackingCredential: (): unknown =>
    Promise.resolve({
      credential: {},
      authenticationScope: 'auth',
      scope: 'scope',
    }),
}));

jest.mock('../git', () => ({
  getCurrentBranch: (): unknown => Promise.resolve('feature'),
}));
const mockCheckout = { path: '' };
jest.mock('../worktree-read-availability', () => ({
  isWorktreeReadAvailable: (): unknown => Promise.resolve(true),
  withWorktreeGitRead: (
    _projectId: string,
    _worktreeId: string,
    _unavailable: unknown,
    read: () => Promise<unknown>,
  ): unknown => read(),
}));
jest.mock('../resolve-worktree', () => ({
  resolveWorktreeCwd: (): unknown => mockCheckout.path,
}));
jest.mock('../workspace-registry', () => ({
  isMultiRepoWorkspace: (): unknown => false,
}));
jest.mock('../workspace-persistence', () => ({
  readWorkspaceConfig: (): unknown => Promise.resolve({ repos: [] }),
  readWorkspaceWorktrees: (): unknown => Promise.resolve([]),
  readWorkspaceWorktreesUnlocked: (): unknown =>
    Promise.resolve({ worktrees: [] }),
}));
jest.mock('../worktree-git-observations', () => ({
  areEquivalentPrStatuses: (): unknown => false,
  observeWorktreeGit: (): unknown => Promise.resolve({ status: 'applied' }),
}));
jest.mock('../preferences-store', () => ({
  readPreferencesFile: (): unknown =>
    Promise.resolve({ scriptTimeoutMinutes: 5 }),
}));
jest.mock('../worktree-base-branch-updater', () => ({
  updateDependentBaseBranchesForMergedWorktree: (): unknown =>
    Promise.resolve([]),
}));

const mockHook = { type: 'command', command: 'true' };
jest.mock('../hook-resolver', () => ({
  resolveProjectHooks: (): unknown => Promise.resolve({}),
  getResolvedHookActions: (_hooks: unknown, triggerName: string): unknown =>
    triggerName === 'pr:merged' || triggerName === 'pr:closed'
      ? [mockHook]
      : undefined,
}));
const mockAppAccept = jest.fn<Promise<unknown>, [unknown]>();
const mockAppHeads = new Map<string, string>();
jest.mock('../hook-initiated-work', () => ({
  getHookFiring: (): unknown => ({
    acceptOccurrence: (input: unknown): unknown => mockAppAccept(input),
  }),
  getHookInitiatedWork: (): unknown => ({
    sourceHead: (_source: string, subject: string): unknown =>
      Promise.resolve(mockAppHeads.get(subject) ?? null),
  }),
  hookIdentity: (hook: unknown): unknown => hook,
  readPausedHookKeys: (): unknown => Promise.resolve(new Set()),
}));
const mockRunHook = jest.fn<Promise<unknown>, unknown[]>();
const mockAnnounceSkipped = jest.fn<void, unknown[]>();
jest.mock('../hook-runner', () => ({
  runHook: (...args: unknown[]): unknown => mockRunHook(...args),
  announceHookSkippedPaused: (...args: unknown[]): unknown =>
    mockAnnounceSkipped(...args),
}));
jest.mock('../hook-recovery', () => ({ startHookRecovery: jest.fn() }));
const mockWatchers = jest.fn<void, unknown[]>();
jest.mock('../hook-watcher-events', () => ({
  buildHookWatcherVariables: (args: {
    currentSnapshot?: { pr: { number: number } };
  }): unknown => ({ PR_NUMBER: String(args.currentSnapshot?.pr.number) }),
  fireHookTriggeredWatchers: (...args: unknown[]): unknown =>
    mockWatchers(...args),
  hookKeyForScope: (): unknown => 'project:hook',
}));
jest.mock('../../app-advisor/watchers', () => ({
  getAppAdvisorWatcherService: (): unknown => ({
    hasActiveHookWatcher: (): unknown => Promise.resolve(false),
  }),
}));
const mockBots = jest.fn<Promise<void>, unknown[]>();
jest.mock('../../bots/bot-trigger-github', () => ({
  observeGitHubPrAdvanceForBots: (...args: unknown[]): unknown =>
    mockBots(...args),
}));
const mockUsage = jest.fn<void, unknown[]>();
jest.mock('../../observability/ingest', () => ({
  getExecutionObservabilityIngest: (): unknown => ({
    recordUsageMetricEvent: (...args: unknown[]): unknown => mockUsage(...args),
  }),
}));
const mockAppArm = jest.fn<Promise<boolean>, unknown[]>();
jest.mock('../work-entry-auto-delete', () => ({
  armArchiveOnMerge: (...args: unknown[]): unknown => mockAppArm(...args),
}));
const mockWarned = jest.fn<void, unknown[]>();
jest.mock('../main-process-logging', () => ({
  ...jest.requireActual<object>('../main-process-logging'),
  logMainProcessInfo: (...args: unknown[]): unknown => mockWarned(...args),
  logMainProcessWarn: (...args: unknown[]): unknown => mockWarned(...args),
  logMainProcessError: (...args: unknown[]): unknown => mockWarned(...args),
}));
const mockSent = jest.fn<void, [string, unknown]>();
jest.mock('../window-send', () => ({
  sendToWindow: (_window: unknown, channel: string, data: unknown): unknown =>
    mockSent(channel, data),
}));

import { app } from 'electron';
import { connectCanopyClient } from '@canopy/core-client/node';
import type { RepoPrTrackingData } from '@canopy/core-runtime/node/github/pr-tracking-model';
import { createCanopyDesktopPeerProof } from '@canopy/core-transport';
import { IPC_CHANNELS } from '@canopy/desktop-shared/types';
import {
  CORE_PULL_REQUEST_POLLER_GRANTS,
  type CanopyCallerDescriptor,
} from '@canopy/protocol/canopy-core';
import { createElectronDaemonConnectionService } from '../../canopy-runtime/electron-daemon-connection';
import {
  ELECTRON_DAEMON_DEFINITIONS,
  type ElectronDaemonClient,
} from '../../canopy-runtime/electron-daemon-host';
import { PR_POLLER_HANDOVER_TIMINGS } from '../daemon-pr-poller';
import { prHookOccurrencePullRequest } from '../pr-hook-occurrence';
import {
  enqueueFastRefresh,
  getForegroundWorktreeKey,
  reconcileTrackedWorkspaceWorktrees,
  refreshNow,
  requestRefresh,
  setForegroundWorktree,
  startPolling,
  stopPolling,
  stopTracking,
  syncTrackedWorktrees,
} from '../github-poller';

type Daemon = Awaited<ReturnType<typeof StartCanopyDaemon>>;
type Testing = NonNullable<
  Parameters<typeof StartCanopyDaemon>[0]['githubPrPollerTesting']
>;
type Handover = NonNullable<Testing['handover']>;
type Accept = ReturnType<Handover['hookFiring']>['acceptOccurrence'];
type Reads = NonNullable<ReturnType<NonNullable<Testing['github']>>>;
type Accepted = Awaited<ReturnType<Accept>>;

const CREATED = '2026-12-01T00:00:00.000Z';
const FEATURE = '11111111-1111-4111-8111-111111111111';
const SECOND = '22222222-2222-4222-8222-222222222222';
const SYNC = 'core.pullRequest.poller.tracked.sync';
const FOREGROUND = 'core.pullRequest.poller.foreground.set';
const REFRESH = 'core.pullRequest.poller.refresh';
const SETTLE = 'core.pullRequest.poller.prState.settle';
const CONFIRM = 'core.pullRequest.poller.observed.confirm';
const TOKEN = `ghp_${'exampleToken'.repeat(3)}`;

const posix = process.platform === 'win32' ? describe.skip : describe;

function pullRequest(state: 'open' | 'merged' | 'closed'): RepoPrTrackingData {
  const mergedAt = state === 'merged' ? new Date().toISOString() : null;
  const htmlUrl = 'https://github.com/acme/app/pull/7';
  return {
    status: {
      prNumber: 7,
      prUrl: htmlUrl,
      state,
      title: 'Seven',
      checkStatus: 'none',
      checkDetails: [],
      reviewStatus: 'none',
      reviewers: [],
      hasConflicts: false,
      commentCount: 0,
      updatedAt: CREATED,
    },
    snapshot: {
      version: 1,
      provider: 'github',
      capturedAt: new Date().toISOString(),
      includesComments: false,
      includesReviews: false,
      includesReviewComments: false,
      repository: { owner: 'acme', name: 'app', fullName: 'acme/app' },
      branch: {
        currentName: 'feature',
        headRefName: 'feature',
        baseRefName: 'main',
        headSha: 'abc123',
        baseSha: null,
      },
      pr: {
        id: 70,
        number: 7,
        nodeId: null,
        htmlUrl,
        apiUrl: null,
        state,
        isDraft: false,
        title: 'Seven',
        body: '',
        author: null,
        createdAt: CREATED,
        updatedAt: CREATED,
        mergedAt,
        closedAt: mergedAt,
        mergeCommitSha: null,
        mergedBy: null,
        isCrossRepository: false,
        labels: [],
        assignees: [],
        requestedReviewers: [],
      },
      issueComments: [],
      reviews: [],
      reviewComments: [],
    },
    branchName: 'feature',
    remote: { owner: 'acme', repo: 'app' },
  };
}

async function until(done: () => boolean, what: string): Promise<void> {
  for (let tries = 0; tries < 400 && !done(); tries += 1)
    await new Promise((resolve) => setTimeout(resolve, 25));
  if (!done()) throw new Error(`Waited too long for ${what}.`);
}

const quiet = (ms = 400): Promise<void> =>
  new Promise((resolve) => setTimeout(resolve, ms));

posix('who polls GitHub for pull requests (CAN-9912)', () => {
  let startDaemon: typeof StartCanopyDaemon;
  let root: string;
  let dataRoot: string;
  let daemon: Daemon | undefined;
  let service:
    | ReturnType<
        typeof createElectronDaemonConnectionService<ElectronDaemonClient>
      >
    | undefined;
  let focused = true;
  let state: 'open' | 'merged' | 'closed';
  let credential: 'missing' | 'works' | 'refused';
  let savedCredential: string;
  let ownsHooks: boolean;
  let brokerErrors: typeof BrokerErrorsModule;
  let older: boolean;
  let refusedConnects: number;
  let hold: ((operation: string) => Promise<void>) | undefined;
  let daemonRead: jest.Mock<Promise<RepoPrTrackingData>, []>;
  let daemonAccept: jest.Mock<ReturnType<Accept>, Parameters<Accept>>;
  let daemonArm: jest.Mock;
  let rateLimited:
    | Parameters<Reads['broker']['subscribeRateLimits']>[0]
    | undefined;
  const calls: { operation: string; params: unknown }[] = [];
  const receipts = new Map<string, string>();
  const focusListeners = new Map<string, () => void>();
  const originalDataDir = process.env.CANOPY_DATA_DIR;
  const ownerSecret = randomBytes(32);

  beforeAll(async () => {
    await jest.isolateModulesAsync(async () => {
      ({ startCanopyDaemon: startDaemon } =
        await import('../../../../../core-daemon/src/daemon'));
      brokerErrors =
        await import('@canopy/core-runtime/node/github/broker/errors');
    });
  }, 120_000);

  function record({ head, firings }: Parameters<Accept>[0]): Accepted {
    mockAppHeads.set(head.subject, head.value);
    return firings.map(({ hook, occurrenceKey }) => {
      const receipt = JSON.stringify([hook.hookKey, occurrenceKey]);
      const known = receipts.get(receipt);
      if (known !== undefined)
        return {
          status: 'duplicate' as const,
          operation: { operationId: known } as never,
        };
      const operationId = randomUUID();
      receipts.set(receipt, operationId);
      return { status: 'accepted' as const, operationId };
    });
  }

  beforeEach(async () => {
    jest.clearAllMocks();
    jest.replaceProperty(PR_POLLER_HANDOVER_TIMINGS, 'firstRetryMs', 200);
    jest.replaceProperty(PR_POLLER_HANDOVER_TIMINGS, 'callMs', 1_500);
    focusListeners.clear();
    jest
      .spyOn(app, 'on')
      .mockImplementation((event: string, listener: () => void) => {
        focusListeners.set(event, listener);
        return app;
      });
    focused = true;
    state = 'open';
    credential = 'works';
    savedCredential = 'pat';
    ownsHooks = true;
    older = false;
    refusedConnects = 0;
    hold = undefined;
    rateLimited = undefined;
    calls.length = 0;
    mockAppHeads.clear();
    mockAppLookups.clear();
    receipts.clear();
    mockRunHook.mockResolvedValue(undefined);
    mockBots.mockResolvedValue(undefined);
    mockAppArm.mockResolvedValue(false);
    mockAppRead.mockImplementation(() => Promise.resolve(pullRequest(state)));
    mockAppSweptRead.mockImplementation(() =>
      Promise.resolve({ trackingData: pullRequest(state), complete: true }),
    );
    mockAppAccept.mockImplementation((input) =>
      Promise.resolve(record(input as Parameters<Accept>[0])),
    );
    daemonRead = jest.fn(() =>
      credential === 'refused'
        ? Promise.reject(
            new brokerErrors.GitHubBrokerError(
              'not_authenticated',
              `GitHub refused ${TOKEN}.`,
              { status: 401 },
            ),
          )
        : Promise.resolve(pullRequest(state)),
    );
    daemonAccept = jest.fn((input) => Promise.resolve(record(input)));
    daemonArm = jest.fn(() => Promise.resolve());

    root = await realpath(await mkdtemp(join(tmpdir(), 'c9912a-')));
    dataRoot = join(root, 'data');
    process.env.CANOPY_DATA_DIR = dataRoot;
    const project = join(dataRoot, 'workspaces', 'p1');
    for (const name of ['feature', 'second']) {
      const folder = join(project, 'worktrees', name);
      await mkdir(folder, { recursive: true, mode: 0o700 });
      const git = (...args: string[]): void => {
        execFileSync(
          'git',
          ['-c', 'user.name=T', '-c', 'user.email=t@example.com', ...args],
          { cwd: folder, stdio: 'ignore' },
        );
      };
      git('init', '-b', 'feature');
      git('commit', '--allow-empty', '-m', 'first');
      git('remote', 'add', 'origin', 'git@github.com:acme/app.git');
    }
    mockCheckout.path = join(project, 'worktrees', 'feature');
    const save = (path: string, value: unknown): Promise<void> =>
      writeFile(join(dataRoot, 'workspaces', path), JSON.stringify(value));
    await save('index.json', {
      version: 1,
      workspaces: [
        {
          id: 'p1',
          name: 'App',
          type: 'single-repo',
          color: '#000000',
          collapsed: false,
          order: 0,
        },
      ],
    });
    await save(join('p1', 'workspace.json'), {
      version: 1,
      type: 'single-repo',
      repoPath: mockCheckout.path,
      repos: [],
      hooks: { 'pr:merged': [mockHook] },
    });
    await save(join('p1', 'worktrees.json'), {
      version: 2,
      worktrees: [
        [FEATURE, 'feature'],
        [SECOND, 'second'],
      ].map(([uuid, displayName]) => ({
        uuid,
        displayName,
        branchName: 'feature',
        createdAt: CREATED,
      })),
    });
  });

  afterEach(async () => {
    stopPolling();
    stopTracking('p1', FEATURE);
    stopTracking('p1', SECOND);
    await service?.dispose();
    service = undefined;
    await daemon?.stop('test');
    daemon = undefined;
    jest.restoreAllMocks();
    if (originalDataDir === undefined) delete process.env.CANOPY_DATA_DIR;
    else process.env.CANOPY_DATA_DIR = originalDataDir;
    await rm(root, { recursive: true, force: true });
  });

  function watched(client: ElectronDaemonClient): ElectronDaemonClient {
    return new Proxy(client, {
      get: (target, key) => {
        if (key === 'instruction')
          return async (
            operation: never,
            params: never,
            options: { signal: AbortSignal },
          ): Promise<unknown> => {
            calls.push({ operation, params });
            const cancelled = new Promise((_resolve, reject) => {
              options.signal.addEventListener('abort', () =>
                reject(new Error('The call was cancelled.')),
              );
            });
            await Promise.race([hold?.(operation), cancelled]);
            return target.instruction(operation, params, options);
          };
        if (key === 'manifest' && older)
          return {
            has: (...args: Parameters<typeof target.manifest.has>) =>
              target.manifest.has(...args),
            schemaRevisions: new Map([['core.pullRequest.poller.eventsV2', 2]]),
          };
        const value: unknown = Reflect.get(target, key);
        if (typeof value !== 'function') return value;
        const bound: unknown = value.bind(target);
        return bound;
      },
    });
  }

  async function startService(offers = true): Promise<void> {
    const reads: Reads = {
      broker: {
        dispatch: () => Promise.reject(new Error('No sweep here.')),
        current: () => {
          throw new Error('No sweep here.');
        },
        subscribeRateLimits: (listener) => {
          rateLimited = listener;
          return () => undefined;
        },
      },
      reader: {
        fetchRepoPrTrackingDataForRemote: () => daemonRead(),
        fetchTrackedPullRequestData: () =>
          Promise.reject(new Error('No sweep here.')),
      },
      resolveScope: () =>
        Promise.resolve(
          credential === 'missing' ? {} : { credentialScope: savedCredential },
        ),
      derivedScope: (account) =>
        Promise.resolve(
          credential === 'missing'
            ? null
            : account === undefined
              ? 'auth'
              : 'scope',
        ),
    };
    const firing: ReturnType<Handover['hookFiring']> = {
      acceptOccurrence: (input) => daemonAccept(input),
    };
    const running = await startDaemon({
      dataRoot,
      runtimeMode: 'dev',
      buildVersion: 'test',
      brandId: 'canopy',
      secureDataRoot: join(root, 'secure'),
      coworkManagedDirName: '.canopy',
      environment: process.env,
      idleGraceMs: 60_000,
      ownerSecret,
      w5Host: true,
      githubPrPollerTesting: {
        handover: offers
          ? {
              hookFiring: (): typeof firing => firing,
              ownsHookStarts: (): Promise<boolean> =>
                Promise.resolve(ownsHooks),
              armArchiveOnMerge: (input): Promise<void> => {
                daemonArm(input.worktreeId, input.state);
                return Promise.resolve();
              },
            }
          : null,
        sourceHead: (_source, subject) =>
          Promise.resolve(mockAppHeads.get(subject) ?? null),
        github: () => reads,
      },
    });
    daemon = running;
    if (service) return;
    const dataRootHash = createHash('sha256').update(dataRoot).digest('hex');
    const attach = async (): Promise<ElectronDaemonClient> => {
      if (!daemon) throw new Error('core-daemon is not running.');
      const { descriptor } = daemon;
      return connectCanopyClient({
        endpoint: {
          kind: 'socket',
          path: descriptor.endpoint.path,
          auth: {
            secret: await readFile(descriptor.tokenRef, 'utf8'),
            dataRootHash,
          },
        },
        clientName: 'pr-poller-handover',
        clientVersion: '0',
        definitions: ELECTRON_DAEMON_DEFINITIONS,
        desktopPeerProof: (connectionId) =>
          createCanopyDesktopPeerProof(ownerSecret, connectionId, dataRootHash),
      });
    };
    const probe = await attach();
    const { authorityId } = probe.identity;
    await probe.close();
    if (authorityId === null) throw new Error('The service has no authority.');
    const connections =
      createElectronDaemonConnectionService<ElectronDaemonClient>({
        enabled: true,
        authorityId,
        attach,
        onLeaseActive: () => {
          for (const listener of [...mockLeaseListeners]) listener();
        },
      });
    service = connections;
    mockContext.mockResolvedValue({
      authorityId,
      canonicalDataRoot: dataRoot,
    });
    mockGet.mockImplementation(async (caller, signal) => {
      const { clientInstanceId } = caller as CanopyCallerDescriptor;
      if (
        clientInstanceId === 'electron-main:pr-poller-events' &&
        refusedConnects > 0
      ) {
        refusedConnects -= 1;
        throw new Error('The last connection attempt failed.');
      }
      const session = await connections.get(
        caller as CanopyCallerDescriptor,
        signal,
      );
      return { ...session, client: watched(session.client) };
    });
  }

  type App = Pick<
    typeof PollerModule,
    'refreshNow' | 'startPolling' | 'stopPolling' | 'syncTrackedWorktrees'
  >;
  const thisApp: App = {
    refreshNow,
    startPolling,
    stopPolling,
    syncTrackedWorktrees,
  };

  async function restartedApp(): Promise<App> {
    let restarted: App = thisApp;
    await jest.isolateModulesAsync(async () => {
      restarted = await import('../github-poller');
    });
    return restarted;
  }

  function startApp(running = thisApp): void {
    if (!service) {
      mockContext.mockRejectedValue(new Error('core-daemon is not running.'));
      mockGet.mockRejectedValue(new Error('core-daemon is not running.'));
    }
    const window = {
      isDestroyed: (): boolean => false,
      isFocused: (): boolean => focused,
    };
    running.startPolling(() => window as never);
    running.syncTrackedWorktrees([
      {
        type: 'single-repo',
        id: 'p1',
        worktrees: [{ uuid: FEATURE, createdAt: CREATED }],
      },
    ] as never);
  }

  async function refreshInDaemon(): Promise<void> {
    if (!service) throw new Error('core-daemon is not running.');
    const { authorityId } = (await mockContext()) as { authorityId: string };
    const { client } = await service.get(
      {
        principalId: 'local-desktop-user',
        clientInstanceId: 'electron-main:pr-poller-events',
        authorityId,
        interfaceKind: 'desktop',
        grants: [CORE_PULL_REQUEST_POLLER_GRANTS.host],
      },
      new AbortController().signal,
    );
    await client.instruction(REFRESH, { projectId: 'p1', worktreeId: FEATURE });
  }

  const sent = (channel: string): unknown[] =>
    mockSent.mock.calls
      .filter(([name]) => name === channel)
      .map(([, data]) => data);
  const made = (operation: string): unknown[] =>
    calls
      .filter((call) => call.operation === operation)
      .map(({ params }) => params);

  async function handedOver(): Promise<void> {
    await until(
      () => made(SYNC).length > 0 && made(FOREGROUND).length > 0,
      'core-daemon to take over polling',
    );
    await quiet(100);
    mockAppRead.mockClear();
    daemonRead.mockClear();
  }

  it('leaves everything to the app while core-daemon has no poller', async () => {
    await startService(false);
    startApp();
    enqueueFastRefresh('p1', FEATURE);
    await until(() => mockAppRead.mock.calls.length > 0, 'the app to poll');
    await setForegroundWorktree('p1', FEATURE);
    expect(getForegroundWorktreeKey()).toBe(`p1/${FEATURE}`);
    mockAppRead.mockClear();
    await expect(refreshNow('p1', FEATURE)).resolves.toMatchObject({
      repos: [{ status: { prNumber: 7 } }],
    });
    await quiet();
    expect(mockAppRead).toHaveBeenCalledTimes(1);
    expect(made(SYNC)).toEqual([]);
    expect(made(REFRESH)).toEqual([]);
    expect(daemonRead).not.toHaveBeenCalled();
    expect(focusListeners.size).toBe(0);
  }, 60_000);

  it('leaves everything to the app when core-daemon is older', async () => {
    older = true;
    await startService();
    startApp();
    await expect(refreshNow('p1', FEATURE)).resolves.toMatchObject({
      repos: [{ status: { prNumber: 7 } }],
    });
    await quiet();
    expect(mockAppRead).toHaveBeenCalled();
    expect(made(SYNC)).toEqual([]);
    expect(daemonRead).not.toHaveBeenCalled();
  }, 60_000);

  it('gives core-daemon the list, keeps it current and shows what it finds', async () => {
    await startService();
    startApp();
    await handedOver();
    expect(made(SYNC)[0]).toMatchObject({
      workspaces: [
        {
          projectId: 'p1',
          worktrees: [{ worktreeId: FEATURE, createdAt: CREATED }],
        },
      ],
    });

    await expect(refreshNow('p1', FEATURE)).resolves.toMatchObject({
      repos: [{ status: { prNumber: 7 } }],
    });
    await until(
      () => sent(IPC_CHANNELS.githubPrStatusEvent).length > 0,
      'the window to get the status',
    );
    expect(sent(IPC_CHANNELS.githubPrStatusEvent).at(-1)).toMatchObject({
      projectId: 'p1',
      worktreeId: FEATURE,
      status: { repos: [{ status: { prNumber: 7 } }] },
    });

    daemonRead.mockClear();
    reconcileTrackedWorkspaceWorktrees('p1', [
      { uuid: FEATURE, createdAt: CREATED },
      { uuid: SECOND, createdAt: CREATED },
    ] as never);
    await until(
      () =>
        made(REFRESH).some(
          (params) => (params as { worktreeId: string }).worktreeId === SECOND,
        ) && daemonRead.mock.calls.length > 0,
      'core-daemon to check the new worktree',
    );
    expect(JSON.stringify(made(SYNC).at(-1))).toContain(SECOND);

    await setForegroundWorktree('p1', FEATURE);
    await until(
      () =>
        JSON.stringify(made(FOREGROUND).at(-1)) ===
        JSON.stringify({ projectId: 'p1', worktreeId: FEATURE }),
      'core-daemon to get the open worktree',
    );
    focused = false;
    focusListeners.get('browser-window-blur')?.();
    await until(
      () =>
        JSON.stringify(made(FOREGROUND).at(-1)) ===
        JSON.stringify({ projectId: null, worktreeId: null }),
      'core-daemon to forget the open worktree',
    );
    focused = true;
    focusListeners.get('browser-window-focus')?.();
    await until(
      () =>
        JSON.stringify(made(FOREGROUND).at(-1)) ===
        JSON.stringify({ projectId: 'p1', worktreeId: FEATURE }),
      'core-daemon to get the open worktree again',
    );

    rateLimited?.({
      kind: 'secondary',
      retryAt: '2026-12-28T12:00:00.000Z',
      retryAfterSeconds: 60,
      snapshot: {},
    } as never);
    await until(
      () => sent(IPC_CHANNELS.githubRateLimitEvent).length > 0,
      'the rate limit notice',
    );
    expect(sent(IPC_CHANNELS.githubRateLimitEvent)).toEqual([
      {
        kind: 'secondary',
        message:
          'GitHub is temporarily throttling API requests. Retrying in 60s.',
        retryAt: '2026-12-28T12:00:00.000Z',
        retryAfterSeconds: 60,
      },
    ]);
    expect(mockAppRead).not.toHaveBeenCalled();
  }, 60_000);

  it('finishes every refresh that someone waits for, also when two overlap', async () => {
    await startService();
    startApp();
    await handedOver();
    const answers = await Promise.all([
      refreshNow('p1', FEATURE),
      refreshNow('p1', FEATURE),
    ]);
    for (const answer of answers)
      expect(answer).toMatchObject({ repos: [{ status: { prNumber: 7 } }] });
    expect(daemonRead).toHaveBeenCalledTimes(2);
    expect(mockAppRead).not.toHaveBeenCalled();
  }, 60_000);

  it('only tells the app about hooks and archives that core-daemon handles', async () => {
    await startService();
    startApp();
    await handedOver();
    await refreshNow('p1', FEATURE);
    state = 'merged';
    await refreshNow('p1', FEATURE);
    await until(() => mockWatchers.mock.calls.length > 0, 'the hook notice');
    await quiet();

    expect(daemonAccept).toHaveBeenCalledTimes(1);
    expect(daemonArm).toHaveBeenCalledWith(FEATURE, 'merged');
    expect(mockRunHook).not.toHaveBeenCalled();
    expect(mockAppAccept).not.toHaveBeenCalled();
    expect(mockAppArm).not.toHaveBeenCalled();

    expect(mockWatchers).toHaveBeenCalledTimes(1);
    expect(mockWatchers).toHaveBeenCalledWith(
      expect.objectContaining({
        projectId: 'p1',
        worktreeId: FEATURE,
        triggerName: 'pr:merged',
        configured: true,
        paused: false,
        variables: { PR_NUMBER: '7' },
      }),
    );
    expect(mockBots).toHaveBeenCalledTimes(1);
    expect(mockBots).toHaveBeenCalledWith(
      'p1',
      expect.objectContaining({ triggers: ['pr:merged'] }),
    );
    expect(made(CONFIRM)).toHaveLength(1);
    expect(mockUsage).toHaveBeenCalledTimes(1);
    expect(mockUsage).toHaveBeenCalledWith(
      expect.objectContaining({ type: 'worktree_pr_merged', prNumber: 7 }),
    );
    expect(mockAnnounceSkipped).not.toHaveBeenCalled();
  }, 60_000);

  it('says that a paused hook was skipped, and still runs nothing', async () => {
    daemonAccept.mockImplementation((input) => {
      mockAppHeads.set(input.head.subject, input.head.value);
      return Promise.resolve(
        input.firings.map(() => ({
          status: 'stopped' as const,
          operationId: randomUUID(),
        })) as never,
      );
    });
    await startService();
    startApp();
    await handedOver();
    await refreshNow('p1', FEATURE);
    state = 'merged';
    await refreshNow('p1', FEATURE);
    await until(
      () => mockAnnounceSkipped.mock.calls.length > 0,
      'the skipped hook notice',
    );
    expect(mockAnnounceSkipped).toHaveBeenCalledTimes(1);
    expect(mockRunHook).not.toHaveBeenCalled();
    expect(mockAppAccept).not.toHaveBeenCalled();
  }, 60_000);

  it('hands over only after its own last poll, so one merge counts once', async () => {
    startApp();
    await refreshNow('p1', FEATURE);
    let finish: () => void = () => undefined;
    mockAppRead.mockImplementation(
      () =>
        new Promise((resolve) => {
          finish = (): void => resolve(pullRequest('merged'));
        }),
    );
    state = 'merged';
    const reads = mockAppRead.mock.calls.length;
    const last = refreshNow('p1', FEATURE);
    await until(() => mockAppRead.mock.calls.length > reads, 'the last poll');

    await startService();
    for (const listener of [...mockLeaseListeners]) listener();
    await quiet(1_500);
    expect(made(SYNC)).toEqual([]);
    expect(daemonRead).not.toHaveBeenCalled();
    const waiting = refreshNow('p1', FEATURE);

    finish();
    await last;
    await handedOver();
    await expect(waiting).resolves.toMatchObject({
      repos: [{ status: { state: 'merged' } }],
    });
    await refreshNow('p1', FEATURE);
    await quiet();
    expect(daemonRead).toHaveBeenCalled();
    expect(mockAppRead).not.toHaveBeenCalled();
    expect(mockAppAccept).toHaveBeenCalledTimes(1);
    expect(daemonAccept).not.toHaveBeenCalled();
    expect(mockRunHook).toHaveBeenCalledTimes(1);
    expect(mockBots).toHaveBeenCalledTimes(1);
    expect(mockUsage).toHaveBeenCalledTimes(1);
  }, 60_000);

  it('takes polling back when core-daemon does not answer in time', async () => {
    hold = (operation): Promise<void> =>
      operation === SYNC ? new Promise(() => undefined) : Promise.resolve();
    jest.replaceProperty(PR_POLLER_HANDOVER_TIMINGS, 'firstRetryMs', 60_000);
    await startService();
    startApp();
    await until(() => made(SYNC).length > 0, 'the list to be sent');
    mockAppRead.mockClear();
    enqueueFastRefresh('p1', FEATURE);
    const waiting = refreshNow('p1', FEATURE);
    await quiet(700);
    expect(mockAppRead).not.toHaveBeenCalled();
    expect(daemonRead).not.toHaveBeenCalled();
    await expect(waiting).resolves.toMatchObject({
      repos: [{ status: { prNumber: 7 } }],
    });
    expect(mockAppRead).toHaveBeenCalled();
    expect(daemonRead).not.toHaveBeenCalled();
  }, 60_000);

  it('polls itself while core-daemon restarts, then hands over again', async () => {
    await startService();
    startApp();
    await handedOver();
    let finish: () => void = () => undefined;
    daemonRead.mockImplementation(
      () =>
        new Promise((resolve) => {
          finish = (): void => resolve(pullRequest('open'));
        }),
    );
    const interrupted = refreshNow('p1', FEATURE);
    await until(() => daemonRead.mock.calls.length > 0, 'core-daemon to read');
    const stopping = daemon?.stop('test');
    daemon = undefined;
    finish();
    await stopping;
    await expect(interrupted).resolves.toMatchObject({
      repos: [{ status: { prNumber: 7 } }],
    });
    enqueueFastRefresh('p1', FEATURE);
    await until(() => mockAppRead.mock.calls.length > 0, 'the app to poll');
    const whileAway = daemonRead.mock.calls.length;

    daemonRead.mockImplementation(() => Promise.resolve(pullRequest(state)));
    calls.length = 0;
    refusedConnects = 2;
    await startService();
    enqueueFastRefresh('p1', FEATURE);
    await handedOver();
    expect(refusedConnects).toBe(0);
    expect(whileAway).toBe(1);
    await refreshNow('p1', FEATURE);
    expect(daemonRead).toHaveBeenCalled();
    expect(mockAppRead).not.toHaveBeenCalled();
  }, 60_000);

  it('keeps an event for Bots until an app has handled it', async () => {
    await startService();
    startApp();
    await handedOver();
    await refreshNow('p1', FEATURE);
    let crash: () => void = () => undefined;
    mockBots.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          crash = resolve;
        }),
    );
    state = 'merged';
    void refreshInDaemon().catch(() => undefined);
    await until(() => mockBots.mock.calls.length > 0, 'the event');
    await quiet();
    expect(daemonAccept).not.toHaveBeenCalled();
    stopPolling();
    crash();

    const restarted = await restartedApp();
    startApp(restarted);
    try {
      await restarted.refreshNow('p1', FEATURE);
      await until(() => mockWatchers.mock.calls.length > 0, 'the hook notice');
      expect(mockBots.mock.calls.map(([, advance]) => advance)).toEqual([
        expect.objectContaining({ triggers: ['pr:merged'] }),
        expect.objectContaining({ triggers: ['pr:merged'] }),
      ]);
      expect(receipts.size).toBe(1);
    } finally {
      restarted.stopPolling();
    }
  }, 60_000);

  it('runs a hook once when the app restarts while core-daemon records it', async () => {
    await startService();
    startApp();
    await handedOver();
    await refreshNow('p1', FEATURE);
    state = 'merged';
    let finish: () => void = () => undefined;
    daemonAccept.mockImplementation(
      (input) =>
        new Promise((resolve) => {
          finish = (): void => resolve(record(input));
        }),
    );
    void refreshInDaemon().catch(() => undefined);
    await until(
      () => daemonAccept.mock.calls.length > 0,
      'core-daemon to record the hook',
    );
    stopPolling();
    hold = (operation): Promise<void> =>
      operation === SYNC ? new Promise(() => undefined) : Promise.resolve();
    calls.length = 0;
    const restarted = await restartedApp();
    startApp(restarted);
    try {
      const refreshed = restarted.refreshNow('p1', FEATURE);
      await until(() => made(SETTLE).length > 0, 'the app to ask');
      await quiet();
      expect(mockAppAccept).not.toHaveBeenCalled();
      finish();
      await expect(refreshed).resolves.toMatchObject({
        repos: [{ status: { state: 'merged' } }],
      });
      expect(receipts.size).toBe(1);
      expect(mockAppAccept).not.toHaveBeenCalled();
      expect(mockRunHook).not.toHaveBeenCalled();
    } finally {
      restarted.stopPolling();
    }
  }, 60_000);

  it('polls at once when core-daemon is away, and waits only once when it never answers', async () => {
    const away = await restartedApp();
    startApp(away);
    try {
      const started = Date.now();
      await expect(away.refreshNow('p1', FEATURE)).resolves.toMatchObject({
        repos: [{ status: { prNumber: 7 } }],
      });
      expect(Date.now() - started).toBeLessThan(5_000);
    } finally {
      away.stopPolling();
    }

    const restarted = await restartedApp();
    startApp(restarted);
    mockGet.mockImplementation(() => new Promise(() => undefined));
    mockContext.mockResolvedValue({
      authorityId: 'authority',
      canonicalDataRoot: dataRoot,
    });
    const asked = (): number =>
      mockGet.mock.calls.filter(
        ([caller]) =>
          (caller as CanopyCallerDescriptor).clientInstanceId ===
          'electron-main:pr-poller-events',
      ).length;
    try {
      await expect(restarted.refreshNow('p1', FEATURE)).resolves.toMatchObject({
        repos: [{ status: { prNumber: 7 } }],
      });
      const first = asked();
      expect(first).toBeGreaterThan(0);
      await restarted.refreshNow('p1', FEATURE);
      expect(asked()).toBe(first);
    } finally {
      restarted.stopPolling();
    }
  }, 90_000);

  describe('when the app takes polling back', () => {
    async function endSession(): Promise<void> {
      const asked = made(SYNC).length;
      hold = (operation): Promise<void> =>
        operation === SYNC ? new Promise(() => undefined) : Promise.resolve();
      reconcileTrackedWorkspaceWorktrees('p1', [
        { uuid: FEATURE, createdAt: CREATED },
        { uuid: SECOND, createdAt: CREATED },
      ] as never);
      await until(() => made(SYNC).length > asked, 'the list that hangs');
    }

    it.each([
      ['saves it in time', 'saves', 'core-daemon'],
      ['does not answer in time', 'hangs', 'the app'],
      ['stops before it is recorded', 'stops', 'the app'],
      ['stops right after it is recorded', 'recorded', 'core-daemon'],
    ] as const)(
      'runs a hook once when core-daemon is recording it and %s',
      async (_what, ending, runner) => {
        jest.replaceProperty(
          PR_POLLER_HANDOVER_TIMINGS,
          'firstRetryMs',
          60_000,
        );
        await startService();
        startApp();
        await handedOver();
        await refreshNow('p1', FEATURE);
        state = 'merged';
        let finish: () => void = () => undefined;
        const answers: Accepted[] = [];
        daemonAccept.mockImplementation(
          (input) =>
            new Promise((resolve) => {
              const early = ending === 'recorded' ? record(input) : undefined;
              finish = (): void => {
                const answer = early ?? record(input);
                answers.push(answer);
                resolve(answer);
              };
            }),
        );
        const interrupted = refreshNow('p1', FEATURE);
        await until(
          () => daemonAccept.mock.calls.length > 0,
          'core-daemon to record the hook',
        );
        let stopping: ReturnType<Daemon['stop']> | undefined;
        if (ending === 'saves' || ending === 'hangs') await endSession();
        else {
          stopping = daemon?.stop('test');
          daemon = undefined;
        }
        if (ending === 'saves') {
          await until(() => made(SETTLE).length > 0, 'the app to ask');
          await quiet();
          expect(mockAppAccept).not.toHaveBeenCalled();
          finish();
        }
        await expect(interrupted).resolves.toMatchObject({
          repos: [{ status: { state: 'merged' } }],
        });
        finish();
        await quiet();
        await stopping;

        const byApp = runner === 'the app' ? 1 : 0;
        expect(receipts.size).toBe(1);
        expect(mockAppAccept).toHaveBeenCalledTimes(byApp);
        expect(mockRunHook).toHaveBeenCalledTimes(byApp);
        expect(answers[0]).toEqual([
          expect.objectContaining({ status: byApp ? 'duplicate' : 'accepted' }),
        ]);

        await refreshNow('p1', FEATURE);
        expect(receipts.size).toBe(1);
      },
      60_000,
    );

    it('reads a pull request again instead of using what it remembered before', async () => {
      const clock = Date.now.bind(Date);
      let ahead = 60_000;
      jest.spyOn(Date, 'now').mockImplementation(() => clock() + ahead);
      mockAppLookups.set('feature', {
        kind: 'found',
        pullRequest: {
          number: 7,
          checksInFlight: false,
          fingerprint: { status: 'same', remarks: 'same' },
        },
      });
      startApp();
      await until(
        () => mockAppSweptRead.mock.calls.length > 0,
        'the first sweep of the app',
      );
      await startService();
      for (const listener of [...mockLeaseListeners]) listener();
      await handedOver();
      await refreshNow('p1', FEATURE);
      await endSession();
      await expect(refreshNow('p1', SECOND)).resolves.toMatchObject({
        repos: [{ status: { prNumber: 7 } }],
      });

      mockAppSweptRead.mockClear();
      ahead += 3 * 60_000;
      requestRefresh('p1', FEATURE);
      await until(
        () => mockAppSweptRead.mock.calls.length > 0,
        'a sweep that reads the pull request',
      );
      expect(mockAppSweptRead.mock.calls[0][0]).not.toHaveProperty(
        'reuseGraphQlState',
      );
    }, 60_000);

    it('polls itself while core-daemon has no credential that works', async () => {
      credential = 'missing';
      await startService();
      startApp();
      await until(() => made(SYNC).length > 1, 'a second offer');
      await expect(refreshNow('p1', FEATURE)).resolves.toMatchObject({
        repos: [{ status: { prNumber: 7 } }],
      });
      expect(mockAppRead).toHaveBeenCalled();
      expect(daemonRead).not.toHaveBeenCalled();
      expect(made(FOREGROUND)).toEqual([]);

      credential = 'works';
      await handedOver();
      await refreshNow('p1', FEATURE);
      expect(daemonRead).toHaveBeenCalled();
      expect(mockAppRead).not.toHaveBeenCalled();

      credential = 'refused';
      daemonRead.mockClear();
      const offers = made(SYNC).length;
      const written = jest.spyOn(process.stderr, 'write');
      await expect(refreshNow('p1', FEATURE)).resolves.toMatchObject({
        repos: [{ status: { prNumber: 7 } }],
      });
      expect(daemonRead).toHaveBeenCalledTimes(1);
      expect(mockAppRead).toHaveBeenCalled();
      await until(() => made(SYNC).length > offers, 'the next offer');
      await quiet();
      await refreshNow('p1', FEATURE);
      expect(daemonRead).toHaveBeenCalledTimes(1);

      mockAppRead.mockClear();
      credential = 'missing';
      await refreshNow('p1', FEATURE);
      expect(mockAppRead).toHaveBeenCalled();
      const shown = inspect(
        [mockWarned.mock.calls, mockSent.mock.calls, written.mock.calls],
        { depth: 12 },
      );
      expect(shown).toContain('the app polls pull requests again');
      expect(shown).not.toContain(TOKEN);
    }, 60_000);

    it('leaves polling with core-daemon when GitHub refuses a credential that was replaced meanwhile', async () => {
      await startService();
      startApp();
      await handedOver();
      let answer: () => void = () => undefined;
      daemonRead.mockImplementationOnce(
        () =>
          new Promise((_resolve, reject) => {
            answer = (): void =>
              reject(
                new brokerErrors.GitHubBrokerError(
                  'not_authenticated',
                  'GitHub refused the credential.',
                  { status: 401 },
                ),
              );
          }),
      );
      const late = refreshNow('p1', FEATURE).catch(() => undefined);
      await until(
        () => daemonRead.mock.calls.length > 0,
        'core-daemon to read',
      );
      savedCredential = 'new pat';
      answer();
      await late;
      await quiet();
      await expect(refreshNow('p1', FEATURE)).resolves.toMatchObject({
        repos: [{ status: { prNumber: 7 } }],
      });
      expect(made(SYNC)).toHaveLength(1);
      expect(mockAppRead).not.toHaveBeenCalled();
    }, 60_000);

    it('runs the hooks itself while core-daemon leaves them to it', async () => {
      ownsHooks = false;
      await startService();
      startApp();
      await until(() => made(SYNC).length > 1, 'a second offer');
      await refreshNow('p1', FEATURE);
      expect(daemonRead).not.toHaveBeenCalled();
      ownsHooks = true;
      await handedOver();
      await refreshNow('p1', FEATURE);
      expect(daemonRead).toHaveBeenCalled();

      ownsHooks = false;
      state = 'merged';
      await expect(refreshNow('p1', FEATURE)).resolves.toMatchObject({
        repos: [{ status: { state: 'merged' } }],
      });
      expect(daemonAccept).not.toHaveBeenCalled();
      expect(mockAppAccept).toHaveBeenCalledTimes(1);
      expect(mockRunHook).toHaveBeenCalledTimes(1);
      expect(receipts.size).toBe(1);
    }, 60_000);
  });

  it('runs a hook again when the same change happens again, whatever an older app recorded', async () => {
    startApp();
    await refreshNow('p1', FEATURE);
    const readSaved = async (): Promise<string> =>
      (
        JSON.parse(
          await readFile(
            join(
              dataRoot,
              'workspaces/p1/worktree-data',
              FEATURE,
              'github-pr/project-root/current.json',
            ),
            'utf8',
          ),
        ) as { capturedAt: string }
      ).capturedAt;
    let saved: string;
    do {
      saved = await readSaved();
      await quiet();
    } while ((await readSaved()) !== saved);
    const older = `github:acme/app#7:pr:closed:${saved}`;
    receipts.set(JSON.stringify(['project:pr:closed', older]), 'older');
    for (const next of ['closed', 'open', 'closed'] as const) {
      state = next;
      await refreshNow('p1', FEATURE);
    }
    expect(mockRunHook).toHaveBeenCalledTimes(2);
    expect(receipts.size).toBe(3);
    expect([...receipts.keys()][1]).toContain(`:after:${saved}`);
    for (const receipt of receipts.keys())
      expect(
        prHookOccurrencePullRequest(
          (JSON.parse(receipt) as [string, string])[1],
        ),
      ).toEqual({ repository: 'acme/app', number: 7 });
  }, 60_000);
});
