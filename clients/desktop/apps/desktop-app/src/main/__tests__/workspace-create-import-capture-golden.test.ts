// CAN-4096 Capture (CAN-7937): create and import on the unchanged handlers,
// before they move into core. Real data root, W5 commit log (Electron-main
// rows), Git and clone-job registry; IPC registration, observability and
// worktree discovery are mocked. A Git shim parks or fails `git clone`.
import type * as LegacyStorage from '../lib/__tests__/fixtures/w5-legacy-storage';
import type * as TsxWorkerThreads from '../ledger/__tests__/fixtures/tsx-worker-threads';
jest.mock('@canopy/core-runtime/storage', () =>
  jest
    .requireActual<
      typeof LegacyStorage
    >('../lib/__tests__/fixtures/w5-legacy-storage')
    .createLegacyW5StorageMock(),
);
jest.mock('node:worker_threads', () =>
  jest
    .requireActual<
      typeof TsxWorkerThreads
    >('../ledger/__tests__/fixtures/tsx-worker-threads')
    .createTsxWorkerThreads(),
);
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import {
  CoreWorkspaceCreateParamsSchema,
  CoreWorkspaceDeleteParamsSchema,
  CoreWorkspaceImportParamsSchema,
  type CanopyCallerDescriptor,
} from '@canopy/protocol/canopy-core';
import { readErrorClassification } from '@canopy/protocol/app-errors/classification';
import { IPC_CHANNELS } from '@canopy/desktop-shared/types';

const mockHandlers = new Map<
  string,
  (event: unknown, ...args: unknown[]) => Promise<unknown>
>();
jest.mock('../ipc/register', () => ({
  registerIpcHandler: (
    channel: string,
    handler: (event: unknown, ...args: unknown[]) => Promise<unknown>,
  ): void => {
    mockHandlers.set(channel, handler);
  },
}));
jest.mock('../ipc/worktree-discovery', () => ({
  triggerDiscovery: jest.fn(),
}));
jest.mock('../observability', () => ({
  getObservabilityService: jest.fn(() => ({
    recordAppDiagnostic: jest.fn(),
    recordUsageMetricEvent: jest.fn(),
  })),
}));

import { registerWorkspaceHandlers } from '../ipc/workspaces';
import { registerCloneJobHandlers } from '../ipc/clone-jobs';
import type * as LockIpcArchivedContainers from '../ipc/archived-containers';
import type * as LockArchivedContainers from '../lib/archived-containers';
import type * as LockPaths from '../lib/paths';
import type * as LockChatSearch from '../chat-search/service';
import type * as LockWindowSend from '../lib/window-send';
import type * as LockSnapshotInvalidation from '../services/desktop-session-snapshot-invalidation';
import type * as LockDiskUsage from '../lib/archived-container-disk-usage';
import type * as LockCostRoute from '../lib/daemon-cost-read-route';
import type * as LockCostHost from '../../../../core-daemon/src/cost-index/host';
import type * as LockCostMaintenance from '../../../../core-daemon/src/cost-index/maintenance';
import type * as LockBotsGate from '../bots/gate';
import type * as LockBotRegistryStore from '../bots/store-runtime';
import type * as LockDispatch from '../canopy-runtime/workspace-lifecycle-dispatch';
import type * as LockContracts from '@canopy/desktop-shared/lib/archived-container-contracts';
import type * as LockSharedTypes from '@canopy/desktop-shared/types';
import type * as LockChatTargets from '@canopy/protocol/chat-targets';
import type * as LockCanopyCore from '@canopy/protocol/canopy-core';
import type * as LockCoreRuntime from '@canopy/core-runtime';
import { toIpcRejection } from '../ipc/app-error-rejection';
import { shutdownCloneJobs } from '../services/clone-jobs-host';
import {
  onScriptActionsRepositoryAdd,
  type ScriptActionsRepositoryAdd,
} from '../services/script-actions-lifecycle';
import {
  createDesktopRuntime,
  type DesktopCanopyDispatcher,
} from '../canopy-runtime/desktop-runtime';
import { setDesktopCanopyRuntime } from '../canopy-runtime/desktop-runtime-access';
import { W5CommitLogHost } from '../w5-commit-log/commit-log-host';
import {
  __setDesktopW5FileStoreForTests,
  createW5CommitLogFileStore,
  getW5IdentityStore,
  readW5Revisions,
} from '../lib/w5-commit-log-file-store';
import { nodeW5FileStore } from '../lib/w5-file-store';
import { isRecord } from '../lib/type-guards';
import { settleDetachedWork } from '@canopy/desktop-shared/node/lib/detached-work';
import * as coworkWorkEntries from '../lib/cowork-work-entries';
import { createWorkEntry, listWorkEntryIds } from '../lib/cowork-work-entries';
import * as destructiveRecovery from '../lib/w5-destructive-recovery';
import { getWorkspaceWorkEntriesFilePath } from '../lib/paths';
import { discoverExternalProjects } from '../external-projects/discovery';
import { importExternalProjects } from '../external-projects/import';
import type { ChatScopeImportTabsRoute } from '../canopy-runtime/daemon-chat-scope-import-tabs-route';
import {
  codexProviderRuntime,
  readCodexReconstructionSeed,
} from '@canopy/core-runtime/node/agent/providers/codex';
import { publishCodexReconstructionSeed as publishSeedFile } from '@canopy/core-runtime/node/agent/providers/codex/reconstruction-seed-writer';
import { createElectronDaemonConnectionService } from '../canopy-runtime/electron-daemon-connection';
import {
  codexSeedSender,
  createDaemonCodexSeedRoute,
} from '../canopy-runtime/daemon-codex-seed-route';
import { BRAND } from '@canopy/brand/current';
import { getBrandOwnedDataDirRoots } from '@canopy/execution-engine/canopy-paths';
import { brandOwnedDataRoots } from '@canopy/core-runtime/node/external-projects/excluded-roots';
import { registerExternalProjectHandlers } from '../ipc/external-projects';
import { readProviderPresenceByProvider } from '../external-projects/invite';
import * as presenceAccess from '../canopy-runtime/electron-daemon-external-provider-presence-access';
import { createDaemonExternalProviderPresenceModule } from '../../../../core-daemon/src/external-provider-presence';
import { desktopSharedWorkspaceConfigNormalizer } from '../../../../core-daemon/src/canopy-json-source';
import { closeChatSearchService } from '../chat-search/service';
import { disposeElectronDaemonConnections } from '../canopy-runtime/electron-daemon-access';
import { CORE_WORKSPACE_LIFECYCLE_CALLER_REFUSED_MESSAGE } from '@canopy/core-runtime/node/workspace/lifecycle-commands';
import { PERSONAL_WORKSPACE_CONTEXT } from '@canopy/protocol/workspace-context';
import { projectedWorkspaceLifecycleCommands } from '../canopy-runtime/workspace-lifecycle-dispatch';
import {
  advisorWorkspaceCaller,
  mainAdvisorWorkspaceActionHost,
} from '../app-advisor/advisor-workspace-action-host';
import {
  dispatchAdvisorWorkspaceAction,
  type AdvisorWorkspaceActionHost,
} from '../app-advisor/advisor-workspace-actions';
import { qualifyId } from '@canopy/protocol/authority-qualified-id';
import { hostPlatformOperatingSystem } from '@canopy/core-platform';
import { createDaemonLocalRepositoryModule } from '@canopy/core-runtime/node/workspace/local-repositories';
import type { CanopyHandlerContext } from '@canopy/core-runtime';
import * as localRepositoryRoute from '../lib/daemon-local-repository-route';
import { resolveProjectStartPage } from '../lib/project-start-page';
import { checkAddWorkspaceFromFolder } from '../lib/workspace-service';
import { readCanopyJson } from '@canopy/desktop-shared/node/lib/canopy-json';
import { dispatchWorktreeAction } from '../canopy-tools/worktree-actions';
import { windowAgentInterfacePort } from '../agent-host-adapters/window-agent-interface-port';
import { PAIRED_TRACKED_PLAN_REFUSAL } from '@canopy/desktop-shared/lib/app-advisor-tracked-plan-results';

jest.setTimeout(120_000);

const caller: CanopyCallerDescriptor = {
  principalId: 'local-desktop-user',
  clientInstanceId: 'electron-web-contents:1',
  authorityId: 'local-desktop',
  interfaceKind: 'desktop',
  grants: ['worker.filesystem.read', 'core.workspace.read'],
};
const AUTH_FAILURE =
  "fatal: could not read Username for 'https://github.com': terminal prompts disabled";

let dir = '';
let dataDir = '';
let gateDir = '';
let originalDataDir: string | undefined;
let originalGit: string | undefined;
let host: W5CommitLogHost;
let runtime: DesktopCanopyDispatcher;
const adds: ScriptActionsRepositoryAdd[] = [];
let stopListening = (): void => undefined;

function git(cwd: string, ...args: string[]): string {
  const identity = ['-c', 'user.name=T', '-c', 'user.email=t@example.com'];
  return execFileSync('git', ['-C', cwd, ...identity, ...args], {
    stdio: 'pipe',
    encoding: 'utf8',
  }).trim();
}

/** A `file://` origin: remote matching ignores plain paths. */
function origin(name: string): string {
  const seed = join(dir, 'seeds', name);
  mkdirSync(seed, { recursive: true });
  git(seed, 'init', '-q', '-b', 'main');
  git(seed, 'commit', '--allow-empty', '-qm', 'initial');
  const bare = join(dir, 'origins', `${name}.git`);
  git(dir, 'clone', '-q', '--bare', seed, bare);
  return `file://${bare}`;
}

/** One shim per file (the Git path is cached): `hold` parks, `auth` fails. */
function installGitShim(): void {
  gateDir = join(dir, 'gate');
  const realGit = execFileSync('sh', ['-c', 'command -v git'], {
    encoding: 'utf8',
  }).trim();
  const shim = join(dir, 'git.sh');
  const script = [
    '#!/bin/sh',
    'case " $* " in *" clone "*)',
    `  touch "${gateDir}/entered.$$"`,
    `  while [ -f "${gateDir}/hold" ]; do sleep 0.05; done`,
    `  if [ -f "${gateDir}/auth" ]; then echo "${AUTH_FAILURE}" >&2; exit 128; fi;;`,
    'esac',
    `exec "${realGit}" "$@"`,
  ];
  writeFileSync(shim, `${script.join('\n')}\n`, { mode: 0o755 });
  originalGit = process.env.CANOPY_GIT_EXECUTABLE;
  process.env.CANOPY_GIT_EXECUTABLE = shim;
}

function gate(...modes: ('hold' | 'auth')[]): void {
  rmSync(gateDir, { recursive: true, force: true });
  mkdirSync(gateDir, { recursive: true });
  for (const mode of modes) writeFileSync(join(gateDir, mode), '');
}

async function heldClone(): Promise<void> {
  for (let attempt = 0; attempt < 1200; attempt += 1) {
    if (readdirSync(gateDir).some((name) => name.startsWith('entered.')))
      return;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error('git clone never reached the gate');
}

function release(): void {
  rmSync(join(gateDir, 'hold'), { force: true });
}

function ipc(channel: string, ...args: unknown[]): Promise<unknown> {
  const handler = mockHandlers.get(channel);
  if (!handler) throw new Error(`${channel} was not registered`);
  return Promise.resolve().then(() => handler({}, ...args));
}

function addFromRemote(request: object): Promise<unknown> {
  return ipc(IPC_CHANNELS.workspaceAddFromRemote, request);
}

async function cloneJobs(): Promise<unknown> {
  return scrub(await ipc(IPC_CHANNELS.cloneJobsList));
}

function scrub(value: unknown): unknown {
  return JSON.parse(JSON.stringify(value).split(dir).join('<root>'));
}

/** The rejection; Git's own errors come from another realm. */
async function rejection(
  work: Promise<unknown>,
): Promise<Record<string, unknown>> {
  const error = await work.then(
    () => undefined,
    (thrown: unknown) => thrown,
  );
  if (!isRecord(error)) throw new Error('expected a rejection');
  return error;
}

function indexIds(): string[] {
  const index = join(dataDir, 'workspaces', 'index.json');
  if (!existsSync(index)) return [];
  const parsed: unknown = JSON.parse(readFileSync(index, 'utf8'));
  if (!isRecord(parsed) || !Array.isArray(parsed.workspaces)) return [];
  return parsed.workspaces.flatMap((entry) =>
    isRecord(entry) && typeof entry.id === 'string' ? [entry.id] : [],
  );
}

async function reservedIds(): Promise<string[]> {
  const rows = (await getW5IdentityStore()?.readReservations()) ?? [];
  return rows.flatMap(({ diagnostics }) =>
    isRecord(diagnostics) && typeof diagnostics.workspaceId === 'string'
      ? [diagnostics.workspaceId]
      : [],
  );
}

/*
 * CAN-9912 L6-3: workspace:check-add-from-folder and start-page:resolve are
 * the core daemon's. Here the route answers with the daemon's own module over
 * this suite's data root, so the IPC answer is what the daemon reads from the
 * W5 records main wrote; the route's fail-closed session handling is pinned
 * in git-remote-golden.test.ts.
 */
function daemonLocalRepositoryModule(): ReturnType<
  typeof createDaemonLocalRepositoryModule
> {
  return createDaemonLocalRepositoryModule({
    platform: hostPlatformOperatingSystem(),
    dataRoot: dataDir,
    git: {
      read: (read, cwd) => {
        const flag =
          read.kind === 'git-dir'
            ? '--git-dir'
            : read.kind === 'common-dir'
              ? '--git-common-dir'
              : undefined;
        if (!flag) throw new Error(`unexpected git read ${read.kind}`);
        return Promise.resolve(git(cwd, 'rev-parse', flag));
      },
    },
    canopyJson: {
      read: async (dirPath) => {
        try {
          const file = await readCanopyJson(dirPath);
          return file === null
            ? { kind: 'missing' }
            : { kind: 'valid', path: dirPath, file };
        } catch (error) {
          return { kind: 'invalid', path: dirPath, message: String(error) };
        }
      },
    },
    gitTimeoutMs: 10_000,
  });
}

let startPageRoute: jest.SpyInstance | undefined;
let importCheckRoute: jest.SpyInstance | undefined;

function onDaemon(name: string, params: object): Promise<unknown> {
  const handler = daemonLocalRepositoryModule().handlers.queries[name];
  if (!handler) return Promise.reject(new Error(`${name} is not served`));
  return Promise.resolve(
    handler(params, {
      signal: new AbortController().signal,
    } as unknown as CanopyHandlerContext),
  );
}

beforeAll(() => {
  dir = realpathSync(mkdtempSync(join(tmpdir(), 'create-capture-')));
  dataDir = join(dir, 'data');
  originalDataDir = process.env.CANOPY_DATA_DIR;
  process.env.CANOPY_DATA_DIR = dataDir;
  mkdirSync(join(dataDir, 'workspaces'), { recursive: true });
  host = new W5CommitLogHost({
    root: join(dataDir, 'workspaces'),
    dbPath: join(dataDir, 'w5', 'commit-log.sqlite'),
    workerEntry: join(
      __dirname,
      '../lib/__tests__/fixtures/w5-commit-log-source-worker.ts',
    ),
  });
  __setDesktopW5FileStoreForTests(createW5CommitLogFileStore(() => host));
  runtime = createDesktopRuntime();
  setDesktopCanopyRuntime(runtime);
  registerWorkspaceHandlers(() => null, {
    dispatcher: runtime,
    resolveCaller: (): CanopyCallerDescriptor => caller,
  });
  registerCloneJobHandlers();
  installGitShim();
  stopListening = onScriptActionsRepositoryAdd((event) => adds.push(event));
});

afterAll(async () => {
  stopListening();
  // The import's worktree opens the search index and daemon leases, whose
  // timers would outlive the suite.
  await closeChatSearchService();
  await disposeElectronDaemonConnections();
  setDesktopCanopyRuntime(null);
  await runtime.shutdown();
  __setDesktopW5FileStoreForTests(nodeW5FileStore);
  await host.shutdown();
  if (originalGit === undefined) delete process.env.CANOPY_GIT_EXECUTABLE;
  else process.env.CANOPY_GIT_EXECUTABLE = originalGit;
  if (originalDataDir === undefined) delete process.env.CANOPY_DATA_DIR;
  else process.env.CANOPY_DATA_DIR = originalDataDir;
  await settleDetachedWork();
  rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
});

beforeEach(() => {
  // Per test: a test here restores all mocks.
  startPageRoute = jest
    .spyOn(localRepositoryRoute, 'resolveStartPageInDaemon')
    .mockImplementation(async ({ projectId, worktreeId }) => {
      const answer = (await onDaemon('core.workspace.startPage.resolve', {
        workspaceId: projectId,
        ...(worktreeId !== undefined && { worktreeId }),
      })) as {
        resolved: Awaited<
          ReturnType<typeof localRepositoryRoute.resolveStartPageInDaemon>
        >;
      };
      return answer.resolved;
    });
  importCheckRoute = jest
    .spyOn(localRepositoryRoute, 'checkTrackedFolderInDaemon')
    .mockImplementation(
      (repoPath) =>
        onDaemon('core.workspace.import.check', {
          repoPath,
        }) as ReturnType<
          typeof localRepositoryRoute.checkTrackedFolderInDaemon
        >,
    );
  gate();
  adds.length = 0;
});

// CAN-9252: the window's archive lock reaches its owner through
// `core.archive.container.update`, as restore does (W7b-2a). The IPC answer,
// the manifest bytes and main's effects stay what the direct call gives.
describe('archived container lock through core.archive.container.update (CAN-9252)', () => {
  type ArchivedContainerManifestV1 =
    LockSharedTypes.ArchivedContainerManifestV1;
  const { registerArchivedContainerHandlers } = jest.requireActual<
    typeof LockIpcArchivedContainers
  >('../ipc/archived-containers');
  const archives = jest.requireActual<typeof LockArchivedContainers>(
    '../lib/archived-containers',
  );
  const paths = jest.requireActual<typeof LockPaths>('../lib/paths');
  const dispatch = jest.requireActual<typeof LockDispatch>(
    '../canopy-runtime/workspace-lifecycle-dispatch',
  );
  const { toArchivedContainerSummary } = jest.requireActual<
    typeof LockContracts
  >('@canopy/desktop-shared/lib/archived-container-contracts');
  const { botIdForProjectId } = jest.requireActual<typeof LockChatTargets>(
    '@canopy/protocol/chat-targets',
  );
  const { BotRecordSchema } = jest.requireActual<typeof LockCanopyCore>(
    '@canopy/protocol/canopy-core',
  );

  const DAY_MS = 24 * 60 * 60 * 1_000;
  const NOW = Date.parse('2026-12-01T00:00:00.000Z');
  const PROJECT = 'archive-lock';
  const BOT_PROJECT = 'bot--01jqrstvwxyz00000000000042';
  const APP_PROJECT = 'app-advisor';
  const windowCaller = (sender: number): CanopyCallerDescriptor => ({
    ...caller,
    clientInstanceId: `electron-web-contents:${sender}`,
    grants: ['core.archive.read'],
  });
  const resolved: CanopyCallerDescriptor[] = [];
  const updated: [string, string][] = [];
  const sent: string[] = [];
  const invalidated: string[] = [];
  const measured: string[] = [];

  beforeAll(() => {
    registerArchivedContainerHandlers({
      dispatcher: runtime,
      resolveCaller: (event): CanopyCallerDescriptor => {
        const sender =
          isRecord(event) &&
          isRecord(event.sender) &&
          typeof event.sender.id === 'number'
            ? event.sender.id
            : 7;
        const descriptor = windowCaller(sender);
        resolved.push(descriptor);
        return descriptor;
      },
    });
  });

  beforeEach(() => {
    resolved.length = 0;
    updated.length = 0;
    sent.length = 0;
    invalidated.length = 0;
    measured.length = 0;
    jest.spyOn(Date, 'now').mockReturnValue(NOW);
    jest
      .spyOn(
        jest
          .requireActual<typeof LockChatSearch>('../chat-search/service')
          .getChatSearchService(),
        'archivedContainerUpdated',
      )
      .mockImplementation((projectId: string, containerId: string): void => {
        updated.push([projectId, containerId]);
      });
    jest
      .spyOn(
        jest.requireActual<typeof LockWindowSend>('../lib/window-send'),
        'sendToAllWindows',
      )
      .mockImplementation((channel: string): void => {
        sent.push(channel);
      });
    jest
      .spyOn(
        jest.requireActual<typeof LockSnapshotInvalidation>(
          '../services/desktop-session-snapshot-invalidation',
        ),
        'requestDesktopSessionSnapshotInvalidation',
      )
      .mockImplementation((reason: string): void => {
        invalidated.push(reason);
      });
    jest
      .spyOn(
        jest.requireActual<typeof LockDiskUsage>(
          '../lib/archived-container-disk-usage',
        ),
        'scheduleArchivedContainerDiskUsage',
      )
      .mockImplementation((_projectId: string, containerId: string): void => {
        measured.push(containerId);
      });
    jest
      .spyOn(
        jest.requireActual<typeof LockBotsGate>('../bots/gate'),
        'isBotsExperimentEnabled',
      )
      .mockReturnValue(true);
    // CAN-9905: the archive list's sealed total comes from the cost index on
    // core-daemon, which reads a container's legacy cost folder in place.
    // Answer core.cost.retained.get with the daemon's own read over this root.
    jest
      .spyOn(
        jest.requireActual<typeof LockCostRoute>(
          '../lib/daemon-cost-read-route',
        ),
        'onCostDaemon',
      )
      .mockImplementation((operation, call) => {
        if (operation !== 'core.cost.retained.get')
          return Promise.reject(new Error(`unexpected ${operation}`));
        const { createDaemonCostIndexHost } = jest.requireActual<
          typeof LockCostHost
        >('../../../../core-daemon/src/cost-index/host');
        const { readRetainedCost } = jest.requireActual<
          typeof LockCostMaintenance
        >('../../../../core-daemon/src/cost-index/maintenance');
        const host = createDaemonCostIndexHost({
          dataRoot: paths.getDataDir(),
          loadExecutionState: () => Promise.resolve(null),
        });
        return call({
          query: async (
            _name: string,
            params: {
              projectId: string;
              containers: { containerId: string; incarnation: string }[];
            },
          ) => ({
            containers: await Promise.all(
              params.containers.map((container) =>
                readRetainedCost(
                  host,
                  params.projectId,
                  container.containerId,
                  container.incarnation,
                ),
              ),
            ),
          }),
        } as never);
      });
    const store = jest
      .requireActual<typeof LockBotRegistryStore>('../bots/store-runtime')
      .getBotRegistryStore();
    jest.spyOn(store, 'loadForRead').mockResolvedValue(undefined);
    jest.spyOn(store, 'snapshot').mockReturnValue([
      BotRecordSchema.parse({
        botId: botIdForProjectId(BOT_PROJECT),
        kind: 'custom',
        name: 'Archive Bot',
        description: null,
        glyph: { kind: 'default' },
        pins: [],
        showInSidebar: true,
        pinnedToTop: false,
        primaryChatId: null,
        primaryRevision: 0,
        createdAt: '2026-11-01T00:00:00.000Z',
        updatedAt: '2026-11-01T00:00:00.000Z',
        revision: 0,
        deletedAt: null,
      }),
    ]);
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  function manifest(
    projectId: string,
    id: string,
    overrides: Partial<ArchivedContainerManifestV1> = {},
  ): ArchivedContainerManifestV1 {
    return {
      version: 1,
      kind: 'worktree',
      id,
      projectId,
      name: `Archive ${id}`,
      createdAt: '2026-11-01T00:00:00.000Z',
      archivedAt: '2026-11-02T00:00:00.000Z',
      retentionDays: 30,
      expiresAt: new Date(NOW + 20 * DAY_MS).toISOString(),
      chatCount: 2,
      archivedChatCount: 1,
      executionCount: 0,
      branchName: `feature/${id}`,
      ...overrides,
    };
  }

  async function commit(entry: ArchivedContainerManifestV1): Promise<void> {
    mkdirSync(paths.getArchivedContainerDir(entry.projectId, entry.id), {
      recursive: true,
    });
    await archives.commitArchivedContainer(entry);
  }

  /** A sealed cost summary, so the answer carries `observedCostUsd`. */
  function sealCost(entry: ArchivedContainerManifestV1): void {
    const costDir = paths.getArchivedContainerCostDir(
      entry.projectId,
      entry.id,
    );
    mkdirSync(costDir, { recursive: true });
    writeFileSync(
      join(costDir, 'summary.json'),
      JSON.stringify({
        version: 1,
        incarnation: entry.createdAt,
        sealedAt: '2026-11-02T00:00:00.000Z',
        totals: { usd: 1.25 },
        chats: [{ chatId: 'c1' }],
      }),
    );
  }

  /** A rejection's name, errno code and message, under `<root>`. */
  function shape(error: Record<string, unknown>): unknown[] {
    return [
      error.name,
      error.code,
      String(error.message).split(dir).join('<root>'),
    ];
  }

  function manifestBytes(projectId: string, id: string): string {
    return readFileSync(
      paths.getArchivedContainerManifestPath(projectId, id),
      'utf8',
    );
  }

  function setLocked(
    projectId: string,
    containerId: string,
    locked: unknown,
    sender = 7,
  ): Promise<unknown> {
    const handler = mockHandlers.get(IPC_CHANNELS.archivedContainersSetLocked);
    if (!handler) throw new Error('set-locked was not registered');
    return Promise.resolve().then(() =>
      handler({ sender: { id: sender } }, { projectId, containerId, locked }),
    );
  }

  type InstructionSpy = jest.SpyInstance<
    ReturnType<DesktopCanopyDispatcher['instruction']>,
    Parameters<DesktopCanopyDispatcher['instruction']>
  >;

  function updateDispatches(
    spy: InstructionSpy,
  ): Parameters<DesktopCanopyDispatcher['instruction']>[] {
    return spy.mock.calls.filter(
      ([operation]) => operation === 'core.archive.container.update',
    );
  }

  test('a lock, an unlock and a repeat answer, write and announce exactly as the direct call', async () => {
    const id = 'lock-one';
    const entry = manifest(PROJECT, id);
    await commit(entry);
    sealCost(entry);
    const expired = manifest(PROJECT, 'lock-expired', {
      expiresAt: new Date(NOW - DAY_MS).toISOString(),
    });
    await commit(expired);

    const lockedAt = new Date(NOW).toISOString();
    const lockedManifest = { ...entry, lockedAt };
    const locked = await setLocked(PROJECT, id, true);
    expect(locked).toEqual({
      ...toArchivedContainerSummary(lockedManifest),
      observedCostUsd: 1.25,
    });
    expect(manifestBytes(PROJECT, id)).toBe(
      `${JSON.stringify(lockedManifest, null, 2)}\n`,
    );
    expect(updated).toEqual([[PROJECT, id]]);
    expect(sent).toEqual([IPC_CHANNELS.archivedContainersChanged]);
    expect(invalidated).toEqual(['archived-containers']);

    // A repeat changes nothing and announces nothing.
    updated.length = 0;
    sent.length = 0;
    invalidated.length = 0;
    const repeat = await setLocked(PROJECT, id, true);
    expect(repeat).toEqual(locked);
    expect(manifestBytes(PROJECT, id)).toBe(
      `${JSON.stringify(lockedManifest, null, 2)}\n`,
    );
    expect([updated, sent, invalidated]).toEqual([[], [], []]);

    // An unlock restarts the full retention window from now.
    const unlockedManifest = {
      ...entry,
      expiresAt: new Date(NOW + entry.retentionDays * DAY_MS).toISOString(),
    };
    const unlocked = await setLocked(PROJECT, id, false);
    expect(unlocked).toEqual({
      ...toArchivedContainerSummary(unlockedManifest),
      observedCostUsd: 1.25,
    });
    expect(manifestBytes(PROJECT, id)).toBe(
      `${JSON.stringify(unlockedManifest, null, 2)}\n`,
    );

    // The lock lists nothing: the expired neighbour is not purged and no
    // container is measured.
    expect(existsSync(paths.getArchivedContainerDir(PROJECT, expired.id))).toBe(
      true,
    );
    expect(manifestBytes(PROJECT, expired.id)).toBe(
      `${JSON.stringify(expired, null, 2)}\n`,
    );
    expect(measured).toEqual([]);
  });

  test('a missing container, an expired one and a non-boolean lock are refused as before, and nothing changes', async () => {
    const expired = manifest(PROJECT, 'refuse-expired', {
      expiresAt: new Date(NOW - DAY_MS).toISOString(),
    });
    await commit(expired);
    const before = manifestBytes(PROJECT, expired.id);
    const missing = await rejection(setLocked(PROJECT, 'refuse-missing', true));
    const lapsed = await rejection(setLocked(PROJECT, expired.id, true));
    const notBoolean = await rejection(setLocked(PROJECT, expired.id, 'yes'));
    expect(shape(missing)).toEqual([
      'Error',
      'ENOENT',
      `ENOENT: no such file or directory, open '<root>/data/workspaces/${PROJECT}/archived-containers/refuse-missing/container.json'`,
    ]);
    expect(shape(lapsed)).toEqual([
      'Error',
      undefined,
      `Archived container ${expired.id} was not found`,
    ]);
    expect(shape(notBoolean)).toEqual([
      'Error',
      undefined,
      'locked must be a boolean',
    ]);
    expect(manifestBytes(PROJECT, expired.id)).toBe(before);
    expect(
      existsSync(paths.getArchivedContainerDir(PROJECT, 'refuse-missing')),
    ).toBe(false);
    expect([updated, sent, invalidated, measured]).toEqual([[], [], [], []]);
  });

  test('a custom Bot project lock and an app-managed project lock answer as before, and the Bot guard still refuses a linked folder', async () => {
    const botEntry = manifest(BOT_PROJECT, 'bot-lock');
    await commit(botEntry);
    const appEntry = manifest(APP_PROJECT, 'app-lock');
    await commit(appEntry);
    const lockedAt = new Date(NOW).toISOString();

    expect(await setLocked(BOT_PROJECT, botEntry.id, true)).toEqual(
      toArchivedContainerSummary({ ...botEntry, lockedAt }),
    );
    expect(manifestBytes(BOT_PROJECT, botEntry.id)).toBe(
      `${JSON.stringify({ ...botEntry, lockedAt }, null, 2)}\n`,
    );
    expect(await setLocked(APP_PROJECT, appEntry.id, true)).toEqual(
      toArchivedContainerSummary({ ...appEntry, lockedAt }),
    );

    // A link in the Bot's folder: the guard inside the commit refuses, and the
    // manifest keeps its bytes.
    const botFolder = join(dataDir, 'app-workspaces', BOT_PROJECT);
    const home = join(botFolder, 'home');
    rmSync(home, { recursive: true, force: true });
    mkdirSync(join(dir, 'elsewhere-home'), { recursive: true });
    symlinkSync(join(dir, 'elsewhere-home'), home);
    const before = manifestBytes(BOT_PROJECT, botEntry.id);
    const refused = await rejection(setLocked(BOT_PROJECT, botEntry.id, false));
    expect(refused.name).toBe('BotHomeUnavailableError');
    expect(manifestBytes(BOT_PROJECT, botEntry.id)).toBe(before);
    expect(isRecord(refused) && refused.reason).toBe('not_contained');
    rmSync(home, { force: true });
  });

  test('a 513-character id gets the read error it gets today, without a dispatch or a write, and no container can carry one', async () => {
    const longId = `a${'b'.repeat(512)}`;
    const dispatched = jest.spyOn(runtime, 'instruction');
    const rootBefore = existsSync(paths.getArchivedContainersRootDir(PROJECT))
      ? readdirSync(paths.getArchivedContainersRootDir(PROJECT)).sort()
      : [];
    const refused = await rejection(setLocked(PROJECT, longId, true));
    expect(shape(refused)).toEqual([
      'Error',
      'ENAMETOOLONG',
      `ENAMETOOLONG: name too long, open '<root>/data/workspaces/${PROJECT}/archived-containers/${longId}/container.json'`,
    ]);
    expect(updateDispatches(dispatched)).toEqual([]);
    expect(
      existsSync(paths.getArchivedContainersRootDir(PROJECT))
        ? readdirSync(paths.getArchivedContainersRootDir(PROJECT)).sort()
        : [],
    ).toEqual(rootBefore);
    expect([updated, sent, invalidated, measured]).toEqual([[], [], [], []]);
    // A file system name holds at most 255 bytes, so a capture under that id
    // cannot start and no committed container can have it.
    await expect(
      archives.beginArchivedContainerCapture(PROJECT, longId),
    ).rejects.toMatchObject({ code: 'ENAMETOOLONG' });
    expect(existsSync(paths.getArchivedContainerDir(PROJECT, longId))).toBe(
      false,
    );
  });

  test('every id the handler accepts up to 512 characters is dispatched once as core.archive.container.update with the write grant', async () => {
    const ids = [
      'a',
      '0b2f9a3e-1c4d-4e5f-8a6b-7c8d9e0f1a2b',
      'inner-hyphen-id',
      '9digit-first',
      `c${'d'.repeat(511)}`,
    ];
    for (const id of ids) {
      const dispatched = jest.spyOn(runtime, 'instruction');
      await rejection(setLocked(PROJECT, id, true));
      const calls = updateDispatches(dispatched);
      expect(calls).toHaveLength(1);
      expect(calls[0]?.[1]).toMatchObject({
        workspaceId: PROJECT,
        archiveId: id,
        locked: true,
      });
      expect(calls[0]?.[2]).toMatchObject({
        caller: { grants: ['core.archive.write'] },
      });
      dispatched.mockRestore();
    }
  });

  test('the projection is taken once, by the update only, and each window call carries its own caller with the grant added for that call', async () => {
    const entry = manifest(PROJECT, 'lock-take');
    await commit(entry);
    const takes: unknown[] = [];
    await dispatch.projectArchiveContainerUpdate(
      { dispatcher: runtime, caller: windowCaller(3) },
      { workspaceId: PROJECT, containerId: entry.id, locked: true },
      () => {
        takes.push(
          dispatch.takeWorkspaceLifecycleProjection(
            'core.archive.container.update',
          ),
          dispatch.takeWorkspaceLifecycleProjection(
            'core.archive.container.restore',
          ),
        );
        return archives.setArchivedContainerLocked(PROJECT, entry.id, true);
      },
    );
    expect(takes).toEqual([undefined, undefined]);

    const dispatched = jest.spyOn(runtime, 'instruction');
    resolved.length = 0;
    await setLocked(PROJECT, entry.id, false, 11);
    await setLocked(PROJECT, entry.id, true, 12);
    const callers = updateDispatches(dispatched).map((call) => call[2]);
    expect(callers).toEqual([
      expect.objectContaining({
        caller: { ...windowCaller(11), grants: ['core.archive.write'] },
      }),
      expect.objectContaining({
        caller: { ...windowCaller(12), grants: ['core.archive.write'] },
      }),
    ]);
    // The resolved descriptors are not changed by the dispatch.
    expect(resolved).toEqual([windowCaller(11), windowCaller(12)]);
  });

  test('a dispatcher refusal reaches the window in the shape restore projection gives it, and the owner never runs', async () => {
    const { CanopyOperationError } = jest.requireActual<typeof LockCoreRuntime>(
      '@canopy/core-runtime',
    );
    const refusing = {
      instruction: (): Promise<never> =>
        Promise.reject(
          new CanopyOperationError({
            kind: 'permission_denied',
            message: 'The caller is not admitted.',
            retry: { kind: 'never' },
          }),
        ),
    };
    const ran: string[] = [];
    const lock = await rejection(
      dispatch.projectArchiveContainerUpdate(
        { dispatcher: refusing, caller: windowCaller(5) },
        { workspaceId: PROJECT, containerId: 'lock-refused', locked: true },
        () => {
          ran.push('lock');
          return Promise.resolve();
        },
      ),
    );
    const restore = await rejection(
      dispatch
        .projectedWorkspaceLifecycleCommands({
          dispatcher: refusing,
          caller: windowCaller(5),
        })
        .restoreArchive(
          { workspaceId: PROJECT, containerId: 'lock-refused' },
          () => {
            ran.push('restore');
            return Promise.resolve();
          },
        ),
    );
    expect(ran).toEqual([]);
    expect([lock.name, lock.message]).toEqual([restore.name, restore.message]);
    expect(readErrorClassification(lock)).toEqual(
      readErrorClassification(restore),
    );
    // Each channel's record names its own channel and reference.
    const wire = (channel: string, error: Record<string, unknown>): string =>
      toIpcRejection(channel, error)
        .message.replace(/"referenceId":\s*"[^"]*"/, '"referenceId":"<ref>"')
        .replace(/"source":\s*"ipc:[^"]*"/, '"source":"<channel>"');
    expect(wire(IPC_CHANNELS.archivedContainersSetLocked, lock)).toBe(
      wire(IPC_CHANNELS.archivedContainersRestore, restore),
    );
  });

  test('a lock from another authority is refused by the owner adapter before the lock runs', async () => {
    const entry = manifest(PROJECT, 'lock-foreign');
    await commit(entry);
    const before = manifestBytes(PROJECT, entry.id);
    const ran: string[] = [];
    const refused = await rejection(
      dispatch.projectArchiveContainerUpdate(
        {
          dispatcher: runtime,
          caller: { ...windowCaller(5), authorityId: 'another-desktop' },
        },
        { workspaceId: PROJECT, containerId: entry.id, locked: true },
        () => {
          ran.push('lock');
          return archives.setArchivedContainerLocked(PROJECT, entry.id, true);
        },
      ),
    );
    expect(ran).toEqual([]);
    expect(refused.payload).toMatchObject({
      kind: 'permission_denied',
      code: 'core.archive.foreignAuthority',
    });
    expect(manifestBytes(PROJECT, entry.id)).toBe(before);
    expect([updated, sent, invalidated]).toEqual([[], [], []]);
  });
});

// CAN-9275: the desktop lifecycle commands run only for this desktop's own
// authority. A caller of another authority is refused before the owner runs,
// whatever its kind; this desktop's window, paired and core callers are not.
describe('lifecycle commands from another authority (CAN-9275)', () => {
  const FOREIGN = 'another-desktop';
  const foreignWindow: CanopyCallerDescriptor = {
    ...caller,
    authorityId: FOREIGN,
  };
  const pairedCaller = (authorityId: string): CanopyCallerDescriptor => ({
    principalId: 'remote-device:phone',
    clientInstanceId: 'remote-session:phone',
    authorityId,
    interfaceKind: 'desktop',
    grants: [],
  });
  const coreCaller: CanopyCallerDescriptor = {
    principalId: 'core',
    clientInstanceId: 'desktop-core',
    authorityId: caller.authorityId,
    interfaceKind: 'desktop',
    grants: [],
  };

  type Command = (
    lifecycle: ReturnType<typeof projectedWorkspaceLifecycleCommands>,
    run: () => Promise<string>,
  ) => Promise<string>;
  const commands: readonly [string, Command][] = [
    [
      'core.workspace.create',
      (lifecycle, run) =>
        lifecycle.createWorkspace(
          { name: 'Foreign Project', workspaceKind: 'single_repo' },
          run,
        ),
    ],
    [
      'core.workspace.import',
      (lifecycle, run) =>
        lifecycle.importFolder(join(dir, 'foreign-import'), run),
    ],
    [
      'core.worktree.create',
      (lifecycle, run) =>
        lifecycle.createWorktree(
          { workspaceId: 'foreign-project', branchName: 'feature' },
          run,
        ),
    ],
    [
      'core.worktree.archive',
      (lifecycle, run) =>
        lifecycle.archiveWorktree(
          {
            workspaceId: 'foreign-project',
            worktreeId: 'foreign-worktree',
            lockAfterArchive: true,
          },
          run,
        ),
    ],
    [
      'core.worktree.delete',
      (lifecycle, run) =>
        lifecycle.archiveWorktree(
          { workspaceId: 'foreign-project', worktreeId: 'foreign-worktree' },
          run,
        ),
    ],
    [
      'core.workspace.delete',
      (lifecycle, run) =>
        lifecycle.deleteWorkspace({ workspaceId: 'foreign-project' }, run),
    ],
    [
      'core.archive.container.restore',
      (lifecycle, run) =>
        lifecycle.restoreArchive(
          { workspaceId: 'foreign-project', containerId: 'foreign-archive' },
          run,
        ),
    ],
  ];

  /** The refusal's payload, or the name of the request that ran instead. */
  async function attempt(
    operation: string,
    target: CanopyCallerDescriptor,
  ): Promise<{ ran: string[]; payload: unknown }> {
    const ran: string[] = [];
    const command = commands.find(([name]) => name === operation)?.[1];
    if (!command) throw new Error(`no ${operation} row`);
    const outcome = await command(
      projectedWorkspaceLifecycleCommands({
        dispatcher: runtime,
        caller: target,
      }),
      () => {
        ran.push(operation);
        return Promise.resolve(operation);
      },
    ).then(
      () => undefined,
      (error: unknown) => error,
    );
    return {
      ran,
      payload: isRecord(outcome) ? outcome.payload : outcome,
    };
  }

  test.each(commands.map(([operation]) => operation))(
    '%s from another authority is refused before the owner runs, and nothing is written',
    async (operation) => {
      const before = indexIds();
      const { ran, payload } = await attempt(operation, foreignWindow);
      expect(ran).toEqual([]);
      expect(payload).toMatchObject({
        kind: 'permission_denied',
        details: { reason: 'foreign-authority' },
        retry: { kind: 'never' },
      });
      if (operation === 'core.archive.container.restore')
        expect(payload).toMatchObject({
          code: 'core.archive.foreignAuthority',
        });
      else expect(isRecord(payload) && 'code' in payload).toBe(false);
      expect(indexIds()).toEqual(before);
    },
  );

  test.each(['core.archive.container.restore', 'core.worktree.archive'])(
    '%s from a paired controller of another authority is refused before the owner runs',
    async (operation) => {
      const { ran, payload } = await attempt(operation, pairedCaller(FOREIGN));
      expect(ran).toEqual([]);
      expect(payload).toMatchObject({
        kind: 'permission_denied',
        details: { reason: 'foreign-authority' },
      });
    },
  );

  test.each(['core.archive.container.restore', 'core.worktree.archive'])(
    '%s from this desktop window, its paired controller and main core still reaches the owner',
    async (operation) => {
      for (const target of [
        caller,
        pairedCaller(caller.authorityId),
        coreCaller,
      ]) {
        const { ran } = await attempt(operation, target);
        expect(ran).toEqual([operation]);
      }
    },
  );
});

test('CAN-4466: a GitHub credential failure rejects workspace:add-from-remote as GitHubAuthFailureError; its clone job keeps the plain error', async () => {
  gate('auth');
  const destinationDir = join(dir, 'auth');
  const remoteUrl = 'https://github.com/acme/private.git';
  const typed = await rejection(addFromRemote({ remoteUrl, destinationDir }));
  const message = String(typed.message);
  expect(typed.name).toBe('GitHubAuthFailureError');
  // The message is the clone's own, unchanged.
  expect(isRecord(typed.cause) && typed.cause.message).toBe(message);
  expect(message).toContain(AUTH_FAILURE);
  expect(readErrorClassification(typed)).toEqual({
    code: 'external.sign_in_required',
  });
  // What crosses IPC keeps the name the renderer offers sign-in on.
  const wire: unknown = JSON.parse(
    toIpcRejection(IPC_CHANNELS.workspaceAddFromRemote, typed).message,
  );
  expect(wire).toMatchObject({
    appError: { code: 'external.sign_in_required' },
    legacy: `GitHubAuthFailureError: ${message}`,
  });
  // The same failure from another host stays a plain error.
  const other = await rejection(
    addFromRemote({
      remoteUrl: 'https://git.example.com/acme/private.git',
      destinationDir: join(dir, 'auth-other'),
    }),
  );
  expect(other.name).toBe('Error');

  gate('hold', 'auth');
  const job = rejection(
    addFromRemote({ remoteUrl, destinationDir, jobId: 'job-auth' }),
  );
  await heldClone();
  await ipc(IPC_CHANNELS.cloneJobsBackground, 'job-auth');
  release();
  expect(await job).toMatchObject({
    name: 'GitHubAuthFailureError',
    message: AUTH_FAILURE,
  });
  expect(await cloneJobs()).toEqual([
    expect.objectContaining({
      id: 'job-auth',
      destinationPath: '<root>/auth/private-2',
      status: 'failed',
      error:
        'Failed to clone the repository. Check the URL and access, then try again.',
    }),
  ]);
  await ipc(IPC_CHANNELS.cloneJobsDismiss, 'job-auth');
  // Each failed clone keeps its checkout and identity for recovery.
  expect(readdirSync(destinationDir).sort()).toEqual(['private', 'private-2']);
  expect(readdirSync(join(dir, 'auth-other'))).toEqual(['private']);
  expect(await reservedIds()).toEqual(['private', 'private-2', 'private-3']);
  expect(indexIds()).toEqual([]);
});

test('clone-jobs:cancel removes the checkout and releases the identity; a backgrounded job keeps its outcome until dismissed', async () => {
  const remoteUrl = origin('beta');
  const destinationDir = join(dir, 'cancel');
  gate('hold');
  const cancelled = rejection(
    addFromRemote({ remoteUrl, destinationDir, jobId: 'job-cancel' }),
  );
  await heldClone();
  expect(await cloneJobs()).toEqual([
    expect.objectContaining({
      id: 'job-cancel',
      destinationPath: '<root>/cancel/beta',
      status: 'running',
      cancellable: true,
    }),
  ]);
  expect(await reservedIds()).toContain('beta');
  await ipc(IPC_CHANNELS.cloneJobsCancel, 'job-cancel');
  expect(await cancelled).toMatchObject({
    name: 'CloneCancelledError',
    message: 'Clone cancelled',
  });
  expect(readdirSync(destinationDir)).toEqual([]);
  expect(await reservedIds()).not.toContain('beta');
  expect(await cloneJobs()).toEqual([]);

  // The released id and path are free again for the next job.
  gate('hold');
  const job = addFromRemote({ remoteUrl, destinationDir, jobId: 'job-bg' });
  await heldClone();
  await expect(ipc(IPC_CHANNELS.cloneJobsBackground, 'job-bg')).resolves.toBe(
    true,
  );
  release();
  expect(scrub(await job)).toMatchObject({
    id: 'beta',
    repoPath: '<root>/cancel/beta',
  });
  expect(await cloneJobs()).toEqual([
    expect.objectContaining({
      id: 'job-bg',
      status: 'succeeded',
      workspaceId: 'beta',
    }),
  ]);
  await ipc(IPC_CHANNELS.cloneJobsDismiss, 'job-bg');
  expect(await cloneJobs()).toEqual([]);
  // Only the clone that finished announces its project.
  expect(adds).toEqual([
    expect.objectContaining({
      projectId: 'beta',
      repoIds: ['__single_repo__'],
    }),
  ]);
});

test('script detection is notified after each code-project create, never for a Cowork folder', async () => {
  const single = await ipc(IPC_CHANNELS.workspaceCreateNew, { name: 'One' });
  const multi = await ipc(IPC_CHANNELS.workspaceCreate, { name: 'Many' });
  const folder = join(dir, 'notes');
  mkdirSync(folder);
  const cowork = await ipc(IPC_CHANNELS.workspaceAddFromFolder, {
    repoPath: folder,
  });
  expect(cowork).toMatchObject({ id: 'notes', type: 'cowork' });
  expect(isRecord(cowork) && cowork.scriptActionsOperationId).toBeUndefined();
  expect(adds).toEqual([
    {
      projectId: 'one',
      repoIds: ['__single_repo__'],
      operationId: isRecord(single) && single.scriptActionsOperationId,
    },
    {
      projectId: 'many',
      repoIds: ['__workspace_root__'],
      operationId: isRecord(multi) && multi.scriptActionsOperationId,
    },
  ]);
});

test('CAN-8697: a symlink, trailing-slash or `..` form of a tracked repository is already tracked, and adding it again creates nothing', async () => {
  const repository = (name: string): string => {
    const path = join(dir, 'aliases', name);
    mkdirSync(path, { recursive: true });
    git(path, 'init', '-q', '-b', 'main');
    git(path, 'commit', '--allow-empty', '-qm', 'initial');
    return path;
  };
  const tracked = repository('aliased');
  const link = join(dir, 'aliases', 'aliased-link');
  symlinkSync(tracked, link);
  expect(
    await ipc(IPC_CHANNELS.workspaceAddFromFolder, { repoPath: tracked }),
  ).toMatchObject({ id: 'aliased', type: 'single-repo', repoPath: tracked });
  // A folder tracked through a symlink matches its real path too.
  const linkedTarget = repository('linked');
  const storedLink = join(dir, 'aliases', 'linked-link');
  symlinkSync(linkedTarget, storedLink);
  expect(
    await ipc(IPC_CHANNELS.workspaceAddFromFolder, { repoPath: storedLink }),
  ).toMatchObject({ id: 'linked-link', repoPath: storedLink });
  const ids = indexIds();

  for (const [alias, workspaceId] of [
    [link, 'aliased'],
    [`${tracked}/`, 'aliased'],
    [`${tracked}/../aliased`, 'aliased'],
    [linkedTarget, 'linked-link'],
  ]) {
    // The import's own recheck in the mutation queue refuses it.
    expect(
      String(
        (
          await rejection(
            ipc(IPC_CHANNELS.workspaceAddFromFolder, { repoPath: alias }),
          )
        ).message,
      ),
    ).toContain('already tracked');
    expect(
      await ipc(IPC_CHANNELS.workspaceCheckAddFromFolder, { repoPath: alias }),
    ).toEqual({ status: 'already-tracked', workspaceId, owner: null });
    // Main's reader, which the app advisor keeps, answers the same.
    expect(await checkAddWorkspaceFromFolder({ repoPath: alias })).toEqual({
      status: 'already-tracked',
      workspaceId,
      owner: null,
    });
  }
  // A Git checkout no project tracks.
  const untracked = repository('untracked');
  expect(
    await ipc(IPC_CHANNELS.workspaceCheckAddFromFolder, {
      repoPath: untracked,
    }),
  ).toEqual(await checkAddWorkspaceFromFolder({ repoPath: untracked }));
  // start-page:resolve, answered by the daemon module, matches main's
  // resolver for the projects main just recorded, with and without a page.
  writeFileSync(
    join(linkedTarget, 'canopy.json'),
    JSON.stringify({
      version: 1,
      startPage: { kind: 'file', path: 'docs/START.md' },
    }),
  );
  for (const projectId of ['aliased', 'linked-link']) {
    const inMain = await resolveProjectStartPage({ projectId });
    expect(await ipc(IPC_CHANNELS.startPageResolve, { projectId })).toEqual(
      inMain,
    );
  }
  expect(await resolveProjectStartPage({ projectId: 'linked-link' })).toEqual({
    startPage: { kind: 'file', path: 'docs/START.md' },
    source: 'source',
  });
  // Both IPC handlers sent through the daemon route, never main's readers.
  expect(importCheckRoute).toHaveBeenCalledWith(untracked, null);
  expect(startPageRoute).toHaveBeenCalledWith(
    { projectId: 'linked-link' },
    null,
  );
  // A route refusal is the IPC answer: nothing is read in process.
  const refused = new Error('The background service is unavailable.');
  importCheckRoute?.mockRejectedValueOnce(refused);
  startPageRoute?.mockRejectedValueOnce(refused);
  expect(
    await rejection(
      ipc(IPC_CHANNELS.workspaceCheckAddFromFolder, { repoPath: untracked }),
    ),
  ).toMatchObject({ message: refused.message });
  expect(
    await rejection(
      ipc(IPC_CHANNELS.startPageResolve, { projectId: 'aliased' }),
    ),
  ).toMatchObject({ message: refused.message });
  expect(indexIds()).toEqual(ids);
});

test('CAN-8697: a Bot in main creates a new empty project and adds an existing folder through the real lifecycle gate, which still refuses paired, Portal, relay and other callers', async () => {
  // The real host and core create; only the context reads and the window
  // announcement are fixed, so the action runs while Personal is selected.
  const real = mainAdvisorWorkspaceActionHost({ chatId: 'bot-chat' });
  const advisorHost: AdvisorWorkspaceActionHost = {
    ...real,
    readWorkspaceContext: () =>
      Promise.resolve({
        context: PERSONAL_WORKSPACE_CONTEXT,
        revision: 1,
        organizations: [],
      }),
    announceWorktrees: () => undefined,
    codeProjects: { ...real.codeProjects, accountEpoch: () => 1 },
  };
  const before = indexIds();
  const empty = await dispatchAdvisorWorkspaceAction(
    { type: 'workspace.create_code_project', name: 'Bot Acme' },
    advisorHost,
    'create-empty',
  );
  expect(empty).toMatchObject({
    ok: true,
    result: { name: 'Bot Acme', type: 'single-repo', alreadyAdded: false },
  });
  const existing = join(dir, 'bot-folders', 'bot-existing');
  mkdirSync(existing, { recursive: true });
  git(existing, 'init', '-q', '-b', 'main');
  git(existing, 'commit', '--allow-empty', '-qm', 'initial');
  const imported = await dispatchAdvisorWorkspaceAction(
    {
      type: 'workspace.create_code_project',
      name: 'Bot Existing',
      folderPath: existing,
    },
    advisorHost,
    'import-folder',
  );
  expect(imported).toMatchObject({
    ok: true,
    result: {
      workspaceId: 'bot-existing',
      type: 'single-repo',
      alreadyAdded: false,
    },
  });
  expect(indexIds()).toHaveLength(before.length + 2);
  expect(indexIds()).toContain('bot-existing');

  // Every other caller is refused as before, and its host request never runs.
  const ran: string[] = [];
  const refusedCallers: CanopyCallerDescriptor[] = [
    // A paired controller cannot borrow the agent-action client.
    {
      ...advisorWorkspaceCaller('bot-chat'),
      principalId: 'remote-device:phone',
    },
    // A Portal session, though desktop with the local principal.
    {
      ...caller,
      clientInstanceId: 'portal-session:1',
      grants: ['core.workspace.write'],
    },
    // A renderer relay surface.
    {
      ...caller,
      principalId: 'local-desktop-renderer:1',
      grants: ['core.workspace.write'],
    },
    // The local principal over MCP, but not a main agent-action caller.
    {
      ...advisorWorkspaceCaller('bot-chat'),
      clientInstanceId: 'mcp-session:1',
    },
    // An HTTP or Portal interface with the agent-action client.
    { ...advisorWorkspaceCaller('bot-chat'), interfaceKind: 'http' },
    { ...advisorWorkspaceCaller('bot-chat'), interfaceKind: 'portal' },
  ];
  for (const refusedCaller of refusedCallers) {
    const lifecycle = projectedWorkspaceLifecycleCommands({
      dispatcher: runtime,
      caller: refusedCaller,
    });
    await expect(
      lifecycle.createWorkspace(
        { name: 'Refused', workspaceKind: 'single_repo' },
        () => {
          ran.push(`create:${refusedCaller.principalId}`);
          return Promise.resolve();
        },
      ),
    ).rejects.toThrow(CORE_WORKSPACE_LIFECYCLE_CALLER_REFUSED_MESSAGE);
    await expect(
      lifecycle.importFolder(existing, () => {
        ran.push(`import:${refusedCaller.principalId}`);
        return Promise.resolve();
      }),
    ).rejects.toThrow(CORE_WORKSPACE_LIFECYCLE_CALLER_REFUSED_MESSAGE);
  }
  // The agent-action caller is admitted to project create and import only:
  // a worktree create from it is still refused.
  await expect(
    projectedWorkspaceLifecycleCommands({
      dispatcher: runtime,
      caller: advisorWorkspaceCaller('bot-chat'),
    }).createWorktree(
      { workspaceId: 'bot-existing', branchName: 'feature' },
      () => {
        ran.push('worktree');
        return Promise.resolve();
      },
    ),
  ).rejects.toThrow(CORE_WORKSPACE_LIFECYCLE_CALLER_REFUSED_MESSAGE);
  expect(ran).toEqual([]);
  expect(indexIds()).toHaveLength(before.length + 2);
});

test('a manifest import reuses a published member by remote, but clones a URL it lists twice into <name> and <name>-2', async () => {
  const shared = origin('shared');
  const dup = origin('dup');
  const destinationDir = join(dir, 'members');
  await addFromRemote({ remoteUrl: shared, destinationDir });
  const suite = join(dir, 'suite');
  mkdirSync(suite);
  git(suite, 'init', '-q', '-b', 'main');
  const repos = [
    { id: 'shared', name: 'shared', url: shared },
    { id: 'dup-a', name: 'dup', url: dup },
    { id: 'dup-b', name: 'dup', url: dup },
  ];
  writeFileSync(
    join(suite, 'canopy.json'),
    JSON.stringify({ version: 1, repos }),
  );
  git(suite, 'add', '.');
  git(suite, 'commit', '-qm', 'manifest');
  adds.length = 0;

  const imported = await ipc(IPC_CHANNELS.workspaceImportFromRepo, {
    repoPath: suite,
  });
  expect(scrub(imported)).toMatchObject({
    workspace: {
      id: 'suite',
      repos: [
        { id: 'shared', repoPath: '<root>/members/shared' },
        { id: 'dup-a', repoPath: '<root>/data/repos/dup' },
        { id: 'dup-b', repoPath: '<root>/data/repos/dup-2' },
      ],
    },
    clonedRepoIds: ['dup-a', 'dup-b'],
  });
  // The first copy becomes its own project; children announce nothing.
  expect(indexIds().filter((id) => /^(dup|shared)/.test(id))).toEqual([
    'shared',
    'dup',
  ]);
  expect(adds).toEqual([
    expect.objectContaining({
      projectId: 'suite',
      repoIds: ['shared', 'dup-a', 'dup-b', '__workspace_root__'],
    }),
  ]);
});

test('core.workspace.create replays a keyed empty create; the wire refuses temporary and import sources', async () => {
  const options = (
    idempotencyKey: string,
  ): Parameters<typeof runtime.instruction>[2] => ({
    caller: { ...caller, grants: ['core.workspace.write'] },
    metadata: { idempotencyKey },
  });
  const create = (
    name: string,
    idempotencyKey: string,
    temporary = false,
  ): Promise<unknown> =>
    runtime.instruction(
      'core.workspace.create',
      CoreWorkspaceCreateParamsSchema.parse({
        name,
        source: { kind: 'empty', workspaceKind: 'single_repo' },
        temporary,
        _meta: { idempotencyKey },
      }),
      options(idempotencyKey),
    );
  const created = await create('Wire App', 'key-1');
  expect(created).toMatchObject({
    workspace: { workspaceId: 'wire-app', kind: 'single_repo' },
    operation: null,
  });
  await expect(create('Wire App', 'key-1')).resolves.toEqual(created);
  await expect(create('Other App', 'key-1')).rejects.toThrow(
    'This request was already completed with different details.',
  );
  // The replay neither created nor announced a second project.
  expect(indexIds().filter((id) => id.startsWith('wire-'))).toEqual([
    'wire-app',
  ]);
  expect(adds.map((event) => event.projectId)).toEqual(['wire-app']);
  await expect(create('Wire App', 'key-2')).resolves.toMatchObject({
    workspace: { workspaceId: 'wire-app-2' },
  });

  await expect(create('Temp App', 'key-3', true)).rejects.toThrow(
    'Temporary projects are unavailable on this host.',
  );
  await expect(
    runtime.instruction(
      'core.workspace.import',
      CoreWorkspaceImportParamsSchema.parse({
        source: { kind: 'git_url', value: 'https://example.invalid/a/b.git' },
        name: 'b',
        _meta: { idempotencyKey: 'key-4' },
      }),
      options('key-4'),
    ),
  ).rejects.toThrow(
    'Cloning a project under a chosen name is unavailable on this host.',
  );
  expect(indexIds()).not.toContain('temp-app');
  expect(indexIds()).not.toContain('b');
});

function writeRollout(codexHome: string, id: string, cwd: string): string {
  const name = `rollout-2026-11-03T10-00-00-${id}.jsonl`;
  const file = join(codexHome, 'sessions', '2026', '11', '03', name);
  mkdirSync(dirname(file), { recursive: true });
  const timestamp = '2026-11-03T10:00:00.000Z';
  const records = [
    { timestamp, type: 'session_meta', payload: { id, timestamp, cwd } },
    {
      timestamp,
      type: 'event_msg',
      payload: { type: 'user_message', message: 'Plan the release' },
    },
  ];
  writeFileSync(file, records.map((r) => `${JSON.stringify(r)}\n`).join(''));
  return file;
}

// Chosen folders live outside the OS-temp roots discovery excludes.
test('external import registers a Git folder without a manifest and a plain folder as Cowork, and rolls back the empty chat destination of each', async () => {
  const fixture = realpathSync(
    mkdtempSync(join(homedir(), '.canopy-create-capture-')),
  );
  const savedCodexHome = process.env.CODEX_HOME;
  try {
    const repo = join(fixture, 'canopy-app');
    mkdirSync(repo);
    git(repo, 'init', '-q', '-b', 'main');
    git(repo, 'commit', '--allow-empty', '-qm', 'initial');
    const folder = join(fixture, 'meeting-notes');
    mkdirSync(folder);
    const codexHome = join(fixture, 'codex');
    process.env.CODEX_HOME = codexHome;
    const rollouts = [
      writeRollout(codexHome, '01a16b49-4d4b-7460-aee8-869cae2029a1', repo),
      writeRollout(codexHome, '01a16b49-4d4b-7460-aee8-869cae2029a2', folder),
    ];
    const scan = await discoverExternalProjects({ providers: ['codex'] });
    const byRoot = new Map(scan.candidates.map((c) => [c.rootPath, c]));
    expect(byRoot.get(repo)).toMatchObject({ kind: 'git', sessionCount: 1 });
    expect(byRoot.get(folder)).toMatchObject({ kind: 'folder' });
    // Each chat then fails to read, so the destination made for it is undone.
    for (const rollout of rollouts) rmSync(rollout);

    const { results } = await importExternalProjects({
      scanId: scan.scanId,
      selections: [repo, folder].map((root) => ({
        candidateId: byRoot.get(root)?.id ?? root,
        importChats: true,
      })),
    });
    expect(results).toMatchObject(
      ['single-repo', 'cowork'].map((workspaceType) => ({
        status: 'imported',
        workspaceType,
        chatsImported: 0,
        chatsSkipped: 1,
      })),
    );
    const [gitId, coworkId] = results.map((result) => result.workspaceId ?? '');
    expect(indexIds()).toEqual(expect.arrayContaining([gitId, coworkId]));
    // The repository is registered as it is: no manifest is written into it.
    expect(existsSync(join(repo, 'canopy.json'))).toBe(false);
    // The single-repo rollback archives its worktree and deletes its branch.
    const worktrees = join(dataDir, 'workspaces', gitId, 'worktrees.json');
    expect(JSON.parse(readFileSync(worktrees, 'utf8'))).toMatchObject({
      worktrees: [],
    });
    expect(git(repo, 'branch', '--format=%(refname:short)')).toBe('main');
    // The Cowork rollback removes its Work Entry.
    await expect(listWorkEntryIds(coworkId)).resolves.toEqual([]);
    expect(adds).toEqual([
      expect.objectContaining({
        projectId: gitId,
        repoIds: ['__single_repo__'],
      }),
    ]);
  } finally {
    if (savedCodexHome === undefined) delete process.env.CODEX_HOME;
    else process.env.CODEX_HOME = savedCodexHome;
    rmSync(fixture, { recursive: true, force: true });
  }
});

function writeClaudeTranscript(
  claudeDir: string,
  id: string,
  cwd: string,
): void {
  const dir = join(claudeDir, 'projects', cwd.replace(/[^A-Za-z0-9-]/g, '-'));
  mkdirSync(dir, { recursive: true });
  const record = {
    type: 'user',
    cwd,
    sessionId: id,
    entrypoint: 'cli',
    timestamp: '2026-11-03T10:00:00.000Z',
    message: { role: 'user', content: 'Plan the release' },
  };
  writeFileSync(join(dir, `${id}.jsonl`), `${JSON.stringify(record)}\n`);
}

// CAN-9912 L6: external-projects:provider-presence (and the invite's probe)
// is answered by core-daemon's core.workspace.externalProviderPresence.get,
// which excludes the Cowork folders main's import attached by reading the
// same W5 records. Main reads no provider store, also on an outage.
test('CAN-9912 L6: provider presence comes from core-daemon over the W5 records main wrote and excludes an attached Cowork folder; an outage reads nothing in main', async () => {
  // Outside the OS temp roots (excluded outside E2E) and not spelled after a
  // brand data directory: Claude's lossy project slug would read a
  // `~/.canopy-…` sibling as inside `~/.canopy` and hide every case.
  const cacheRoot = join(homedir(), '.cache');
  mkdirSync(cacheRoot, { recursive: true });
  const fixture = realpathSync(
    mkdtempSync(join(cacheRoot, 'external-presence-capture-')),
  );
  const names = [
    'CODEX_HOME',
    'CLAUDE_CONFIG_DIR',
    'T3CODE_HOME',
    'XDG_DATA_HOME',
    'OPENCODE_DB',
  ] as const;
  const saved = names.map((name) => process.env[name]);
  const QUERY = 'core.workspace.externalProviderPresence.get';
  const queries: { name: string; params: unknown }[] = [];
  const actual = presenceAccess.readExternalProviderPresenceInDaemon;
  type Client = presenceAccess.ExternalProviderPresenceClient;
  let connect: () => Promise<Client>;
  let latched = false;
  const route = jest
    .spyOn(presenceAccess, 'readExternalProviderPresenceInDaemon')
    .mockImplementation(() =>
      actual({ client: () => connect(), isLatched: () => latched }),
    );
  // A fresh daemon module per answer, so its five-minute memo hides nothing.
  const daemon: presenceAccess.ExternalProviderPresenceClient = {
    manifest: { has: (_kind, name) => name === QUERY },
    query: ((name: string, params: unknown) => {
      queries.push({ name, params });
      const module = createDaemonExternalProviderPresenceModule({
        dataRoot: dataDir,
        secureDataRoot: join(dataDir, 'secure-storage'),
        brandId: BRAND.id,
        environment: process.env,
        normalizer: desktopSharedWorkspaceConfigNormalizer,
      });
      return Promise.resolve(
        module.handlers.queries[name](params, {
          signal: new AbortController().signal,
        } as unknown as CanopyHandlerContext),
      );
    }) as presenceAccess.ExternalProviderPresenceClient['query'],
  };
  connect = (): Promise<Client> => Promise.resolve(daemon);
  try {
    const codexHome = join(fixture, 'codex');
    const claudeDir = join(fixture, 'claude');
    process.env.CODEX_HOME = codexHome;
    process.env.CLAUDE_CONFIG_DIR = claudeDir;
    process.env.T3CODE_HOME = join(fixture, 't3');
    process.env.XDG_DATA_HOME = join(fixture, 'xdg');
    delete process.env.OPENCODE_DB;
    registerExternalProjectHandlers();
    // Attach a plain folder as a Cowork project through main's real import.
    const notes = join(fixture, 'notes');
    mkdirSync(notes);
    writeRollout(codexHome, '01a16b49-4d4b-7460-aee8-869cae2029b1', notes);
    const scan = await discoverExternalProjects({ providers: ['codex'] });
    const candidate = scan.candidates.find((c) => c.rootPath === notes);
    const { results } = await importExternalProjects({
      scanId: scan.scanId,
      selections: [{ candidateId: candidate?.id ?? notes, importChats: false }],
    });
    expect(results).toMatchObject([
      { status: 'imported', workspaceType: 'cowork' },
    ]);
    // Both providers hold evidence only inside the attached Cowork folder.
    writeClaudeTranscript(
      claudeDir,
      '7b1c2d3e-0000-4000-8000-000000000001',
      notes,
    );
    const none = {
      providerStoresPresent: false,
      providers: {
        claude: false,
        codex: false,
        t3code: false,
        opencode: false,
      },
    };
    await expect(
      ipc(IPC_CHANNELS.externalProjectsProviderPresence),
    ).resolves.toEqual(none);
    expect(queries).toEqual([{ name: QUERY, params: {} }]);

    // A native Claude session elsewhere is evidence; a Codex thread this
    // brand started there is not.
    const other = join(fixture, 'other-project');
    mkdirSync(other);
    writeClaudeTranscript(
      claudeDir,
      '7b1c2d3e-0000-4000-8000-000000000002',
      other,
    );
    const own = writeRollout(
      codexHome,
      '01a16b49-4d4b-7460-aee8-869cae2029b2',
      other,
    );
    writeFileSync(
      own,
      readFileSync(own, 'utf8').replace(
        '"payload":{"id"',
        `"payload":{"originator":"${BRAND.id}","id"`,
      ),
    );
    const claudeOnly = {
      providerStoresPresent: true,
      providers: { ...none.providers, claude: true },
    };
    await expect(
      ipc(IPC_CHANNELS.externalProjectsProviderPresence),
    ).resolves.toEqual(claudeOnly);
    // The invite's probe asks the same daemon query.
    await expect(readProviderPresenceByProvider()).resolves.toEqual(
      claudeOnly.providers,
    );
    expect(queries).toHaveLength(3);
    expect(route).toHaveBeenCalledTimes(3);

    // An unreachable or unadvertising daemon: no evidence, nothing read here.
    connect = (): Promise<Client> =>
      Promise.reject(new Error('daemon unreachable'));
    await expect(
      ipc(IPC_CHANNELS.externalProjectsProviderPresence),
    ).resolves.toEqual(none);
    connect = (): Promise<Client> =>
      Promise.resolve({ ...daemon, manifest: { has: () => false } });
    await expect(
      ipc(IPC_CHANNELS.externalProjectsProviderPresence),
    ).resolves.toEqual(none);
    // A latched daemon is not even asked.
    connect = (): Promise<Client> => Promise.resolve(daemon);
    latched = true;
    await expect(
      ipc(IPC_CHANNELS.externalProjectsProviderPresence),
    ).resolves.toEqual(none);
    expect(queries).toHaveLength(3);

    // The daemon names the same brand-owned roots main excludes.
    expect(brandOwnedDataRoots(homedir(), BRAND).sort()).toEqual(
      getBrandOwnedDataDirRoots().sort(),
    );
    // Neither presence entry point in main can reach the store probe.
    for (const file of [
      '../external-projects/invite.ts',
      '../ipc/external-projects.ts',
    ])
      expect(readFileSync(join(__dirname, file), 'utf8')).not.toMatch(
        /detectProviderStorePresence|external-projects\/provider-presence/,
      );
  } finally {
    route.mockRestore();
    names.forEach((name, index) => {
      const value = saved[index];
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    });
    rmSync(fixture, { recursive: true, force: true });
  }
});

// CAN-9884: the seed an imported Codex chat continues from is sent back to
// Codex, so its tool-call input is masked as the transcript's is (CAN-9834).
test('an imported Codex chat whose tool call holds a token stores its reconstruction seed without the token', async () => {
  const fixture = realpathSync(
    mkdtempSync(join(homedir(), '.canopy-create-capture-')),
  );
  const savedCodexHome = process.env.CODEX_HOME;
  // Built at runtime so the public-export credential scan sees no literal token.
  const token = 'ghp_' + 'SEEDFAKEcan9884Abcdefghijklmnopqrstuvwx';
  const command = `curl -H "Authorization: Bearer ${token}" https://api.github.com/user`;
  // CAN-9886: no text pattern recognises it; its secret-named key masks it.
  const plain = ['s3', 'cr3t', 'can9886'].join('');
  try {
    const folder = join(fixture, 'seed-notes');
    mkdirSync(folder);
    const codexHome = join(fixture, 'codex');
    process.env.CODEX_HOME = codexHome;
    const id = '01a16b49-4d4b-7460-aee8-869cae209884';
    const file = writeRollout(codexHome, id, folder);
    const timestamp = '2026-11-03T10:00:01.000Z';
    const items = [
      {
        type: 'message',
        role: 'user',
        content: [{ type: 'input_text', text: 'Call the API' }],
      },
      {
        type: 'function_call',
        name: 'shell',
        arguments: JSON.stringify({
          command: ['bash', '-lc', command],
          token: [plain],
          api_key: { value: plain },
          env: { GITHUB_TOKEN: [plain] },
        }),
        call_id: 'call_9884',
      },
      { type: 'function_call_output', call_id: 'call_9884', output: '{}' },
    ];
    writeFileSync(
      file,
      `${readFileSync(file, 'utf8')}${items
        .map((payload) =>
          JSON.stringify({ timestamp, type: 'response_item', payload }),
        )
        .join('\n')}\n`,
    );
    const seeds = join(dataDir, 'codex-reconstruction-seeds', 'v1');
    const before = new Set(existsSync(seeds) ? readdirSync(seeds) : []);
    const scan = await discoverExternalProjects({ providers: ['codex'] });
    const candidate = scan.candidates.find((c) => c.rootPath === folder);
    const { results } = await importExternalProjects({
      scanId: scan.scanId,
      selections: [{ candidateId: candidate?.id ?? folder, importChats: true }],
    });
    expect(results).toMatchObject([
      { status: 'imported', chatsImported: 1, chatsSkipped: 0 },
    ]);

    const [seedFile, ...others] = readdirSync(seeds).filter(
      (name) => !before.has(name),
    );
    expect(others).toEqual([]);
    const stored = readFileSync(join(seeds, seedFile), 'utf8');
    expect(stored).not.toContain(token);
    expect(stored).not.toContain(plain);
    const seed: unknown = JSON.parse(stored);
    const seedItems: unknown =
      isRecord(seed) && Array.isArray(seed.items) ? seed.items : [];
    const call: unknown = Array.isArray(seedItems) ? seedItems[1] : null;
    expect(call).toMatchObject({ type: 'function_call', call_id: 'call_9884' });
    const args: unknown =
      isRecord(call) && typeof call.arguments === 'string'
        ? JSON.parse(call.arguments)
        : null;
    expect(args).toEqual({
      command: ['bash', '-lc', 'curl -H "Authorization: <redacted>'],
      token: '<redacted>',
      api_key: '<redacted>',
      env: { GITHUB_TOKEN: '<redacted>' },
    });
    // The other items are kept as they were.
    expect(seedItems).toMatchObject([items[0], {}, items[2]]);

    // A seed written before masking is masked when it is read for Codex.
    const legacy = JSON.stringify({ version: 1, items });
    const legacyId = createHash('sha256').update(legacy).digest('hex');
    writeFileSync(join(seeds, `${legacyId}.json`), legacy);
    const read = await readCodexReconstructionSeed(legacyId);
    expect(JSON.stringify(read)).not.toContain(token);
    expect(JSON.stringify(read)).not.toContain(plain);
    expect(read).toEqual(seedItems);
  } finally {
    if (savedCodexHome === undefined) delete process.env.CODEX_HOME;
    else process.env.CODEX_HOME = savedCodexHome;
    rmSync(fixture, { recursive: true, force: true });
  }
});

// CAN-9909 P4a: a reopened desktop's shared daemon socket predates its owner
// takeover, so the seed publish must replace it, and another route's call in
// flight on it refuses that retryably. The publish waits for it to go idle:
// the chat is never saved read-only, so the ledger never skips a demoted one.
test('a Codex import over a busy pre-takeover shared socket still saves a continuable chat', async () => {
  const fixture = realpathSync(
    mkdtempSync(join(homedir(), '.canopy-create-capture-')),
  );
  const savedCodexHome = process.env.CODEX_HOME;
  const authorityId = 'authority-seeds';
  let adopted = false;
  let attaches = 0;
  let answerRead = (): void => undefined;
  const readGate = new Promise<void>((resolve) => {
    answerRead = resolve;
  });
  // A daemon socket offers and serves the publish only if it initialized
  // after the takeover; the real seed writer stands in for core-daemon's.
  const attach = (
    signal: AbortSignal,
    connected?: (c: object) => void,
  ): Promise<object> => {
    signal.throwIfAborted();
    attaches += 1;
    const proven = adopted;
    const socket = new AbortController();
    const transportClosed = new Promise<void>((resolve) =>
      socket.signal.addEventListener('abort', (): void => resolve()),
    );
    const client = {
      identity: { authorityId, profile: 'core' as const },
      signal: socket.signal,
      manifest: {
        has: (_kind: string, name: string): boolean =>
          proven && name === 'core.agent.codexReconstructionSeed.publish',
      },
      instruction: (
        name: string,
        params: Record<string, unknown>,
      ): Promise<unknown> => {
        if (name === 'core.client.lease.acquire')
          return Promise.resolve({
            ...params,
            leaseId: `lease-${attaches}`,
            expiresAt: new Date(Date.now() + 60_000).toISOString(),
            renewAfterMs: 15_000,
            revision: 0,
          });
        if (name !== 'core.agent.codexReconstructionSeed.publish')
          return Promise.resolve({});
        if (!proven) return Promise.reject(new Error('missing grant'));
        return publishSeedFile(
          dataDir,
          params.items as Parameters<typeof publishSeedFile>[1],
        ).then((seedId) => ({ seedId }));
      },
      query: (): Promise<unknown> => readGate.then(() => ({ ok: true })),
      openStream: (): Promise<{ close(): void }> =>
        Promise.resolve({ close: (): void => undefined }),
      connection: { transportClosed, signal: socket.signal },
      close: (): Promise<void> => {
        socket.abort();
        return Promise.resolve();
      },
    };
    connected?.(client);
    return Promise.resolve(client);
  };
  const connections = createElectronDaemonConnectionService<never>({
    enabled: true,
    authorityId,
    attach: attach as never,
    cleanupTimeoutMs: 1_000,
  });
  const publish = createDaemonCodexSeedRoute({
    platform: 'darwin',
    reachable: () => true,
    daemonDataRoot: () => Promise.resolve(dataDir),
    sameDataRoot: () => Promise.resolve(true),
    send: codexSeedSender({
      selected: () => true,
      connections: () => connections,
      filesContext: () =>
        Promise.resolve({ authorityId, canonicalDataRoot: dataDir }),
      sameDataRoot: () => Promise.resolve(true),
      health: {
        isLatched: () => false,
        enableConsumer: () => undefined,
        noteFallback: () => undefined,
      },
      onLeaseActive: (): (() => void) => (): void => undefined,
      adoptOwner: (): Promise<unknown> => {
        adopted = true;
        return Promise.resolve({});
      },
      isAnotherBuild: () => false,
    }),
  });
  const runtime = codexProviderRuntime();
  const seedSpy = jest
    .spyOn(runtime, 'publishCodexReconstructionSeed')
    .mockImplementation((items) => {
      // The sibling's read is still in flight when the publish starts.
      setTimeout(answerRead, 100);
      return publish(items);
    });
  try {
    const folder = join(fixture, 'busy-socket-notes');
    mkdirSync(folder);
    const codexHome = join(fixture, 'codex');
    process.env.CODEX_HOME = codexHome;
    const file = writeRollout(
      codexHome,
      '01a16b49-4d4b-7460-aee8-869cae209909',
      folder,
    );
    const payload = {
      type: 'message',
      role: 'user',
      content: [{ type: 'input_text', text: 'Plan the release' }],
    };
    writeFileSync(
      file,
      `${readFileSync(file, 'utf8')}${JSON.stringify({ timestamp: '2026-11-03T10:00:01.000Z', type: 'response_item', payload })}\n`,
    );
    // Another route reads on the shared socket opened before the takeover.
    const sibling = await connections.get(
      {
        principalId: 'local-desktop-user',
        clientInstanceId: 'electron-main:config-reads',
        authorityId,
        interfaceKind: 'desktop',
        grants: [],
      },
      new AbortController().signal,
    );
    const read = (
      sibling.client as unknown as { query(n: string): Promise<unknown> }
    ).query('slow');

    const scan = await discoverExternalProjects({ providers: ['codex'] });
    const candidate = scan.candidates.find((c) => c.rootPath === folder);
    const selections = [
      { candidateId: candidate?.id ?? folder, importChats: true },
    ];
    const first = await importExternalProjects({
      scanId: scan.scanId,
      selections,
    });
    expect(first.results).toMatchObject([
      { status: 'imported', chatsImported: 1, chatsReadOnly: 0 },
    ]);
    expect(JSON.stringify(first.results)).not.toContain('read-only');
    await expect(read).resolves.toEqual({ ok: true });
    // One fresh handshake replaced the pre-takeover one once it was idle.
    expect(attaches).toBe(2);
    expect(seedSpy).toHaveBeenCalledTimes(1);
    await expect(seedSpy.mock.results[0]?.value).resolves.toMatch(
      /^[0-9a-f]{64}$/,
    );

    // The ledger records the continuable chat, so a re-import skips it.
    const rescan = await discoverExternalProjects({ providers: ['codex'] });
    const again = rescan.candidates.find((c) => c.rootPath === folder);
    const second = await importExternalProjects({
      scanId: rescan.scanId,
      selections: [{ candidateId: again?.id ?? folder, importChats: true }],
    });
    expect(second.results).toMatchObject([
      { chatsImported: 0, chatsReadOnly: 0 },
    ]);
    expect(seedSpy).toHaveBeenCalledTimes(1);
  } finally {
    seedSpy.mockRestore();
    await connections.dispose();
    if (savedCodexHome === undefined) delete process.env.CODEX_HOME;
    else process.env.CODEX_HOME = savedCodexHome;
    rmSync(fixture, { recursive: true, force: true });
  }
});

test("CAN-7777: App Advisor's tracked-plan reads refuse a paired task's ids as plans it can't read here, and read nothing", async () => {
  const real = mainAdvisorWorkspaceActionHost({ chatId: 'bot-chat' });
  const reads = jest.fn(() => Promise.reject(new Error('read a paired plan')));
  const advisorHost: AdvisorWorkspaceActionHost = {
    ...real,
    listTrackedPlans: reads,
    readTrackedPlan: reads,
  };
  const paired = {
    kind: 'paired-computer',
    deviceId: 'Mb8kQz3Vh2xN0pRt5LwY7a',
  } as const;
  const scope = {
    projectId: qualifyId(paired, 'proj-1'),
    worktreeId: qualifyId(paired, 'wt-1'),
  };
  const planId = qualifyId(paired, 'plan-1');
  for (const action of [
    { type: 'tracked-plan.list', ...scope },
    { type: 'tracked-plan.get', ...scope, planId },
    { type: 'tracked-plan.list_comment_threads', ...scope, planId },
    {
      type: 'tracked-plan.get_comment_thread',
      ...scope,
      planId,
      threadId: 'thread-1',
    },
  ] as const) {
    expect(
      await dispatchAdvisorWorkspaceAction(action, advisorHost, action.type),
    ).toEqual({
      ok: false,
      error: PAIRED_TRACKED_PLAN_REFUSAL,
      requestId: action.type,
    });
  }
  // Typed and explicit: why it's refused, not an invalid id.
  expect(PAIRED_TRACKED_PLAN_REFUSAL).toMatchObject({
    code: 'surface_unavailable',
    retryable: false,
  });
  expect(PAIRED_TRACKED_PLAN_REFUSAL.message).toContain('another computer');
  expect(reads).not.toHaveBeenCalled();
});

// App Advisor imports in main through the worktree actions (CAN-5829), as a
// worktree chat's tool does.
test("CAN-7777: a plan import for a paired task's ids answers the typed refusal and imports nothing", async () => {
  const paired = {
    kind: 'paired-computer',
    deviceId: 'Mb8kQz3Vh2xN0pRt5LwY7a',
  } as const;
  const response = await dispatchWorktreeAction(
    {
      action: {
        type: 'tracked-plan.import',
        filePath: 'docs/plan.md',
        repoId: 'repo-1',
      },
    },
    {
      projectId: qualifyId(paired, 'proj-1'),
      worktreeId: qualifyId(paired, 'wt-1'),
      chatId: 'bot-chat',
      cwd: dir,
      getWindow: () => null,
      interfacePort: windowAgentInterfacePort(() => null),
    },
  );
  expect(response).toMatchObject({
    ok: false,
    error: PAIRED_TRACKED_PLAN_REFUSAL,
  });
});

// Last: quit stops untracked clones for the rest of this process.
test('quit inside a background clone job keeps its checkout and identity; a retry takes the next id and path', async () => {
  const remoteUrl = origin('gamma');
  const destinationDir = join(dir, 'quit');
  gate('hold');
  const job = rejection(
    addFromRemote({ remoteUrl, destinationDir, jobId: 'job-quit' }),
  );
  await heldClone();
  await ipc(IPC_CHANNELS.cloneJobsBackground, 'job-quit');

  await shutdownCloneJobs();
  expect(await job).toMatchObject({ name: 'CloneCancelledError' });
  // Unlike a failure, quit drops even a background job.
  expect(await cloneJobs()).toEqual([]);
  expect(readdirSync(destinationDir)).toEqual(['gamma']);
  expect(await reservedIds()).toContain('gamma');
  expect(indexIds()).not.toContain('gamma');

  release();
  const retry = addFromRemote({ remoteUrl, destinationDir, jobId: 'job-2' });
  expect(scrub(await retry)).toMatchObject({
    id: 'gamma-2',
    repoPath: '<root>/quit/gamma-2',
  });
  expect(readdirSync(destinationDir).sort()).toEqual(['gamma', 'gamma-2']);
});

test("CAN-9912 L6-3: a project's start page refresh re-reads its cached pages a few at a time and never reports stale pages as refreshed", async () => {
  // After a start page save, the renderer re-reads every page it cached for
  // the project over start-page:resolve (main's own window session).
  let running = 0;
  let peak = 0;
  const refused = new Set(['wt-7', 'wt-150']);
  const resolveProjectStartPage = jest.fn(
    async (request: { projectId: string; worktreeId?: string }) => {
      running += 1;
      peak = Math.max(peak, running);
      await new Promise((resolve) => setImmediate(resolve));
      running -= 1;
      if (request.worktreeId && refused.has(request.worktreeId))
        throw new Error('The background service is unavailable.');
      return {
        startPage: { kind: 'file', path: 'docs/NEW.md' },
        source: 'local',
      };
    },
  );
  Object.defineProperty(globalThis, 'window', {
    configurable: true,
    value: { api: { resolveProjectStartPage } },
  });
  try {
    const { useStartPageStore, START_PAGE_REFRESH_CONCURRENCY } =
      await import('../../renderer/src/stores/startPageStore');
    const old = {
      startPage: { kind: 'file', path: 'docs/OLD.md' },
      source: 'local',
    } as const;
    const cached: Record<string, typeof old> = { proj: old };
    for (let index = 0; index < 200; index += 1)
      cached[`proj:wt-${index}`] = old;
    useStartPageStore.setState({ resolved: { ...cached, other: old } });

    const refresh = useStartPageStore.getState().refreshProject('proj');
    await expect(refresh).rejects.toThrow();
    // Every cached page was asked again, a few at a time.
    expect(resolveProjectStartPage).toHaveBeenCalledTimes(201);
    expect(START_PAGE_REFRESH_CONCURRENCY).toBeLessThanOrEqual(8);
    expect(peak).toBeLessThanOrEqual(START_PAGE_REFRESH_CONCURRENCY);
    const { resolved } = useStartPageStore.getState();
    // Answered pages are fresh; a page that could not be re-read is dropped,
    // never kept as the pre-save answer; other projects are untouched.
    expect(resolved['proj:wt-0']?.startPage).toEqual({
      kind: 'file',
      path: 'docs/NEW.md',
    });
    expect('proj:wt-7' in resolved).toBe(false);
    expect('proj:wt-150' in resolved).toBe(false);
    expect(resolved.other).toBe(old);

    // With every page answered, the refresh resolves.
    refused.clear();
    resolveProjectStartPage.mockClear();
    await expect(
      useStartPageStore.getState().refreshProject('proj'),
    ).resolves.toBeUndefined();
    expect(resolveProjectStartPage).toHaveBeenCalledTimes(199);
  } finally {
    Reflect.deleteProperty(globalThis, 'window');
  }
});

test('CAN-9912 start page: a refused refresh read does not drop or report a page a newer read answered', async () => {
  const OLD = {
    startPage: { kind: 'file', path: 'docs/OLD.md' },
    source: 'local',
  } as const;
  const NEW = {
    startPage: { kind: 'file', path: 'docs/NEW.md' },
    source: 'local',
  } as const;
  interface Call {
    readonly key: string;
    resolve(value: unknown): void;
    reject(error: Error): void;
  }
  // One deferred reply per start-page:resolve call.
  const calls: Call[] = [];
  const resolveProjectStartPage = jest.fn(
    (request: { projectId: string; worktreeId?: string }) =>
      new Promise((resolve, reject) => {
        calls.push({
          key: request.worktreeId
            ? `${request.projectId}:${request.worktreeId}`
            : request.projectId,
          resolve,
          reject,
        });
      }),
  );
  const take = (key: string): Call => {
    const index = calls.findIndex((call) => call.key === key);
    expect(index).toBeGreaterThanOrEqual(0);
    return calls.splice(index, 1)[0];
  };
  const turns = async (count = 20): Promise<void> => {
    for (let turn = 0; turn < count; turn += 1)
      await new Promise((resolve) => setImmediate(resolve));
  };
  const refused = (): Error =>
    new Error('The background service is unavailable.');
  Object.defineProperty(globalThis, 'window', {
    configurable: true,
    value: { api: { resolveProjectStartPage } },
  });
  try {
    const { useStartPageStore } =
      await import('../../renderer/src/stores/startPageStore');
    const store = useStartPageStore.getState();
    useStartPageStore.setState({
      resolved: { deck: OLD, 'deck:wt-0': OLD, 'deck:wt-1': OLD },
    });

    // The refresh re-reads all three; wt-1's reply is held open.
    const refresh = store.refreshProject('deck');
    await turns();
    expect(calls.map((call) => call.key).sort()).toEqual([
      'deck',
      'deck:wt-0',
      'deck:wt-1',
    ]);
    take('deck:wt-0').reject(refused());
    await turns();
    // A newer single read of wt-0, in the same epoch, answers NEW.
    const single = store.refresh('deck', 'wt-0');
    await turns();
    take('deck:wt-0').resolve(NEW);
    expect(await single).toEqual(NEW);
    take('deck').resolve(NEW);
    take('deck:wt-1').resolve(NEW);
    // The older refused read neither drops that answer nor is reported.
    await expect(refresh).resolves.toBeUndefined();
    expect(useStartPageStore.getState().resolved['deck:wt-0']).toEqual(NEW);

    // Mirror: a single read answers first, then the refresh's newer read of
    // the same page is refused: that page is dropped and reported.
    const first = store.refresh('deck', 'wt-0');
    await turns();
    take('deck:wt-0').resolve(NEW);
    await first;
    const again = store.refreshProject('deck');
    await turns();
    take('deck:wt-0').reject(refused());
    take('deck').resolve(NEW);
    take('deck:wt-1').resolve(NEW);
    await expect(again).rejects.toThrow(
      '1 start page(s) could not be refreshed',
    );
    expect('deck:wt-0' in useStartPageStore.getState().resolved).toBe(false);
    expect(calls).toHaveLength(0);

    // Refresh A's read of wt-0 is refused; a newer single read of it starts;
    // refresh B moves the epoch before that read answers. A does not report
    // the page the newer read answered.
    useStartPageStore.setState({
      resolved: { deck: OLD, 'deck:wt-0': OLD, 'deck:wt-1': OLD },
    });
    const a = store.refreshProject('deck');
    await turns();
    take('deck:wt-0').reject(refused());
    await turns();
    const late = store.refresh('deck', 'wt-0');
    await turns();
    const b = store.refreshProject('deck');
    await turns();
    take('deck:wt-0').resolve(NEW);
    await late;
    take('deck').resolve(NEW);
    take('deck:wt-1').resolve(NEW);
    await expect(a).resolves.toBeUndefined();
    for (const key of ['deck', 'deck:wt-0', 'deck:wt-1'])
      take(key).resolve(NEW);
    await expect(b).resolves.toBeUndefined();
    expect(calls).toHaveLength(0);
  } finally {
    Reflect.deleteProperty(globalThis, 'window');
  }
});

// CAN-9912: core.workspace.delete on a Cowork project writes the Work Entry
// retired marker, which fences other processes' registry writers, before its
// first journaled step. A failed marker write runs no destructive step and
// deletes nothing, so a plain or same-key retry deletes the project.
describe('core.workspace.delete on a Cowork project fences Work Entry registry writers first (CAN-9912)', () => {
  const retiredMarker = (workspaceId: string): string =>
    join(
      dirname(getWorkspaceWorkEntriesFilePath(workspaceId)),
      '.work-entries.retired',
    );

  async function attachCowork(name: string): Promise<string> {
    const folder = join(dir, name);
    mkdirSync(folder);
    const project = await ipc(IPC_CHANNELS.workspaceAddFromFolder, {
      repoPath: folder,
    });
    if (!isRecord(project) || typeof project.id !== 'string')
      throw new Error('expected a Cowork project');
    expect(project).toMatchObject({ type: 'cowork' });
    // An entry gives the project a registry for the marker to fence.
    await createWorkEntry(project.id, { id: 'entry' });
    return project.id;
  }

  function deleteProject(workspaceId: string): Promise<unknown> {
    return ipc(IPC_CHANNELS.workspaceDelete, { workspaceId });
  }

  function trace(): { calls: string[]; restore: () => void } {
    const calls: string[] = [];
    const retire = coworkWorkEntries.retireWorkEntryWorkspaceDurably;
    const step = destructiveRecovery.destructiveStep;
    const retireSpy = jest
      .spyOn(coworkWorkEntries, 'retireWorkEntryWorkspaceDurably')
      .mockImplementation(async (workspaceId) => {
        await retire(workspaceId);
        calls.push(`marker:${String(existsSync(retiredMarker(workspaceId)))}`);
      });
    const stepSpy = jest
      .spyOn(destructiveRecovery, 'destructiveStep')
      .mockImplementation((phase, work, options) => {
        calls.push(`step:${phase}`);
        return step(phase, work, options);
      });
    return {
      calls,
      restore: () => {
        retireSpy.mockRestore();
        stepSpy.mockRestore();
      },
    };
  }

  test('writes the retired marker before the first journaled step, and the purge removes it with the folder', async () => {
    const workspaceId = await attachCowork('fenced-notes');
    await expect(listWorkEntryIds(workspaceId)).resolves.toContain('entry');
    const { calls, restore } = trace();
    try {
      await deleteProject(workspaceId);
    } finally {
      restore();
    }
    expect(calls[0]).toBe('marker:true');
    expect(calls.slice(1, 2)).toEqual(['step:session-teardown']);
    expect(calls).toContain('step:cowork-deletion');
    expect(indexIds()).not.toContain(workspaceId);
    expect(existsSync(retiredMarker(workspaceId))).toBe(false);
  });

  test('a failed marker write runs no destructive step, deletes nothing, leaves no marker, and a plain retry deletes the project', async () => {
    const workspaceId = await attachCowork('unfenced-notes');
    const entries = await listWorkEntryIds(workspaceId);
    expect(entries).toContain('entry');
    const { calls, restore } = trace();
    const failing = jest
      .spyOn(coworkWorkEntries, 'retireWorkEntryWorkspaceDurably')
      .mockRejectedValueOnce(new Error('marker write failed'));
    try {
      await expect(deleteProject(workspaceId)).rejects.toThrow(
        'marker write failed',
      );
    } finally {
      failing.mockRestore();
      restore();
    }
    expect(calls).toEqual([]);
    expect(indexIds()).toContain(workspaceId);
    await expect(listWorkEntryIds(workspaceId)).resolves.toEqual(entries);
    expect(existsSync(retiredMarker(workspaceId))).toBe(false);
    // No destructive step journaled: the retry is not recovery-required.
    await deleteProject(workspaceId);
    expect(indexIds()).not.toContain(workspaceId);
    expect(existsSync(retiredMarker(workspaceId))).toBe(false);
  });

  test('a keyed core.workspace.delete whose marker write fails releases its key, so a retry with the same key deletes the project', async () => {
    const workspaceId = await attachCowork('keyed-notes');
    const [current] = await readW5Revisions([
      { kind: 'workspace', workspaceId },
    ]);
    const idempotencyKey = `delete-${workspaceId}`;
    const remove = (): Promise<unknown> =>
      runtime.instruction(
        'core.workspace.delete',
        CoreWorkspaceDeleteParamsSchema.parse({
          workspaceId,
          expectedRevision: current?.revision,
          _meta: { idempotencyKey },
        }),
        {
          caller: { ...caller, grants: ['core.workspace.write'] },
          metadata: { idempotencyKey },
        },
      );
    const failing = jest
      .spyOn(coworkWorkEntries, 'retireWorkEntryWorkspaceDurably')
      .mockRejectedValueOnce(new Error('marker write failed'));
    try {
      // The wire answers an internal failure without its message.
      await expect(remove()).rejects.toThrow('The operation failed.');
      expect(failing).toHaveBeenCalledTimes(1);
    } finally {
      failing.mockRestore();
    }
    expect(indexIds()).toContain(workspaceId);
    await expect(listWorkEntryIds(workspaceId)).resolves.toContain('entry');
    // Not recovery-required: the same key runs again and deletes.
    await remove();
    expect(indexIds()).not.toContain(workspaceId);
    expect(existsSync(retiredMarker(workspaceId))).toBe(false);
  });
});

describe('CAN-9908: an external import saves its chats through core.chat.scope.importTabs once main composes no chat state service', () => {
  type ImportTabsRoute = ChatScopeImportTabsRoute['importTabs'];

  test('sends the prepared tab under a fresh key and keeps the destination; a refusal rolls it back; an unknown outcome keeps it', async () => {
    const fixture = realpathSync(
      mkdtempSync(join(homedir(), '.canopy-create-capture-')),
    );
    const savedCodexHome = process.env.CODEX_HOME;
    const constructionGate =
      await import('../services/chat-state-construction-gate');
    const scopeRoute =
      await import('../canopy-runtime/daemon-chat-scope-import-tabs-route');
    const { CanopyOperationError } = jest.requireActual<typeof LockCoreRuntime>(
      '@canopy/core-runtime',
    );
    const { CanopyOutcomeUnknownError } =
      await import('@canopy/core-client/outcome');
    const sent: Parameters<ImportTabsRoute>[] = [];
    let answer: ImportTabsRoute = () =>
      Promise.reject(new Error('no answer set'));
    const admitted = jest
      .spyOn(constructionGate, 'isChatStateConstructionAdmitted')
      .mockReturnValue(false);
    const routed = jest
      .spyOn(scopeRoute, 'createChatScopeImportTabsRoute')
      .mockImplementation(() => ({
        importTabs: (
          ...args: Parameters<ImportTabsRoute>
        ): ReturnType<ImportTabsRoute> => {
          sent.push(args);
          return answer(...args);
        },
      }));
    try {
      const codexHome = join(fixture, 'codex');
      process.env.CODEX_HOME = codexHome;
      const writeImportRollout = (folder: string, id: string): void => {
        const file = writeRollout(codexHome, id, folder);
        // A transcript message, so the chat has something to import.
        const payload = {
          type: 'message',
          role: 'user',
          content: [{ type: 'input_text', text: 'Plan the release' }],
        };
        writeFileSync(
          file,
          `${readFileSync(file, 'utf8')}${JSON.stringify({ timestamp: '2026-11-03T10:00:01.000Z', type: 'response_item', payload })}\n`,
        );
      };
      const importFolder = async (
        name: string,
        id: string,
        again = false,
      ): Promise<{
        result: Awaited<
          ReturnType<typeof importExternalProjects>
        >['results'][number];
        entries: string[];
      }> => {
        const folder = join(fixture, name);
        if (!again) {
          mkdirSync(folder);
          writeImportRollout(folder, id);
        }
        const scan = await discoverExternalProjects({ providers: ['codex'] });
        const candidate = scan.candidates.find((c) => c.rootPath === folder);
        const { results } = await importExternalProjects({
          scanId: scan.scanId,
          selections: [
            { candidateId: candidate?.id ?? folder, importChats: true },
          ],
        });
        const [result] = results;
        if (!result?.workspaceId) throw new Error('Expected a workspace');
        return {
          result,
          entries: await listWorkEntryIds(result.workspaceId),
        };
      };

      answer = (_scope, tabs): ReturnType<ImportTabsRoute> =>
        Promise.resolve({
          outcome: 'applied',
          importedChatIds: tabs.map((tab) => tab.id),
        });
      const saved = await importFolder(
        'tabs-saved',
        '01a16b49-4d4b-7460-aee8-869cae9908a1',
      );
      expect(saved.result).toMatchObject({
        status: 'imported',
        workspaceType: 'cowork',
        chatsSkipped: 0,
      });
      expect(saved.result.chatsImported + saved.result.chatsReadOnly).toBe(1);
      expect(sent).toHaveLength(1);
      const [scope, tabs, options] = sent[0] ?? [];
      expect(scope).toEqual({
        projectId: saved.result.workspaceId,
        worktreeId: saved.entries[0],
      });
      expect(saved.entries).toHaveLength(1);
      expect(tabs).toHaveLength(1);
      // No activation is sent: the daemon activates the first imported chat
      // in a scope with none, so the request never depends on this run.
      expect(options).not.toHaveProperty('activeTabId');
      expect(typeof options?.idempotencyKey).toBe('string');

      sent.length = 0;
      answer = (): ReturnType<ImportTabsRoute> =>
        Promise.reject(
          new CanopyOperationError({
            kind: 'already_exists',
            message: 'The chat scope already holds a chat the operation names.',
            retry: { kind: 'never' },
          }),
        );
      const refused = await importFolder(
        'tabs-refused',
        '01a16b49-4d4b-7460-aee8-869cae9908a2',
      );
      expect(sent).toHaveLength(1);
      expect(refused.result).toMatchObject({
        status: 'imported',
        chatsImported: 0,
        chatsReadOnly: 0,
        chatsSkipped: 1,
      });
      expect(refused.result.message).toContain('Chats could not be saved');
      // Nothing landed, so the Work Entry made for the chats is undone.
      expect(refused.entries).toEqual([]);

      sent.length = 0;
      answer = (): ReturnType<ImportTabsRoute> =>
        Promise.reject(new CanopyOutcomeUnknownError());
      const unknown = await importFolder(
        'tabs-unknown',
        '01a16b49-4d4b-7460-aee8-869cae9908a3',
      );
      expect(sent).toHaveLength(1);
      expect(unknown.result).toMatchObject({
        chatsImported: 0,
        chatsSkipped: 1,
      });
      // The chats may have landed, so their destination stays.
      expect(unknown.entries).toHaveLength(1);
      // A Retry lands in that destination with the same tab ids under the
      // same key, so the daemon replays the first write instead of adding a
      // second copy.
      const [lostScope, lostTabs, lostOptions] = sent[0] ?? [];
      sent.length = 0;
      answer = (_scope, tabs): ReturnType<ImportTabsRoute> =>
        Promise.resolve({
          outcome: 'applied',
          importedChatIds: tabs.map((tab) => tab.id),
        });
      const retried = await importFolder(
        'tabs-unknown',
        '01a16b49-4d4b-7460-aee8-869cae9908a3',
        true,
      );
      expect(retried.result.chatsImported + retried.result.chatsReadOnly).toBe(
        1,
      );
      expect(sent).toHaveLength(1);
      // The whole request, activation included, so the daemon's
      // request-bound replay answers it rather than refusing it.
      expect(sent[0]).toEqual([lostScope, lostTabs, lostOptions]);

      // A lost reply after a commit, then the transcript grew: the Retry's
      // request differs (new key), the daemon refuses the ids it holds, and
      // the import counts them as landed instead of failing forever.
      const held = new Set<string>();
      sent.length = 0;
      answer = (_scope, tabs): ReturnType<ImportTabsRoute> => {
        for (const tab of tabs) held.add(tab.id);
        return Promise.reject(new CanopyOutcomeUnknownError());
      };
      const grown = await importFolder(
        'tabs-grown',
        '01a16b49-4d4b-7460-aee8-869cae9908a5',
      );
      expect(grown.result).toMatchObject({ chatsImported: 0, chatsSkipped: 1 });
      const grownRollout = readdirSync(
        join(codexHome, 'sessions', '2026', '11', '03'),
      ).find((name) => name.includes('869cae9908a5'));
      const grownFile = join(
        codexHome,
        'sessions',
        '2026',
        '11',
        '03',
        grownRollout ?? '',
      );
      writeFileSync(
        grownFile,
        `${readFileSync(grownFile, 'utf8')}${JSON.stringify({
          timestamp: '2026-11-03T10:00:02.000Z',
          type: 'response_item',
          payload: {
            type: 'message',
            role: 'user',
            content: [{ type: 'input_text', text: 'And the notes' }],
          },
        })}\n`,
      );
      const [grownScope, grownTabs, grownOptions] = sent[0] ?? [];
      sent.length = 0;
      answer = (_scope, tabs): ReturnType<ImportTabsRoute> => {
        const clash = tabs.filter((tab) => held.has(tab.id));
        if (clash.length > 0)
          return Promise.reject(
            new CanopyOperationError({
              kind: 'already_exists',
              message:
                'The chat scope already holds a chat the operation names.',
              details: {
                reason: 'chat_exists',
                chatIds: clash.map((tab) => tab.id),
              },
              retry: { kind: 'never' },
            }),
          );
        return Promise.resolve({
          outcome: 'applied',
          importedChatIds: tabs.map((tab) => tab.id),
        });
      };
      const settled = await importFolder(
        'tabs-grown',
        '01a16b49-4d4b-7460-aee8-869cae9908a5',
        true,
      );
      expect(settled.result.chatsImported + settled.result.chatsReadOnly).toBe(
        1,
      );
      expect(settled.result.chatsSkipped).toBe(0);
      expect(sent).toHaveLength(1);
      const [settledScope, settledTabs, settledOptions] = sent[0] ?? [];
      expect(settledScope).toEqual(grownScope);
      expect(settledTabs?.map((tab) => tab.id)).toEqual(
        grownTabs?.map((tab) => tab.id),
      );
      expect(settledOptions?.idempotencyKey).not.toBe(
        grownOptions?.idempotencyKey,
      );
    } finally {
      routed.mockRestore();
      admitted.mockRestore();
      if (savedCodexHome === undefined) delete process.env.CODEX_HOME;
      else process.env.CODEX_HOME = savedCodexHome;
      rmSync(fixture, { recursive: true, force: true });
    }
  });

  test("keeps an already-tracked project's pending destination after an unknown outcome, so a Retry lands in it again", async () => {
    const fixture = realpathSync(
      mkdtempSync(join(homedir(), '.canopy-create-capture-')),
    );
    const savedCodexHome = process.env.CODEX_HOME;
    const constructionGate =
      await import('../services/chat-state-construction-gate');
    const scopeRoute =
      await import('../canopy-runtime/daemon-chat-scope-import-tabs-route');
    const ledger = await import('../external-projects/ledger');
    const { CanopyOutcomeUnknownError } =
      await import('@canopy/core-client/outcome');
    const sent: Parameters<ImportTabsRoute>[] = [];
    let answer: ImportTabsRoute = () =>
      Promise.reject(new Error('no answer set'));
    const admitted = jest
      .spyOn(constructionGate, 'isChatStateConstructionAdmitted')
      .mockReturnValue(false);
    const routed = jest
      .spyOn(scopeRoute, 'createChatScopeImportTabsRoute')
      .mockImplementation(() => ({
        importTabs: (
          ...args: Parameters<ImportTabsRoute>
        ): ReturnType<ImportTabsRoute> => {
          sent.push(args);
          return answer(...args);
        },
      }));
    try {
      const codexHome = join(fixture, 'codex');
      process.env.CODEX_HOME = codexHome;
      const folder = join(fixture, 'tracked-notes');
      mkdirSync(folder);
      const file = writeRollout(
        codexHome,
        '01a16b49-4d4b-7460-aee8-869cae9908a4',
        folder,
      );
      const payload = {
        type: 'message',
        role: 'user',
        content: [{ type: 'input_text', text: 'Plan the release' }],
      };
      writeFileSync(
        file,
        `${readFileSync(file, 'utf8')}${JSON.stringify({ timestamp: '2026-11-03T10:00:01.000Z', type: 'response_item', payload })}\n`,
      );
      const run = async (
        importChats: boolean,
      ): Promise<
        Awaited<ReturnType<typeof importExternalProjects>>['results'][number]
      > => {
        const scan = await discoverExternalProjects({ providers: ['codex'] });
        const candidate = scan.candidates.find((c) => c.rootPath === folder);
        const { results } = await importExternalProjects({
          scanId: scan.scanId,
          selections: [{ candidateId: candidate?.id ?? folder, importChats }],
        });
        const [result] = results;
        if (!result?.workspaceId) throw new Error('Expected a workspace');
        return result;
      };
      // Tracked without a ledger entry: registered, then forgotten by the
      // ledger, as a project the user added by hand.
      const registered = await run(false);
      await ledger.removeExternalProjectImport(registered.candidateId);
      const workspaceId = registered.workspaceId ?? '';

      answer = (): ReturnType<ImportTabsRoute> =>
        Promise.reject(new CanopyOutcomeUnknownError());
      const lost = await run(true);
      expect(lost).toMatchObject({ chatsImported: 0, chatsSkipped: 1 });
      expect(sent).toHaveLength(1);
      const [lostScope] = sent[0] ?? [];
      // The provisional entry stays and still names the pending destination.
      expect(
        (await ledger.readExternalProjectImportLedger()).imports[
          registered.candidateId
        ]?.chatWorktreeId,
      ).toBe(lostScope?.worktreeId);
      await expect(listWorkEntryIds(workspaceId)).resolves.toEqual([
        lostScope?.worktreeId,
      ]);

      const first = sent[0];
      sent.length = 0;
      answer = (_scope, tabs): ReturnType<ImportTabsRoute> =>
        Promise.resolve({
          outcome: 'applied',
          importedChatIds: tabs.map((tab) => tab.id),
        });
      const retried = await run(true);
      expect(retried.chatsImported + retried.chatsReadOnly).toBe(1);
      // The same destination and the same request, never a second copy.
      expect(sent).toEqual([first]);
      await expect(listWorkEntryIds(workspaceId)).resolves.toEqual([
        lostScope?.worktreeId,
      ]);
    } finally {
      routed.mockRestore();
      admitted.mockRestore();
      if (savedCodexHome === undefined) delete process.env.CODEX_HOME;
      else process.env.CODEX_HOME = savedCodexHome;
      rmSync(fixture, { recursive: true, force: true });
    }
  });

  test('splits the tabs under the call caps, in order, and sets aside a tab over the byte cap', async () => {
    const { importTabBatches } = await import('../external-projects/import');
    const {
      CORE_CHAT_SCOPE_IMPORT_TABS_MAX_BYTES,
      CORE_CHAT_SCOPE_IMPORT_TABS_MAX_TABS,
    } = await import('@canopy/protocol/canopy-core');
    const tab = (
      id: string,
      title = id,
    ): { id: string; title: string; createdAt: string; messages: [] } => ({
      id,
      title,
      createdAt: '2026-12-18T00:00:00.000Z',
      messages: [],
    });
    const many = Array.from(
      { length: CORE_CHAT_SCOPE_IMPORT_TABS_MAX_TABS + 1 },
      (_, index) => tab(`t${index}`),
    );
    const byCount = importTabBatches(many);
    expect(byCount.batches.map((batch) => batch.length)).toEqual([
      CORE_CHAT_SCOPE_IMPORT_TABS_MAX_TABS,
      1,
    ]);
    expect(byCount.batches.flat()).toEqual(many);
    expect(byCount.oversized).toEqual([]);
    // Two tabs of a little over a third of the cap each fit one call, a
    // third does not; a two-byte character counts twice.
    const third = 'é'.repeat(
      Math.floor(CORE_CHAT_SCOPE_IMPORT_TABS_MAX_BYTES / 6) + 1,
    );
    const half = 'é'.repeat(CORE_CHAT_SCOPE_IMPORT_TABS_MAX_BYTES / 2);
    const bySize = importTabBatches([
      tab('a', third),
      tab('huge', half),
      tab('b', third),
      tab('c', third),
    ]);
    expect(bySize.batches.map((batch) => batch.map(({ id }) => id))).toEqual([
      ['a', 'b'],
      ['c'],
    ]);
    expect(bySize.oversized.map(({ id }) => id)).toEqual(['huge']);
  });
});
