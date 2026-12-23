import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { HookQueuePayloadStore } from '@canopy/core-runtime/node/initiated-work';
import type * as OperationsModule from '@canopy/core-runtime/node/operations';
import type * as OperationServiceModule from '@canopy/core-runtime/node/operations/service';
import type { OperationRecord } from '@canopy/protocol/canopy-core';
import type { PipelineData } from '@canopy/execution-engine/types/pipeline';
import type * as HookPipelineModule from '../lib/hook-pipeline';
import type * as PathsModule from '../lib/paths';
import type * as RecoveryModule from '../lib/hook-recovery';
import type * as CarryoverModule from '../services/foreign-activity-carryover-service';
import type * as SourcesModule from '../services/foreign-activity-sources';
import {
  createTestInitiatedWork,
  type TestInitiatedWork,
} from './helpers/initiated-work-runtime';

/**
 * Budget for every case and hook. A restart, or the first foreign activity
 * hydrate (it imports the chat state service), evaluates a large part of the
 * main-process module graph, and the case with that hydrate has passed 30 s on
 * a loaded CI shard. A case that times out keeps running into the next one and
 * restores the spies they share, so one slow case fails two.
 */
jest.setTimeout(60_000);
/**
 * How long one wait may take. It stays below the case budget, so a wait that
 * hangs fails with its label instead of the bare Jest timeout.
 */
const SETTLE_TIMEOUT_MS = 20_000;

let mockRuntime: TestInitiatedWork;
let mockActive = true;
let mockStored = true;
let mockExecutionState = false;
let mockBeforeAuthorization: (() => Promise<void>) | undefined;
const mockReservations = new Set<string>();
let mockActivePipelineHandles: Array<{
  id: string;
  cancel: () => Promise<void>;
}> = [];
let mockBeforeStart: (() => Promise<void>) | undefined;
const mockStarts: Array<{
  options: {
    executionId: string;
    inputs?: Record<string, string>;
    modelConfig?: unknown;
    worktreeId?: string;
  };
}> = [];
const mockListeners = new Set<(count: number) => void>();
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
jest.mock('@canopy/core-runtime/node/operations', () =>
  jest.requireActual<typeof OperationsModule>(
    '@canopy/core-runtime/node/operations',
  ),
);
// Keep the service's error constructors shared with the real ledger helper
// when loadPipeline isolates the concrete imports used by production.
jest.mock('@canopy/core-runtime/node/operations/service', () =>
  jest.requireActual<typeof OperationServiceModule>(
    '@canopy/core-runtime/node/operations/service',
  ),
);
jest.mock('../feature-flags', () => ({
  getFeatureFlagService: (): unknown => ({ isEnabled: (): boolean => true }),
}));
jest.mock('../lib/hook-pipeline', () => ({
  listQueuedHookPipelines: (): ReturnType<
    typeof HookPipelineModule.listQueuedHookPipelines
  > => mockPipelineQueue.listQueuedHookPipelines(),
  cancelQueuedHookPipeline: (queueId: string): Promise<boolean> =>
    mockPipelineQueue.cancelQueuedHookPipeline(queueId),
}));
jest.mock('../canopy-runtime/desktop-runtime', () => ({
  getActiveDesktopRuntime: (): unknown => ({
    initiatedWork: mockRuntime.engine,
    hookQueue: mockRuntime.hookQueue,
  }),
}));
jest.mock('../lib/hook-recovery', () => ({
  revalidateQueuedHookWork: (
    ...args: Parameters<typeof RecoveryModule.revalidateQueuedHookWork>
  ): ReturnType<typeof RecoveryModule.revalidateQueuedHookWork> =>
    mockRevalidate(...args),
}));
jest.mock('../pipelines/pipeline-handlers', () => ({
  startPipelineExecutionFromMain: async (args: {
    options: {
      executionId: string;
      inputs?: Record<string, string>;
      modelConfig?: unknown;
      worktreeId?: string;
    };
  }): Promise<{ success: true }> => {
    mockReservations.delete(args.options.executionId);
    mockStarts.push(args);
    mockActive = true;
    await mockBeforeStart?.();
    return { success: true };
  },
  validateProjectPipelineAccess: jest.fn(),
}));
jest.mock('../pipelines/pipeline-execution-registry', () => ({
  hasActivePipelineExecutions: (): boolean =>
    mockActive || mockReservations.size > 0,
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
  getActiveExecutionHandle: (
    executionId: string,
  ): { id: string; cancel: () => Promise<void> } | undefined =>
    mockActivePipelineHandles.find((handle) => handle.id === executionId),
  getActivePipelineExecutionHandles: (): Array<{
    id: string;
    cancel: () => Promise<void>;
  }> => mockActivePipelineHandles,
}));
jest.mock('../pipelines/pipeline-service', () => ({
  getStoredPipelineBySource: (): unknown =>
    mockStored
      ? { success: true, data: mockPipeline }
      : { success: false, error: 'Workflow deleted' },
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
    await mockBeforeAuthorization?.();
    return { allow: true };
  },
}));
jest.mock('../services/foreign-activity-sources', () => ({
  publishForeignPipelineQueueActivity: jest.fn(),
  subscribeForeignActivitySources: jest.fn(() => (): void => undefined),
  foreignActivitySourceSnapshot: jest.fn(() => ({
    sequence: 0,
    operations: [],
  })),
  publishForeignChatRetryActivity: jest.fn(),
  resetForeignActivitySources: jest.fn(),
}));
const mockSendToWindow = jest.fn<void, [unknown, string, { type: string }]>();
const mockSendToAllWindows = jest.fn<void, [string, unknown]>();
jest.mock('../lib/window-send', () => ({
  sendToWindow: mockSendToWindow,
  sendToAllWindows: mockSendToAllWindows,
}));
jest.mock('../lib/preferences-store', () => ({
  readPreferencesFile: (): Promise<unknown> => Promise.resolve({}),
}));

let dir: string;
let hookPipeline: typeof HookPipelineModule;
let mockPipelineQueue: typeof HookPipelineModule;
function loadPipeline(): void {
  mockListeners.clear();
  mockReservations.clear();
  jest.isolateModules(() => {
    // Fresh modules have no row source; main installs one at startup.
    jest
      .requireActual<typeof PathsModule>('../lib/paths')
      .installDesktopWorktreeRowSource();
    hookPipeline = jest.requireActual<typeof HookPipelineModule>(
      '../lib/hook-pipeline',
    );
  });
  mockPipelineQueue = hookPipeline;
}
async function runIdentity(): Promise<{
  operationId: string;
  actionIndex: number;
}> {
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
      },
    },
    owner: { kind: 'principal', id: 'local' },
    scope: { workspaceId: 'p', worktreeId: 'w' },
  });
  return { operationId: run.operation.operationId, actionIndex: 0 };
}
function launch(
  identity: {
    operationId: string;
    actionIndex: number;
  },
  signal?: AbortSignal,
): ReturnType<typeof HookPipelineModule.launchHookPipeline> {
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
    worktreeId: 'w',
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
function queueId(identity: { operationId: string }): string {
  return `queued-pipeline-${identity.operationId}-0`;
}
async function queueOperation(id: string): Promise<OperationRecord> {
  const listed = await mockRuntime.operations.list({
    kinds: ['core.initiatedWork.queuedHookPipeline'],
    limit: 50,
  });
  const found = listed.items.find((op) => op.receipt.idempotencyKey === id);
  if (!found) throw new Error('Queue operation missing');
  return found;
}
/** Waits for `check`, up to a deadline. A stall names what it waited for. */
async function until(
  check: () => boolean | Promise<boolean>,
  label = 'the hook pipeline queue',
): Promise<void> {
  const deadline = Date.now() + SETTLE_TIMEOUT_MS;
  while (!(await check())) {
    if (Date.now() > deadline)
      throw new Error(
        `Hook pipeline queue did not settle: waiting for ${label}`,
      );
    await new Promise<void>((resolve) => setTimeout(resolve, 5));
  }
}
async function restart(): Promise<void> {
  mockRuntime.operations.close();
  mockRuntime = createTestInitiatedWork(dir);
  loadPipeline();
  hookPipeline.registerHookPipelineQueueHost(() => null);
  await mockRuntime.operations.whenReconciled();
  await mockRuntime.hookQueue.sweep();
}
function clearActivity(): void {
  mockActive = false;
  for (const listener of mockListeners) listener(0);
}
beforeEach(async () => {
  mockSendToWindow.mockClear();
  dir = mkdtempSync(join(tmpdir(), 'hook-pipeline-durability-'));
  mockRuntime = createTestInitiatedWork(dir);
  mockActive = true;
  mockStored = true;
  mockExecutionState = false;
  mockBeforeStart = undefined;
  mockBeforeAuthorization = undefined;
  mockReservations.clear();
  mockStarts.length = 0;
  mockRevalidate.mockReset();
  mockRevalidate.mockResolvedValue({
    status: 'valid',
    hook: {
      hookKey: 'project:pr:create',
      triggerName: 'pr:create',
      label: 'Review',
      target: 'project',
      actions: [{ type: 'pipeline', source: 'local', id: 'review' }],
    },
    action: { type: 'pipeline', source: 'local', id: 'review' },
    cwd: '/workspace',
  });
  loadPipeline();
  await mockRuntime.operations.ready();
});
afterEach(() => {
  mockRuntime.operations.close();
  rmSync(dir, { recursive: true, force: true });
});

it('starts a queued hook pipeline after a restart with its execution id', async () => {
  const identity = await runIdentity();
  const queued = await launch(identity);
  expect(queued.status).toBe('queued');
  const accepted = await queueOperation(queueId(identity));
  const executionId = accepted.scope.executionId;
  await restart();
  clearActivity();
  await until(
    async () =>
      (await queueOperation(queueId(identity))).status === 'completed',
  );
  expect(mockStarts).toHaveLength(1);
  expect(mockStarts[0]?.options).toMatchObject({
    executionId,
    inputs: { subject: identity.operationId },
    modelConfig: { speed: 'fast', fastMode: true },
  });
  expect(await queueOperation(queueId(identity))).toMatchObject({
    status: 'completed',
    outcome: { kind: 'pipeline', executionId, result: 'started' },
  });
});

it('CAN-7153 starts a hook pipeline queued under the old name of a worktree by its UUID after a restart', async () => {
  const identity = await runIdentity();
  const queued = await launch(identity);
  expect(queued.status).toBe('queued');
  const accepted = await queueOperation(queueId(identity));
  const executionId = accepted.scope.executionId;
  const legacyUuid = '5b0d7c1e-3a2f-5e4d-9c8b-7a6f5e4d3c2b';
  const dataRoot = process.env.CANOPY_DATA_DIR;
  if (!dataRoot) throw new Error('Jest sets a private data root.');
  // Where the row source reads the list, so saved references resolve.
  const listPath = join(dataRoot, 'workspaces', 'p', 'worktrees.json');
  mkdirSync(dirname(listPath), { recursive: true });
  writeFileSync(
    listPath,
    JSON.stringify({
      version: 2,
      worktrees: [
        {
          uuid: legacyUuid,
          displayName: 'renamed',
          storageKey: 'w',
          branchName: 'feature',
          createdAt: '2026-11-05T10:00:00Z',
        },
      ],
    }),
  );
  try {
    await restart();
    clearActivity();
    await until(
      async () =>
        (await queueOperation(queueId(identity))).status === 'completed',
    );
    expect(mockStarts).toHaveLength(1);
    expect(mockStarts[0]?.options).toMatchObject({
      executionId,
      worktreeId: legacyUuid,
    });
  } finally {
    rmSync(listPath, { force: true });
  }
});

it('drains recovered hook pipelines in their accepted order before new ones', async () => {
  const first = await runIdentity();
  const second = await runIdentity();
  await launch(first);
  await launch(second);
  await restart();
  const third = await runIdentity();
  await launch(third);
  for (let index = 0; index < 3; index++) {
    clearActivity();
    await until(() => mockStarts.length === index + 1);
  }
  expect(mockStarts.map((start) => start.options.inputs?.subject)).toEqual([
    first.operationId,
    second.operationId,
    third.operationId,
  ]);
  await until(
    async () => (await queueOperation(queueId(third))).status === 'completed',
  );
});

it.each([true, false])(
  'never starts a hook pipeline twice when its execution may have started (state exists: %s)',
  async (hasState) => {
    const identity = await runIdentity();
    await launch(identity);
    mockBeforeStart = (): Promise<void> => new Promise(() => {});
    clearActivity();
    await until(() => mockStarts.length === 1);
    mockExecutionState = hasState;
    await restart();
    clearActivity();
    const operation = await queueOperation(queueId(identity));
    expect(operation).toMatchObject(
      hasState
        ? {
            status: 'completed',
            outcome: { kind: 'pipeline', result: 'started' },
          }
        : { status: 'failed', error: { code: 'core.operation.interrupted' } },
    );
    expect(mockStarts).toHaveLength(1);
  },
);

it('ends a recovered hook pipeline invalidated when its workflow can no longer be loaded', async () => {
  const identity = await runIdentity();
  await launch(identity);
  mockStored = false;
  await restart();
  clearActivity();
  expect(await queueOperation(queueId(identity))).toMatchObject({
    status: 'failed',
    error: {
      code: 'core.initiatedWork.hookQueue.invalidated',
      message:
        "This hook's workflow can no longer be loaded, so it was not run.",
    },
  });
  expect(mockStarts).toHaveLength(0);
});

it('ends a recovered hook pipeline invalidated when its hook action changed', async () => {
  const identity = await runIdentity();
  await launch(identity);
  mockRevalidate.mockResolvedValue({
    status: 'valid',
    hook: {
      hookKey: 'project:pr:create',
      triggerName: 'pr:create',
      label: 'Review',
      target: 'project',
      actions: [{ type: 'pipeline', source: 'local', id: 'review' }],
    },
    action: { type: 'pipeline', source: 'local', id: 'another-workflow' },
    cwd: '/workspace',
  });
  await restart();
  clearActivity();
  expect(await queueOperation(queueId(identity))).toMatchObject({
    status: 'failed',
    error: {
      code: 'core.initiatedWork.hookQueue.invalidated',
      message: "This hook's action changed, so the queued work was not run.",
    },
  });
  expect(mockStarts).toHaveLength(0);
});

it('refuses a stale queued cancellation once the ledger has admitted the start', async () => {
  const identity = await runIdentity();
  await launch(identity);
  const id = queueId(identity);
  const operation = await queueOperation(id);
  await mockRuntime.operations.transition(operation.operationId, 'running');
  await expect(hookPipeline.cancelQueuedHookPipeline(id)).resolves.toBe(false);
  expect((await queueOperation(id)).status).toBe('running');
  expect(
    hookPipeline.listQueuedHookPipelines().map((entry) => entry.queueId),
  ).toContain(id);
});

it('clears the payload and queue card once when the cancellation reply is lost after commit', async () => {
  const identity = await runIdentity();
  await launch(identity);
  const id = queueId(identity);
  const payload = join(dir, 'hook-queue', `${id}.json`);
  expect(existsSync(payload)).toBe(true);
  const { operations } = mockRuntime;
  const cancel = operations.cancelQueuedPipeline.bind(operations);
  jest
    .spyOn(operations, 'cancelQueuedPipeline')
    .mockImplementationOnce(async (operationId, queueId) => {
      await cancel(operationId, queueId);
      throw new Error('Connection closed before the reply');
    });
  await expect(hookPipeline.cancelQueuedHookPipeline(id)).resolves.toBe(true);
  expect((await queueOperation(id)).status).toBe('cancelled');
  expect(existsSync(payload)).toBe(false);
  expect(hookPipeline.listQueuedHookPipelines()).toEqual([]);
  await expect(hookPipeline.cancelQueuedHookPipeline(id)).resolves.toBe(false);
  expect(
    mockSendToWindow.mock.calls.filter(
      ([, , event]) => event.type === 'cancelled',
    ),
  ).toEqual([[null, expect.any(String), { type: 'cancelled', queueId: id }]]);
});

it('reconciles a late cancellation at drain without starting the workflow', async () => {
  const identity = await runIdentity();
  await launch(identity);
  const id = queueId(identity);
  const operation = await queueOperation(id);
  const payload = join(dir, 'hook-queue', `${id}.json`);
  const { operations } = mockRuntime;
  jest
    .spyOn(operations, 'cancelQueuedPipeline')
    .mockRejectedValueOnce(new Error('Timed out'));
  await expect(hookPipeline.cancelQueuedHookPipeline(id)).rejects.toThrow(
    'Timed out',
  );
  expect(existsSync(payload)).toBe(true);
  await operations.cancelQueuedPipeline(operation.operationId, id);
  clearActivity();
  await until(() => hookPipeline.listQueuedHookPipelines().length === 0);
  expect(mockStarts).toHaveLength(0);
  expect(existsSync(payload)).toBe(false);
  expect(mockSendToWindow).toHaveBeenLastCalledWith(null, expect.any(String), {
    type: 'cancelled',
    queueId: id,
  });
});

it('drains on cancellation replay after the readback and last activity drain both fail', async () => {
  const { operations, hookQueue } = mockRuntime;
  // Hold the committed event until the owner stream reconnects.
  const register = hookQueue.registerHost.bind(hookQueue);
  const replay: Array<() => void> = [];
  jest.spyOn(hookQueue, 'registerHost').mockImplementationOnce((kind, host) =>
    register(kind, {
      ...host,
      cancelled: (ref) => replay.push(() => host.cancelled?.(ref)),
    }),
  );
  hookPipeline.registerHookPipelineQueueHost(() => null);
  const first = await runIdentity();
  const next = await runIdentity();
  await launch(first);
  await launch(next);
  const id = queueId(first);
  const payload = join(dir, 'hook-queue', `${id}.json`);
  const cancel = operations.cancelQueuedPipeline.bind(operations);
  const offline = new Error('Owner disconnected');
  jest
    .spyOn(operations, 'cancelQueuedPipeline')
    .mockImplementationOnce(async (...args) => {
      await cancel(...args);
      throw offline;
    });
  jest.spyOn(operations, 'get').mockRejectedValueOnce(offline);
  await expect(hookPipeline.cancelQueuedHookPipeline(id)).rejects.toThrow(
    offline,
  );
  const transition = jest
    .spyOn(operations, 'transition')
    .mockRejectedValueOnce(offline);
  clearActivity();
  await until(
    () => transition.mock.calls.length > 0 && mockReservations.size === 0,
  );
  expect(mockStarts).toHaveLength(0);
  expect(existsSync(payload)).toBe(true);
  expect(replay).toHaveLength(1);
  replay[0]();
  replay[0]();
  await until(() => mockStarts.length === 1);
  expect(mockStarts[0].options.inputs).toEqual({ subject: next.operationId });
  expect(existsSync(payload)).toBe(false);
  expect(hookPipeline.listQueuedHookPipelines()).toEqual([]);
  expect(
    mockSendToWindow.mock.calls.filter(
      ([, , event]) => event.type === 'cancelled',
    ),
  ).toEqual([[null, expect.any(String), { type: 'cancelled', queueId: id }]]);
});

it('cleans up only once when a cancellation event precedes the reply', async () => {
  hookPipeline.registerHookPipelineQueueHost(() => null);
  const first = await runIdentity();
  await launch(first);
  const id = queueId(first);
  const remove = jest.spyOn(HookQueuePayloadStore.prototype, 'remove');
  try {
    const { operations } = mockRuntime;
    const cancel = operations.cancelQueuedPipeline.bind(operations);
    const reply = Promise.withResolvers<boolean>();
    jest
      .spyOn(operations, 'cancelQueuedPipeline')
      .mockImplementationOnce(async (...args) => {
        await cancel(...args);
        return reply.promise;
      });
    const pending = hookPipeline.cancelQueuedHookPipeline(id);
    await until(() => hookPipeline.listQueuedHookPipelines().length === 0);
    reply.resolve(true);
    await expect(pending).resolves.toBe(true);
    expect(remove).toHaveBeenCalledTimes(1);
    expect(remove).toHaveBeenCalledWith(id);
    expect(
      mockSendToWindow.mock.calls.filter(
        ([, , event]) => event.type === 'cancelled',
      ),
    ).toHaveLength(1);
  } finally {
    remove.mockRestore();
  }
});

it('keeps a cancelled hook pipeline cancelled after a restart', async () => {
  const identity = await runIdentity();
  await launch(identity);
  expect(await hookPipeline.cancelQueuedHookPipeline(queueId(identity))).toBe(
    true,
  );
  await restart();
  expect(await launch(identity)).toMatchObject({
    status: 'ended',
    queueId: queueId(identity),
  });
  clearActivity();
  expect((await queueOperation(queueId(identity))).status).toBe('cancelled');
  expect(mockStarts).toHaveLength(0);
});

it.each(['authorization', 'transition'])(
  'refuses core cancellation while a queued hook pipeline is starting (%s)',
  async (stage) => {
    hookPipeline.registerHookPipelineQueueHost(() => null);
    const identity = await runIdentity();
    await launch(identity);
    let releaseAuthorization: () => void = () => {};
    let entered = false;
    const wait = (): Promise<void> =>
      new Promise((resolve) => {
        entered = true;
        releaseAuthorization = resolve;
      });
    if (stage === 'authorization') mockBeforeAuthorization = wait;
    else {
      const markStarting = mockRuntime.hookQueue.markStarting.bind(
        mockRuntime.hookQueue,
      );
      jest
        .spyOn(mockRuntime.hookQueue, 'markStarting')
        .mockImplementation(async (id) => {
          await wait();
          return markStarting(id);
        });
    }
    clearActivity();
    await until(() => entered);
    const operation = await queueOperation(queueId(identity));
    try {
      expect(
        await hookPipeline.cancelQueuedHookPipeline(queueId(identity)),
      ).toBe(false);
      await expect(
        mockRuntime.operations.cancel(operation.operationId, {
          requestedBy: 'portal-client',
          reason: 'stop',
        }),
      ).rejects.toThrow('This workflow already started; stop the run itself.');
    } finally {
      releaseAuthorization();
    }
    await until(() => mockStarts.length === 1);
    await until(
      async () =>
        (await queueOperation(queueId(identity))).status === 'completed',
    );
    expect((await queueOperation(queueId(identity))).cancellation).toBeNull();
  },
);

it('does not redrain immediately when a queued workflow running transition fails', async () => {
  const identity = await runIdentity();
  await launch(identity);
  let attempts = 0;
  const mark = jest
    .spyOn(mockRuntime.hookQueue, 'markStarting')
    .mockImplementation(() => {
      attempts++;
      return attempts < 4
        ? Promise.reject(new Error('Ledger unavailable'))
        : new Promise(() => {});
    });
  clearActivity();
  await until(() => attempts > 0);
  await new Promise<void>((resolve) => setImmediate(resolve));
  const observedAttempts = attempts;
  mark.mockRestore();
  expect(observedAttempts).toBe(1);
  expect((await queueOperation(queueId(identity))).status).toBe('queued');
  hookPipeline.hookPipelineTestExports.scheduleDrain();
  await until(() => mockStarts.length === 1);
  await until(
    async () =>
      (await queueOperation(queueId(identity))).status === 'completed',
  );
});

it('keeps live and recovered hook pipelines in the same order when admissions overlap', async () => {
  const first = await runIdentity();
  const second = await runIdentity();
  const enqueue = mockRuntime.hookQueue.enqueue.bind(mockRuntime.hookQueue);
  let releaseFirst: () => void = () => {};
  const held = new Promise<void>((resolve) => {
    releaseFirst = resolve;
  });
  let firstEntered = false;
  const admission = jest
    .spyOn(mockRuntime.hookQueue, 'enqueue')
    .mockImplementation(async (request) => {
      if (request.queueId === queueId(first)) {
        firstEntered = true;
        await held;
      }
      return enqueue(request);
    });
  const firstLaunch = launch(first);
  await until(() => firstEntered);
  const secondLaunch = launch(second);
  try {
    await Promise.race([
      secondLaunch,
      new Promise<void>((resolve) => setTimeout(resolve, 500)),
    ]);
  } finally {
    releaseFirst();
  }
  await Promise.all([firstLaunch, secondLaunch]);
  admission.mockRestore();
  const before = hookPipeline
    .listQueuedHookPipelines()
    .map((entry) => entry.queueId);
  expect(before).toEqual([queueId(first), queueId(second)]);
  await restart();
  expect(
    hookPipeline.listQueuedHookPipelines().map((entry) => entry.queueId),
  ).toEqual(before);
  for (let index = 0; index < 2; index++) {
    clearActivity();
    await until(() => mockStarts.length === index + 1);
  }
  expect(mockStarts.map((start) => start.options.inputs?.subject)).toEqual([
    first.operationId,
    second.operationId,
  ]);
  await until(
    async () => (await queueOperation(queueId(second))).status === 'completed',
  );
});

it('reports a busy foreign stop when a queued hook workflow is reserved for startup', async () => {
  const { ForeignActivityCarryoverService, FOREIGN_ACTIVITY_BUSY_ERROR } =
    jest.requireActual<typeof CarryoverModule>(
      '../services/foreign-activity-carryover-service',
    );
  const identity = await runIdentity();
  await launch(identity);
  const operation = await queueOperation(queueId(identity));
  const executionId = operation.scope.executionId;
  if (!executionId) throw new Error('Execution identity missing');
  const target = {
    source: 'pipeline' as const,
    operationId: executionId,
    workspaceId: 'p',
    worktreeId: 'w',
    resultToken: null,
  };
  const service = new ForeignActivityCarryoverService();
  const getProjection = jest.spyOn(service, 'getProjection').mockResolvedValue({
    epoch: 'epoch',
    sequence: 1,
    groups: [
      {
        context: { kind: 'personal' },
        workspaces: [
          {
            workspaceId: target.workspaceId,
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
  });
  let release: () => void = () => {};
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  let entered = false;
  const markStarting = mockRuntime.hookQueue.markStarting.bind(
    mockRuntime.hookQueue,
  );
  jest
    .spyOn(mockRuntime.hookQueue, 'markStarting')
    .mockImplementation(async (id) => {
      entered = true;
      await held;
      return markStarting(id);
    });
  clearActivity();
  await until(() => entered);
  try {
    await expect(service.stop({ epoch: 'epoch', target })).rejects.toThrow(
      FOREIGN_ACTIVITY_BUSY_ERROR,
    );
  } finally {
    release();
    service.dispose();
    getProjection.mockRestore();
  }
  await until(
    async () =>
      (await queueOperation(queueId(identity))).status === 'completed',
  );
});

it('ends a throwing queued workflow start as failed and runs the next entry', async () => {
  const first = await runIdentity();
  const second = await runIdentity();
  await launch(first);
  await launch(second);
  let failedAuthorization = false;
  mockBeforeAuthorization = (): Promise<void> => {
    mockBeforeAuthorization = undefined;
    failedAuthorization = true;
    return Promise.reject(new Error('Authorization unavailable'));
  };
  clearActivity();
  await until(() => failedAuthorization);
  await new Promise<void>((resolve) => setImmediate(resolve));
  expect(await queueOperation(queueId(first))).toMatchObject({
    status: 'failed',
    error: { code: 'core.initiatedWork.hookQueue.startFailed' },
  });
  await until(() => mockStarts.length === 1);
  expect(mockStarts[0]?.options.inputs?.subject).toBe(second.operationId);
  expect(mockReservations.size).toBe(0);
  await until(
    async () => (await queueOperation(queueId(second))).status === 'completed',
  );
});

it('CAN-9913 H3a: a hook run stopped while its workflow is authorized starts nothing', async () => {
  clearActivity();
  const stop = new AbortController();
  mockBeforeAuthorization = (): Promise<void> => {
    stop.abort();
    return Promise.resolve();
  };
  await expect(launch(await runIdentity(), stop.signal)).rejects.toThrow(
    'Hook run cancelled.',
  );
  expect(mockStarts).toHaveLength(0);
  expect(mockReservations.size).toBe(0);
  // Stopped before it was prepared: nothing is reserved either.
  await expect(launch(await runIdentity(), stop.signal)).rejects.toThrow();
  expect(mockStarts).toHaveLength(0);
});

it('CAN-9912 L6: routes foreign-activity:get and foreign-activity:changed through core.workspace.foreignActivity.{get,sync,events} and fails closed when latched', async () => {
  const { IPC_CHANNELS } = await import('@canopy/desktop-shared/types');
  const daemonAccess = await import('../canopy-runtime/electron-daemon-access');
  const daemonHealth = await import('../canopy-runtime/electron-daemon-health');
  const ipcRegister = await import('../ipc/register');
  const pathsModule = await import('../lib/paths');
  const routeModule =
    await import('../canopy-runtime/daemon-foreign-activity-route');
  const { registerForeignActivityHandlers } =
    await import('../ipc/foreign-activity');

  const sampleProjection = {
    epoch: 'epoch-daemon-1',
    sequence: 3,
    groups: [
      {
        context: { kind: 'organization' as const, organizationId: 'org-1' },
        workspaces: [
          {
            workspaceId: 'ws-1',
            name: 'Daemon Project',
            running: 1,
            unread: 0,
            interrupted: false,
            latestTarget: {
              source: 'pipeline' as const,
              operationId: 'run-1',
              workspaceId: 'ws-1',
              worktreeId: 'wt-1',
              resultToken: null,
            },
            stopTargets: [
              {
                source: 'pipeline' as const,
                operationId: 'run-1',
                workspaceId: 'ws-1',
                worktreeId: 'wt-1',
                resultToken: null,
              },
            ],
          },
        ],
      },
    ],
  };

  const query = jest.fn().mockResolvedValue(sampleProjection);
  const instruction = jest.fn().mockResolvedValue({
    generation: 1,
    projection: sampleProjection,
  });
  const openStream = jest.fn().mockResolvedValue({
    frames: (async function* (): AsyncGenerator<{
      kind: 'item';
      item: typeof sampleProjection;
    }> {
      await Promise.resolve();
      yield { kind: 'item' as const, item: sampleProjection };
    })(),
    close: jest.fn(),
  });
  const fakeClient = {
    manifest: { has: (): boolean => true },
    query,
    instruction,
    openStream,
  };

  const handlers = new Map<string, (...args: unknown[]) => unknown>();
  const registerSpy = jest
    .spyOn(ipcRegister, 'registerIpcHandler')
    .mockImplementation(((
      channel: string,
      handler: (...args: unknown[]) => unknown,
    ) => {
      handlers.set(channel, handler);
    }) as typeof ipcRegister.registerIpcHandler);
  const filesCtxSpy = jest
    .spyOn(daemonAccess, 'getElectronDaemonFilesContext')
    .mockResolvedValue({
      canonicalDataRoot: pathsModule.getDataDir(),
      authorityId: 'auth-test',
    });
  const connSpy = jest
    .spyOn(daemonAccess, 'getElectronDaemonConnections')
    .mockReturnValue({
      get: jest.fn().mockResolvedValue({ client: fakeClient }),
    } as unknown as ReturnType<
      typeof daemonAccess.getElectronDaemonConnections
    >);
  const healthSpy = jest
    .spyOn(daemonHealth, 'getElectronDaemonHealth')
    .mockReturnValue({
      isLatched: () => false,
    } as ReturnType<typeof daemonHealth.getElectronDaemonHealth>);

  try {
    registerForeignActivityHandlers();
    const getHandler = handlers.get(IPC_CHANNELS.foreignActivityGet);
    expect(getHandler).toBeDefined();
    expect(IPC_CHANNELS.foreignActivityGet).toBe('foreign-activity:get');
    expect(IPC_CHANNELS.foreignActivityChanged).toBe(
      'foreign-activity:changed',
    );

    const answer = await getHandler?.();
    expect(answer).toEqual(sampleProjection);
    expect(query).toHaveBeenCalledWith(
      'core.workspace.foreignActivity.get',
      {},
      expect.any(Object),
    );

    const syncAction = {
      kind: 'sourceUpdate' as const,
      organizationProjectsAvailable: true,
      organizationIds: ['org-1'],
      event: {
        sequence: 1,
        operation: {
          source: 'pipeline' as const,
          operationId: 'run-1',
          workspaceId: 'ws-1',
          worktreeId: 'wt-1',
          active: true,
          resultToken: null,
          unreadToken: null,
        },
      },
    };
    const syncAnswer =
      await routeModule.syncForeignActivityInDaemon(syncAction);
    expect(syncAnswer.projection).toEqual(sampleProjection);
    expect(instruction).toHaveBeenCalledWith(
      'core.workspace.foreignActivity.sync',
      { action: syncAction },
      expect.any(Object),
    );

    const seen: unknown[] = [];
    const stopEvents = routeModule.subscribeForeignActivityEventsInDaemon(
      (projection) => {
        seen.push(projection);
      },
    );
    await until(() => seen.length > 0, 'a foreign activity event');
    stopEvents();
    expect(openStream).toHaveBeenCalledWith(
      'core.workspace.foreignActivity.events',
      {},
      expect.any(Object),
    );
    expect(seen[0]).toEqual(sampleProjection);

    // Latched daemon fails closed with no in-process ledger fallback.
    healthSpy.mockReturnValue({
      isLatched: () => true,
    } as ReturnType<typeof daemonHealth.getElectronDaemonHealth>);
    await expect(getHandler?.()).rejects.toMatchObject({
      payload: {
        kind: 'unavailable',
        code: 'core.workspace.foreignActivity.unavailable',
      },
    });
  } finally {
    registerSpy.mockRestore();
    filesCtxSpy.mockRestore();
    connSpy.mockRestore();
    healthSpy.mockRestore();
  }
});

it('CAN-9912 L6: re-initializes foreign activity on daemon restart, broadcasts reset sequence projections, and supports stop()', async () => {
  const { ForeignActivityCarryoverService } = jest.requireActual<
    typeof CarryoverModule
  >('../services/foreign-activity-carryover-service');
  const daemonAccess = await import('../canopy-runtime/electron-daemon-access');
  const daemonHealth = await import('../canopy-runtime/electron-daemon-health');
  const pathsModule = await import('../lib/paths');
  const cloudAccount = await import('../lib/canopy-cloud-account-store');
  const workspaceContext = await import('../lib/workspace-context-service');
  const hostedFeatures = await import('../local-only/hosted-features');
  const retryService = await import('../lib/transient-error-retry-service');

  interface FakeFrame {
    readonly kind: 'item';
    readonly item: {
      readonly epoch: string;
      readonly sequence: number;
      readonly groups: Array<{
        readonly context:
          | { readonly kind: 'personal' }
          | { readonly kind: 'organization'; readonly organizationId: string };
        readonly workspaces: Array<{
          readonly workspaceId: string;
          readonly name: string;
          readonly running: number;
          readonly unread: number;
          readonly interrupted: boolean;
          readonly latestTarget: {
            readonly source: 'pipeline';
            readonly operationId: string;
            readonly workspaceId: string;
            readonly worktreeId: string;
            readonly resultToken: null;
          };
          readonly stopTargets: Array<{
            readonly source: 'pipeline';
            readonly operationId: string;
            readonly workspaceId: string;
            readonly worktreeId: string;
            readonly resultToken: null;
          }>;
        }>;
      }>;
    };
  }

  function createFakeStream(): {
    stream: { frames: AsyncGenerator<FakeFrame>; close: () => void };
    push: (item: FakeFrame['item']) => void;
    end: () => void;
  } {
    const queued: FakeFrame[] = [];
    let ended = false;
    let notify: (() => void) | null = null;
    const wake = (): void => {
      const fn = notify;
      notify = null;
      fn?.();
    };
    const end = (): void => {
      ended = true;
      wake();
    };
    const frames = (async function* (): AsyncGenerator<FakeFrame> {
      while (true) {
        if (queued.length > 0) {
          const next = queued.shift();
          if (next) yield next;
          continue;
        }
        if (ended) return;
        await new Promise<void>((resolve) => {
          notify = resolve;
        });
      }
    })();
    return {
      stream: { frames, close: end },
      push: (item: FakeFrame['item']): void => {
        queued.push({ kind: 'item', item });
        wake();
      },
      end,
    };
  }

  const restartedTarget = {
    source: 'pipeline' as const,
    operationId: 'run-restarted',
    workspaceId: 'ws-1',
    worktreeId: 'wt-1',
    resultToken: null,
  };
  const restartedGroup = {
    context: { kind: 'organization' as const, organizationId: 'org-1' },
    workspaces: [
      {
        workspaceId: 'ws-1',
        name: 'Restarted Project',
        running: 1,
        unread: 0,
        interrupted: false,
        latestTarget: restartedTarget,
        stopTargets: [restartedTarget],
      },
    ],
  };

  const stream1 = createFakeStream();
  const stream2 = createFakeStream();
  const instruction1 = jest.fn().mockResolvedValue({
    generation: 1,
    projection: { epoch: 'epoch-shared', sequence: 57, groups: [] },
  });
  const openStream1 = jest.fn().mockResolvedValue(stream1.stream);
  const fakeClient1 = {
    identity: { runtimeId: 'rt-1', daemonEpoch: 'daemon-epoch-1' },
    manifest: { has: (): boolean => true },
    query: jest.fn().mockResolvedValue({
      epoch: 'epoch-shared',
      sequence: 57,
      groups: [],
    }),
    instruction: instruction1,
    openStream: openStream1,
  };

  const instruction2 = jest
    .fn<Promise<unknown>, [string, { action: { kind: string } }, unknown]>()
    .mockImplementation((_op, params) => {
      const action = params.action;
      if (action.kind === 'initialize') {
        return Promise.resolve({
          generation: 1,
          projection: {
            epoch: 'epoch-shared',
            sequence: 1,
            groups: [restartedGroup],
          },
          savedOperations: [
            {
              source: 'pipeline' as const,
              operationId: 'run-restarted',
              workspaceId: 'ws-1',
              worktreeId: 'wt-1',
              context: {
                kind: 'organization' as const,
                organizationId: 'org-1',
              },
              active: true,
              resultToken: null,
              unreadToken: null,
            },
          ],
        });
      }
      return Promise.resolve({
        generation: 1,
        projection: {
          epoch: 'epoch-shared',
          sequence: 2,
          groups: [restartedGroup],
        },
      });
    });
  const openStream2 = jest.fn().mockResolvedValue(stream2.stream);
  const query2 = jest.fn().mockResolvedValue({
    epoch: 'epoch-shared',
    sequence: 2,
    groups: [restartedGroup],
  });
  const fakeClient2 = {
    identity: { runtimeId: 'rt-2', daemonEpoch: 'daemon-epoch-2' },
    manifest: { has: (): boolean => true },
    query: query2,
    instruction: instruction2,
    openStream: openStream2,
  };

  let activeClient: typeof fakeClient1 | typeof fakeClient2 = fakeClient1;
  const cancelPipeline = jest.fn<Promise<void>, []>().mockResolvedValue();
  mockActivePipelineHandles = [{ id: 'run-restarted', cancel: cancelPipeline }];

  const filesCtxSpy = jest
    .spyOn(daemonAccess, 'getElectronDaemonFilesContext')
    .mockResolvedValue({
      canonicalDataRoot: pathsModule.getDataDir(),
      authorityId: 'auth-test',
    });
  const connSpy = jest
    .spyOn(daemonAccess, 'getElectronDaemonConnections')
    .mockReturnValue({
      get: jest.fn(() => Promise.resolve({ client: activeClient })),
    } as unknown as ReturnType<
      typeof daemonAccess.getElectronDaemonConnections
    >);
  const healthSpy = jest
    .spyOn(daemonHealth, 'getElectronDaemonHealth')
    .mockReturnValue({
      isLatched: () => false,
    } as ReturnType<typeof daemonHealth.getElectronDaemonHealth>);
  const accountSpy = jest
    .spyOn(cloudAccount, 'readCanopyCloudAccountWithStatus')
    .mockResolvedValue({
      status: 'ok',
      entry: { account: { id: 'acct-restart' } },
    } as Awaited<
      ReturnType<typeof cloudAccount.readCanopyCloudAccountWithStatus>
    >);
  const accountSubSpy = jest
    .spyOn(cloudAccount, 'subscribeCanopyCloudAccountChanges')
    .mockReturnValue(() => undefined);
  const contextSpy = jest
    .spyOn(workspaceContext, 'getWorkspaceContextService')
    .mockReturnValue({
      getState: () => ({
        context: { kind: 'personal' as const },
        organizations: [{ id: 'org-1' }],
        reason: 'bootstrap' as const,
      }),
      subscribe: (): (() => void) => (): void => undefined,
    } as unknown as ReturnType<
      typeof workspaceContext.getWorkspaceContextService
    >);
  const orgFlagSpy = jest
    .spyOn(hostedFeatures, 'organizationProjectsAvailable')
    .mockReturnValue(true);
  const retrySubSpy = jest
    .spyOn(retryService, 'subscribeTransientRetryActivity')
    .mockReturnValue((): void => undefined);

  const service = new ForeignActivityCarryoverService({
    initRetryInitialDelayMs: 10,
    initRetryMaxDelayMs: 40,
    streamReconnectInitialBackoffMs: 10,
    streamReconnectMaxBackoffMs: 40,
  });
  const broadcast: Array<{ epoch: string; sequence: number }> = [];
  const unsubscribe = service.subscribe((projection) => {
    broadcast.push({
      epoch: projection.epoch,
      sequence: projection.sequence,
    });
  });

  try {
    await service.initialize();
    await until(
      () => openStream1.mock.calls.length === 1,
      'the first event stream',
    );
    expect(broadcast).toEqual([{ epoch: 'epoch-shared', sequence: 57 }]);

    // Simulate daemon restart: switch to fresh daemon 2 and end stream 1.
    activeClient = fakeClient2;
    stream1.end();

    await until(
      () =>
        openStream2.mock.calls.length === 1 &&
        instruction2.mock.calls.length >= 2 &&
        broadcast.some((entry) => entry.sequence === 2),
      'the restarted daemon to initialize and reconcile',
    );

    expect(instruction2.mock.calls[0]?.[0]).toBe(
      'core.workspace.foreignActivity.sync',
    );
    expect(instruction2.mock.calls[0]?.[1]).toMatchObject({
      action: {
        kind: 'initialize',
        accountId: 'acct-restart',
        accountStatus: 'ok',
        organizationProjectsAvailable: true,
        context: { kind: 'personal' },
        organizationIds: ['org-1'],
      },
    });
    expect(instruction2.mock.calls[1]?.[0]).toBe(
      'core.workspace.foreignActivity.sync',
    );
    expect(instruction2.mock.calls[1]?.[1]).toMatchObject({
      action: {
        kind: 'reconcile',
        generation: 1,
        aliveOperations: [
          {
            source: 'pipeline',
            operationId: 'run-restarted',
          },
        ],
      },
    });

    // Even with the same epoch and reset sequence (1, 2 <= 57), renderer got them.
    expect(broadcast).toEqual([
      { epoch: 'epoch-shared', sequence: 57 },
      { epoch: 'epoch-shared', sequence: 1 },
      { epoch: 'epoch-shared', sequence: 2 },
    ]);

    // Subsequent streamed projection from daemon 2 is also broadcast.
    stream2.push({
      epoch: 'epoch-shared',
      sequence: 3,
      groups: [restartedGroup],
    });
    await until(
      () => broadcast.some((entry) => entry.sequence === 3),
      'the streamed projection',
    );

    // stop() works against daemon 2's active projection.
    await service.stop({ epoch: 'epoch-shared', target: restartedTarget });
    expect(query2).toHaveBeenCalledWith(
      'core.workspace.foreignActivity.get',
      {},
      expect.any(Object),
    );
    expect(cancelPipeline).toHaveBeenCalledTimes(1);
  } finally {
    unsubscribe();
    stream1.end();
    stream2.end();
    service.dispose();
    mockActivePipelineHandles = [];
    filesCtxSpy.mockRestore();
    connSpy.mockRestore();
    healthSpy.mockRestore();
    accountSpy.mockRestore();
    accountSubSpy.mockRestore();
    contextSpy.mockRestore();
    orgFlagSpy.mockRestore();
    retrySubSpy.mockRestore();
  }
});

it('CAN-9912 L6: retries failed first initialize with bounded backoff until daemon recovers', async () => {
  const { ForeignActivityCarryoverService } = jest.requireActual<
    typeof CarryoverModule
  >('../services/foreign-activity-carryover-service');
  const daemonAccess = await import('../canopy-runtime/electron-daemon-access');
  const daemonHealth = await import('../canopy-runtime/electron-daemon-health');
  const pathsModule = await import('../lib/paths');
  const cloudAccount = await import('../lib/canopy-cloud-account-store');
  const workspaceContext = await import('../lib/workspace-context-service');
  const hostedFeatures = await import('../local-only/hosted-features');
  const retryService = await import('../lib/transient-error-retry-service');

  let initAttempts = 0;
  const instruction = jest.fn().mockImplementation(() => {
    initAttempts += 1;
    if (initAttempts < 3) {
      return Promise.reject(new Error('daemon starting up'));
    }
    return Promise.resolve({
      generation: 1,
      projection: {
        epoch: 'epoch-recovered',
        sequence: 1,
        groups: [],
      },
    });
  });
  const fakeClient = {
    identity: { runtimeId: 'rt-retry', daemonEpoch: 'daemon-epoch-retry' },
    manifest: { has: (): boolean => true },
    query: jest.fn(),
    instruction,
    // Keep stream failing so recovery relies on initialize's bounded backoff.
    openStream: jest.fn().mockRejectedValue(new Error('stream unavailable')),
  };

  const filesCtxSpy = jest
    .spyOn(daemonAccess, 'getElectronDaemonFilesContext')
    .mockResolvedValue({
      canonicalDataRoot: pathsModule.getDataDir(),
      authorityId: 'auth-test',
    });
  const connSpy = jest
    .spyOn(daemonAccess, 'getElectronDaemonConnections')
    .mockReturnValue({
      get: jest.fn().mockResolvedValue({ client: fakeClient }),
    } as unknown as ReturnType<
      typeof daemonAccess.getElectronDaemonConnections
    >);
  const healthSpy = jest
    .spyOn(daemonHealth, 'getElectronDaemonHealth')
    .mockReturnValue({
      isLatched: () => false,
    } as ReturnType<typeof daemonHealth.getElectronDaemonHealth>);
  const accountSpy = jest
    .spyOn(cloudAccount, 'readCanopyCloudAccountWithStatus')
    .mockResolvedValue({
      status: 'ok',
      entry: { account: { id: 'acct-retry' } },
    } as Awaited<
      ReturnType<typeof cloudAccount.readCanopyCloudAccountWithStatus>
    >);
  const accountSubSpy = jest
    .spyOn(cloudAccount, 'subscribeCanopyCloudAccountChanges')
    .mockReturnValue(() => undefined);
  const contextSpy = jest
    .spyOn(workspaceContext, 'getWorkspaceContextService')
    .mockReturnValue({
      getState: () => ({
        context: { kind: 'personal' as const },
        organizations: [{ id: 'org-1' }],
        reason: 'bootstrap' as const,
      }),
      subscribe: (): (() => void) => (): void => undefined,
    } as unknown as ReturnType<
      typeof workspaceContext.getWorkspaceContextService
    >);
  const orgFlagSpy = jest
    .spyOn(hostedFeatures, 'organizationProjectsAvailable')
    .mockReturnValue(true);
  const retrySubSpy = jest
    .spyOn(retryService, 'subscribeTransientRetryActivity')
    .mockReturnValue((): void => undefined);

  const service = new ForeignActivityCarryoverService({
    initRetryInitialDelayMs: 10,
    initRetryMaxDelayMs: 40,
    streamReconnectInitialBackoffMs: 5_000,
    streamReconnectMaxBackoffMs: 5_000,
  });
  const broadcast: Array<{ epoch: string; sequence: number }> = [];
  const unsubscribe = service.subscribe((projection) => {
    broadcast.push({
      epoch: projection.epoch,
      sequence: projection.sequence,
    });
  });

  try {
    await service.initialize();
    // First attempt failed; startup did not throw or block.
    expect(initAttempts).toBe(1);
    expect(broadcast).toEqual([]);

    await until(
      () => broadcast.length > 0,
      'the retried initialize to broadcast',
    );
    expect(initAttempts).toBe(3);
    expect(broadcast).toEqual([{ epoch: 'epoch-recovered', sequence: 1 }]);
  } finally {
    unsubscribe();
    service.dispose();
    filesCtxSpy.mockRestore();
    connSpy.mockRestore();
    healthSpy.mockRestore();
    accountSpy.mockRestore();
    accountSubSpy.mockRestore();
    contextSpy.mockRestore();
    orgFlagSpy.mockRestore();
    retrySubSpy.mockRestore();
  }
});

interface ForeignActivityHarnessClient {
  readonly identity: {
    readonly runtimeId: string;
    readonly daemonEpoch: string;
  };
  readonly manifest: { readonly has: () => boolean };
  readonly query: jest.Mock;
  readonly instruction: jest.Mock<
    Promise<unknown>,
    [string, { action: { kind: string } }, unknown]
  >;
  readonly openStream: jest.Mock;
}

interface ForeignActivityHarnessStream {
  readonly stream: {
    frames: AsyncGenerator<never>;
    close: () => void;
  };
  readonly end: () => void;
}

function createIdleForeignActivityStream(): ForeignActivityHarnessStream {
  let ended = false;
  let notify: (() => void) | null = null;
  const end = (): void => {
    ended = true;
    const fn = notify;
    notify = null;
    fn?.();
  };
  const frames = (async function* (): AsyncGenerator<never> {
    // An idle session: it never yields a frame and ends only when closed.
    yield* [];
    while (!ended) {
      await new Promise<void>((resolve) => {
        notify = resolve;
      });
    }
  })();
  return { stream: { frames, close: end }, end };
}

type ForeignActivitySourceListener = Parameters<
  typeof SourcesModule.subscribeForeignActivitySources
>[0];

async function withForeignActivityHarness(
  clients: {
    readonly sync: () => ForeignActivityHarnessClient;
    readonly events: () => ForeignActivityHarnessClient;
  },
  body: (harness: {
    readonly service: CarryoverModule.ForeignActivityCarryoverService;
    readonly sourceListener: () => ForeignActivitySourceListener | null;
  }) => Promise<void>,
): Promise<void> {
  const { ForeignActivityCarryoverService } = jest.requireActual<
    typeof CarryoverModule
  >('../services/foreign-activity-carryover-service');
  const daemonAccess = await import('../canopy-runtime/electron-daemon-access');
  const daemonHealth = await import('../canopy-runtime/electron-daemon-health');
  const pathsModule = await import('../lib/paths');
  const cloudAccount = await import('../lib/canopy-cloud-account-store');
  const workspaceContext = await import('../lib/workspace-context-service');
  const hostedFeatures = await import('../local-only/hosted-features');
  const retryService = await import('../lib/transient-error-retry-service');
  const sources = await import('../services/foreign-activity-sources');

  let sourceListener: ForeignActivitySourceListener | null = null;
  jest
    .mocked(sources.subscribeForeignActivitySources)
    .mockImplementationOnce((listener) => {
      sourceListener = listener;
      return (): void => undefined;
    });
  const filesCtxSpy = jest
    .spyOn(daemonAccess, 'getElectronDaemonFilesContext')
    .mockResolvedValue({
      canonicalDataRoot: pathsModule.getDataDir(),
      authorityId: 'auth-test',
    });
  const connSpy = jest
    .spyOn(daemonAccess, 'getElectronDaemonConnections')
    .mockReturnValue({
      get: jest.fn((caller: { clientInstanceId: string }) =>
        Promise.resolve({
          client:
            caller.clientInstanceId === 'electron-main:foreign-activity-events'
              ? clients.events()
              : clients.sync(),
        }),
      ),
    } as unknown as ReturnType<
      typeof daemonAccess.getElectronDaemonConnections
    >);
  const healthSpy = jest
    .spyOn(daemonHealth, 'getElectronDaemonHealth')
    .mockReturnValue({
      isLatched: () => false,
    } as ReturnType<typeof daemonHealth.getElectronDaemonHealth>);
  const accountSpy = jest
    .spyOn(cloudAccount, 'readCanopyCloudAccountWithStatus')
    .mockResolvedValue({
      status: 'ok',
      entry: { account: { id: 'acct-reinit' } },
    } as Awaited<
      ReturnType<typeof cloudAccount.readCanopyCloudAccountWithStatus>
    >);
  const accountSubSpy = jest
    .spyOn(cloudAccount, 'subscribeCanopyCloudAccountChanges')
    .mockReturnValue(() => undefined);
  const contextSpy = jest
    .spyOn(workspaceContext, 'getWorkspaceContextService')
    .mockReturnValue({
      getState: () => ({
        context: { kind: 'personal' as const },
        organizations: [{ id: 'org-1' }],
        reason: 'bootstrap' as const,
      }),
      subscribe: (): (() => void) => (): void => undefined,
    } as unknown as ReturnType<
      typeof workspaceContext.getWorkspaceContextService
    >);
  const orgFlagSpy = jest
    .spyOn(hostedFeatures, 'organizationProjectsAvailable')
    .mockReturnValue(true);
  const retrySubSpy = jest
    .spyOn(retryService, 'subscribeTransientRetryActivity')
    .mockReturnValue((): void => undefined);

  const service = new ForeignActivityCarryoverService({
    initRetryInitialDelayMs: 10,
    initRetryMaxDelayMs: 40,
    streamReconnectInitialBackoffMs: 10,
    streamReconnectMaxBackoffMs: 40,
  });
  try {
    await body({ service, sourceListener: () => sourceListener });
  } finally {
    service.dispose();
    filesCtxSpy.mockRestore();
    connSpy.mockRestore();
    healthSpy.mockRestore();
    accountSpy.mockRestore();
    accountSubSpy.mockRestore();
    contextSpy.mockRestore();
    orgFlagSpy.mockRestore();
    retrySubSpy.mockRestore();
  }
}

const foreignActivitySourceEvent = {
  sequence: 1,
  operation: {
    source: 'pipeline' as const,
    operationId: 'run-after-reinit',
    workspaceId: 'ws-1',
    worktreeId: 'wt-1',
    active: true,
    resultToken: null,
    unreadToken: null,
  },
};

function foreignActivitySyncKinds(
  client: ForeignActivityHarnessClient,
): string[] {
  return client.instruction.mock.calls.map((call) => call[1].action.kind);
}

it('CAN-9912 L6: re-initializes foreign activity when a session reopens while the restart initialize is in flight', async () => {
  const streams: ForeignActivityHarnessStream[] = [];
  let releaseHeldInitialize: (() => void) | null = null;
  let initializeCalls = 0;
  const client: ForeignActivityHarnessClient = {
    identity: { runtimeId: 'rt-reinit', daemonEpoch: 'daemon-epoch-reinit' },
    manifest: { has: (): boolean => true },
    query: jest.fn(),
    instruction: jest.fn<
      Promise<unknown>,
      Parameters<ForeignActivityHarnessClient['instruction']>
    >((_op, params) => {
      const reply = {
        generation: 1,
        projection: { epoch: 'epoch-reinit', sequence: 1, groups: [] },
      };
      if (params.action.kind !== 'initialize') return Promise.resolve(reply);
      initializeCalls += 1;
      // Hold the restart initialize so another session opens while it runs.
      if (initializeCalls !== 2) return Promise.resolve(reply);
      return new Promise((resolve) => {
        releaseHeldInitialize = (): void => resolve(reply);
      });
    }),
    openStream: jest.fn(() => {
      const next = createIdleForeignActivityStream();
      streams.push(next);
      return Promise.resolve(next.stream);
    }),
  };

  await withForeignActivityHarness(
    { sync: () => client, events: () => client },
    async ({ service, sourceListener }) => {
      try {
        await service.initialize();
        await until(
          () => client.openStream.mock.calls.length === 1,
          'the first event stream',
        );
        expect(initializeCalls).toBe(1);

        // Daemon session reopens: the restart initialize is held in flight.
        streams[0]?.end();
        await until(
          () => initializeCalls === 2 && releaseHeldInitialize !== null,
          'the restart initialize',
        );

        // A second session opens before that initialize answers.
        streams[1]?.end();
        await until(
          () => client.openStream.mock.calls.length === 3,
          'the third event stream',
        );
        releaseHeldInitialize?.();

        // The superseded attempt must hand off to exactly one new initialize.
        await until(() => initializeCalls === 3, 'the handed-off initialize');

        const listener = sourceListener();
        expect(listener).not.toBeNull();
        listener?.(foreignActivitySourceEvent);
        await until(
          () => foreignActivitySyncKinds(client).includes('sourceUpdate'),
          'the source update',
        );
        const update = client.instruction.mock.calls.find(
          (call) => call[1].action.kind === 'sourceUpdate',
        );
        expect(update?.[0]).toBe('core.workspace.foreignActivity.sync');
        expect(update?.[1]).toMatchObject({
          action: { kind: 'sourceUpdate', event: foreignActivitySourceEvent },
        });
        expect(initializeCalls).toBe(3);
      } finally {
        for (const stream of streams) stream.end();
      }
    },
  );
});

it('CAN-9912 L6: retries foreign activity initialize when the stream and sync reach different daemon instances', async () => {
  const stream = createIdleForeignActivityStream();
  let streamOpened: (() => void) | null = null;
  const streamOpen = new Promise<void>((resolve) => {
    streamOpened = resolve;
  });
  const reply = {
    generation: 1,
    projection: { epoch: 'epoch-mismatch', sequence: 1, groups: [] },
  };
  const streamClient: ForeignActivityHarnessClient = {
    identity: { runtimeId: 'rt-new', daemonEpoch: 'daemon-epoch-new' },
    manifest: { has: (): boolean => true },
    query: jest.fn(),
    instruction: jest.fn<
      Promise<unknown>,
      Parameters<ForeignActivityHarnessClient['instruction']>
    >(() => Promise.resolve(reply)),
    openStream: jest.fn(() => {
      streamOpened?.();
      return Promise.resolve(stream.stream);
    }),
  };
  // The first sync reaches the old daemon after the stream opened on the new one.
  const staleSyncClient: ForeignActivityHarnessClient = {
    identity: { runtimeId: 'rt-old', daemonEpoch: 'daemon-epoch-old' },
    manifest: { has: (): boolean => true },
    query: jest.fn(),
    instruction: jest.fn<
      Promise<unknown>,
      Parameters<ForeignActivityHarnessClient['instruction']>
    >(async () => {
      await streamOpen;
      await new Promise<void>((resolve) => setTimeout(resolve, 5));
      return reply;
    }),
    openStream: jest.fn(),
  };
  let syncCalls = 0;

  await withForeignActivityHarness(
    {
      sync: () => {
        syncCalls += 1;
        return syncCalls === 1 ? staleSyncClient : streamClient;
      },
      events: () => streamClient,
    },
    async ({ service, sourceListener }) => {
      try {
        await service.initialize();
        expect(foreignActivitySyncKinds(staleSyncClient)).toEqual([
          'initialize',
        ]);

        // The mismatch must schedule a fresh initialize against the stream's daemon.
        await until(
          () => foreignActivitySyncKinds(streamClient).includes('initialize'),
          'the fresh initialize',
        );

        const listener = sourceListener();
        expect(listener).not.toBeNull();
        listener?.(foreignActivitySourceEvent);
        await until(
          () => foreignActivitySyncKinds(streamClient).includes('sourceUpdate'),
          'the source update',
        );
        expect(foreignActivitySyncKinds(streamClient)).toEqual([
          'initialize',
          'sourceUpdate',
        ]);
        expect(streamClient.openStream).toHaveBeenCalledTimes(1);
      } finally {
        stream.end();
      }
    },
  );
});
