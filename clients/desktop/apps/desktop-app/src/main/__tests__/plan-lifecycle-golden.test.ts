// CAN-4165 golden: the tracked plan lifecycle as desktop serves it, captured
// before core.plan took ownership. It drives the real `tracked-plans:*` IPC
// handlers, which since PR 3b-2 dispatch `core.plan.*` on a real desktop
// dispatcher and plan persistence on a temporary data root; only IPC
// registration and window sends are replaced. A change here is a behaviour
// change: re-record deliberately with
// `pnpm test <this file> -u` and review the snapshot diff.
import { planImportForLegacyHost } from '../remote-control/plan-import-capability';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { readdir, rename, unlink, writeFile } from 'node:fs/promises';
import type * as FsPromises from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import {
  IPC_CHANNELS,
  SHARED_CONTAINER_VIEWER_PROJECT_ID,
  WORKSPACE_ROOT_REPO_ID,
  type TrackedPlanData,
  type TrackedPlansUpdatedEvent,
} from '@canopy/desktop-shared/types';
import {
  detectedPlanScanParams,
  detectedPlanUpdateParams,
  trackedPlanCreateParams,
  trackedPlanImportParams,
  trackedPlanUpdateParams,
} from '@canopy/desktop-shared/lib/tracked-plan-params';
import { getRemoteChannelDisposition } from '@canopy/desktop-shared/remote-control/channel-dispositions';
import {
  CORE_CATALOG_PLUGIN_SHARED_READ_GRANT,
  CORE_CATALOG_PLUGIN_SHARED_WRITE_GRANT,
  MCP_HARNESS_INSTALL_GRANT,
  MCP_PROVIDER_CONNECTOR_READ_GRANT,
  WORKER_CATALOG_CACHE_GRANTS,
  type CanopyCallerDescriptor,
  type WorkerPipelineHostRequest,
} from '@canopy/protocol/canopy-core';
import type { ExecutionPlanPersistenceHooks } from '@canopy/execution-engine/node/pipelines/executor/types';
import { deriveWorktreeUuid } from '@canopy/core-runtime/node/w5/worktree-identity';
import type * as PlanPersistence from '../lib/plan-persistence';
import type * as DetectedWriteRoute from '../lib/daemon-plan-detected-write-route';
import type * as PlanWriteRoute from '../lib/daemon-plan-write-route';
import type * as DaemonPlanReads from '@canopy/core-runtime/node/plans/daemon-plan-reads';
import type * as CorePlans from '@canopy/core-runtime/node/plans/daemon-detected-plans';
import type * as CoreRuntime from '@canopy/core-runtime';
import type * as CoreClient from '@canopy/core-client';
import type * as DaemonPlanDetectedSources from '../../../../core-daemon/src/plan-detected-sources';
import type * as DaemonCanopyJsonSource from '../../../../core-daemon/src/canopy-json-source';
import type * as Paths from '../lib/paths';
import type * as OwnerRequests from '../pipelines/pipeline-owner-requests';
import type * as ExecutionRuntime from '../pipelines/execution-runtime';
import type * as PlanMode from '@canopy/desktop-shared/node/agent/providers/claude/plan-mode-tracked-plan';
import type * as PlanExit from '../services/chat-state-plan-exit';
import type * as InterfacePort from '../agent-host-adapters/window-agent-interface-port';
import type * as HostWriters from '../canopy-runtime/plan-host-writers';
import type * as BridgeWindow from '../remote-control/host/bridge-window';
import { createChatRecoveryHandlers } from '@canopy/ipc-canopy-client/chat-recovery';
import { toUpdateTrackedPlanRequest } from '@canopy/ipc-canopy-client/projections';
import type { DesktopCanopyDispatcher } from '../canopy-runtime/desktop-runtime';
import { controllerMayInvoke } from '../remote-control/host/controller-profile';
import { relayAllows } from '../canopy-runtime/renderer-relay/surface-allowlist';
import { RENDERER_RELAY_GRANTS } from '../ipc/canopy-core-relay';
import { LOCAL_DESKTOP_AUTHORITY_ID } from '../canopy-runtime/desktop-runtime-identity';
import { createInterimInMemoryBindingProvider } from '../canopy-runtime/renderer-relay/interim-in-memory-binding';
import {
  createRendererRelay,
  type RendererRelayEvent,
} from '../canopy-runtime/renderer-relay/relay';
import { logMainProcessWarn } from '../lib/main-process-logging';
import type * as MainProcessLogging from '../lib/main-process-logging';
import type * as InProcessPlanWrites from './helpers/in-process-plan-writes';
import { CanopyOperationError } from '@canopy/core-runtime/runtime/errors';

// No daemon process here: tracked-plans writes run the daemon's own writer in
// process (CAN-9910). The record write is a mock so a case can have the
// daemon refuse it. A comment refresh reads the shared plan from
// `mockPullComments`, as the daemon reads it from the Cloud.
const mockPullComments = jest.fn<Promise<unknown>, [string]>();
async function signIn(id: string): Promise<void> {
  const { saveCanopyCloudAccount } =
    await import('../lib/canopy-cloud-account-store');
  await saveCanopyCloudAccount({
    apiKey: 'fixture-' + id,
    capabilities: [],
    account: { id, name: id, email: id + '@example.test', role: 'DEVELOPER' },
    createdAt: '2026-01-01',
    updatedAt: '2026-01-01',
  });
}
jest.mock('../lib/daemon-plan-write-route', () => {
  const route = jest
    .requireActual<
      typeof InProcessPlanWrites
    >('./helpers/in-process-plan-writes')
    .inProcessPlanWriteRoute((remoteId) => mockPullComments(remoteId));
  return {
    ...route,
    importPlanOnDaemon: jest.fn(route.importPlanOnDaemon),
    sharePlanOnDaemon: jest.fn(route.sharePlanOnDaemon),
    unsharePlanOnDaemon: jest.fn(route.unsharePlanOnDaemon),
    refreshCommentsOnDaemon: jest.fn(route.refreshCommentsOnDaemon),
    writePlanRecordOnDaemon: jest.fn(route.writePlanRecordOnDaemon),
  };
});

// A loaded machine runs the restart case's fresh module graph slowly.
jest.setTimeout(60_000);

type Handler = (event: unknown, ...args: unknown[]) => unknown;
const handlers = new Map<string, Handler>();
// No daemon in this test: tracked plan reads run in process.
jest.mock('../lib/daemon-plan-read-route', () => ({
  listPlansInDaemon: (
    scope: unknown,
    inProcess: () => Promise<unknown>,
  ): Promise<unknown> => inProcess(),
  getPlanInDaemon: (
    scope: unknown,
    planId: unknown,
    inProcess: () => Promise<unknown>,
  ): Promise<unknown> => inProcess(),
}));

jest.mock('../ipc/register', () => ({
  registerIpcHandler: (channel: string, handler: Handler): void => {
    handlers.set(channel, handler);
  },
}));
// No daemon in this golden: the detected-plan list reads in process.
jest.mock('../lib/daemon-plan-detected-route', () => ({
  readDetectedPlansInDaemon: (projectId: string, worktreeId: string): unknown =>
    jest
      .requireActual<{
        readDetectedPlans: (projectId: string, worktreeId: string) => unknown;
      }>('../lib/detected-plan-persistence')
      .readDetectedPlans(projectId, worktreeId),
}));
// No daemon process in this golden: the detected-plan writes run the
// daemon's own core.plan.detected module in process over the same data root
// (CAN-9910), fed by main's own rule and repository reads as the daemon's
// sources, and keyed as the route keys them. A refusal crosses as the wire
// carries it: its payload, in the client error the route keeps as its cause.
jest.mock('../lib/daemon-plan-detected-write-route', () => {
  type Handler = (params: unknown, context: unknown) => Promise<unknown>;
  const route = jest.requireActual<typeof DetectedWriteRoute>(
    '../lib/daemon-plan-detected-write-route',
  );
  let handlers: Record<string, Handler> | undefined;
  function daemonHandlers(): Record<string, Handler> {
    if (handlers) return handlers;
    const { createCorePlanDetectedModule } = jest.requireActual<
      typeof CorePlans
    >('@canopy/core-runtime/node/plans/daemon-detected-plans');
    const { createDaemonPlanDetectedSources } = jest.requireActual<
      typeof DaemonPlanDetectedSources
    >('../../../../core-daemon/src/plan-detected-sources');
    const {
      desktopSharedCanopyJsonSource,
      desktopSharedWorkspaceConfigNormalizer,
    } = jest.requireActual<typeof DaemonCanopyJsonSource>(
      '../../../../core-daemon/src/canopy-json-source',
    );
    const paths = jest.requireActual<typeof Paths>('../lib/paths');
    // The daemon's own rule and checkout sources over this golden's data
    // root; only the fence's admission is the daemon fence golden's.
    const sources = createDaemonPlanDetectedSources({
      dataRoot: paths.getDataDir(),
      canopyJson: desktopSharedCanopyJsonSource,
      normalizer: desktopSharedWorkspaceConfigNormalizer,
      isGitRepo: async (directory): Promise<boolean> =>
        (await import('../lib/git')).isGitRepo(directory),
      admitKey: () => (): void => undefined,
    });
    const module = createCorePlanDetectedModule({
      dataRoot: paths.getDataDir(),
      writes: {
        rules: (scope) => sources.rules(scope),
        checkout: (scope) => sources.checkout(scope),
        admit: () => Promise.resolve(() => undefined),
      },
    });
    handlers = module.handlers.instructions as Record<string, Handler>;
    return handlers;
  }
  async function send(
    operation: 'core.plan.detected.scan' | 'core.plan.detected.update',
    params: unknown,
    caller: { principalId: string },
    idempotencyKey: string | undefined,
  ): Promise<never> {
    const { CanopyOperationError } = jest.requireActual<typeof CoreRuntime>(
      '@canopy/core-runtime',
    );
    const { CanopyClientError } = jest.requireActual<typeof CoreClient>(
      '@canopy/core-client',
    );
    try {
      return (await daemonHandlers()[operation](params, {
        requestId: `daemon-${operation}`,
        caller: {
          principalId: 'local-desktop-user',
          clientInstanceId: 'electron-main:plan-detected-writes',
          authorityId: 'golden-daemon',
          interfaceKind: 'desktop',
          grants: ['core.plan.write'],
        },
        metadata: {
          idempotencyKey: route.forwardedDetectedPlanKey(
            operation,
            caller.principalId,
            idempotencyKey ?? `unkeyed-${Math.random()}`,
          ),
        },
        signal: new AbortController().signal,
      })) as never;
    } catch (error) {
      throw error instanceof CanopyOperationError
        ? new CanopyOperationError(
            error.payload,
            new CanopyClientError(error.payload),
          )
        : error;
    }
  }
  return {
    ...route,
    sendPlanWriteOnDaemon: jest.fn(route.sendPlanWriteOnDaemon),
    scanDetectedPlansOnDaemon: (
      params: unknown,
      caller: { principalId: string },
      key: string | undefined,
    ): Promise<never> => send('core.plan.detected.scan', params, caller, key),
    updateDetectedPlanOnDaemon: (
      params: unknown,
      caller: { principalId: string },
      key: string | undefined,
    ): Promise<never> => send('core.plan.detected.update', params, caller, key),
  };
});
// Pass-through, so one case can fail a save partway (CAN-4165 PR 7c).
jest.mock('node:fs/promises', () => {
  const actual = jest.requireActual<typeof FsPromises>('node:fs/promises');
  return {
    ...actual,
    readFile: jest.fn(actual.readFile),
    rename: jest.fn(actual.rename),
    unlink: jest.fn(actual.unlink),
    writeFile: jest.fn(actual.writeFile),
  };
});
const windowSends: { channel: string; payload: unknown }[] = [];
jest.mock('../lib/main-process-logging', () => ({
  ...jest.requireActual<typeof MainProcessLogging>(
    '../lib/main-process-logging',
  ),
  logMainProcessWarn: jest.fn(),
}));
const broadcasts: { channel: string; payload: unknown }[] = [];
/** Every push to a window, in the order sent. */
const pushes: { channel: string; payload: unknown }[] = [];
jest.mock('../lib/window-send', () => ({
  sendToWindow: (_window: unknown, channel: string, payload: unknown): void => {
    windowSends.push({ channel, payload });
    pushes.push({ channel, payload });
  },
  sendToAllWindows: (channel: string, payload: unknown): void => {
    broadcasts.push({ channel, payload });
    pushes.push({ channel, payload });
  },
}));

// Sender 7 is a paired controller's bridge (web Remote Control or a paired
// window): its writes carry the pairing check, as a real bridge's do.
jest.mock('../remote-control/host/bridge-window', () => ({
  ...jest.requireActual<typeof BridgeWindow>(
    '../remote-control/host/bridge-window',
  ),
  remoteBridgeCommitGuard: (sender: {
    id: number;
  }): (() => boolean) | undefined =>
    sender.id === 7
      ? (): boolean => true
      : // Sender 9's pairing was revoked (CAN-9225).
        sender.id === 9
        ? (): boolean => false
        : undefined,
  // Sender 8 is another Remote Control window's bridge, not a one-window
  // session's.
  isRemoteBridgeSender: (sender: { id: number }): boolean =>
    sender.id === 7 || sender.id === 8,
  remoteBridgeHasLegacyEffort: (sender: { id: number }): boolean =>
    sender.id === 7 || sender.id === 8 || sender.id === 9,
  remoteBridgeIsOneWindow: (sender: { id: number }): boolean => sender.id === 7,
}));

// The proposal-mode writer reads its chat through chat state; one plan-mode
// tab stands in for it.
const mockProposalTabs: Record<string, unknown>[] = [];
// Which chat-state reads ran: getState also recovers the worktree's runtime.
const mockChatStateReads: string[] = [];
// The chats a plan import can tell, by id, and how many window sends had
// gone out at each write (CAN-9225).
const mockSendsAtChatWrite: number[] = [];
const mockOriginChats: Record<
  string,
  {
    readOnly?: boolean;
    pendingSystemInstructions?: { id: string; text: string }[];
  }
> = {};
jest.mock('../services/chat-state-service', () => ({
  // Chats are the daemon's (the CAN-9908 rows flip): main builds no chat
  // state service, so a plan explore chat goes by the daemon's route.
  getAdmittedChatStateService: (): null => null,
  getChatStateService: (): unknown => ({
    // Async, as the real one: a refusal before publishing rejects.
    updateCompatibilityTab: async (
      _scope: unknown,
      chatId: string,
      update: (tab: Record<string, unknown>) => Record<string, unknown> | null,
      _mutationId?: string,
      options?: { beforePublish?: () => void },
    ): Promise<{ updated: boolean }> => {
      await Promise.resolve();
      if (chatId === 'failing-chat')
        throw new Error('The chat store is closed.');
      const tab = mockOriginChats[chatId];
      const next = tab ? update({ id: chatId, ...tab }) : null;
      if (next) {
        options?.beforePublish?.();
        mockOriginChats[chatId] = next;
        mockSendsAtChatWrite.push(windowSends.length);
      }
      return { updated: next !== null };
    },
    getState: (): Promise<unknown> => {
      mockChatStateReads.push('getState');
      return Promise.resolve({ tabsFile: { tabs: mockProposalTabs } });
    },
    getCompatibilityTabs: (): Promise<unknown> => {
      mockChatStateReads.push('getCompatibilityTabs');
      return Promise.resolve({ tabs: mockProposalTabs });
    },
    retirePlanReview: (): Promise<boolean> => Promise.resolve(true),
    commitPlanExit: (): Promise<boolean> => Promise.resolve(true),
  }),
}));

function isPlansUpdatedEvent(
  value: unknown,
): value is TrackedPlansUpdatedEvent {
  return (
    typeof value === 'object' &&
    value !== null &&
    'change' in value &&
    'projectId' in value &&
    'worktreeId' in value
  );
}

const WORKSPACE_ID = 'golden-plans';
const COWORK_ID = 'golden-cowork';
// The seeded version-1 row's storage key: requests, the checkout and the
// plans file use it.
const WORKTREE_ID = 'golden-wt';
const WORKTREE_CREATED_AT = '2026-10-01T00:00:00.000Z';
// The row's worktree ID, derived from its storage key. Plans read through
// IPC carry it as their owner.
const WORKTREE_UUID = deriveWorktreeUuid(
  WORKSPACE_ID,
  WORKTREE_ID,
  WORKTREE_CREATED_AT,
);

let root: string;
let dataDir: string;
let worktreePath: string;
// One persistence module for every case, captured before any restart case
// loads an isolated copy.
let persistence: typeof PlanPersistence;
let dispatcher: DesktopCanopyDispatcher;
// The dispatcher's calls since the case began, without their spies' types.
let dispatcherCalls: { calls(): unknown[][]; clear(): void };
// Every state root this run could reach, so it never writes outside its temp root.
const STATE_DIR_VARS = [
  'CANOPY_DATA_DIR',
  'CANOPY_SECURE_DATA_DIR',
  'CANOPY_OUTPUT_DIR',
] as const;
const originalStateDirs = STATE_DIR_VARS.map(
  (name) => [name, process.env[name]] as const,
);

const RENDERER: CanopyCallerDescriptor = {
  principalId: 'local-desktop-user',
  clientInstanceId: 'electron-web-contents:1',
  authorityId: 'desktop-local',
  interfaceKind: 'desktop',
  grants: [],
};
// The caller the IPC handlers resolve for the next call: the renderer, or a
// paired controller's bridge.
let ipcCaller: CanopyCallerDescriptor = RENDERER;

function writeJson(path: string, value: unknown): void {
  mkdirSync(join(path, '..'), { recursive: true });
  writeFileSync(path, `${JSON.stringify(value, null, 2)}\n`);
}

beforeAll(async () => {
  root = realpathSync(mkdtempSync(join(tmpdir(), 'plan-lifecycle-golden-')));
  dataDir = join(root, 'data');
  process.env.CANOPY_DATA_DIR = dataDir;
  process.env.CANOPY_SECURE_DATA_DIR = join(root, 'secure');
  process.env.CANOPY_OUTPUT_DIR = join(root, 'output');
  const repo = join(root, 'repo');
  mkdirSync(repo, { recursive: true });
  worktreePath = join(
    dataDir,
    'workspaces',
    WORKSPACE_ID,
    'worktrees',
    WORKTREE_ID,
  );
  mkdirSync(worktreePath, { recursive: true });
  writeJson(join(dataDir, 'workspaces', 'index.json'), {
    version: 1,
    workspaces: [
      {
        id: WORKSPACE_ID,
        name: 'Plans',
        type: 'single-repo',
        color: '#38BDF8',
        collapsed: false,
        order: 0,
      },
      {
        id: COWORK_ID,
        name: 'Cowork',
        type: 'cowork',
        color: '#38BDF8',
        collapsed: false,
        order: 1,
      },
    ],
  });
  writeJson(join(dataDir, 'workspaces', WORKSPACE_ID, 'workspace.json'), {
    version: 1,
    type: 'single-repo',
    repoPath: repo,
    repos: [],
  });
  writeJson(join(dataDir, 'workspaces', WORKSPACE_ID, 'worktrees.json'), {
    version: 1,
    worktrees: [
      {
        id: WORKTREE_ID,
        branchName: 'golden',
        createdAt: WORKTREE_CREATED_AT,
      },
    ],
  });
  // Production fills the registry from the sidebar's index read; the
  // handlers' cowork and single-repo branches read only the registry.
  const registry = await import('../lib/workspace-registry');
  registry.registerWorkspaceTypes(
    new Map([
      [WORKSPACE_ID, 'single-repo'],
      [COWORK_ID, 'cowork'],
    ]),
  );
  expect(registry.isCoworkWorkspace(COWORK_ID)).toBe(true);
  expect(registry.getWorkspaceType(WORKSPACE_ID)).toBe('single-repo');
  const { createDesktopRuntime } =
    await import('../canopy-runtime/desktop-runtime');
  dispatcher = createDesktopRuntime({ shutdownTimeoutMs: 25 });
  const querySpy = jest.spyOn(dispatcher, 'query');
  const instructionSpy = jest.spyOn(dispatcher, 'instruction');
  dispatcherCalls = {
    calls: (): unknown[][] =>
      [...querySpy.mock.calls, ...instructionSpy.mock.calls].map(
        (call): unknown[] => [...call],
      ),
    clear: (): void => {
      querySpy.mockClear();
      instructionSpy.mockClear();
    },
  };
  const { registerPlansHandlers } = await import('../ipc/plans');
  registerPlansHandlers(
    () => null,
    dispatcher,
    () => ipcCaller,
  );
  const { registerDetectedPlansHandlers } =
    await import('../ipc/detected-plans');
  registerDetectedPlansHandlers(
    () => null,
    dispatcher,
    () => ipcCaller,
  );
  persistence = await import('../lib/plan-persistence');
});

afterAll(async () => {
  await dispatcher.shutdown();
  for (const [name, value] of originalStateDirs)
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  rmSync(root, { recursive: true, force: true });
});

beforeEach(() => {
  windowSends.length = 0;
  broadcasts.length = 0;
  dispatcherCalls.clear();
  ipcCaller = RENDERER;
});

/** The core.plan operations dispatched since the case began, with their callers. */
function dispatched(): { name: string; caller: unknown }[] {
  return dispatcherCalls
    .calls()
    .map((call) => {
      const [name, , options] = call;
      const caller =
        options && typeof options === 'object' && 'caller' in options
          ? options.caller
          : undefined;
      return { name: String(name), caller };
    })
    .filter(({ name }) => name.startsWith('core.plan.'));
}

function invoke<T>(channel: string, request: unknown): Promise<T> {
  const handler = handlers.get(channel);
  if (!handler) throw new Error(`No handler for ${channel}`);
  return Promise.resolve(handler({ sender: { id: 1 } }, request)) as Promise<T>;
}

const scope = { projectId: WORKSPACE_ID, worktreeId: WORKTREE_ID };

// Ids and clock values differ per run; the snapshot keeps their shape, and
// ids keep their relations through numbered placeholders.
function stable(value: unknown): unknown {
  const ids = new Map<string, string>();
  const id = (raw: string): string => {
    const placeholder = ids.get(raw) ?? `<id ${ids.size + 1}>`;
    ids.set(raw, placeholder);
    return placeholder;
  };
  // One placeholder for every time: writes inside one millisecond would
  // otherwise number differently from run to run. Order is asserted directly.
  const TIME = '<time>';
  const walk = (node: unknown, key?: string): unknown => {
    if (Array.isArray(node)) return node.map((item) => walk(item));
    if (node && typeof node === 'object')
      return Object.fromEntries(
        Object.entries(node).map(([k, v]) => [k, walk(v, k)]),
      );
    if (typeof node !== 'string') return node;
    if (/^\d{4}-\d{2}-\d{2}T/.test(node)) return TIME;
    if (
      key &&
      /(^id$|Id$)/.test(key) &&
      ![WORKSPACE_ID, WORKTREE_ID, WORKTREE_UUID, COWORK_ID].includes(node) &&
      // Sentinels such as __workspace_root__ are behaviour, not ids.
      !/^__\w+__$/.test(node)
    )
      return id(node);
    // A path under the temporary root reads the same on every platform;
    // other strings (plan content) are left as they are.
    return node.includes(root)
      ? node.split(root).join('<root>').replaceAll('\\', '/')
      : node;
  };
  return walk(value);
}

function must<T>(value: T | null | undefined): T {
  if (value === null || value === undefined)
    throw new Error('expected a value');
  return value;
}

const plansFile = (): string =>
  join(dataDir, 'workspaces', WORKSPACE_ID, 'plans', `${WORKTREE_ID}.json`);

describe('tracked plan lifecycle (CAN-4165 golden)', () => {
  let planId: string;

  it('creates, reads, lists, updates and deletes through IPC', async () => {
    const created = await invoke<TrackedPlanData>(
      IPC_CHANNELS.trackedPlansCreate,
      {
        ...scope,
        source: 'claude',
        content: '# Ship the golden\n\nFirst draft.',
      },
    );
    planId = created.id;
    const got = await invoke<TrackedPlanData | null>(
      IPC_CHANNELS.trackedPlansGet,
      { ...scope, planId },
    );
    const listed = await invoke<TrackedPlanData[]>(
      IPC_CHANNELS.trackedPlansList,
      scope,
    );
    const updated = await invoke<TrackedPlanData | null>(
      IPC_CHANNELS.trackedPlansUpdate,
      {
        ...scope,
        planId,
        content: '# Ship the golden\n\nSecond draft.',
      },
    );
    const retitled = await invoke<TrackedPlanData | null>(
      IPC_CHANNELS.trackedPlansUpdate,
      {
        ...scope,
        planId,
        title: 'Renamed',
      },
    );
    expect(got).toEqual(created);
    expect(listed.map((plan) => plan.id)).toEqual([planId]);
    expect(must(updated).latestRevisionNumber).toBe(
      created.latestRevisionNumber + 1,
    );
    expect(Date.parse(must(updated).updatedAt)).toBeGreaterThanOrEqual(
      Date.parse(created.updatedAt),
    );
    expect(
      stable({ created, updated, retitled, windowSends }),
    ).toMatchSnapshot();
    expect(
      stable(JSON.parse(readFileSync(plansFile(), 'utf8'))),
    ).toMatchSnapshot('plans file on disk');
  });

  it('keeps plan identity and order across a restart', async () => {
    const second = await invoke<TrackedPlanData>(
      IPC_CHANNELS.trackedPlansCreate,
      {
        ...scope,
        source: 'claude',
        content: '# Second plan',
      },
    );
    const before = await invoke<TrackedPlanData[]>(
      IPC_CHANNELS.trackedPlansList,
      scope,
    );
    // IPC reports the row's worktree ID as each plan's owner; persistence
    // keeps the owner as saved, so compare the restart with a stored read.
    const stored = await persistence.listTrackedPlans(
      WORKSPACE_ID,
      WORKTREE_ID,
    );
    expect(before.map((plan) => plan.worktreeId)).toEqual(
      before.map(() => WORKTREE_UUID),
    );
    let after: TrackedPlanData[] = [];
    await jest.isolateModulesAsync(async () => {
      const isolated = await import('../lib/plan-persistence');
      after = await isolated.listTrackedPlans(WORKSPACE_ID, WORKTREE_ID);
    });
    expect(after.map((plan) => plan.id)).toEqual(before.map((plan) => plan.id));
    expect(after).toEqual(stored);
    // As strict as before the UUID switch: the restarted read is the IPC
    // listing in full, with the owner as saved instead of projected.
    expect(after).toEqual(
      before.map((plan) => ({ ...plan, worktreeId: WORKTREE_ID })),
    );
    expect(before.map((plan) => plan.id)).toContain(second.id);
  });

  // The web keys a worktree's Activity rows by its ID, so a plan whose
  // record still names the old ID would be dropped there.
  it("lists and reads a pre-UUID plan for Remote Control under its worktree's ID", async () => {
    const { listPlans, readPlan } = await import('../services/plans-service');
    const stored = await persistence.listTrackedPlans(
      WORKSPACE_ID,
      WORKTREE_ID,
    );
    expect(stored.length).toBeGreaterThan(0);
    expect(stored.map((plan) => plan.worktreeId)).toEqual(
      stored.map(() => WORKTREE_ID),
    );
    const summaries = await listPlans({
      projectId: WORKSPACE_ID,
      worktreeId: WORKTREE_UUID,
    });
    expect(summaries.map((plan) => plan.planId)).toEqual(
      stored.map((plan) => plan.id),
    );
    expect(summaries.map((plan) => plan.worktreeLocalId)).toEqual(
      stored.map(() => WORKTREE_UUID),
    );
    const [first] = stored;
    const detail = await readPlan({
      projectId: WORKSPACE_ID,
      worktreeId: WORKTREE_UUID,
      planId: must(first).id,
    });
    expect(detail).toMatchObject({
      workspaceLocalId: WORKSPACE_ID,
      worktreeLocalId: WORKTREE_UUID,
      planId: must(first).id,
      content: must(first).content,
    });
  });

  // A paired one-window controller's plan cards read a few fields; the rest
  // of a plan stays on this computer (CAN-7777, CAN-8945). Another Remote
  // Control window opens plans from the same list, so it gets them whole.
  it("lists a paired one-window controller only a plan's card fields, and another Remote Control window and the main window the whole plan", async () => {
    // Imported, so the stored plan names the file it came from.
    writeFileSync(
      join(worktreePath, 'CARD.md'),
      '# Card fields\n\nFirst draft.',
    );
    const imported = await invoke<{ plan: TrackedPlanData | null }>(
      IPC_CHANNELS.trackedPlansImport,
      { ...scope, filePath: 'CARD.md', repoId: WORKSPACE_ID },
    );
    const created = must(imported.plan);
    await invoke(IPC_CHANNELS.trackedPlansUpdate, {
      ...scope,
      planId: created.id,
      content: '# Card fields\n\nSecond draft.',
      proposalRequestId: 'can-9481-current-proposal',
    });
    const list = async (senderId: number): Promise<TrackedPlanData> => {
      const handler = must(handlers.get(IPC_CHANNELS.trackedPlansList));
      const plans = (await handler(
        { sender: { id: senderId } },
        scope,
      )) as TrackedPlanData[];
      return must(plans.find((plan) => plan.id === created.id));
    };
    try {
      const whole = await list(1);
      const card = await list(7);
      expect(whole.revisions.length).toBeGreaterThan(0);
      expect(whole.sourceFilePath).toBeTruthy();
      expect(card).toEqual({
        id: whole.id,
        projectId: whole.projectId,
        worktreeId: whole.worktreeId,
        source: whole.source,
        title: whole.title,
        content: whole.content,
        reviewStatus: whole.reviewStatus,
        createdAt: whole.createdAt,
        updatedAt: whole.updatedAt,
        latestRevisionNumber: whole.latestRevisionNumber,
        latestProposalRequestId: 'can-9481-current-proposal',
        revisions: [],
        linkedExecutionIds: [],
      });
      // No earlier revision's text, and no file path, leaves this computer.
      expect(JSON.stringify(card)).not.toContain('First draft.');
      expect(card).not.toHaveProperty('sourceFilePath');
      expect(await list(8)).toEqual(whole);
    } finally {
      rmSync(join(worktreePath, 'CARD.md'), { force: true });
      await invoke(IPC_CHANNELS.trackedPlansDelete, {
        ...scope,
        planId: created.id,
      });
    }
  });

  it('sends no renderer event for a direct persistence write', async () => {
    await persistence.createTrackedPlan({
      ...scope,
      source: 'claude',
      content: '# Agent plan\n\nWritten by ExitPlanMode.',
    });
    expect(windowSends).toEqual([]);
  });

  it('imports a plan file from the worktree, without deduplication', async () => {
    writeFileSync(
      join(worktreePath, 'PLAN.md'),
      '# Imported plan\n\nFrom a file.',
    );
    const first = await invoke<{
      plan: TrackedPlanData | null;
      trackedPlanFilePath: string;
    }>(IPC_CHANNELS.trackedPlansImport, {
      ...scope,
      filePath: 'PLAN.md',
      repoId: WORKSPACE_ID,
    });
    const second = await invoke<{ plan: TrackedPlanData | null }>(
      IPC_CHANNELS.trackedPlansImport,
      {
        ...scope,
        filePath: 'PLAN.md',
        repoId: WORKSPACE_ID,
      },
    );
    expect(must(first.plan).id).not.toBe(must(second.plan).id);
    expect(
      stable({ first, windowSends: windowSends.map((s) => s.channel) }),
    ).toMatchSnapshot();
    await expect(
      invoke(IPC_CHANNELS.trackedPlansImport, {
        ...scope,
        filePath: '../outside.md',
        repoId: WORKSPACE_ID,
      }),
    ).rejects.toThrow('Plan import path must stay inside the worktree.');
    await expect(
      invoke(IPC_CHANNELS.trackedPlansImport, {
        ...scope,
        filePath: 'PLAN.md',
      }),
    ).rejects.toThrow();
  });

  it("queues an import's instruction for the chat it came from, built on the host (CAN-9225)", async () => {
    writeFileSync(join(worktreePath, 'PLAN.md'), '# Imported plan');
    mockOriginChats['origin-chat'] = {};
    const imported = await invoke<{ plan: TrackedPlanData | null }>(
      IPC_CHANNELS.trackedPlansImport,
      {
        ...scope,
        filePath: 'PLAN.md',
        repoId: WORKSPACE_ID,
        originChatId: 'origin-chat',
      },
    );
    const plan = must(imported.plan);
    const told = (): string[] =>
      (mockOriginChats['origin-chat']?.pendingSystemInstructions ?? []).map(
        ({ text }) => text,
      );
    const listPlans = (): Promise<TrackedPlanData[]> =>
      invoke<TrackedPlanData[]>(IPC_CHANNELS.trackedPlansList, scope);
    const instruction = `The user imported the plan document at ${must(plan.sourceFilePath)} as a tracked plan. Reference this plan when continuing.`;
    // Saved before the import answered, by the host: no window wrote it.
    expect(told()).toEqual([instruction]);
    // The plan's upsert went out as it committed, before the chat write.
    expect(windowSends.at(-1)?.channel).toBe(IPC_CHANNELS.trackedPlansUpdated);
    expect(mockSendsAtChatWrite.at(-1)).toBe(windowSends.length);

    // A file already tracked: the host returns that plan, imports nothing new
    // and tells the chat, from the plan's own source rather than the request.
    const before = (await listPlans()).length;
    const sendsBefore = windowSends.length;
    const existing = await invoke<{ plan: TrackedPlanData | null }>(
      IPC_CHANNELS.trackedPlansImport,
      { ...scope, alreadyTrackedPlanId: plan.id, originChatId: 'origin-chat' },
    );
    expect(must(existing.plan).id).toBe(plan.id);
    // A lookup sends no upsert, which could revive a plan deleted meanwhile.
    expect(windowSends.length).toBe(sendsBefore);
    expect((await listPlans()).length).toBe(before);
    expect(told()).toEqual([instruction, instruction]);

    // A chat id that isn't one is refused before anything is imported.
    await expect(
      invoke(IPC_CHANNELS.trackedPlansImport, {
        ...scope,
        filePath: 'PLAN.md',
        repoId: WORKSPACE_ID,
        originChatId: '../origin-chat',
      }),
    ).rejects.toThrow();
    expect((await listPlans()).length).toBe(before);

    // A read-only chat takes no instruction; a failed write, or a controller
    // unpaired before it commits, still answers the committed plan.
    mockOriginChats['read-only-chat'] = { readOnly: true };
    const tracked = { ...scope, alreadyTrackedPlanId: plan.id };
    const answered = async (
      originChatId: string,
      senderId = 1,
    ): Promise<string | undefined> => {
      const handler = must(handlers.get(IPC_CHANNELS.trackedPlansImport));
      const reply = (await handler(
        { sender: { id: senderId } },
        { ...tracked, originChatId },
      )) as { plan: TrackedPlanData | null };
      return reply.plan?.id;
    };
    expect(await answered('read-only-chat')).toBe(plan.id);
    expect(mockOriginChats['read-only-chat']).toEqual({ readOnly: true });
    expect(await answered('failing-chat')).toBe(plan.id);
    expect(await answered('origin-chat', 9)).toBe(plan.id);
    expect(told()).toEqual([instruction, instruction]);
    delete mockOriginChats['read-only-chat'];
    delete mockOriginChats['origin-chat'];
  });

  it('sends an older host only the import it can serve (CAN-9225)', async () => {
    // A host that doesn't announce planImportInstruction ignores the origin
    // chat; with no file path it would open its file dialog.
    writeFileSync(join(worktreePath, 'PLAN.md'), '# Older host plan');
    mockOriginChats['origin-chat'] = {};
    const listPlans = (): Promise<TrackedPlanData[]> =>
      invoke<TrackedPlanData[]>(IPC_CHANNELS.trackedPlansList, scope);
    const hostCalls: unknown[] = [];
    const send = async (
      request: unknown,
    ): Promise<{ plan: TrackedPlanData | null }> => {
      const legacy = planImportForLegacyHost(request);
      if ('reply' in legacy) return legacy.reply;
      hostCalls.push(legacy.forward);
      return invoke(IPC_CHANNELS.trackedPlansImport, legacy.forward);
    };
    const before = (await listPlans()).length;
    const imported = await send({
      ...scope,
      filePath: 'PLAN.md',
      repoId: WORKSPACE_ID,
      originChatId: 'origin-chat',
    });
    const plan = must(imported.plan);
    expect(hostCalls).toEqual([
      { ...scope, filePath: 'PLAN.md', repoId: WORKSPACE_ID },
    ]);
    // Already tracked: nothing is sent, so no dialog and no second plan.
    expect(
      await send({
        ...scope,
        alreadyTrackedPlanId: plan.id,
        originChatId: 'origin-chat',
      }),
    ).toEqual({ plan: null, trackedPlanFilePath: '' });
    expect(hostCalls).toHaveLength(1);
    expect((await listPlans()).length).toBe(before + 1);
    // The known limit: an older host's chat gets no instruction.
    expect(mockOriginChats['origin-chat']).toEqual({});
    delete mockOriginChats['origin-chat'];
  });

  it('refuses writes in a shared-container recipient scope', async () => {
    const viewer = {
      projectId: SHARED_CONTAINER_VIEWER_PROJECT_ID,
      worktreeId: WORKTREE_ID,
    };
    for (const [channel, request] of [
      [
        IPC_CHANNELS.trackedPlansCreate,
        { ...viewer, source: 'claude', content: 'x' },
      ],
      [IPC_CHANNELS.trackedPlansUpdate, { ...viewer, planId, content: 'x' }],
      [IPC_CHANNELS.trackedPlansDelete, { ...viewer, planId }],
      // An import's instruction for a published chat (CAN-9225).
      [
        IPC_CHANNELS.trackedPlansImport,
        {
          ...viewer,
          alreadyTrackedPlanId: planId,
          originChatId: 'origin-chat',
        },
      ],
    ] as const)
      await expect(invoke(channel, request)).rejects.toThrow(
        'Shared-container recipient workspaces are read-only',
      );
  });

  it('lists no plans for a cowork workspace', async () => {
    await expect(
      invoke(IPC_CHANNELS.trackedPlansList, {
        projectId: COWORK_ID,
        worktreeId: WORKTREE_ID,
      }),
    ).resolves.toEqual([]);
  });

  it('records what a stale concurrent update does today', async () => {
    const [a, b] = await Promise.all([
      invoke<TrackedPlanData | null>(IPC_CHANNELS.trackedPlansUpdate, {
        ...scope,
        planId,
        content: 'Edit A',
      }),
      invoke<TrackedPlanData | null>(IPC_CHANNELS.trackedPlansUpdate, {
        ...scope,
        planId,
        content: 'Edit B',
      }),
    ]);
    const final = await invoke<TrackedPlanData | null>(
      IPC_CHANNELS.trackedPlansGet,
      { ...scope, planId },
    );
    // Both writes land as revisions under the file lock; the later one wins.
    expect(must(final).content).toBe(must(b).content);
    expect(must(b).latestRevisionNumber).toBe(must(a).latestRevisionNumber + 1);
  });

  it("removes a worktree's plans and reinstalls them on restore", async () => {
    const before = await persistence.listTrackedPlans(
      WORKSPACE_ID,
      WORKTREE_ID,
    );
    const archived = JSON.parse(readFileSync(plansFile(), 'utf8')) as {
      plans: TrackedPlanData[];
    };
    await persistence.deleteTrackedPlansForWorktree(WORKSPACE_ID, WORKTREE_ID);
    expect(
      await persistence.listTrackedPlans(WORKSPACE_ID, WORKTREE_ID),
    ).toEqual([]);
    await persistence.installRestoredTrackedPlans(
      WORKSPACE_ID,
      WORKTREE_ID,
      archived.plans,
    );
    expect(
      (await persistence.listTrackedPlans(WORKSPACE_ID, WORKTREE_ID)).map(
        (p) => p.id,
      ),
    ).toEqual(before.map((p) => p.id));
  });

  // CAN-4165 PR 4b-2 pins what the worktree lifecycle writers announce, as
  // they always have: removing a worktree's plans announces nothing, and
  // installing restored plans fires one tracked-plans write and nothing else.
  // Install has always replaced the destination file without reading it, so
  // it also replaces a file that can't be read.
  it("clears a worktree's plans silently and installs restored plans with one write event", async () => {
    const other = { projectId: WORKSPACE_ID, worktreeId: 'golden-wt-restore' };
    const file = join(
      dataDir,
      'workspaces',
      WORKSPACE_ID,
      'plans',
      `${other.worktreeId}.json`,
    );
    await invoke(IPC_CHANNELS.trackedPlansCreate, {
      ...other,
      source: 'claude',
      content: '# Before the split',
    });
    const archived = JSON.parse(readFileSync(plansFile(), 'utf8')) as {
      plans: TrackedPlanData[];
    };
    const { getExecutionObservabilityIngest } =
      await import('../observability/ingest');
    const usage = jest
      .spyOn(getExecutionObservabilityIngest(), 'recordUsageMetricEvent')
      .mockImplementation(() => undefined);
    const writes: { projectId: string; worktreeId: string; file: unknown }[] =
      [];
    const onWrite = (
      projectId: string,
      worktreeId: string,
      written: unknown,
    ): void => {
      writes.push({ projectId, worktreeId, file: written });
    };
    const contentChanges: unknown[] = [];
    const onContent = (plan: TrackedPlanData): void => {
      contentChanges.push(plan.id);
    };
    const shareChanges: unknown[] = [];
    const onShare = (plan: TrackedPlanData): void => {
      shareChanges.push(plan.id);
    };
    persistence.addTrackedPlansWriteListener(onWrite);
    persistence.addPlanContentChangeListener(onContent);
    persistence.addPlanShareChangeListener(onShare);
    windowSends.length = 0;
    broadcasts.length = 0;
    try {
      await persistence.deleteTrackedPlansForWorktree(
        other.projectId,
        other.worktreeId,
      );
      expect(() => readFileSync(file, 'utf8')).toThrow();
      expect(writes).toEqual([]);

      await persistence.installRestoredTrackedPlans(
        other.projectId,
        other.worktreeId,
        [],
      );
      expect(() => readFileSync(file, 'utf8')).toThrow();
      expect(writes).toEqual([]);

      await persistence.installRestoredTrackedPlans(
        other.projectId,
        other.worktreeId,
        archived.plans,
      );
      const installed = archived.plans.map((plan) => ({
        ...plan,
        projectId: other.projectId,
        worktreeId: other.worktreeId,
      }));
      expect(readFileSync(file, 'utf8')).toBe(
        JSON.stringify({ version: 1, plans: installed }, null, 2),
      );
      expect(writes).toEqual([
        { ...other, file: { version: 1, plans: installed } },
      ]);

      const damaged = '{"version":1,"plans":[{"id":"cut-off';
      writeFileSync(file, damaged);
      await persistence.installRestoredTrackedPlans(
        other.projectId,
        other.worktreeId,
        archived.plans,
      );
      expect(readFileSync(file, 'utf8')).toBe(
        JSON.stringify({ version: 1, plans: installed }, null, 2),
      );
      expect(writes).toHaveLength(2);

      expect(usage).not.toHaveBeenCalled();
      expect(contentChanges).toEqual([]);
      expect(shareChanges).toEqual([]);
      expect(windowSends).toEqual([]);
      expect(broadcasts).toEqual([]);
    } finally {
      persistence.removeTrackedPlansWriteListener(onWrite);
      persistence.removePlanContentChangeListener(onContent);
      persistence.removePlanShareChangeListener(onShare);
      usage.mockRestore();
    }
  });

  // Changed on purpose in CAN-9910 (Ruling 9798, one path per op). The
  // daemon is the plans file's only writer: when it refuses a worktree's
  // clear, main no longer removes the file itself. The refusal reaches the
  // caller and the plans stay on disk for a later clear.
  it("leaves a worktree's plans in place when the daemon refuses the clear", async () => {
    const other = { projectId: WORKSPACE_ID, worktreeId: 'golden-wt-refused' };
    const file = join(
      dataDir,
      'workspaces',
      WORKSPACE_ID,
      'plans',
      `${other.worktreeId}.json`,
    );
    await invoke(IPC_CHANNELS.trackedPlansCreate, {
      ...other,
      source: 'claude',
      content: '# Kept on refusal',
    });
    const kept = readFileSync(file, 'utf8');
    const route = await import('../lib/daemon-plan-write-route');
    const refused = new CanopyOperationError({
      kind: 'unavailable',
      message:
        "Couldn't save the plan because the app's background service is unavailable. Try again in a moment.",
      retry: { kind: 'never' },
    });
    const write = jest.mocked(route.writePlanRecordOnDaemon);
    write.mockClear();
    write.mockRejectedValueOnce(refused);
    await expect(
      persistence.deleteTrackedPlansForWorktree(
        other.projectId,
        other.worktreeId,
      ),
    ).rejects.toBe(refused);
    expect(write).toHaveBeenCalledTimes(1);
    expect(write).toHaveBeenCalledWith({
      scope: other,
      write: { kind: 'clear' },
    });
    expect(readFileSync(file, 'utf8')).toBe(kept);
    await persistence.deleteTrackedPlansForWorktree(
      other.projectId,
      other.worktreeId,
    );
    expect(() => readFileSync(file, 'utf8')).toThrow();
  });

  // Changed on purpose in CAN-4165 PR 3b. Desktop used to store a plan with
  // a source its reader rejects, and the reader then treated the whole
  // worktree's plans file as empty. The core.plan engine refuses the write.
  it("refuses a plan with an unknown source and keeps the worktree's plans", async () => {
    const other = {
      projectId: WORKSPACE_ID,
      worktreeId: 'golden-wt-unknown-source',
    };
    await invoke(IPC_CHANNELS.trackedPlansCreate, {
      ...other,
      source: 'claude',
      content: '# Kept',
    });
    await expect(
      invoke(IPC_CHANNELS.trackedPlansCreate, {
        ...other,
        source: 'manual',
        content: '# Unknown source',
      }),
    ).rejects.toThrow('Unknown plan source: manual');
    const plans = await invoke<TrackedPlanData[]>(
      IPC_CHANNELS.trackedPlansList,
      other,
    );
    expect(plans.map((plan) => plan.content)).toEqual(['# Kept']);
  });

  // Changed on purpose in CAN-4165 PR 3b. A write over a plans file that
  // could not be read used to replace it with only the new plan, losing the
  // others for good. Reads still show nothing; writes now leave it alone.
  it('refuses to write over an unreadable plans file and leaves it as it is', async () => {
    const other = { projectId: WORKSPACE_ID, worktreeId: 'golden-wt-damaged' };
    const file = join(
      dataDir,
      'workspaces',
      WORKSPACE_ID,
      'plans',
      `${other.worktreeId}.json`,
    );
    mkdirSync(join(file, '..'), { recursive: true });
    const damaged = '{"version":1,"plans":[{"id":"cut-off';
    writeFileSync(file, damaged);
    await expect(
      invoke(IPC_CHANNELS.trackedPlansCreate, {
        ...other,
        source: 'claude',
        content: '# New',
      }),
    ).rejects.toThrow(
      "This worktree's plans could not be read, so they were left unchanged.",
    );
    expect(readFileSync(file, 'utf8')).toBe(damaged);
    await expect(invoke(IPC_CHANNELS.trackedPlansList, other)).resolves.toEqual(
      [],
    );
  });

  // CAN-6666: one record the reader rejects used to hide every plan in its
  // worktree. Reads now skip and report it; writes still refuse the file.
  it('lists the readable plans beside a malformed record, tells the person, and still refuses writes (CAN-6666)', async () => {
    const other = {
      projectId: WORKSPACE_ID,
      worktreeId: 'golden-wt-malformed-record',
    };
    await invoke(IPC_CHANNELS.trackedPlansCreate, {
      ...other,
      source: 'claude',
      content: '# Readable',
    });
    const file = join(
      dataDir,
      'workspaces',
      WORKSPACE_ID,
      'plans',
      `${other.worktreeId}.json`,
    );
    const state = JSON.parse(readFileSync(file, 'utf8')) as {
      plans: unknown[];
    };
    state.plans.push({ id: 'plan-malformed', source: 'claude' });
    writeJson(file, state);
    const written = readFileSync(file, 'utf8');
    jest.mocked(logMainProcessWarn).mockClear();

    const plans = await invoke<TrackedPlanData[]>(
      IPC_CHANNELS.trackedPlansList,
      other,
    );
    expect(plans.map((plan) => plan.content)).toEqual(['# Readable']);
    expect(jest.mocked(logMainProcessWarn)).toHaveBeenCalledWith(
      expect.stringContaining('skipped 1 unreadable plan record'),
      expect.objectContaining({ worktreeId: other.worktreeId, skipped: 1 }),
    );
    // The Plans view's read carries the count, so the person is told.
    await expect(
      invoke(IPC_CHANNELS.trackedPlansListWithSkipped, other),
    ).resolves.toEqual({
      plans: [expect.objectContaining({ content: '# Readable' })],
      skipped: 1,
    });
    await expect(
      invoke(IPC_CHANNELS.trackedPlansListWithSkipped, scope),
    ).resolves.not.toHaveProperty('skipped');
    await expect(
      invoke(IPC_CHANNELS.trackedPlansCreate, {
        ...other,
        source: 'claude',
        content: '# New',
      }),
    ).rejects.toThrow(
      "This worktree's plans could not be read, so they were left unchanged.",
    );
    expect(readFileSync(file, 'utf8')).toBe(written);
  });

  // A Copilot plan used to hide every plan in its worktree from reads: the
  // reader did not know the `copilot` source the writers use.
  it('lists a Copilot plan beside the others', async () => {
    const other = {
      projectId: WORKSPACE_ID,
      worktreeId: 'golden-wt-copilot',
    };
    for (const source of ['claude', 'copilot'] as const)
      await invoke(IPC_CHANNELS.trackedPlansCreate, {
        ...other,
        source,
        content: `# From ${source}`,
      });
    const plans = await invoke<TrackedPlanData[]>(
      IPC_CHANNELS.trackedPlansList,
      other,
    );
    expect(plans.map((plan) => plan.source).sort()).toEqual([
      'claude',
      'copilot',
    ]);
  });

  // An Antigravity (Google) plan could not be saved: core.plan refused the
  // `antigravity` source its chats write with.
  it('creates an Antigravity plan and reads it back', async () => {
    const other = {
      projectId: WORKSPACE_ID,
      worktreeId: 'golden-wt-antigravity',
    };
    const created = await invoke<TrackedPlanData>(
      IPC_CHANNELS.trackedPlansCreate,
      { ...other, source: 'antigravity', content: '# From antigravity' },
    );
    expect(created.source).toBe('antigravity');
    const plans = await invoke<TrackedPlanData[]>(
      IPC_CHANNELS.trackedPlansList,
      other,
    );
    expect(plans.map((plan) => [plan.id, plan.source])).toEqual([
      [created.id, 'antigravity'],
    ]);
  });

  it('detects plan files once, then updates and lists them', async () => {
    const request = {
      ...scope,
      chatId: 'golden-chat',
      // Built-in rules: `**/plan.md` and `docs/superpowers/specs/*.md`,
      // minus `*-design.md`. Uppercase PLAN.md is not a plan file.
      candidatePaths: [
        'plan.md',
        'docs/superpowers/specs/rollout.md',
        'docs/superpowers/specs/rollout-design.md',
        'PLAN.md',
        'src/index.ts',
        '../escape/plan.md',
      ],
    };
    const first = await invoke<{
      entries: unknown[];
      newlyDetected: { id: string }[];
    }>(IPC_CHANNELS.detectedPlansScan, request);
    const again = await invoke<{ newlyDetected: unknown[] }>(
      IPC_CHANNELS.detectedPlansScan,
      request,
    );
    expect(first.newlyDetected.length).toBeGreaterThan(0);
    expect(again.newlyDetected).toEqual([]);
    const detectedSends = windowSends.filter(
      (s) => s.channel === IPC_CHANNELS.detectedPlansUpdated,
    ).length;
    const updated = first.newlyDetected.length
      ? await invoke(IPC_CHANNELS.detectedPlansUpdate, {
          ...scope,
          entryId: first.newlyDetected[0].id,
          status: 'dismissed',
        })
      : [];
    const listed = await invoke(IPC_CHANNELS.detectedPlansList, scope);
    const cowork = await invoke(IPC_CHANNELS.detectedPlansList, {
      projectId: COWORK_ID,
      worktreeId: WORKTREE_ID,
    });
    expect(
      stable({ first, updated, listed, cowork, detectedSends }),
    ).toMatchSnapshot();
  });

  // CAN-9910: the daemon merges comment threads, and pulls a shared plan's
  // Cloud threads with its own account; main merges and fetches nothing.
  // tracked-plans:save-comments and the agent reply send
  // core.plan.comments.save; tracked-plans:refresh-comments sends
  // core.plan.comments.refresh.
  it('saves, replies to and refreshes comment threads through the daemon', async () => {
    const account = await import('../lib/canopy-cloud-account-store');
    await signIn('account-a');
    const other = { projectId: WORKSPACE_ID, worktreeId: 'golden-wt-comments' };
    const plan = await invoke<TrackedPlanData>(
      IPC_CHANNELS.trackedPlansCreate,
      { ...other, source: 'claude', content: '# Plan\n\nShip it.' },
    );
    const asked = {
      id: 'c1',
      author: 'user' as const,
      body: 'Why?',
      createdAt: '2026-01-01T00:00:00.000Z',
    };
    const thread = {
      id: 't1',
      status: 'open' as const,
      createdAt: '2026-01-01T00:00:00.000Z',
      anchor: { quote: 'Ship it.' },
      anchorState: 'matched' as const,
      comments: [asked],
    };
    const draft = {
      ...thread,
      id: 't-draft',
      comments: [{ ...asked, id: 'c-draft', staged: true }],
    };
    const save = (commentThreads: unknown[]): Promise<TrackedPlanData | null> =>
      invoke(IPC_CHANNELS.trackedPlansSaveComments, {
        ...other,
        planId: plan.id,
        commentThreads,
      });
    expect((await save([thread, draft]))?.commentThreads).toEqual([
      thread,
      draft,
    ]);
    await expect(
      invoke(IPC_CHANNELS.trackedPlansSaveComments, {
        ...other,
        planId: plan.id,
        commentThreads: [{ id: 't2' }],
      }),
    ).rejects.toThrow('Invalid plan comment threads payload.');

    // The agent tool may not answer a thread the owner hasn't submitted.
    await expect(
      persistence.appendPlanCommentReply({
        ...other,
        planId: plan.id,
        threadId: 't-draft',
        body: 'Early.',
        requireSubmittedThread: true,
      }),
    ).resolves.toEqual({
      ok: false,
      reason: 'not-submitted',
      error: 'Comment thread has not been submitted.',
    });
    await expect(
      persistence.appendPlanCommentReply({
        ...other,
        planId: plan.id,
        threadId: 'missing',
        body: 'Lost.',
      }),
    ).resolves.toEqual({ ok: false, error: 'Comment thread not found.' });
    // A thread stored before threads were checked (a Cloud anchor with
    // `lineStart: -1`) comes back in every save: a new draft is still saved,
    // with only the refused field dropped.
    const legacy = {
      ...thread,
      id: 't-legacy',
      anchor: { quote: 'Old', lineStart: -1 },
      comments: [{ ...asked, id: 'c-legacy', staged: true }],
    };
    expect((await save([thread, legacy, draft]))?.commentThreads).toEqual([
      thread,
      { ...legacy, anchor: { quote: 'Old' } },
      draft,
    ]);
    // Drop the draft: the renderer's save removes a thread it no longer has.
    expect((await save([thread]))?.commentThreads).toEqual([thread]);

    const replied = await persistence.appendPlanCommentReply({
      ...other,
      planId: plan.id,
      threadId: 't1',
      body: 'Because.',
      resolve: true,
      requireSubmittedThread: true,
    });
    expect(replied.ok).toBe(true);
    const reply = must(replied.plan?.commentThreads?.[0]?.comments[1]);
    expect(replied.plan?.commentThreads).toEqual([
      { ...thread, status: 'resolved', comments: [asked, reply] },
    ]);
    expect(reply).toMatchObject({ author: 'agent', body: 'Because.' });

    const refresh = (): Promise<TrackedPlanData | null> =>
      invoke(IPC_CHANNELS.trackedPlansRefreshComments, {
        ...other,
        planId: plan.id,
      });
    // A plan that isn't shared is answered as it is, with no Cloud read.
    expect((await refresh())?.commentThreads).toEqual(
      replied.plan?.commentThreads,
    );
    expect(mockPullComments).not.toHaveBeenCalled();

    await persistence.setTrackedPlanShareState(
      other.projectId,
      other.worktreeId,
      plan.id,
      {
        serverId: 'cloud',
        remoteId: 'remote-1',
        shareScope: 'private',
        syncStatus: 'synced',
      },
    );
    const teammate = {
      id: 'c3',
      author: 'remote',
      remoteAuthor: { userId: 'u1', displayName: 'Ana' },
      body: 'Agreed.',
      createdAt: '2026-01-03T00:00:00.000Z',
    };
    mockPullComments.mockResolvedValueOnce({
      commentThreads: [
        { ...thread, status: 'open', comments: [asked, teammate] },
      ],
    });
    windowSends.length = 0;
    const refreshed = await refresh();
    expect(mockPullComments).toHaveBeenCalledWith('remote-1');
    // The Cloud owns the status; every local comment stays, in time order.
    expect(refreshed?.commentThreads).toEqual([
      { ...thread, status: 'open', comments: [asked, teammate, reply] },
    ]);
    expect(windowSends).toEqual([
      {
        channel: IPC_CHANNELS.trackedPlansUpdated,
        payload: { ...other, plan: refreshed },
      },
    ]);
    const stored = JSON.parse(
      readFileSync(
        join(
          dataDir,
          'workspaces',
          WORKSPACE_ID,
          'plans',
          'golden-wt-comments.json',
        ),
        'utf8',
      ),
    ) as { plans: TrackedPlanData[] };
    expect(stored.plans[0]?.commentThreads).toEqual(refreshed?.commentThreads);

    // Nothing new: no write and no update.
    mockPullComments.mockResolvedValueOnce({
      commentThreads: [
        { ...thread, status: 'open', comments: [asked, teammate] },
      ],
    });
    windowSends.length = 0;
    expect(await refresh()).toEqual(refreshed);
    expect(windowSends).toEqual([]);

    // A share push's answered threads merge with no Cloud read; an answer
    // for another share, or one pushed as an account no longer signed in,
    // is not merged.
    mockPullComments.mockClear();
    const resolved = [
      { ...thread, status: 'resolved' as const, comments: [asked] },
    ];
    const push = (
      remoteId: string,
      accountId: string,
    ): ReturnType<typeof persistence.refreshTrackedPlanComments> =>
      persistence.refreshTrackedPlanComments(
        other.projectId,
        other.worktreeId,
        plan.id,
        { remoteId, commentThreads: resolved, accountId },
      );
    expect((await push('remote-old', 'account-a'))?.changed).toBe(false);
    await signIn('account-b');
    windowSends.length = 0;
    const switched = await push('remote-1', 'account-a');
    expect(switched?.changed).toBe(false);
    expect(switched?.plan.commentThreads).toEqual(refreshed?.commentThreads);
    await account.clearCanopyCloudAccount();
    expect((await push('remote-1', 'account-a'))?.changed).toBe(false);
    expect(windowSends).toEqual([]);
    await signIn('account-a');
    const pushed = await push('remote-1', 'account-a');
    expect(mockPullComments).not.toHaveBeenCalled();
    expect(pushed?.changed).toBe(true);
    expect(pushed?.plan.commentThreads).toEqual([
      { ...thread, status: 'resolved', comments: [asked, teammate, reply] },
    ]);

    // A burst of refreshes while a Cloud read is slow: one read runs, and
    // every later signal joins the one read waiting behind it.
    let answer: (value: unknown) => void = () => undefined;
    mockPullComments.mockClear();
    mockPullComments.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          answer = resolve;
        }),
    );
    const body = { commentThreads: [] };
    mockPullComments.mockResolvedValue(body);
    const first = refresh();
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(mockPullComments).toHaveBeenCalledTimes(1);
    // The slow read holds no lock on the plans file: a save goes through.
    let saved = false;
    const saving = save(must(pushed?.plan.commentThreads)).then((result) => {
      saved = true;
      return result;
    });
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(saved).toBe(true);
    await saving;
    const burst = [first, ...Array.from({ length: 5 }, () => refresh())];
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(mockPullComments).toHaveBeenCalledTimes(1);
    answer(body);
    await Promise.all(burst);
    expect(mockPullComments).toHaveBeenCalledTimes(2);

    // An account switch while a pull is in flight: the pull began as A, so
    // its read is dropped, not written, once B is signed in.
    mockPullComments.mockReset();
    mockPullComments.mockResolvedValueOnce({ commentThreads: [] });
    const beforeSwitch = must(await refresh()).commentThreads;
    mockPullComments.mockClear();
    let answerA: (value: unknown) => void = () => undefined;
    mockPullComments.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          answerA = resolve;
        }),
    );
    windowSends.length = 0;
    const pulledAsA = refresh();
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(mockPullComments).toHaveBeenCalledTimes(1);
    // Pause a real credential read after it acquired A's bytes. Let B
    // commit through the account queue before allowing the read to refill.
    const { getCanopyCloudAccountFilePath } = await import('../lib/paths');
    const { readFile } = await import('node:fs/promises');
    const bytes = readFileSync(getCanopyCloudAccountFilePath());
    const held = Promise.withResolvers<typeof bytes>();
    account.invalidateCanopyCloudAccountCache();
    jest.mocked(readFile).mockImplementationOnce(() => held.promise);
    const stale = account.loadCanopyCloudAccount();
    await signIn('account-b');
    expect(account.peekCanopyCloudAccountId()).toBe('account-b');
    held.resolve(bytes);
    await stale;
    const fromA = {
      ...teammate,
      id: 'c-from-a',
      body: 'Only account A may see this.',
    };
    answerA({
      commentThreads: [
        { ...thread, status: 'open', comments: [asked, teammate, fromA] },
      ],
    });
    const dropped = await pulledAsA;
    expect(account.peekCanopyCloudAccountId()).toBe('account-b');
    expect(dropped?.commentThreads).toEqual(beforeSwitch);
    expect(windowSends).toEqual([]);
    const storedAfterSwitch = JSON.parse(
      readFileSync(
        join(
          dataDir,
          'workspaces',
          WORKSPACE_ID,
          'plans',
          'golden-wt-comments.json',
        ),
        'utf8',
      ),
    ) as { plans: TrackedPlanData[] };
    expect(JSON.stringify(storedAfterSwitch)).not.toContain('c-from-a');
    await signIn('account-a');
    mockPullComments.mockReset();
  });

  it('revokes a late comment rename before queued sign-out commits', async () => {
    const account = await import('../lib/canopy-cloud-account-store');
    await signIn('account-a');
    const target = {
      projectId: WORKSPACE_ID,
      worktreeId: 'golden-late-comments',
    };
    const plan = await invoke<TrackedPlanData>(
      IPC_CHANNELS.trackedPlansCreate,
      { ...target, source: 'claude', content: '# Plan' },
    );
    await persistence.setTrackedPlanShareState(
      target.projectId,
      target.worktreeId,
      plan.id,
      {
        serverId: 'cloud',
        remoteId: 'remote-1',
        shareScope: 'private',
        syncStatus: 'synced',
      },
    );
    const file = (
      await import('../lib/resolve-worktree')
    ).resolveTrackedPlansFilePath(target.projectId, target.worktreeId);
    const before = readFileSync(file, 'utf8');
    // Separate daemon module graph, so its per-file lock is independent.
    type Reads = typeof DaemonPlanReads;
    let reads!: Reads;
    jest.isolateModules(() => {
      reads = jest.requireActual<Reads>(
        '@canopy/core-runtime/node/plans/daemon-plan-reads',
      );
    });
    const module = reads.createCorePlanReadModule({
      dataRoot: dataDir,
      writes: { admitKey: () => (): void => undefined },
      sharedPlans: {
        apiPrefix: '/api',
        requests: {
          current: () =>
            Promise.resolve({
              kind: 'ready',
              accountId: 'account-a',
              credentialGeneration: 1,
            }),
          request: jest.fn(),
          onAccountChanged: () => (): void => undefined,
        },
      },
    });
    const handler = module.handlers.instructions['core.plan.comments.refresh'];
    const reached = Promise.withResolvers<void>();
    const resume = Promise.withResolvers<void>();
    const lost = Promise.withResolvers<never>();
    const actual = jest.requireActual<typeof FsPromises>('node:fs/promises');
    jest.mocked(rename).mockImplementation(async (from, to) => {
      if (to !== file) return actual.rename(from, to);
      reached.resolve();
      await resume.promise;
      return actual.rename(from, to);
    });
    const env = await setupPlanRouteEnv(Promise.resolve(filesCtx(dataDir)));
    try {
      const route = await import('../lib/daemon-plan-write-route');
      jest
        .mocked(route.refreshCommentsOnDaemon)
        .mockImplementationOnce(env.actualRoute.refreshCommentsOnDaemon);
      const transport = await import('../lib/daemon-plan-detected-write-route');
      let daemon: Promise<unknown> | undefined;
      jest
        .mocked(transport.sendPlanWriteOnDaemon)
        .mockImplementationOnce(
          async (_route, operation, caller, _key, _signal, _deadline, send) =>
            send(
              {
                instruction: (
                  _op: string,
                  params: unknown,
                  options: {
                    metadata: Parameters<typeof handler>[1]['metadata'];
                  },
                ) => {
                  daemon = Promise.resolve(
                    handler(params, {
                      caller: {
                        ...caller,
                        interfaceKind: 'desktop',
                        authorityId: 'golden-daemon',
                        clientInstanceId: 'electron-main:plan-detected-writes',
                        grants: ['core.plan.write'],
                      },
                      requestId: operation,
                      metadata: options.metadata,
                      signal: new AbortController().signal,
                    }),
                  );
                  return Promise.race([daemon, lost.promise]);
                },
              } as never,
              {
                metadata: {
                  idempotencyKey: 'golden-late',
                  deadlineAt: '2999-01-01T00:00:00.000Z',
                },
                signal: new AbortController().signal,
              },
            ),
        );
      const pending = persistence.refreshTrackedPlanComments(
        target.projectId,
        target.worktreeId,
        plan.id,
        {
          remoteId: 'remote-1',
          accountId: 'account-a',
          commentThreads: [
            {
              id: 'late',
              status: 'open',
              createdAt: '2026-01-01T00:00:00.000Z',
              anchor: { quote: 'Plan' },
              anchorState: 'matched',
              comments: [
                {
                  id: 'secret-a',
                  author: 'user',
                  body: 'A only',
                  createdAt: '2026-01-01T00:00:00.000Z',
                },
              ],
            },
          ],
        },
      );
      await Promise.race([
        reached.promise,
        pending.then(() => {
          throw new Error('did not reach rename');
        }),
      ]);
      // A queued operation would enter on the next microtask without the
      // real fence, even if the filesystem has not completed sign-out yet.
      let entered = false;
      const queued = account.withCanopyCloudAccountFence(() => {
        entered = true;
        return Promise.resolve();
      });
      const signOut = account.clearCanopyCloudAccount();
      await new Promise((resolve) => setImmediate(resolve));
      expect(entered).toBe(false);
      expect(account.peekCanopyCloudAccountId()).toBe('account-a');
      lost.reject(new Error('RPC deadline'));
      await expect(pending).rejects.toThrow('RPC deadline');
      await queued;
      expect(entered).toBe(true);
      await signOut;
      expect(account.peekCanopyCloudAccountId()).toBeNull();
      resume.resolve();
      await expect(daemon).rejects.toMatchObject({ code: 'ENOENT' });

      expect(readFileSync(file, 'utf8')).toBe(before);
    } finally {
      resume.resolve();
      await env.restore();
      jest.mocked(rename).mockImplementation(actual.rename);
    }
  });

  const UNAVAILABLE = {
    payload: { kind: 'unavailable', retry: { kind: 'never' } },
  };
  const EMPTY_REFRESH = { plan: null, changed: false };
  type FilesCtx = { authorityId: string; canonicalDataRoot: string };
  const filesCtx = (canonicalDataRoot: string): FilesCtx => ({
    authorityId: 'golden-daemon',
    canonicalDataRoot,
  });
  const stagesIn = async (dir: string): Promise<string[]> =>
    (await readdir(dir)).filter((n) => n.startsWith('.plan-refresh-'));

  const ROUTE_TARGET = { projectId: WORKSPACE_ID, worktreeId: 'golden-v2' };
  const ROUTE_REQ = { scope: ROUTE_TARGET, planId: 'plan-1' };
  async function setupPlanRouteEnv(filesContext: Promise<FilesCtx>): Promise<{
    actualRoute: typeof PlanWriteRoute;
    filesContextSpy: jest.SpyInstance;
    noteFallbackSpy: jest.SpyInstance;
    sends: () => number;
    revokers: Array<() => Promise<void>>;
    refresh: () => ReturnType<typeof PlanWriteRoute.refreshCommentsOnDaemon>;
    stubOkSend: (
      onToken?: (t: string | undefined, deadlineAt?: string) => void,
    ) => void;
    restore: () => Promise<void>;
  }> {
    const [access, healthMod, transport] = await Promise.all([
      import('../canopy-runtime/electron-daemon-access'),
      import('../canopy-runtime/electron-daemon-health'),
      import('../lib/daemon-plan-detected-write-route'),
    ]);
    const actualRoute = jest.requireActual<typeof PlanWriteRoute>(
      '../lib/daemon-plan-write-route',
    );
    const health = healthMod.getElectronDaemonHealth();
    const spies = [
      jest
        .spyOn(access, 'getElectronDaemonFilesContext')
        .mockReturnValue(filesContext),
      jest.spyOn(health, 'isLatched').mockReturnValue(false),
      jest.spyOn(health, 'noteFallback').mockImplementation(() => undefined),
    ] as const;
    const sendMock = jest.mocked(transport.sendPlanWriteOnDaemon);
    const baseSends = sendMock.mock.calls.length;
    const revokers: Array<() => Promise<void>> = [];
    const onRelease = (r: () => Promise<void>): void => {
      revokers.push(r);
    };
    const stubOkSend = (
      onToken?: (t: string | undefined, deadlineAt?: string) => void,
    ): void => {
      sendMock.mockImplementationOnce((_r, _op, _c, _k, _s, dl, send) =>
        send(
          {
            instruction: (_o: string, p: { commitToken?: string }) => {
              onToken?.(p.commitToken, dl);
              return Promise.resolve(EMPTY_REFRESH);
            },
          } as never,
          {
            metadata: {
              idempotencyKey: 'k',
              deadlineAt: dl ?? '2999-01-01T00:00Z',
            },
            signal: new AbortController().signal,
          },
        ),
      );
    };
    return {
      actualRoute,
      filesContextSpy: spies[0],
      noteFallbackSpy: spies[2],
      sends: (): number => sendMock.mock.calls.length - baseSends,
      revokers,
      refresh: (): ReturnType<typeof PlanWriteRoute.refreshCommentsOnDaemon> =>
        actualRoute.refreshCommentsOnDaemon(ROUTE_REQ, 'account-a', onRelease),
      stubOkSend,
      restore: async (): Promise<void> => {
        for (const r of revokers) await r().catch(() => undefined);
        spies.forEach((s) => s.mockRestore());
      },
    };
  }

  it('refuses mismatched roots, enforces Windows stage ACLs, bounds root lookup, and stages under canonicalDataRoot', async () => {
    const actualFs = jest.requireActual<typeof FsPromises>('node:fs/promises');
    const otherRoot = realpathSync(mkdtempSync(join(tmpdir(), 'plan-other-')));
    const mEnv = await setupPlanRouteEnv(Promise.resolve(filesCtx(otherRoot)));
    try {
      const calls: Array<() => Promise<unknown>> = [
        mEnv.refresh,
        () =>
          mEnv.actualRoute.refreshCommentsOnDaemon(
            { ...ROUTE_REQ, prefetch: true },
            'account-a',
          ),
        () =>
          mEnv.actualRoute.createPlanOnDaemon({
            scope: ROUTE_TARGET,
            source: 'claude',
            content: '# Plan',
          }),
      ];
      for (const fn of calls)
        await expect(fn()).rejects.toMatchObject(UNAVAILABLE);
      expect(mEnv.filesContextSpy).toHaveBeenCalledTimes(3);
      expect(mEnv.noteFallbackSpy.mock.calls).toEqual([
        ['plan_reads', 'data_folder_mismatch'],
      ]);
      expect([mEnv.sends(), mEnv.revokers.length]).toEqual([0, 0]);
      expect([
        ...(await stagesIn(dataDir)),
        ...(await stagesIn(otherRoot)),
      ]).toEqual([]);
    } finally {
      await mEnv.restore();
      rmSync(otherRoot, { recursive: true, force: true });
    }

    const cp = await import('@canopy/core-platform');
    const realServices = cp.createPlatformServices(
      'win32',
      cp.createPlatformEndpointServices('win32'),
    );
    const permissions = jest.fn<
      ReturnType<typeof realServices.secureFiles.permissions>,
      Parameters<typeof realServices.secureFiles.permissions>
    >();
    const osSpy = jest
      .spyOn(cp, 'hostPlatformOperatingSystem')
      .mockReturnValue('win32');
    const platSpy = jest.spyOn(cp, 'hostPlatformServices').mockReturnValue({
      ...realServices,
      secureFiles: { ...realServices.secureFiles, permissions },
    });
    const wEnv = await setupPlanRouteEnv(Promise.resolve(filesCtx(dataDir)));
    const foreign = {
      state: 'insecure' as const,
      reason: 'ACL grants access to S-1-5-11',
      cause: 'foreign_trustee' as const,
    };
    const priv = { state: 'private' as const };
    const acl = {
      mode: 'owner-only',
      action: 'verify',
      foreignTrustees: 'refuse',
    };
    try {
      permissions.mockResolvedValueOnce(foreign);
      await expect(wEnv.refresh()).rejects.toMatchObject(UNAVAILABLE);
      expect(permissions).toHaveBeenCalledWith({
        ...acl,
        path: dataDir,
        kind: 'directory',
      });
      permissions.mockResolvedValueOnce(priv).mockResolvedValueOnce(foreign);
      await expect(wEnv.refresh()).rejects.toMatchObject(UNAVAILABLE);
      expect(permissions).toHaveBeenLastCalledWith(
        expect.objectContaining({ ...acl, kind: 'file' }),
      );
      expect([wEnv.sends(), wEnv.revokers.length]).toEqual([0, 0]);
      expect(await stagesIn(dataDir)).toEqual([]);
      const startMs = Date.now();
      let forwardedDeadline: string | undefined;
      permissions.mockResolvedValueOnce(priv).mockResolvedValueOnce(priv);
      wEnv.stubOkSend((_t, dl) => {
        forwardedDeadline = dl;
      });
      await expect(wEnv.refresh()).resolves.toEqual(EMPTY_REFRESH);
      expect(forwardedDeadline).toBeDefined();
      expect(Date.parse(forwardedDeadline ?? '')).toBeGreaterThanOrEqual(
        startMs + 15_000,
      );
      expect(Date.parse(forwardedDeadline ?? '')).toBeLessThanOrEqual(
        Date.now() + 15_000,
      );
      await wEnv.revokers.pop()?.();
      permissions.mockResolvedValueOnce(priv);
      jest
        .mocked(writeFile)
        .mockRejectedValueOnce(
          new Error(`EACCES: '${join(dataDir, '.plan-refresh-secret.tmp')}'`),
        );
      const err: unknown = await wEnv.refresh().catch((e: unknown) => e);
      expect(err).toMatchObject(UNAVAILABLE);
      const msg = err instanceof Error ? err.message : '';
      expect(msg).not.toContain(dataDir);
      expect(msg).not.toContain('.plan-refresh-');
    } finally {
      jest.mocked(writeFile).mockImplementation(actualFs.writeFile);
      await wEnv.restore();
      platSpy.mockRestore();
      osSpy.mockRestore();
    }

    const account = await import('../lib/canopy-cloud-account-store');
    const deferred = Promise.withResolvers<ReturnType<typeof filesCtx>>();
    const dEnv = await setupPlanRouteEnv(deferred.promise);
    jest.useFakeTimers();
    try {
      const pending = account.withCanopyCloudAccountFence((onRelease) =>
        dEnv.actualRoute.refreshCommentsOnDaemon(
          ROUTE_REQ,
          'account-a',
          onRelease,
        ),
      );
      let entered = false;
      const queued = account.withCanopyCloudAccountFence(() => {
        entered = true;
        return Promise.resolve();
      });
      await Promise.resolve();
      expect(entered).toBe(false);
      const rejection = pending.then(
        () => 'unexpected',
        (e: unknown) => e,
      );
      await jest.advanceTimersByTimeAsync(15_000);
      expect(
        await Promise.race([rejection, Promise.resolve('stalled')]),
      ).toMatchObject(UNAVAILABLE);
      await queued;
      expect(entered).toBe(true);
      deferred.resolve(filesCtx(dataDir));
      await jest.advanceTimersByTimeAsync(0);
      expect([dEnv.sends(), (await stagesIn(dataDir)).length]).toEqual([0, 0]);
    } finally {
      jest.useRealTimers();
      deferred.resolve(filesCtx(dataDir));
      await dEnv.restore();
    }

    const linkDir = join(root, 'data-link');
    symlinkSync(
      dataDir,
      linkDir,
      process.platform === 'win32' ? 'junction' : 'dir',
    );
    const dirSpy = jest
      .spyOn(await import('../lib/paths'), 'getDataDir')
      .mockReturnValue(linkDir);
    const sEnv = await setupPlanRouteEnv(Promise.resolve(filesCtx(dataDir)));
    const staged: string[] = [];
    jest.mocked(writeFile).mockImplementation(async (p, data, opts) => {
      if (typeof p === 'string' && p.includes('.plan-refresh-')) staged.push(p);
      return actualFs.writeFile(p, data, opts);
    });
    let token: string | undefined;
    sEnv.stubOkSend((t) => {
      token = t;
    });
    try {
      await expect(sEnv.refresh()).resolves.toEqual(EMPTY_REFRESH);
      expect(staged).toEqual([
        join(dataDir, `.plan-refresh-${token ?? ''}.tmp`),
      ]);
      expect(dirname(staged[0])).not.toBe(linkDir);
      await sEnv.revokers[0]();
      expect(existsSync(staged[0])).toBe(false);
    } finally {
      jest.mocked(writeFile).mockImplementation(actualFs.writeFile);
      await sEnv.restore();
      dirSpy.mockRestore();
      rmSync(linkDir, { recursive: true, force: true });
    }

    // Session acquisition exhausting the 15 s refresh deadline before dispatch
    // must report definite unavailable (retry: never), not may-have-completed,
    // release the account fence, and never send on late session resolution.
    const accessMod = await import('../canopy-runtime/electron-daemon-access');
    const sessionReached = Promise.withResolvers<void>();
    const sessionDeferred = Promise.withResolvers<never>();
    const lateInstruction = jest.fn();
    const connSpy = jest
      .spyOn(accessMod, 'getElectronDaemonConnections')
      .mockReturnValue({
        get: jest.fn(() => {
          sessionReached.resolve();
          return sessionDeferred.promise;
        }),
      } as never);
    const sessEnv = await setupPlanRouteEnv(Promise.resolve(filesCtx(dataDir)));
    jest.useFakeTimers({ doNotFake: ['setImmediate', 'nextTick'] });
    try {
      const pending = account.withCanopyCloudAccountFence((onRelease) =>
        sessEnv.actualRoute.refreshCommentsOnDaemon(
          ROUTE_REQ,
          'account-a',
          onRelease,
        ),
      );
      let entered = false;
      const queued = account.withCanopyCloudAccountFence(() => {
        entered = true;
        return Promise.resolve();
      });
      await sessionReached.promise;
      expect(entered).toBe(false);
      const rejection = pending.then(
        () => 'unexpected',
        (e: unknown) => e,
      );
      await jest.advanceTimersByTimeAsync(15_000);
      expect(await rejection).toMatchObject(UNAVAILABLE);
      await queued;
      expect(entered).toBe(true);
      expect(jest.getTimerCount()).toBe(0);
      sessionDeferred.resolve({
        signal: new AbortController().signal,
        lease: { state: 'active' },
        client: {
          signal: new AbortController().signal,
          manifest: { has: () => true },
          instruction: lateInstruction,
        },
        close: () => Promise.resolve(),
      } as never);
      await new Promise((resolve) => setImmediate(resolve));
      expect(lateInstruction).not.toHaveBeenCalled();
      expect(await stagesIn(dataDir)).toEqual([]);
    } finally {
      jest.useRealTimers();
      sessionDeferred.resolve({
        signal: new AbortController().signal,
        lease: { state: 'active' },
        client: {
          signal: new AbortController().signal,
          manifest: { has: () => true },
          instruction: lateInstruction,
        },
        close: () => Promise.resolve(),
      } as never);
      await sessEnv.restore();
      connSpy.mockRestore();
    }

    // Windows stage ACL verification timeout with a stalled unlink must NOT
    // hold the account fence past the 15 s deadline; cleanup completes once
    // unlink settles in the background.
    const aclReached = Promise.withResolvers<void>();
    const aclPending =
      Promise.withResolvers<
        Awaited<ReturnType<typeof realServices.secureFiles.permissions>>
      >();
    const unlinkGate = Promise.withResolvers<void>();
    const winOsSpy = jest
      .spyOn(cp, 'hostPlatformOperatingSystem')
      .mockReturnValue('win32');
    const winPerm = jest
      .fn<
        ReturnType<typeof realServices.secureFiles.permissions>,
        Parameters<typeof realServices.secureFiles.permissions>
      >()
      .mockResolvedValueOnce(priv)
      .mockImplementationOnce(() => {
        aclReached.resolve();
        return aclPending.promise;
      });
    const winPlatSpy = jest.spyOn(cp, 'hostPlatformServices').mockReturnValue({
      ...realServices,
      secureFiles: { ...realServices.secureFiles, permissions: winPerm },
    });
    let stalledStagePath: string | undefined;
    jest.mocked(unlink).mockImplementation(async (p) => {
      if (typeof p === 'string' && p.includes('.plan-refresh-')) {
        stalledStagePath = p;
        await unlinkGate.promise;
      }
      return actualFs.unlink(p);
    });
    const winTimeoutEnv = await setupPlanRouteEnv(
      Promise.resolve(filesCtx(dataDir)),
    );
    jest.useFakeTimers({ doNotFake: ['setImmediate', 'nextTick'] });
    try {
      const pending = account.withCanopyCloudAccountFence((onRelease) =>
        winTimeoutEnv.actualRoute.refreshCommentsOnDaemon(
          ROUTE_REQ,
          'account-a',
          onRelease,
        ),
      );
      let entered = false;
      const queued = account.withCanopyCloudAccountFence(() => {
        entered = true;
        return Promise.resolve();
      });
      await aclReached.promise;
      expect(entered).toBe(false);
      const rejection = pending.then(
        () => 'unexpected',
        (e: unknown) => e,
      );
      await jest.advanceTimersByTimeAsync(15_000);
      expect(
        await Promise.race([
          rejection,
          new Promise((resolve) => setImmediate(() => resolve('stalled'))),
        ]),
      ).toMatchObject(UNAVAILABLE);
      await queued;
      expect(entered).toBe(true);
      expect(winTimeoutEnv.sends()).toBe(0);
      expect(stalledStagePath).toBeDefined();
      expect(existsSync(stalledStagePath ?? '')).toBe(true);
      unlinkGate.resolve();
      aclPending.resolve(foreign);
      await new Promise((resolve) => setImmediate(resolve));
      expect(await stagesIn(dataDir)).toEqual([]);
      expect(jest.getTimerCount()).toBe(0);
    } finally {
      unlinkGate.resolve();
      aclPending.resolve(foreign);
      jest.useRealTimers();
      jest.mocked(unlink).mockImplementation(actualFs.unlink);
      await winTimeoutEnv.restore();
      winPlatSpy.mockRestore();
      winOsSpy.mockRestore();
    }
  });

  it('deletes through IPC', async () => {
    await invoke(IPC_CHANNELS.trackedPlansDelete, { ...scope, planId });
    await expect(
      invoke(IPC_CHANNELS.trackedPlansGet, { ...scope, planId }),
    ).resolves.toBeNull();
  });

  it('refuses to delete a plan whose legacy explore chat no writer serves, keeping the plan, its transcript and its attachments (CAN-9908 fix round 1, S-I3)', async () => {
    const { PLAN_EXPLORE_CHAT_PROJECT_ID } =
      await import('@canopy/protocol/chat-targets');
    const paths = await import('../lib/paths');
    const { resolveChatTabsFilePath } = await import('../lib/resolve-worktree');
    const created = await invoke<TrackedPlanData>(
      IPC_CHANNELS.trackedPlansCreate,
      { ...scope, source: 'claude', content: '# Legacy explore\n\nKept.' },
    );
    // A registered plan whose explore chat is still a legacy tabs file (no
    // v2 manifest): the daemon's legacy fence refuses it, and main has no
    // chat state service under the daemon route.
    writeJson(paths.getPlanExploreRegistryFilePath(), {
      version: 1,
      targets: {
        [created.id]: { projectId: WORKSPACE_ID, worktreeId: WORKTREE_ID },
      },
    });
    const transcript = resolveChatTabsFilePath(
      PLAN_EXPLORE_CHAT_PROJECT_ID,
      created.id,
    );
    writeJson(transcript, { version: 1, tabs: [{ id: 'explore-chat' }] });
    const attachment = join(
      paths.getWorktreeAttachmentsDir(PLAN_EXPLORE_CHAT_PROJECT_ID, created.id),
      'diagram.png',
    );
    mkdirSync(dirname(attachment), { recursive: true });
    writeFileSync(attachment, 'png');
    const plansBefore = readFileSync(plansFile(), 'utf8');

    await expect(
      invoke(IPC_CHANNELS.trackedPlansDelete, {
        ...scope,
        planId: created.id,
      }),
    ).rejects.toThrow('not available from the background service yet');
    // Refused before the plan row went: the plan, its explore registry row,
    // transcript and attachment all stay.
    expect(readFileSync(plansFile(), 'utf8')).toBe(plansBefore);
    await expect(
      invoke(IPC_CHANNELS.trackedPlansGet, { ...scope, planId: created.id }),
    ).resolves.toMatchObject({ id: created.id });
    expect(existsSync(transcript)).toBe(true);
    expect(readFileSync(attachment, 'utf8')).toBe('png');
    expect(
      readFileSync(paths.getPlanExploreRegistryFilePath(), 'utf8'),
    ).toContain(created.id);

    // CAN-9908 fix round 2 (B): the registry row gone while the legacy
    // transcript's bytes are still present, the chat still counts as this
    // plan's: the deletion is refused the same way and everything stays.
    writeJson(paths.getPlanExploreRegistryFilePath(), {
      version: 1,
      targets: {},
    });
    await expect(
      invoke(IPC_CHANNELS.trackedPlansDelete, {
        ...scope,
        planId: created.id,
      }),
    ).rejects.toThrow('not available from the background service yet');
    expect(readFileSync(plansFile(), 'utf8')).toBe(plansBefore);
    expect(existsSync(transcript)).toBe(true);
    expect(readFileSync(attachment, 'utf8')).toBe('png');

    // With no explore chat bytes left either, the plan deletes as before.
    rmSync(transcript, { force: true });
    await invoke(IPC_CHANNELS.trackedPlansDelete, {
      ...scope,
      planId: created.id,
    });
    await expect(
      invoke(IPC_CHANNELS.trackedPlansGet, { ...scope, planId: created.id }),
    ).resolves.toBeNull();
  });

  // CAN-9908 fix round 2 (B): a worktree created before UUID IDs keeps its
  // name as its storage key, and a saved registry row or a cleanup owner may
  // name it either way. Both are normalized through the canonical worktree
  // identity, so the plan's explore chat stays this worktree's in both
  // directions: its refused deletion keeps the chat, the plan file and the
  // registry row (no misclassification as foreign, which would delete them).
  it.each([
    ['the row names the storage key, the owner the ID', 'key', 'id'],
    ['the row names the ID, the owner the storage key', 'id', 'key'],
  ] as const)(
    'keeps a legacy-keyed plan explore chat its own when %s (CAN-9908 fix round 2)',
    async (_, rowNames, ownerNames) => {
      const { PLAN_EXPLORE_CHAT_PROJECT_ID } =
        await import('@canopy/protocol/chat-targets');
      const paths = await import('../lib/paths');
      const { resolveChatTabsFilePath } =
        await import('../lib/resolve-worktree');
      const { removePlanExploreChat } =
        await import('../lib/plan-explore-cleanup');
      const planId = `alias-${rowNames}-${ownerNames}`;
      // The seeded version-1 row: WORKTREE_ID is its storage key,
      // WORKTREE_UUID its ID.
      const name = (side: 'id' | 'key'): string =>
        side === 'id' ? WORKTREE_UUID : WORKTREE_ID;
      writeJson(paths.getPlanExploreRegistryFilePath(), {
        version: 1,
        targets: {
          [planId]: { projectId: WORKSPACE_ID, worktreeId: name(rowNames) },
        },
      });
      const transcript = resolveChatTabsFilePath(
        PLAN_EXPLORE_CHAT_PROJECT_ID,
        planId,
      );
      writeJson(transcript, { version: 1, tabs: [{ id: 'explore' }] });
      const owner = { projectId: WORKSPACE_ID, worktreeId: name(ownerNames) };
      const planFile = join(
        paths.getPlanExploreFileDir(owner.projectId, owner.worktreeId, planId),
        'plan.md',
      );
      mkdirSync(dirname(planFile), { recursive: true });
      writeFileSync(planFile, '# Explored');

      const warnings = await removePlanExploreChat(planId, owner);

      // The chat deletion was this owner's to try (and is refused here):
      // the chat, the plan file it works on and the row all stay.
      expect({
        warnings,
        transcript: existsSync(transcript),
        planFile: existsSync(planFile),
      }).toEqual({
        warnings: expect.arrayContaining([
          expect.stringContaining('chat state'),
        ]) as unknown,
        transcript: true,
        planFile: true,
      });
      expect(readFileSync(planFile, 'utf8')).toBe('# Explored');
      expect(
        readFileSync(paths.getPlanExploreRegistryFilePath(), 'utf8'),
      ).toContain(planId);
    },
  );

  it("never claims another worktree's same-id plan explore chat (CAN-9908 fix round 2)", async () => {
    const { PLAN_EXPLORE_CHAT_PROJECT_ID } =
      await import('@canopy/protocol/chat-targets');
    const paths = await import('../lib/paths');
    const { resolveChatTabsFilePath } = await import('../lib/resolve-worktree');
    const { removePlanExploreChat } =
      await import('../lib/plan-explore-cleanup');
    const planId = 'foreign-same-id';
    writeJson(paths.getPlanExploreRegistryFilePath(), {
      version: 1,
      targets: {
        [planId]: { projectId: WORKSPACE_ID, worktreeId: 'golden-wt-other' },
      },
    });
    const transcript = resolveChatTabsFilePath(
      PLAN_EXPLORE_CHAT_PROJECT_ID,
      planId,
    );
    writeJson(transcript, { version: 1, tabs: [{ id: 'theirs' }] });
    const ownPlanFile = join(
      paths.getPlanExploreFileDir(WORKSPACE_ID, WORKTREE_ID, planId),
      'plan.md',
    );
    mkdirSync(dirname(ownPlanFile), { recursive: true });
    writeFileSync(ownPlanFile, '# Mine');

    // The owner reclaims only its own plan file; the other worktree keeps
    // its explore chat and its registry row.
    await expect(removePlanExploreChat(planId, scope)).resolves.toEqual([]);
    expect(existsSync(ownPlanFile)).toBe(false);
    expect(existsSync(transcript)).toBe(true);
    expect(
      JSON.parse(
        readFileSync(paths.getPlanExploreRegistryFilePath(), 'utf8'),
      ) as unknown,
    ).toEqual({
      version: 1,
      targets: {
        [planId]: { projectId: WORKSPACE_ID, worktreeId: 'golden-wt-other' },
      },
    });
  });
});

// CAN-4165 PR 3b-2: the tracked-plans channels dispatch core.plan.* on the
// desktop dispatcher. These cases pin what the move keeps and what it adds.
describe('tracked plans on core.plan (CAN-4165 equivalence)', () => {
  const other = { projectId: WORKSPACE_ID, worktreeId: 'golden-wt-dispatch' };
  // The main window's relay over the desktop dispatcher, as the window gets it.
  function mainWindowRelay(): {
    event: RendererRelayEvent;
    relay: ReturnType<typeof createRendererRelay>;
  } {
    const frame = {
      url: 'canopy://app',
      detached: false,
      isDestroyed: (): boolean => false,
    };
    const event: RendererRelayEvent = {
      sender: {
        id: 9,
        mainFrame: frame,
        getURL: (): string => frame.url,
        isDestroyed: (): boolean => false,
        on: () => undefined,
        removeListener: () => undefined,
      },
      senderFrame: frame,
    };
    const relay = createRendererRelay({
      bindingProvider: createInterimInMemoryBindingProvider(dispatcher),
      resolveSurface: () => ({
        surface: 'main',
        caller: {
          principalId: 'local-desktop-renderer:main',
          clientInstanceId: 'electron-web-contents:9',
          authorityId: LOCAL_DESKTOP_AUTHORITY_ID,
          interfaceKind: 'desktop',
          grants: [...RENDERER_RELAY_GRANTS],
        },
      }),
    });
    return { event, relay };
  }
  const writer = (
    key: string,
  ): {
    caller: CanopyCallerDescriptor;
    metadata: { idempotencyKey: string };
  } => ({
    caller: { ...RENDERER, grants: ['core.plan.write'] },
    metadata: { idempotencyKey: key },
  });

  it('serves each lifecycle channel through core.plan with only the grant it needs', async () => {
    const created = await invoke<TrackedPlanData>(
      IPC_CHANNELS.trackedPlansCreate,
      { ...other, source: 'claude', content: '# One' },
    );
    await invoke(IPC_CHANNELS.trackedPlansGet, {
      ...other,
      planId: created.id,
    });
    await invoke(IPC_CHANNELS.trackedPlansList, other);
    await invoke(IPC_CHANNELS.trackedPlansListWithSkipped, other);
    await invoke(IPC_CHANNELS.trackedPlansUpdate, {
      ...other,
      planId: created.id,
      content: '# Two',
    });
    await invoke(IPC_CHANNELS.trackedPlansDelete, {
      ...other,
      planId: created.id,
    });
    expect(
      dispatched()
        .map(({ name, caller }) => ({ name, caller }))
        .sort((a, b) => a.name.localeCompare(b.name)),
    ).toEqual(
      [
        ['core.plan.create', 'core.plan.write'],
        ['core.plan.delete', 'core.plan.write'],
        ['core.plan.get', 'core.plan.read'],
        ['core.plan.list', 'core.plan.read'],
        ['core.plan.list', 'core.plan.read'],
        ['core.plan.update', 'core.plan.write'],
      ].map(([name, grant]) => ({
        name,
        caller: { ...RENDERER, grants: [grant] },
      })),
    );
    // The renderer that asked applies each answer itself, as before.
    expect(broadcasts).toEqual([]);
  });

  it("dispatches a paired controller's calls as its own device, which keeps every lifecycle channel", async () => {
    ipcCaller = {
      principalId: 'remote-device:golden-device',
      clientInstanceId: 'remote-bridge:7',
      authorityId: 'desktop-local',
      interfaceKind: 'desktop',
      grants: ['core.workspace.read', 'core.chat.write'],
    };
    const created = await invoke<TrackedPlanData>(
      IPC_CHANNELS.trackedPlansCreate,
      { ...other, source: 'claude', content: '# Remote' },
    );
    const updated = await invoke<TrackedPlanData | null>(
      IPC_CHANNELS.trackedPlansUpdate,
      { ...other, planId: created.id, content: '# Remote, edited' },
    );
    const listed = await invoke<TrackedPlanData[]>(
      IPC_CHANNELS.trackedPlansList,
      other,
    );
    await invoke(IPC_CHANNELS.trackedPlansDelete, {
      ...other,
      planId: created.id,
    });
    expect(must(updated).content).toBe('# Remote, edited');
    expect(listed.map((plan) => plan.id)).toContain(created.id);
    await expect(
      invoke(IPC_CHANNELS.trackedPlansGet, { ...other, planId: created.id }),
    ).resolves.toBeNull();
    const callers = dispatched().map(({ caller }) => caller);
    expect(callers.length).toBeGreaterThan(0);
    for (const caller of callers)
      expect(caller).toEqual(
        expect.objectContaining({
          principalId: 'remote-device:golden-device',
          clientInstanceId: 'remote-bridge:7',
        }),
      );
  });

  it('announces a write from another binding to every window', async () => {
    const created = await invoke<TrackedPlanData>(
      IPC_CHANNELS.trackedPlansCreate,
      { ...other, source: 'claude', content: '# Before relay' },
    );
    expect(broadcasts).toEqual([]);
    await dispatcher.instruction(
      'core.plan.update',
      { scope: other, planId: created.id, content: '# From the relay' },
      writer('relay-update-1'),
    );
    await dispatcher.instruction(
      'core.plan.delete',
      { scope: other, planId: created.id },
      writer('relay-delete-1'),
    );
    expect(broadcasts.map(({ channel }) => channel)).toEqual([
      IPC_CHANNELS.trackedPlansUpdated,
      IPC_CHANNELS.trackedPlansUpdated,
    ]);
    expect(stable(broadcasts)).toMatchSnapshot();
  });

  it('replays a keyed write once and refuses its key with other parameters', async () => {
    const created = await invoke<TrackedPlanData>(
      IPC_CHANNELS.trackedPlansCreate,
      { ...other, source: 'claude', content: '# Keyed' },
    );
    const params = { scope: other, planId: created.id, content: '# Keyed, v2' };
    const first = await dispatcher.instruction(
      'core.plan.update',
      params,
      writer('keyed-1'),
    );
    const repeat = await dispatcher.instruction(
      'core.plan.update',
      params,
      writer('keyed-1'),
    );
    expect(repeat).toEqual(first);
    const stored = await invoke<TrackedPlanData | null>(
      IPC_CHANNELS.trackedPlansGet,
      { ...other, planId: created.id },
    );
    expect(must(stored).latestRevisionNumber).toBe(
      created.latestRevisionNumber + 1,
    );
    await expect(
      dispatcher.instruction(
        'core.plan.update',
        { ...params, content: '# Keyed, other' },
        writer('keyed-1'),
      ),
    ).rejects.toMatchObject({ payload: { kind: 'conflict' } });
  });

  it('refuses a stale expected revision', async () => {
    const created = await invoke<TrackedPlanData>(
      IPC_CHANNELS.trackedPlansCreate,
      { ...other, source: 'claude', content: '# Revisioned' },
    );
    await expect(
      dispatcher.instruction(
        'core.plan.update',
        {
          scope: other,
          planId: created.id,
          expectedRevision: created.latestRevisionNumber + 1,
          content: '# Stale',
        },
        writer('stale-1'),
      ),
    ).rejects.toMatchObject({
      payload: {
        kind: 'conflict',
        code: 'core.plan.revisionConflict',
        details: { currentRevision: created.latestRevisionNumber },
      },
    });
  });

  it('serves only plan reads to a read-only relay, and nothing to App Advisor', () => {
    const lifecycle = {
      // The main window's reads (CAN-4165 PR 7a) include the detected list.
      query: ['core.plan.list', 'core.plan.get', 'core.plan.detected.list'],
      instruction: ['core.plan.create', 'core.plan.update', 'core.plan.delete'],
    } as const;
    for (const method of lifecycle.query) {
      expect(relayAllows('main', 'query', method, 'authority')).toBe(true);
      expect(relayAllows('main', 'query', method, 'read-only')).toBe(true);
      expect(relayAllows('app-advisor', 'query', method)).toBe(false);
    }
    for (const method of lifecycle.instruction) {
      expect(relayAllows('main', 'instruction', method, 'authority')).toBe(
        true,
      );
      expect(relayAllows('main', 'instruction', method, 'read-only')).toBe(
        false,
      );
      expect(relayAllows('app-advisor', 'instruction', method)).toBe(false);
    }
    // CAN-9911: MCP harness install and provider connector operations are
    // Electron main's own caller only; the renderer relay must never hold either grant.
    expect(RENDERER_RELAY_GRANTS).not.toContain(MCP_HARNESS_INSTALL_GRANT);
    expect(RENDERER_RELAY_GRANTS).not.toContain(
      MCP_PROVIDER_CONNECTOR_READ_GRANT,
    );
    // Shared-plugin cloud CRUD runs under the daemon's cloud credential:
    // Electron main's proven-peer caller only, never the renderer relay.
    expect(RENDERER_RELAY_GRANTS).not.toContain(
      CORE_CATALOG_PLUGIN_SHARED_READ_GRANT.read,
    );
    expect(RENDERER_RELAY_GRANTS).not.toContain(
      CORE_CATALOG_PLUGIN_SHARED_WRITE_GRANT.write,
    );
    expect(RENDERER_RELAY_GRANTS).not.toContain(
      WORKER_CATALOG_CACHE_GRANTS.scan,
    );
    for (const surface of ['main', 'app-advisor'] as const) {
      expect(
        relayAllows(surface, 'query', 'worker.catalog.marketplace.scan'),
      ).toBe(false);
    }
    // CAN-9911 T03: plugin catalog publication is Electron main's own
    // caller; no renderer surface reaches it or holds its grant.
    expect(RENDERER_RELAY_GRANTS).not.toContain(
      WORKER_CATALOG_CACHE_GRANTS.write,
    );
    for (const method of [
      'worker.catalog.cache.publish',
      'worker.catalog.cache.publishPair',
    ]) {
      expect(relayAllows('main', 'instruction', method, 'authority')).toBe(
        false,
      );
      expect(relayAllows('app-advisor', 'instruction', method)).toBe(false);
    }
  });

  // The main window reads plans through the local relay (CAN-4165 PR 7a), whose
  // replies are capped; the channels are not. Its plan client re-reads such a
  // scope over the channel, so this pins the refusal it keys on.
  it('refuses a plan list or plan over the relay cap for its size, which the channels still answer', async () => {
    const big = { projectId: WORKSPACE_ID, worktreeId: 'golden-wt-big' };
    // A plan stores its body twice (content and first revision): over 1 MiB.
    const created = await invoke<TrackedPlanData>(
      IPC_CHANNELS.trackedPlansCreate,
      { ...big, source: 'claude', content: `# Big\n\n${'x'.repeat(600_000)}` },
    );
    const { event, relay } = mainWindowRelay();
    const sizeRefusal = {
      ok: false,
      error: {
        kind: 'resource_exhausted',
        retry: { kind: 'after_refresh', resource: 'reply' },
      },
    };
    try {
      await expect(
        relay.invoke(event, {
          kind: 'request',
          method: 'core.plan.list',
          params: { scope: big },
        }),
      ).resolves.toMatchObject(sizeRefusal);
      await expect(
        relay.invoke(event, {
          kind: 'request',
          method: 'core.plan.get',
          params: { scope: big, planId: created.id },
        }),
      ).resolves.toMatchObject(sizeRefusal);
    } finally {
      relay.dispose();
    }
    const listed = await invoke<{ plans: TrackedPlanData[] }>(
      IPC_CHANNELS.trackedPlansListWithSkipped,
      big,
    );
    expect(listed.plans.map(({ id }) => id)).toEqual([created.id]);
  });

  // The main window writes plans through the relay (CAN-4165 PR 7b): keyed, so
  // a lost reply replays, and announced to every window, the writer included,
  // because no IPC projection wraps the write.
  // The renderer builds its relay params with the shared builders, and the
  // relay refuses a param it cannot carry as JSON, such as an undefined value.
  it('takes the params the renderer builds for a create, update and import through the relay', async () => {
    const built = { projectId: WORKSPACE_ID, worktreeId: 'golden-wt-built' };
    const { resolveWorktreeCwd } = await import('../lib/resolve-worktree');
    const builtRoot = resolveWorktreeCwd(built.projectId, built.worktreeId);
    mkdirSync(builtRoot, { recursive: true });
    writeFileSync(join(builtRoot, 'BUILT.md'), '# Built import');
    const { event, relay } = mainWindowRelay();
    // Cloned as IPC delivers it: a structured clone keeps undefined values.
    const write = (
      method: string,
      params: Record<string, unknown>,
      key: string,
    ): Promise<unknown> =>
      relay.invoke(
        event,
        structuredClone({
          kind: 'request' as const,
          method,
          params: { ...params, _meta: { idempotencyKey: key } },
        }),
      );
    try {
      const created = await write(
        'core.plan.create',
        trackedPlanCreateParams(built, {
          ...built,
          id: 'built-plan',
          source: 'claude',
          content: '# Built',
        }),
        'built-c-1',
      );
      expect(created).toMatchObject({ ok: true, value: { plan: built } });
      await expect(
        write(
          'core.plan.update',
          trackedPlanUpdateParams(built, {
            ...built,
            planId: 'built-plan',
            hidden: true,
            approvedAt: null,
          }),
          'built-u-1',
        ),
      ).resolves.toMatchObject({
        ok: true,
        value: { plan: { id: 'built-plan', hidden: true } },
      });
      await expect(
        write(
          'core.plan.import',
          trackedPlanImportParams(built, {
            ...built,
            filePath: 'BUILT.md',
            repoId: WORKSPACE_ROOT_REPO_ID,
          }),
          'built-i-1',
        ),
      ).resolves.toMatchObject({
        ok: true,
        value: { plan: { sourceFilePath: 'BUILT.md' } },
      });
    } finally {
      relay.dispose();
    }
  });

  // The main window's detected-plan writes go through the relay too (CAN-4165
  // PR 7c), with params from the shared builders, so the publisher announces
  // each stored change to every window.
  it('takes the detected-plan params the renderer builds through the relay, keyed and announced once each to every window', async () => {
    const scope = {
      projectId: WORKSPACE_ID,
      worktreeId: 'golden-wt-relay-detected',
    };
    const { event, relay } = mainWindowRelay();
    // Cloned as IPC delivers it: a structured clone keeps undefined values.
    const write = (
      method: string,
      params: Record<string, unknown>,
      key: string,
    ): Promise<unknown> =>
      relay.invoke(
        event,
        structuredClone({
          kind: 'request' as const,
          method,
          params: { ...params, _meta: { idempotencyKey: key } },
        }),
      );
    try {
      const scan = detectedPlanScanParams(scope, {
        ...scope,
        chatId: 'golden-chat-7c',
        candidatePaths: ['plan.md', '', 'x'.repeat(4_097)],
      });
      const scanned = (await write(
        'core.plan.detected.scan',
        scan,
        'relay-ds-1',
      )) as { value: { detected: { id: string }[] } };
      expect(scanned).toMatchObject({
        ok: true,
        value: { newlyDetected: [{ sourceFilePath: 'plan.md' }] },
      });
      // A lost reply re-sent under its key answers the first outcome.
      await expect(
        write('core.plan.detected.scan', scan, 'relay-ds-1'),
      ).resolves.toEqual(scanned);
      // A scan that stores nothing new announces nothing.
      await expect(
        write('core.plan.detected.scan', scan, 'relay-ds-2'),
      ).resolves.toMatchObject({ ok: true, value: { newlyDetected: [] } });
      const entryId = must(scanned.value.detected[0]).id;
      const updated = (await write(
        'core.plan.detected.update',
        detectedPlanUpdateParams(scope, {
          ...scope,
          entryId,
          status: undefined,
          bannerSeen: true,
          importedPlanId: undefined,
        }),
        'relay-du-1',
      )) as { value: { detected: unknown[] } };
      expect(updated).toMatchObject({
        ok: true,
        value: {
          detected: [{ id: entryId, status: 'detected', bannerSeen: true }],
        },
      });
      // A recipient scope stays read-only on this path too.
      const viewer = {
        projectId: SHARED_CONTAINER_VIEWER_PROJECT_ID,
        worktreeId: WORKTREE_ID,
      };
      await expect(
        write(
          'core.plan.detected.update',
          detectedPlanUpdateParams(viewer, {
            ...viewer,
            entryId,
            bannerSeen: true,
          }),
          'relay-du-2',
        ),
      ).resolves.toMatchObject({
        ok: false,
        error: { kind: 'permission_denied' },
      });
      expect(broadcasts).toEqual([
        {
          channel: IPC_CHANNELS.detectedPlansUpdated,
          payload: { ...scope, entries: scanned.value.detected },
        },
        {
          channel: IPC_CHANNELS.detectedPlansUpdated,
          payload: { ...scope, entries: updated.value.detected },
        },
      ]);
      expect(windowSends).toEqual([]);
    } finally {
      relay.dispose();
    }
  });

  // A scan over the relay's 1 MiB request cap is refused before dispatch, so
  // nothing is stored or announced, and the plan client scans it over the
  // channel instead (CAN-4165 PR 7c, R2).
  it('refuses a scan over the request cap before dispatch, storing and announcing nothing', async () => {
    const scope = {
      projectId: WORKSPACE_ID,
      worktreeId: 'golden-wt-relay-oversize',
    };
    const { event, relay } = mainWindowRelay();
    try {
      const candidatePaths = [
        'plan.md',
        ...Array.from(
          { length: 1_550 },
          (_, index) => `docs/${'p'.repeat(720)}-${index}.md`,
        ),
      ];
      await expect(
        relay.invoke(event, {
          kind: 'request',
          method: 'core.plan.detected.scan',
          params: {
            ...detectedPlanScanParams(scope, {
              ...scope,
              chatId: 'golden-chat-7c',
              candidatePaths,
            }),
            _meta: { idempotencyKey: 'relay-oversize-1' },
          },
        }),
      ).resolves.toMatchObject({
        ok: false,
        error: {
          kind: 'resource_exhausted',
          retry: { kind: 'after_refresh', resource: 'request' },
        },
      });
      expect(dispatched()).toEqual([]);
      expect(broadcasts).toEqual([]);
      await expect(
        dispatcher.query(
          'core.plan.detected.list',
          { scope },
          { caller: { ...RENDERER, grants: ['core.plan.read'] } },
        ),
      ).resolves.toEqual({ detected: [] });
    } finally {
      relay.dispose();
    }
  });

  it("serves the main window's plan writes through the relay, keyed and announced once each to every window", async () => {
    const writes = { projectId: WORKSPACE_ID, worktreeId: 'golden-wt-relay' };
    const { resolveWorktreeCwd } = await import('../lib/resolve-worktree');
    const writesRoot = resolveWorktreeCwd(writes.projectId, writes.worktreeId);
    mkdirSync(writesRoot, { recursive: true });
    writeFileSync(join(writesRoot, 'PLAN.md'), '# Relay import');
    const { event, relay } = mainWindowRelay();
    const write = (
      method: string,
      params: Record<string, unknown>,
      key: string,
    ): Promise<unknown> =>
      relay.invoke(event, {
        kind: 'request',
        method,
        params: { ...params, _meta: { idempotencyKey: key } },
      });
    try {
      const create = {
        scope: writes,
        source: 'claude',
        content: '# Relay',
      };
      const created = await write('core.plan.create', create, 'relay-c-1');
      // A lost reply re-sent under its key answers the first outcome.
      await expect(
        write('core.plan.create', create, 'relay-c-1'),
      ).resolves.toEqual(created);
      expect(created).toMatchObject({ ok: true, value: { plan: writes } });
      const planId = must(
        (created as { value?: { plan?: TrackedPlanData } }).value?.plan,
      ).id;
      await expect(
        write(
          'core.plan.create',
          { ...create, content: '# Other' },
          'relay-c-1',
        ),
      ).resolves.toMatchObject({ ok: false, error: { kind: 'conflict' } });
      await expect(
        write(
          'core.plan.update',
          { scope: writes, planId, content: '# Relay, v2' },
          'relay-u-1',
        ),
      ).resolves.toMatchObject({
        ok: true,
        value: { plan: { id: planId, content: '# Relay, v2' } },
      });
      await expect(
        write(
          'core.plan.import',
          { scope: writes, repoId: WORKSPACE_ROOT_REPO_ID, path: 'PLAN.md' },
          'relay-i-1',
        ),
      ).resolves.toMatchObject({
        ok: true,
        value: { plan: { source: 'imported', sourceFilePath: 'PLAN.md' } },
      });
      await expect(
        write('core.plan.delete', { scope: writes, planId }, 'relay-d-1'),
      ).resolves.toEqual({ ok: true, value: { deleted: true } });
      // A recipient scope stays read-only on this path too.
      await expect(
        write(
          'core.plan.create',
          {
            scope: {
              projectId: SHARED_CONTAINER_VIEWER_PROJECT_ID,
              worktreeId: WORKTREE_ID,
            },
            source: 'claude',
            content: 'x',
          },
          'relay-viewer-1',
        ),
      ).resolves.toMatchObject({
        ok: false,
        error: {
          kind: 'permission_denied',
          code: 'core.plan.readOnlyScope',
          message: 'Shared-container recipient workspaces are read-only',
        },
      });
    } finally {
      relay.dispose();
    }
    const announced = broadcasts.map(({ payload }) =>
      isPlansUpdatedEvent(payload) ? payload.change : payload,
    );
    expect(announced).toEqual(['upsert', 'upsert', 'upsert', 'remove']);
    expect(
      broadcasts.every(
        ({ channel }) => channel === IPC_CHANNELS.trackedPlansUpdated,
      ),
    ).toBe(true);
    expect(windowSends).toEqual([]);
    const importing = ['instruction', 'core.plan.import'] as const;
    expect(relayAllows('main', ...importing, 'authority')).toBe(true);
    expect(relayAllows('main', ...importing, 'read-only')).toBe(false);
    expect(relayAllows('app-advisor', ...importing)).toBe(false);
  });

  it('refuses a recipient scope and a scope with no plans as typed errors', async () => {
    await expect(
      dispatcher.instruction(
        'core.plan.create',
        {
          scope: {
            projectId: SHARED_CONTAINER_VIEWER_PROJECT_ID,
            worktreeId: WORKTREE_ID,
          },
          source: 'claude',
          content: 'x',
        },
        writer('viewer-1'),
      ),
    ).rejects.toMatchObject({
      payload: {
        kind: 'permission_denied',
        code: 'core.plan.readOnlyScope',
        message: 'Shared-container recipient workspaces are read-only',
      },
    });
    await expect(
      dispatcher.instruction(
        'core.plan.create',
        {
          scope: { projectId: COWORK_ID, worktreeId: WORKTREE_ID },
          source: 'claude',
          content: 'x',
        },
        writer('cowork-1'),
      ),
    ).rejects.toMatchObject({
      payload: {
        kind: 'failed_precondition',
        code: 'core.plan.unsupportedScope',
      },
    });
    // Through IPC the cowork refusal keeps the message it always had.
    await expect(
      invoke(IPC_CHANNELS.trackedPlansGet, {
        projectId: COWORK_ID,
        worktreeId: WORKTREE_ID,
        planId: 'plan-1',
      }),
    ).rejects.toThrow(
      `Tracked plans are not available for cowork project ${COWORK_ID}`,
    );
  });
});

// CAN-4165 PR 4 (CAN-7295): the plan-mode agent and the pipeline writers
// dispatch core.plan.* as their own principals, so each committed write is
// announced like any other binding's.
describe('plan-mode agent and pipeline plan writes on core.plan (CAN-7295)', () => {
  const writers = { projectId: WORKSPACE_ID, worktreeId: 'golden-wt-writers' };
  const PLAN_MODE: CanopyCallerDescriptor = {
    principalId: 'desktop-agent-plan-mode',
    clientInstanceId: 'electron-main-plan-mode',
    authorityId: 'local-desktop',
    interfaceKind: 'desktop',
    grants: ['core.plan.write'],
  };
  const PIPELINE_RUNTIME: CanopyCallerDescriptor = {
    principalId: 'desktop-pipeline-plans',
    clientInstanceId: 'electron-main-pipeline-runtime',
    authorityId: 'local-desktop',
    interfaceKind: 'desktop',
    grants: ['core.plan.write'],
  };
  const pipelineOwner = (executionId: string): CanopyCallerDescriptor => ({
    ...PIPELINE_RUNTIME,
    clientInstanceId: `pipeline-owner:${executionId}`,
  });
  const relayWriter: { caller: CanopyCallerDescriptor } = {
    caller: { ...RENDERER, grants: ['core.plan.write'] },
  };
  let owner: typeof OwnerRequests;
  let planMode: typeof PlanMode;
  let planExit: typeof PlanExit;
  let interfaces: typeof InterfacePort;
  let executionRuntime: typeof ExecutionRuntime;

  function ownerRun(
    executionId: string,
    target: { projectId: string; worktreeId: string } = writers,
  ): OwnerRequests.PipelineOwnerRun {
    return {
      executionId,
      scope: () => ({ ...target, folder: root }),
      secretValues: [],
    };
  }

  function ownerRequest(
    executionId: string,
    request: WorkerPipelineHostRequest['request'],
  ): WorkerPipelineHostRequest {
    return {
      requestId: `owner-${executionId}-${Math.random()}`,
      executionId,
      jobId: 'job',
      stepId: 'step',
      childExecutionId: null,
      attempt: 0,
      iteration: 0,
      owner: null,
      deadlineAt: new Date(Date.now() + 60_000).toISOString(),
      request,
    };
  }

  function ownerPlanId(settlement: { result: unknown }): string {
    const { result } = settlement;
    if (
      typeof result === 'object' &&
      result !== null &&
      'value' in result &&
      typeof result.value === 'object' &&
      result.value !== null &&
      'planId' in result.value &&
      typeof result.value.planId === 'string'
    )
      return result.value.planId;
    throw new Error(`no plan id in ${JSON.stringify(result)}`);
  }

  function planModeUpsert(
    sessions: PlanMode.PlanModeSessionPlans,
    plan: string,
  ): Promise<TrackedPlanData> {
    return planMode.upsertPlanModeTrackedPlan(
      sessions,
      'golden-session',
      writers.projectId,
      writers.worktreeId,
      'golden-plan-mode-chat',
      'claude',
      { plan },
    );
  }

  function proposePlan(plan: string): Promise<void> {
    return planExit.publishOpenCodePlanProposal({
      ...writers,
      chatId: 'golden-proposal-chat',
      plan,
      isCurrent: () => true,
      presentPlanExit: (event): void =>
        interfaces.windowAgentInterfacePort(() => null).presentPlanExit(event),
    });
  }

  function inProcessHooks(): ExecutionPlanPersistenceHooks {
    return must(
      executionRuntime.createElectronExecutionRuntime().planPersistence,
    );
  }

  /** The `tracked-plans:updated` events broadcast since the case began. */
  function announced(): TrackedPlansUpdatedEvent[] {
    return broadcasts
      .filter(({ channel }) => channel === IPC_CHANNELS.trackedPlansUpdated)
      .flatMap(({ payload }) =>
        isPlansUpdatedEvent(payload) ? [payload] : [],
      );
  }

  beforeAll(async () => {
    owner = await import('../pipelines/pipeline-owner-requests');
    planMode =
      await import('@canopy/desktop-shared/node/agent/providers/claude/plan-mode-tracked-plan');
    planExit = await import('../services/chat-state-plan-exit');
    interfaces =
      await import('../agent-host-adapters/window-agent-interface-port');
    executionRuntime = await import('../pipelines/execution-runtime');
    const access = await import('../canopy-runtime/desktop-runtime-access');
    access.setDesktopCanopyRuntime(dispatcher);
  });

  afterAll(async () => {
    const access = await import('../canopy-runtime/desktop-runtime-access');
    access.setDesktopCanopyRuntime(null);
  });

  beforeEach(() => {
    mockProposalTabs.length = 0;
    mockProposalTabs.push({
      id: 'golden-proposal-chat',
      planMode: true,
      title: 'Proposal',
    });
  });

  it("dispatches a plan-mode agent's plan as its own principal with only core.plan.write", async () => {
    const sessions: PlanMode.PlanModeSessionPlans = new Map();
    const created = await planModeUpsert(sessions, '# Plan mode\n\nFirst.');
    const revised = await planModeUpsert(sessions, '# Plan mode\n\nSecond.');
    expect(revised.id).toBe(created.id);
    expect(revised.latestRevisionNumber).toBe(created.latestRevisionNumber + 1);
    expect(revised).toMatchObject({
      source: 'claude',
      reviewStatus: 'pending',
    });
    expect(dispatched()).toEqual([
      { name: 'core.plan.create', caller: PLAN_MODE },
      { name: 'core.plan.update', caller: PLAN_MODE },
    ]);
  });

  it('dispatches pipeline plan writes as the pipeline principal, in process and for a daemon run', async () => {
    const hooks = inProcessHooks();
    const started = await hooks.createTrackedPlan({
      ...writers,
      source: 'pipeline',
      content: '# In process',
      reviewStatus: 'approved',
      linkedExecutionId: 'execution-in-process',
    });
    await hooks.updateTrackedPlan({
      ...writers,
      planId: started.id,
      linkedExecutionId: 'execution-in-process-2',
    });
    await hooks.updateTrackedPlan({
      ...writers,
      planId: started.id,
      source: 'pipeline',
      reviewStatus: 'approved',
      approvedAt: new Date().toISOString(),
      dismissedAt: null,
      linkedExecutionId: 'execution-in-process-2',
    });
    const context = new owner.PipelineOwnerRunContext(
      ownerRun('execution-owner'),
    );
    const kept = ownerPlanId(
      await context.apply(
        ownerRequest('execution-owner', {
          action: 'owner.plan.create',
          content: '# Daemon run',
        }),
        new AbortController().signal,
      ),
    );
    const approved = await context.apply(
      ownerRequest('execution-owner', {
        action: 'owner.plan.update',
        planId: kept,
        content: '# Daemon run, refined',
        approve: true,
      }),
      new AbortController().signal,
    );
    expect(approved.result).toMatchObject({ status: 'owner' });
    await context.close(null);
    expect(dispatched()).toEqual([
      { name: 'core.plan.create', caller: PIPELINE_RUNTIME },
      { name: 'core.plan.update', caller: PIPELINE_RUNTIME },
      { name: 'core.plan.update', caller: PIPELINE_RUNTIME },
      { name: 'core.plan.create', caller: pipelineOwner('execution-owner') },
      { name: 'core.plan.update', caller: pipelineOwner('execution-owner') },
    ]);
    const stored = await invoke<TrackedPlanData | null>(
      IPC_CHANNELS.trackedPlansGet,
      { ...writers, planId: kept },
    );
    expect(must(stored)).toMatchObject({
      source: 'pipeline',
      reviewStatus: 'approved',
      content: '# Daemon run, refined',
    });
  });

  it("announces each writer's committed write exactly once, and an IPC write not at all", async () => {
    const relayShape = async (): Promise<TrackedPlansUpdatedEvent> => {
      const plan = await invoke<TrackedPlanData>(
        IPC_CHANNELS.trackedPlansCreate,
        { ...writers, source: 'claude', content: '# Relay shape' },
      );
      broadcasts.length = 0;
      await dispatcher.instruction(
        'core.plan.update',
        { scope: writers, planId: plan.id, content: '# Relay shape, edited' },
        { ...relayWriter, metadata: { idempotencyKey: 'writers-relay-shape' } },
      );
      const [event] = announced();
      broadcasts.length = 0;
      return must(event);
    };
    const relayEvent = await relayShape();
    const steps: { step: string; pushes: number; planId: string }[] = [];
    /** Runs one write and records what it announced, checked against the store. */
    const step = async (
      name: string,
      write: () => Promise<string>,
    ): Promise<string> => {
      const before = announced().length;
      const planId = await write();
      const events = announced().slice(before);
      steps.push({ step: name, pushes: events.length, planId });
      for (const event of events) {
        // No more than a relay write's push carries: the stored plan, as a
        // controller can already read it, and nothing else.
        expect(Object.keys(event).sort()).toEqual(
          Object.keys(relayEvent).sort(),
        );
        expect(event).toMatchObject({ ...writers, change: 'upsert' });
        const stored = await invoke<TrackedPlanData | null>(
          IPC_CHANNELS.trackedPlansGet,
          { ...writers, planId },
        );
        expect(event.change === 'upsert' ? event.plan : null).toEqual(
          must(stored),
        );
      }
      return planId;
    };

    const ipc = await step('IPC create', async () => {
      const plan = await invoke<TrackedPlanData>(
        IPC_CHANNELS.trackedPlansCreate,
        { ...writers, source: 'claude', content: '# From IPC' },
      );
      return plan.id;
    });
    const sessions: PlanMode.PlanModeSessionPlans = new Map();
    const planMode = await step(
      'plan-mode create',
      async () => (await planModeUpsert(sessions, '# Plan mode')).id,
    );
    await step(
      'plan-mode revise',
      async () => (await planModeUpsert(sessions, '# Plan mode, revised')).id,
    );
    const proposal = await step('proposal-mode create', async () => {
      await proposePlan('# Proposal');
      const proposed = await invoke<TrackedPlanData[]>(
        IPC_CHANNELS.trackedPlansList,
        writers,
      );
      return must(proposed.find((plan) => plan.source === 'opencode')).id;
    });
    const hooks = inProcessHooks();
    const inProcess = await step(
      'in-process create',
      async () =>
        (
          await hooks.createTrackedPlan({
            ...writers,
            source: 'pipeline',
            content: '# In process',
            reviewStatus: 'approved',
            linkedExecutionId: 'execution-writers',
          })
        ).id,
    );
    await step('in-process link', async () => {
      await hooks.updateTrackedPlan({
        ...writers,
        planId: inProcess,
        linkedExecutionId: 'execution-writers-2',
      });
      return inProcess;
    });
    await step('in-process approval', async () => {
      await hooks.updateTrackedPlan({
        ...writers,
        planId: inProcess,
        source: 'pipeline',
        reviewStatus: 'approved',
        approvedAt: new Date().toISOString(),
        dismissedAt: null,
        linkedExecutionId: 'execution-writers-2',
      });
      return inProcess;
    });
    const context = new owner.PipelineOwnerRunContext(
      ownerRun('execution-daemon'),
    );
    const ownerPlan = await step('owner create', async () =>
      ownerPlanId(
        await context.apply(
          ownerRequest('execution-daemon', {
            action: 'owner.plan.create',
            content: '# Daemon',
          }),
          new AbortController().signal,
        ),
      ),
    );
    await step('owner update', async () => {
      await context.apply(
        ownerRequest('execution-daemon', {
          action: 'owner.plan.update',
          planId: ownerPlan,
          approve: true,
        }),
        new AbortController().signal,
      );
      return ownerPlan;
    });
    await context.close(null);
    await step('relay update', async () => {
      await dispatcher.instruction(
        'core.plan.update',
        { scope: writers, planId: ipc, content: '# From the relay' },
        { ...relayWriter, metadata: { idempotencyKey: 'writers-relay-1' } },
      );
      return ipc;
    });
    await step('IPC delete', async () => {
      await invoke(IPC_CHANNELS.trackedPlansDelete, {
        ...writers,
        planId: ipc,
      });
      return ipc;
    });

    expect(steps.map(({ step: name, pushes }) => [name, pushes])).toEqual([
      ['IPC create', 0],
      ['plan-mode create', 1],
      ['plan-mode revise', 1],
      ['proposal-mode create', 1],
      ['in-process create', 1],
      ['in-process link', 1],
      ['in-process approval', 1],
      ['owner create', 1],
      ['owner update', 1],
      ['relay update', 1],
      ['IPC delete', 0],
    ]);
    const perPlan = (planId: string): number =>
      announced().filter(
        (event) => event.change === 'upsert' && event.plan.id === planId,
      ).length;
    expect({
      ipc: perPlan(ipc),
      planMode: perPlan(planMode),
      proposal: perPlan(proposal),
      inProcess: perPlan(inProcess),
      owner: perPlan(ownerPlan),
    }).toEqual({ ipc: 1, planMode: 2, proposal: 1, inProcess: 3, owner: 2 });
    expect(announced()).toHaveLength(9);
  });

  it('refuses a renderer or a paired controller that names a host writer, and attributes its call to itself', async () => {
    const sessions: PlanMode.PlanModeSessionPlans = new Map();
    await planModeUpsert(sessions, '# Host writer');
    const { deriveDesktopIpcCaller: deriveCaller } =
      await import('../canopy-runtime/desktop-ipc-caller');
    const { createRemoteCoreAccess } =
      await import('../remote-control/host/remote-core-access');
    const forged = {
      ...writers,
      source: 'pipeline',
      content: '# Forged',
      principalId: 'desktop-pipeline-plans',
      clientInstanceId: 'electron-main-pipeline-runtime',
      authorityId: 'local-desktop',
      caller: PIPELINE_RUNTIME,
    };
    const appContents = {
      id: 41,
      mainFrame: {
        url: 'file:///app/index.html',
        detached: false,
        isDestroyed: (): boolean => false,
      },
      getURL: (): string => 'file:///app/index.html',
      isDestroyed: (): boolean => false,
    };
    const bridgeContents = {
      ...appContents,
      id: 42,
      mainFrame: { ...appContents.mainFrame },
    };
    const callerOptions = {
      getAppWindows: (): Array<{
        isDestroyed(): boolean;
        webContents: typeof appContents;
      }> => [{ isDestroyed: (): boolean => false, webContents: appContents }],
      packagedRendererUrls: ['file:///app/index.html'],
      resolveRemoteBridgeSender: (sender: { id: number }): string | null =>
        sender.id === bridgeContents.id ? 'desktop-pipeline-plans' : null,
    };
    // The renderer: its caller comes from the sending frame, never the request.
    ipcCaller = deriveCaller(
      { sender: appContents, senderFrame: appContents.mainFrame },
      callerOptions,
    );
    await invoke(IPC_CHANNELS.trackedPlansCreate, forged);
    // A paired controller whose device id is a host writer's principal.
    ipcCaller = deriveCaller(
      { sender: bridgeContents, senderFrame: bridgeContents.mainFrame },
      callerOptions,
    );
    await invoke(IPC_CHANNELS.trackedPlansCreate, forged);
    // A frame that is no app window is refused before any dispatch.
    const stray = {
      ...appContents,
      id: 43,
      mainFrame: { ...appContents.mainFrame },
    };
    expect(() =>
      deriveCaller(
        { sender: stray, senderFrame: stray.mainFrame },
        callerOptions,
      ),
    ).toThrow('Untrusted desktop IPC sender.');
    // Remote Control's core access serves no plan write, whatever it names.
    const remoteCore = createRemoteCoreAccess(() => dispatcher);
    await expect(
      remoteCore.call(
        'golden-device',
        'core.plan.create',
        1,
        {
          scope: writers,
          source: 'pipeline',
          content: '# Forged',
          caller: PIPELINE_RUNTIME,
        },
        { kind: 'desktop' },
      ),
    ).resolves.toMatchObject({
      ok: false,
      error: { kind: 'capability_unavailable' },
    });
    expect(dispatched()).toEqual([
      { name: 'core.plan.create', caller: PLAN_MODE },
      {
        name: 'core.plan.create',
        caller: {
          principalId: 'local-desktop-user',
          clientInstanceId: 'electron-web-contents:41',
          authorityId: 'local-desktop',
          interfaceKind: 'desktop',
          grants: ['core.plan.write'],
        },
      },
      {
        name: 'core.plan.create',
        caller: {
          principalId: 'remote-device:desktop-pipeline-plans',
          clientInstanceId: 'remote-bridge:42',
          authorityId: 'local-desktop',
          interfaceKind: 'desktop',
          grants: ['core.plan.write'],
        },
      },
    ]);
    // Nothing the host writer module exports is a caller anyone could pass.
    const exported: unknown[] = Object.values(
      await import('../canopy-runtime/plan-host-writers'),
    );
    for (const value of exported)
      expect(JSON.stringify(value) ?? '').not.toMatch(
        /desktop-agent-plan-mode|desktop-pipeline-plans/,
      );
  });

  it('keeps refusing agent and pipeline plan writes where plans are refused, with the errors they always had', async () => {
    const cowork = { projectId: COWORK_ID, worktreeId: WORKTREE_ID };
    const context = new owner.PipelineOwnerRunContext(
      ownerRun('execution-cowork', cowork),
    );
    const refused = await context.apply(
      ownerRequest('execution-cowork', {
        action: 'owner.plan.create',
        content: '# Cowork',
      }),
      new AbortController().signal,
    );
    expect(refused.result).toMatchObject({
      status: 'failure',
      message: 'The app could not answer this workflow step.',
    });
    await context.close(null);
    await expect(
      inProcessHooks().createTrackedPlan({
        ...cowork,
        source: 'pipeline',
        content: '# Cowork',
      }),
    ).rejects.toThrow(
      `Tracked plans are not available for cowork project ${COWORK_ID}`,
    );
    // A store that cannot be written keeps its errno code for the run's
    // plan_persist_failure_code (CAN-7118).
    const plansDir = join(dataDir, 'workspaces', WORKSPACE_ID, 'plans');
    chmodSync(plansDir, 0o500);
    try {
      await expect(
        inProcessHooks().createTrackedPlan({
          projectId: WORKSPACE_ID,
          worktreeId: 'golden-wt-read-only',
          source: 'pipeline',
          content: '# Read-only',
        }),
      ).rejects.toMatchObject({ code: 'EACCES' });
    } finally {
      chmodSync(plansDir, 0o700);
    }
    expect(broadcasts).toEqual([]);
  });
});

// CAN-4165 PR 4b-1: proposal-mode approval and a pipeline run's implicit
// approval write through core.plan.update as host writers. The approval's
// revision and source check is expectedRevision plus expectedSource, which
// core checks under the plan file's lock.
describe('plan approvals on core.plan (CAN-4165 PR 4b-1)', () => {
  const approvals = {
    projectId: WORKSPACE_ID,
    worktreeId: 'golden-wt-approvals',
  };
  const PLAN_REVIEW: CanopyCallerDescriptor = {
    principalId: 'desktop-agent-plan-mode',
    clientInstanceId: 'electron-main-plan-review',
    authorityId: 'local-desktop',
    interfaceKind: 'desktop',
    grants: ['core.plan.write'],
  };
  const PIPELINE_RUNTIME: CanopyCallerDescriptor = {
    principalId: 'desktop-pipeline-plans',
    clientInstanceId: 'electron-main-pipeline-runtime',
    authorityId: 'local-desktop',
    interfaceKind: 'desktop',
    grants: ['core.plan.write'],
  };
  const relay = (
    key: string,
  ): {
    caller: CanopyCallerDescriptor;
    metadata: { idempotencyKey: string };
  } => ({
    caller: { ...RENDERER, grants: ['core.plan.write'] },
    metadata: { idempotencyKey: `${key}-${Math.random()}` },
  });
  let hostWriters: typeof HostWriters;

  async function stored(
    source: 'opencode' | 'claude' | 'pipeline',
    content: string,
  ): Promise<TrackedPlanData> {
    const { plan } = await dispatcher.instruction(
      'core.plan.create',
      { scope: approvals, source, content },
      relay('create'),
    );
    return must(
      await persistence.getTrackedPlan(
        approvals.projectId,
        approvals.worktreeId,
        must(plan).id,
      ),
    );
  }

  async function read(planId: string): Promise<TrackedPlanData> {
    return must(
      await persistence.getTrackedPlan(
        approvals.projectId,
        approvals.worktreeId,
        planId,
      ),
    );
  }

  function approve(
    planId: string,
    revisionNumber: number,
    scope: { projectId: string; worktreeId: string } = approvals,
  ): Promise<boolean> {
    return hostWriters.approveProposalPlanReview({
      ...scope,
      chatId: 'golden-approval-chat',
      planId,
      revisionNumber,
      approvedAt: '2026-11-19T12:00:00.000Z',
    });
  }

  function announced(): number {
    return broadcasts.filter(
      ({ channel }) => channel === IPC_CHANNELS.trackedPlansUpdated,
    ).length;
  }

  beforeAll(async () => {
    hostWriters = await import('../canopy-runtime/plan-host-writers');
    const access = await import('../canopy-runtime/desktop-runtime-access');
    access.setDesktopCanopyRuntime(dispatcher);
  });

  afterAll(async () => {
    const access = await import('../canopy-runtime/desktop-runtime-access');
    access.setDesktopCanopyRuntime(null);
  });

  it('approves a proposal plan at its revision as the plan review client, and announces it once', async () => {
    const created = await stored('opencode', '# Proposal');
    await dispatcher.instruction(
      'core.plan.update',
      { scope: approvals, planId: created.id, content: '# Proposal, revised' },
      relay('revise'),
    );
    dispatcherCalls.clear();
    broadcasts.length = 0;
    await expect(approve(created.id, 2)).resolves.toBe(true);
    expect(await read(created.id)).toMatchObject({
      reviewStatus: 'approved',
      approvedAt: '2026-11-19T12:00:00.000Z',
      latestRevisionNumber: 2,
      content: '# Proposal, revised',
    });
    expect(dispatched()).toEqual([
      { name: 'core.plan.update', caller: PLAN_REVIEW },
    ]);
    expect(announced()).toBe(1);
  });

  it('answers false and writes nothing for another revision, another source or a missing plan', async () => {
    const proposal = await stored('opencode', '# Proposal at one');
    const agent = await stored('claude', '# Agent plan');
    broadcasts.length = 0;
    await expect(approve(proposal.id, 2)).resolves.toBe(false);
    await expect(approve(agent.id, 1)).resolves.toBe(false);
    await expect(approve('golden-missing-plan', 1)).resolves.toBe(false);
    expect(await read(proposal.id)).toEqual(proposal);
    expect(await read(agent.id)).toEqual(agent);
    expect(announced()).toBe(0);
  });

  it('only narrows a write with expectedSource: a mismatch is a revision conflict, a retry with it still refuses, and a stale revision stays refused', async () => {
    const plan = await stored('claude', '# Sourced');
    const conflict = {
      payload: {
        kind: 'conflict',
        code: 'core.plan.revisionConflict',
        details: { currentRevision: 1 },
      },
    };
    const mismatch = {
      scope: approvals,
      planId: plan.id,
      expectedRevision: 1,
      expectedSource: 'opencode' as const,
      content: '# Wrong source',
    };
    await expect(
      dispatcher.instruction('core.plan.update', mismatch, relay('mismatch')),
    ).rejects.toMatchObject(conflict);
    await expect(
      dispatcher.instruction('core.plan.update', mismatch, relay('retry')),
    ).rejects.toMatchObject(conflict);
    await expect(
      dispatcher.instruction(
        'core.plan.update',
        {
          scope: approvals,
          planId: plan.id,
          expectedRevision: 2,
          expectedSource: 'claude',
          content: '# Stale revision',
        },
        relay('stale'),
      ),
    ).rejects.toMatchObject(conflict);
    expect(await read(plan.id)).toEqual(plan);
    await expect(
      dispatcher.instruction(
        'core.plan.update',
        {
          scope: approvals,
          planId: plan.id,
          expectedRevision: 1,
          expectedSource: 'claude',
          content: '# Matching source',
        },
        relay('match'),
      ),
    ).resolves.toMatchObject({
      plan: { content: '# Matching source', latestRevisionNumber: 2 },
    });
    await expect(
      dispatcher.instruction(
        'core.plan.update',
        { scope: approvals, planId: plan.id, content: '# Without either' },
        relay('without'),
      ),
    ).resolves.toMatchObject({
      plan: { content: '# Without either', latestRevisionNumber: 3 },
    });
  });

  it("binds a remote approval's plan write to the revision, source and pending review it read (CAN-8678)", async () => {
    // Exactly the write the shared resolvePlanExit sends, mapped as the
    // tracked-plans:update handler maps it.
    const approval = (
      planId: string,
      expectedRevision: number,
    ): Parameters<typeof trackedPlanUpdateParams>[1] => ({
      ...approvals,
      planId,
      chatId: 'chat-1',
      initiationSource: 'user',
      reviewStatus: 'approved',
      approvedAt: '2026-12-01T10:00:00.000Z',
      dismissedAt: null,
      expectedRevision,
      expectedSource: 'claude',
      expectedReviewStatus: 'pending',
    });
    const approve = (
      planId: string,
      revision: number,
      key: string,
    ): Promise<unknown> =>
      dispatcher.instruction(
        'core.plan.update',
        trackedPlanUpdateParams(approvals, approval(planId, revision)),
        relay(key),
      );
    const conflict = {
      payload: { kind: 'conflict', code: 'core.plan.revisionConflict' },
    };

    // A revision that lands after the read refuses the approval and leaves
    // the plan pending.
    const revised = await stored('claude', '# Read');
    await dispatcher.instruction(
      'core.plan.update',
      { scope: approvals, planId: revised.id, content: '# Revised' },
      relay('revise'),
    );
    await expect(approve(revised.id, 1, 'stale')).rejects.toMatchObject(
      conflict,
    );
    expect(await read(revised.id)).toMatchObject({
      reviewStatus: 'pending',
      latestRevisionNumber: 2,
    });

    // A plan dismissed meanwhile is refused the same way and stays dismissed.
    const dismissed = await stored('claude', '# Dismissed');
    await dispatcher.instruction(
      'core.plan.update',
      {
        scope: approvals,
        planId: dismissed.id,
        reviewStatus: 'dismissed',
        dismissedAt: '2026-12-01T09:00:00.000Z',
      },
      relay('dismiss'),
    );
    await expect(approve(dismissed.id, 1, 'dismissed')).rejects.toMatchObject(
      conflict,
    );
    expect(await read(dismissed.id)).toMatchObject({
      reviewStatus: 'dismissed',
    });

    // A plan from another source is refused: the write names the source read.
    const other = await stored('opencode', '# OpenCode');
    await expect(approve(other.id, 1, 'other')).rejects.toMatchObject(conflict);
    expect(await read(other.id)).toMatchObject({ reviewStatus: 'pending' });

    // The plan it read still approves.
    const matching = await stored('claude', '# Matching');
    await expect(approve(matching.id, 1, 'match')).resolves.toMatchObject({
      plan: { reviewStatus: 'approved', latestRevisionNumber: 1 },
    });
  });

  describe("a remote caller's chat-linked approval write (CAN-8569 part 3a-2)", () => {
    const fromBridge = (request: unknown): Promise<unknown> =>
      Promise.resolve(
        handlers.get(IPC_CHANNELS.trackedPlansUpdate)?.(
          { sender: { id: 7 } },
          request,
        ),
      );
    const fromThisComputer = (request: unknown): Promise<unknown> =>
      Promise.resolve(
        handlers.get(IPC_CHANNELS.trackedPlansUpdate)?.(
          { sender: { id: 1 } },
          request,
        ),
      );
    // The write the shared resolvePlanExit sends (CAN-8678).
    const write = (planId: string): Record<string, unknown> => ({
      ...approvals,
      planId,
      chatId: 'chat-1',
      initiationSource: 'user',
      reviewStatus: 'approved',
      approvedAt: '2026-12-02T10:00:00.000Z',
      dismissedAt: null,
      expectedRevision: 1,
      expectedSource: 'claude',
      expectedReviewStatus: 'pending',
    });
    const conflict = {
      payload: { kind: 'conflict', code: 'core.plan.revisionConflict' },
    };
    const waiting = (planId: string): Record<string, unknown> => ({
      id: 'chat-1',
      planMode: true,
      trackedPlanId: planId,
      trackedPlanSource: 'claude',
      trackedPlanReviewStatus: 'pending',
      pendingPlanExit: { plan: '# Plan', source: 'claude' },
      pendingPlanExitRequestId: 'plan-req-1',
      latestRevisionNumber: 1,
    });
    // The chat's state once planResolution's decision committed.
    const decided = (planId: string): Record<string, unknown> => ({
      id: 'chat-1',
      planMode: false,
      trackedPlanId: planId,
      trackedPlanSource: 'claude',
      trackedPlanReviewStatus: 'approved',
      latestRevisionNumber: 1,
    });
    const showChat = (tab: Record<string, unknown>): void => {
      mockProposalTabs.splice(0, mockProposalTabs.length, tab);
    };
    afterEach(() => {
      mockProposalTabs.length = 0;
    });

    it('is refused without the chat decision, and lands once it committed', async () => {
      const plan = await stored('claude', '# Remote approval');
      showChat(waiting(plan.id));
      mockChatStateReads.length = 0;
      await expect(fromBridge(write(plan.id))).rejects.toMatchObject(conflict);
      // It reads the chat's committed record only: no runtime recovery,
      // which could write to other chats.
      expect(mockChatStateReads).toEqual(['getCompatibilityTabs']);
      // Each part of the decision counts: a read-only chat, another plan,
      // another revision, no approval, a newer request or plan waiting
      // (CAN-8804), another chat.
      for (const tab of [
        { ...decided(plan.id), readOnly: true },
        { ...decided(plan.id), trackedPlanId: 'another-plan' },
        { ...decided(plan.id), latestRevisionNumber: 2 },
        { ...decided(plan.id), trackedPlanReviewStatus: 'pending' },
        { ...decided(plan.id), pendingPlanExitRequestId: 'plan-req-2' },
        {
          ...decided(plan.id),
          pendingPlanExit: { plan: '# Newer', source: 'claude' },
        },
        { ...decided(plan.id), id: 'chat-2' },
      ]) {
        showChat(tab);
        await expect(fromBridge(write(plan.id))).rejects.toMatchObject(
          conflict,
        );
      }
      expect(await read(plan.id)).toMatchObject({ reviewStatus: 'pending' });

      showChat(decided(plan.id));
      await expect(fromBridge(write(plan.id))).resolves.toMatchObject({
        reviewStatus: 'approved',
        latestRevisionNumber: 1,
      });

      // This computer's own window isn't held to it, as before.
      const own = await stored('claude', '# Local approval');
      showChat(waiting(own.id));
      await expect(fromThisComputer(write(own.id))).resolves.toMatchObject({
        reviewStatus: 'approved',
      });
    });

    it("leaves a separate window's unbound approval, which names its chat but no revision, as it was", async () => {
      // Another desktop's separate window runs the renderer's own approvals
      // (updateTrackedPlanReview): after its chat decision, and from
      // Implement on a pending plan (implementLinkedPlan) without one. They
      // name the chat but no revision, so no decision is required of them
      // (CAN-8808 covers unbound approvals).
      const plan = await stored('claude', '# Separate window Implement');
      const {
        expectedRevision,
        expectedSource,
        expectedReviewStatus,
        ...legacy
      } = write(plan.id);
      expect([expectedRevision, expectedSource, expectedReviewStatus]).toEqual([
        1,
        'claude',
        'pending',
      ]);
      showChat(waiting(plan.id));
      await expect(fromBridge(legacy)).resolves.toMatchObject({
        reviewStatus: 'approved',
      });
      // The bound write from the same chat state is still refused.
      const bound = await stored('claude', '# Bound approval');
      showChat(waiting(bound.id));
      await expect(fromBridge(write(bound.id))).rejects.toMatchObject(conflict);
    });

    it("leaves web Remote Control's chatless plan-level Approve as it was (CAN-8808)", async () => {
      const plan = await stored('claude', '# Plan-level approval');
      showChat(waiting(plan.id));
      // As the web Activity panel's Approve builds it, through plan.update.
      await expect(
        fromBridge(
          toUpdateTrackedPlanRequest({
            ...approvals,
            planId: plan.id,
            reviewStatus: 'approved',
            approvedAt: '2026-12-02T10:00:00.000Z',
          }),
        ),
      ).resolves.toMatchObject({ reviewStatus: 'approved' });
    });

    it("answers a web approval conflict when a newer request lands after its decision, and started when it doesn't", async () => {
      const sends: Record<string, unknown>[] = [];
      // The shared resolvePlanExit web Remote Control runs, its plan write
      // through the real handler as the bridge sends it.
      const approveOverWeb = (
        planId: string,
        afterDecision: Record<string, unknown>,
      ): Promise<unknown> =>
        createChatRecoveryHandlers({
          channels: {
            invoke: async <T>(
              channel: string,
              decode: (value: unknown) => value is T,
              ...args: unknown[]
            ): Promise<T> => {
              const reply: unknown =
                channel === IPC_CHANNELS.trackedPlansUpdate
                  ? await fromBridge(args[0])
                  : { tabsFile: { tabs: [...mockProposalTabs] } };
              if (!decode(reply)) throw new Error(`Bad reply on ${channel}`);
              return reply;
            },
            invokeVoid: () => Promise.reject(new Error('unused')),
            invokeWithInstallRefreshToken: () =>
              Promise.reject(new Error('unused')),
            listen: () => () => undefined,
          },
          now: () => '2026-12-02T10:00:00.000Z',
          chatCommand: (_scope, command) => {
            if (command.type === 'chat.patch_tab_settings')
              showChat(afterDecision);
            else sends.push(command);
            return Promise.resolve({
              commandId: 'c',
              reply: { commandId: 'c', revision: 1, outcome: 'applied' },
            });
          },
        }).resolvePlanExit({
          ...approvals,
          chatId: 'chat-1',
          approval: { requestId: 'plan-req-1', planId, revisionNumber: 1 },
        });

      const raced = await stored('claude', '# Raced');
      showChat(waiting(raced.id));
      await expect(
        approveOverWeb(raced.id, {
          ...decided(raced.id),
          pendingPlanExit: { plan: '# Newer', source: 'claude' },
          pendingPlanExitRequestId: 'plan-req-2',
        }),
      ).resolves.toEqual({ outcome: 'conflict' });
      expect(await read(raced.id)).toMatchObject({ reviewStatus: 'pending' });
      expect(sends).toEqual([]);

      const plan = await stored('claude', '# Approved over the web');
      showChat(waiting(plan.id));
      await expect(approveOverWeb(plan.id, decided(plan.id))).resolves.toEqual({
        outcome: 'started',
      });
      expect(await read(plan.id)).toMatchObject({ reviewStatus: 'approved' });
      expect(sends).toHaveLength(1);
      expect(sends[0]).toMatchObject({
        type: 'chat.send_message',
        trackedPlanImplementation: { planId: plan.id, revisionNumber: 1 },
      });
    });
  });

  it('keeps refusing an approval where plans are refused, with the errors they always had', async () => {
    await expect(
      approve('golden-plan', 1, {
        projectId: COWORK_ID,
        worktreeId: WORKTREE_ID,
      }),
    ).rejects.toThrow(
      `Tracked plans are not available for cowork project ${COWORK_ID}`,
    );
    await expect(approve('not a valid id', 1)).rejects.toThrow();
    await expect(
      hostWriters.approvePlanForPipelineRun({
        projectId: COWORK_ID,
        worktreeId: WORKTREE_ID,
        planId: 'golden-plan',
        executionId: 'execution-cowork',
        approvedAt: '2026-11-19T12:00:00.000Z',
      }),
    ).rejects.toThrow(
      `Tracked plans are not available for cowork project ${COWORK_ID}`,
    );
  });

  it("approves a pipeline run's plan as the pipeline principal, linking the run, and announces it once", async () => {
    const plan = await stored('pipeline', '# Run this');
    dispatcherCalls.clear();
    broadcasts.length = 0;
    const approved = await hostWriters.approvePlanForPipelineRun({
      ...approvals,
      planId: plan.id,
      executionId: 'execution-implicit',
      approvedAt: '2026-11-19T12:00:00.000Z',
      initiationSource: 'user',
    });
    expect(approved).toMatchObject({
      id: plan.id,
      reviewStatus: 'approved',
      linkedExecutionIds: ['execution-implicit'],
    });
    await expect(
      hostWriters.approvePlanForPipelineRun({
        ...approvals,
        planId: 'golden-missing-plan',
        executionId: 'execution-missing',
        approvedAt: '2026-11-19T12:00:00.000Z',
      }),
    ).resolves.toBeNull();
    expect(dispatched()).toEqual([
      { name: 'core.plan.update', caller: PIPELINE_RUNTIME },
      { name: 'core.plan.update', caller: PIPELINE_RUNTIME },
    ]);
    expect(announced()).toBe(1);
  });

  it('dispatches a renderer that names the plan review client as itself, and exports no such caller', async () => {
    const plan = await stored('opencode', '# Forged review');
    dispatcherCalls.clear();
    await invoke(IPC_CHANNELS.trackedPlansUpdate, {
      ...approvals,
      planId: plan.id,
      reviewStatus: 'approved',
      expectedRevision: 1,
      expectedSource: 'opencode',
      principalId: 'desktop-agent-plan-mode',
      clientInstanceId: 'electron-main-plan-review',
      caller: PLAN_REVIEW,
    });
    expect(dispatched()).toEqual([
      {
        name: 'core.plan.update',
        caller: { ...RENDERER, grants: ['core.plan.write'] },
      },
    ]);
    const exported: unknown[] = Object.values(
      await import('../canopy-runtime/plan-host-writers'),
    );
    for (const value of exported)
      expect(JSON.stringify(value) ?? '').not.toMatch(
        /desktop-agent-plan-mode|desktop-pipeline-plans|electron-main-plan-review/,
      );
  });
});

// Remote Control reaches tracked plans through these channels. Pinned before
// CAN-4165 PR 3b-2 moves them onto core.plan, so the move cannot widen or
// narrow what a paired controller may do: a full desktop controller keeps
// every lifecycle channel, and the read-only profiles stay read-only.
describe('Remote Control access to tracked plans (CAN-4165 equivalence)', () => {
  const channels = [
    IPC_CHANNELS.trackedPlansList,
    IPC_CHANNELS.trackedPlansListWithSkipped,
    IPC_CHANNELS.trackedPlansGet,
    IPC_CHANNELS.trackedPlansCreate,
    IPC_CHANNELS.trackedPlansUpdate,
    IPC_CHANNELS.trackedPlansDelete,
  ];
  const request = {
    projectId: WORKSPACE_ID,
    worktreeId: WORKTREE_ID,
    planId: 'plan-1',
    source: 'claude',
    content: 'x',
  };
  const allowed = (
    kind: 'desktop' | 'mobile' | 'browser' | 'hosted',
  ): string[] =>
    channels.filter((channel) =>
      controllerMayInvoke(
        kind,
        channel,
        [request],
        getRemoteChannelDisposition,
      ),
    );

  it('lets a desktop controller use every tracked-plan lifecycle channel', () => {
    expect(allowed('desktop')).toEqual(channels);
  });

  it('keeps mobile, browser and hosted controllers to their plan channels', () => {
    expect({
      mobile: allowed('mobile'),
      browser: allowed('browser'),
      hosted: allowed('hosted'),
    }).toMatchSnapshot();
    // The read-only profiles never create, update or delete a plan.
    for (const kind of ['mobile', 'hosted'] as const)
      for (const channel of [
        IPC_CHANNELS.trackedPlansCreate,
        IPC_CHANNELS.trackedPlansUpdate,
        IPC_CHANNELS.trackedPlansDelete,
      ])
        expect(allowed(kind)).not.toContain(channel);
  });
});

describe("a remote controller's plan create (CAN-8727)", () => {
  const create = (sender: number, request: object): Promise<unknown> =>
    Promise.resolve(
      handlers.get(IPC_CHANNELS.trackedPlansCreate)?.(
        { sender: { id: sender } },
        { ...scope, source: 'claude', content: '# Plan', ...request },
      ),
    );
  const stored = (planId: string): Promise<TrackedPlanData | null> =>
    invoke<TrackedPlanData | null>(IPC_CHANNELS.trackedPlansGet, {
      ...scope,
      planId,
    });

  it("refuses an id with a proposal request, so a reused id is never bound to another chat's request", async () => {
    await expect(
      create(7, { id: 'can-8727-forged', proposalRequestId: 'review-8727' }),
    ).rejects.toThrow(
      'Another computer can create a plan for a proposal only under a new id.',
    );
    await expect(stored('can-8727-forged')).resolves.toBeNull();
  });

  it("still creates a chat's untracked plan under its id (Explore) and a proposal's plan under a new id", async () => {
    await create(7, { id: 'can-8727-explore' });
    expect(
      must(await stored('can-8727-explore')).revisions[0],
    ).not.toHaveProperty('proposalRequestId');
    const saved = await create(7, { proposalRequestId: 'review-8727-save' });
    const savedId =
      typeof saved === 'object' && saved !== null && 'id' in saved
        ? String(saved.id)
        : '';
    expect(must(await stored(savedId)).revisions[0]?.proposalRequestId).toBe(
      'review-8727-save',
    );
    // This computer's own create is unchanged.
    await create(1, {
      id: 'can-8727-local',
      proposalRequestId: 'review-8727-local',
    });
    expect(
      must(await stored('can-8727-local')).revisions[0]?.proposalRequestId,
    ).toBe('review-8727-local');
  });
});

// CAN-4165 PR 5a: the import channel's worktree-file branch projects
// core.plan.import, which the desktop dispatcher serves over plan-import.
// The import case above pins the channel's answers; these pin the operation
// it dispatches, the operation's grant, its typed refusals, and that the
// scope is checked before the file is read.
describe('plan import on core.plan (CAN-4165 PR 5a)', () => {
  const imports = { projectId: WORKSPACE_ID, worktreeId: 'golden-wt-import' };
  const params = {
    scope: imports,
    repoId: WORKSPACE_ROOT_REPO_ID,
    path: 'docs/CORE.md',
  };
  const caller = (
    key: string,
    grants: CanopyCallerDescriptor['grants'] = ['core.plan.write'],
  ): {
    caller: CanopyCallerDescriptor;
    metadata: { idempotencyKey: string };
  } => ({
    caller: { ...RENDERER, grants },
    metadata: { idempotencyKey: key },
  });
  let importRoot: string;

  async function storedIds(): Promise<string[]> {
    return (
      await persistence.listTrackedPlans(imports.projectId, imports.worktreeId)
    ).map((plan) => plan.id);
  }

  beforeAll(async () => {
    const { resolveWorktreeCwd } = await import('../lib/resolve-worktree');
    importRoot = resolveWorktreeCwd(imports.projectId, imports.worktreeId);
    mkdirSync(join(importRoot, 'docs'), { recursive: true });
    writeFileSync(
      join(importRoot, 'docs', 'CORE.md'),
      '# Core import\n\nFrom the dispatcher.',
    );
    writeFileSync(join(importRoot, 'notes.json'), '{}');
  });

  it('serves the import channel through core.plan.import with only core.plan.write, and answers as before', async () => {
    const response = await invoke<{
      plan: TrackedPlanData | null;
      trackedPlanFilePath: string;
    }>(IPC_CHANNELS.trackedPlansImport, {
      ...imports,
      filePath: 'docs/CORE.md',
      repoId: WORKSPACE_ID,
    });
    expect(dispatched()).toEqual([
      {
        name: 'core.plan.import',
        caller: { ...RENDERER, grants: ['core.plan.write'] },
      },
    ]);
    const plan = must(response.plan);
    expect(plan).toMatchObject({
      ...imports,
      source: 'imported',
      title: 'Core import',
      content: '# Core import\n\nFrom the dispatcher.',
      sourceFilePath: 'docs/CORE.md',
      sourceRepoId: WORKSPACE_ROOT_REPO_ID,
      latestRevisionNumber: 1,
    });
    await expect(
      persistence.getTrackedPlan(
        imports.projectId,
        imports.worktreeId,
        plan.id,
      ),
    ).resolves.toEqual(plan);
    expect(response.trackedPlanFilePath).toBe(
      join(
        dataDir,
        'workspaces',
        WORKSPACE_ID,
        'plans',
        'golden-wt-import.json',
      ),
    );
    // The window that asked hears of it as it always did; no other does.
    expect(windowSends).toEqual([
      {
        channel: IPC_CHANNELS.trackedPlansUpdated,
        payload: { ...imports, plan },
      },
    ]);
    expect(broadcasts).toEqual([]);
    // Refusals keep the messages the channel always gave.
    for (const [filePath, message] of [
      [
        'notes.json',
        'Only Markdown (.md) and plain text (.txt) plan documents can be imported.',
      ],
      ['missing.md', 'Could not read the selected file'],
      [
        join(importRoot, 'docs', 'CORE.md'),
        'Plan import paths must be relative to the worktree.',
      ],
    ])
      await expect(
        invoke(IPC_CHANNELS.trackedPlansImport, {
          ...imports,
          filePath,
          repoId: WORKSPACE_ID,
        }),
      ).rejects.toThrow(message);
  });

  it('imports a worktree file through core.plan.import once per key, and announces each import to every window', async () => {
    const before = await storedIds();
    const first = await dispatcher.instruction(
      'core.plan.import',
      params,
      caller('import-1'),
    );
    const repeat = await dispatcher.instruction(
      'core.plan.import',
      params,
      caller('import-1'),
    );
    expect(repeat).toEqual(first);
    expect(first.plan).toMatchObject({
      ...imports,
      source: 'imported',
      title: 'Core import',
      content: '# Core import\n\nFrom the dispatcher.',
      sourceFilePath: 'docs/CORE.md',
      sourceRepoId: WORKSPACE_ROOT_REPO_ID,
      latestRevisionNumber: 1,
    });
    await expect(
      dispatcher.instruction(
        'core.plan.import',
        { ...params, path: 'docs/OTHER.md' },
        caller('import-1'),
      ),
    ).rejects.toMatchObject({ payload: { kind: 'conflict' } });
    // Another key imports the same file again, as the channel always has.
    const again = await dispatcher.instruction(
      'core.plan.import',
      params,
      caller('import-2'),
    );
    expect(again.plan.id).not.toBe(first.plan.id);
    expect((await storedIds()).sort()).toEqual(
      [...before, first.plan.id, again.plan.id].sort(),
    );
    const stored = must(
      await persistence.getTrackedPlan(
        imports.projectId,
        imports.worktreeId,
        first.plan.id,
      ),
    );
    expect(broadcasts.map(({ channel }) => channel)).toEqual([
      IPC_CHANNELS.trackedPlansUpdated,
      IPC_CHANNELS.trackedPlansUpdated,
    ]);
    expect(broadcasts[0].payload).toEqual({
      ...imports,
      plan: stored,
      change: 'upsert',
    });
  });

  it('keeps only the 16 most recent import outcomes for replay', async () => {
    const oldest = await dispatcher.instruction(
      'core.plan.import',
      params,
      caller('evict-0'),
    );
    let newest = oldest;
    for (let index = 1; index <= 16; index += 1)
      newest = await dispatcher.instruction(
        'core.plan.import',
        params,
        caller(`evict-${index}`),
      );
    // The newest key still replays; the oldest, now 17th, runs again.
    expect(
      await dispatcher.instruction(
        'core.plan.import',
        params,
        caller('evict-16'),
      ),
    ).toEqual(newest);
    const rerun = await dispatcher.instruction(
      'core.plan.import',
      params,
      caller('evict-0'),
    );
    expect(rerun.plan.id).not.toBe(oldest.plan.id);
  });

  it('refuses core.plan.import without core.plan.write and writes nothing', async () => {
    const before = await storedIds();
    const ungranted: CanopyCallerDescriptor['grants'][] = [
      [],
      ['core.plan.read'],
    ];
    for (const grants of ungranted)
      await expect(
        dispatcher.instruction(
          'core.plan.import',
          params,
          caller(`ungranted-${grants.length}`, grants),
        ),
      ).rejects.toMatchObject({ payload: { kind: 'permission_denied' } });
    expect(await storedIds()).toEqual(before);
    expect(broadcasts).toEqual([]);
  });

  it('refuses a path that is not a plan document in the worktree as typed errors, with no host path', async () => {
    const before = await storedIds();
    for (const [repoId, path] of [
      [WORKSPACE_ROOT_REPO_ID, 'notes.json'],
      [WORKSPACE_ROOT_REPO_ID, 'missing.md'],
      ['no-such-repo', 'docs/CORE.md'],
    ]) {
      const refusal: unknown = await dispatcher
        .instruction(
          'core.plan.import',
          { scope: imports, repoId, path },
          caller(`import-path-${repoId}-${path}`),
        )
        .then(
          () => null,
          (error: unknown) => error,
        );
      expect(refusal).toMatchObject({
        payload: {
          kind: 'invalid_argument',
          code: 'core.plan.importPath',
          details: { reason: 'IMPORT_PATH' },
        },
      });
      expect(
        JSON.stringify(
          refusal && typeof refusal === 'object' && 'payload' in refusal
            ? refusal.payload
            : null,
        ),
      ).not.toContain(root);
    }
    // A path that leaves the worktree never reaches the handler.
    await expect(
      dispatcher.instruction(
        'core.plan.import',
        { ...params, path: '../outside.md' },
        caller('import-path-escape'),
      ),
    ).rejects.toMatchObject({ payload: { kind: 'invalid_argument' } });
    expect(await storedIds()).toEqual(before);
    expect(broadcasts).toEqual([]);
  });

  it('checks the scope before it reads the import file', async () => {
    const { resolveWorktreeCwd } = await import('../lib/resolve-worktree');
    const viewer = {
      projectId: SHARED_CONTAINER_VIEWER_PROJECT_ID,
      worktreeId: WORKTREE_ID,
    };
    const cowork = { projectId: COWORK_ID, worktreeId: WORKTREE_ID };
    // A directory where the file would be: reading it fails as importPath,
    // so only a scope check that runs first answers the scope's refusal.
    for (const scoped of [viewer, cowork])
      mkdirSync(
        join(
          resolveWorktreeCwd(scoped.projectId, scoped.worktreeId),
          'SCOPE-FIRST.md',
        ),
        { recursive: true },
      );
    await expect(
      dispatcher.instruction(
        'core.plan.import',
        {
          scope: viewer,
          repoId: WORKSPACE_ROOT_REPO_ID,
          path: 'SCOPE-FIRST.md',
        },
        caller('import-viewer'),
      ),
    ).rejects.toMatchObject({
      payload: {
        kind: 'permission_denied',
        code: 'core.plan.readOnlyScope',
      },
    });
    await expect(
      dispatcher.instruction(
        'core.plan.import',
        {
          scope: cowork,
          repoId: WORKSPACE_ROOT_REPO_ID,
          path: 'SCOPE-FIRST.md',
        },
        caller('import-cowork'),
      ),
    ).rejects.toMatchObject({
      payload: {
        kind: 'failed_precondition',
        code: 'core.plan.unsupportedScope',
      },
    });
    expect(broadcasts).toEqual([]);
  });

  // Behaviour changes of PR 5a on the import channel, pinned deliberately.
  it('refuses an import path that leaves the worktree and comes back (PR 5a change)', async () => {
    const before = await storedIds();
    await expect(
      invoke(IPC_CHANNELS.trackedPlansImport, {
        ...imports,
        filePath: `../${imports.worktreeId}/docs/CORE.md`,
        repoId: WORKSPACE_ID,
      }),
    ).rejects.toThrow('Plan import path must stay inside the worktree.');
    expect(await storedIds()).toEqual(before);
  });

  it('refuses an import file name with a backslash before dispatch (PR 5a change)', async () => {
    const before = await storedIds();
    await expect(
      invoke(IPC_CHANNELS.trackedPlansImport, {
        ...imports,
        filePath: 'docs/Q1\\Review.md',
        repoId: WORKSPACE_ID,
      }),
    ).rejects.toThrow("Plan import paths can't contain a backslash.");
    expect(dispatched()).toEqual([]);
    expect(await storedIds()).toEqual(before);
  });

  it('refuses an import file name with a drive-like prefix before dispatch (PR 5a change)', async () => {
    const before = await storedIds();
    await expect(
      invoke(IPC_CHANNELS.trackedPlansImport, {
        ...imports,
        filePath: 'A: Plan.md',
        repoId: WORKSPACE_ID,
      }),
    ).rejects.toThrow(
      'Plan import paths must be plain relative paths inside the worktree.',
    );
    expect(dispatched()).toEqual([]);
    expect(await storedIds()).toEqual(before);
  });

  it('still imports a nested file name with spaces, which the portable path allows', async () => {
    mkdirSync(join(importRoot, 'docs', 'My Plans'), { recursive: true });
    writeFileSync(
      join(importRoot, 'docs', 'My Plans', 'Q1 review.md'),
      '# Q1 review',
    );
    const before = await storedIds();
    const response = await invoke<{ plan: TrackedPlanData | null }>(
      IPC_CHANNELS.trackedPlansImport,
      {
        ...imports,
        filePath: 'docs/My Plans/Q1 review.md',
        repoId: WORKSPACE_ID,
      },
    );
    expect(dispatched().map(({ name }) => name)).toEqual(['core.plan.import']);
    const plan = must(response.plan);
    expect(plan).toMatchObject({
      title: 'Q1 review',
      sourceFilePath: 'docs/My Plans/Q1 review.md',
    });
    expect((await storedIds()).sort()).toEqual([...before, plan.id].sort());
  });

  it('answers a missing import file in a recipient or cowork scope with the scope refusal (PR 5a change)', async () => {
    for (const [projectId, message] of [
      [
        SHARED_CONTAINER_VIEWER_PROJECT_ID,
        'Shared-container recipient workspaces are read-only',
      ],
      [
        COWORK_ID,
        `Tracked plans are not available for cowork project ${COWORK_ID}`,
      ],
    ])
      await expect(
        invoke(IPC_CHANNELS.trackedPlansImport, {
          projectId,
          worktreeId: WORKTREE_ID,
          filePath: 'MISSING-SCOPE.md',
          repoId: WORKSPACE_ROOT_REPO_ID,
        }),
      ).rejects.toThrow(message);
  });
});

// CAN-4165 PR 5b: the detected-plans channels project core.plan.detected.*,
// which the desktop dispatcher serves over the existing detected-plans
// writer. The detection case above pins the channels' answers; these pin the
// operations they dispatch, their grants, typed refusals, replay, that the
// scope is checked before anything is read, and the channel changes the move
// makes on purpose.
describe('detected plans on core.plan (CAN-4165 PR 5b)', () => {
  type DetectedEntry = { id: string; sourceFilePath: string; status: string };
  const VIEWER = {
    projectId: SHARED_CONTAINER_VIEWER_PROJECT_ID,
    worktreeId: WORKTREE_ID,
  };
  const COWORK = { projectId: COWORK_ID, worktreeId: WORKTREE_ID };
  const at = (
    worktreeId: string,
  ): { projectId: string; worktreeId: string } => ({
    projectId: WORKSPACE_ID,
    worktreeId,
  });
  const caller = (
    key: string,
    grants: CanopyCallerDescriptor['grants'] = ['core.plan.write'],
  ): {
    caller: CanopyCallerDescriptor;
    metadata: { idempotencyKey: string };
  } => ({
    caller: { ...RENDERER, grants },
    metadata: { idempotencyKey: key },
  });
  const reader = (
    grants: CanopyCallerDescriptor['grants'] = ['core.plan.read'],
  ): { caller: CanopyCallerDescriptor } => ({
    caller: { ...RENDERER, grants },
  });
  // Parses, but no reader supports it: every mutation refuses it.
  const DAMAGED = '{"version":99,"entries":[]}';
  let detectedFile: (scoped: {
    projectId: string;
    worktreeId: string;
  }) => string;

  function writeDetected(
    scoped: { projectId: string; worktreeId: string },
    raw: string,
  ): string {
    const file = detectedFile(scoped);
    mkdirSync(join(file, '..'), { recursive: true });
    writeFileSync(file, raw);
    return file;
  }

  function refusal(promise: Promise<unknown>): Promise<unknown> {
    return promise.then(
      () => null,
      (error: unknown) => error,
    );
  }

  beforeAll(async () => {
    const { resolveDetectedPlansFilePath } =
      await import('../lib/resolve-worktree');
    detectedFile = (scoped): string =>
      resolveDetectedPlansFilePath(scoped.projectId, scoped.worktreeId);
  });

  it('serves each detected-plans channel through core.plan.detected with only the grant it needs, and answers as before', async () => {
    const scoped = at('golden-wt-detected-ipc');
    const scanned = await invoke<{
      entries: DetectedEntry[];
      newlyDetected: DetectedEntry[];
    }>(IPC_CHANNELS.detectedPlansScan, {
      ...scoped,
      chatId: 'golden-chat-5b',
      candidatePaths: ['plan.md', 'src/index.ts'],
    });
    const entryId = must(scanned.newlyDetected[0]).id;
    const listed = await invoke<DetectedEntry[]>(
      IPC_CHANNELS.detectedPlansList,
      scoped,
    );
    const updated = await invoke<DetectedEntry[]>(
      IPC_CHANNELS.detectedPlansUpdate,
      { ...scoped, entryId, status: 'dismissed' },
    );
    expect(dispatched().sort((a, b) => a.name.localeCompare(b.name))).toEqual(
      [
        ['core.plan.detected.list', 'core.plan.read'],
        ['core.plan.detected.scan', 'core.plan.write'],
        ['core.plan.detected.update', 'core.plan.write'],
      ].map(([name, grant]) => ({
        name,
        caller: { ...RENDERER, grants: [grant] },
      })),
    );
    expect(scanned.newlyDetected.map((entry) => entry.sourceFilePath)).toEqual([
      'plan.md',
    ]);
    expect(scanned.entries).toEqual(scanned.newlyDetected);
    expect(listed).toEqual(scanned.entries);
    expect(updated.map((entry) => entry.status)).toEqual(['dismissed']);
    // The main window hears of the scan's additions and of the update, as it
    // always did; no other window does.
    expect(windowSends).toEqual([
      {
        channel: IPC_CHANNELS.detectedPlansUpdated,
        payload: { ...scoped, entries: scanned.entries },
      },
      {
        channel: IPC_CHANNELS.detectedPlansUpdated,
        payload: { ...scoped, entries: updated },
      },
    ]);
    expect(broadcasts).toEqual([]);
  });

  it('scans and updates once per key, refuses a reused key with other parameters, and finds nothing new under another key', async () => {
    const scope = at('golden-wt-detected-keyed');
    const params = {
      scope,
      chatId: 'golden-chat-5b',
      candidatePaths: ['docs/plan.md'],
    };
    const first = await dispatcher.instruction(
      'core.plan.detected.scan',
      params,
      caller('detected-scan-1'),
    );
    const repeat = await dispatcher.instruction(
      'core.plan.detected.scan',
      params,
      caller('detected-scan-1'),
    );
    expect(repeat).toEqual(first);
    expect(first.newlyDetected.map((entry) => entry.sourceFilePath)).toEqual([
      'docs/plan.md',
    ]);
    await expect(
      dispatcher.instruction(
        'core.plan.detected.scan',
        { ...params, candidatePaths: ['other/plan.md'] },
        caller('detected-scan-1'),
      ),
    ).rejects.toMatchObject({ payload: { kind: 'conflict' } });
    const again = await dispatcher.instruction(
      'core.plan.detected.scan',
      params,
      caller('detected-scan-2'),
    );
    expect(again).toEqual({ detected: first.detected, newlyDetected: [] });
    const update = {
      scope,
      entryId: must(first.newlyDetected[0]).id,
      bannerSeen: true,
    };
    const updated = await dispatcher.instruction(
      'core.plan.detected.update',
      update,
      caller('detected-update-1'),
    );
    await expect(
      dispatcher.instruction(
        'core.plan.detected.update',
        update,
        caller('detected-update-1'),
      ),
    ).resolves.toEqual(updated);
    await expect(
      dispatcher.instruction(
        'core.plan.detected.update',
        { ...update, bannerSeen: false },
        caller('detected-update-1'),
      ),
    ).rejects.toMatchObject({ payload: { kind: 'conflict' } });
    await expect(
      dispatcher.query('core.plan.detected.list', { scope }, reader()),
    ).resolves.toEqual(updated);
    // A write from another binding reaches every window (CAN-4165 PR 7c):
    // the scan that stored an entry and the first update, never a replay or
    // a scan that stored nothing.
    expect(broadcasts).toEqual([
      {
        channel: IPC_CHANNELS.detectedPlansUpdated,
        payload: { ...scope, entries: first.detected },
      },
      {
        channel: IPC_CHANNELS.detectedPlansUpdated,
        payload: { ...scope, entries: updated.detected },
      },
    ]);
  });

  it("replays a detected update's lost reply after 40 other updates landed, without re-applying it over a newer status (PR 7c)", async () => {
    // The relay admits 32 calls, so a same-key retry can follow many other
    // committed writes; its stored outcome must still be there.
    const scope = at('golden-wt-detected-replay-window');
    const scanned = await dispatcher.instruction(
      'core.plan.detected.scan',
      { scope, chatId: 'golden-chat-5b', candidatePaths: ['docs/plan.md'] },
      caller('detected-window-scan'),
    );
    const entryId = must(scanned.newlyDetected[0]).id;
    const lost = { scope, entryId, status: 'dismissed' as const };
    const first = await dispatcher.instruction(
      'core.plan.detected.update',
      lost,
      caller('detected-window-lost'),
    );
    for (let index = 0; index < 39; index += 1)
      await dispatcher.instruction(
        'core.plan.detected.update',
        { scope, entryId, bannerSeen: index % 2 === 0 },
        caller(`detected-window-other-${index}`),
      );
    await dispatcher.instruction(
      'core.plan.detected.update',
      { scope, entryId, status: 'imported', importedPlanId: 'plan-imported' },
      caller('detected-window-import'),
    );
    await expect(
      dispatcher.instruction(
        'core.plan.detected.update',
        lost,
        caller('detected-window-lost'),
      ),
    ).resolves.toEqual(first);
    const saved = await dispatcher.query(
      'core.plan.detected.list',
      { scope },
      reader(),
    );
    expect(saved.detected.map((entry) => entry.status)).toEqual(['imported']);
  });

  it('keeps only the 256 most recent scan and update outcomes for replay (16 before PR 7c)', async () => {
    const scope = at('golden-wt-detected-evict');
    const scan = {
      scope,
      chatId: 'golden-chat-5b',
      candidatePaths: ['docs/plan.md'],
    };
    const first = await dispatcher.instruction(
      'core.plan.detected.scan',
      scan,
      caller('detected-evict-scan-0'),
    );
    const update = {
      scope,
      entryId: must(first.newlyDetected[0]).id,
      bannerSeen: true,
    };
    for (let index = 0; index <= 256; index += 1) {
      if (index > 0)
        await dispatcher.instruction(
          'core.plan.detected.scan',
          scan,
          caller(`detected-evict-scan-${index}`),
        );
      await dispatcher.instruction(
        'core.plan.detected.update',
        update,
        caller(`detected-evict-update-${index}`),
      );
    }
    // The newest keys still refuse other parameters; the oldest, now 257th,
    // are forgotten and run again.
    await expect(
      dispatcher.instruction(
        'core.plan.detected.scan',
        { ...scan, candidatePaths: ['other/plan.md'] },
        caller('detected-evict-scan-256'),
      ),
    ).rejects.toMatchObject({ payload: { kind: 'conflict' } });
    await expect(
      dispatcher.instruction(
        'core.plan.detected.scan',
        { ...scan, candidatePaths: ['other/plan.md'] },
        caller('detected-evict-scan-0'),
      ),
    ).resolves.toHaveProperty('newlyDetected');
    await expect(
      dispatcher.instruction(
        'core.plan.detected.update',
        { ...update, bannerSeen: false },
        caller('detected-evict-update-0'),
      ),
    ).resolves.toHaveProperty('detected');
  });

  it('does not detect a file the portable path cannot name, and still detects one beside it (PR 5b change)', async () => {
    const scope = at('golden-wt-detected-unportable');
    const scanned = await dispatcher.instruction(
      'core.plan.detected.scan',
      {
        scope,
        chatId: 'golden-chat-5b',
        candidatePaths: [
          'docs/superpowers/specs/Q1\\Review.md',
          'C:notes/plan.md',
        ],
      },
      caller('detected-unportable-1'),
    );
    expect(scanned).toEqual({ detected: [], newlyDetected: [] });
    expect(existsSync(detectedFile(scope))).toBe(false);
    const beside = await dispatcher.instruction(
      'core.plan.detected.scan',
      {
        scope,
        chatId: 'golden-chat-5b',
        candidatePaths: [
          'docs/superpowers/specs/Q1 Review.md',
          'notes/plan.md',
        ],
      },
      caller('detected-unportable-2'),
    );
    expect(
      beside.newlyDetected.map((entry) => entry.sourceFilePath).sort(),
    ).toEqual(['docs/superpowers/specs/Q1 Review.md', 'notes/plan.md']);
  });

  it('refuses a detected-plans file it cannot read as damaged state, and leaves it as it is', async () => {
    const scope = at('golden-wt-detected-unreadable');
    // A missing file is still an empty list, not damaged.
    await expect(
      dispatcher.instruction(
        'core.plan.detected.update',
        { scope, entryId: 'entry-1', status: 'dismissed' },
        caller('detected-unreadable-missing'),
      ),
    ).resolves.toEqual({ detected: [] });
    const scanned = await dispatcher.instruction(
      'core.plan.detected.scan',
      { scope, chatId: 'golden-chat-5b', candidatePaths: ['docs/plan.md'] },
      caller('detected-unreadable-scan-1'),
    );
    const entryId = must(scanned.newlyDetected[0]).id;
    const file = detectedFile(scope);
    const before = readFileSync(file, 'utf8');
    chmodSync(file, 0o000);
    try {
      for (const call of [
        dispatcher.instruction(
          'core.plan.detected.scan',
          { scope, chatId: 'golden-chat-5b', candidatePaths: ['x/plan.md'] },
          caller('detected-unreadable-scan-2'),
        ),
        dispatcher.instruction(
          'core.plan.detected.update',
          { scope, entryId, status: 'dismissed' },
          caller('detected-unreadable-update'),
        ),
      ])
        await expect(call).rejects.toMatchObject({
          payload: {
            kind: 'failed_precondition',
            code: 'core.plan.damagedState',
          },
        });
      // The channel answers the daemon's refusal: the writer's own error
      // stays in the daemon (CAN-9910).
      await expect(
        invoke(IPC_CHANNELS.detectedPlansUpdate, {
          ...scope,
          entryId,
          status: 'dismissed',
        }),
      ).rejects.toThrow(
        "This worktree's detected plans could not be read, so they were left unchanged.",
      );
    } finally {
      chmodSync(file, 0o600);
    }
    expect(readFileSync(file, 'utf8')).toBe(before);
  });

  it('answers a save the writer cannot make as internal, not damaged state, and leaves the file as it is', async () => {
    const scope = at('golden-wt-detected-unwritable');
    const scanned = await dispatcher.instruction(
      'core.plan.detected.scan',
      { scope, chatId: 'golden-chat-5b', candidatePaths: ['docs/plan.md'] },
      caller('detected-unwritable-scan'),
    );
    const entryId = must(scanned.newlyDetected[0]).id;
    const file = detectedFile(scope);
    const before = readFileSync(file, 'utf8');
    // Readable but not writable: the save fails, which is not damaged state.
    // The directory is read-only, since a save installs a sibling (PR 7c).
    chmodSync(dirname(file), 0o555);
    try {
      await expect(
        dispatcher.instruction(
          'core.plan.detected.update',
          { scope, entryId, status: 'dismissed' },
          caller('detected-unwritable-update'),
        ),
      ).rejects.toMatchObject({ payload: { kind: 'internal' } });
    } finally {
      chmodSync(dirname(file), 0o755);
    }
    expect(readFileSync(file, 'utf8')).toBe(before);
  });

  it("announces two writers' detected-plan changes in commit order, so the last push is the saved list (PR 7c)", async () => {
    // The main window applies pushes only, so they must arrive in the order
    // the writes committed: two relay writes, and a channel write beside a
    // relay write.
    const scope = at('golden-wt-detected-order');
    const scanned = await dispatcher.instruction(
      'core.plan.detected.scan',
      {
        scope,
        chatId: 'golden-chat-5b',
        candidatePaths: ['a/plan.md', 'b/plan.md', 'c/plan.md'],
      },
      caller('detected-order-scan'),
    );
    const [first, second, third] = scanned.newlyDetected.map((entry) =>
      must(entry),
    );
    const announced = (): unknown[] =>
      pushes
        .filter(
          (push) =>
            push.channel === IPC_CHANNELS.detectedPlansUpdated &&
            JSON.stringify(push.payload).includes(scope.worktreeId),
        )
        .map((push) => push.payload);
    const saved = async (): Promise<unknown> => ({
      ...scope,
      entries: (
        await dispatcher.query('core.plan.detected.list', { scope }, reader())
      ).detected,
    });
    pushes.length = 0;
    await Promise.all([
      dispatcher.instruction(
        'core.plan.detected.update',
        { scope, entryId: must(first).id, status: 'dismissed' },
        caller('detected-order-update-1'),
      ),
      dispatcher.instruction(
        'core.plan.detected.update',
        { scope, entryId: must(second).id, bannerSeen: true },
        caller('detected-order-update-2'),
      ),
    ]);
    expect(announced()).toHaveLength(2);
    expect(announced().at(-1)).toEqual(await saved());
    pushes.length = 0;
    await Promise.all([
      invoke(IPC_CHANNELS.detectedPlansUpdate, {
        ...scope,
        entryId: must(third).id,
        status: 'dismissed',
      }),
      dispatcher.instruction(
        'core.plan.detected.update',
        { scope, entryId: must(first).id, bannerSeen: true },
        caller('detected-order-update-3'),
      ),
    ]);
    expect(announced()).toHaveLength(2);
    expect(announced().at(-1)).toEqual(await saved());
  });

  it('keeps the last saved detected plans when a save fails partway, and leaves no temporary file (PR 7c)', async () => {
    const scope = at('golden-wt-detected-torn');
    const scanned = await dispatcher.instruction(
      'core.plan.detected.scan',
      { scope, chatId: 'golden-chat-5b', candidatePaths: ['docs/plan.md'] },
      caller('detected-torn-scan'),
    );
    const entryId = must(scanned.newlyDetected[0]).id;
    const file = detectedFile(scope);
    const before = readFileSync(file, 'utf8');
    const actual = jest.requireActual<typeof FsPromises>('node:fs/promises');
    const failure = Object.assign(new Error('EIO: i/o error, write'), {
      code: 'EIO',
    });
    // The disk fails mid-save: a write in place leaves half the file behind,
    // and a write to a sibling never gets renamed over it.
    jest.mocked(writeFile).mockImplementation(async (path, data) => {
      if (path !== file) return actual.writeFile(path, data);
      await actual.writeFile(
        file,
        typeof data === 'string' ? data.slice(0, 10) : '',
      );
      throw failure;
    });
    jest.mocked(rename).mockImplementation(async (from, to) => {
      if (to !== file) return actual.rename(from, to);
      throw failure;
    });
    try {
      await expect(
        dispatcher.instruction(
          'core.plan.detected.update',
          { scope, entryId, status: 'dismissed' },
          caller('detected-torn-update'),
        ),
      ).rejects.toMatchObject({ payload: { kind: 'internal' } });
    } finally {
      jest.mocked(writeFile).mockImplementation(actual.writeFile);
      jest.mocked(rename).mockImplementation(actual.rename);
    }
    expect(readFileSync(file, 'utf8')).toBe(before);
    // Each save installs a new file, owner-only like the rest of the data root.
    if (process.platform !== 'win32')
      expect(statSync(file).mode & 0o777).toBe(0o600);
    await expect(
      dispatcher.query('core.plan.detected.list', { scope }, reader()),
    ).resolves.toEqual({ detected: scanned.detected });
    const siblings = await readdir(dirname(file));
    expect(siblings.filter((name) => name.includes(basename(file)))).toEqual([
      basename(file),
    ]);
  });

  it('refuses a directory where the detected-plans file belongs as damaged state', async () => {
    const blocked = at('golden-wt-detected-directory');
    mkdirSync(detectedFile(blocked), { recursive: true });
    await expect(
      dispatcher.instruction(
        'core.plan.detected.scan',
        {
          scope: blocked,
          chatId: 'golden-chat-5b',
          candidatePaths: ['docs/plan.md'],
        },
        caller('detected-directory-scan'),
      ),
    ).rejects.toMatchObject({
      payload: { kind: 'failed_precondition', code: 'core.plan.damagedState' },
    });
  });

  it('answers a detection rule the matcher cannot compile as internal, not damaged state', async () => {
    const scope = at('golden-wt-detected-bad-rule');
    await dispatcher.instruction(
      'core.plan.detected.scan',
      { scope, chatId: 'golden-chat-5b', candidatePaths: ['docs/plan.md'] },
      caller('detected-bad-rule-1'),
    );
    const file = detectedFile(scope);
    const before = readFileSync(file, 'utf8');
    const { resolveWorktreeCwd } = await import('../lib/resolve-worktree');
    const { getPrimaryProjectConfigFilePath } =
      await import('../lib/canopy-json');
    const config = getPrimaryProjectConfigFilePath(
      resolveWorktreeCwd(scope.projectId, scope.worktreeId),
    );
    mkdirSync(join(config, '..'), { recursive: true });
    // Longer than the matcher compiles, which it refuses with a SyntaxError.
    writeFileSync(
      config,
      JSON.stringify({
        version: 1,
        planDetection: {
          rules: [
            {
              id: 'too-long',
              kind: 'include',
              pattern: `docs/${'x'.repeat(70_000)}.md`,
            },
          ],
        },
      }),
    );
    try {
      await expect(
        dispatcher.instruction(
          'core.plan.detected.scan',
          { scope, chatId: 'golden-chat-5b', candidatePaths: ['x/plan.md'] },
          caller('detected-bad-rule-2'),
        ),
      ).rejects.toMatchObject({ payload: { kind: 'internal' } });
    } finally {
      rmSync(config, { force: true });
    }
    expect(readFileSync(file, 'utf8')).toBe(before);
  });

  it('answers only the detections it stored when two scans race', async () => {
    const scope = at('golden-wt-detected-race');
    const scan = {
      scope,
      chatId: 'golden-chat-5b',
      candidatePaths: ['docs/plan.md'],
    };
    const scans = await Promise.all([
      dispatcher.instruction(
        'core.plan.detected.scan',
        scan,
        caller('detected-race-1'),
      ),
      dispatcher.instruction(
        'core.plan.detected.scan',
        scan,
        caller('detected-race-2'),
      ),
    ]);
    const stored = (
      await dispatcher.query('core.plan.detected.list', { scope }, reader())
    ).detected.map((entry) => entry.id);
    expect(stored).toHaveLength(1);
    expect(
      scans.flatMap((answer) => answer.newlyDetected.map((entry) => entry.id)),
    ).toEqual(stored);
  });

  it('refuses the detected-plan operations without their grants and writes nothing', async () => {
    const scope = at('golden-wt-detected-grants');
    const { newlyDetected } = await dispatcher.instruction(
      'core.plan.detected.scan',
      { scope, chatId: 'golden-chat-5b', candidatePaths: ['plan.md'] },
      caller('detected-grants-seed'),
    );
    const before = readFileSync(detectedFile(scope), 'utf8');
    await expect(
      dispatcher.query('core.plan.detected.list', { scope }, reader([])),
    ).rejects.toMatchObject({ payload: { kind: 'permission_denied' } });
    for (const grants of [
      [],
      ['core.plan.read'],
    ] satisfies CanopyCallerDescriptor['grants'][]) {
      await expect(
        dispatcher.instruction(
          'core.plan.detected.scan',
          { scope, chatId: 'golden-chat-5b', candidatePaths: ['docs/plan.md'] },
          caller(`detected-grants-scan-${grants.length}`, grants),
        ),
      ).rejects.toMatchObject({ payload: { kind: 'permission_denied' } });
      await expect(
        dispatcher.instruction(
          'core.plan.detected.update',
          { scope, entryId: must(newlyDetected[0]).id, status: 'dismissed' },
          caller(`detected-grants-update-${grants.length}`, grants),
        ),
      ).rejects.toMatchObject({ payload: { kind: 'permission_denied' } });
    }
    expect(readFileSync(detectedFile(scope), 'utf8')).toBe(before);
  });

  it('refuses a recipient scope, a cowork scope and a damaged file as typed errors, and lists none for them', async () => {
    const damaged = at('golden-wt-detected-damaged');
    const file = writeDetected(damaged, DAMAGED);
    const scan = (scope: {
      projectId: string;
      worktreeId: string;
    }): Promise<unknown> =>
      refusal(
        dispatcher.instruction(
          'core.plan.detected.scan',
          { scope, chatId: 'golden-chat-5b', candidatePaths: ['plan.md'] },
          caller(`detected-typed-scan-${scope.projectId}-${scope.worktreeId}`),
        ),
      );
    const update = (scope: {
      projectId: string;
      worktreeId: string;
    }): Promise<unknown> =>
      refusal(
        dispatcher.instruction(
          'core.plan.detected.update',
          { scope, entryId: 'entry-1', status: 'dismissed' },
          caller(
            `detected-typed-update-${scope.projectId}-${scope.worktreeId}`,
          ),
        ),
      );
    for (const call of [scan, update]) {
      await expect(call(VIEWER)).resolves.toMatchObject({
        payload: {
          kind: 'permission_denied',
          code: 'core.plan.readOnlyScope',
        },
      });
      await expect(call(COWORK)).resolves.toMatchObject({
        payload: {
          kind: 'failed_precondition',
          code: 'core.plan.unsupportedScope',
        },
      });
      await expect(call(damaged)).resolves.toMatchObject({
        payload: {
          kind: 'failed_precondition',
          code: 'core.plan.damagedState',
          details: { reason: 'DAMAGED_STATE' },
        },
      });
    }
    expect(readFileSync(file, 'utf8')).toBe(DAMAGED);
    for (const scope of [COWORK, damaged])
      await expect(
        dispatcher.query('core.plan.detected.list', { scope }, reader()),
      ).resolves.toEqual({ detected: [] });
    // Through the channel a damaged scan answers the daemon's refusal: the
    // writer's own error stays in the daemon (CAN-9910).
    await expect(
      invoke(IPC_CHANNELS.detectedPlansScan, {
        ...damaged,
        chatId: 'golden-chat-5b',
        candidatePaths: ['plan.md'],
      }),
    ).rejects.toThrow(
      "This worktree's detected plans could not be read, so they were left unchanged.",
    );
    expect(readFileSync(file, 'utf8')).toBe(DAMAGED);
    expect(windowSends).toEqual([]);
  });

  it('checks the scope before it reads the rules or the detected plans', async () => {
    // A damaged file where the recipient's detected plans would be: reading
    // it first answers damagedState, so only a scope check that runs first
    // answers the recipient's refusal.
    const file = writeDetected(VIEWER, DAMAGED);
    // The rules and the display read swallow failures, so only a spy shows
    // they never run for a refused scope: the daemon's rule source reads the
    // preferences file first, and its reads and saves go through these mocks.
    const fsPromises = await import('node:fs/promises');
    const reads = jest.mocked(fsPromises.readFile);
    const updates = jest.mocked(fsPromises.writeFile);
    reads.mockClear();
    updates.mockClear();
    const readsOf = (path: string): unknown[][] =>
      reads.mock.calls.filter(([read]) => read === path);
    try {
      await expect(
        dispatcher.instruction(
          'core.plan.detected.scan',
          {
            scope: VIEWER,
            chatId: 'golden-chat-5b',
            candidatePaths: ['plan.md'],
          },
          caller('detected-scope-first-scan'),
        ),
      ).rejects.toMatchObject({
        payload: {
          kind: 'permission_denied',
          code: 'core.plan.readOnlyScope',
        },
      });
      await expect(
        dispatcher.instruction(
          'core.plan.detected.update',
          { scope: VIEWER, entryId: 'entry-1', status: 'dismissed' },
          caller('detected-scope-first-update'),
        ),
      ).rejects.toMatchObject({
        payload: {
          kind: 'permission_denied',
          code: 'core.plan.readOnlyScope',
        },
      });
      expect(
        reads.mock.calls.filter(
          ([read]) =>
            typeof read === 'string' && read.endsWith('preferences.json'),
        ),
      ).toEqual([]);
      expect(readsOf(file)).toEqual([]);
      expect(updates).not.toHaveBeenCalled();
    } finally {
      reads.mockClear();
    }
    expect(readFileSync(file, 'utf8')).toBe(DAMAGED);
    rmSync(file, { force: true });
  });

  it('answers an update for an entry the scope does not have with its unchanged list', async () => {
    const scope = at('golden-wt-detected-absent');
    const { detected } = await dispatcher.instruction(
      'core.plan.detected.scan',
      { scope, chatId: 'golden-chat-5b', candidatePaths: ['plan.md'] },
      caller('detected-absent-seed'),
    );
    await expect(
      dispatcher.instruction(
        'core.plan.detected.update',
        { scope, entryId: 'no-such-entry', status: 'dismissed' },
        caller('detected-absent-update'),
      ),
    ).resolves.toEqual({ detected });
  });

  // Channel changes of PR 5b, pinned deliberately.
  it('refuses a recipient scan, and the banner update of a recipient entry, with the read-only message (PR 5b change)', async () => {
    const entry = {
      id: 'recipient-entry',
      sourceRepoId: WORKSPACE_ROOT_REPO_ID,
      sourceFilePath: 'plan.md',
      status: 'detected',
      bannerSeen: false,
      detectedInChatId: 'golden-chat-5b',
      detectedAt: '2026-11-23T00:00:00.000Z',
    };
    const raw = JSON.stringify({ version: 1, entries: [entry] }, null, 2);
    const file = writeDetected(VIEWER, raw);
    // The banner's import and dismiss both update the entry's status.
    for (const status of ['imported', 'dismissed'])
      await expect(
        invoke(IPC_CHANNELS.detectedPlansUpdate, {
          ...VIEWER,
          entryId: entry.id,
          status,
          ...(status === 'imported' ? { importedPlanId: 'plan-1' } : {}),
        }),
      ).rejects.toThrow('Shared-container recipient workspaces are read-only');
    await expect(
      invoke(IPC_CHANNELS.detectedPlansScan, {
        ...VIEWER,
        chatId: 'golden-chat-5b',
        candidatePaths: ['docs/plan.md'],
      }),
    ).rejects.toThrow('Shared-container recipient workspaces are read-only');
    expect(readFileSync(file, 'utf8')).toBe(raw);
    expect(windowSends).toEqual([]);
    rmSync(file, { force: true });
  });

  it('answers a cowork scan with nothing before dispatching it (PR 5b change)', async () => {
    await expect(
      invoke(IPC_CHANNELS.detectedPlansScan, {
        ...COWORK,
        chatId: 'golden-chat-5b',
        candidatePaths: ['plan.md'],
      }),
    ).resolves.toEqual({ entries: [], newlyDetected: [] });
    expect(dispatched()).toEqual([]);
    expect(windowSends).toEqual([]);
  });

  it('drops candidate paths that cannot match before dispatch, and lets the operation refuse too many (PR 5b change)', async () => {
    const scoped = at('golden-wt-detected-paths');
    const scanned = await invoke<{ newlyDetected: DetectedEntry[] }>(
      IPC_CHANNELS.detectedPlansScan,
      {
        ...scoped,
        chatId: 'golden-chat-5b',
        candidatePaths: ['', `${'x'.repeat(4_090)}/plan.md`, 'plan.md'],
      },
    );
    expect(scanned.newlyDetected.map((entry) => entry.sourceFilePath)).toEqual([
      'plan.md',
    ]);
    const scans = dispatcherCalls
      .calls()
      .filter(([name]) => name === 'core.plan.detected.scan');
    expect(scans).toHaveLength(1);
    expect(must(scans[0])[1]).toMatchObject({ candidatePaths: ['plan.md'] });
    await expect(
      invoke(IPC_CHANNELS.detectedPlansScan, {
        ...scoped,
        chatId: 'golden-chat-5b',
        candidatePaths: Array.from({ length: 10_001 }, () => 'src/index.ts'),
      }),
    ).rejects.toThrow('Invalid operation parameters.');
  });
});

describe('detected-plan writes after a lost daemon reply (CAN-9910)', () => {
  it('announces the list as it is now when a same-key retry replays an older one', async () => {
    const { createCorePlanAdapter } =
      await import('../canopy-runtime/core-plan-adapter');
    const { CanopyOperationError } = await import('@canopy/core-runtime');
    const scope = { projectId: 'golden-plans', worktreeId: 'golden-wt-lost' };
    const entry = (
      status: 'detected' | 'dismissed' | 'imported',
    ): Record<string, unknown> => ({
      id: 'entry-1',
      sourceRepoId: WORKSPACE_ROOT_REPO_ID,
      sourceFilePath: 'plan.md',
      status,
      bannerSeen: false,
      detectedInChatId: 'golden-chat-lost',
      detectedAt: '2026-12-11T00:00:00.000Z',
    });
    // The dismissal commits, but its reply is lost and the windows can't be
    // reconciled during the outage; a retry is refused before the send; a
    // newer import commits; the next retry replays the dismissal's list,
    // which is no longer current.
    const update = jest
      .fn()
      .mockRejectedValueOnce(
        new CanopyOperationError({
          kind: 'unavailable',
          message: 'The reply was lost.',
          retry: { kind: 'same_idempotency_key' },
        }),
      )
      .mockRejectedValueOnce(
        new CanopyOperationError({
          kind: 'unavailable',
          message: 'Nothing was sent.',
          retry: { kind: 'never' },
        }),
      )
      .mockResolvedValueOnce({ detected: [entry('dismissed')] });
    const detectedList = jest
      .fn()
      .mockRejectedValueOnce(new Error('The daemon is unavailable.'))
      .mockResolvedValue([entry('imported')]);
    // The production publisher, inside the legacy channels' projection,
    // which announces nothing for a write the channel answers itself.
    const { withTrackedPlansIpcProjection } =
      await import('../canopy-runtime/plan-update-publisher');
    const adapter = createCorePlanAdapter({
      operations: { detectedList } as never,
      detectedWrites: { scan: jest.fn(), update },
      lateReconcileDelaysMs: [],
    });
    broadcasts.length = 0;
    const published = (): unknown[] =>
      broadcasts
        .filter(({ channel }) => channel === IPC_CHANNELS.detectedPlansUpdated)
        .map(({ payload }) => payload);
    const direct = adapter.instructions['core.plan.detected.update'];
    const handler = (...args: Parameters<typeof direct>): Promise<unknown> =>
      withTrackedPlansIpcProjection(async () => direct(...args));
    const params = { scope, entryId: 'entry-1', status: 'dismissed' as const };
    const context = {
      requestId: 'lost-reply',
      caller: { ...RENDERER, grants: ['core.plan.write' as const] },
      metadata: {
        idempotencyKey: 'lost-reply-key',
        deadlineAt: '2999-01-01T00:00:00.000Z',
      },
      signal: new AbortController().signal,
    };
    await expect(handler(params, context)).rejects.toMatchObject({
      payload: { retry: { kind: 'same_idempotency_key' } },
    });
    // The caller's own deadline goes with the write, so the daemon ends it
    // there too.
    expect(update).toHaveBeenNthCalledWith(
      1,
      params,
      context.caller,
      'lost-reply-key',
      context.signal,
      '2999-01-01T00:00:00.000Z',
    );
    await expect(handler(params, context)).rejects.toMatchObject({
      payload: { retry: { kind: 'never' } },
    });
    // Nothing was announced: the outage's read failed, and a refusal before
    // the send keeps the write uncertain.
    expect(published()).toEqual([]);
    // The caller gets the first outcome; the windows hear the list as it is.
    await expect(handler(params, context)).resolves.toEqual({
      detected: [entry('dismissed')],
    });
    // Every window hears the reconciled list, even from a channel's call.
    expect(published()).toEqual([{ ...scope, entries: [entry('imported')] }]);
  });

  it("sends a channel write's own push in the worktree's order, never after a newer reconciled list", async () => {
    const { createCorePlanAdapter } =
      await import('../canopy-runtime/core-plan-adapter');
    const { CanopyOperationError } = await import('@canopy/core-runtime');
    const { withTrackedPlansIpcProjection } =
      await import('../canopy-runtime/plan-update-publisher');
    const { sendToWindow } = await import('../lib/window-send');
    const scope = { projectId: 'golden-plans', worktreeId: 'golden-wt-order' };
    const entry = (
      status: 'detected' | 'dismissed' | 'imported',
    ): Record<string, unknown> => ({
      id: 'entry-1',
      sourceRepoId: WORKSPACE_ROOT_REPO_ID,
      sourceFilePath: 'plan.md',
      status,
      bannerSeen: false,
      detectedInChatId: 'golden-chat-order',
      detectedAt: '2026-12-11T00:00:00.000Z',
    });
    const lost = (): Promise<never> =>
      Promise.reject(
        new CanopyOperationError({
          kind: 'unavailable',
          message: 'The reply was lost.',
          retry: { kind: 'same_idempotency_key' },
        }),
      );
    // A lost write's reconciliation holds the worktree's turn on a slow read;
    // a channel's dismissal commits meanwhile; another lost write's
    // reconciliation then reads the newer import at once.
    let finishSlowRead!: (entries: unknown[]) => void;
    const detectedList = jest
      .fn()
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            finishSlowRead = resolve;
          }),
      )
      .mockResolvedValue([entry('imported')]);
    let commitDismissal!: (result: unknown) => void;
    const update = jest
      .fn()
      .mockImplementationOnce(lost)
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            commitDismissal = resolve;
          }),
      )
      .mockImplementationOnce(lost);
    const adapter = createCorePlanAdapter({
      operations: { detectedList } as never,
      detectedWrites: { scan: jest.fn(), update },
      lateReconcileDelaysMs: [],
    });
    const direct = adapter.instructions['core.plan.detected.update'];
    // The detected-plans channel's projection, with its push to the window
    // that asked.
    const channel = (key: string): Promise<unknown> =>
      withTrackedPlansIpcProjection(
        async () =>
          direct(
            { scope, entryId: 'entry-1', status: 'dismissed' },
            {
              requestId: key,
              caller: { ...RENDERER, grants: ['core.plan.write' as const] },
              metadata: { idempotencyKey: key },
              signal: new AbortController().signal,
            },
          ),
        (event) => {
          sendToWindow(null, IPC_CHANNELS.detectedPlansUpdated, event);
        },
      );
    pushes.length = 0;
    await expect(channel('order-lost-1')).rejects.toMatchObject({
      payload: { retry: { kind: 'same_idempotency_key' } },
    });
    const dismissal = channel('order-dismiss');
    await new Promise((resolve) => setImmediate(resolve));
    commitDismissal({ detected: [entry('dismissed')] });
    await new Promise((resolve) => setImmediate(resolve));
    await expect(channel('order-lost-2')).rejects.toMatchObject({
      payload: { retry: { kind: 'same_idempotency_key' } },
    });
    finishSlowRead([entry('detected')]);
    await expect(dismissal).resolves.toEqual({
      detected: [entry('dismissed')],
    });
    await new Promise((resolve) => setImmediate(resolve));
    // The dismissal's reply settled after another list reached the
    // windows, so it may be older than that list: the windows hear the list
    // as it is now in its turn, and the older dismissal never lands after
    // the newer import.
    expect(
      pushes
        .filter(
          ({ channel: sent }) => sent === IPC_CHANNELS.detectedPlansUpdated,
        )
        .map(({ payload }) => payload),
    ).toEqual([
      { ...scope, entries: [entry('detected')] },
      { ...scope, entries: [entry('imported')] },
      { ...scope, entries: [entry('imported')] },
    ]);
  });

  it("sends a channel write's list to the window that asked, in the worktree's turn", async () => {
    const { createCorePlanAdapter } =
      await import('../canopy-runtime/core-plan-adapter');
    const { withTrackedPlansIpcProjection } =
      await import('../canopy-runtime/plan-update-publisher');
    const scope = { projectId: 'golden-plans', worktreeId: 'golden-wt-push' };
    const dismissed = {
      id: 'entry-1',
      sourceRepoId: WORKSPACE_ROOT_REPO_ID,
      sourceFilePath: 'plan.md',
      status: 'dismissed',
      bannerSeen: false,
      detectedInChatId: 'golden-chat-push',
      detectedAt: '2026-12-11T00:00:00.000Z',
    };
    const adapter = createCorePlanAdapter({
      operations: { detectedList: jest.fn() } as never,
      detectedWrites: {
        scan: jest.fn(),
        update: jest.fn().mockResolvedValue({ detected: [dismissed] }),
      },
      lateReconcileDelaysMs: [],
    });
    const channelPushes: unknown[] = [];
    broadcasts.length = 0;
    await withTrackedPlansIpcProjection(
      async () =>
        adapter.instructions['core.plan.detected.update'](
          { scope, entryId: 'entry-1', status: 'dismissed' },
          {
            requestId: 'push-key',
            caller: { ...RENDERER, grants: ['core.plan.write' as const] },
            metadata: { idempotencyKey: 'push-key' },
            signal: new AbortController().signal,
          },
        ),
      (event) => {
        channelPushes.push(event);
      },
    );
    // The window that asked hears it from its channel, and no other window.
    expect(channelPushes).toEqual([{ ...scope, entries: [dismissed] }]);
    expect(
      broadcasts.filter(
        ({ channel }) => channel === IPC_CHANNELS.detectedPlansUpdated,
      ),
    ).toEqual([]);
  });

  it('reads the list again after a lost reply, so a scan the daemon commits later still reaches the windows', async () => {
    const { createCorePlanAdapter } =
      await import('../canopy-runtime/core-plan-adapter');
    const { CanopyOperationError } = await import('@canopy/core-runtime');
    const scope = { projectId: 'golden-plans', worktreeId: 'golden-wt-late' };
    const detected = {
      id: 'entry-late',
      sourceRepoId: WORKSPACE_ROOT_REPO_ID,
      sourceFilePath: 'late.md',
      status: 'detected',
      bannerSeen: false,
      detectedInChatId: 'golden-chat-late',
      detectedAt: '2026-12-11T00:00:00.000Z',
    };
    // The scan's reply is lost while the daemon is still probing the
    // checkout: the first read finds nothing yet, a later one the commit.
    const detectedList = jest
      .fn()
      .mockResolvedValueOnce([])
      .mockResolvedValue([detected]);
    const adapter = createCorePlanAdapter({
      operations: { detectedList } as never,
      detectedWrites: {
        scan: jest.fn().mockRejectedValue(
          new CanopyOperationError({
            kind: 'unavailable',
            message: 'The reply was lost.',
            retry: { kind: 'same_idempotency_key' },
          }),
        ),
        update: jest.fn(),
      },
      lateReconcileDelaysMs: [20],
    });
    broadcasts.length = 0;
    await expect(
      adapter.instructions['core.plan.detected.scan'](
        { scope, chatId: 'golden-chat-late', candidatePaths: ['late.md'] },
        {
          requestId: 'late-key',
          caller: { ...RENDERER, grants: ['core.plan.write' as const] },
          metadata: { idempotencyKey: 'late-key' },
          signal: new AbortController().signal,
        },
      ),
    ).rejects.toMatchObject({
      payload: { retry: { kind: 'same_idempotency_key' } },
    });
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(
      broadcasts
        .filter(({ channel }) => channel === IPC_CHANNELS.detectedPlansUpdated)
        .map(({ payload }) => payload),
    ).toEqual([
      { ...scope, entries: [] },
      { ...scope, entries: [detected] },
    ]);
  });

  it("drops a lost reply's list read that never answers once its bound passes, so a later write's reply and window push still arrive", async () => {
    const { createCorePlanAdapter } =
      await import('../canopy-runtime/core-plan-adapter');
    const { CanopyOperationError } = await import('@canopy/core-runtime');
    const { withTrackedPlansIpcProjection } =
      await import('../canopy-runtime/plan-update-publisher');
    const scope = { projectId: 'golden-plans', worktreeId: 'golden-wt-stall' };
    const dismissed = {
      id: 'entry-stall',
      sourceRepoId: WORKSPACE_ROOT_REPO_ID,
      sourceFilePath: 'stall.md',
      status: 'dismissed',
      bannerSeen: false,
      detectedInChatId: 'golden-chat-stall',
      detectedAt: '2026-12-11T00:00:00.000Z',
    };
    // The lost reply's reconciliation read never answers, as a daemon list
    // query with no deadline can; a later read would answer at once. The
    // stalled read is handed a signal that its bound aborts, so the daemon
    // request it sent is released rather than left pending.
    const readSignals: (AbortSignal | undefined)[] = [];
    const detectedList = jest
      .fn()
      .mockImplementationOnce(
        (_scope: unknown, options?: { signal?: AbortSignal }) => {
          readSignals.push(options?.signal);
          return new Promise<never>(() => undefined);
        },
      )
      .mockResolvedValue([dismissed]);
    const update = jest
      .fn()
      .mockRejectedValueOnce(
        new CanopyOperationError({
          kind: 'unavailable',
          message: 'The reply was lost.',
          retry: { kind: 'same_idempotency_key' },
        }),
      )
      .mockResolvedValueOnce({ detected: [dismissed] });
    const adapter = createCorePlanAdapter({
      operations: { detectedList } as never,
      detectedWrites: { scan: jest.fn(), update },
      lateReconcileDelaysMs: [],
      reconcileReadTimeoutMs: 20,
    });
    const write = (key: string, pushed: unknown[]): Promise<unknown> =>
      withTrackedPlansIpcProjection(
        async () =>
          adapter.instructions['core.plan.detected.update'](
            { scope, entryId: 'entry-stall', status: 'dismissed' },
            {
              requestId: key,
              caller: { ...RENDERER, grants: ['core.plan.write' as const] },
              metadata: { idempotencyKey: key },
              signal: new AbortController().signal,
            },
          ),
        (event) => {
          pushed.push(event);
        },
      );
    await expect(write('stall-lost', [])).rejects.toMatchObject({
      payload: { retry: { kind: 'same_idempotency_key' } },
    });
    const pushed: unknown[] = [];
    const late = Symbol('late');
    // The daemon answered the later write; its reply and its window's push
    // arrive within the read's bound, not only once the stalled read does.
    await expect(
      Promise.race([
        write('stall-next', pushed),
        new Promise((resolve) => setTimeout(() => resolve(late), 1_000)),
      ]),
    ).resolves.toEqual({ detected: [dismissed] });
    expect(pushed).toEqual([{ ...scope, entries: [dismissed] }]);
    expect(readSignals).toHaveLength(1);
    expect(readSignals[0]?.aborted).toBe(true);
  });

  it('routes tracked-plans:share (core.plan.share) and tracked-plans:unshare (core.plan.unshare) through core-daemon with exact ShareFailure classification and commitState (CAN-9910)', async () => {
    const route = await import('../lib/daemon-plan-write-route');
    const shareMock = jest.mocked(route.sharePlanOnDaemon);
    const unshareMock = jest.mocked(route.unsharePlanOnDaemon);
    const scope = { projectId: 'golden-plans', worktreeId: 'golden-wt-share' };
    const created = await invoke<TrackedPlanData>(
      IPC_CHANNELS.trackedPlansCreate,
      {
        ...scope,
        source: 'imported',
        title: 'Share Route Golden',
        content: '# Share Route Golden\n',
      },
    );

    const sharedPlan = {
      ...created,
      share: {
        serverId: 'https://cloud.test',
        remoteId: 'remote-golden-1',
        shareScope: 'private',
        syncStatus: 'synced',
        lastSyncedAt: '2026-12-18T12:00:00.000Z',
        lastSyncedSnapshotHash: 'snap-golden-1',
        lastSyncedLocalRevisionNumber: 1,
        lastSyncedRemoteRevisionNumber: 1,
      },
    };
    shareMock.mockResolvedValueOnce({ plan: sharedPlan });
    const okShare = await invoke<{
      ok: boolean;
      value?: TrackedPlanData | null;
    }>(IPC_CHANNELS.trackedPlansShare, {
      ...scope,
      planId: created.id,
      shareScope: 'private',
    });
    expect(okShare.ok).toBe(true);
    expect(okShare.value?.share?.remoteId).toBe('remote-golden-1');
    expect(shareMock).toHaveBeenCalledWith(
      expect.objectContaining({
        scope,
        planId: created.id,
        shareScope: 'private',
      }),
    );

    // 403 publisher_role_required with writeSent=true -> permission + unknown commitState.
    shareMock.mockRejectedValueOnce(
      new CanopyOperationError({
        kind: 'permission_denied',
        message: 'Publisher role required',
        retry: { kind: 'never' },
        details: {
          cloudCode: 'http-error',
          httpStatus: 403,
          serverCode: 'publisher_role_required',
          isValidatedServerError: true,
          stage: 'publish',
          writeSent: true,
        },
      }),
    );
    const permFail = await invoke<{
      ok: boolean;
      failure?: { kind: string; commitState: string; stage: string };
    }>(IPC_CHANNELS.trackedPlansShare, {
      ...scope,
      planId: created.id,
      shareScope: 'private',
    });
    expect(permFail).toMatchObject({
      ok: false,
      failure: {
        kind: 'permission',
        commitState: 'not-committed',
        stage: 'publish',
      },
    });

    // unsupported-capability with writeSent=false -> unsupported + not-committed.
    shareMock.mockRejectedValueOnce(
      new CanopyOperationError({
        kind: 'failed_precondition',
        message: 'Plans CRUD not supported',
        retry: { kind: 'never' },
        details: {
          cloudCode: 'unsupported-capability',
          stage: 'access',
          writeSent: false,
        },
      }),
    );
    const unsupportedFail = await invoke<{
      ok: boolean;
      failure?: { kind: string; commitState: string; stage: string };
    }>(IPC_CHANNELS.trackedPlansShare, {
      ...scope,
      planId: created.id,
      shareScope: 'private',
    });
    expect(unsupportedFail).toMatchObject({
      ok: false,
      failure: {
        kind: 'unavailable',
        commitState: 'not-committed',
        stage: 'access',
      },
    });

    // Daemon unavailable before send -> connection + not-committed.
    shareMock.mockRejectedValueOnce(
      new CanopyOperationError({
        kind: 'unavailable',
        message: 'Daemon unavailable',
        retry: { kind: 'never' },
      }),
    );
    const offlineFail = await invoke<{
      ok: boolean;
      failure?: { kind: string; commitState: string };
    }>(IPC_CHANNELS.trackedPlansShare, {
      ...scope,
      planId: created.id,
      shareScope: 'private',
    });
    expect(offlineFail).toMatchObject({
      ok: false,
      failure: {
        kind: 'connection',
        commitState: 'not-committed',
      },
    });

    // Daemon dropped reply after send -> connection + unknown commitState.
    shareMock.mockRejectedValueOnce(
      new CanopyOperationError({
        kind: 'unavailable',
        message: 'Reply lost',
        retry: { kind: 'same_idempotency_key' },
      }),
    );
    const lostReplyFail = await invoke<{
      ok: boolean;
      failure?: { kind: string; commitState: string };
    }>(IPC_CHANNELS.trackedPlansShare, {
      ...scope,
      planId: created.id,
      shareScope: 'private',
    });
    expect(lostReplyFail).toMatchObject({
      ok: false,
      failure: {
        kind: 'connection',
        commitState: 'unknown',
      },
    });

    // Local write failure after confirmed Cloud publish -> finish stage + committed commitState.
    shareMock.mockRejectedValueOnce(
      new CanopyOperationError({
        kind: 'unavailable',
        message:
          'The plan was published to Canopy Cloud, but local share state could not be saved. Try again.',
        retry: { kind: 'never' },
        details: {
          stage: 'finish',
          writeSent: true,
        },
      }),
    );
    const finishFail = await invoke<{
      ok: boolean;
      failure?: { kind: string; commitState: string; stage: string };
    }>(IPC_CHANNELS.trackedPlansShare, {
      ...scope,
      planId: created.id,
      shareScope: 'private',
    });
    expect(finishFail).toMatchObject({
      ok: false,
      failure: {
        kind: 'unavailable',
        commitState: 'committed',
        stage: 'finish',
      },
    });

    // Structured Cloud 404 preserves httpStatus and isValidatedServerError through sendPlanWriteOnDaemon.
    const { CanopyClientError } = await import('@canopy/core-client');
    const { sendPlanWriteOnDaemon } =
      await import('../lib/daemon-plan-detected-write-route');
    const daemonAccess =
      await import('../canopy-runtime/electron-daemon-access');
    const { getElectronDaemonHealth } =
      await import('../canopy-runtime/electron-daemon-health');
    const connService = daemonAccess.getElectronDaemonConnections();
    const healthSpy = jest
      .spyOn(getElectronDaemonHealth(), 'isLatched')
      .mockReturnValue(false);
    const filesCtxSpy = jest
      .spyOn(daemonAccess, 'getElectronDaemonFilesContext')
      .mockResolvedValue({
        authorityId: 'authority-1',
        dataRoot: '/tmp/golden-data',
      } as never);
    const getSpy = jest.spyOn(connService, 'get');
    const fakeController = new AbortController();
    const fakeSession = {
      signal: fakeController.signal,
      lease: { state: 'active' as const },
      client: {
        signal: fakeController.signal,
        manifest: {
          has: (_kind: string, name: string): boolean =>
            name === 'core.plan.share' || name === 'core.plan.share.events',
        },
      },
      close: (): Promise<void> => Promise.resolve(),
    };
    getSpy.mockResolvedValueOnce(fakeSession as never);
    try {
      await expect(
        sendPlanWriteOnDaemon(
          {
            platforms: { darwin: true, linux: true, win32: true },
            unavailable: () =>
              new CanopyOperationError({
                kind: 'unavailable',
                message: 'daemon unavailable',
                retry: { kind: 'never' },
              }),
            mayHaveCompleted: () =>
              new CanopyOperationError({
                kind: 'unavailable',
                message: 'may have completed',
                retry: { kind: 'same_idempotency_key' },
              }),
          },
          'core.plan.share',
          { principalId: 'local-desktop-user' },
          undefined,
          undefined,
          undefined,
          () =>
            Promise.reject(
              new CanopyClientError({
                kind: 'not_found',
                message: 'The shared plan was not found in Canopy Cloud.',
                retry: { kind: 'never' },
                details: {
                  cloudCode: 'http-error',
                  httpStatus: 404,
                  isValidatedServerError: true,
                  stage: 'publish',
                  writeSent: true,
                },
              }),
            ),
        ),
      ).rejects.toMatchObject({
        payload: {
          kind: 'not_found',
          details: {
            cloudCode: 'http-error',
            httpStatus: 404,
            isValidatedServerError: true,
            writeSent: true,
          },
        },
      });
    } finally {
      getSpy.mockRestore();
      filesCtxSpy.mockRestore();
      healthSpy.mockRestore();
    }

    // Share events stream uses its own registered `electron-main:plan-share-events`
    // client ID (separate from `electron-main:plan-detected-writes`) so writes and
    // stream reconnects never close each other's session.
    const { electronMainClientLane } =
      await import('../canopy-runtime/electron-daemon-client-ids');
    expect(electronMainClientLane('electron-main:plan-share-events')).toBe(
      'shared-events',
    );
    expect(electronMainClientLane('electron-main:plan-detected-writes')).toBe(
      'dedicated',
    );

    const actualPlanWriteRoute = jest.requireActual<typeof route>(
      '../lib/daemon-plan-write-route',
    );
    const seenClientIds: string[] = [];
    const seenStreamSignals: Array<AbortSignal | undefined> = [];
    let openCount = 0;
    let closeFirstStream = (): void => undefined;
    let secondStreamOpened = (): void => undefined;
    const onSecondOpen = new Promise<void>(
      (resolve) => (secondStreamOpened = resolve),
    );
    const healthSpy2 = jest
      .spyOn(getElectronDaemonHealth(), 'isLatched')
      .mockReturnValue(false);
    const filesCtxSpy2 = jest
      .spyOn(daemonAccess, 'getElectronDaemonFilesContext')
      .mockResolvedValue({
        authorityId: 'authority-1',
        dataRoot: '/tmp/golden-data',
      } as never);
    const streamSpy = jest
      .spyOn(connService, 'get')
      .mockImplementation((caller) => {
        seenClientIds.push(caller.clientInstanceId);
        const sessionCtrl = new AbortController();
        return Promise.resolve({
          signal: sessionCtrl.signal,
          lease: { state: 'active' as const },
          client: {
            signal: sessionCtrl.signal,
            manifest: {
              has: (_kind: string, name: string): boolean =>
                name === 'core.plan.share.events',
            },
            openStream: (
              _name: string,
              _params: unknown,
              opts: {
                signal?: AbortSignal;
                onFrame?: (frame: {
                  kind: string;
                  cursor?: { daemonEpoch: string; sequence: number };
                  item?: unknown;
                }) => void;
              },
            ) => {
              openCount += 1;
              seenStreamSignals.push(opts.signal);
              if (openCount === 1) {
                closeFirstStream = (): void => {
                  opts.onFrame?.({ kind: 'end' });
                };
              } else if (openCount === 2) {
                secondStreamOpened();
              }
              return Promise.resolve({ close: (): void => undefined });
            },
          },
          close: (): Promise<void> => Promise.resolve(),
        } as never);
      });
    const stopSub = actualPlanWriteRoute.subscribePlanShareEventsOnDaemon(
      () => undefined,
    );
    try {
      for (let i = 0; i < 40 && openCount === 0; i += 1) {
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      expect(openCount).toBe(1);
      expect(seenClientIds[0]).toBe('electron-main:plan-share-events');
      expect(seenStreamSignals[0]).toBeInstanceOf(AbortSignal);
      // Trigger stream end -> reconnects cleanly using the same events client ID.
      closeFirstStream();
      await onSecondOpen;
      expect(seenClientIds).toEqual([
        'electron-main:plan-share-events',
        'electron-main:plan-share-events',
      ]);
    } finally {
      stopSub();
      streamSpy.mockRestore();
      filesCtxSpy2.mockRestore();
      healthSpy2.mockRestore();
    }

    // Unshare routes through unsharePlanOnDaemon and returns the cleared plan.
    unshareMock.mockResolvedValueOnce({ plan: { ...created } });
    const okUnshare = await invoke<{
      ok: boolean;
      value?: TrackedPlanData | null;
    }>(IPC_CHANNELS.trackedPlansUnshare, {
      ...scope,
      planId: created.id,
    });
    expect(okUnshare.ok).toBe(true);
    expect(okUnshare.value?.share).toBeUndefined();
    expect(unshareMock).toHaveBeenCalledWith(
      expect.objectContaining({
        scope,
        planId: created.id,
      }),
    );
  });
});
