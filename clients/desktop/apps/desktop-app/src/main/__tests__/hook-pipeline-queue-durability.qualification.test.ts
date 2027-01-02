import { createHash } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import type * as NodeFs from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { z } from 'zod';
import {
  HookQueuePayloadStore,
  type HookQueueHost,
} from '@canopy/core-runtime/node/initiated-work';
import type * as OperationsModule from '@canopy/core-runtime/node/operations';
import type * as OperationServiceModule from '@canopy/core-runtime/node/operations/service';
import { OperationRecoveryUnavailableError } from '@canopy/core-runtime/node/operations/service';
import type * as PipelineStore from '@canopy/core-runtime/node/pipeline/store';
import type * as CoreProtocol from '@canopy/protocol/canopy-core';
import type {
  CuratedPipelineDetail,
  CuratedPipelineListResponse,
} from '@canopy/protocol/pipeline-catalog';
import type { OperationRecord } from '@canopy/protocol/canopy-core';
import type { ForeignActivityProjection } from '@canopy/protocol/foreign-activity';
import type { PipelineData } from '@canopy/execution-engine/types/pipeline';
import { forgetDoMock } from '../../__tests__/forgetDoMock';
import type { requestCanopyCloudJson } from '../canopy-cloud/client';
import type * as PrHookStateModule from '../lib/github-pr-hook-state';
import type * as HookPipelineModule from '../lib/hook-pipeline';
import type * as PathsModule from '../lib/paths';
import type * as PerformanceLimitsModule from '../lib/performance-limits';
import type * as RecoveryModule from '../lib/hook-recovery';
import type * as CuratedCatalog from '../pipelines/curated-pipeline-catalog';
import type { sharedPipelineDaemon } from '../pipelines/daemon-shared-route';
import type * as CarryoverModule from '../services/foreign-activity-carryover-service';
import {
  createRoutedHookQueue,
  createTestInitiatedWork,
  holdHookQueueRead,
  type TestInitiatedWork,
} from './helpers/initiated-work-runtime';

jest.setTimeout(60_000);

interface PipelineStart {
  options: {
    executionId: string;
    inputs?: Record<string, string>;
    modelConfig?: unknown;
    worktreeId?: string;
  };
}
interface QueueEvent {
  type: string;
  queueId?: string;
  error?: string;
}
interface SyncAction {
  kind: string;
}

let mockRuntime: TestInitiatedWork;
let mockRoute:
  | Awaited<ReturnType<typeof createRoutedHookQueue>>['route']
  | undefined;
let mockPipelineQueue: typeof HookPipelineModule;
let mockActive = true;
let mockStored = true;
let mockDefinitionRead:
  | PipelineStore.PipelineDefinitionStore['getStoredPipelineBySource']
  | undefined;
let mockWorktreeRead: (() => Promise<unknown>) | undefined;
let mockManagedCatalog: typeof CuratedCatalog | undefined;
class MockInvalidCatalogResponseError extends Error {}
const mockCurated = jest.fn<Promise<PipelineData>, []>();
const mockProjectAccess = jest.fn<Promise<unknown>, [{ filePath: string }]>();
let mockExecutionState = false;
let mockBeforeStart: (() => Promise<void>) | undefined;
let mockBeforeAuthorization: (() => Promise<void>) | undefined;
let mockAccessChecks = 0;
const mockAccessDecisions: unknown[] = [];
const mockReservations = new Set<string>();
let mockFreePlace = true;
const mockStarts: PipelineStart[] = [];
const mockQueueEvents: QueueEvent[] = [];
const mockListeners = new Set<(count: number) => void>();
const mockCancelledRuns: string[] = [];
let mockRunningPipelines: string[] = [];
const mockHandlers = new Map<string, () => unknown>();
let mockDaemonLatched = false;
let mockSyncDaemon: () => FakeDaemon;
let mockEventsDaemon: () => FakeDaemon;
let mockSourceListener: ((event: unknown) => void) | undefined;
const mockRevalidate = jest.fn<
  ReturnType<typeof RecoveryModule.revalidateQueuedHookWork>,
  Parameters<typeof RecoveryModule.revalidateQueuedHookWork>
>();
const mockPipeline: PipelineData = {
  info: {
    id: 'review',
    name: 'Review',
    icon: '',
    description: '',
    filename: 'review.yaml',
    createdAt: '2026-11-05T00:00:00Z',
    updatedAt: '2026-11-05T00:00:00Z',
    source: 'user',
    readonly: false,
  },
  content: {
    name: 'Review',
    on: {
      dispatch: { inputs: { subject: { type: 'string', required: true } } },
    },
    jobs: { review: { steps: [{ run: 'true' }] } },
  },
};

function mockPartially(
  path: string,
  overrides: Record<string, unknown>,
): object {
  return new Proxy(overrides, {
    get: (target, property): unknown =>
      typeof property === 'string' && property in target
        ? target[property]
        : jest.requireActual<Record<string | symbol, unknown>>(path)[property],
    has: (target, property): boolean =>
      property in target ||
      property in jest.requireActual<Record<string | symbol, unknown>>(path),
  });
}
function mockRunHandle(id: string): { id: string; cancel(): Promise<void> } {
  return {
    id,
    cancel: () => {
      mockCancelledRuns.push(id);
      return Promise.resolve();
    },
  };
}

jest.mock('@canopy/protocol/canopy-core', () =>
  jest.requireActual<typeof CoreProtocol>('@canopy/protocol/canopy-core'),
);
jest.mock('@canopy/core-runtime/node/operations', () =>
  jest.requireActual<typeof OperationsModule>(
    '@canopy/core-runtime/node/operations',
  ),
);
jest.mock('@canopy/core-runtime/node/operations/service', () =>
  jest.requireActual<typeof OperationServiceModule>(
    '@canopy/core-runtime/node/operations/service',
  ),
);
jest.mock('../feature-flags', () => ({
  getFeatureFlagService: (): unknown => ({ isEnabled: (): boolean => true }),
}));
jest.mock('../lib/hook-pipeline', () => ({
  listQueuedHookPipelines: (): unknown =>
    mockPipelineQueue.listQueuedHookPipelines(),
  cancelQueuedHookPipeline: (queueId: string): Promise<boolean> =>
    mockPipelineQueue.cancelQueuedHookPipeline(queueId),
}));
jest.mock('../canopy-runtime/desktop-runtime', () => ({
  getActiveDesktopRuntime: (): unknown => ({
    initiatedWork: mockRuntime.engine,
    hookQueue: mockRoute?.queue ?? mockRuntime.hookQueue,
  }),
}));
jest.mock('../lib/workspace-persistence', () => {
  const path = '../lib/workspace-persistence';
  return mockPartially(path, {
    readWorkspaceWorktreesDetailed: (...args: unknown[]): unknown =>
      mockWorktreeRead
        ? mockWorktreeRead()
        : jest
            .requireActual<Record<string, (...given: unknown[]) => unknown>>(
              path,
            )
            .readWorkspaceWorktreesDetailed(...args),
  });
});
jest.mock('../lib/hook-recovery', () => ({
  revalidateQueuedHookWork: (
    ...args: Parameters<typeof RecoveryModule.revalidateQueuedHookWork>
  ): ReturnType<typeof RecoveryModule.revalidateQueuedHookWork> =>
    mockRevalidate(...args),
}));
jest.mock('../pipelines/pipeline-handlers', () => ({
  startPipelineExecutionFromMain: async (
    args: PipelineStart,
  ): Promise<{ success: true } | { success: false; error: string }> => {
    mockReservations.delete(args.options.executionId);
    if (!mockFreePlace)
      return { success: false, error: 'Already running 5 workflows.' };
    mockStarts.push(args);
    mockActive = true;
    await mockBeforeStart?.();
    return { success: true };
  },
  validateProjectPipelineAccess: mockProjectAccess,
}));
jest.mock('../pipelines/pipeline-execution-registry', () => ({
  hasActivePipelineExecutions: (): boolean =>
    mockActive || mockReservations.size > 0,
  hasFreeExecutionSlot: (): boolean => mockFreePlace,
  subscribeToActiveCountChange: (listener: (count: number) => void): void => {
    mockListeners.add(listener);
  },
  reserveExecution: (executionId: string): void => {
    mockReservations.add(executionId);
  },
  releaseExecutionReservation: (executionId: string): void => {
    mockReservations.delete(executionId);
    for (const listener of mockListeners)
      listener(mockReservations.size + (mockActive ? 1 : 0));
  },
  isExecutionReservedBy: (executionId: string): boolean =>
    mockReservations.has(executionId),
  getActiveExecutionHandle: (executionId: string): unknown =>
    mockRunningPipelines.includes(executionId)
      ? mockRunHandle(executionId)
      : undefined,
  getActivePipelineExecutionHandles: (): unknown =>
    mockRunningPipelines.map(mockRunHandle),
}));
jest.mock('../pipelines/pipeline-service', () => ({
  getStoredPipelineBySource: (
    source: 'bundled' | 'user',
    id: string,
    strict?: boolean,
  ): unknown => {
    if (mockDefinitionRead) return mockDefinitionRead(source, id, strict);
    return mockStored
      ? { success: true, data: mockPipeline }
      : { success: false, error: 'Workflow deleted' };
  },
}));
jest.mock('../pipelines/curated-pipeline-catalog', () => ({
  get InvalidCatalogResponseError(): unknown {
    return (
      mockManagedCatalog?.InvalidCatalogResponseError ??
      MockInvalidCatalogResponseError
    );
  },
  CuratedPipelineMissingError: class extends MockInvalidCatalogResponseError {},
  get getManagedCuratedPipeline(): unknown {
    return mockManagedCatalog?.getManagedCuratedPipeline ?? mockCurated;
  },
}));
jest.mock('../pipelines/execution-runtime', () => ({
  createElectronExecutionRuntime: (): unknown => ({
    executionsDir: '/unused/executions',
  }),
}));
jest.mock('@canopy/execution-engine/node/pipelines/executor', () => ({
  ...jest.requireActual<object>(
    '@canopy/execution-engine/node/pipelines/executor',
  ),
  loadExecutionState: (): Promise<unknown> =>
    Promise.resolve(mockExecutionState ? { execution_id: 'saved' } : null),
}));
jest.mock('../services/background-execution-context', () => ({
  backgroundExecutionContextEnabled: (): boolean => false,
  authorizeBackgroundExecution: async (): Promise<unknown> => {
    mockAccessChecks++;
    await mockBeforeAuthorization?.();
    return mockAccessDecisions.shift() ?? { allow: true };
  },
}));
jest.mock('../services/foreign-activity-sources', () => ({
  publishForeignPipelineQueueActivity: (): void => undefined,
  subscribeForeignActivitySources: (
    listener: (event: unknown) => void,
  ): (() => void) => {
    mockSourceListener = listener;
    return (): void => undefined;
  },
  foreignActivitySourceSnapshot: (): unknown => ({
    sequence: 0,
    operations: [],
  }),
  publishForeignChatRetryActivity: (): void => undefined,
  resetForeignActivitySources: (): void => undefined,
}));
jest.mock('../lib/window-send', () => ({
  sendToWindow: (_window: unknown, _channel: string, event: QueueEvent): void =>
    void mockQueueEvents.push(event),
  sendToAllWindows: (): void => undefined,
}));
jest.mock('../lib/preferences-store', () => ({
  readPreferencesFile: (): Promise<unknown> => Promise.resolve({}),
}));
jest.mock('../ipc/register', () =>
  mockPartially('../ipc/register', {
    registerIpcHandler: (channel: string, handler: () => unknown): void => {
      mockHandlers.set(channel, handler);
    },
  }),
);
jest.mock('../canopy-runtime/electron-daemon-access', () =>
  mockPartially('../canopy-runtime/electron-daemon-access', {
    getElectronDaemonFilesContext: (): Promise<unknown> =>
      Promise.resolve({
        canonicalDataRoot: jest
          .requireActual<typeof PathsModule>('../lib/paths')
          .getDataDir(),
        authorityId: 'authority',
      }),
    getElectronDaemonConnections: (): unknown => ({
      get: (caller: { clientInstanceId: string }): Promise<unknown> =>
        Promise.resolve({
          client:
            caller.clientInstanceId === 'electron-main:foreign-activity-events'
              ? mockEventsDaemon()
              : mockSyncDaemon(),
        }),
    }),
  }),
);
jest.mock('../canopy-runtime/electron-daemon-health', () =>
  mockPartially('../canopy-runtime/electron-daemon-health', {
    getElectronDaemonHealth: (): unknown => ({
      isLatched: (): boolean => mockDaemonLatched,
    }),
  }),
);
jest.mock('../lib/canopy-cloud-account-store', () =>
  mockPartially('../lib/canopy-cloud-account-store', {
    readCanopyCloudAccountWithStatus: (): Promise<unknown> =>
      Promise.resolve({ status: 'ok', entry: { account: { id: 'account' } } }),
    subscribeCanopyCloudAccountChanges: (): (() => void) => () => undefined,
  }),
);
jest.mock('../lib/workspace-context-service', () =>
  mockPartially('../lib/workspace-context-service', {
    getWorkspaceContextService: (): unknown => ({
      getState: (): unknown => ({
        context: { kind: 'personal' },
        organizations: [{ id: 'org-1' }],
        reason: 'bootstrap',
      }),
      subscribe: (): (() => void) => () => undefined,
    }),
  }),
);
jest.mock('../local-only/hosted-features', () =>
  mockPartially('../local-only/hosted-features', {
    organizationProjectsAvailable: (): boolean => true,
  }),
);
jest.mock('../lib/transient-error-retry-service', () =>
  mockPartially('../lib/transient-error-retry-service', {
    subscribeTransientRetryActivity: (): (() => void) => () => undefined,
  }),
);

interface QueuedRun {
  operationId: string;
  actionIndex: number;
}
const TEMPORARY_FAILURE = {
  allow: false,
  reason: 'unknown-provenance',
  transient: true,
};
let dir: string;
let hookPipeline: typeof HookPipelineModule;
let performanceLimits: typeof PerformanceLimitsModule;

type Checked = Extract<
  Awaited<ReturnType<typeof RecoveryModule.revalidateQueuedHookWork>>,
  { status: 'valid' }
>;
function hookStillRuns(id = 'review', worktree?: Checked['worktree']): void {
  const action = { type: 'pipeline', source: 'local', id } as const;
  mockRevalidate.mockResolvedValue({
    status: 'valid',
    hook: {
      hookKey: 'project:pr:create',
      triggerName: 'pr:create',
      label: 'Review',
      target: 'project',
      actions: [action],
    },
    action,
    cwd: '/workspace',
    ...(worktree && { worktree }),
  });
}
function loadPipeline(): void {
  mockListeners.clear();
  mockReservations.clear();
  jest.isolateModules(() => {
    jest
      .requireActual<typeof PathsModule>('../lib/paths')
      .installDesktopWorktreeRowSource();
    hookPipeline = jest.requireActual<typeof HookPipelineModule>(
      '../lib/hook-pipeline',
    );
    performanceLimits = jest.requireActual<typeof PerformanceLimitsModule>(
      '../lib/performance-limits',
    );
  });
  mockPipelineQueue = hookPipeline;
}
async function launch(
  run?: QueuedRun,
  signal?: AbortSignal,
  worktreeId = 'w',
): ReturnType<typeof HookPipelineModule.launchHookPipeline> {
  const identity = run ?? (await hookRun());
  return hookPipeline.launchHookPipeline({
    identity,
    ...(signal && { signal }),
    action: {
      type: 'pipeline',
      source: 'local',
      id: 'review',
      inputs: { subject: identity.operationId },
      codexFastMode: true,
    },
    cwd: '/workspace',
    projectId: 'p',
    worktreeId,
    env: { CANOPY_SUBJECT: identity.operationId },
    triggerSource: {
      kind: 'hook',
      hook_key: 'project:pr:create',
      hook_label: 'Review',
      trigger_name: 'pr:create',
      target: 'project',
      action_index: 0,
      triggered_at: '2026-11-05T00:00:00Z',
    },
    getWindow: () => null,
  });
}
async function hookRun(pullRequest?: {
  repository: string;
  number: number;
}): Promise<QueuedRun> {
  const run = await mockRuntime.operations.admit({
    kind: 'core.initiatedWork.run',
    status: 'running',
    origin: {
      kind: 'hook',
      sourceId: 'project:pr:create',
      context: {
        triggerName: 'pr:create',
        target: 'project',
        invocation: 'automatic',
        projectOwner: { kind: 'personal' },
        ...(pullRequest && { pullRequest }),
      },
    },
    owner: { kind: 'principal', id: 'local' },
    scope: { workspaceId: 'p', worktreeId: 'w' },
  });
  return { operationId: run.operation.operationId, actionIndex: 0 };
}
async function queuedRun(): Promise<QueuedRun> {
  const run = await hookRun();
  expect(await launch(run)).toMatchObject({ status: 'queued' });
  return run;
}
function queueId(run: QueuedRun): string {
  return `queued-pipeline-${run.operationId}-0`;
}
function payloadSaved(run: QueuedRun): boolean {
  return existsSync(savedFile(run));
}
function eventsOf(run: QueuedRun): string[] {
  return mockQueueEvents
    .filter((event) => event.queueId === queueId(run))
    .map((event) => event.type);
}
function waiting(): string[] {
  return hookPipeline.listQueuedHookPipelines().map((entry) => entry.queueId);
}
function started(): (string | undefined)[] {
  return mockStarts.map((start) => start.options.inputs?.subject);
}
async function record(run: QueuedRun): Promise<OperationRecord> {
  const listed = await mockRuntime.operations.list({
    kinds: ['core.initiatedWork.queuedHookPipeline'],
    limit: 50,
  });
  const found = listed.items.find(
    (operation) => operation.receipt.idempotencyKey === queueId(run),
  );
  if (!found) throw new Error('Queue operation missing');
  return found;
}
async function until(
  check: () => boolean | Promise<boolean>,
  label = 'the hook pipeline queue',
): Promise<void> {
  const deadline = Date.now() + 20_000;
  while (!(await check())) {
    if (Date.now() > deadline) throw new Error(`Still waiting for ${label}`);
    await pause(5);
  }
}
function pause(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
function completed(run: QueuedRun): Promise<void> {
  return until(async () => (await record(run)).status === 'completed');
}
async function restart(): Promise<void> {
  mockRuntime.operations.close();
  mockRuntime = createTestInitiatedWork(dir);
  loadPipeline();
  hookPipeline.registerHookPipelineQueueHost(() => null);
  await mockRuntime.operations.whenReconciled();
  await mockRuntime.hookQueue.sweep();
}
type Boot = Awaited<ReturnType<typeof createRoutedHookQueue>>;
type Revalidate = typeof RecoveryModule.revalidateQueuedHookWork;
type HostRef = Parameters<HookQueueHost['release']>[0];
const savedWorkflow = z.looseObject({
  payload: z.looseObject({
    action: z.looseObject({}),
    identity: z.looseObject({}),
    triggerSource: z.looseObject({}),
  }),
});
function savedFile(run: QueuedRun): string {
  return join(
    dir,
    ...(mockRoute ? ['initiated-work'] : []),
    'hook-queue',
    `${queueId(run)}.json`,
  );
}
function editSaved(
  run: QueuedRun,
  edit: (payload: z.infer<typeof savedWorkflow>['payload']) => void,
): void {
  const saved = savedWorkflow.parse(
    JSON.parse(readFileSync(savedFile(run), 'utf8')),
  );
  edit(saved.payload);
  writeFileSync(savedFile(run), JSON.stringify(saved));
}
function whenChecking(
  run: QueuedRun,
  answer: (
    current: () => ReturnType<Revalidate>,
    signal: AbortSignal,
  ) => ReturnType<Revalidate>,
): void {
  const valid = mockRevalidate.getMockImplementation();
  if (!valid) throw new Error('No answer');
  mockRevalidate.mockImplementation((...args) =>
    args[0].receipt.idempotencyKey === queueId(run)
      ? answer(() => valid(...args), args[3])
      : valid(...args),
  );
}
async function status(run: QueuedRun): Promise<string> {
  return (await record(run)).status;
}
function ended(run: QueuedRun): Promise<void> {
  return until(async () => ['failed', 'completed'].includes(await status(run)));
}
async function startsOnly(...runs: QueuedRun[]): Promise<void> {
  clearActivity();
  const last = runs.at(-1);
  if (last) await completed(last);
  else await pause(50);
  expect(started()).toEqual(runs.map(({ operationId }) => operationId));
}
async function attach(route: Boot['route']): Promise<void> {
  mockRoute = route;
  loadPipeline();
  hookPipeline.registerHookPipelineQueueHost(() => null);
  await route.queue.attachedOwnerClient?.();
}
async function bootRouted(): Promise<Boot> {
  mockRoute?.close();
  mockRuntime.operations.close();
  const boot = await createRoutedHookQueue(dir, '/workspace');
  mockRuntime = boot.runtime;
  await attach(boot.route);
  return boot;
}
async function restartRouted(): Promise<void> {
  await bootRouted();
  await mockRuntime.operations.ready();
}
function registeredHost(): HookQueueHost {
  const registered = jest.spyOn(mockRuntime.hookQueue, 'registerHost');
  hookPipeline.registerHookPipelineQueueHost(() => null);
  const host = registered.mock.calls[0]?.[1];
  registered.mockRestore();
  if (!host) throw new Error('The workflow queue host is missing.');
  return host;
}
async function hostRef(run: QueuedRun): Promise<HostRef> {
  const operation = await record(run);
  return {
    kind: 'pipeline',
    operationId: operation.operationId,
    queueId: queueId(run),
    operation,
  };
}
async function askAgain(
  host: HookQueueHost,
  run: QueuedRun,
): Promise<() => Promise<() => void>> {
  const ref = await hostRef(run);
  host.reserve(ref);
  return async () => {
    const released = Promise.withResolvers<void>();
    await expect(
      host.resume(
        ref,
        {
          version: 1,
          kind: 'pipeline',
          queueId: ref.queueId,
          runOperationId: run.operationId,
          actionIndex: 0,
          revision: 1,
          savedAt: '2026-12-25T08:00:00Z',
          payload: null,
        },
        released.promise,
      ),
    ).resolves.toEqual({ status: 'queued' });
    return released.resolve;
  };
}
async function restartServiceOnly(): Promise<void> {
  const host = registeredHost();
  mockRuntime.operations.close();
  mockRuntime = createTestInitiatedWork(dir);
  mockRuntime.hookQueue.registerHost('pipeline', host);
  await mockRuntime.operations.runAsOwner('desktop');
  await mockRuntime.operations.whenReconciled();
}
function clearActivity(): void {
  mockActive = false;
  for (const listener of mockListeners) listener(0);
}

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), 'hook-pipeline-durability-'));
  mockRuntime = createTestInitiatedWork(dir);
  mockActive = true;
  mockFreePlace = true;
  mockStored = true;
  mockDefinitionRead = undefined;
  mockWorktreeRead = undefined;
  mockExecutionState = false;
  mockBeforeStart = undefined;
  mockBeforeAuthorization = undefined;
  mockAccessChecks = 0;
  mockAccessDecisions.length = 0;
  mockStarts.length = 0;
  mockQueueEvents.length = 0;
  mockCancelledRuns.length = 0;
  mockRunningPipelines = [];
  mockDaemonLatched = false;
  mockProjectAccess.mockReset();
  mockRevalidate.mockReset();
  hookStillRuns();
  loadPipeline();
  await mockRuntime.operations.ready();
});
afterEach(() => {
  mockManagedCatalog?.stopManagedCuratedPipelineSync();
  mockManagedCatalog = undefined;
  jest.restoreAllMocks();
  mockRoute?.close();
  mockRoute = undefined;
  mockRuntime.operations.close();
  rmSync(dir, { recursive: true, force: true });
});

it('runs queued hook workflows once each, in the order they fired, across a restart', async () => {
  const [first, second] = [await hookRun(), await hookRun()];
  const release = Promise.withResolvers<void>();
  const { hookQueue } = mockRuntime;
  const enqueue = hookQueue.enqueue.bind(hookQueue);
  const admission = jest
    .spyOn(hookQueue, 'enqueue')
    .mockImplementationOnce(async (request) => {
      await release.promise;
      return enqueue(request);
    });
  const launches = [launch(first)];
  await until(() => admission.mock.calls.length === 1);
  launches.push(launch(second));
  await pause(50);
  release.resolve();
  await Promise.all(launches);
  const { executionId } = (await record(first)).scope;
  expect(waiting()).toEqual([queueId(first), queueId(second)]);

  await restart();
  expect(waiting()).toEqual([queueId(first), queueId(second)]);
  const third = await queuedRun();
  for (const run of [first, second, third]) {
    clearActivity();
    await completed(run);
  }
  clearActivity();
  await pause(50);
  expect(started()).toEqual(
    [first, second, third].map((run) => run.operationId),
  );
  expect(mockStarts[0]?.options).toMatchObject({
    executionId,
    modelConfig: { speed: 'fast', fastMode: true },
  });
  expect((await record(first)).outcome).toEqual({
    kind: 'pipeline',
    executionId,
    result: 'started',
  });
});

it.each(['is listed', 'could only be found when its hook was checked'])(
  'starts a workflow queued under a worktree’s old name by its UUID after a restart when that name %s',
  async (found) => {
    const run = await queuedRun();
    const row = {
      uuid: '5b0d7c1e-3a2f-5e4d-9c8b-7a6f5e4d3c2b',
      displayName: 'renamed',
      storageKey: 'w',
    };
    const dataRoot = process.env.CANOPY_DATA_DIR;
    if (!dataRoot) throw new Error('Jest sets a private data root.');
    const listPath = join(dataRoot, 'workspaces', 'p', 'worktrees.json');
    mkdirSync(dirname(listPath), { recursive: true });
    if (found === 'is listed')
      writeFileSync(
        listPath,
        JSON.stringify({
          version: 2,
          worktrees: [
            {
              ...row,
              branchName: 'feature',
              createdAt: '2026-11-05T10:00:00Z',
            },
          ],
        }),
      );
    else hookStillRuns('review', row);
    try {
      await restart();
      clearActivity();
      await completed(run);
      expect(mockStarts.map((start) => start.options.worktreeId)).toEqual([
        row.uuid,
      ]);
    } finally {
      rmSync(listPath, { force: true });
    }
  },
);

it.each([
  'queued after the app connected',
  'queued before the app connected',
  'whose first start could not be recorded',
])(
  'runs a workflow once when only the background service restarts while it waits: %s',
  async (state) => {
    if (state === 'queued after the app connected')
      await mockRuntime.operations.runAsOwner('desktop');
    const run = await queuedRun();
    await restartServiceOnly();
    expect(waiting()).toEqual([queueId(run)]);
    if (state === 'whose first start could not be recorded') {
      const finish = jest
        .spyOn(mockRuntime.hookQueue, 'finishStarted')
        .mockRejectedValueOnce(new Error('Ledger unavailable'));
      clearActivity();
      await until(() => finish.mock.calls.length === 1);
    }
    clearActivity();
    await until(() => waiting().length === 0);
    clearActivity();
    await pause(50);
    expect(started()).toEqual([run.operationId]);
  },
);

it('runs a workflow once when the background service already resumed it but the reply that queued it was lost', async () => {
  hookPipeline.registerHookPipelineQueueHost(() => null);
  const run = await hookRun();
  const { hookQueue, operations } = mockRuntime;
  const enqueue = hookQueue.enqueue.bind(hookQueue);
  jest.spyOn(hookQueue, 'enqueue').mockImplementationOnce(async (request) => {
    await enqueue(request);
    await operations.runAsOwner('desktop');
    await operations.whenReconciled();
    throw new Error('Reply lost');
  });
  await expect(launch(run)).rejects.toThrow('Reply lost');
  expect(waiting()).toEqual([queueId(run)]);
  clearActivity();
  await completed(run);
  expect(started()).toEqual([run.operationId]);
});

it.each([
  [
    'did start',
    true,
    {
      status: 'completed',
      outcome: { kind: 'pipeline', result: 'started' },
    },
  ],
  [
    'may have started',
    false,
    { status: 'failed', error: { code: 'core.operation.interrupted' } },
  ],
])(
  'never starts a workflow again after a crash when it %s',
  async (_name, hasState, expected) => {
    const run = await queuedRun();
    mockBeforeStart = (): Promise<void> => new Promise(() => {});
    clearActivity();
    await until(() => mockStarts.length === 1);
    mockExecutionState = hasState;
    await restart();
    clearActivity();
    expect(await record(run)).toMatchObject(expected);
    expect(mockStarts).toHaveLength(1);
  },
);

it.each([
  [
    'its workflow was deleted',
    "This hook's workflow can no longer be loaded, so it was not run.",
    (): void => {
      mockStored = false;
    },
  ],
  [
    'its hook now runs another workflow',
    "This hook's action changed, so the queued work was not run.",
    (): void => hookStillRuns('another-workflow'),
  ],
])(
  'does not run queued work after a restart when %s, and says why',
  async (_name, message, change) => {
    const run = await queuedRun();
    change();
    await restart();
    clearActivity();
    expect(await record(run)).toMatchObject({
      status: 'failed',
      error: { code: 'core.initiatedWork.hookQueue.invalidated', message },
    });
    expect(mockStarts).toHaveLength(0);
  },
);

describe('cancelling queued work', () => {
  it.each([false, true])(
    'stays cancelled after a restart when the reply to the cancel was lost (reported by the ledger first: %s)',
    async (hosted) => {
      if (hosted) hookPipeline.registerHookPipelineQueueHost(() => null);
      const run = await queuedRun();
      const { operations } = mockRuntime;
      const cancel = operations.cancelQueuedPipeline.bind(operations);
      jest
        .spyOn(operations, 'cancelQueuedPipeline')
        .mockImplementationOnce(async (...args) => {
          await cancel(...args);
          throw new Error('Connection closed before the reply');
        });
      const cancelled = hookPipeline.cancelQueuedHookPipeline(queueId(run));
      await expect(cancelled).resolves.toBe(true);
      expect(payloadSaved(run)).toBe(false);
      expect(waiting()).toEqual([]);
      expect(eventsOf(run)).toEqual(['cancelled']);

      await restart();
      expect(await launch(run)).toMatchObject({ status: 'ended' });
      clearActivity();
      expect((await record(run)).status).toBe('cancelled');
      expect(mockStarts).toHaveLength(0);
    },
  );

  it.each([
    'is still being checked',
    'has a file that cannot be read',
    'has a file that cannot be read and is no longer held by the app',
  ])(
    'works after a restart when the workflow %s, and holds once it could run again',
    async (state) => {
      await restartRouted();
      const run = await queuedRun();
      const id = queueId(run);
      const file = join(dir, 'initiated-work', 'hook-queue', `${id}.json`);
      const readable = state === 'is still being checked';
      const checking = Promise.withResolvers<void>();
      if (readable)
        mockRevalidate.mockImplementation(
          (_operation, _index, _kind, signal) => {
            checking.resolve();
            return new Promise((resolve) => {
              signal.addEventListener('abort', () =>
                resolve({ status: 'invalidated', message: 'Cancelled' }),
              );
            });
          },
        );
      else {
        renameSync(file, `${file}.backup`);
        mkdirSync(file);
        checking.resolve();
      }
      await restartRouted();
      await checking.promise;
      if (!readable) await mockRuntime.operations.whenReconciled();
      expect((await record(run)).status).toBe('paused');
      if (state.endsWith('held by the app'))
        hookPipeline.hookPipelineTestExports.resetQueueForTests();
      const cancel = (): Promise<boolean> =>
        hookPipeline.cancelQueuedHookPipeline(id);
      await expect(cancel()).resolves.toBe(true);
      expect((await record(run)).status).toBe('cancelled');
      await expect(cancel()).resolves.toBe(false);
      if (readable) await until(() => !existsSync(file));
      else {
        rmSync(file, { recursive: true });
        renameSync(`${file}.backup`, file);
      }
      hookStillRuns();
      await restartRouted();
      await mockRuntime.operations.whenReconciled();
      clearActivity();
      await pause(50);
      expect((await record(run)).status).toBe('cancelled');
      expect(mockStarts).toHaveLength(0);
    },
  );

  it('removes it once and runs the next one when only a later report can confirm the cancel', async () => {
    const { operations, hookQueue } = mockRuntime;
    const register = hookQueue.registerHost.bind(hookQueue);
    const reports: (() => void)[] = [];
    jest.spyOn(hookQueue, 'registerHost').mockImplementationOnce((kind, host) =>
      register(kind, {
        ...host,
        cancelled: (ref) => reports.push(() => host.cancelled?.(ref)),
      }),
    );
    hookPipeline.registerHookPipelineQueueHost(() => null);
    const first = await queuedRun();
    const next = await queuedRun();
    const cancel = operations.cancelQueuedPipeline.bind(operations);
    const offline = new Error('Connection closed');
    jest
      .spyOn(operations, 'cancelQueuedPipeline')
      .mockImplementationOnce(async (...args) => {
        await cancel(...args);
        throw offline;
      });
    jest.spyOn(operations, 'get').mockRejectedValueOnce(offline);
    await expect(
      hookPipeline.cancelQueuedHookPipeline(queueId(first)),
    ).rejects.toThrow(offline);
    const start = jest
      .spyOn(operations, 'transition')
      .mockRejectedValueOnce(offline);
    clearActivity();
    await until(
      () => start.mock.calls.length > 0 && mockReservations.size === 0,
    );
    expect(mockStarts).toHaveLength(0);

    for (const report of [...reports, ...reports]) report();
    await completed(next);
    expect(started()).toEqual([next.operationId]);
    expect(payloadSaved(first)).toBe(false);
    expect(waiting()).toEqual([]);
    expect(eventsOf(first)).toEqual(['cancelled']);
  });

  it.each(['authorization', 'transition'])(
    'is refused everywhere once the workflow is starting (%s)',
    async (stage) => {
      hookPipeline.registerHookPipelineQueueHost(() => null);
      const run = await queuedRun();
      const operation = await record(run);
      const entered = Promise.withResolvers<void>();
      const release = Promise.withResolvers<void>();
      const wait = (): Promise<void> => {
        entered.resolve();
        return release.promise;
      };
      const { hookQueue, operations } = mockRuntime;
      const markStarting = hookQueue.markStarting.bind(hookQueue);
      if (stage === 'authorization') mockBeforeAuthorization = wait;
      else
        jest.spyOn(hookQueue, 'markStarting').mockImplementation(async (id) => {
          await wait();
          return markStarting(id);
        });
      clearActivity();
      await entered.promise;
      const target = runTarget(operation.scope.executionId ?? '');
      mockSyncDaemon = (): FakeDaemon =>
        fakeDaemon({ projection: activity(1, target) });
      const { ForeignActivityCarryoverService, FOREIGN_ACTIVITY_BUSY_ERROR } =
        carryover();
      const service = new ForeignActivityCarryoverService();
      try {
        await expect(
          hookPipeline.cancelQueuedHookPipeline(queueId(run)),
        ).resolves.toBe(false);
        await expect(
          operations.cancel(operation.operationId, {
            requestedBy: 'portal-client',
            reason: 'stop',
          }),
        ).rejects.toThrow(
          'This workflow already started; stop the run itself.',
        );
        await expect(service.stop({ epoch: 'epoch', target })).rejects.toThrow(
          FOREIGN_ACTIVITY_BUSY_ERROR,
        );
      } finally {
        release.resolve();
        service.dispose();
      }
      await completed(run);
      expect(started()).toEqual([run.operationId]);
      expect((await record(run)).cancellation).toBeNull();
    },
  );

  it('is refused when the ledger already admitted the start', async () => {
    const run = await queuedRun();
    const { operationId } = await record(run);
    await mockRuntime.operations.transition(operationId, 'running');
    await expect(
      hookPipeline.cancelQueuedHookPipeline(queueId(run)),
    ).resolves.toBe(false);
    expect((await record(run)).status).toBe('running');
    expect(waiting()).toEqual([queueId(run)]);
  });

  it.each(['cancel', 'later check'])(
    'finishes a failed clean-up later and runs the next workflow meanwhile (committed at the %s)',
    async (stage) => {
      const first = await queuedRun();
      const next = await queuedRun();
      const { operations, hookQueue } = mockRuntime;
      const offline = new Error('Connection closed');
      jest
        .spyOn(hookQueue, 'removeCancelledPipelinePayload')
        .mockRejectedValueOnce(offline);
      if (stage === 'later check')
        jest
          .spyOn(operations, 'cancelQueuedPipeline')
          .mockRejectedValueOnce(offline);
      await expect(
        hookPipeline.cancelQueuedHookPipeline(queueId(first)),
      ).rejects.toThrow(offline);
      if (stage === 'later check')
        await operations.cancelQueuedPipeline(
          (await record(first)).operationId,
          queueId(first),
        );
      clearActivity();
      await completed(next);
      expect(payloadSaved(first)).toBe(true);
      await until(() => waiting().length === 0);
      expect(payloadSaved(first)).toBe(false);
      expect(eventsOf(first)).toEqual(['cancelled']);
      clearActivity();
      await pause(50);
      expect(started()).toEqual([next.operationId]);
      expect((await record(first)).status).toBe('cancelled');
    },
  );
});

describe('when queued work cannot start yet', () => {
  it.each(['queued before', 'queued after', 'recovered before'])(
    'CAN-9905 keeps a workflow %s schedules took every place in the queue, and starts it once a place is free',
    async (when) => {
      const run = await hookRun();
      if (when !== 'queued after') await launch(run);
      if (when === 'recovered before') await restart();
      mockFreePlace = false;
      clearActivity();
      if (when === 'queued after')
        expect(await launch(run)).toMatchObject({ status: 'queued' });
      await pause(250);
      expect(mockStarts).toEqual([]);
      expect(await status(run)).toBe('queued');
      expect(waiting()).toEqual([queueId(run)]);
      mockFreePlace = true;
      clearActivity();
      await completed(run);
      expect(started()).toEqual([run.operationId]);
    },
  );

  it.each(['queued', 'recovered'])(
    'CAN-9905 starts a %s workflow once when the person raises the run limit',
    async (kind) => {
      const run = await queuedRun();
      if (kind === 'recovered') await restart();
      mockFreePlace = false;
      clearActivity();
      await pause(250);
      expect(await status(run)).toBe('queued');
      mockFreePlace = true;
      performanceLimits.updatePerformanceLimits(
        performanceLimits.getPerformanceLimits(),
      );
      await completed(run);
      expect(started()).toEqual([run.operationId]);
    },
  );

  it('keeps it queued if its start cannot be recorded, and runs it once at the next chance', async () => {
    const run = await queuedRun();
    const mark = jest
      .spyOn(mockRuntime.hookQueue, 'markStarting')
      .mockRejectedValueOnce(new Error('Ledger unavailable'));
    clearActivity();
    await until(() => mark.mock.calls.length > 0);
    await pause(20);
    expect((await record(run)).status).toBe('queued');
    expect(mockStarts).toHaveLength(0);
    clearActivity();
    await completed(run);
    expect(started()).toEqual([run.operationId]);
  });

  it('lets a ready workflow go ahead while an access check is retried, then runs the first once', async () => {
    const first = await queuedRun();
    const second = await queuedRun();
    mockAccessDecisions.push(TEMPORARY_FAILURE);
    clearActivity();
    await completed(second);
    expect((await record(first)).status).toBe('queued');
    expect(payloadSaved(first)).toBe(true);
    expect(waiting()).toEqual([queueId(first)]);
    clearActivity();
    await completed(first);
    await until(() => !payloadSaved(first));
    clearActivity();
    await pause(50);
    expect(started()).toEqual([second.operationId, first.operationId]);
    expect(eventsOf(first)).toEqual(['started']);
  });

  it('never runs it if it is cancelled while the access check is retried', async () => {
    const run = await queuedRun();
    mockAccessDecisions.push(TEMPORARY_FAILURE);
    clearActivity();
    await until(() => mockAccessChecks === 1 && mockReservations.size === 0);
    await expect(
      hookPipeline.cancelQueuedHookPipeline(queueId(run)),
    ).resolves.toBe(true);
    await pause(1_200);
    expect((await record(run)).status).toBe('cancelled');
    expect(payloadSaved(run)).toBe(false);
    expect(mockStarts).toHaveLength(0);
  });

  it.each([
    ['can be read again', 'completed', 'started'],
    ['shows that its hook is paused', 'failed', 'failed'],
    ['still cannot be read and it is cancelled', 'cancelled', 'cancelled'],
  ])(
    'holds up no other workflow after a restart while its project’s owner cannot be read, until that %s',
    async (ending, status, event) => {
      const wait =
        "Couldn't read this project's owner. Trying again. You can cancel it.";
      const message = 'This hook is paused in this worktree.';
      const run = await queuedRun();
      const ready = await queuedRun();
      const { operationId } = await record(run);
      const valid = mockRevalidate.getMockImplementation();
      if (!valid) throw new Error('No answer');
      let held = true;
      mockRevalidate.mockImplementation((...args) => {
        if (args[0].operationId !== operationId) return valid(...args);
        if (held)
          return Promise.reject(
            Object.assign(new Error(wait), {
              name: 'OperationRecoveryUnavailableError',
            }),
          );
        return status === 'failed'
          ? Promise.resolve({ status: 'invalidated', message })
          : valid(...args);
      });
      await restart();
      expect(await record(run)).toMatchObject({
        status: 'paused',
        error: null,
      });
      expect(hookPipeline.listQueuedHookPipelines()).toContainEqual(
        expect.objectContaining({ queueId: queueId(run), reasonLabel: wait }),
      );
      clearActivity();
      await completed(ready);
      clearActivity();
      expect(await launch()).toMatchObject({ status: 'started' });
      expect(payloadSaved(run)).toBe(true);

      if (status === 'cancelled')
        await expect(
          hookPipeline.cancelQueuedHookPipeline(queueId(run)),
        ).resolves.toBe(true);
      held = false;
      clearActivity();
      if (status !== 'cancelled')
        await mockRuntime.operations.recoverAgain(operationId);
      await until(async () => (await record(run)).status === status, ending);
      await until(() => !payloadSaved(run) && waiting().length === 0);
      expect(mockQueueEvents).toContainEqual(
        expect.objectContaining({
          type: event,
          queueId: queueId(run),
          ...(status === 'failed' && { error: message }),
        }),
      );
      await restart();
      clearActivity();
      await pause(50);
      expect(started().filter((id) => id === run.operationId)).toHaveLength(
        status === 'completed' ? 1 : 0,
      );
    },
  );

  it.each(['access removed', 'access check threw'])(
    'ends it as failed and runs the next one: %s',
    async (reason) => {
      const first = await queuedRun();
      const second = await queuedRun();
      if (reason === 'access removed')
        mockAccessDecisions.push({ allow: false, reason: 'access-removed' });
      else
        mockBeforeAuthorization = (): Promise<void> => {
          mockBeforeAuthorization = undefined;
          return Promise.reject(new Error('Authorization unavailable'));
        };
      clearActivity();
      await completed(second);
      expect(await record(first)).toMatchObject({
        status: 'failed',
        error: { code: 'core.initiatedWork.hookQueue.startFailed' },
      });
      expect(payloadSaved(first)).toBe(false);
      expect(eventsOf(first)).toEqual(['failed']);
      expect(waiting()).toEqual([]);
      expect(started()).toEqual([second.operationId]);
    },
  );

  it('starts nothing for a hook run stopped while its access is checked', async () => {
    clearActivity();
    const stop = new AbortController();
    mockBeforeAuthorization = (): Promise<void> => {
      stop.abort();
      return Promise.resolve();
    };
    await expect(launch(undefined, stop.signal)).rejects.toThrow(
      'Hook run cancelled.',
    );
    await expect(launch(undefined, stop.signal)).rejects.toThrow();
    expect(mockStarts).toHaveLength(0);
    expect(mockReservations.size).toBe(0);
  });
});

describe('a workflow recovered after a restart', () => {
  it.each<[string, Parameters<typeof editSaved>[1]]>([
    ['project', (saved): void => void (saved.projectId = 'other')],
    ['worktree', (saved): void => void (saved.worktreeId = 'other')],
    ['execution', (saved): void => void (saved.executionId = 'other')],
    ['run', (saved): void => void (saved.identity.operationId = 'other')],
    ['action', (saved): void => void (saved.identity.actionIndex = 1)],
    ['trigger', (saved): void => void (saved.triggerSource.hook_key = 'other')],
    [
      'organization',
      (saved): void => void (saved.action.executionContext = 'org:other'),
    ],
  ])(
    'is refused when its saved details name another %s',
    async (_what, edit) => {
      const run = await queuedRun();
      editSaved(run, edit);
      await restart();
      clearActivity();
      expect((await record(run)).error?.code).toBe(
        'core.initiatedWork.hookQueue.invalidated',
      );
      expect(mockStarts).toHaveLength(0);
    },
  );

  it('runs in the checkout its worktree has now, also when it was saved as Personal and the worktrees could not be read at first', async () => {
    const row = {
      uuid: '5b0d7c1e-3a2f-5e4d-9c8b-7a6f5e4d3c2b',
      storageKey: 'w',
      displayName: 'renamed',
    };
    const run = await hookRun();
    await launch(run, undefined, row.uuid);
    editSaved(run, (saved) => {
      saved.cwd = '/stale';
      saved.worktreeId = row.storageKey;
      saved.action.executionContext = 'personal';
    });
    let reads = 0;
    mockWorktreeRead = (): Promise<unknown> =>
      ++reads === 1
        ? Promise.reject(new Error('EIO'))
        : Promise.resolve({ authority: 'ok', worktrees: [row] });
    await restart();
    expect(reads).toBeGreaterThan(0);
    await startsOnly(run);
    expect(mockStarts[0]?.options).toMatchObject({
      cwd: '/workspace',
      worktreeId: row.uuid,
    });
  });

  it.each(['it is recovered', 'it is about to start'])(
    'waits when its workflow cannot be read as %s, then runs once',
    async (moment) => {
      const run = await queuedRun();
      const unreadable = (): never => {
        mockDefinitionRead = undefined;
        throw Object.assign(new Error('Unavailable workflow'), { code: 'EIO' });
      };
      if (moment === 'it is recovered') mockDefinitionRead = unreadable;
      await restart();
      expect(await status(run)).toBe('queued');
      if (moment === 'it is about to start') mockDefinitionRead = unreadable;
      await startsOnly(run);
      expect(mockDefinitionRead).toBeUndefined();
    },
  );

  it.each(['while it is recovered', 'just before it starts'])(
    'waits when access cannot be checked for a while %s, then runs once',
    async (moment) => {
      const run = await queuedRun();
      if (moment === 'just before it starts') await restart();
      let unavailable = true;
      let asked = 0;
      mockBeforeAuthorization = (): Promise<void> => {
        asked += 1;
        if (unavailable) mockAccessDecisions.push(TEMPORARY_FAILURE);
        return Promise.resolve();
      };
      const restarting =
        moment === 'while it is recovered' ? restart() : Promise.resolve();
      clearActivity();
      await until(() => asked > 1);
      expect(await status(run)).not.toBe('failed');
      expect(mockStarts).toHaveLength(0);
      unavailable = false;
      await restarting;
      await startsOnly(run);
      expect(mockReservations.size).toBe(0);
    },
  );

  it.each([
    ['while it waited', 'saved'],
    ['while it waited behind a recovered one', 'saved'],
    ['while it waited, also when that is first saved in vain', 'refused'],
  ])('does not run when its hook was paused %s', async (when, save) => {
    const first = await queuedRun();
    await restart();
    let run = first;
    if (when.includes('behind')) {
      run = await queuedRun();
      await hookPipeline.cancelQueuedHookPipeline(queueId(first));
    }
    const mark = jest.spyOn(mockRuntime.hookQueue, 'markStarting');
    const finish = jest.spyOn(mockRuntime.hookQueue, 'finishFailed');
    const paused = { status: 'invalidated', message: 'Paused' } as const;
    if (save === 'saved') mockRevalidate.mockResolvedValue(paused);
    else {
      mockRevalidate.mockResolvedValueOnce(paused);
      finish.mockRejectedValueOnce(new Error('EIO'));
      clearActivity();
      await until(() => finish.mock.calls.length === 1);
    }
    clearActivity();
    await ended(run);
    expect((await record(run)).error?.message).toBe('Paused');
    expect(mark).not.toHaveBeenCalled();
    expect(mockStarts).toHaveLength(0);
  });

  it.each(['is refused', 'fails'])(
    'does not run when its hook is found paused during a cancel that %s',
    async (cancelEnds) => {
      const run = await queuedRun();
      await restart();
      const entered = Promise.withResolvers<void>();
      const release = Promise.withResolvers<void>();
      mockRevalidate.mockImplementationOnce(async () => {
        entered.resolve();
        await release.promise;
        return { status: 'invalidated', message: 'Paused during cancel' };
      });
      const cancel = Promise.withResolvers<boolean>();
      const request = jest
        .spyOn(mockRuntime.hookQueue, 'cancelQueuedPipeline')
        .mockReturnValueOnce(cancel.promise);
      clearActivity();
      await entered.promise;
      const cancelling = hookPipeline.cancelQueuedHookPipeline(queueId(run));
      await until(() => request.mock.calls.length === 1);
      release.resolve();
      await new Promise((resolve) => setImmediate(resolve));
      if (cancelEnds === 'fails') {
        cancel.reject(new Error('Cancel failed'));
        await expect(cancelling).rejects.toThrow('Cancel failed');
      } else {
        cancel.resolve(false);
        await expect(cancelling).resolves.toBe(false);
      }
      await ended(run);
      expect((await record(run)).error?.message).toBe('Paused during cancel');
      expect(mockStarts).toHaveLength(0);
    },
  );

  it('waits a second when the last check of its project’s owner fails, then runs once', async () => {
    const run = await queuedRun();
    await restart();
    const timer = jest.spyOn(AbortSignal, 'timeout');
    let failed = false;
    whenChecking(run, async (current) => {
      const answer = await current();
      if (failed || answer.status !== 'valid') return answer;
      failed = true;
      return {
        ...answer,
        confirm: (): Promise<
          boolean | { status: 'invalidated'; message: string } | null
        > => Promise.reject(new Error('Owner unavailable')),
      };
    });
    clearActivity();
    await until(() => timer.mock.calls.length > 0);
    expect(timer).toHaveBeenCalledWith(1000);
    expect(mockStarts).toHaveLength(0);
    await startsOnly(run);
  });

  it('starts before a newer one of another worktree', async () => {
    const first = await queuedRun();
    await restart();
    const next = await hookRun();
    await launch(next, undefined, 'different');
    await startsOnly(first);
    await startsOnly(first, next);
  });

  it('holds up its own worktree but no other while it is checked, and can be cancelled', async () => {
    const [checked, behind] = [await queuedRun(), await queuedRun()];
    const other = await hookRun();
    await launch(other, undefined, 'different');
    const stop = Promise.withResolvers<void>();
    whenChecking(checked, async (current, signal) => {
      signal.addEventListener('abort', () => stop.resolve(), { once: true });
      await stop.promise;
      signal.throwIfAborted();
      return current();
    });
    const restarting = restart();
    try {
      await until(() => waiting().length === 2);
      await startsOnly(other);
      expect(await status(behind)).toBe('queued');
      await expect(
        hookPipeline.cancelQueuedHookPipeline(queueId(checked)),
      ).resolves.toBe(true);
      expect(await status(checked)).toBe('cancelled');
      await restarting;
      await startsOnly(other, behind);
    } finally {
      stop.resolve();
      await restarting;
    }
  });

  it('leaves the list when it was offered but could not start', async () => {
    const run = await queuedRun();
    mockRevalidate.mockResolvedValue({
      status: 'invalidated',
      message: 'This hook was removed, so the queued work was not run.',
    });
    await restart();
    expect(await status(run)).toBe('failed');
    expect(eventsOf(run)).toEqual(['cancelled']);
    expect(waiting()).toEqual([]);
  });
});

describe('a recovered workflow whose definition', () => {
  async function recover(
    source: 'curated' | 'project' | 'local' | 'bundled',
  ): Promise<{ run: QueuedRun; next: QueuedRun }> {
    const run = await queuedRun();
    const id = {
      curated: 'curated:review',
      local: 'loop',
      bundled: 'loop',
      project: 'review.yaml',
    }[source];
    const action = { type: 'pipeline', source, id } as const;
    editSaved(run, (saved) => {
      saved.action = action;
      saved.pipelineId = source === 'project' ? `project--${id}` : id;
    });
    whenChecking(run, async (current) => {
      const answer = await current();
      return answer.status === 'valid'
        ? {
            ...answer,
            action,
            cwd: dir,
            hook: { ...answer.hook, actions: [action] },
          }
        : answer;
    });
    if (source === 'project') {
      const { getProjectPipelinesDir } =
        await import('../pipelines/config-paths');
      const rootDir = getProjectPipelinesDir(dir);
      mkdirSync(rootDir, { recursive: true });
      writeFileSync(join(rootDir, id), JSON.stringify(mockPipeline.content));
      mockProjectAccess.mockImplementation(({ filePath }) =>
        Promise.resolve({ success: true, data: { filePath, rootDir } }),
      );
    }
    const next = await queuedRun();
    await restart();
    expect(await status(run)).toBe('queued');
    return { run, next };
  }
  async function endsAndRunsNext(
    run: QueuedRun,
    next: QueuedRun,
  ): Promise<void> {
    const timer = jest.spyOn(AbortSignal, 'timeout');
    await startsOnly(next);
    expect(timer.mock.calls.filter(([ms]) => ms === 1000)).toEqual([]);
    expect(await status(run)).toBe('failed');
    await until(() => !payloadSaved(run) && !payloadSaved(next));
  }
  const coded = (message: string, code: string): Error =>
    Object.assign(new Error(message), { code });

  describe('is a file', () => {
    const file = (name = 'loop.yaml'): string => join(dir, name);
    const nodeFs = (): typeof NodeFs =>
      jest.requireActual<typeof NodeFs>('node:fs');
    function store(): PipelineStore.PipelineDefinitionStore {
      return jest
        .requireActual<typeof PipelineStore>(
          '@canopy/core-runtime/node/pipeline/store',
        )
        .createPipelineDefinitionStore({
          userPipelinesDir: () => dir,
          bundledPipelinesDir: () => dir,
          userPipelineIndexPath: () => file('index.json'),
          writerModule: 'test',
          defaultWriter: () => 'daemon',
          withWriterLock: (run) => run(),
          installUserFile: jest.fn(),
          removeUserFile: jest.fn(),
          flushUserDirectory: jest.fn(),
          ensureUserDirectory: () => true,
          pruneDamagedIndexCopies: jest.fn(),
        });
    }
    function index(filename: string | null = 'loop.yaml'): void {
      writeFileSync(
        file('index.json'),
        JSON.stringify({
          version: 2,
          pipelines: [
            { ...mockPipeline.info, id: 'loop', filename },
            mockPipeline.info,
          ],
        }),
      );
    }
    function indexed(): void {
      index();
      for (const name of ['loop.yaml', 'review.yaml'])
        writeFileSync(file(name), JSON.stringify(mockPipeline.content));
      mockDefinitionRead = store().getStoredPipelineBySource;
    }
    function beforeRead(inspect: (path: unknown) => void): void {
      const fs = nodeFs();
      const { readFileSync: read } = fs;
      jest.spyOn(fs, 'readFileSync').mockImplementation(
        new Proxy(read, {
          apply(target, receiver, args): unknown {
            inspect(args[0]);
            return Reflect.apply(target, receiver, args);
          },
        }),
      );
    }
    function beforeStat(inspect: (path: unknown) => void): void {
      const fs = nodeFs();
      const { statSync: stat } = fs;
      jest.spyOn(fs, 'statSync').mockImplementation(
        new Proxy(stat, {
          apply(target, receiver, args): unknown {
            inspect(args[0]);
            return Reflect.apply(target, receiver, args);
          },
        }),
      );
    }
    const replaceWith = (create: () => void) => (): void => {
      rmSync(file());
      create();
    };

    it.each<['local' | 'bundled', string, () => void]>([
      [
        'local',
        'a link to itself',
        replaceWith(() => symlinkSync('loop.yaml', file())),
      ],
      [
        'local',
        'a link with too long a name',
        replaceWith(() => symlinkSync('x'.repeat(256), file())),
      ],
      ['local', 'at an impossible path', (): void => index('bad\0name.yaml')],
      [
        'bundled',
        'a link to itself',
        replaceWith(() => symlinkSync('loop.yaml', file())),
      ],
      ['bundled', 'a folder', replaceWith(() => mkdirSync(file()))],
      ['bundled', 'at no path', (): void => index(null)],
      [
        'bundled',
        'too large to read',
        (): void =>
          beforeRead((path) => {
            if (path === file())
              throw coded('Invalid string length', 'ERR_STRING_TOO_LONG');
          }),
      ],
    ])(
      'ends and lets the next one run when that (%s) is now %s',
      async (source, _fault, damage) => {
        indexed();
        const { run, next } = await recover(source);
        damage();
        await endsAndRunsNext(run, next);
      },
    );

    it('waits longer each time while that cannot be read, then runs in its turn', async () => {
      indexed();
      const { run, next } = await recover('bundled');
      const faults = ['index', 'inspection', 'read', 'vanished'];
      const fail = (step: string, code: string): void => {
        if (faults[0] !== step) return;
        faults.shift();
        throw coded(step, code);
      };
      beforeStat((path) => {
        if (path === file()) fail('inspection', 'EIO');
      });
      beforeRead((path) => {
        if (path === file('index.json')) fail('index', 'EIO');
        if (path !== file()) return;
        fail('read', 'EISDIR');
        fail('vanished', 'ENOENT');
      });
      const timer = jest.spyOn(AbortSignal, 'timeout');
      for (let waits = 0; waits < 4; waits += 1)
        timer.mockReturnValueOnce(AbortSignal.abort());
      await startsOnly(run);
      expect(faults).toEqual([]);
      expect(timer.mock.calls).toEqual([[1000], [2000], [4000], [8000]]);
      await startsOnly(run, next);
    });

    it('is still found when the list of workflows is damaged and another file vanishes', () => {
      const definitions = store();
      writeFileSync(file('index.json'), '{');
      for (const name of ['other.yaml', 'review.yaml'])
        writeFileSync(file(name), JSON.stringify(mockPipeline.content));
      beforeStat((path) => {
        if (path === file('other.yaml')) rmSync(file('other.yaml'));
      });
      const read = (): unknown =>
        definitions.getStoredPipelineBySource('user', 'review', true);
      expect(read()).toMatchObject({
        success: true,
        data: { info: { id: 'review' } },
      });
      rmSync(file('review.yaml'));
      expect(read()).toMatchObject({ success: false });
    });
  });

  describe('is in the project', () => {
    it.each(['ELOOP', 'ENAMETOOLONG'])(
      'ends and lets the next one run when its path can never be opened (%s)',
      async (code) => {
        const { run, next } = await recover('project');
        mockProjectAccess.mockRejectedValueOnce(coded('No path', code));
        await endsAndRunsNext(run, next);
      },
    );

    it.each([
      ['replaced', 'realpath', 'ENOENT'],
      ['replaced', 'stat', 'ENOTDIR'],
      ['removed', 'stat', 'ENOENT'],
    ])(
      'is read again after it was %s while it was opened (%s: %s)',
      async (change, step, code) => {
        const { run, next } = await recover('project');
        const { getProjectPipelinesDir } =
          await import('../pipelines/config-paths');
        const path = join(getProjectPipelinesDir(dir), 'review.yaml');
        const fs =
          jest.requireActual<typeof NodeFs.promises>('node:fs/promises');
        const { stat, realpath } = fs;
        let stats = 0;
        let interrupted = false;
        const interrupt = (): Promise<never> => {
          interrupted = true;
          return Promise.reject(coded(step, code));
        };
        jest.spyOn(fs, 'stat').mockImplementation(
          new Proxy(stat, {
            apply: (target, receiver, args): unknown =>
              args[0] === path && ++stats === 2 && step === 'stat'
                ? interrupt()
                : Reflect.apply(target, receiver, args),
          }),
        );
        jest.spyOn(fs, 'realpath').mockImplementation(
          new Proxy(realpath, {
            apply: (target, receiver, args): unknown =>
              args[0] === path &&
              stats > 0 &&
              step === 'realpath' &&
              !interrupted
                ? interrupt()
                : Reflect.apply(target, receiver, args),
          }),
        );
        const backoff = new AbortController();
        const timer = jest
          .spyOn(AbortSignal, 'timeout')
          .mockReturnValueOnce(backoff.signal);
        clearActivity();
        await until(() => timer.mock.calls.length > 0);
        expect(interrupted).toBe(true);
        expect(await status(run)).toBe('queued');
        expect(payloadSaved(run)).toBe(true);
        expect(mockStarts).toHaveLength(0);
        if (change === 'removed') rmSync(path);
        else {
          const name = 'Replacement';
          writeFileSync(
            `${path}.new`,
            JSON.stringify({ ...mockPipeline.content, name }),
          );
          renameSync(`${path}.new`, path);
        }
        backoff.abort();
        await ended(run);
        expect(timer.mock.calls).toEqual([[1000]]);
        if (change === 'removed') {
          expect(await status(run)).toBe('failed');
          await startsOnly(next);
        } else {
          expect(mockStarts).toMatchObject([
            { pipeline: { name: 'Replacement' } },
          ]);
          await startsOnly(run, next);
        }
      },
    );
  });

  describe('is in the catalog', () => {
    interface Managed {
      catalog: typeof CuratedCatalog;
      list: jest.SpiedFunction<typeof sharedPipelineDaemon.curatedList>;
      page: CuratedPipelineListResponse;
      detail: CuratedPipelineDetail;
      changed: CuratedPipelineDetail;
      request: jest.SpiedFunction<typeof requestCanopyCloudJson>;
      credentials: { apiKey: string };
      metadata: () => unknown;
    }
    const sha256 = (text: string): string =>
      createHash('sha256').update(text).digest('hex');
    const answered = (status: number): Error =>
      Object.assign(new Error(`Answered ${status}`), {
        status,
        isValidatedServerError: status < 500,
      });
    async function managed(): Promise<Managed> {
      const cloud = await import('../canopy-cloud/client');
      const { sharedPipelineDaemon: daemon } =
        await import('../pipelines/daemon-shared-route');
      const { curatedCatalogCredentialIdentity } =
        await import('../canopy-cloud/curated-catalog-cache');
      const { validateCuratedPipeline } =
        await import('@canopy/pipeline-interop');
      const paths = await import('../lib/paths');
      const credentials = { baseUrl: 'https://cloud.test', apiKey: dir };
      jest
        .spyOn(cloud, 'resolveCanopyCloudCredentialContext')
        .mockResolvedValue(credentials);
      const catalog = jest.requireActual<typeof CuratedCatalog>(
        '../pipelines/curated-pipeline-catalog',
      );
      mockManagedCatalog = catalog;
      const rawPipeline = JSON.stringify(mockPipeline.content);
      const row = {
        ...validateCuratedPipeline(rawPipeline),
        key: 'review',
        contentHash: sha256(rawPipeline),
        categories: [],
        popular: false,
        sortOrder: 0,
        revision: 1,
        authorName: null,
        authorUrl: null,
        docsUrl: null,
        createdAt: '2026-12-01T00:00:00Z',
        updatedAt: '2026-12-01T00:00:00Z',
      };
      const page = { version: 1 as const, data: [row], nextCursor: null };
      const detail = { ...row, rawPipeline };
      const changedText = `${rawPipeline}\n`;
      const file = join(
        dirname(paths.getCuratedPipelinesCatalogFilePath()),
        'managed',
        curatedCatalogCredentialIdentity(credentials),
        row.key,
        'metadata.json',
      );
      return {
        catalog,
        page,
        detail,
        credentials,
        list: jest.spyOn(daemon, 'curatedList').mockResolvedValue(page),
        request: jest
          .spyOn(cloud, 'requestCanopyCloudJson')
          .mockResolvedValue(detail),
        changed: {
          ...detail,
          revision: 2,
          rawPipeline: changedText,
          contentHash: sha256(changedText),
          contentSizeBytes: Buffer.byteLength(changedText),
        },
        metadata: (): unknown => JSON.parse(readFileSync(file, 'utf8')),
      };
    }

    function moveBetweenPages({ list, page, changed, request }: Managed): void {
      const last = { ...changed, sortOrder: 100 };
      const rows = Array.from({ length: 100 }, (_, sortOrder) => ({
        ...changed,
        key: `review-${sortOrder}`,
        sortOrder,
      }));
      list.mockImplementation(({ cursor }) => {
        if (cursor) last.popular = true;
        return Promise.resolve({
          ...page,
          data: cursor ? [] : last.popular ? [last, ...rows.slice(1)] : rows,
          nextCursor: cursor ? null : 'after-99',
        });
      });
      request.mockResolvedValue(last);
    }
    const passing: Record<string, (given: Managed) => Promise<void> | void> = {
      'its package was just replaced': ({ list, page, changed, request }) => {
        const newest = { ...changed, revision: 3 };
        list
          .mockResolvedValueOnce({ ...page, data: [changed] })
          .mockResolvedValue({ ...page, data: [newest] });
        request
          .mockResolvedValueOnce({
            ...changed,
            package: { version: 1, digest: `pp:v1:${'a'.repeat(43)}` },
          })
          .mockRejectedValueOnce(answered(404))
          .mockResolvedValue(newest);
      },
      'an earlier search missed it': async ({ catalog, list, page }) => {
        list.mockResolvedValueOnce({
          ...page,
          data: [],
          nextCursor: 'another',
        });
        await catalog.listCuratedPipelines({
          q: 'review',
          limit: 100,
          forceRefresh: true,
        });
        list
          .mockRejectedValueOnce(answered(503))
          .mockImplementation(({ cursor }) =>
            Promise.resolve(cursor ? { ...page, data: [] } : page),
          );
      },
      'the session expired': ({ list }) => {
        list.mockRejectedValueOnce(answered(401));
      },
      'it moved to a page already read': moveBetweenPages,
      'it moved to a page already read and cannot be opened': (given) => {
        moveBetweenPages(given);
        given.request.mockRejectedValueOnce(answered(503));
      },
    };
    it.each(Object.keys(passing))(
      'keeps its place while %s, then runs once and in its turn',
      async (fault) => {
        const given = await managed();
        const { run, next } = await recover('curated');
        const before = readFileSync(savedFile(run));
        const timer = jest.spyOn(AbortSignal, 'timeout');
        await passing[fault]?.(given);
        const waits = async (ms: number): Promise<void> => {
          await until(() => timer.mock.calls.some(([asked]) => asked === ms));
          expect(await status(run)).toBe('queued');
          expect(readFileSync(savedFile(run))).toEqual(before);
          expect(given.metadata()).toMatchObject({ available: true });
          expect(await status(next)).toBe('queued');
          expect(mockStarts).toHaveLength(0);
        };
        clearActivity();
        await waits(1000);
        if (fault === 'the session expired') {
          given.list.mockRejectedValueOnce(answered(503));
          await waits(2000);
          given.credentials.apiKey += '-renewed';
        }
        await completed(run);
        if (fault === 'the session expired')
          expect(given.list.mock.calls.at(-1)?.[1].digest).toBe(
            sha256(given.credentials.apiKey),
          );
        if (fault === 'its package was just replaced') {
          expect(given.request.mock.calls[2]?.[0]).toContain(
            '/package?expectedPackageDigest=',
          );
          expect(given.request.mock.calls[3]?.[0]).toContain('/review/content');
          expect(given.metadata()).toMatchObject({ summary: { revision: 3 } });
        }
        await startsOnly(run, next);
      },
    );

    async function otherPackage(
      { list, page, changed, request }: Managed,
      installed: boolean,
    ): Promise<void> {
      const {
        computePipelinePackageDigestSync,
        hashPipelinePackageYaml,
        installPipelinePackageAtomically,
      } = await import('@canopy/desktop-shared/node');
      const { getPipelinePackagesDir } = await import('../lib/paths');
      const manifest = {
        version: 1 as const,
        pipelineContentHash: hashPipelinePackageYaml(`name: ${installed}`),
        resources: [],
        bindings: [],
        environmentRequirements: [],
        totalFiles: 0,
        totalBytes: 0,
      };
      const digest = computePipelinePackageDigestSync(manifest);
      list.mockResolvedValueOnce({ ...page, data: [changed] });
      request.mockResolvedValueOnce({
        ...changed,
        package: { version: 1, digest },
      });
      if (installed)
        await installPipelinePackageAtomically({
          packagesRoot: getPipelinePackagesDir(),
          digest,
          manifest,
          fetchBlob: jest.fn(),
        });
      else request.mockResolvedValueOnce({ digest, manifest });
    }
    const lasting: Record<string, (given: Managed) => Promise<void> | void> = {
      'its package is invalid': ({ list, page, changed, request }) => {
        list.mockResolvedValueOnce({ ...page, data: [changed] });
        request.mockResolvedValueOnce({ ...changed, package: { version: 1 } });
      },
      'its saved package belongs to another workflow': (given) =>
        otherPackage(given, true),
      'its new package belongs to another workflow': (given) =>
        otherPackage(given, false),
      'it was removed': ({ list, page }) => {
        list.mockResolvedValue({ ...page, data: [] });
      },
      'it was removed from a catalog of several pages': ({
        list,
        page,
        request,
      }) => {
        list
          .mockResolvedValueOnce({ ...page, data: [], nextCursor: 'more' })
          .mockResolvedValue({ ...page, data: [] });
        request.mockRejectedValueOnce(answered(404));
      },
    };
    it.each(Object.keys(lasting))(
      'ends and lets the next one run when %s',
      async (fault) => {
        const given = await managed();
        const { run, next } = await recover('curated');
        await lasting[fault]?.(given);
        await endsAndRunsNext(run, next);
        if (fault === 'its saved package belongs to another workflow')
          expect(given.request).toHaveBeenCalledTimes(2);
        if (fault === 'its new package belongs to another workflow')
          expect(given.request).toHaveBeenCalledTimes(3);
        if (fault === 'it was removed from a catalog of several pages')
          expect(given.request.mock.calls[1]?.[0]).toContain('/review/content');
      },
    );

    it.each<[string, object | undefined]>([
      ['nothing usable', undefined],
      ['another workflow', { key: 'other' }],
      ['a text it did not announce', { contentHash: 'a'.repeat(64) }],
      ['a text of another size', { contentSizeBytes: 2 }],
      [
        'a text that is no workflow',
        { rawPipeline: 'x', contentHash: sha256('x'), contentSizeBytes: 1 },
      ],
    ])(
      'is refused at once when the catalog answers %s',
      async (_what, wrong) => {
        const { catalog, detail, request } = await managed();
        request.mockClear();
        request.mockResolvedValue(wrong ? { ...detail, ...wrong } : {});
        await expect(
          catalog.getCuratedPipeline('review'),
        ).rejects.toBeInstanceOf(catalog.InvalidCatalogResponseError);
        expect(request).toHaveBeenCalledTimes(1);
      },
    );

    it.each([
      ['refuses the person', 'failed', (): Error => answered(403)],
      [
        'repeats a page',
        'failed',
        (): Error => new MockInvalidCatalogResponseError('Repeated page'),
      ],
      ['is down', 'queued', (): Error => answered(503)],
    ])(
      'is found after a restart when the catalog %s: %s',
      async (_fault, expected, error) => {
        const run = await queuedRun();
        const action = {
          type: 'pipeline',
          source: 'curated',
          id: 'curated:review',
        } as const;
        editSaved(run, (saved) => {
          saved.action = action;
          saved.pipelineId = action.id;
        });
        whenChecking(run, async (current) => {
          const answer = await current();
          return answer.status === 'valid'
            ? {
                ...answer,
                action,
                hook: { ...answer.hook, actions: [action] },
              }
            : answer;
        });
        mockCurated
          .mockReset()
          .mockRejectedValueOnce(error())
          .mockResolvedValue(mockPipeline);
        await restart();
        expect(await status(run)).toBe(expected);
        if (expected === 'failed')
          expect((await record(run)).error?.message).toContain('catalog');
        expect(mockCurated).toHaveBeenCalledTimes(
          expected === 'failed' ? 1 : 2,
        );
        expect(mockStarts).toHaveLength(0);
      },
    );
  });
});

describe('when the app or the background service restarts again', () => {
  it.each(['before', 'after'])(
    'starts the older workflow first when the newer one can only be read %s it starts',
    async (repaired) => {
      const boot = await bootRouted();
      const [first, second] = [await queuedRun(), await queuedRun()];
      const held = holdHookQueueRead(queueId(second));
      for (let takeovers = 0; takeovers < 2; takeovers += 1) {
        await attach(await boot.replaceDesktop());
        await held.waiting;
        await until(async () => (await status(first)) === 'queued');
      }
      expect(await status(second)).toBe('paused');
      const repair = async (): Promise<void> => {
        await held.repair();
        await mockRuntime.operations.whenReconciled();
      };
      if (repaired === 'before') await repair();
      await startsOnly(first);
      if (repaired === 'after') await repair();
      await startsOnly(first, second);
    },
  );

  it('runs the waiting workflow once when the app restarts after the one before it', async () => {
    const boot = await bootRouted();
    const [first, second] = [await queuedRun(), await queuedRun()];
    const takeOver = async (): Promise<void> => {
      await attach(await boot.replaceDesktop());
      await mockRuntime.operations.whenReconciled();
    };
    await takeOver();
    await startsOnly(first);
    await takeOver();
    expect(await status(second)).toBe('queued');
    expect(started()).toEqual([first.operationId]);
    await startsOnly(first, second);
  });

  interface Stranded {
    first: QueuedRun;
    second: QueuedRun;
    boot: Boot;
    rechecks: () => number;
    answer: PromiseWithResolvers<void>;
    listed: () => boolean;
    restartService: () => Promise<void>;
  }
  async function strand(): Promise<Stranded> {
    const boot = await bootRouted();
    const [first, second] = [await queuedRun(), await queuedRun()];
    const answer = Promise.withResolvers<void>();
    let rechecks = 0;
    whenChecking(first, async (current) => {
      rechecks += 1;
      await answer.promise;
      return current();
    });
    await attach(await boot.replaceDesktop());
    await until(() => rechecks === 1, 'the app to check the workflow again');
    await until(async () => (await status(second)) === 'queued');
    expect(await status(first)).toBe('paused');
    return {
      first,
      second,
      boot,
      answer,
      rechecks: () => rechecks,
      listed: () => waiting().includes(queueId(first)),
      restartService: async () => {
        await boot.startDaemon();
        mockRuntime = boot.runtime;
      },
    };
  }
  const makeUnopenable = (file: string): void => {
    renameSync(file, `${file}.backup`);
    mkdirSync(file);
  };
  const makeOpenable = (file: string): void => {
    rmSync(file, { recursive: true });
    renameSync(`${file}.backup`, file);
  };
  const saysPaused = (run: QueuedRun): boolean =>
    hookPipeline
      .listQueuedHookPipelines()
      .some(
        (entry) =>
          entry.queueId === queueId(run) &&
          entry.reasonLabel.includes('paused'),
      );

  it.each([
    'after the new service asks',
    'while the service is down',
    'as the old service stops',
  ])('starts a workflow once when its check succeeds %s', async (moment) => {
    const { first, second, boot, rechecks, answer, listed, restartService } =
      await strand();
    if (moment === 'as the old service stops') {
      const stopped = Promise.withResolvers<void>();
      mockRuntime.operations.subscribe(({ operation }) => {
        if (
          operation.receipt.idempotencyKey !== queueId(first) ||
          operation.status !== 'queued'
        )
          return;
        boot.stopDaemon();
        stopped.resolve();
      });
      answer.resolve();
      await stopped.promise;
    } else {
      boot.stopDaemon();
      if (moment === 'while the service is down') {
        answer.resolve();
        await until(listed);
      }
    }
    await restartService();
    if (moment === 'after the new service asks') {
      await until(() => rechecks() === 2);
      expect(await status(first)).toBe('paused');
      answer.resolve();
    }
    await startsOnly(first);
    await startsOnly(first, second);
    clearActivity();
    await mockRuntime.operations.whenReconciled();
    await pause(50);
    expect(mockStarts).toHaveLength(2);
    expect(waiting()).toEqual([]);
  });

  it.each(['is cancelled', 'is damaged'])(
    'runs the next one when a workflow that waited through the restart %s',
    async (fate) => {
      const { first, second, boot, answer, listed, restartService } =
        await strand();
      boot.stopDaemon();
      answer.resolve();
      await until(listed);
      if (fate === 'is damaged') writeFileSync(savedFile(first), '{ damaged');
      else holdHookQueueRead(queueId(first));
      await restartService();
      if (fate === 'is damaged')
        await until(async () => (await status(first)) === 'failed');
      else {
        expect(await status(first)).toBe('paused');
        await expect(
          hookPipeline.cancelQueuedHookPipeline(queueId(first)),
        ).resolves.toBe(true);
        expect(await status(first)).toBe('cancelled');
        await until(() => !existsSync(savedFile(first)));
      }
      await until(() => !listed());
      await startsOnly(second);
    },
  );

  it.each([
    ['its path is repaired', 'succeeded'],
    ['it is cancelled', 'succeeded'],
    ['it is cancelled', 'failed'],
  ])(
    'keeps a workflow whose saved path cannot be opened, and runs the next one, until %s (its last check %s)',
    async (ending, check) => {
      const { first, second, boot, answer, listed, restartService } =
        await strand();
      const file = savedFile(first);
      if (check === 'succeeded') {
        boot.stopDaemon();
        answer.resolve();
      } else
        answer.reject(
          Object.assign(new Error('The hook settings could not be read.'), {
            name: 'OperationRecoveryUnavailableError',
          }),
        );
      await until(listed);
      if (check === 'failed') boot.stopDaemon();
      makeUnopenable(file);
      await restartService();
      await until(() => saysPaused(first));
      expect(await status(first)).toBe('paused');
      await startsOnly(second);
      expect(listed()).toBe(true);
      expect(eventsOf(first)).toEqual([]);
      if (ending === 'it is cancelled') {
        await expect(
          hookPipeline.cancelQueuedHookPipeline(queueId(first)),
        ).resolves.toBe(true);
        await until(() => !listed());
        expect(await status(first)).toBe('cancelled');
        expect(eventsOf(first)).toEqual(['cancelled']);
      } else {
        boot.stopDaemon();
        makeOpenable(file);
        await restartService();
        await startsOnly(second, first);
        expect(waiting()).toEqual([]);
        expect(eventsOf(first)).not.toContain('failed');
      }
      clearActivity();
      await pause(50);
      expect(mockStarts).toHaveLength(ending === 'it is cancelled' ? 1 : 2);
    },
  );

  it('can cancel a workflow the app let go once its file is readable again, and never runs it', async () => {
    await restartRouted();
    const run = await queuedRun();
    const file = savedFile(run);
    makeUnopenable(file);
    await restartRouted();
    await mockRuntime.operations.whenReconciled();
    expect(await status(run)).toBe('paused');
    expect(waiting()).toEqual([]);
    makeOpenable(file);
    await expect(
      hookPipeline.cancelQueuedHookPipeline(queueId(run)),
    ).resolves.toBe(true);
    await restartRouted();
    await mockRuntime.operations.whenReconciled();
    await startsOnly();
    expect(await status(run)).toBe('cancelled');
    expect(mockRevalidate).not.toHaveBeenCalled();
  });

  it.each(['reads its worktree', 'waits to read its worktree again'])(
    'still knows a workflow had started when the app quits while it %s',
    async (phase) => {
      const uuid = '5b0d7c1e-3a2f-5e4d-9c8b-7a6f5e4d3c2b';
      await restartRouted();
      const run = await hookRun();
      await launch(run, undefined, uuid);
      const { operationId, scope } = await record(run);
      await mockRuntime.operations.transition(operationId, 'running');
      mockExecutionState = true;
      editSaved(run, (saved) => {
        saved.worktreeId = 'w';
      });
      const saved = readFileSync(savedFile(run), 'utf8');
      const entered = Promise.withResolvers<void>();
      const read = Promise.withResolvers<void>();
      mockWorktreeRead = async (): Promise<never> => {
        entered.resolve();
        if (phase === 'reads its worktree') await read.promise;
        throw new Error('EIO');
      };
      const timer = jest.spyOn(AbortSignal, 'timeout');
      await restartRouted();
      await entered.promise;
      if (phase !== 'reads its worktree')
        await until(() => timer.mock.calls.some(([ms]) => ms === 1000));
      mockRoute?.queue.stopRecovery?.();
      read.resolve();
      await new Promise((resolve) => setImmediate(resolve));
      expect(await status(run)).toBe('paused');
      expect(readFileSync(savedFile(run), 'utf8')).toBe(saved);
      mockWorktreeRead = (): Promise<unknown> =>
        Promise.resolve({
          authority: 'ok',
          worktrees: [{ uuid, storageKey: 'w', displayName: 'renamed' }],
        });
      mockRoute?.close();
      await mockRuntime.operations.whenReconciled();
      await restartRouted();
      await mockRuntime.operations.whenReconciled();
      expect(await record(run)).toMatchObject({
        status: 'completed',
        outcome: {
          kind: 'pipeline',
          executionId: scope.executionId,
          result: 'started',
        },
      });
      expect(mockStarts).toHaveLength(0);
    },
  );
});

describe('when the background service asks for a workflow the app already holds', () => {
  const NOT_READ = 'The saved details could not be read.';
  const endAsUnreadable = ({ operationId, queueId: id }: HostRef): unknown =>
    mockRuntime.hookQueue.finishFailed(
      operationId,
      id,
      'core.initiatedWork.hookQueue.startFailed',
      NOT_READ,
    );
  async function recovered(): Promise<{
    host: HookQueueHost;
    first: QueuedRun;
    second: QueuedRun;
    ref: HostRef;
  }> {
    const [first, second] = [await queuedRun(), await queuedRun()];
    mockRuntime.operations.close();
    mockRuntime = createTestInitiatedWork(dir);
    loadPipeline();
    const host = registeredHost();
    await mockRuntime.operations.whenReconciled();
    expect(await status(first)).toBe('queued');
    return { host, first, second, ref: await hostRef(first) };
  }

  it('starts it once, after the latest request is released', async () => {
    const host = registeredHost();
    const run = await queuedRun();
    const resumeFirst = await askAgain(host, run);
    await startsOnly();
    const releaseFirst = await resumeFirst();
    const releaseSecond = await (await askAgain(host, run))();
    releaseFirst();
    await startsOnly();
    expect(waiting()).toEqual([queueId(run)]);
    releaseSecond();
    await startsOnly(run);
    clearActivity();
    await pause(50);
    expect(mockStarts).toHaveLength(1);
    expect(waiting()).toEqual([]);
  });

  it.each(['before it is handed back', 'before it is released'])(
    'cancels it %s and never starts it',
    async (moment) => {
      const host = registeredHost();
      const run = await queuedRun();
      const resume = await askAgain(host, run);
      const release =
        moment === 'before it is released' ? await resume() : undefined;
      await expect(
        hookPipeline.cancelQueuedHookPipeline(queueId(run)),
      ).resolves.toBe(true);
      release?.();
      await startsOnly();
      expect(await status(run)).toBe('cancelled');
      expect(waiting()).toEqual([]);
      expect(eventsOf(run)).toEqual(['cancelled']);
    },
  );

  it.each(['also asked for', 'not asked for'])(
    'starts an older one (%s) without waiting for it',
    async (older) => {
      const host = registeredHost();
      const [first, second] = [await queuedRun(), await queuedRun()];
      const resumeFirst =
        older === 'also asked for' ? await askAgain(host, first) : undefined;
      const resumeSecond = await askAgain(host, second);
      (await resumeFirst?.())?.();
      await startsOnly(first);
      clearActivity();
      await pause(50);
      expect(mockStarts).toHaveLength(1);
      (await resumeSecond())();
      await startsOnly(first, second);
    },
  );

  it.each(['its last check', 'the wait for its access check'])(
    'waits for the release when asked during %s, then starts it once',
    async (moment) => {
      const { host, first: run } = await recovered();
      const checked = Promise.withResolvers<void>();
      if (moment === 'its last check') {
        const entered = Promise.withResolvers<void>();
        whenChecking(run, async (current) => {
          entered.resolve();
          await checked.promise;
          return current();
        });
        clearActivity();
        await entered.promise;
      } else {
        mockAccessDecisions.push(TEMPORARY_FAILURE);
        clearActivity();
        await until(
          () => mockAccessDecisions.length === 0 && mockReservations.size === 0,
        );
        mockActive = true;
      }
      const release = await (await askAgain(host, run))();
      checked.resolve();
      if (moment !== 'its last check') await pause(1_200);
      expect(await status(run)).toBe('queued');
      expect(waiting()).toContain(queueId(run));
      expect(started()).not.toContain(run.operationId);
      release();
      clearActivity();
      await until(() => eventsOf(run).length > 0);
      expect(await status(run)).toBe('completed');
      expect(started().filter((id) => id === run.operationId)).toHaveLength(1);
      expect(eventsOf(run)).toEqual(['started']);
    },
  );

  it.each(['waits for its access check', 'was asked for again'])(
    'drops one that %s once its saved details are lost, and runs the next one',
    async (state) => {
      const { host, first, second, ref } = await recovered();
      if (state === 'was asked for again') {
        host.reserve(ref);
        await startsOnly();
      } else {
        mockAccessChecks = 0;
        mockAccessDecisions.push({ allow: true }, TEMPORARY_FAILURE);
        let checked = false;
        mockBeforeAuthorization = (): Promise<void> => {
          if (mockAccessChecks === 2) checked = mockActive = true;
          return Promise.resolve();
        };
        clearActivity();
        await until(() => checked && mockReservations.size === 0);
        mockBeforeAuthorization = undefined;
      }
      expect(waiting()).toContain(queueId(first));
      await endAsUnreadable(ref);
      host.release(ref);
      await until(() => !waiting().includes(queueId(first)));
      expect(eventsOf(first)).toEqual(['failed']);
      await startsOnly(second);
      expect(waiting()).toEqual([]);
    },
  );

  it('never reports a cancelled one as failed while its clean-up is tried again', async () => {
    const { host, first, ref } = await recovered();
    const offline = new Error('Connection closed');
    jest
      .spyOn(mockRuntime.hookQueue, 'removeCancelledPipelinePayload')
      .mockRejectedValueOnce(offline)
      .mockRejectedValueOnce(offline);
    await expect(
      hookPipeline.cancelQueuedHookPipeline(queueId(first)),
    ).rejects.toThrow(offline);
    host.release(ref);
    await until(() => !waiting().includes(queueId(first)));
    expect(eventsOf(first)).toEqual(['cancelled']);
    expect(await status(first)).toBe('cancelled');
  });

  it('keeps showing one that is released while the app still holds it', async () => {
    const host = registeredHost();
    const run = await queuedRun();
    const ref = await hostRef(run);
    host.reserve(ref);
    host.release(ref);
    expect(waiting()).toEqual([queueId(run)]);
    expect(eventsOf(run)).toEqual([]);
  });

  it('starts one handed back while another starts right after that one', async () => {
    const returned = await queuedRun();
    const ref = await hostRef(returned);
    const read = await new HookQueuePayloadStore({
      directory: (): string => join(dir, 'hook-queue'),
      writeFileAtomically: (): Promise<void> => Promise.resolve(),
      quarantine: (): Promise<void> => Promise.resolve(),
    }).read(ref.queueId);
    if (read.status !== 'ok') throw new Error('Queued details missing');
    loadPipeline();
    const host = registeredHost();
    const starting = await queuedRun();
    const held = Promise.withResolvers<void>();
    mockBeforeStart = (): Promise<void> => held.promise;
    clearActivity();
    await until(() => mockStarts.length === 1);
    host.reserve(ref);
    expect(await host.resume(ref, read.entry, Promise.resolve())).toEqual({
      status: 'queued',
    });
    held.resolve();
    await completed(starting);
    expect(waiting()).toEqual([ref.queueId]);
    await startsOnly(starting, returned);
  });

  it('cancels one only the service still keeps while its hook runs, and runs the next one', async () => {
    const run = await queuedRun();
    mockRuntime.operations.close();
    mockRuntime = createTestInitiatedWork(dir);
    const { hookQueue } = mockRuntime;
    const register = hookQueue.registerHost.bind(hookQueue);
    jest.spyOn(hookQueue, 'registerHost').mockImplementationOnce((kind, host) =>
      register(kind, {
        ...host,
        attached: () => false,
        resume: () =>
          Promise.reject(new OperationRecoveryUnavailableError('Waiting.')),
      }),
    );
    loadPipeline();
    hookPipeline.registerHookPipelineQueueHost(() => null);
    await mockRuntime.operations.whenReconciled();
    expect(await status(run)).toBe('paused');
    await expect(
      hookPipeline.cancelQueuedHookPipeline(queueId(run)),
    ).resolves.toBe(true);
    expect(await status(run)).toBe('cancelled');
    await until(() => !payloadSaved(run));
    expect(eventsOf(run)).toEqual(['cancelled']);
    await startsOnly(await queuedRun());
  });
});

describe('a queued workflow the background service already ended', () => {
  it.each(['failed', 'cancelled', 'completed'] as const)(
    'is reported once as %s, and never started',
    async (ending) => {
      const run = await queuedRun();
      const { operationId } = await record(run);
      const error = {
        kind: 'failed_precondition',
        code: 'core.initiatedWork.hookQueue.invalidated',
        message:
          "This hook's workflow can no longer be loaded, so it was not run.",
        retry: { kind: 'never' },
      } as const;
      if (ending === 'cancelled')
        await mockRuntime.operations.cancelQueuedPipeline(
          operationId,
          queueId(run),
        );
      else
        await mockRuntime.operations.finish(operationId, {
          status: ending,
          ...(ending === 'failed' && { error }),
        });
      expect(waiting()).toEqual([queueId(run)]);
      clearActivity();
      await until(() => waiting().length === 0);
      await pause(50);
      expect(eventsOf(run)).toEqual([
        ending === 'completed' ? 'started' : ending,
      ]);
      const entry: unknown = expect.objectContaining({
        queueId: queueId(run),
        worktreeId: 'w',
      });
      if (ending === 'failed')
        expect(mockQueueEvents).toContainEqual(
          expect.objectContaining({ error: error.message, entry }),
        );
      expect(mockStarts).toHaveLength(0);
      expect(mockReservations.size).toBe(0);
    },
  );

  it('is asked about again when the service could not be read', async () => {
    const run = await queuedRun();
    const { operationId } = await record(run);
    await mockRuntime.operations.finish(operationId, { status: 'completed' });
    const read = jest
      .spyOn(mockRuntime.hookQueue, 'getOperation')
      .mockRejectedValueOnce(new Error('offline'));
    clearActivity();
    await until(() => read.mock.calls.length === 1);
    expect(waiting()).toEqual([queueId(run)]);
    await until(() => waiting().length === 0);
    expect(eventsOf(run)).toEqual(['started']);
    expect(mockStarts).toHaveLength(0);
    expect(mockReservations.size).toBe(0);
  });
});

describe('a recovered workflow whose hook fired for a pull request', () => {
  const PULL_REQUEST = { repository: 'acme/app', number: 42 };
  const TRACKED = JSON.stringify({
    version: 1,
    provider: 'github',
    capturedAt: '2026-11-05T10:00:00Z',
    includesComments: false,
    includesReviews: false,
    includesReviewComments: false,
    repository: { owner: 'acme', name: 'app', fullName: 'acme/app' },
    pr: { id: 1, number: PULL_REQUEST.number },
  });
  let file: string;

  beforeEach(() => {
    const resolved =
      <T>(value: T) =>
      (): Promise<T> =>
        Promise.resolve(value);
    const replaced = {
      '../lib/hook-runner': { resumedHookRunBody: jest.fn() },
      '../lib/hook-initiated-work': {
        getHookInitiatedWork: (): object => ({ sourceHead: resolved(null) }),
        getHookFiring: (): object => ({ recoveredGates: resolved([]) }),
        getHookQueue: (): object => ({}),
        readWorktreePause: resolved(new Set()),
        resolveHookProjectOwner: resolved({ kind: 'personal' }),
      },
      '../lib/workspace-persistence': {
        readWorkspaceConfigDetailed: resolved({
          authority: 'ok',
          config: {},
          ownerMalformed: false,
        }),
        readWorkspaceWorktreesDetailed: resolved({
          authority: 'ok',
          worktrees: [{ uuid: 'w' }],
        }),
      },
      '../services/hooks-service': {
        resolveHookForRun: resolved({
          cwd: '/workspace',
          workspaceId: 'p',
          repoStorageKey: 'project-root',
          hook: {
            hookKey: 'project:pr:create',
            triggerName: 'pr:create',
            label: 'Review',
            target: 'project',
            actions: [{ type: 'pipeline', source: 'local', id: 'review' }],
          },
        }),
      },
      '../observability/ingest': { getExecutionObservabilityIngest: jest.fn() },
    };
    jest.isolateModules(() => {
      for (const [path, replacement] of Object.entries(replaced))
        jest.doMock(path, (): unknown => replacement);
      const paths = jest.requireActual<typeof PathsModule>('../lib/paths');
      paths.installDesktopWorktreeRowSource();
      const { getProjectRepoStorageKey } = jest.requireActual<
        typeof PrHookStateModule
      >('../lib/github-pr-hook-state');
      file = join(
        paths.getGitHubPrStateDir('p', 'w', getProjectRepoStorageKey()),
        'current.json',
      );
      mockRevalidate.mockImplementation(
        jest.requireActual<typeof RecoveryModule>('../lib/hook-recovery')
          .revalidateQueuedHookWork,
      );
    });
    for (const path of Object.keys(replaced)) forgetDoMock(jest, path);
    mkdirSync(dirname(file), { recursive: true });
  });
  afterEach(() => rmSync(dirname(file), { recursive: true, force: true }));

  it.each<[string, string | undefined]>([
    ['damaged', '{ damaged'],
    ['unreadable', undefined],
    ['incomplete', '{"version":1}'],
    ['without a name', TRACKED.replace(',"fullName":"acme/app"', '')],
  ])(
    'waits and says why while that is %s, then starts once',
    async (_fault, content) => {
      const run = await hookRun(PULL_REQUEST);
      await launch(run);
      const input = readFileSync(savedFile(run), 'utf8');
      if (content === undefined) mkdirSync(file);
      else writeFileSync(file, content);
      await restart();
      clearActivity();
      const { operationId, status: now, error } = await record(run);
      expect({ now, error }).toEqual({ now: 'paused', error: null });
      expect(readFileSync(savedFile(run), 'utf8')).toBe(input);
      expect(hookPipeline.listQueuedHookPipelines()).toContainEqual(
        expect.objectContaining({
          queueId: queueId(run),
          reasonLabel: "Couldn't read this hook's pull request. Trying again.",
        }),
      );
      expect(mockStarts).toHaveLength(0);
      rmSync(file, { recursive: true });
      writeFileSync(file, TRACKED);
      await mockRuntime.operations.recoverAgain(operationId);
      await completed(run);
      await until(() => !payloadSaved(run));
      await startsOnly(run);
      expect(waiting()).toEqual([]);
    },
  );

  it.each([
    ['is gone', undefined, 'This pull request is no longer tracked.'],
    [
      'is now another one',
      TRACKED.replace('"number":42', '"number":43'),
      'This worktree now tracks another pull request than the one this hook fired for.',
    ],
  ])('ends and says why when that %s', async (_change, content, message) => {
    const run = await hookRun(PULL_REQUEST);
    await launch(run);
    if (content) writeFileSync(file, content);
    await restart();
    clearActivity();
    expect(await record(run)).toMatchObject({
      status: 'failed',
      error: { message },
    });
    await until(() => !payloadSaved(run));
    expect(mockStarts).toHaveLength(0);
  });
});

type RunTarget =
  ForeignActivityProjection['groups'][number]['workspaces'][number]['stopTargets'][number];

function carryover(): typeof CarryoverModule {
  return jest.requireActual<typeof CarryoverModule>(
    '../services/foreign-activity-carryover-service',
  );
}
function runTarget(operationId: string): RunTarget {
  return {
    source: 'pipeline',
    operationId,
    workspaceId: 'p',
    worktreeId: 'w',
    resultToken: null,
  };
}
function activity(
  sequence: number,
  target = runTarget('run-1'),
): ForeignActivityProjection {
  return {
    epoch: 'epoch',
    sequence,
    groups: [
      {
        context: { kind: 'organization', organizationId: 'org-1' },
        workspaces: [
          {
            workspaceId: 'p',
            name: 'Project',
            running: 1,
            unread: 0,
            interrupted: false,
            latestTarget: target,
            stopTargets: [target],
          },
        ],
      },
    ],
  };
}

interface EventStream {
  frames: AsyncGenerator<{ kind: 'item'; item: unknown }>;
  push(item: unknown): void;
  close(): void;
}
function eventStream(): EventStream {
  const items: unknown[] = [];
  let ended = false;
  let wake = (): void => undefined;
  return {
    frames: (async function* (): EventStream['frames'] {
      while (true) {
        while (items.length > 0)
          yield { kind: 'item' as const, item: items.shift() };
        if (ended) return;
        await new Promise<void>((resolve) => {
          wake = resolve;
        });
      }
    })(),
    push: (item): void => {
      items.push(item);
      wake();
    },
    close: (): void => {
      ended = true;
      wake();
    },
  };
}

interface FakeDaemon {
  identity: { runtimeId: string; daemonEpoch: string };
  manifest: { has(): boolean };
  actions: SyncAction[];
  streams: EventStream[];
  query(): Promise<unknown>;
  instruction(name: string, params: { action: SyncAction }): Promise<unknown>;
  openStream(): Promise<EventStream>;
}
function fakeDaemon({
  name = 'daemon',
  projection = activity(1),
  sync = (): unknown => ({ generation: 1, projection }),
}: {
  name?: string;
  projection?: ForeignActivityProjection;
  sync?: (action: SyncAction, initializes: number) => unknown;
} = {}): FakeDaemon {
  const actions: SyncAction[] = [];
  const streams: EventStream[] = [];
  return {
    identity: { runtimeId: name, daemonEpoch: name },
    manifest: { has: () => true },
    actions,
    streams,
    query: () => Promise.resolve(projection),
    instruction: (_name, { action }) =>
      new Promise((resolve) => {
        actions.push(action);
        resolve(sync(action, initializes(actions)));
      }),
    openStream: () => {
      const stream = eventStream();
      streams.push(stream);
      return Promise.resolve(stream);
    },
  };
}
function initializes(actions: SyncAction[]): number {
  return actions.filter(({ kind }) => kind === 'initialize').length;
}

describe('activity in other organizations', () => {
  let service: CarryoverModule.ForeignActivityCarryoverService;
  let shown: number[];

  beforeEach(() => {
    shown = [];
    service = new (carryover().ForeignActivityCarryoverService)({
      initRetryInitialDelayMs: 10,
      initRetryMaxDelayMs: 40,
      streamReconnectInitialBackoffMs: 10,
      streamReconnectMaxBackoffMs: 40,
    });
    service.subscribe(({ sequence }) => shown.push(sequence));
  });
  afterEach(() => service.dispose());

  function use(daemon: FakeDaemon, events = daemon): void {
    mockSyncDaemon = (): FakeDaemon => daemon;
    mockEventsDaemon = (): FakeDaemon => events;
  }
  async function reportsNewWorkTo(daemon: FakeDaemon): Promise<void> {
    const event = {
      sequence: 1,
      operation: {
        ...runTarget('run-later'),
        active: true,
        unreadToken: null,
      },
    };
    mockSourceListener?.(event);
    await until(
      () => daemon.actions.at(-1)?.kind === 'sourceUpdate',
      'the new work to be reported',
    );
    expect(daemon.actions.at(-1)).toMatchObject({ event });
  }

  it('is read from the background service, and refused rather than guessed when that is unavailable', async () => {
    const daemon = fakeDaemon({ projection: activity(3) });
    const query = jest.spyOn(daemon, 'query');
    use(daemon);
    const { registerForeignActivityHandlers } =
      await import('../ipc/foreign-activity');
    registerForeignActivityHandlers();
    const get = mockHandlers.get('foreign-activity:get');
    if (!get) throw new Error('The handler was not registered.');
    await expect(get()).resolves.toEqual(activity(3));
    expect(query).toHaveBeenCalledWith(
      'core.workspace.foreignActivity.get',
      {},
      expect.any(Object),
    );
    mockDaemonLatched = true;
    await expect(get()).rejects.toMatchObject({
      payload: {
        kind: 'unavailable',
        code: 'core.workspace.foreignActivity.unavailable',
      },
    });
  });

  it('appears once the service answers, survives its restart, keeps updating, can be stopped, and doesn’t reconnect after a quit', async () => {
    mockRunningPipelines = ['run-1'];
    const first = fakeDaemon({
      name: 'first',
      sync: (_action, attempt) => {
        if (attempt < 3) throw new Error('daemon starting up');
        return { generation: 1, projection: activity(57) };
      },
    });
    use(first);
    await service.initialize();
    await until(() => shown.length > 0, 'the first activity');
    expect(shown).toEqual([57]);

    const target = runTarget('run-1');
    const second = fakeDaemon({
      name: 'second',
      projection: activity(2),
      sync: ({ kind }) =>
        kind === 'initialize'
          ? {
              generation: 1,
              projection: activity(1),
              savedOperations: [
                {
                  ...target,
                  context: { kind: 'organization', organizationId: 'org-1' },
                  active: true,
                  unreadToken: null,
                },
              ],
            }
          : { generation: 1, projection: activity(2) },
    });
    const instruction = jest.spyOn(second, 'instruction');
    use(second);
    first.streams[0]?.close();
    await until(() => shown.includes(2), 'activity from the new service');
    expect(instruction.mock.calls.map(([name]) => name)).toEqual([
      'core.workspace.foreignActivity.sync',
      'core.workspace.foreignActivity.sync',
    ]);
    expect(second.actions).toMatchObject([
      {
        kind: 'initialize',
        accountId: 'account',
        accountStatus: 'ok',
        context: { kind: 'personal' },
        organizationIds: ['org-1'],
        organizationProjectsAvailable: true,
      },
      {
        kind: 'reconcile',
        generation: 1,
        aliveOperations: [{ source: 'pipeline', operationId: 'run-1' }],
      },
    ]);
    second.streams[0]?.push(activity(3));
    await until(() => shown.includes(3), 'the streamed activity');
    expect(shown).toEqual([57, 1, 2, 3]);

    await service.stop({ epoch: 'epoch', target });
    expect(mockCancelledRuns).toEqual(['run-1']);

    await service.shutdown();
    second.streams[0]?.close();
    await pause(100);
    expect(second.streams).toHaveLength(1);
  });

  it('keeps reporting new work after the service reconnects while it is being set up', async () => {
    const release = Promise.withResolvers<void>();
    const daemon = fakeDaemon({
      sync: async (_action, attempt) => {
        if (attempt === 2) await release.promise;
        return { generation: 1, projection: activity(1) };
      },
    });
    use(daemon);
    await service.initialize();
    await until(() => daemon.streams.length === 1, 'the first stream');
    daemon.streams[0]?.close();
    await until(() => initializes(daemon.actions) === 2, 'the second setup');
    daemon.streams[1]?.close();
    await until(() => daemon.streams.length === 3, 'the third stream');
    release.resolve();
    await until(() => initializes(daemon.actions) === 3, 'the third setup');
    await reportsNewWorkTo(daemon);
  });

  it('sets up again when it first reached a service that was being replaced', async () => {
    const fresh = fakeDaemon({ name: 'fresh' });
    const stale = fakeDaemon({
      name: 'stale',
      sync: async () => {
        await until(() => fresh.streams.length === 1, 'the fresh stream');
        await pause(5);
        return { generation: 1, projection: activity(1) };
      },
    });
    use(stale, fresh);
    const initialized = service.initialize();
    await until(() => stale.actions.length === 1, 'the stale setup');
    use(fresh);
    await initialized;
    await until(() => initializes(fresh.actions) === 1, 'the fresh setup');
    await reportsNewWorkTo(fresh);
    expect(fresh.streams).toHaveLength(1);
  });
});
