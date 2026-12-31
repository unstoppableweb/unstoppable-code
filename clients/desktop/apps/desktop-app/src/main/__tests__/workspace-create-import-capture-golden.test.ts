import type * as GitProvisioningFixture from './fixtures/git-provisioning';
jest.mock('../canopy-runtime/daemon-git-provisioning-route', () =>
  jest.requireActual<typeof GitProvisioningFixture>(
    './fixtures/git-provisioning',
  ),
);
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
  truncateSync,
  writeFileSync,
} from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import {
  CoreWorkspaceCreateParamsSchema,
  CoreWorkspaceDeleteParamsSchema,
  CoreWorkspaceImportParamsSchema,
  CORE_WORKSPACE_EXTERNAL_PROJECT_LEDGER_FULL_CODE,
  CORE_WORKSPACE_EXTERNAL_PROJECT_LEDGER_MAX_SESSIONS,
  type CanopyCallerDescriptor,
} from '@canopy/protocol/canopy-core';
import { readErrorClassification } from '@canopy/protocol/app-errors/classification';
import {
  IPC_CHANNELS,
  type ExternalProjectImportItemResult,
  type PersistedChatTab,
} from '@canopy/desktop-shared/types';
import { CanopyClientError, toCanopyClientError } from '@canopy/core-client';
import { markCanopyAnswer } from '@canopy/core-client/outcome';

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
import * as browserProfileLifecycle from '../browser/browser-profile-lifecycle';
import * as browserServiceRegistry from '../browser/browser-service-registry';
import type { PanelLayoutModePersistence } from '../ipc/panel-layout';
import { createWorkEntry, listWorkEntryIds } from '../lib/cowork-work-entries';
import * as destructiveRecovery from '../lib/w5-destructive-recovery';
import {
  getWorkspaceWorkEntriesFilePath,
  getWorktreeDataDir,
} from '../lib/paths';
import { discoverExternalProjects } from '../external-projects/discovery';
import { importExternalProjects } from '../external-projects/import';
import { MAX_IMPORT_TRANSCRIPT_BYTES } from '../external-projects/chat-projection';
import { resolveWorktreeCwd } from '../lib/resolve-worktree';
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
import type { DiscoveredSession } from '../external-projects/types';
import * as presenceAccess from '../canopy-runtime/electron-daemon-external-provider-presence-access';
import { createDaemonExternalProviderPresenceModule } from '../../../../core-daemon/src/external-provider-presence';
import { desktopSharedWorkspaceConfigNormalizer } from '../../../../core-daemon/src/canopy-json-source';
import { closeChatSearchService } from '../chat-search/service';
import {
  disposeElectronDaemonConnections,
  getElectronDaemonConnections,
} from '../canopy-runtime/electron-daemon-access';
import * as electronDaemonAccess from '../canopy-runtime/electron-daemon-access';
import * as electronDaemonHealth from '../canopy-runtime/electron-daemon-health';
import {
  createCoreExternalProjectLedgerModule,
  createExternalProjectLedgerStore,
} from '@canopy/core-runtime/node/external-projects/ledger-store';
import { DESKTOP_DISPATCH_TAG_PRINCIPAL } from '@canopy/core-runtime/runtime/dispatch-tag-scope';
import {
  markExternalProjectScan,
  readExternalProjectImportLedger,
  recordExternalProjectChatDestination,
  recordExternalProjectImport,
  recordExternalProjectSessionImports,
  removeExternalProjectImport,
} from '../external-projects/ledger';
import { upsertPersistedChatTabs } from '../lib/chat-tab-dispatch-utils';
import { readChatTabsFile } from '../lib/chat-tabs-reader';
import { getChatStateService } from '../services/chat-state-service';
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
let ledgerContextSpy: jest.SpyInstance | undefined;
let ledgerConnectionsSpy: jest.SpyInstance | undefined;
let ledgerHealthSpy: jest.SpyInstance | undefined;
let ledgerModule: ReturnType<typeof createCoreExternalProjectLedgerModule>;
/** Runs before each routed ledger query; may rewrite its params. */
let ledgerQueryHook: ((params: unknown) => Promise<unknown>) | undefined;
/** Runs before each routed ledger write; a rejection stands for its failure. */
let ledgerInstructionHook: ((params: unknown) => Promise<void>) | undefined;

function installDaemonLedgerSpy(): {
  readonly calls: {
    kind: 'query' | 'instruction';
    name: string;
    params: unknown;
    caller: CanopyCallerDescriptor;
  }[];
} {
  const calls: {
    kind: 'query' | 'instruction';
    name: string;
    params: unknown;
    caller: CanopyCallerDescriptor;
  }[] = [];
  ledgerModule = createCoreExternalProjectLedgerModule(
    createExternalProjectLedgerStore({
      dataRoot: dataDir,
      platform: hostPlatformOperatingSystem(),
    }),
  );
  const actualConnections = getElectronDaemonConnections();
  ledgerContextSpy?.mockRestore();
  ledgerConnectionsSpy?.mockRestore();
  ledgerHealthSpy?.mockRestore();
  // The spy stands in for a reachable core-daemon. Each test starts unlatched
  // as it would alone: an earlier test's real (absent) daemon latches the
  // shared health record, which would unroute every later ledger call.
  const actualHealth = electronDaemonHealth.getElectronDaemonHealth();
  ledgerHealthSpy = jest
    .spyOn(electronDaemonHealth, 'getElectronDaemonHealth')
    .mockReturnValue({ ...actualHealth, isLatched: () => false });
  ledgerContextSpy = jest
    .spyOn(electronDaemonAccess, 'getElectronDaemonFilesContext')
    .mockImplementation(() =>
      Promise.resolve({
        authorityId: 'local-desktop',
        canonicalDataRoot: dataDir,
        endpointPath: join(dataDir, 'daemon.sock'),
        pid: process.pid,
        tokenRef: join(dataDir, 'daemon.token'),
        startedAt: new Date().toISOString(),
      }),
    );
  ledgerConnectionsSpy = jest
    .spyOn(electronDaemonAccess, 'getElectronDaemonConnections')
    .mockImplementation(
      () =>
        ({
          ...actualConnections,
          get: async (
            reqCaller: CanopyCallerDescriptor,
            signal: AbortSignal,
          ): Promise<unknown> => {
            if (
              reqCaller.clientInstanceId !==
              'electron-main:external-project-ledger'
            )
              return actualConnections.get(reqCaller, signal);
            return {
              client: {
                manifest: {
                  has: (_kind: string, name: string): boolean =>
                    name === 'core.workspace.externalProjectLedger.read' ||
                    name === 'core.workspace.externalProjectLedger.import' ||
                    name === 'core.workspace.externalProjectLedger.mutate',
                },
                query: (
                  name: string,
                  params: unknown,
                  opts?: {
                    signal?: AbortSignal;
                    metadata?: { deadlineAt?: string };
                  },
                ): Promise<unknown> => {
                  calls.push({
                    kind: 'query',
                    name,
                    params,
                    caller: reqCaller,
                  });
                  return (
                    ledgerQueryHook?.(params) ?? Promise.resolve(params)
                  ).then((p) =>
                    ledgerModule.handlers.queries[name](p, {
                      caller: {
                        ...reqCaller,
                        dispatchTagPrincipal: DESKTOP_DISPATCH_TAG_PRINCIPAL,
                      },
                      signal: opts?.signal ?? new AbortController().signal,
                      metadata: opts?.metadata ?? {},
                    } as unknown as CanopyHandlerContext),
                  );
                },
                instruction: (
                  name: string,
                  params: unknown,
                  opts?: {
                    signal?: AbortSignal;
                    metadata?: { deadlineAt?: string };
                  },
                ): Promise<unknown> => {
                  calls.push({
                    kind: 'instruction',
                    name,
                    params,
                    caller: reqCaller,
                  });
                  return (
                    ledgerInstructionHook?.(params) ?? Promise.resolve()
                  ).then(() =>
                    Promise.resolve()
                      .then(() =>
                        ledgerModule.handlers.instructions[name](params, {
                          caller: {
                            ...reqCaller,
                            dispatchTagPrincipal:
                              DESKTOP_DISPATCH_TAG_PRINCIPAL,
                          },
                          signal: opts?.signal ?? new AbortController().signal,
                          metadata: opts?.metadata ?? {},
                        } as unknown as CanopyHandlerContext),
                      )
                      // The real client marks an error reply as the
                      // daemon's answer; a hook failure stays unmarked.
                      .catch((e: unknown) => {
                        throw markCanopyAnswer(toCanopyClientError(e));
                      }),
                  );
                },
              },
            };
          },
        }) as unknown as ReturnType<typeof getElectronDaemonConnections>,
    );
  return { calls };
}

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
  installDaemonLedgerSpy();
});

// CAN-9252: the window's archive lock reaches its owner through
// `core.archive.container.update`, as restore does (W7b-2a). The IPC answer,
// the manifest bytes and main's effects stay what the direct call gives.
describe('archived container lock through core.archive.container.update and core.archive.container.setLocked (CAN-9252)', () => {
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

test('temporary selection skips live and journaled cloud project IDs and never falls back to a local create', async () => {
  const service = await import('../lib/workspace-service');
  const route = await import('../lib/daemon-worktree-settings-route');
  const name = 'Cloud hold selection';
  const live = await service.holdAvailableWorkspaceId(name);
  const journal = service.registerWorkspaceIdentityHolder(() =>
    Promise.resolve([live.workspaceId + '-2']),
  );
  const instruction = jest.fn().mockRejectedValue(new Error('lost answer'));
  const unregister = route.registerDaemonWorktreeSettingsRoute(
    route.createDaemonWorktreeSettingsRoute({
      platform: 'win32',
      session: () =>
        Promise.resolve({
          instruction,
          signal: new AbortController().signal,
          manifest: { has: (): boolean => true },
        }),
      unreachableReason: () => null,
      readWorktreeRevision: () => Promise.resolve(null),
    }),
  );
  try {
    const repos = [{ name, path: dir }];
    const before = indexIds();
    await expect(
      ipc(IPC_CHANNELS.workspaceCreateTemporaryFromRepos, { repos }),
    ).rejects.toBeDefined();
    expect(instruction).toHaveBeenCalledTimes(1);
    expect(instruction.mock.calls[0]).toMatchObject([
      'core.workspace.create',
      {
        name,
        temporary: true,
        source: { kind: 'local_repository', workspaceKind: 'multi_repo' },
      },
      {
        metadata: {
          temporaryRepositorySelection: {
            proposedId: live.workspaceId + '-3',
            repos,
          },
        },
      },
    ]);
    expect(indexIds()).toEqual(before);
  } finally {
    unregister();
    live.release();
    journal();
  }
});

test('the ad hoc join IPC uses core.workspace.adhocMultiRepoJoinOptions.list even when there are no local candidates', async () => {
  const access =
    await import('../canopy-runtime/electron-daemon-adhoc-join-access');
  const options = [
    {
      id: 'saved',
      name: 'Saved',
      color: 'blue',
      isMultiRepo: true,
      repoCount: 2,
      temporary: false,
    },
  ];
  const query = jest
    .spyOn(access, 'queryDaemonAdhocMultiRepoJoinOptions')
    .mockResolvedValue({ options });
  try {
    await expect(
      ipc(IPC_CHANNELS.workspaceListAdhocMultiRepoJoinOptions, {
        sourceWorkspaceId: 'source',
      }),
    ).resolves.toEqual({ options });
    expect(query).toHaveBeenCalledWith('source');
    query.mockRejectedValueOnce(new Error('offline'));
    await expect(
      ipc(IPC_CHANNELS.workspaceListAdhocMultiRepoJoinOptions, {
        sourceWorkspaceId: 'source',
      }),
    ).rejects.toThrow('offline');
  } finally {
    query.mockRestore();
  }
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

test('external import refuses an unanswered selection before registration and sends only scan facts through the import instruction', async () => {
  const { calls } = installDaemonLedgerSpy();
  registerExternalProjectHandlers();
  const folder = realpathSync(
    mkdtempSync(join(homedir(), '.canopy-import-route-')),
  );
  try {
    const scan = await discoverExternalProjects({
      providers: [],
      customRoots: [folder],
    });
    const candidate = scan.candidates.find((item) => item.rootPath === folder);
    if (!candidate) throw new Error('Missing selected project');
    const request = {
      scanId: scan.scanId,
      selections: [{ candidateId: candidate.id, importChats: false }],
    };
    const before = indexIds();
    ledgerInstructionHook = (): Promise<never> =>
      Promise.reject(new Error('Disconnected'));
    await expect(
      ipc(IPC_CHANNELS.externalProjectsImport, request),
    ).resolves.toMatchObject({
      results: [{ status: 'failed', retryable: true }],
    });
    expect(indexIds()).toEqual(before);
    ledgerInstructionHook = undefined;
    await expect(
      ipc(IPC_CHANNELS.externalProjectsImport, request),
    ).resolves.toMatchObject({
      results: [{ status: 'imported', workspaceType: 'cowork' }],
    });
    const steps = calls.filter(
      (entry) => entry.name === 'core.workspace.externalProjectLedger.import',
    );
    expect(steps.map(({ params }) => params)).toMatchObject([
      { action: { kind: 'select', candidateId: candidate.id } },
      { action: { kind: 'select', candidateId: candidate.id } },
      { action: { kind: 'recordImport', workspaceType: 'cowork' } },
    ]);
    expect(JSON.stringify(steps)).not.toContain(folder);
  } finally {
    ledgerInstructionHook = undefined;
    rmSync(folder, { recursive: true, force: true });
  }
});

// Chosen folders live outside the OS-temp roots discovery excludes.
test('external import registers a Git folder without a manifest and a plain folder as Cowork, keeps the new worktree and rolls back the empty Work Entry', async () => {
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
    // A single-repo rollback keeps its worktree and branch: the checkout may
    // already hold the user's edits, so no worktree removal runs.
    const worktrees = join(dataDir, 'workspaces', gitId, 'worktrees.json');
    expect(JSON.parse(readFileSync(worktrees, 'utf8'))).toMatchObject({
      worktrees: [expect.anything()],
    });
    expect(
      git(repo, 'branch', '--format=%(refname:short)').split('\n'),
    ).toHaveLength(2);
    expect(results[0].message).toContain('worktree was kept');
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

test('CAN-9912 L6: external project ledger routes writes and reads to core-daemon, surfaces refusals, and never writes in main', async () => {
  const { calls } = installDaemonLedgerSpy();
  const ledgerFile = join(dataDir, 'external-project-imports.json');
  rmSync(ledgerFile, { force: true });
  registerExternalProjectHandlers();

  // IPC acknowledge-invite routes through core.workspace.externalProjectLedger.mutate,
  // and read-invite reads the retired ledger via core.workspace.externalProjectLedger.read.
  await ipc(IPC_CHANNELS.externalProjectsAcknowledgeInvite);
  expect(calls.at(-1)).toMatchObject({
    kind: 'instruction',
    name: 'core.workspace.externalProjectLedger.mutate',
    params: { action: { kind: 'acknowledgeInvite' } },
    caller: {
      clientInstanceId: 'electron-main:external-project-ledger',
      grants: ['core.workspace.externalProjectLedger.host'],
    },
  });
  await expect(ipc(IPC_CHANNELS.externalProjectsReadInvite)).resolves.toEqual({
    show: false,
    providerStoresPresent: false,
  });
  expect(calls.at(-1)).toMatchObject({
    kind: 'query',
    name: 'core.workspace.externalProjectLedger.read',
    caller: {
      clientInstanceId: 'electron-main:external-project-ledger',
      grants: ['core.workspace.externalProjectLedger.host'],
    },
  });
  const persisted: unknown = JSON.parse(readFileSync(ledgerFile, 'utf8'));
  expect(persisted).toMatchObject({ version: 1 });
  expect(
    isRecord(persisted) && typeof persisted.inviteShownAt === 'string',
  ).toBe(true);

  // Scan mark + import lifecycle route to core-daemon.
  await markExternalProjectScan('2026-12-17T03:00:00.000Z');
  await recordExternalProjectImport({
    candidateId: 'c1',
    workspaceId: 'constructor',
    rootPath: '/tmp/c1',
    providers: ['claude'],
    importedAt: '2026-12-17T03:05:00.000Z',
  });
  expect(calls.at(-1)).toMatchObject({
    kind: 'instruction',
    name: 'core.workspace.externalProjectLedger.mutate',
    params: {
      action: {
        kind: 'recordImport',
        candidateId: 'c1',
        workspaceId: 'constructor',
        providers: ['claude'],
      },
    },
  });
  expect(JSON.stringify(calls.at(-1)?.params)).not.toContain('/tmp/c1');
  await recordExternalProjectChatDestination({
    candidateId: 'c1',
    worktreeId: 'wt1',
  });
  await recordExternalProjectSessionImports({
    candidateId: 'c1',
    sessions: [{ sessionId: 's1', chatId: 'ch1', worktreeId: 'wt1' }],
    importedAt: '2026-12-17T03:06:00.000Z',
  });
  await recordExternalProjectImport({
    candidateId: 'c2',
    workspaceId: 'w2',
    rootPath: '/tmp/c2',
    providers: ['codex'],
  });
  await removeExternalProjectImport('c2');
  // Chats recorded on a missing entry surface not_found, never a silent drop.
  await expect(
    recordExternalProjectSessionImports({
      candidateId: 'c2',
      sessions: [{ sessionId: 's9', chatId: 'ch9', worktreeId: 'wt1' }],
    }),
  ).rejects.toMatchObject({ payload: { kind: 'not_found' } });
  const UNKNOWN_CODE = 'core.workspace.externalProjectLedger.outcomeUnknown';
  // A write that fails after it went out without a daemon error reply may
  // have committed, a typed transport close included; an error the daemon
  // answered (the client's reply-origin marker) keeps its own shape.
  const lost = new CanopyClientError({
    kind: 'unavailable',
    message: 'Connection closed.',
    retry: { kind: 'never' },
  });
  const unknown = {
    kind: 'unavailable',
    code: UNKNOWN_CODE,
    details: { outcomeUnknown: true },
  } as const;
  for (const [failure, expected] of [
    [
      new CanopyClientError({
        kind: 'resource_exhausted',
        message: 'Frame too large; connection closed.',
        retry: { kind: 'never' },
      }),
      unknown,
    ],
    [
      new CanopyClientError({
        kind: 'deadline_exceeded',
        message: 'Client deadline passed.',
        retry: { kind: 'never' },
      }),
      unknown,
    ],
    [
      markCanopyAnswer(
        new CanopyClientError({
          kind: 'internal',
          message: 'Store defect.',
          retry: { kind: 'never' },
        }),
      ),
      { kind: 'internal', message: 'Store defect.' },
    ],
    [
      lost,
      {
        kind: 'unavailable',
        code: UNKNOWN_CODE,
        details: { outcomeUnknown: true },
      },
    ],
    [
      new Error('socket hang up'),
      {
        kind: 'unavailable',
        code: UNKNOWN_CODE,
        details: { outcomeUnknown: true },
      },
    ],
    // The daemon's dispatcher answers a deadline or a cancellation on its
    // own, which can race a ledger replacement the store already started:
    // the write may have been applied.
    [
      markCanopyAnswer(
        new CanopyClientError({
          kind: 'deadline_exceeded',
          message: 'Deadline passed.',
          retry: { kind: 'never' },
        }),
      ),
      {
        kind: 'deadline_exceeded',
        code: UNKNOWN_CODE,
        details: { outcomeUnknown: true },
      },
    ],
    [
      markCanopyAnswer(
        new CanopyClientError({
          kind: 'cancelled',
          message: 'Cancelled.',
          retry: { kind: 'never' },
        }),
      ),
      {
        kind: 'cancelled',
        code: UNKNOWN_CODE,
        details: { outcomeUnknown: true },
      },
    ],
  ] as const) {
    ledgerInstructionHook = (): Promise<never> => Promise.reject(failure);
    try {
      const error: unknown = await markExternalProjectScan().catch(
        (e: unknown) => e,
      );
      expect(error).toMatchObject({ payload: expected });
      expect(
        JSON.parse(
          toIpcRejection(IPC_CHANNELS.externalProjectsAcknowledgeInvite, error)
            .message,
        ),
      ).toMatchObject({
        operationFailure: { status: expected.kind },
      });
    } finally {
      ledgerInstructionHook = undefined;
    }
  }
  const snapshot = await readExternalProjectImportLedger();
  expect(snapshot.lastScanAt).toBe('2026-12-17T03:00:00.000Z');
  expect(snapshot.imports.c1?.workspaceId).toBe('constructor');
  expect('rootPath' in (snapshot.imports.c1 ?? {})).toBe(false);
  expect(snapshot.imports.c1?.chatWorktreeId).toBe('wt1');
  expect(snapshot.imports.c1?.sessions.s1?.chatId).toBe('ch1');
  expect(snapshot.imports.c2).toBeUndefined();

  // A mutation between pages makes the cursor stale; the reader restarts
  // from page one and returns the newer ledger.
  let hooked = 0;
  ledgerQueryHook = async (params): Promise<unknown> => {
    if (++hooked !== 1) return params;
    await markExternalProjectScan('2026-12-17T03:30:00.000Z');
    return {
      cursor: { generation: 'stale', importOffset: 0, sessionOffset: 0 },
    };
  };
  try {
    const restarted = await readExternalProjectImportLedger();
    expect(restarted.lastScanAt).toBe('2026-12-17T03:30:00.000Z');
    expect(restarted.imports.c1?.sessions.s1?.chatId).toBe('ch1');
    expect(hooked).toBe(2);
  } finally {
    ledgerQueryHook = undefined;
  }

  // Malformed file refusal from core-daemon surfaces as error and is not overwritten.
  const corrupt = '{broken-json';
  writeFileSync(ledgerFile, corrupt, 'utf8');
  await expect(
    ipc(IPC_CHANNELS.externalProjectsAcknowledgeInvite),
  ).rejects.toThrow();
  // Discovery cannot offer candidates without the ledger, so it fails too.
  const savedCodexHome = process.env.CODEX_HOME;
  process.env.CODEX_HOME = join(dir, 'no-codex-home');
  try {
    const refused: unknown = await ipc(IPC_CHANNELS.externalProjectsDiscover, {
      providers: ['codex'],
    }).catch((e: unknown) => e);
    // What the renderer and the Remote Control tunnel receive: the text plus
    // the operation status and retry advice.
    const wire: unknown = JSON.parse(
      toIpcRejection(IPC_CHANNELS.externalProjectsDiscover, refused).message,
    );
    expect(wire).toMatchObject({
      operationFailure: {
        status: 'unavailable',
        code: 'core.workspace.externalProjectLedger.corrupt',
        retry: { kind: 'never' },
      },
    });
    expect(JSON.stringify(wire)).toContain('Malformed JSON');
  } finally {
    if (savedCodexHome === undefined) delete process.env.CODEX_HOME;
    else process.env.CODEX_HOME = savedCodexHome;
  }
  expect(readFileSync(ledgerFile, 'utf8')).toBe(corrupt);

  // Latched daemon: refusal surfaces as error, zero calls sent, no main write.
  rmSync(ledgerFile, { force: true });
  const beforeLatch = calls.length;
  const unlatched = electronDaemonHealth.getElectronDaemonHealth();
  ledgerHealthSpy?.mockReturnValue({ ...unlatched, isLatched: () => true });
  try {
    const latched: unknown = await ipc(
      IPC_CHANNELS.externalProjectsAcknowledgeInvite,
    ).catch((e: unknown) => e);
    expect(String(latched)).toMatch(/not routed/i);
    expect(latched).toMatchObject({
      payload: { kind: 'unavailable', retry: { kind: 'never' } },
    });
    expect(calls.length).toBe(beforeLatch);
    expect(existsSync(ledgerFile)).toBe(false);
  } finally {
    ledgerHealthSpy?.mockReturnValue(unlatched);
  }

  // Other data root refuses without writing in main.
  ledgerContextSpy?.mockResolvedValueOnce({
    authorityId: 'local-desktop',
    canonicalDataRoot: join(dir, 'other-data'),
    endpointPath: join(dir, 'other.sock'),
    pid: process.pid,
    tokenRef: join(dir, 'other.token'),
    startedAt: new Date().toISOString(),
  });
  const otherRoot: unknown = await ipc(
    IPC_CHANNELS.externalProjectsAcknowledgeInvite,
  ).catch((e: unknown) => e);
  expect(String(otherRoot)).toMatch(/another data root/i);
  expect(otherRoot).toMatchObject({ payload: { kind: 'failed_precondition' } });
  expect(existsSync(ledgerFile)).toBe(false);

  // A refused import record or chat destination saves no chat, since the
  // next scan would offer it again; a retry then imports it exactly once.
  const fixture = realpathSync(
    mkdtempSync(join(homedir(), '.canopy-create-capture-')),
  );
  const savedHome = process.env.CODEX_HOME;
  const refuseWrite =
    (kind: string) =>
    (params: unknown): Promise<void> =>
      JSON.stringify(params).includes(`"kind":"${kind}"`)
        ? Promise.reject(
            new CanopyClientError({
              kind: 'not_found',
              code: 'core.workspace.externalProjectLedger.notFound',
              message: 'No import entry.',
              retry: { kind: 'never' },
            }),
          )
        : Promise.resolve();
  try {
    const folder = join(fixture, 'unrecorded-notes');
    mkdirSync(folder);
    process.env.CODEX_HOME = join(fixture, 'codex');
    const rollout = writeRollout(
      process.env.CODEX_HOME,
      '01a16b49-4d4b-7460-aee8-869cae209912',
      folder,
    );
    const payload = {
      type: 'message',
      role: 'user',
      content: [{ type: 'input_text', text: 'Plan the release' }],
    };
    writeFileSync(
      rollout,
      `${readFileSync(rollout, 'utf8')}${JSON.stringify({ timestamp: '2026-11-03T10:00:01.000Z', type: 'response_item', payload })}\n`,
    );
    const importOnce = async (): Promise<unknown> => {
      const scan = await discoverExternalProjects({ providers: ['codex'] });
      const found = scan.candidates.find((c) => c.rootPath === folder);
      const { results } = await importExternalProjects({
        scanId: scan.scanId,
        selections: [{ candidateId: found?.id ?? folder, importChats: true }],
      });
      return results;
    };
    for (const kind of ['recordImport', 'recordChatDestination']) {
      ledgerInstructionHook = refuseWrite(kind);
      try {
        const results = await importOnce();
        expect(results).toMatchObject([
          { chatsImported: 0, chatsSkipped: 1, retryable: true },
        ]);
        expect(JSON.stringify(results)).toContain('Chats were not imported');
      } finally {
        ledgerInstructionHook = undefined;
      }
    }
    await expect(importOnce()).resolves.toMatchObject([
      { status: 'imported', chatsImported: 1 },
    ]);
    await expect(importOnce()).resolves.toMatchObject([
      { chatsImported: 0, chatsSkipped: 0 },
    ]);
  } finally {
    if (savedHome === undefined) delete process.env.CODEX_HOME;
    else process.env.CODEX_HOME = savedHome;
    rmSync(fixture, { recursive: true, force: true });
  }

  // Main's ledger module no longer touches fs or resolves the ledger path.
  const ledgerSource = readFileSync(
    join(__dirname, '../external-projects/ledger.ts'),
    'utf8',
  );
  expect(ledgerSource).not.toMatch(/node:fs|getExternalProjectImportsFilePath/);
});

// CAN-9912 L6 extproj5: the chat destination is acknowledged only when the
// ledger names it, a rollback never purges a chat the user saved meanwhile,
// and the ledger's session cap is reserved before any chat is saved.
describe('external chat import destination and ledger room (CAN-9912 L6)', () => {
  let fixture = '';
  let savedHome: string | undefined;
  let store: ReturnType<typeof createExternalProjectLedgerStore>;
  let rollouts = 0;
  const addChat = (folder: string): void => {
    rollouts += 1;
    const id = `01a16b49-4d4b-7460-aee8-${String(rollouts).padStart(12, '0')}`;
    const file = writeRollout(process.env.CODEX_HOME ?? '', id, folder);
    const payload = {
      type: 'message',
      role: 'user',
      content: [{ type: 'input_text', text: `Chat ${rollouts}` }],
    };
    const line = {
      timestamp: '2026-11-03T10:00:01.000Z',
      type: 'response_item',
      payload,
    };
    writeFileSync(
      file,
      `${readFileSync(file, 'utf8')}${JSON.stringify(line)}\n`,
    );
  };
  const project = (name: string): string => {
    const folder = join(fixture, name);
    mkdirSync(folder);
    addChat(folder);
    return folder;
  };
  const importOnce = async (
    folder: string,
    importChats = true,
  ): Promise<{
    candidateId: string;
    result: ExternalProjectImportItemResult;
  }> => {
    const scan = await discoverExternalProjects({ providers: ['codex'] });
    const found = scan.candidates.find((c) => c.rootPath === folder);
    const candidateId = found?.id ?? folder;
    const { results } = await importExternalProjects({
      scanId: scan.scanId,
      selections: [{ candidateId, importChats }],
    });
    return { candidateId, result: results[0] };
  };
  beforeEach(() => {
    installDaemonLedgerSpy();
    fixture = realpathSync(
      mkdtempSync(join(homedir(), '.canopy-create-capture-')),
    );
    savedHome = process.env.CODEX_HOME;
    process.env.CODEX_HOME = join(fixture, 'codex');
    store = createExternalProjectLedgerStore({
      dataRoot: dataDir,
      platform: hostPlatformOperatingSystem(),
    });
  });
  afterEach(() => {
    ledgerInstructionHook = undefined;
    if (savedHome === undefined) delete process.env.CODEX_HOME;
    else process.env.CODEX_HOME = savedHome;
    rmSync(fixture, { recursive: true, force: true });
  });

  test('a no-op destination write that kept another destination saves no chat and undoes the new one', async () => {
    // Backward clock correction: the ledger keeps a later-stamped destination
    // the user removed, so the new destination's write is a no-op. That is no
    // acknowledgement: no chat is saved and the new destination is undone.
    const clock = project('clock-notes');
    const first = await importOnce(clock, false);
    expect(first.result).toMatchObject({ status: 'imported' });
    const workspaceId = first.result.workspaceId ?? '';
    await store.mutate({
      kind: 'recordChatDestination',
      candidateId: first.candidateId,
      worktreeId: 'removed-destination',
      at: '2999-01-01T00:00:00.000Z',
    });
    const entriesBefore = await listWorkEntryIds(workspaceId);
    const stale = await importOnce(clock);
    expect(stale.result).toMatchObject({
      chatsImported: 0,
      chatsSkipped: 1,
      retryable: true,
    });
    expect(stale.result.message).toContain(
      'another chat destination is recorded',
    );
    expect(await listWorkEntryIds(workspaceId)).toEqual(entriesBefore);
    expect(
      (await readExternalProjectImportLedger()).imports[first.candidateId]
        ?.chatWorktreeId,
    ).toBe('removed-destination');
  });

  test.each(['live', 'archived'] as const)(
    "a refused destination record keeps the user's %s chat in the new destination",
    async (state) => {
      // A chat the user saved (and maybe archived) in the new destination
      // while its record was pending survives the rollback a refused record
      // triggers.
      const busy = project(`busy-${state}-notes`);
      const userTab: PersistedChatTab = {
        id: `user-chat-${state}`,
        title: 'Mine',
        messages: [],
        createdAt: '2026-12-18T03:00:00.000Z',
      };
      let saved: { projectId: string; worktreeId: string } | undefined;
      ledgerInstructionHook = async (params): Promise<void> => {
        const action = isRecord(params) ? params.action : undefined;
        if (!isRecord(action) || action.kind !== 'recordChatDestination')
          return;
        const entry = (await readExternalProjectImportLedger()).imports[
          String(action.candidateId)
        ];
        saved = {
          projectId: entry?.workspaceId ?? '',
          worktreeId: String(action.worktreeId),
        };
        await upsertPersistedChatTabs({ ...saved, tabs: [userTab] });
        if (state === 'archived')
          await getChatStateService().archiveCompatibilityTab(saved, {
            tab: userTab,
            archivedAt: '2026-12-18T03:01:00.000Z',
            turnCount: 0,
          });
        throw new CanopyClientError({
          kind: 'unavailable',
          code: 'core.workspace.externalProjectLedger.unavailable',
          message: 'Ledger unavailable.',
          retry: { kind: 'never' },
        });
      };
      let kept: Awaited<ReturnType<typeof importOnce>>;
      try {
        kept = await importOnce(busy);
      } finally {
        ledgerInstructionHook = undefined;
      }
      expect(kept.result).toMatchObject({ chatsImported: 0, retryable: true });
      expect(kept.result.message).toContain('destination was kept');
      if (!saved) throw new Error('destination record was not attempted');
      expect(await listWorkEntryIds(saved.projectId)).toContain(
        saved.worktreeId,
      );
      const chats = getChatStateService();
      const [live, archived] = await Promise.all([
        chats.getCompatibilityTabs(saved),
        chats.getCompatibilityArchives(saved),
      ]);
      expect([
        ...live.tabs.map((tab) => tab.id),
        ...archived.archived.map((entry) => entry.tab.id),
      ]).toEqual([userTab.id]);
    },
  );

  test.each([
    ['renamed', { title: 'My notes' }],
    ['pinned', { pinned: true }],
    ['marked done', { status: 'done' }],
  ] as const)(
    'a refused destination record keeps a new Work Entry the user %s while it was pending, with its data',
    async (_label, patch) => {
      // The new Work Entry is in the sidebar while its record is pending. A
      // user change to it (no chat saved) is the user's: the rollback a
      // refused record triggers keeps the entry, the change, and its data.
      const named = project(`customized-${_label.replace(' ', '-')}-notes`);
      let saved: { projectId: string; worktreeId: string } | undefined;
      ledgerInstructionHook = async (params): Promise<void> => {
        const action = isRecord(params) ? params.action : undefined;
        if (!isRecord(action) || action.kind !== 'recordChatDestination')
          return;
        const entry = (await readExternalProjectImportLedger()).imports[
          String(action.candidateId)
        ];
        saved = {
          projectId: entry?.workspaceId ?? '',
          worktreeId: String(action.worktreeId),
        };
        expect(
          await coworkWorkEntries.updateWorkEntry(
            saved.projectId,
            saved.worktreeId,
            patch,
          ),
        ).toBe(true);
        throw new CanopyClientError({
          kind: 'unavailable',
          code: 'core.workspace.externalProjectLedger.unavailable',
          message: 'Ledger unavailable.',
          retry: { kind: 'never' },
        });
      };
      let kept: Awaited<ReturnType<typeof importOnce>>;
      try {
        kept = await importOnce(named);
      } finally {
        ledgerInstructionHook = undefined;
      }
      expect(kept.result).toMatchObject({ chatsImported: 0, retryable: true });
      expect(kept.result.message).toContain('destination was kept');
      if (!saved) throw new Error('destination record was not attempted');
      const row = (
        await coworkWorkEntries.readWorkEntriesFileStrict(saved.projectId)
      ).entries.find((entry) => entry.id === saved?.worktreeId);
      expect(row).toMatchObject({ hasUserChanges: true, ...patch });
    },
  );

  test('a user change that lands while the rollback is starting keeps the Work Entry and its data', async () => {
    // The pin lands after the browser retirement is prepared and before the
    // row is decided: the decision keeps the row, the prepared retirement is
    // aborted, and nothing of the entry's browser session or data is touched.
    const racing = project('racing-pin-notes');
    let saved: { projectId: string; worktreeId: string } | undefined;
    const realRemove = coworkWorkEntries.removeWorkEntryRow;
    let sidecar = '';
    // The browser service is reached only to dispose the entry's views and
    // downloads or to finish its retirement.
    const browser = jest
      .spyOn(browserServiceRegistry, 'getBrowserService')
      .mockReturnValue(null);
    const removal = jest
      .spyOn(coworkWorkEntries, 'removeWorkEntryRow')
      .mockImplementation(async (projectId, worktreeId, options) => {
        await coworkWorkEntries.updateWorkEntry(projectId, worktreeId, {
          pinned: true,
        });
        return realRemove(projectId, worktreeId, options);
      });
    ledgerInstructionHook = async (params): Promise<void> => {
      const action = isRecord(params) ? params.action : undefined;
      if (!isRecord(action) || action.kind !== 'recordChatDestination') return;
      const entry = (await readExternalProjectImportLedger()).imports[
        String(action.candidateId)
      ];
      saved = {
        projectId: entry?.workspaceId ?? '',
        worktreeId: String(action.worktreeId),
      };
      const dir = getWorktreeDataDir(saved.projectId, saved.worktreeId);
      mkdirSync(dir, { recursive: true });
      sidecar = join(dir, 'user-sidecar.json');
      writeFileSync(sidecar, '{"kept":true}\n');
      throw new CanopyClientError({
        kind: 'unavailable',
        code: 'core.workspace.externalProjectLedger.unavailable',
        message: 'Ledger unavailable.',
        retry: { kind: 'never' },
      });
    };
    let kept: Awaited<ReturnType<typeof importOnce>>;
    let attempts = 0;
    let browserReached = 0;
    try {
      kept = await importOnce(racing);
    } finally {
      attempts = removal.mock.calls.length;
      ledgerInstructionHook = undefined;
      browserReached = browser.mock.calls.length;
      removal.mockRestore();
      browser.mockRestore();
    }
    expect(attempts).toBe(1);
    expect(browserReached).toBe(0);
    expect(kept.result.message).toContain('destination was kept');
    if (!saved) throw new Error('destination record was not attempted');
    const row = (
      await coworkWorkEntries.readWorkEntriesFileStrict(saved.projectId)
    ).entries.find((entry) => entry.id === saved?.worktreeId);
    expect(row).toMatchObject({ hasUserChanges: true, pinned: true });
    expect(readFileSync(sidecar, 'utf8')).toBe('{"kept":true}\n');
  });

  test('a refused destination record still removes a new Work Entry nobody changed', async () => {
    const plain = project('untouched-notes');
    let saved: { projectId: string; worktreeId: string } | undefined;
    // The browser service is reached only to dispose the entry's views and
    // downloads or to finish its retirement.
    const browser = jest
      .spyOn(browserServiceRegistry, 'getBrowserService')
      .mockReturnValue(null);
    ledgerInstructionHook = async (params): Promise<void> => {
      const action = isRecord(params) ? params.action : undefined;
      if (!isRecord(action) || action.kind !== 'recordChatDestination') return;
      const entry = (await readExternalProjectImportLedger()).imports[
        String(action.candidateId)
      ];
      saved = {
        projectId: entry?.workspaceId ?? '',
        worktreeId: String(action.worktreeId),
      };
      throw new CanopyClientError({
        kind: 'unavailable',
        code: 'core.workspace.externalProjectLedger.unavailable',
        message: 'Ledger unavailable.',
        retry: { kind: 'never' },
      });
    };
    let undone: Awaited<ReturnType<typeof importOnce>>;
    let browserReached = 0;
    try {
      undone = await importOnce(plain);
    } finally {
      browserReached = browser.mock.calls.length;
      ledgerInstructionHook = undefined;
      browser.mockRestore();
    }
    // Removed: its browser views are disposed and its retirement finished
    // once the row is gone.
    expect(browserReached).toBeGreaterThan(0);
    expect(undone.result).toMatchObject({ chatsImported: 0, retryable: true });
    expect(undone.result.message).not.toContain('destination was kept');
    if (!saved) throw new Error('destination record was not attempted');
    expect(await listWorkEntryIds(saved.projectId)).not.toContain(
      saved.worktreeId,
    );
  });

  test('a Work Entry removal that fails is reported as kept, so the import does not claim it was undone', async () => {
    const stuck = project('stuck-notes');
    let saved: { projectId: string; worktreeId: string } | undefined;
    const removal = jest
      .spyOn(browserProfileLifecycle, 'withBrowserTaskOwnerRemoval')
      .mockRejectedValue(new Error('registry write failed'));
    ledgerInstructionHook = async (params): Promise<void> => {
      const action = isRecord(params) ? params.action : undefined;
      if (!isRecord(action) || action.kind !== 'recordChatDestination') return;
      const entry = (await readExternalProjectImportLedger()).imports[
        String(action.candidateId)
      ];
      saved = {
        projectId: entry?.workspaceId ?? '',
        worktreeId: String(action.worktreeId),
      };
      throw new CanopyClientError({
        kind: 'unavailable',
        code: 'core.workspace.externalProjectLedger.unavailable',
        message: 'Ledger unavailable.',
        retry: { kind: 'never' },
      });
    };
    let kept: Awaited<ReturnType<typeof importOnce>>;
    let attempts = 0;
    try {
      kept = await importOnce(stuck);
    } finally {
      attempts = removal.mock.calls.length;
      ledgerInstructionHook = undefined;
      removal.mockRestore();
    }
    expect(attempts).toBe(1);
    expect(kept.result).toMatchObject({ chatsImported: 0, retryable: true });
    expect(kept.result.message).toContain('destination was kept');
    if (!saved) throw new Error('destination record was not attempted');
    expect(await listWorkEntryIds(saved.projectId)).toContain(saved.worktreeId);
  });

  test('a layout change is marked on its Work Entry before it is written, and one for an entry a rollback already removed writes nothing', async () => {
    const { registerPanelLayoutHandlers } = await import('../ipc/panel-layout');
    const first = await importOnce(project('layout-notes'), false);
    const workspaceId = first.result.workspaceId ?? '';
    const order: string[] = [];
    const modePersistence: PanelLayoutModePersistence = {
      load: () => Promise.resolve(null),
      initialize: (_p, _w, mode) => Promise.resolve(mode),
      save: (_p, worktreeId) => {
        order.push(`save ${worktreeId}`);
        return Promise.resolve();
      },
    };
    const realUpdate = coworkWorkEntries.updateWorkEntry;
    const update = jest
      .spyOn(coworkWorkEntries, 'updateWorkEntry')
      .mockImplementation((projectId, entryId, patch) => {
        order.push(`mark ${entryId}`);
        return realUpdate(projectId, entryId, patch);
      });
    registerPanelLayoutHandlers(modePersistence);
    const saveMode = mockHandlers.get(IPC_CHANNELS.panelLayoutSaveMode);
    if (!saveMode) throw new Error('layout mode handler not registered');
    try {
      const { entry: kept } = await createWorkEntry(workspaceId, {
        id: 'layout-kept',
      });
      const { entry: gone } = await createWorkEntry(workspaceId, {
        id: 'layout-gone',
      });
      let goneKept = false;
      await coworkWorkEntries.removeWorkEntryRow(workspaceId, gone.id, {
        onlyIfUncustomized: true,
        onKept: (): void => {
          goneKept = true;
        },
      });
      expect(goneKept).toBe(false);
      await saveMode(
        {},
        { projectId: workspaceId, worktreeId: kept.id, mode: 'advanced' },
      );
      await saveMode(
        {},
        { projectId: workspaceId, worktreeId: gone.id, mode: 'advanced' },
      );
      expect(order).toEqual([
        `mark ${kept.id}`,
        `save ${kept.id}`,
        `mark ${gone.id}`,
      ]);
      const row = (
        await coworkWorkEntries.readWorkEntriesFileStrict(workspaceId)
      ).entries.find((entry) => entry.id === kept.id);
      expect(row).toMatchObject({ hasUserChanges: true });
      // A marked entry is never removed by a rollback.
      let keptFlag = false;
      await coworkWorkEntries.removeWorkEntryRow(workspaceId, kept.id, {
        onlyIfUncustomized: true,
        onKept: (): void => {
          keptFlag = true;
        },
      });
      expect(keptFlag).toBe(true);
    } finally {
      update.mockRestore();
    }
  });

  test('ledger room is reserved before any chat is saved', async () => {
    // Room for one more chat: one of two new chats is saved and recorded, the
    // other is turned away before saving, not offered as retryable.
    const full = project('full-notes');
    const seeded = await importOnce(full);
    expect(seeded.result).toMatchObject({ chatsImported: 1 });
    const fill = CORE_WORKSPACE_EXTERNAL_PROJECT_LEDGER_MAX_SESSIONS - 2;
    await store.mutate({
      kind: 'recordSessionImports',
      candidateId: seeded.candidateId,
      sessions: Array.from({ length: fill }, (_, i) => ({
        sessionId: `filler-${i}`,
        chatId: `filler-${i}`,
        worktreeId: 'filler',
      })),
    });
    addChat(full);
    addChat(full);
    const capped = await importOnce(full);
    expect(capped.result).toMatchObject({
      chatsImported: 1,
      chatsSkipped: 1,
      retryable: false,
    });
    expect(capped.result.message).toContain('import record is full');
    expect(capped.result.message).not.toContain('could not be saved');
    const recorded = (await readExternalProjectImportLedger()).imports[
      seeded.candidateId
    ];
    expect(Object.keys(recorded?.sessions ?? {})).toHaveLength(
      CORE_WORKSPACE_EXTERNAL_PROJECT_LEDGER_MAX_SESSIONS,
    );
    const destination = recorded?.chatWorktreeId ?? '';
    expect(
      (await readChatTabsFile(seeded.result.workspaceId ?? '', destination))
        .tabs,
    ).toHaveLength(2);
    // A full ledger saves nothing and creates no destination; the chat
    // turned away above is still pending beside the new one.
    addChat(full);
    const entries = await listWorkEntryIds(seeded.result.workspaceId ?? '');
    const refused = await importOnce(full);
    expect(refused.result).toMatchObject({
      chatsImported: 0,
      chatsSkipped: 2,
      retryable: false,
    });
    expect(await listWorkEntryIds(seeded.result.workspaceId ?? '')).toEqual(
      entries,
    );
    expect(
      (await readChatTabsFile(seeded.result.workspaceId ?? '', destination))
        .tabs,
    ).toHaveLength(2);
  });

  test('a batch the daemon finds past the ledger file limit saves no chat and creates no destination', async () => {
    const sized = project('sized-notes');
    const first = await importOnce(sized, false);
    const workspaceId = first.result.workspaceId ?? '';
    const entries = await listWorkEntryIds(workspaceId);
    let checked = 0;
    ledgerInstructionHook = (params): Promise<void> => {
      const action = isRecord(params) ? params.action : undefined;
      if (!isRecord(action) || action.dryRun !== true) return Promise.resolve();
      checked += 1;
      return Promise.reject(
        markCanopyAnswer(
          new CanopyClientError({
            kind: 'resource_exhausted',
            code: CORE_WORKSPACE_EXTERNAL_PROJECT_LEDGER_FULL_CODE,
            message: 'The import record is full.',
            retry: { kind: 'never' },
          }),
        ),
      );
    };
    let refused: Awaited<ReturnType<typeof importOnce>>;
    try {
      refused = await importOnce(sized);
    } finally {
      ledgerInstructionHook = undefined;
    }
    expect(checked).toBe(1);
    expect(refused.result).toMatchObject({
      chatsImported: 0,
      chatsSkipped: 1,
      retryable: false,
    });
    expect(refused.result.message).toContain('import record is full');
    expect(await listWorkEntryIds(workspaceId)).toEqual(entries);
  });
  test('a refused destination record keeps a new single-repo worktree and the uncommitted edit made in it', async () => {
    const repo = join(fixture, 'kept-app');
    mkdirSync(repo);
    git(repo, 'init', '-q', '-b', 'main');
    git(repo, 'commit', '--allow-empty', '-qm', 'initial');
    addChat(repo);
    let edited = '';
    ledgerInstructionHook = async (params): Promise<void> => {
      const action = isRecord(params) ? params.action : undefined;
      if (!isRecord(action) || action.kind !== 'recordChatDestination') return;
      const entry = (await readExternalProjectImportLedger()).imports[
        String(action.candidateId)
      ];
      // The user edits the new checkout while its record is pending.
      edited = join(
        resolveWorktreeCwd(entry?.workspaceId ?? '', String(action.worktreeId)),
        'draft.txt',
      );
      writeFileSync(edited, 'unsaved work\n');
      throw new CanopyClientError({
        kind: 'unavailable',
        code: 'core.workspace.externalProjectLedger.unavailable',
        message: 'Ledger unavailable.',
        retry: { kind: 'never' },
      });
    };
    let kept: Awaited<ReturnType<typeof importOnce>>;
    try {
      kept = await importOnce(repo);
    } finally {
      ledgerInstructionHook = undefined;
    }
    expect(kept.result).toMatchObject({
      workspaceType: 'single-repo',
      chatsImported: 0,
      retryable: true,
    });
    expect(kept.result.message).toContain('worktree was kept');
    expect(edited).not.toBe('');
    expect(readFileSync(edited, 'utf8')).toBe('unsaved work\n');
    const worktrees = join(
      dataDir,
      'workspaces',
      kept.result.workspaceId ?? '',
      'worktrees.json',
    );
    expect(JSON.parse(readFileSync(worktrees, 'utf8'))).toMatchObject({
      worktrees: [expect.anything()],
    });
  });

  test('daemon backpressure on the ledger check is retryable, not a full ledger', async () => {
    const busy = project('backpressure-notes');
    await importOnce(busy, false);
    ledgerInstructionHook = (params): Promise<void> => {
      const action = isRecord(params) ? params.action : undefined;
      if (!isRecord(action) || action.dryRun !== true) return Promise.resolve();
      // In-flight backpressure: resource_exhausted without the ledger's code.
      return Promise.reject(
        markCanopyAnswer(
          new CanopyClientError({
            kind: 'resource_exhausted',
            message: 'Too many requests in flight.',
            retry: { kind: 'same_request' },
          }),
        ),
      );
    };
    let pushed: Awaited<ReturnType<typeof importOnce>>;
    try {
      pushed = await importOnce(busy);
    } finally {
      ledgerInstructionHook = undefined;
    }
    expect(pushed.result).toMatchObject({
      chatsImported: 0,
      chatsSkipped: 1,
      retryable: true,
    });
    expect(pushed.result.message).toContain('could not be saved');
    expect(pushed.result.message).not.toContain('import record is full');
    // Once the daemon has room again, a Retry imports the chat.
    const retried = await importOnce(busy);
    expect(retried.result).toMatchObject({ chatsImported: 1 });
  });

  test('two projects importing at once check, save and record one at a time, so a ledger with room for one batch turns the other away before it saves', async () => {
    const roots = [project('queue-one-notes'), project('queue-two-notes')];
    const scan = await discoverExternalProjects({ providers: ['codex'] });
    const ids = roots.map(
      (root) => scan.candidates.find((c) => c.rootPath === root)?.id ?? root,
    );
    // Room for one more batch: once one project's chats are recorded, any
    // other project's batch (or its check) is full.
    const recorded = new Set<string>();
    let checks = 0;
    let secondCheck = (): void => undefined;
    const bothChecked = new Promise<void>((resolve) => {
      secondCheck = resolve;
    });
    ledgerInstructionHook = async (params): Promise<void> => {
      const action = isRecord(params) ? params.action : undefined;
      if (!isRecord(action) || action.kind !== 'recordSessionImports') return;
      const candidateId = String(action.candidateId);
      if (recorded.size > 0 && !recorded.has(candidateId))
        throw markCanopyAnswer(
          new CanopyClientError({
            kind: 'resource_exhausted',
            code: CORE_WORKSPACE_EXTERNAL_PROJECT_LEDGER_FULL_CODE,
            message: 'The import record is full.',
            retry: { kind: 'never' },
          }),
        );
      if (action.dryRun !== true) {
        recorded.add(candidateId);
        return;
      }
      checks += 1;
      // The first check waits for the other project's check, so both would
      // pass before either records, unless the checks run one at a time.
      if (checks === 1)
        await Promise.race([
          bothChecked,
          new Promise((resolve) => setTimeout(resolve, 2_000)),
        ]);
      else secondCheck();
    };
    let results: ExternalProjectImportItemResult[];
    try {
      results = (
        await Promise.all(
          ids.map((candidateId) =>
            importExternalProjects({
              scanId: scan.scanId,
              selections: [{ candidateId, importChats: true }],
            }),
          ),
        )
      ).map((response) => response.results[0]);
    } finally {
      ledgerInstructionHook = undefined;
    }
    expect(results.map((r) => r.chatsImported).sort()).toEqual([0, 1]);
    const refused = results.find((r) => r.chatsImported === 0);
    expect(refused).toMatchObject({ chatsSkipped: 1, retryable: false });
    expect(refused?.message).toContain('import record is full');
    for (const result of results)
      expect(result.message ?? '').not.toContain('could not be saved');
    const ledger = await readExternalProjectImportLedger();
    expect(
      Object.keys(ledger.imports[refused?.candidateId ?? '']?.sessions ?? {}),
    ).toEqual([]);
  });

  test('an oversized transcript takes no ledger room and is left out of the ledger check', async () => {
    const sized = project('oversized-room-notes');
    const seeded = await importOnce(sized, false);
    // Room for one more chat.
    await store.mutate({
      kind: 'recordSessionImports',
      candidateId: seeded.candidateId,
      sessions: Array.from(
        { length: CORE_WORKSPACE_EXTERNAL_PROJECT_LEDGER_MAX_SESSIONS - 1 },
        (_, i) => ({
          sessionId: `filler-${i}`,
          chatId: `filler-${i}`,
          worktreeId: 'filler',
        }),
      ),
    });
    // The newest chat is over the per-chat size cap.
    rollouts += 1;
    const huge = writeRollout(
      process.env.CODEX_HOME ?? '',
      `01a16b49-4d4b-7460-aee8-${String(rollouts).padStart(12, '0')}`,
      sized,
    );
    writeFileSync(
      huge,
      readFileSync(huge, 'utf8').replaceAll(
        '2026-11-03T10:00:00.000Z',
        '2026-11-09T10:00:00.000Z',
      ),
    );
    truncateSync(huge, MAX_IMPORT_TRANSCRIPT_BYTES + 1);
    const checked: unknown[] = [];
    ledgerInstructionHook = (params): Promise<void> => {
      const action = isRecord(params) ? params.action : undefined;
      if (isRecord(action) && action.dryRun === true)
        checked.push(action.sessions);
      return Promise.resolve();
    };
    let result: Awaited<ReturnType<typeof importOnce>>;
    try {
      result = await importOnce(sized);
    } finally {
      ledgerInstructionHook = undefined;
    }
    // The importable chat takes the last slot; the oversized one is skipped
    // as too large, never as full.
    expect(result.result).toMatchObject({
      chatsImported: 1,
      chatsSkipped: 1,
      retryable: false,
    });
    expect(result.result.message).toContain('import limit');
    expect(result.result.message).not.toContain('import record is full');
    expect(checked).toHaveLength(1);
    expect(checked[0]).toHaveLength(1);
  });
  test('a full project record with only oversized recent chats offers no Retry for the older chats left out', async () => {
    // The 200 newest chats are all over the per-chat cap, so the batch is
    // empty; the older chat beyond the 200 cannot be recorded either.
    const folder = join(fixture, 'oversized-full-notes');
    mkdirSync(folder);
    addChat(folder);
    for (let i = 0; i < 200; i += 1) {
      rollouts += 1;
      const huge = writeRollout(
        process.env.CODEX_HOME ?? '',
        `01a16b49-4d4b-7460-aee8-${String(rollouts).padStart(12, '0')}`,
        folder,
      );
      writeFileSync(
        huge,
        readFileSync(huge, 'utf8').replaceAll(
          '2026-11-03T10:00:00.000Z',
          '2026-11-09T10:00:00.000Z',
        ),
      );
      truncateSync(huge, MAX_IMPORT_TRANSCRIPT_BYTES + 1);
    }
    ledgerInstructionHook = (params): Promise<void> => {
      const action = isRecord(params) ? params.action : undefined;
      if (!isRecord(action) || action.kind !== 'recordImport')
        return Promise.resolve();
      return Promise.reject(
        markCanopyAnswer(
          new CanopyClientError({
            kind: 'resource_exhausted',
            code: CORE_WORKSPACE_EXTERNAL_PROJECT_LEDGER_FULL_CODE,
            message: 'The import record is full.',
            retry: { kind: 'never' },
          }),
        ),
      );
    };
    let refused: Awaited<ReturnType<typeof importOnce>>;
    try {
      refused = await importOnce(folder);
    } finally {
      ledgerInstructionHook = undefined;
    }
    expect(refused.result).toMatchObject({
      chatsImported: 0,
      chatsSkipped: 201,
      retryable: false,
    });
    expect(refused.result.message).toContain('import record is full');
    expect(refused.result.message).not.toContain('Import again to add');
  }, 60_000);

  test('a project record written while another import holds its ledger commit waits for that commit, so it cannot take the room the dry run found', async () => {
    const holder = project('commit-holder-notes');
    const latecomerRoot = project('commit-latecomer-notes');
    // Both candidates come from one scan taken first, so the latecomer's only
    // ledger write is its project record.
    const scan = await discoverExternalProjects({ providers: ['codex'] });
    const holderId =
      scan.candidates.find((c) => c.rootPath === holder)?.id ?? holder;
    const latecomerId =
      scan.candidates.find((c) => c.rootPath === latecomerRoot)?.id ??
      latecomerRoot;
    const order: string[] = [];
    let holderChecked = (): void => undefined;
    const checked = new Promise<void>((resolve) => {
      holderChecked = resolve;
    });
    let recordArrived = (): void => undefined;
    const arrived = new Promise<void>((resolve) => {
      recordArrived = resolve;
    });
    ledgerInstructionHook = async (params): Promise<void> => {
      const action = isRecord(params) ? params.action : undefined;
      if (!isRecord(action)) return;
      const candidateId =
        typeof action.candidateId === 'string' ? action.candidateId : '';
      if (action.kind === 'recordImport' && candidateId !== holderId) {
        order.push('other project record');
        recordArrived();
        return;
      }
      if (action.kind !== 'recordSessionImports') return;
      // The ledger has room for the holder's batch only while nothing else
      // grows it after the check.
      if (action.dryRun !== true) {
        if (order.includes('other project record'))
          throw markCanopyAnswer(
            new CanopyClientError({
              kind: 'resource_exhausted',
              code: CORE_WORKSPACE_EXTERNAL_PROJECT_LEDGER_FULL_CODE,
              message: 'The import record is full.',
              retry: { kind: 'never' },
            }),
          );
        order.push('holder receipts');
        return;
      }
      order.push('holder check');
      holderChecked();
      // Hold the commit until the latecomer has started its project record.
      // A record that bypassed the queue would reach the ledger here; one
      // that waits for the commit cannot, and the holder resumes.
      await recordStarted;
      await Promise.race([
        arrived,
        new Promise((resolve) => setTimeout(resolve, 250)),
      ]);
    };
    const ledgerModule = await import('../external-projects/ledger');
    const realRecord = ledgerModule.runExternalProjectImportStep;
    let startRecord = (): void => undefined;
    const recordStarted = new Promise<void>((resolve) => {
      startRecord = resolve;
    });
    const recordSpy = jest
      .spyOn(ledgerModule, 'runExternalProjectImportStep')
      .mockImplementation((args) => {
        if (args.kind === 'recordImport' && args.candidateId === latecomerId)
          startRecord();
        return realRecord(args);
      });
    let held: ExternalProjectImportItemResult | undefined;
    try {
      const holding = importExternalProjects({
        scanId: scan.scanId,
        selections: [{ candidateId: holderId, importChats: true }],
      });
      // Another project is imported (registration only) right after the
      // holder's check passed, from outside the holder's import.
      await checked;
      const latecomer = importExternalProjects({
        scanId: scan.scanId,
        selections: [{ candidateId: latecomerId, importChats: false }],
      });
      ({
        results: [held],
      } = await holding);
      await latecomer;
    } finally {
      ledgerInstructionHook = undefined;
      recordSpy.mockRestore();
    }
    expect(held).toMatchObject({ chatsImported: 1, chatsSkipped: 0 });
    expect(held?.message ?? '').not.toContain('could not be saved');
    expect(order).toEqual([
      'holder check',
      'holder receipts',
      'other project record',
    ]);
  });

  test('a full ledger is reported as full and the Work Entry kept when the daemon owns the chat scope', async () => {
    const constructionGate =
      await import('../services/chat-state-construction-gate');
    const owned = project('daemon-owned-notes');
    const first = await importOnce(owned, false);
    const workspaceId = first.result.workspaceId ?? '';
    const before = await listWorkEntryIds(workspaceId);
    const admitted = jest
      .spyOn(constructionGate, 'isChatStateConstructionAdmitted')
      .mockReturnValue(false);
    ledgerInstructionHook = (params): Promise<void> => {
      const action = isRecord(params) ? params.action : undefined;
      if (!isRecord(action) || action.dryRun !== true) return Promise.resolve();
      return Promise.reject(
        markCanopyAnswer(
          new CanopyClientError({
            kind: 'resource_exhausted',
            code: CORE_WORKSPACE_EXTERNAL_PROJECT_LEDGER_FULL_CODE,
            message: 'The import record is full.',
            retry: { kind: 'never' },
          }),
        ),
      );
    };
    let refused: Awaited<ReturnType<typeof importOnce>>;
    try {
      refused = await importOnce(owned);
    } finally {
      ledgerInstructionHook = undefined;
      admitted.mockRestore();
    }
    expect(refused.result).toMatchObject({
      chatsImported: 0,
      chatsSkipped: 1,
      retryable: false,
    });
    expect(refused.result.message).toContain('import record is full');
    expect(refused.result.message).toContain('destination was kept');
    const after = await listWorkEntryIds(workspaceId);
    expect(after).toHaveLength(before.length + 1);
  });
  test.each(['recordImport', 'recordChatDestination'] as const)(
    'a full ledger refusing the %s is reported as full, not offered as Retry',
    async (refusedKind) => {
      const filled = project(`full-${refusedKind}-notes`);
      ledgerInstructionHook = (params): Promise<void> => {
        const action = isRecord(params) ? params.action : undefined;
        if (!isRecord(action) || action.kind !== refusedKind)
          return Promise.resolve();
        return Promise.reject(
          markCanopyAnswer(
            new CanopyClientError({
              kind: 'resource_exhausted',
              code: CORE_WORKSPACE_EXTERNAL_PROJECT_LEDGER_FULL_CODE,
              message: 'The import record is full.',
              retry: { kind: 'never' },
            }),
          ),
        );
      };
      let refused: Awaited<ReturnType<typeof importOnce>>;
      try {
        refused = await importOnce(filled);
      } finally {
        ledgerInstructionHook = undefined;
      }
      expect(refused.result).toMatchObject({
        chatsImported: 0,
        chatsSkipped: 1,
        retryable: false,
      });
      expect(refused.result.message).toContain(
        "this project's import record is full",
      );
      expect(refused.result.message).not.toContain('Try again');
    },
  );

  test('receipts the daemon refused under backpressure before running them are resent, so saved chats are recorded', async () => {
    const pressed = project('receipt-backpressure-notes');
    let refusals = 0;
    ledgerInstructionHook = (params): Promise<void> => {
      const action = isRecord(params) ? params.action : undefined;
      if (
        !isRecord(action) ||
        action.kind !== 'recordSessionImports' ||
        action.dryRun === true ||
        refusals >= 2
      )
        return Promise.resolve();
      refusals += 1;
      return Promise.reject(
        markCanopyAnswer(
          new CanopyClientError({
            kind: 'resource_exhausted',
            message: 'Too many requests in flight.',
            retry: { kind: 'same_request' },
          }),
        ),
      );
    };
    let landed: Awaited<ReturnType<typeof importOnce>>;
    try {
      landed = await importOnce(pressed);
    } finally {
      ledgerInstructionHook = undefined;
    }
    expect(refusals).toBe(2);
    expect(landed.result).toMatchObject({ chatsImported: 1 });
    expect(landed.result.message ?? '').not.toContain('could not be saved');
    const recorded = (await readExternalProjectImportLedger()).imports[
      landed.candidateId
    ];
    expect(Object.keys(recorded?.sessions ?? {})).toHaveLength(1);
  });

  test.each(['empty', 'destination', 'session'] as const)(
    're-adding a removed project imports chats only with an empty prior record (%s)',
    async (prior) => {
      const folder = project(`readded-${prior}`);
      // Import uses the provider's name, while Add from folder uses the
      // basename. With the same name both can reuse the deleted project's ID.
      writeFileSync(
        join(fixture, 'codex', '.codex-global-state.json'),
        JSON.stringify({
          'local-projects': {
            original: { name: `original-${prior}`, rootPaths: [folder] },
          },
        }),
      );
      const { candidateId, result } = await importOnce(folder, false);
      expect(result.status).toBe('imported');
      if (prior === 'destination')
        await store.mutate({
          kind: 'recordChatDestination',
          candidateId,
          worktreeId: 'old-entry',
          at: '2026-12-20T01:00:00.000Z',
        });
      if (prior === 'session')
        await store.mutate({
          kind: 'recordSessionImports',
          candidateId,
          sessions: [
            { sessionId: 'old', chatId: 'chat', worktreeId: 'old-entry' },
          ],
        });
      await ipc(IPC_CHANNELS.workspaceDelete, {
        workspaceId: result.workspaceId,
      });
      expect(indexIds()).not.toContain(result.workspaceId);
      const added = await ipc(IPC_CHANNELS.workspaceAddFromFolder, {
        repoPath: folder,
      });
      if (!isRecord(added) || typeof added.id !== 'string')
        throw new Error('Expected a re-added project');
      expect(added.id).not.toBe(result.workspaceId);
      const before = (await readExternalProjectImportLedger()).imports[
        candidateId
      ];
      expect(before?.workspaceId).toBe(result.workspaceId);

      const imported = await importOnce(folder);
      const entry = (await readExternalProjectImportLedger()).imports[
        candidateId
      ];
      expect(imported.result.workspaceId).toBe(added.id);
      if (prior !== 'empty') {
        expect(imported.result).toMatchObject({
          chatsImported: 0,
          chatsSkipped: 1,
          retryable: false,
        });
        expect(imported.result.message).toContain('another project');
        expect(entry).toEqual(before);
        return;
      }
      expect(imported.result).toMatchObject({
        chatsImported: 1,
        retryable: false,
      });
      expect(entry?.workspaceId).toBe(added.id);
      const destination = entry?.chatWorktreeId ?? '';
      expect(await listWorkEntryIds(added.id)).toContain(destination);
      const { tabs } = await readChatTabsFile(added.id, destination);
      expect(tabs).toHaveLength(1);
      expect(Object.values(entry?.sessions ?? {})).toMatchObject([
        { chatId: tabs[0].id, worktreeId: destination },
      ]);
    },
  );

  test('an already-tracked project keeps its provisional entry when a rollback keeps the recorded Work Entry, so a Retry lands there', async () => {
    const constructionGate =
      await import('../services/chat-state-construction-gate');
    const tracked = project('tracked-kept-notes');
    const first = await importOnce(tracked, false);
    const workspaceId = first.result.workspaceId ?? '';
    // Tracked, but with no ledger entry: the chat import adds a provisional one.
    await removeExternalProjectImport(first.candidateId);
    const before = await listWorkEntryIds(workspaceId);
    const admitted = jest
      .spyOn(constructionGate, 'isChatStateConstructionAdmitted')
      .mockReturnValue(false);
    ledgerInstructionHook = (params): Promise<void> => {
      const action = isRecord(params) ? params.action : undefined;
      if (!isRecord(action) || action.dryRun !== true) return Promise.resolve();
      return Promise.reject(
        markCanopyAnswer(
          new CanopyClientError({
            kind: 'resource_exhausted',
            message: 'Too many requests in flight.',
            retry: { kind: 'same_request' },
          }),
        ),
      );
    };
    let pushed: Awaited<ReturnType<typeof importOnce>>;
    try {
      pushed = await importOnce(tracked);
    } finally {
      ledgerInstructionHook = undefined;
      admitted.mockRestore();
    }
    expect(pushed.result).toMatchObject({ chatsImported: 0, retryable: true });
    expect(pushed.result.message).toContain('destination was kept');
    const kept = await listWorkEntryIds(workspaceId);
    expect(kept).toHaveLength(before.length + 1);
    const retried = await importOnce(tracked);
    expect(retried.result).toMatchObject({ chatsImported: 1 });
    expect(await listWorkEntryIds(workspaceId)).toEqual(kept);
  });

  test('overlapping Work Entry layout saves persist the newer edit even when an earlier check finishes last', async () => {
    const { registerPanelLayoutHandlers } = await import('../ipc/panel-layout');
    // Grid layouts persist through core-daemon (CAN-9905); record the order
    // the IPC handler submits them in.
    const daemonPanelLayoutRoute =
      await import('../panels/daemon-panel-layout-route');
    const savedGridGroups: string[] = [];
    const daemonSaveSpy = jest
      .spyOn(daemonPanelLayoutRoute, 'saveWorktreePanelLayoutInDaemon')
      .mockImplementation((_workspaceId, _worktreeId, layout) => {
        savedGridGroups.push(layout.activeGroupId ?? '');
        return Promise.resolve({ saved: true });
      });
    const first = await importOnce(project('layout-order-notes'), false);
    const workspaceId = first.result.workspaceId ?? '';
    const { entry } = await createWorkEntry(workspaceId, {
      id: 'layout-order-entry',
    });
    // Mark customized once so subsequent saves fall through to the row-state check.
    expect(
      await coworkWorkEntries.updateWorkEntry(workspaceId, entry.id, {
        hasUserChanges: true,
      }),
    ).toBe(true);
    const savedModes: string[] = [];
    const modePersistence: PanelLayoutModePersistence = {
      load: () => Promise.resolve(null),
      initialize: (_p, _w, mode) => Promise.resolve(mode),
      save: (_p, _w, mode) => {
        savedModes.push(mode);
        return Promise.resolve();
      },
    };
    registerPanelLayoutHandlers(modePersistence);
    const saveGrid = mockHandlers.get(IPC_CHANNELS.panelLayoutSave);
    const saveMode = mockHandlers.get(IPC_CHANNELS.panelLayoutSaveMode);
    if (!saveGrid || !saveMode)
      throw new Error('panel layout handlers not registered');

    const makeLayout = (
      activeGroupId: string,
    ): {
      version: 1;
      grid: {
        orientation: 1;
        width: number;
        height: number;
        root: {
          type: 'leaf';
          groupId: string;
          panels: Array<{ panelId: string; kind: 'chat' }>;
          activePanelId: string;
          size: number;
        };
      };
      activeGroupId: string;
      mostRecentActiveGroupIds: string[];
    } => ({
      version: 1 as const,
      grid: {
        orientation: 1 as const,
        width: 1200,
        height: 800,
        root: {
          type: 'leaf' as const,
          groupId: activeGroupId,
          panels: [{ panelId: 'p-1', kind: 'chat' as const }],
          activePanelId: 'p-1',
          size: 1200,
        },
      },
      activeGroupId,
      mostRecentActiveGroupIds: [activeGroupId],
    });

    const realRowState = coworkWorkEntries.readWorkEntryRegistryRowState;
    let firstCheckReached = (): void => undefined;
    let releaseFirstCheck = (): void => undefined;
    let gridCheckCount = 0;
    let firstCheckGate = new Promise<void>((resolve) => {
      releaseFirstCheck = resolve;
    });
    let firstCheckStarted = new Promise<void>((resolve) => {
      firstCheckReached = resolve;
    });
    const rowStateSpy = jest
      .spyOn(coworkWorkEntries, 'readWorkEntryRegistryRowState')
      .mockImplementation(async (projectId, entryId) => {
        gridCheckCount += 1;
        if (gridCheckCount === 1) {
          firstCheckReached();
          await firstCheckGate;
        }
        return realRowState(projectId, entryId);
      });
    try {
      const olderGrid = saveGrid(
        {},
        {
          projectId: workspaceId,
          worktreeId: entry.id,
          layout: makeLayout('group-older'),
          hasUserChanges: true,
        },
      );
      await firstCheckStarted;
      const newerGrid = saveGrid(
        {},
        {
          projectId: workspaceId,
          worktreeId: entry.id,
          layout: makeLayout('group-newer'),
          hasUserChanges: true,
        },
      );
      // Let an unserialized second save overtake before releasing the first.
      await new Promise((resolve) => setTimeout(resolve, 25));
      releaseFirstCheck();
      await Promise.all([olderGrid, newerGrid]);
      expect(savedGridGroups).toEqual(['group-older', 'group-newer']);

      // Repeat the same delayed-first-check race for layout-mode saves.
      gridCheckCount = 0;
      firstCheckGate = new Promise<void>((resolve) => {
        releaseFirstCheck = resolve;
      });
      firstCheckStarted = new Promise<void>((resolve) => {
        firstCheckReached = resolve;
      });
      const olderMode = saveMode(
        {},
        { projectId: workspaceId, worktreeId: entry.id, mode: 'minimal' },
      );
      await firstCheckStarted;
      const newerMode = saveMode(
        {},
        { projectId: workspaceId, worktreeId: entry.id, mode: 'advanced' },
      );
      await new Promise((resolve) => setTimeout(resolve, 25));
      releaseFirstCheck();
      await Promise.all([olderMode, newerMode]);
      expect(savedModes).toEqual(['minimal', 'advanced']);
    } finally {
      rowStateSpy.mockRestore();
      daemonSaveSpy.mockRestore();
    }
  });

  test('a browser disposal failure after Work Entry row removal still cleans up sidecars and commits browser retirement', async () => {
    const { BrowserService } = await import('../browser/browser-service');
    const { getBrowserProfileService } =
      await import('../browser/browser-profile-service');
    const broken = project('disposal-fail-notes');
    let saved: { projectId: string; worktreeId: string } | undefined;
    let sidecar = '';
    const browserService = new BrowserService({
      getWindow: (): null => null,
    });
    const disposeSpy = jest
      .spyOn(browserService, 'disposeWorktreeViews')
      .mockRejectedValue(new Error('Browser live-view persistence failed.'));
    const scratchSpy = jest
      .spyOn(browserService, 'cleanupRetiredTaskScratch')
      .mockResolvedValue(undefined);
    const getBrowserSpy = jest
      .spyOn(browserServiceRegistry, 'getBrowserService')
      .mockReturnValue(browserService);
    const profileService = getBrowserProfileService();
    const commitSpy = jest.spyOn(profileService.repository, 'commitRetirement');
    const abortSpy = jest.spyOn(profileService.repository, 'abortRetirement');
    ledgerInstructionHook = async (params): Promise<void> => {
      const action = isRecord(params) ? params.action : undefined;
      if (!isRecord(action) || action.kind !== 'recordChatDestination') return;
      const entry = (await readExternalProjectImportLedger()).imports[
        String(action.candidateId)
      ];
      saved = {
        projectId: entry?.workspaceId ?? '',
        worktreeId: String(action.worktreeId),
      };
      const dir = getWorktreeDataDir(saved.projectId, saved.worktreeId);
      mkdirSync(dir, { recursive: true });
      sidecar = join(dir, 'user-sidecar.json');
      writeFileSync(sidecar, '{"stranded":true}\n');
      throw new CanopyClientError({
        kind: 'unavailable',
        code: 'core.workspace.externalProjectLedger.unavailable',
        message: 'Ledger unavailable.',
        retry: { kind: 'never' },
      });
    };
    let undone: Awaited<ReturnType<typeof importOnce>>;
    try {
      undone = await importOnce(broken);
    } finally {
      ledgerInstructionHook = undefined;
      getBrowserSpy.mockRestore();
      await browserService.shutdown();
    }
    try {
      expect(disposeSpy).toHaveBeenCalled();
      expect(undone.result).toMatchObject({
        chatsImported: 0,
        retryable: true,
      });
      expect(undone.result.message).not.toContain('destination was kept');
      if (!saved) throw new Error('destination record was not attempted');
      expect(await listWorkEntryIds(saved.projectId)).not.toContain(
        saved.worktreeId,
      );
      expect(existsSync(sidecar)).toBe(false);
      expect(commitSpy).toHaveBeenCalledTimes(1);
      expect(abortSpy).not.toHaveBeenCalled();
    } finally {
      commitSpy.mockRestore();
      abortSpy.mockRestore();
      scratchSpy.mockRestore();
      disposeSpy.mockRestore();
    }
  });

  test('an empty newest transcript releases its ledger slot to an older importable chat and dry-checks the replacement before saving', async () => {
    const folder = project('empty-slot-refill-notes');
    const seeded = await importOnce(folder);
    expect(seeded.result).toMatchObject({ chatsImported: 1 });
    // Leave exactly one receipt slot in the project's ledger record.
    const fill = CORE_WORKSPACE_EXTERNAL_PROJECT_LEDGER_MAX_SESSIONS - 2;
    await store.mutate({
      kind: 'recordSessionImports',
      candidateId: seeded.candidateId,
      sessions: Array.from({ length: fill }, (_, i) => ({
        sessionId: `filler-${i}`,
        chatId: `filler-${i}`,
        worktreeId: 'filler',
      })),
    });
    const codexHome = process.env.CODEX_HOME ?? '';
    const writeTimedRollout = (
      sessionId: string,
      timestamp: string,
      messageText?: string,
    ): void => {
      const file = join(
        codexHome,
        'sessions',
        '2026',
        '11',
        '09',
        `rollout-${sessionId}.jsonl`,
      );
      mkdirSync(dirname(file), { recursive: true });
      const records: unknown[] = [
        {
          timestamp,
          type: 'session_meta',
          payload: { id: sessionId, timestamp, cwd: folder },
        },
      ];
      if (messageText !== undefined) {
        records.push({
          timestamp,
          type: 'response_item',
          payload: {
            type: 'message',
            role: 'user',
            content: [{ type: 'input_text', text: messageText }],
          },
        });
      }
      writeFileSync(
        file,
        records.map((record) => `${JSON.stringify(record)}\n`).join(''),
      );
    };
    const emptyId = '01a16b49-4d4b-7460-aee8-999900000001';
    const validOlderId = '01a16b49-4d4b-7460-aee8-999900000002';
    const fullOldestId = '01a16b49-4d4b-7460-aee8-999900000003';
    writeTimedRollout(emptyId, '2026-11-09T12:00:00.000Z');
    writeTimedRollout(validOlderId, '2026-11-08T12:00:00.000Z', 'Keep older');
    writeTimedRollout(fullOldestId, '2026-11-07T12:00:00.000Z', 'Third full');

    const workspaceId = seeded.result.workspaceId ?? '';
    const destinationId =
      (await readExternalProjectImportLedger()).imports[seeded.candidateId]
        ?.chatWorktreeId ?? '';
    const tabCount = async (): Promise<number> =>
      (await readChatTabsFile(workspaceId, destinationId)).tabs.length;
    const tabsBefore = await tabCount();
    const seeds = join(dataDir, 'codex-reconstruction-seeds', 'v1');
    const seedsBefore = new Set(existsSync(seeds) ? readdirSync(seeds) : []);
    const dryCheckedBatches: string[][] = [];
    // Tab count when the replacement's receipt was dry-checked.
    let tabsAtReplacementDryRun: number | undefined;
    ledgerInstructionHook = async (params): Promise<void> => {
      const action = isRecord(params) ? params.action : undefined;
      if (
        isRecord(action) &&
        action.kind === 'recordSessionImports' &&
        action.dryRun === true &&
        Array.isArray(action.sessions)
      ) {
        const ids = action.sessions
          .filter(isRecord)
          .map((entry) => String(entry.sessionId));
        dryCheckedBatches.push(ids);
        if (ids.includes(validOlderId))
          tabsAtReplacementDryRun ??= await tabCount();
      }
    };
    let refilled: Awaited<ReturnType<typeof importOnce>>;
    try {
      refilled = await importOnce(folder);
    } finally {
      ledgerInstructionHook = undefined;
    }
    expect(refilled.result).toMatchObject({
      chatsImported: 1,
      chatsSkipped: 2,
      retryable: false,
    });
    expect(refilled.result.message).toContain('import record is full');
    expect(refilled.result.message).toContain('no messages to import');
    // The replacement receipt was dry-checked before saving: the chat was
    // not in the destination yet when the dry run ran, and is after.
    expect(dryCheckedBatches).toContainEqual([validOlderId]);
    expect(tabsAtReplacementDryRun).toBe(tabsBefore);
    expect(await tabCount()).toBe(tabsBefore + 1);
    // The refill round admitted the oldest chat too, but the one free slot
    // was filled first, so it was never projected: one new seed, for the
    // replacement only, and nothing durable for a chat with no tab.
    expect(
      readdirSync(seeds).filter((name) => !seedsBefore.has(name)),
    ).toHaveLength(1);
    const recorded = (await readExternalProjectImportLedger()).imports[
      seeded.candidateId
    ];
    expect(recorded?.sessions[validOlderId]).toBeDefined();
    expect(recorded?.sessions[emptyId]).toBeUndefined();
    expect(recorded?.sessions[fullOldestId]).toBeUndefined();
  });

  test('reimporting after every receipt attempt fails preserves a renamed chat and records its receipt without duplicating or broadcasting it', async () => {
    const windowSend = await import('../lib/window-send');
    const renamed = project('receipt-rename-notes');
    ledgerInstructionHook = (params): Promise<void> => {
      const action = isRecord(params) ? params.action : undefined;
      if (
        !isRecord(action) ||
        action.kind !== 'recordSessionImports' ||
        action.dryRun === true
      )
        return Promise.resolve();
      return Promise.reject(
        markCanopyAnswer(
          new CanopyClientError({
            kind: 'resource_exhausted',
            message: 'Too many requests in flight.',
            retry: { kind: 'same_request' },
          }),
        ),
      );
    };
    let first: Awaited<ReturnType<typeof importOnce>>;
    try {
      first = await importOnce(renamed);
    } finally {
      ledgerInstructionHook = undefined;
    }
    // The receipts are missing but recoverable, so Try again is offered.
    expect(first.result).toMatchObject({ chatsImported: 1, retryable: true });
    const workspaceId = first.result.workspaceId ?? '';
    const afterFirst = (await readExternalProjectImportLedger()).imports[
      first.candidateId
    ];
    const worktreeId = afterFirst?.chatWorktreeId ?? '';
    expect(worktreeId).not.toBe('');
    expect(Object.keys(afterFirst?.sessions ?? {})).toEqual([]);

    const tabsBefore = (await readChatTabsFile(workspaceId, worktreeId)).tabs;
    expect(tabsBefore).toHaveLength(1);
    const savedTab = tabsBefore[0];
    await getChatStateService().updateCompatibilityTab(
      { projectId: workspaceId, worktreeId },
      savedTab.id,
      (tab) => ({
        ...tab,
        title: 'User Renamed Chat',
        customTitle: 'User Renamed Chat',
      }),
    );

    const broadcastSpy = jest.spyOn(windowSend, 'sendToAllWindows');
    let second: Awaited<ReturnType<typeof importOnce>>;
    let announced: unknown[][];
    try {
      second = await importOnce(renamed);
      // Read before mockRestore(), which clears the recorded calls.
      announced = broadcastSpy.mock.calls.filter(
        ([channel]) => channel === IPC_CHANNELS.chatSessionImported,
      );
    } finally {
      broadcastSpy.mockRestore();
    }
    expect(second.result).toMatchObject({ chatsImported: 1, chatsSkipped: 0 });
    const tabsAfter = (await readChatTabsFile(workspaceId, worktreeId)).tabs;
    expect(tabsAfter).toHaveLength(1);
    expect(tabsAfter[0]).toMatchObject({
      id: savedTab.id,
      title: 'User Renamed Chat',
      customTitle: 'User Renamed Chat',
    });
    const afterSecond = (await readExternalProjectImportLedger()).imports[
      first.candidateId
    ];
    expect(Object.values(afterSecond?.sessions ?? {})).toEqual([
      expect.objectContaining({ chatId: savedTab.id }),
    ]);
    expect(announced).toEqual([]);
  });

  test('a run of empty newest transcripts cannot use up every budget round of every attempt before an older importable chat', async () => {
    const folder = project('many-empty-notes');
    const seeded = await importOnce(folder);
    expect(seeded.result).toMatchObject({ chatsImported: 1 });
    // One receipt slot left.
    await store.mutate({
      kind: 'recordSessionImports',
      candidateId: seeded.candidateId,
      sessions: Array.from(
        { length: CORE_WORKSPACE_EXTERNAL_PROJECT_LEDGER_MAX_SESSIONS - 2 },
        (_, i) => ({
          sessionId: `filler-${i}`,
          chatId: `filler-${i}`,
          worktreeId: 'filler',
        }),
      ),
    });
    const codexHome = process.env.CODEX_HOME ?? '';
    const writeTimed = (id: string, day: number, text?: string): void => {
      const timestamp = `2026-11-${String(day).padStart(2, '0')}T12:00:00.000Z`;
      const file = join(
        codexHome,
        'sessions',
        '2026',
        '11',
        '10',
        `rollout-${id}.jsonl`,
      );
      mkdirSync(dirname(file), { recursive: true });
      const records: unknown[] = [
        {
          timestamp,
          type: 'session_meta',
          payload: { id, timestamp, cwd: folder },
        },
      ];
      if (text !== undefined)
        records.push({
          timestamp,
          type: 'response_item',
          payload: {
            type: 'message',
            role: 'user',
            content: [{ type: 'input_text', text }],
          },
        });
      writeFileSync(
        file,
        records.map((r) => `${JSON.stringify(r)}\n`).join(''),
      );
    };
    // Twenty empty transcripts, newest first, then the importable one.
    for (let i = 0; i < 20; i += 1)
      writeTimed(
        `01a16b49-4d4b-7460-aee8-8888000000${String(i).padStart(2, '0')}`,
        28 - i,
      );
    const validId = '01a16b49-4d4b-7460-aee8-888800000099';
    writeTimed(validId, 5, 'The older chat');

    const first = await importOnce(folder);
    // The budget rounds stop before the older chat, which stays retryable.
    expect(first.result).toMatchObject({ chatsImported: 0, retryable: true });
    const retried = await importOnce(folder);
    // The Retry skips the transcripts already read empty and reaches it.
    expect(retried.result).toMatchObject({ chatsImported: 1 });
    const recorded = (await readExternalProjectImportLedger()).imports[
      seeded.candidateId
    ];
    expect(recorded?.sessions[validId]).toBeDefined();
  });

  /** A Codex rollout under CODEX_HOME for `folder`, with an optional user message. */
  const writeDatedRollout = (
    folder: string,
    id: string,
    day: number,
    text?: string,
  ): string => {
    const timestamp = `2026-10-${String(day).padStart(2, '0')}T12:00:00.000Z`;
    const file = join(
      process.env.CODEX_HOME ?? '',
      'sessions',
      '2026',
      '10',
      String(day).padStart(2, '0'),
      `rollout-${id}.jsonl`,
    );
    mkdirSync(dirname(file), { recursive: true });
    const records: unknown[] = [
      {
        timestamp,
        type: 'session_meta',
        payload: { id, timestamp, cwd: folder },
      },
    ];
    if (text !== undefined)
      records.push({
        timestamp,
        type: 'response_item',
        payload: {
          type: 'message',
          role: 'user',
          content: [{ type: 'input_text', text }],
        },
      });
    writeFileSync(file, records.map((r) => `${JSON.stringify(r)}\n`).join(''));
    return file;
  };

  test('two hundred newer transcripts read empty take no place in the per-run chat cap, so a Retry reaches the older chat', async () => {
    const folder = project('crowded-empty-notes');
    const seeded = await importOnce(folder);
    expect(seeded.result).toMatchObject({ chatsImported: 1 });
    // More empty transcripts than one run plans, all newer than the chat.
    for (let i = 0; i < 200; i += 1)
      writeDatedRollout(
        folder,
        `01a16b49-4d4b-7460-aee8-7777${String(i).padStart(8, '0')}`,
        28 - (i % 20),
      );
    const validId = '01a16b49-4d4b-7460-aee8-777799999999';
    writeDatedRollout(folder, validId, 2, 'The crowded-out chat');

    const first = await importOnce(folder);
    // The cap took the 200 empty ones; the older chat waits for a Retry.
    expect(first.result).toMatchObject({ chatsImported: 0, retryable: true });
    const retried = await importOnce(folder);
    expect(retried.result).toMatchObject({ chatsImported: 1 });
    const recorded = (await readExternalProjectImportLedger()).imports[
      seeded.candidateId
    ];
    expect(recorded?.sessions[validId]).toBeDefined();
  });

  /** A refill run over hand-built sessions, with the T3 store read spied. */
  const refillRun = async (
    sessions: DiscoveredSession[],
    room: number,
  ): Promise<{
    prepared: DiscoveredSession[];
    unadmitted: number;
    t3Reads: number;
    /** The thread ids of each T3 store read, in order. */
    t3Requests: string[][];
  }> => {
    const { planChatImports, prepareChatImports } =
      await import('../external-projects/import');
    const { StoreReadRunner } =
      await import('../external-projects/store-read-runner');
    const runner = new StoreReadRunner();
    const t3Requests: string[][] = [];
    const read = jest.spyOn(runner, 'read').mockImplementation((request) => {
      if (request.store === 't3code' && request.mode === 'threads')
        t3Requests.push([...request.threadIds]);
      return Promise.resolve({
        ok: true,
        data: Object.fromEntries(
          sessions
            .filter((session) => session.kind === 't3-thread')
            .map((session) => [
              session.storeId ?? session.id,
              {
                messages: [
                  {
                    id: `${session.id}-m1`,
                    role: 'user',
                    text: `T3 text of ${session.id}`,
                    createdAt: '2026-10-01T12:00:00.000Z',
                    attachmentIds: [],
                  },
                ],
                items: [],
                attachments: [],
              },
            ]),
        ),
      });
    });
    const cwd = join(fixture, `refill-cwd-${sessions[0]?.id ?? 'none'}`);
    mkdirSync(cwd, { recursive: true });
    try {
      const { prepared, unadmitted } = await prepareChatImports({
        plan: planChatImports(sessions, {}, room),
        runner,
        cwd,
        attachmentsDir: join(cwd, 'attachments'),
        outcome: {
          chatsImported: 0,
          chatsReadOnly: 0,
          chatsSkipped: 0,
          retryableSkips: 0,
          notices: [],
          messages: [],
          imported: [],
        },
        onProgress: () => undefined,
      });
      return {
        prepared: prepared.map(({ session }) => session),
        unadmitted,
        t3Reads: t3Requests.length,
        t3Requests,
      };
    } finally {
      read.mockRestore();
    }
  };
  const codexSession = (
    folder: string,
    id: string,
    day: number,
    sizeBytes: number,
    text?: string,
  ): DiscoveredSession => ({
    id,
    provider: 'codex',
    surface: 'codex-cli',
    kind: 'codex-rollout',
    cwd: folder,
    sourcePath: writeDatedRollout(folder, id, day, text),
    title: null,
    startedAt: `2026-10-${String(day).padStart(2, '0')}T12:00:00.000Z`,
    lastActivityAt: `2026-10-${String(day).padStart(2, '0')}T12:00:00.000Z`,
    sizeBytes,
    native: true,
  });
  const t3Session = (
    folder: string,
    threadId: string,
    day: number,
    sizeBytes: number,
    backing?: DiscoveredSession,
  ): DiscoveredSession => ({
    id: threadId,
    provider: 't3code',
    surface: 't3-code',
    kind: 't3-thread',
    cwd: folder,
    sourcePath: join(fixture, 't3-store', 'state.sqlite'),
    title: null,
    startedAt: `2026-10-${String(day).padStart(2, '0')}T12:00:00.000Z`,
    lastActivityAt: `2026-10-${String(day).padStart(2, '0')}T12:00:00.000Z`,
    sizeBytes,
    native: true,
    storeId: threadId,
    ...(backing
      ? {
          backing: {
            provider: 'codex' as const,
            kind: 'codex-rollout' as const,
            sourcePath: backing.sourcePath,
            id: backing.id,
            sizeBytes: backing.sizeBytes,
          },
        }
      : {}),
  });

  test('a refill gives the last slot to a newer T3 thread waiting for its text, not to an older chat read after it', async () => {
    const folder = project('refill-t3-order-notes');
    const empty = codexSession(
      folder,
      '01a16b49-4d4b-7460-aee8-555500000001',
      30,
      200,
    );
    const thread = t3Session(folder, 'refill-order-thread', 29, 200);
    const older = codexSession(
      folder,
      '01a16b49-4d4b-7460-aee8-555500000003',
      28,
      400,
      'The older chat',
    );
    // One slot: the empty newest chat gives it back, and the refill round
    // admits the T3 thread (newer) and the Codex chat (older) together.
    const run = await refillRun([empty, thread, older], 1);
    expect(run.prepared).toEqual([thread]);
    expect(run.t3Reads).toBe(1);
    expect(run.unadmitted).toBe(1);
  });

  test('a T3 text copy that would take the run past its byte budget is never read, and a later chat that fits still lands', async () => {
    const folder = project('refill-t3-budget-notes');
    const mib = 1024 * 1024;
    const first = codexSession(
      folder,
      '01a16b49-4d4b-7460-aee8-555500000011',
      30,
      47 * mib,
      'First',
    );
    const second = codexSession(
      folder,
      '01a16b49-4d4b-7460-aee8-555500000012',
      29,
      47 * mib,
      'Second',
    );
    // Planned by its (empty) Codex record, it falls back to a 40 MiB text
    // copy, which does not fit the 128 MiB budget after the two chats.
    const emptyBacking = codexSession(
      folder,
      '01a16b49-4d4b-7460-aee8-555500000013',
      28,
      200,
    );
    const thread = t3Session(
      folder,
      'refill-budget-thread',
      28,
      40 * mib,
      emptyBacking,
    );
    const later = codexSession(
      folder,
      '01a16b49-4d4b-7460-aee8-555500000014',
      27,
      300,
      'Later',
    );
    const run = await refillRun([first, second, thread, later], 3);
    expect(run.t3Reads).toBe(0);
    expect(run.prepared).toEqual([first, second, later]);
    expect(run.unadmitted).toBe(1);
  });

  test('a chat is not read while bytes it needs are held for an earlier T3 text copy, so no seed is written for a chat that gets no tab', async () => {
    const folder = project('refill-reserved-bytes-notes');
    const mib = 1024 * 1024;
    const emptyBacking = codexSession(
      folder,
      '01a16b49-4d4b-7460-aee8-555500000021',
      30,
      200,
    );
    // Newest: planned by its empty Codex record, it reserves its 40 MiB text.
    const thread = t3Session(
      folder,
      'refill-reserved-thread',
      30,
      40 * mib,
      emptyBacking,
    );
    const first = codexSession(
      folder,
      '01a16b49-4d4b-7460-aee8-555500000022',
      29,
      47 * mib,
      'Reserved first',
    );
    const second = codexSession(
      folder,
      '01a16b49-4d4b-7460-aee8-555500000023',
      28,
      47 * mib,
      'Reserved second',
    );
    const seeds = join(dataDir, 'codex-reconstruction-seeds', 'v1');
    const before = new Set(existsSync(seeds) ? readdirSync(seeds) : []);
    const run = await refillRun([thread, first, second], 3);
    expect(run.prepared).toEqual([thread, first]);
    expect(run.unadmitted).toBe(1);
    // 40 + 47 + 47 MiB is past the budget: the second chat was never read.
    expect(readdirSync(seeds).filter((name) => !before.has(name))).toHaveLength(
      1,
    );
  });

  test('the T3 store read fetches only threads whose text fits the budget', async () => {
    const folder = project('refill-prefetch-notes');
    const mib = 1024 * 1024;
    const first = codexSession(
      folder,
      '01a16b49-4d4b-7460-aee8-555500000031',
      30,
      47 * mib,
      'Prefetch first',
    );
    const second = codexSession(
      folder,
      '01a16b49-4d4b-7460-aee8-555500000032',
      29,
      47 * mib,
      'Prefetch second',
    );
    const emptyBacking = codexSession(
      folder,
      '01a16b49-4d4b-7460-aee8-555500000033',
      28,
      200,
    );
    const fits = t3Session(
      folder,
      'refill-prefetch-fits',
      28,
      20 * mib,
      emptyBacking,
    );
    // Same store, no backing: its 20 MiB text no longer fits after the rest.
    const over = t3Session(folder, 'refill-prefetch-over', 27, 20 * mib);
    const run = await refillRun([first, second, fits, over], 4);
    expect(run.t3Requests).toEqual([['refill-prefetch-fits']]);
    expect(run.prepared).toEqual([first, second, fits]);
    expect(run.unadmitted).toBe(1);
  });

  test('a Retry of the same scan reads again a transcript that was empty and has gained a message since', async () => {
    const folder = project('grown-transcript-notes');
    const seeded = await importOnce(folder);
    expect(seeded.result).toMatchObject({ chatsImported: 1 });
    const grownId = '01a16b49-4d4b-7460-aee8-666600000001';
    const file = writeDatedRollout(folder, grownId, 20);
    // The panel resubmits this scan for Try again, so its snapshot is stale.
    const scan = await discoverExternalProjects({ providers: ['codex'] });
    const candidateId =
      scan.candidates.find((c) => c.rootPath === folder)?.id ?? folder;
    const run = async (): Promise<ExternalProjectImportItemResult> =>
      (
        await importExternalProjects({
          scanId: scan.scanId,
          selections: [{ candidateId, importChats: true }],
        })
      ).results[0];
    const empty = await run();
    expect(empty).toMatchObject({ chatsImported: 0 });
    expect(empty.message).toContain('no messages to import');
    // The provider appends the first message after the empty read.
    writeFileSync(
      file,
      `${readFileSync(file, 'utf8')}${JSON.stringify({
        timestamp: '2026-10-20T12:00:01.000Z',
        type: 'response_item',
        payload: {
          type: 'message',
          role: 'user',
          content: [{ type: 'input_text', text: 'Now it has a message' }],
        },
      })}\n`,
    );
    const grown = await run();
    expect(grown).toMatchObject({ chatsImported: 1 });
    const recorded = (await readExternalProjectImportLedger()).imports[
      seeded.candidateId
    ];
    expect(recorded?.sessions[grownId]).toBeDefined();
  });

  test('a retry after the user deleted a chat whose receipt was refused neither restores nor announces it, and records its receipt', async () => {
    const windowSend = await import('../lib/window-send');
    const { removePersistedChatTab } =
      await import('../lib/chat-tab-dispatch-utils');
    const folder = project('receipt-deleted-notes');
    ledgerInstructionHook = (params): Promise<void> => {
      const action = isRecord(params) ? params.action : undefined;
      if (
        !isRecord(action) ||
        action.kind !== 'recordSessionImports' ||
        action.dryRun === true
      )
        return Promise.resolve();
      return Promise.reject(new Error('Receipt write failed.'));
    };
    let first: Awaited<ReturnType<typeof importOnce>>;
    try {
      first = await importOnce(folder);
    } finally {
      ledgerInstructionHook = undefined;
    }
    expect(first.result).toMatchObject({ chatsImported: 1, retryable: true });
    const workspaceId = first.result.workspaceId ?? '';
    const worktreeId =
      (await readExternalProjectImportLedger()).imports[first.candidateId]
        ?.chatWorktreeId ?? '';
    const [savedTab] = (await readChatTabsFile(workspaceId, worktreeId)).tabs;
    await removePersistedChatTab({
      projectId: workspaceId,
      worktreeId,
      chatId: savedTab.id,
    });

    const broadcastSpy = jest.spyOn(windowSend, 'sendToAllWindows');
    let announced: unknown[][];
    try {
      await importOnce(folder);
      // Read before mockRestore(), which clears the recorded calls.
      announced = broadcastSpy.mock.calls.filter(
        ([channel]) => channel === IPC_CHANNELS.chatSessionImported,
      );
    } finally {
      broadcastSpy.mockRestore();
    }
    expect(announced).toEqual([]);
    expect((await readChatTabsFile(workspaceId, worktreeId)).tabs).toEqual([]);
    const recorded = (await readExternalProjectImportLedger()).imports[
      first.candidateId
    ];
    expect(Object.values(recorded?.sessions ?? {})).toEqual([
      expect.objectContaining({ chatId: savedTab.id }),
    ]);
  });

  test('a T3 thread keeps one tab id whether or not its native record resolves, and a chat held under an earlier id is not saved again', async () => {
    const { importedChatTabId, legacyImportedChatTabIds } =
      await import('../external-projects/import');
    const { insertMissingPersistedChatTabs } =
      await import('../lib/chat-tab-dispatch-utils');
    const threadId = 't3-thread-0001';
    const nativeId = '01a16b49-4d4b-7460-aee8-777700000001';
    const backed = {
      provider: 't3code' as const,
      id: nativeId,
      storeId: threadId,
      aliasIds: [nativeId],
    };
    const unbacked = {
      provider: 't3code' as const,
      id: threadId,
      storeId: threadId,
      aliasIds: [nativeId],
    };
    expect(importedChatTabId('p', 'w', backed)).toBe(
      importedChatTabId('p', 'w', unbacked),
    );

    const folder = project('t3-alias-notes');
    const seeded = await importOnce(folder);
    const workspaceId = seeded.result.workspaceId ?? '';
    const worktreeId =
      (await readExternalProjectImportLedger()).imports[seeded.candidateId]
        ?.chatWorktreeId ?? '';
    const [template] = (await readChatTabsFile(workspaceId, worktreeId)).tabs;
    // An earlier build saved the thread under its native-derived id.
    const [legacyId] = legacyImportedChatTabIds(
      workspaceId,
      worktreeId,
      unbacked,
    );
    await upsertPersistedChatTabs({
      projectId: workspaceId,
      worktreeId,
      tabs: [{ ...template, id: legacyId, title: 'Earlier import' }],
    });
    const stableId = importedChatTabId(workspaceId, worktreeId, unbacked);
    const result = await insertMissingPersistedChatTabs({
      projectId: workspaceId,
      worktreeId,
      tabs: [{ ...template, id: stableId, title: 'Again' }],
      aliasIdsByTabId: new Map([[stableId, [legacyId]]]),
    });
    expect(result.insertedIds).toEqual([]);
    expect(result.heldAs.get(stableId)).toBe(legacyId);
    const ids = (await readChatTabsFile(workspaceId, worktreeId)).tabs.map(
      (tab) => tab.id,
    );
    expect(ids).not.toContain(stableId);
    expect(ids).toContain(legacyId);
  });

  test('a rollback keeps a new Work Entry a browser was opened in, with its browser data', async () => {
    const { getBrowserProfileService } =
      await import('../browser/browser-profile-service');
    const browsed = project('browsed-notes');
    let saved: { projectId: string; worktreeId: string } | undefined;
    const browser = jest
      .spyOn(browserServiceRegistry, 'getBrowserService')
      .mockReturnValue(null);
    const profileService = getBrowserProfileService();
    const commitSpy = jest.spyOn(profileService.repository, 'commitRetirement');
    ledgerInstructionHook = async (params): Promise<void> => {
      const action = isRecord(params) ? params.action : undefined;
      if (!isRecord(action) || action.kind !== 'recordChatDestination') return;
      const entry = (await readExternalProjectImportLedger()).imports[
        String(action.candidateId)
      ];
      saved = {
        projectId: entry?.workspaceId ?? '',
        worktreeId: String(action.worktreeId),
      };
      // The user opened a browser in the entry (it may have saved a file)
      // without changing its layout.
      await profileService.taskContext(saved.projectId, saved.worktreeId);
      throw new CanopyClientError({
        kind: 'unavailable',
        code: 'core.workspace.externalProjectLedger.unavailable',
        message: 'Ledger unavailable.',
        retry: { kind: 'never' },
      });
    };
    let kept: Awaited<ReturnType<typeof importOnce>>;
    try {
      kept = await importOnce(browsed);
    } finally {
      ledgerInstructionHook = undefined;
      browser.mockRestore();
    }
    try {
      expect(kept.result.message).toContain('destination was kept');
      if (!saved) throw new Error('destination record was not attempted');
      expect(await listWorkEntryIds(saved.projectId)).toContain(
        saved.worktreeId,
      );
      expect(commitSpy).not.toHaveBeenCalled();
    } finally {
      commitSpy.mockRestore();
    }
  });

  test('a rollback keeps a new Work Entry whose first browser opens while the retirement is being prepared', async () => {
    const { getBrowserProfileService } =
      await import('../browser/browser-profile-service');
    const raced = project('raced-browser-notes');
    let saved: { projectId: string; worktreeId: string } | undefined;
    const browser = jest
      .spyOn(browserServiceRegistry, 'getBrowserService')
      .mockReturnValue(null);
    const profileService = getBrowserProfileService();
    const commitSpy = jest.spyOn(profileService.repository, 'commitRetirement');
    const prepare = profileService.repository.prepareRetirement.bind(
      profileService.repository,
    );
    let opened = false;
    // The user's first browser open for the entry lands after the rollback
    // resolved the owner and before the retirement is marked pending.
    const prepareSpy = jest
      .spyOn(profileService.repository, 'prepareRetirement')
      .mockImplementation(async (...args) => {
        if (saved && !opened) {
          opened = true;
          await profileService.taskContext(saved.projectId, saved.worktreeId);
        }
        return prepare(...args);
      });
    ledgerInstructionHook = async (params): Promise<void> => {
      const action = isRecord(params) ? params.action : undefined;
      if (!isRecord(action) || action.kind !== 'recordChatDestination') return;
      const entry = (await readExternalProjectImportLedger()).imports[
        String(action.candidateId)
      ];
      saved = {
        projectId: entry?.workspaceId ?? '',
        worktreeId: String(action.worktreeId),
      };
      throw new CanopyClientError({
        kind: 'unavailable',
        code: 'core.workspace.externalProjectLedger.unavailable',
        message: 'Ledger unavailable.',
        retry: { kind: 'never' },
      });
    };
    let kept: Awaited<ReturnType<typeof importOnce>>;
    try {
      kept = await importOnce(raced);
    } finally {
      ledgerInstructionHook = undefined;
      browser.mockRestore();
      prepareSpy.mockRestore();
    }
    try {
      expect(opened).toBe(true);
      expect(kept.result.message).toContain('destination was kept');
      if (!saved) throw new Error('destination record was not attempted');
      expect(await listWorkEntryIds(saved.projectId)).toContain(
        saved.worktreeId,
      );
      expect(commitSpy).not.toHaveBeenCalled();
    } finally {
      commitSpy.mockRestore();
    }
  });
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

  test('sends the prepared tab under a fresh key and keeps the destination; a refusal keeps it too, since main cannot fence the daemon-owned scope; an unknown outcome keeps it', async () => {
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
      // Nothing landed, but main cannot fence a chat scope the daemon owns,
      // so it never removes the Work Entry (a chat may have been saved there
      // meanwhile) and the item says it was kept.
      expect(refused.entries).toHaveLength(1);
      expect(refused.result.message).toContain('destination was kept');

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
      // A Retry lands in that destination with the same tab ids under a new
      // key: the daemon refuses the ids an earlier run landed (counted as
      // held, never announced) instead of replaying that run's `applied`
      // answer for tabs the user may have archived or deleted since.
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
      const [retriedScope, retriedTabs, retriedOptions] = sent[0] ?? [];
      expect(retriedScope).toEqual(lostScope);
      expect(retriedTabs).toEqual(lostTabs);
      expect(retriedOptions).not.toHaveProperty('activeTabId');
      expect(retriedOptions?.idempotencyKey).not.toBe(
        lostOptions?.idempotencyKey,
      );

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
      // The same destination and the same tab ids, so the daemon refuses any
      // it already holds and never writes a second copy; a new key, so it
      // never replays the earlier run's answer.
      expect(sent).toHaveLength(1);
      expect(sent[0]?.[0]).toEqual(first?.[0]);
      expect(sent[0]?.[1]).toEqual(first?.[1]);
      expect(sent[0]?.[2]?.idempotencyKey).not.toBe(first?.[2]?.idempotencyKey);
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
