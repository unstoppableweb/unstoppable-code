import type {
  CuratedPipelineDetail,
  CuratedPipelineListResponse,
} from '@canopy/protocol/pipeline-catalog';
import type { requestCanopyCloudJson } from '../canopy-cloud/client';
import type { sharedPipelineDaemon } from '../pipelines/daemon-shared-route';
import type * as CuratedCatalog from '../pipelines/curated-pipeline-catalog';
import type * as CoreProtocol from '@canopy/protocol/canopy-core';
import { createHash } from 'node:crypto';
import type * as NodeFs from 'node:fs';
import type * as PipelineStore from '@canopy/core-runtime/node/pipeline/store';
import { z } from 'zod';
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
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import {
  HookQueuePayloadStore,
  type HookQueueHost,
} from '@canopy/core-runtime/node/initiated-work';
import type * as OperationsModule from '@canopy/core-runtime/node/operations';
import type * as OperationServiceModule from '@canopy/core-runtime/node/operations/service';
import { OperationRecoveryUnavailableError } from '@canopy/core-runtime/node/operations/service';
import type { OperationRecord } from '@canopy/protocol/canopy-core';
import type { PipelineData } from '@canopy/execution-engine/types/pipeline';
import type * as HookPipelineModule from '../lib/hook-pipeline';
import type * as PathsModule from '../lib/paths';
import type * as PrHookStateModule from '../lib/github-pr-hook-state';
import type * as RecoveryModule from '../lib/hook-recovery';
import type * as CarryoverModule from '../services/foreign-activity-carryover-service';
import type * as SourcesModule from '../services/foreign-activity-sources';
import {
  createRoutedHookQueue,
  createTestInitiatedWork,
  holdHookQueueRead,
  type TestInitiatedWork,
} from './helpers/initiated-work-runtime';

jest.setTimeout(60_000);
const SETTLE_TIMEOUT_MS = 20_000;

let mockRuntime: TestInitiatedWork;
let mockRoute:
  | Awaited<ReturnType<typeof createRoutedHookQueue>>['route']
  | undefined;
let mockActive = true;
let mockStored = true;
let mockDefinitionRead:
  | PipelineStore.PipelineDefinitionStore['getStoredPipelineBySource']
  | undefined;
let mockMembershipUnavailable = false;
let mockWorktreeRead: (() => Promise<unknown>) | undefined;
const mockLegacyRow = {
  uuid: '5b0d7c1e-3a2f-5e4d-9c8b-7a6f5e4d3c2b',
  storageKey: 'w',
  displayName: 'renamed',
};
let mockExecutionState = false;
let mockBeforeAuthorization: (() => Promise<void>) | undefined;
let mockAccessUnavailable = false;
let mockAccessChecks = 0;
const mockAccessDecisions: unknown[] = [];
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
  listQueuedHookPipelines: (): ReturnType<
    typeof HookPipelineModule.listQueuedHookPipelines
  > => mockPipelineQueue.listQueuedHookPipelines(),
  cancelQueuedHookPipeline: (queueId: string): Promise<boolean> =>
    mockPipelineQueue.cancelQueuedHookPipeline(queueId),
}));
jest.mock('../canopy-runtime/desktop-runtime', () => ({
  getActiveDesktopRuntime: (): unknown => ({
    initiatedWork: mockRuntime.engine,
    hookQueue: mockRoute?.queue ?? mockRuntime.hookQueue,
  }),
}));
jest.mock('../lib/workspace-persistence', () => ({
  readWorkspaceWorktreesDetailed: (): Promise<unknown> => {
    if (mockWorktreeRead) return mockWorktreeRead();
    if (mockMembershipUnavailable) {
      mockMembershipUnavailable = false;
      return Promise.reject(new Error('EIO'));
    }
    return Promise.resolve({ authority: 'ok', worktrees: [mockLegacyRow] });
  },
}));
jest.mock('../lib/hook-recovery', () => ({
  revalidateQueuedHookWork: (
    ...args: Parameters<typeof RecoveryModule.revalidateQueuedHookWork>
  ): ReturnType<typeof RecoveryModule.revalidateQueuedHookWork> =>
    mockRevalidate(...args),
}));
const mockProjectAccess = jest.fn<Promise<unknown>, [{ filePath: string }]>();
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
  validateProjectPipelineAccess: mockProjectAccess,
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
let mockManagedCatalog: typeof CuratedCatalog | undefined;
class MockInvalidCatalogResponseError extends Error {}
const mockCurated = jest.fn<Promise<PipelineData>, []>();
jest.mock('../pipelines/curated-pipeline-catalog', () => {
  return {
    get InvalidCatalogResponseError(): typeof CuratedCatalog.InvalidCatalogResponseError {
      return (
        mockManagedCatalog?.InvalidCatalogResponseError ??
        MockInvalidCatalogResponseError
      );
    },
    CuratedPipelineMissingError: class extends MockInvalidCatalogResponseError {},
    get getManagedCuratedPipeline():
      | typeof CuratedCatalog.getManagedCuratedPipeline
      | typeof mockCurated {
      return mockManagedCatalog?.getManagedCuratedPipeline ?? mockCurated;
    },
  };
});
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
    if (mockAccessUnavailable)
      return { allow: false, reason: 'unknown-provenance', transient: true };
    return mockAccessDecisions.shift() ?? { allow: true };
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
const mockSendToWindow = jest.fn<
  void,
  [unknown, string, { type: string; queueId?: string }]
>();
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
    jest
      .requireActual<typeof PathsModule>('../lib/paths')
      .installDesktopWorktreeRowSource();
    hookPipeline = jest.requireActual<typeof HookPipelineModule>(
      '../lib/hook-pipeline',
    );
  });
  mockPipelineQueue = hookPipeline;
}
async function runIdentity(pullRequest?: {
  repository: string;
  number: number;
}): Promise<{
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
        ...(pullRequest && { pullRequest }),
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
  worktreeId = 'w',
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
async function restart(
  prepare: () => void = (): void => undefined,
): Promise<void> {
  mockRuntime.operations.close();
  mockRuntime = createTestInitiatedWork(dir);
  loadPipeline();
  prepare();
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
  mockDefinitionRead = undefined;
  mockMembershipUnavailable = false;
  mockWorktreeRead = undefined;
  mockExecutionState = false;
  mockBeforeStart = undefined;
  mockBeforeAuthorization = undefined;
  mockAccessUnavailable = false;
  mockAccessChecks = 0;
  mockAccessDecisions.length = 0;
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
  mockManagedCatalog?.stopManagedCuratedPipelineSync();
  mockManagedCatalog = undefined;
  mockProjectAccess.mockReset();
  mockRoute?.close();
  mockRoute = undefined;
  mockRuntime.operations.close();
  jest.restoreAllMocks();
  rmSync(dir, { recursive: true, force: true });
});

function savedWorkflow(file: string): {
  payload: HookPipelineModule.QueuedHookPipelinePayload;
  [key: string]: unknown;
} {
  const saved = z
    .record(z.string(), z.unknown())
    .parse(JSON.parse(readFileSync(file, 'utf8')));
  const payload = hookPipeline.parseQueuedHookPipelinePayload(saved.payload);
  if (!payload) throw new Error('Missing workflow payload');
  return { ...saved, payload };
}

async function recoverWorkflow(
  source: 'curated' | 'project' | 'local' | 'bundled',
): Promise<{
  identity: Awaited<ReturnType<typeof runIdentity>>;
  id: string;
  file: string;
  follower: Awaited<ReturnType<typeof runIdentity>>;
}> {
  const identity = await runIdentity();
  await launch(identity);
  const id = queueId(identity);
  const file = join(dir, 'hook-queue', id + '.json');
  const saved = savedWorkflow(file);
  const action = {
    type: 'pipeline' as const,
    source,
    id: {
      curated: 'curated:review',
      local: 'loop',
      bundled: 'loop',
      project: 'review.yaml',
    }[source],
  };
  saved.payload.action = action;
  saved.payload.pipelineId =
    source === 'project' ? 'project--review.yaml' : action.id;
  writeFileSync(file, JSON.stringify(saved));
  const local = mockRevalidate.getMockImplementation();
  if (!local) throw new Error('Missing workflow revalidation');
  mockRevalidate.mockImplementation(async (...args) => {
    const current = await local(...args);
    if (args[0].receipt.idempotencyKey !== id || current.status !== 'valid')
      return current;
    return {
      ...current,
      action,
      cwd: dir,
      hook: { ...current.hook, actions: [action] },
    };
  });
  if (source === 'project') {
    const { getProjectPipelinesDir } =
      await import('../pipelines/config-paths');
    const rootDir = getProjectPipelinesDir(dir);
    mkdirSync(rootDir, { recursive: true });
    writeFileSync(
      join(rootDir, action.id),
      JSON.stringify(mockPipeline.content),
    );
    mockProjectAccess.mockImplementation(({ filePath }) =>
      Promise.resolve({
        success: true,
        data: { filePath, rootDir },
      }),
    );
  }
  const follower = await runIdentity();
  await launch(follower);
  await restart();
  expect((await queueOperation(id)).status).toBe('queued');
  return { identity, id, file, follower };
}

async function managedWorkflow(): Promise<{
  catalog: typeof CuratedCatalog;
  list: jest.SpiedFunction<typeof sharedPipelineDaemon.curatedList>;
  page: CuratedPipelineListResponse;
  changed: CuratedPipelineDetail;
  request: jest.SpiedFunction<typeof requestCanopyCloudJson>;
  metadata: string;
  credentials: { apiKey: string };
}> {
  const cloud = await import('../canopy-cloud/client');
  const { sharedPipelineDaemon: daemon } =
    await import('../pipelines/daemon-shared-route');
  const { curatedCatalogCredentialIdentity } =
    await import('../canopy-cloud/curated-catalog-cache');
  const paths = await import('../lib/paths');
  const credentials = { baseUrl: 'https://cloud.test', apiKey: dir };
  jest
    .spyOn(cloud, 'resolveCanopyCloudCredentialContext')
    .mockResolvedValue(credentials);
  const catalog = jest.requireActual<typeof CuratedCatalog>(
    '../pipelines/curated-pipeline-catalog',
  );
  mockManagedCatalog = catalog;
  const { validateCuratedPipeline } = await import('@canopy/pipeline-interop');
  const rawPipeline = JSON.stringify(mockPipeline.content);
  const row = {
    ...validateCuratedPipeline(rawPipeline),
    key: 'review',
    contentHash: createHash('sha256').update(rawPipeline).digest('hex'),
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
  const list = jest.spyOn(daemon, 'curatedList').mockResolvedValue(page);
  const request = jest
    .spyOn(cloud, 'requestCanopyCloudJson')
    .mockResolvedValue(detail);
  const metadata = join(
    dirname(paths.getCuratedPipelinesCatalogFilePath()),
    'managed',
    curatedCatalogCredentialIdentity(credentials),
    row.key,
    'metadata.json',
  );
  const changedText = rawPipeline + '\n';
  const changed = {
    ...detail,
    revision: 2,
    rawPipeline: changedText,
    contentHash: createHash('sha256').update(changedText).digest('hex'),
    contentSizeBytes: Buffer.byteLength(changedText),
  };
  return { catalog, list, page, changed, request, metadata, credentials };
}

it.each([
  ['round 6', 'package 404'],
  ['round 6', 'stale miss'],
  ['round 6', 'session expiry'],
  ['round 7', 'cursor move'],
  ['round 7', 'cursor move with unavailable detail'],
])(
  '%s preserves a waiting workflow through a %s',
  async (_round, fault): Promise<void> => {
    const {
      catalog,
      list,
      page,
      changed: packaged,
      request,
      metadata,
      credentials,
    } = await managedWorkflow();
    const { identity, id, file, follower } = await recoverWorkflow('curated');
    const before = readFileSync(file);
    const timer = jest.spyOn(AbortSignal, 'timeout');
    if (fault.startsWith('cursor move')) {
      const last = { ...packaged, sortOrder: 100 };
      const rows = Array.from({ length: 100 }, (_, sortOrder) => ({
        ...packaged,
        key: 'review-' + sortOrder,
        sortOrder,
      }));
      rows.push(last);
      list.mockImplementation(({ cursor }) => {
        if (cursor) last.popular = true;
        const matches = rows
          .filter((row) => !cursor || (!row.popular && row.sortOrder > 99))
          .sort(
            (a, b) =>
              Number(b.popular) - Number(a.popular) ||
              a.sortOrder - b.sortOrder,
          );
        return Promise.resolve({
          ...page,
          data: matches.slice(0, 100),
          nextCursor: matches.length > 100 ? 'after-99' : null,
        });
      });
      if (fault.endsWith('unavailable detail'))
        request.mockRejectedValueOnce(
          Object.assign(new Error('Unavailable'), { status: 503 }),
        );
      request.mockResolvedValue(last);
    } else if (fault === 'package 404') {
      list
        .mockResolvedValueOnce({ ...page, data: [packaged] })
        .mockResolvedValue({ ...page, data: [{ ...packaged, revision: 3 }] });
      request
        .mockResolvedValueOnce({
          ...packaged,
          package: { version: 1, digest: 'pp:v1:' + 'a'.repeat(43) },
        })
        .mockRejectedValueOnce(
          Object.assign(new Error('Package missing'), {
            status: 404,
            isValidatedServerError: true,
          }),
        )
        .mockResolvedValue({ ...packaged, revision: 3 });
    } else if (fault === 'stale miss') {
      list.mockResolvedValueOnce({ ...page, data: [], nextCursor: 'another' });
      await catalog.listCuratedPipelines({
        q: 'review',
        limit: 100,
        forceRefresh: true,
      });
      list
        .mockRejectedValueOnce(
          Object.assign(new Error('Unavailable'), { status: 503 }),
        )
        .mockImplementation(({ cursor }) =>
          Promise.resolve(cursor ? { ...page, data: [] } : page),
        );
    } else {
      list.mockRejectedValueOnce(
        Object.assign(new Error('Expired'), {
          status: 401,
          isValidatedServerError: true,
        }),
      );
    }
    clearActivity();
    await until(
      async () =>
        timer.mock.calls.some(([ms]) => ms === 1000) ||
        (await queueOperation(id)).status !== 'queued',
    );
    expect((await queueOperation(id)).status).toBe('queued');
    expect(readFileSync(file)).toEqual(before);
    expect(JSON.parse(readFileSync(metadata, 'utf8'))).toMatchObject({
      available: true,
    });
    expect(mockStarts).toHaveLength(0);
    expect((await queueOperation(queueId(follower))).status).toBe('queued');
    if (fault.startsWith('cursor move')) {
      expect(list.mock.calls.at(-1)?.[0].cursor).toBe('after-99');
      expect(request).toHaveBeenCalledTimes(2);
      expect(request.mock.calls[1][0]).toContain('/review/content');
    }
    if (fault === 'session expiry') {
      list.mockRejectedValueOnce(
        Object.assign(new Error('Unavailable'), { status: 503 }),
      );
      await until(
        async () =>
          timer.mock.calls.some(([ms]) => ms === 2000) ||
          (await queueOperation(id)).status !== 'queued',
      );
      expect(readFileSync(file)).toEqual(before);
      expect(mockStarts).toHaveLength(0);
      credentials.apiKey += '-renewed';
    }
    await until(async () => (await queueOperation(id)).status === 'completed');
    expect(
      mockRevalidate.mock.calls.filter(
        ([op]) => op.receipt.idempotencyKey === id,
      ),
    ).toHaveLength(fault === 'session expiry' ? 4 : 3);
    if (fault === 'package 404') {
      expect(request.mock.calls[2][0]).toContain(
        '/package?expectedPackageDigest=',
      );
      expect(request.mock.calls[3][0]).toContain('/review/content');
      expect(JSON.parse(readFileSync(metadata, 'utf8'))).toMatchObject({
        summary: { revision: 3 },
      });
    }
    if (fault === 'session expiry') {
      expect(list.mock.calls.at(-1)?.[1].digest).toBe(
        createHash('sha256').update(credentials.apiKey).digest('hex'),
      );
    }
    expect(mockStarts.map((start) => start.options.inputs?.subject)).toEqual([
      identity.operationId,
    ]);
    clearActivity();
    await until(
      async () =>
        (await queueOperation(queueId(follower))).status === 'completed' &&
        !existsSync(join(dir, 'hook-queue', queueId(follower) + '.json')),
    );
    expect(mockStarts.map((start) => start.options.inputs?.subject)).toEqual([
      identity.operationId,
      follower.operationId,
    ]);
  },
);

it.each([
  ['round 6', 'invalid package'],
  ['round 6', 'symlink loop'],
  ['round 6', 'removed workflow'],
  ['round 7', 'cached package mismatch'],
  ['round 7', 'downloaded package mismatch'],
  ['round 7', 'confirmed removal across pages'],
])(
  '%s releases the next workflow after a permanent %s',
  async (_round, fault): Promise<void> => {
    const managed =
      fault === 'symlink loop' ? undefined : await managedWorkflow();
    const { id, file, follower } = await recoverWorkflow(
      managed ? 'curated' : 'project',
    );
    if (!managed) {
      mockProjectAccess.mockRejectedValueOnce(
        Object.assign(new Error('Symlink loop'), { code: 'ELOOP' }),
      );
    } else if (fault === 'invalid package') {
      const { changed } = managed;
      managed.list.mockResolvedValueOnce({ ...managed.page, data: [changed] });
      managed.request.mockResolvedValueOnce({
        ...changed,
        package: { version: 1 },
      });
    } else if (fault.endsWith('package mismatch')) {
      const {
        computePipelinePackageDigestSync,
        hashPipelinePackageYaml,
        installPipelinePackageAtomically,
      } = await import('@canopy/desktop-shared/node');
      const { getPipelinePackagesDir } = await import('../lib/paths');
      const manifest = {
        version: 1 as const,
        pipelineContentHash: hashPipelinePackageYaml('name: Other ' + fault),
        resources: [],
        bindings: [],
        environmentRequirements: [],
        totalFiles: 0,
        totalBytes: 0,
      };
      const digest = computePipelinePackageDigestSync(manifest);
      if (fault === 'cached package mismatch')
        await installPipelinePackageAtomically({
          packagesRoot: getPipelinePackagesDir(),
          digest,
          manifest,
          fetchBlob: jest.fn(),
        });
      managed.list.mockResolvedValueOnce({
        ...managed.page,
        data: [managed.changed],
      });
      managed.request.mockResolvedValueOnce({
        ...managed.changed,
        package: { version: 1, digest },
      });
      if (fault === 'downloaded package mismatch')
        managed.request.mockResolvedValueOnce({ digest, manifest });
    } else {
      if (fault === 'confirmed removal across pages') {
        managed.list.mockResolvedValueOnce({
          ...managed.page,
          data: [],
          nextCursor: 'more',
        });
        managed.request.mockRejectedValueOnce(
          Object.assign(new Error('Removed'), {
            status: 404,
            isValidatedServerError: true,
          }),
        );
      }
      managed.list.mockResolvedValue({ ...managed.page, data: [] });
    }
    clearActivity();
    await until(async () =>
      ['failed', 'completed'].includes((await queueOperation(id)).status),
    );
    expect((await queueOperation(id)).status).toBe('failed');
    if (fault === 'confirmed removal across pages')
      expect(managed?.request.mock.calls[1]?.[0]).toContain('/review/content');
    if (fault.endsWith('package mismatch'))
      expect(managed?.request).toHaveBeenCalledTimes(
        fault.startsWith('cached') ? 2 : 3,
      );
    await until(
      async () =>
        (await queueOperation(queueId(follower))).status === 'completed' &&
        !existsSync(join(dir, 'hook-queue', queueId(follower) + '.json')),
    );
    expect(existsSync(file)).toBe(false);
    expect(mockStarts.map((start) => start.options.inputs?.subject)).toEqual([
      follower.operationId,
    ]);
  },
);

it.each([
  ['realpath', 'ENOENT', 'replacement'],
  ['second stat', 'ENOTDIR', 'replacement'],
  ['second stat', 'ENOENT', 'removal'],
])(
  'round 9 reselects a project workflow after %s reports %s during %s',
  async (step, code, change) => {
    const { identity, id, file, follower } = await recoverWorkflow('project');
    const { getProjectPipelinesDir } =
      await import('../pipelines/config-paths');
    const path = join(getProjectPipelinesDir(dir), 'review.yaml');
    const fs = jest.requireActual<typeof NodeFs.promises>('node:fs/promises');
    const { stat, realpath } = fs;
    let stats = 0;
    let interrupted = false;
    function interrupt(): Promise<never> {
      interrupted = true;
      return Promise.reject(Object.assign(new Error(step), { code }));
    }
    jest.spyOn(fs, 'stat').mockImplementation(
      new Proxy(stat, {
        apply(target, receiver, args): unknown {
          if (args[0] === path && ++stats === 2 && step === 'second stat')
            return interrupt();
          return Reflect.apply(target, receiver, args);
        },
      }),
    );
    if (step === 'realpath') {
      jest.spyOn(fs, 'realpath').mockImplementation(
        new Proxy(realpath, {
          apply(target, receiver, args): unknown {
            if (args[0] === path && stats > 0 && !interrupted)
              return interrupt();
            return Reflect.apply(target, receiver, args);
          },
        }),
      );
    }
    mockProjectAccess.mockClear();
    const backoff = new AbortController();
    const timer = jest
      .spyOn(AbortSignal, 'timeout')
      .mockReturnValueOnce(backoff.signal);
    clearActivity();
    await until(
      async () =>
        timer.mock.calls.length > 0 ||
        (await queueOperation(id)).status !== 'queued',
    );
    expect(interrupted).toBe(true);
    expect(timer.mock.calls).toEqual([[1000]]);
    expect((await queueOperation(id)).status).toBe('queued');
    expect(existsSync(file)).toBe(true);
    expect(mockStarts).toHaveLength(0);
    if (change === 'removal') rmSync(path);
    else {
      writeFileSync(
        path + '.new',
        JSON.stringify({ ...mockPipeline.content, name: 'Replacement' }),
      );
      renameSync(path + '.new', path);
    }
    backoff.abort();
    await until(async () =>
      ['failed', 'completed'].includes((await queueOperation(id)).status),
    );
    expect(timer.mock.calls).toEqual([[1000]]);
    expect(mockProjectAccess.mock.calls.length).toBeGreaterThan(1);
    if (change === 'replacement') {
      expect((await queueOperation(id)).status).toBe('completed');
      expect(mockStarts[0]).toMatchObject({
        pipeline: { name: 'Replacement' },
        options: { inputs: { subject: identity.operationId } },
      });
      clearActivity();
    } else expect((await queueOperation(id)).status).toBe('failed');
    await until(
      async () =>
        (await queueOperation(queueId(follower))).status === 'completed' &&
        !existsSync(file),
    );
    expect(mockStarts.map((start) => start.options.inputs?.subject)).toEqual(
      change === 'replacement'
        ? [identity.operationId, follower.operationId]
        : [follower.operationId],
    );
  },
);

it('round 9 rejects ENAMETOOLONG at project validation and drains only the follower', async () => {
  const { id, follower } = await recoverWorkflow('project');
  mockProjectAccess.mockRejectedValueOnce(
    Object.assign(new Error('Path too long'), { code: 'ENAMETOOLONG' }),
  );
  const timer = jest
    .spyOn(AbortSignal, 'timeout')
    .mockReturnValueOnce(AbortSignal.abort());
  clearActivity();
  await until(() => mockStarts.length > 0);
  expect(timer).not.toHaveBeenCalled();
  expect((await queueOperation(id)).status).toBe('failed');
  await until(
    async () =>
      (await queueOperation(queueId(follower))).status === 'completed',
  );
  expect(mockStarts.map((start) => start.options.inputs?.subject)).toEqual([
    follower.operationId,
  ]);
});

it.each(['malformed', 'wrong key', 'bad hash', 'bad size', 'invalid workflow'])(
  'round 5 rejects a curated detail with %s as a permanent catalog error',
  async (fault) => {
    const cloud = await import('../canopy-cloud/client');
    const catalog = jest.requireActual<typeof CuratedCatalog>(
      '../pipelines/curated-pipeline-catalog',
    );
    const credentials = jest
      .spyOn(cloud, 'resolveCanopyCloudCredentialContext')
      .mockResolvedValue({ baseUrl: 'https://cloud.test', apiKey: 'test' });
    const request = jest
      .spyOn(cloud, 'requestCanopyCloudJson')
      .mockResolvedValue(
        fault === 'malformed'
          ? {}
          : {
              key: fault === 'wrong key' ? 'other' : 'review',
              name: 'Review',
              shortDescription: '',
              icon: '',
              version: '1.0.0',
              triggerTypes: ['dispatch'],
              scopes: ['worktree'],
              jobCount: 1,
              stepCount: 1,
              contentHash:
                fault === 'bad hash'
                  ? 'a'.repeat(64)
                  : createHash('sha256').update('x').digest('hex'),
              contentSizeBytes: fault === 'bad size' ? 2 : 1,
              rawPipeline: 'x',
              categories: [],
              popular: false,
              sortOrder: 0,
              revision: 1,
              authorName: null,
              authorUrl: null,
              docsUrl: null,
              createdAt: '2026-12-01T00:00:00Z',
              updatedAt: '2026-12-01T00:00:00Z',
            },
      );
    try {
      await expect(catalog.getCuratedPipeline('review')).rejects.toBeInstanceOf(
        catalog.InvalidCatalogResponseError,
      );
      expect(request).toHaveBeenCalledTimes(1);
    } finally {
      request.mockRestore();
      credentials.mockRestore();
    }
  },
);

it.each(['denied', 'repeated page', 'outage'])(
  'round 4 distinguishes a curated catalog %s during recovery',
  async (reason) => {
    const identity = await runIdentity();
    await launch(identity);
    const id = queueId(identity);
    const file = join(dir, 'hook-queue', id + '.json');
    const saved = savedWorkflow(file);
    const action = {
      type: 'pipeline' as const,
      source: 'curated' as const,
      id: 'curated:review',
    };
    saved.payload.action = action;
    saved.payload.pipelineId = action.id;
    writeFileSync(file, JSON.stringify(saved));
    mockRevalidate.mockResolvedValue({
      status: 'valid',
      cwd: '/workspace',
      action,
      hook: {
        hookKey: 'project:pr:create',
        triggerName: 'pr:create',
        label: 'Review',
        target: 'project',
        actions: [action],
      },
    });
    const error =
      reason === 'repeated page'
        ? new MockInvalidCatalogResponseError('Repeated page')
        : Object.assign(new Error('Catalog unavailable'), {
            status: reason === 'denied' ? 403 : 503,
          });
    mockCurated
      .mockReset()
      .mockRejectedValueOnce(error)
      .mockResolvedValue(mockPipeline);
    await restart();
    if (reason === 'outage') {
      expect((await queueOperation(id)).status).toBe('queued');
      expect(mockCurated).toHaveBeenCalledTimes(2);
    } else {
      expect((await queueOperation(id)).status).toBe('failed');
      expect((await queueOperation(id)).error?.message).toContain('catalog');
      expect(mockCurated).toHaveBeenCalledTimes(1);
    }
    expect(mockStarts).toHaveLength(0);
  },
);

function definitionStore(): PipelineStore.PipelineDefinitionStore {
  const { createPipelineDefinitionStore } = jest.requireActual<
    typeof PipelineStore
  >('@canopy/core-runtime/node/pipeline/store');
  return createPipelineDefinitionStore({
    userPipelinesDir: () => dir,
    bundledPipelinesDir: () => dir,
    userPipelineIndexPath: () => join(dir, 'index.json'),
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

function beforeWorkflowRead(inspect: (file: unknown) => void): void {
  const fs = jest.requireActual<typeof NodeFs>('node:fs');
  const read = fs.readFileSync;
  jest.spyOn(fs, 'readFileSync').mockImplementation(
    new Proxy(read, {
      apply(target, receiver, args): unknown {
        inspect(args[0]);
        return Reflect.apply(target, receiver, args);
      },
    }),
  );
}

function indexedWorkflows(): void {
  const loop = { ...mockPipeline.info, id: 'loop', filename: 'loop.yaml' };
  const pipelines = [loop, mockPipeline.info];
  writeFileSync(
    join(dir, 'index.json'),
    JSON.stringify({ version: 2, pipelines }),
  );
  for (const row of pipelines)
    writeFileSync(
      join(dir, row.filename),
      JSON.stringify(mockPipeline.content),
    );
  mockDefinitionRead = definitionStore().getStoredPipelineBySource;
}

it.each([
  ['round 7', 'user', 'a symlink loop'],
  ['round 8', 'user', 'an overlong symlink target'],
  ['round 8', 'bundled', 'a symlink loop'],
  ['round 8', 'bundled', 'a directory'],
  ['round 8', 'user', 'a path containing a null byte'],
  ['round 8', 'bundled', 'a non-string path'],
  ['round 8', 'bundled', 'too large to decode'],
])(
  '%s releases the next workflow after an indexed %s definition becomes %s',
  async (_round, source, fault) => {
    indexedWorkflows();
    const { id, file, follower } = await recoverWorkflow(
      source === 'user' ? 'local' : 'bundled',
    );
    const path = join(dir, 'loop.yaml');
    if (fault === 'too large to decode') {
      beforeWorkflowRead((file) => {
        if (file === path)
          throw Object.assign(new Error('Invalid string length'), {
            code: 'ERR_STRING_TOO_LONG',
          });
      });
    } else if (fault === 'a directory') {
      rmSync(path);
      mkdirSync(path);
    } else if (
      fault === 'a symlink loop' ||
      fault === 'an overlong symlink target'
    ) {
      rmSync(path);
      symlinkSync(
        fault === 'a symlink loop' ? 'loop.yaml' : 'x'.repeat(256),
        path,
      );
    } else {
      const filename = source === 'user' ? 'bad\0name.yaml' : null;
      const pipelines = [
        { ...mockPipeline.info, id: 'loop', filename },
        mockPipeline.info,
      ];
      writeFileSync(
        join(dir, 'index.json'),
        JSON.stringify({ version: 2, pipelines }),
      );
    }
    const timer = jest.spyOn(AbortSignal, 'timeout');
    clearActivity();
    await until(
      async () =>
        timer.mock.calls.length > 0 ||
        ((await queueOperation(queueId(follower))).status === 'completed' &&
          !existsSync(join(dir, 'hook-queue', queueId(follower) + '.json'))),
    );
    expect(timer).not.toHaveBeenCalled();
    expect((await queueOperation(id)).status).toBe('failed');
    expect(existsSync(file)).toBe(false);
    expect(mockStarts.map((start) => start.options.inputs?.subject)).toEqual([
      follower.operationId,
    ]);
  },
);

it('round 8 retries an unavailable index, bundled inspection EIO and a swap during read in order', async () => {
  indexedWorkflows();
  const { identity, id, follower } = await recoverWorkflow('bundled');
  const fs = jest.requireActual<typeof NodeFs>('node:fs');
  const errors = ['index', 'inspection', 'read', 'vanished'];
  function fail(step: string, code: string): void {
    if (errors[0] !== step) return;
    errors.shift();
    throw Object.assign(new Error(step), { code });
  }
  const path = join(dir, 'loop.yaml');
  const stat = fs.statSync;
  jest.spyOn(fs, 'statSync').mockImplementation(
    new Proxy(stat, {
      apply(target, receiver, args): unknown {
        if (args[0] === path) fail('inspection', 'EIO');
        return Reflect.apply(target, receiver, args);
      },
    }),
  );
  beforeWorkflowRead((file) => {
    if (file === join(dir, 'index.json')) fail('index', 'EIO');
    if (file === path) {
      fail('read', 'EISDIR');
      fail('vanished', 'ENOENT');
    }
  });
  const timer = jest
    .spyOn(AbortSignal, 'timeout')
    .mockReturnValueOnce(AbortSignal.abort())
    .mockReturnValueOnce(AbortSignal.abort())
    .mockReturnValueOnce(AbortSignal.abort())
    .mockReturnValueOnce(AbortSignal.abort());
  clearActivity();
  await until(() => mockStarts.length > 0);
  expect(errors).toEqual([]);
  expect(timer.mock.calls).toEqual([[1000], [2000], [4000], [8000]]);
  expect(mockStarts.map((start) => start.options.inputs?.subject)).toEqual([
    identity.operationId,
  ]);
  await until(async () => (await queueOperation(id)).status === 'completed');
  clearActivity();
  await until(
    async () =>
      (await queueOperation(queueId(follower))).status === 'completed',
  );
  expect(mockStarts.map((start) => start.options.inputs?.subject)).toEqual([
    identity.operationId,
    follower.operationId,
  ]);
});

it('round 4 ignores a vanished sibling while rebuilding a damaged workflow index', () => {
  const fs = jest.requireActual<typeof NodeFs>('node:fs');
  const store = definitionStore();
  writeFileSync(join(dir, 'index.json'), '{');
  const sibling = join(dir, 'other.yaml');
  for (const file of [sibling, join(dir, 'review.yaml')])
    writeFileSync(file, JSON.stringify(mockPipeline.content));
  const original = fs.statSync;
  const stat = jest.spyOn(fs, 'statSync').mockImplementation(
    new Proxy(original, {
      apply(target, receiver, args): unknown {
        if (args[0] === sibling) rmSync(sibling);
        return Reflect.apply(target, receiver, args);
      },
    }),
  );
  try {
    expect(
      store.getStoredPipelineBySource('user', 'review', true),
    ).toMatchObject({
      success: true,
      data: { info: { id: 'review' } },
    });
    rmSync(join(dir, 'review.yaml'));
    expect(
      store.getStoredPipelineBySource('user', 'review', true).success,
    ).toBe(false);
  } finally {
    stat.mockRestore();
  }
});

it.each(['refused', 'rejected'])(
  'round 4 retains a confirmed pause through a %s workflow cancellation',
  async (outcome) => {
    const identity = await runIdentity();
    const id = queueId(identity);
    await launch(identity);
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
    const cancelling = hookPipeline.cancelQueuedHookPipeline(id);
    await until(() => request.mock.calls.length === 1);
    release.resolve();
    await new Promise((resolve) => setImmediate(resolve));
    if (outcome === 'rejected') {
      cancel.reject(new Error('Cancel failed'));
      await expect(cancelling).rejects.toThrow('Cancel failed');
    } else {
      cancel.resolve(false);
      await expect(cancelling).resolves.toBe(false);
    }
    await until(async () =>
      ['failed', 'completed'].includes((await queueOperation(id)).status),
    );
    expect((await queueOperation(id)).error?.message).toBe(
      'Paused during cancel',
    );
    expect(mockRevalidate).toHaveBeenCalledTimes(2);
    expect(mockStarts).toHaveLength(0);
  },
);

it.each(['initial load', 'last load'])(
  'round 3 retries a failed workflow %s',
  async (phase) => {
    const identity = await runIdentity();
    await launch(identity);
    const id = queueId(identity);
    const fail = (): never => {
      mockDefinitionRead = undefined;
      throw Object.assign(new Error('Unavailable workflow'), { code: 'EIO' });
    };
    if (phase === 'initial load') mockDefinitionRead = fail;
    await restart();
    expect((await queueOperation(id)).status).toBe('queued');
    if (phase === 'last load') mockDefinitionRead = fail;
    clearActivity();
    await until(async () =>
      ['failed', 'completed'].includes((await queueOperation(id)).status),
    );
    expect((await queueOperation(id)).status).toBe('completed');
    expect(mockRevalidate.mock.calls.length).toBeGreaterThanOrEqual(3);
    expect(mockStarts.map((start) => start.options.inputs?.subject)).toEqual([
      identity.operationId,
    ]);
  },
);

it('round 3 starts the oldest ready workflow ahead of a newer worktree', async () => {
  const first = await runIdentity();
  await launch(first);
  await restart();
  const next = await runIdentity();
  await launch(next, undefined, 'different');
  clearActivity();
  await until(() => mockStarts.length === 1);
  await until(
    async () =>
      (await queueOperation(queueId(first))).status === 'completed' ||
      (await queueOperation(queueId(next))).status === 'completed',
  );
  expect(mockStarts[0].options.inputs?.subject).toBe(first.operationId);
  clearActivity();
  await until(
    async () => (await queueOperation(queueId(next))).status === 'completed',
  );
});

it('round 3 checks a fresh workflow delayed by recovery', async () => {
  const first = await runIdentity();
  await launch(first);
  await restart();
  const next = await runIdentity();
  await launch(next);
  await hookPipeline.cancelQueuedHookPipeline(queueId(first));
  mockRevalidate.mockResolvedValue({
    status: 'invalidated',
    message: 'Paused behind recovery',
  });
  clearActivity();
  await until(async () =>
    ['failed', 'completed'].includes(
      (await queueOperation(queueId(next))).status,
    ),
  );
  expect((await queueOperation(queueId(next))).error?.message).toBe(
    'Paused behind recovery',
  );
  expect(mockStarts).toHaveLength(0);
});

it('round 3 retries only the confirmed workflow stop after a failed save', async () => {
  const identity = await runIdentity();
  await launch(identity);
  await restart();
  const failure = jest
    .spyOn(mockRuntime.hookQueue, 'finishFailed')
    .mockRejectedValueOnce(new Error('EIO'));
  mockRevalidate.mockResolvedValueOnce({
    status: 'invalidated',
    message: 'Paused now',
  });
  clearActivity();
  await until(() => failure.mock.calls.length === 1);
  clearActivity();
  await until(async () =>
    ['failed', 'completed'].includes(
      (await queueOperation(queueId(identity))).status,
    ),
  );
  expect(mockStarts).toHaveLength(0);
  expect(failure).toHaveBeenCalledTimes(2);
  expect(mockRevalidate).toHaveBeenCalledTimes(2);
});

it('round 3 accepts an explicit Personal workflow with an inherited Personal action', async () => {
  const identity = await runIdentity();
  await launch(identity);
  const file = join(dir, 'hook-queue', queueId(identity) + '.json');
  const saved = savedWorkflow(file);
  saved.payload.action.executionContext = 'personal';
  writeFileSync(file, JSON.stringify(saved));
  await restart();
  expect((await queueOperation(queueId(identity))).status).toBe('queued');
  clearActivity();
  await until(
    async () =>
      (await queueOperation(queueId(identity))).status === 'completed',
  );
  expect(mockStarts).toHaveLength(1);
});

it('round 3 matches a saved workflow key to the ledger row without an independent lookup', async () => {
  const identity = await runIdentity();
  await launch(identity, undefined, mockLegacyRow.uuid);
  const file = join(dir, 'hook-queue', queueId(identity) + '.json');
  const saved = savedWorkflow(file);
  saved.payload.worktreeId = mockLegacyRow.storageKey;
  writeFileSync(file, JSON.stringify(saved));
  mockMembershipUnavailable = true;
  await restart();
  expect(mockMembershipUnavailable).toBe(false);
  expect((await queueOperation(queueId(identity))).status).toBe('queued');
  clearActivity();
  await until(
    async () =>
      (await queueOperation(queueId(identity))).status === 'completed',
  );
  expect(mockStarts[0].options.worktreeId).toBe(mockLegacyRow.uuid);
});

it.each([
  'project',
  'worktree',
  'execution',
  'run',
  'action',
  'trigger',
  'context',
])('round 2 refuses a saved workflow with a different %s', async (field) => {
  const identity = await runIdentity();
  await launch(identity);
  const id = queueId(identity);
  const file = join(dir, 'hook-queue', id + '.json');
  const saved = savedWorkflow(file);
  const payload = saved.payload;
  switch (field) {
    case 'project':
      payload.projectId = 'other';
      break;
    case 'worktree':
      payload.worktreeId = 'other';
      break;
    case 'execution':
      payload.executionId = 'other';
      break;
    case 'run':
      payload.identity.operationId = 'other';
      break;
    case 'action':
      payload.identity.actionIndex = 1;
      break;
    case 'trigger':
      payload.triggerSource.hook_key = 'another';
      break;
    case 'context':
      payload.action.executionContext = 'org:other';
      break;
  }
  writeFileSync(file, JSON.stringify(saved));
  await restart();
  clearActivity();
  expect((await queueOperation(id)).error?.code).toBe(
    'core.initiatedWork.hookQueue.invalidated',
  );
  expect(mockStarts).toHaveLength(0);
});

it('round 2 starts the workflow from the current checkout', async () => {
  const identity = await runIdentity();
  await launch(identity);
  const file = join(dir, 'hook-queue', queueId(identity) + '.json');
  const saved = savedWorkflow(file);
  saved.payload.cwd = '/stale';
  writeFileSync(file, JSON.stringify(saved));
  await restart();
  clearActivity();
  await until(() => mockStarts.length === 1);
  expect(mockStarts[0].options).toMatchObject({ cwd: '/workspace' });
  await until(
    async () =>
      (await queueOperation(queueId(identity))).status === 'completed',
  );
});

it('round 2 lets another worktree drain while preserving the waiting worktree order', async () => {
  const waiting = await runIdentity();
  const behind = await runIdentity();
  const other = await runIdentity();
  await launch(waiting);
  await launch(behind);
  await launch(other, undefined, 'different');
  const current = mockRevalidate.getMockImplementation();
  if (!current) throw new Error('Missing workflow revalidation');
  const stop = Promise.withResolvers<void>();
  mockRevalidate.mockImplementation(async (...args) => {
    if (args[0].receipt.idempotencyKey === queueId(waiting)) {
      args[3].addEventListener('abort', () => stop.resolve(), { once: true });
      await stop.promise;
      args[3].throwIfAborted();
    }
    return current(...args);
  });
  const restarting = restart();
  try {
    await until(() => hookPipeline.listQueuedHookPipelines().length === 2);
    clearActivity();
    await until(() => mockStarts.length === 1, 'unrelated workflow');
    expect(mockStarts[0].options.inputs?.subject).toBe(other.operationId);
    await until(
      async () => (await queueOperation(queueId(other))).status === 'completed',
    );
    expect((await queueOperation(queueId(behind))).status).toBe('queued');
    await expect(
      hookPipeline.cancelQueuedHookPipeline(queueId(waiting)),
    ).resolves.toBe(true);
    expect((await queueOperation(queueId(waiting))).status).toBe('cancelled');
    await restarting;
    clearActivity();
    await until(
      async () =>
        (await queueOperation(queueId(behind))).status === 'completed',
    );
    expect(mockStarts.map((start) => start.options.inputs?.subject)).toEqual([
      other.operationId,
      behind.operationId,
    ]);
  } finally {
    stop.resolve();
    await restarting;
  }
});

async function bootRoutedWorkflow(): Promise<void> {
  mockRoute?.close();
  mockRuntime.operations.close();
  const booted = await createRoutedHookQueue(dir, '/workspace');
  mockRuntime = booted.runtime;
  mockRoute = booted.route;
  loadPipeline();
  hookPipeline.registerHookPipelineQueueHost(() => null);
  await mockRoute.queue.attachedOwnerClient?.();
  await mockRuntime.operations.ready();
}

it.each(['before repair', 'when both are ready'])(
  'round 8 starts the older workflow first after a second desktop takeover %s',
  async (timing) => {
    mockRuntime.operations.close();
    const boot = await createRoutedHookQueue(dir, '/workspace');
    mockRuntime = boot.runtime;
    async function attach(route: typeof boot.route): Promise<void> {
      mockRoute = route;
      loadPipeline();
      hookPipeline.registerHookPipelineQueueHost(() => null);
      await route.queue.attachedOwnerClient?.();
    }
    await attach(boot.route);
    const first = await runIdentity();
    const second = await runIdentity();
    await launch(first);
    await launch(second);
    const held = holdHookQueueRead(queueId(second));
    await attach(await boot.replaceDesktop());
    await held.waiting;
    await until(
      async () => (await queueOperation(queueId(first))).status === 'queued',
    );
    await attach(await boot.replaceDesktop());
    await until(
      async () => (await queueOperation(queueId(first))).status === 'queued',
    );
    expect((await queueOperation(queueId(second))).status).toBe('paused');
    if (timing === 'when both are ready') {
      await held.repair();
      await mockRuntime.operations.whenReconciled();
    }
    clearActivity();
    await until(() => mockStarts.length > 0);
    expect(mockStarts.map((start) => start.options.inputs?.subject)).toEqual([
      first.operationId,
    ]);
    if (timing === 'before repair') {
      await held.repair();
      await mockRuntime.operations.whenReconciled();
    }
    await until(
      async () => (await queueOperation(queueId(first))).status === 'completed',
    );
    clearActivity();
    await until(
      async () =>
        (await queueOperation(queueId(second))).status === 'completed',
    );
    expect(mockStarts.map((start) => start.options.inputs?.subject)).toEqual([
      first.operationId,
      second.operationId,
    ]);
  },
);

it('round 9 drains the waiting workflow once after its predecessor finishes and the desktop changes again', async () => {
  mockRuntime.operations.close();
  const boot = await createRoutedHookQueue(dir, '/workspace');
  mockRuntime = boot.runtime;
  async function attach(route: typeof boot.route): Promise<void> {
    mockRoute = route;
    loadPipeline();
    hookPipeline.registerHookPipelineQueueHost(() => null);
    await route.queue.attachedOwnerClient?.();
    await mockRuntime.operations.whenReconciled();
  }
  await attach(boot.route);
  const first = await runIdentity();
  const second = await runIdentity();
  await launch(first);
  await launch(second);
  await attach(await boot.replaceDesktop());
  expect((await queueOperation(queueId(first))).status).toBe('queued');
  expect((await queueOperation(queueId(second))).status).toBe('queued');
  clearActivity();
  await until(
    async () => (await queueOperation(queueId(first))).status === 'completed',
  );
  expect((await queueOperation(queueId(second))).status).toBe('queued');
  await attach(await boot.replaceDesktop());
  expect((await queueOperation(queueId(second))).status).toBe('queued');
  expect(mockStarts.map((start) => start.options.inputs?.subject)).toEqual([
    first.operationId,
  ]);
  clearActivity();
  await until(
    async () => (await queueOperation(queueId(second))).status === 'completed',
  );
  expect(mockStarts.map((start) => start.options.inputs?.subject)).toEqual([
    first.operationId,
    second.operationId,
  ]);
});

async function strandWorkflows(): Promise<{
  first: Awaited<ReturnType<typeof runIdentity>>;
  second: Awaited<ReturnType<typeof runIdentity>>;
  boot: Awaited<ReturnType<typeof createRoutedHookQueue>>;
  rechecks: () => number;
  repair: () => void;
  failRead: () => void;
}> {
  mockRuntime.operations.close();
  const boot = await createRoutedHookQueue(dir, '/workspace');
  mockRuntime = boot.runtime;
  async function attach(route: typeof boot.route): Promise<void> {
    mockRoute = route;
    loadPipeline();
    hookPipeline.registerHookPipelineQueueHost(() => null);
    await route.queue.attachedOwnerClient?.();
  }
  await attach(boot.route);
  const first = await runIdentity();
  const second = await runIdentity();
  await launch(first);
  await launch(second);
  const current = mockRevalidate.getMockImplementation();
  if (!current) throw new Error('Missing workflow revalidation');
  const read = Promise.withResolvers<void>();
  let rechecks = 0;
  mockRevalidate.mockImplementation(async (...args) => {
    if (args[0].receipt.idempotencyKey === queueId(first)) {
      rechecks += 1;
      await read.promise;
    }
    return current(...args);
  });
  await attach(await boot.replaceDesktop());
  await until(() => rechecks === 1, 'the desktop to recheck the workflow');
  await until(
    async () => (await queueOperation(queueId(second))).status === 'queued',
    'the workflow behind it',
  );
  expect((await queueOperation(queueId(first))).status).toBe('paused');
  return {
    first,
    second,
    boot,
    rechecks: () => rechecks,
    repair: () => read.resolve(),
    failRead: () =>
      read.reject(
        Object.assign(new Error('The hook settings could not be read.'), {
          name: 'OperationRecoveryUnavailableError',
        }),
      ),
  };
}

const listed = (id: string): boolean =>
  hookPipeline.listQueuedHookPipelines().some((entry) => entry.queueId === id);

it.each([
  'the read works again after the new daemon asks',
  'the read works again while the daemon is down',
  'the old daemon stops before it says the workflow is released',
])(
  'L0-R2-56 starts a paused workflow once when only the daemon restarts and %s',
  async (timing) => {
    const { first, second, boot, rechecks, repair } = await strandWorkflows();
    const id = queueId(first);
    if (timing.startsWith('the old daemon')) {
      const stopped = Promise.withResolvers<void>();
      mockRuntime.operations.subscribe(({ operation }) => {
        if (
          operation.receipt.idempotencyKey !== id ||
          operation.status !== 'queued'
        )
          return;
        boot.stopDaemon();
        stopped.resolve();
      });
      repair();
      await stopped.promise;
    } else {
      boot.stopDaemon();
      if (timing.endsWith('down')) {
        repair();
        await until(() => listed(id), 'the old recheck to finish');
      }
    }
    await boot.startDaemon();
    mockRuntime = boot.runtime;
    if (timing.endsWith('asks')) {
      await until(() => rechecks() === 2, 'the new daemon to ask again');
      expect((await queueOperation(id)).status).toBe('paused');
      repair();
    }
    clearActivity();
    await until(
      async () => (await queueOperation(id)).status === 'completed',
      'the stranded workflow to start',
    );
    expect(mockStarts.map((start) => start.options.inputs?.subject)).toEqual([
      first.operationId,
    ]);
    clearActivity();
    await until(
      async () =>
        (await queueOperation(queueId(second))).status === 'completed',
      'the workflow behind it to start',
    );
    clearActivity();
    await mockRuntime.operations.whenReconciled();
    await new Promise((resolve) => setImmediate(resolve));
    expect(mockStarts.map((start) => start.options.inputs?.subject)).toEqual([
      first.operationId,
      second.operationId,
    ]);
    expect(hookPipeline.listQueuedHookPipelines()).toEqual([]);
  },
);

it('L0-R2-56 cancels a workflow stranded by a daemon restart and starts the one behind it', async () => {
  const { first, second, boot, repair } = await strandWorkflows();
  const id = queueId(first);
  boot.stopDaemon();
  repair();
  await until(() => listed(id), 'the old recheck to finish');
  holdHookQueueRead(id);
  await boot.startDaemon();
  mockRuntime = boot.runtime;
  expect((await queueOperation(id)).status).toBe('paused');
  await expect(
    Promise.race([
      hookPipeline.cancelQueuedHookPipeline(id),
      new Promise((resolve) =>
        setTimeout(() => resolve('Cancel did not return'), 5_000),
      ),
    ]),
  ).resolves.toBe(true);
  expect((await queueOperation(id)).status).toBe('cancelled');
  expect(listed(id)).toBe(false);
  await until(
    () => !existsSync(join(dir, 'initiated-work', 'hook-queue', id + '.json')),
    'the saved workflow to be removed',
  );
  clearActivity();
  await until(
    async () => (await queueOperation(queueId(second))).status === 'completed',
    'the workflow behind it to start',
  );
  expect(mockStarts.map((start) => start.options.inputs?.subject)).toEqual([
    second.operationId,
  ]);
});

it('L0-R2-56 runs the next workflow when the new daemon finds the stranded one damaged', async () => {
  const { first, second, boot, repair } = await strandWorkflows();
  const id = queueId(first);
  boot.stopDaemon();
  repair();
  await until(() => listed(id), 'the old recheck to finish');
  writeFileSync(
    join(dir, 'initiated-work', 'hook-queue', id + '.json'),
    '{ damaged',
  );
  await boot.startDaemon();
  mockRuntime = boot.runtime;
  await until(
    async () => (await queueOperation(id)).status === 'failed',
    'the damaged workflow to end',
  );
  await until(() => !listed(id), 'the damaged workflow to leave the queue');
  clearActivity();
  await until(
    async () => (await queueOperation(queueId(second))).status === 'completed',
    'the workflow behind it to start',
  );
  expect(mockStarts.map((start) => start.options.inputs?.subject)).toEqual([
    second.operationId,
  ]);
});

it.each(['starts once after the path is repaired', 'can be cancelled'])(
  'CAN-9907 keeps a paused workflow whose saved path cannot be opened, lets the next one run, and it %s',
  async (ending) => {
    const { first, second, boot, repair } = await strandWorkflows();
    const id = queueId(first);
    const file = join(dir, 'initiated-work', 'hook-queue', id + '.json');
    boot.stopDaemon();
    repair();
    await until(() => listed(id), 'the old recheck to finish');
    renameSync(file, file + '.backup');
    mkdirSync(file);
    await boot.startDaemon();
    mockRuntime = boot.runtime;
    await until(
      () =>
        hookPipeline
          .listQueuedHookPipelines()
          .some(
            (entry) =>
              entry.queueId === id && entry.reasonLabel.includes('paused'),
          ),
      'the workflow to say why it waits',
    );
    expect((await queueOperation(id)).status).toBe('paused');
    await startsOnly(second);
    expect(listed(id)).toBe(true);
    expect(queueEvents('failed', id)).toEqual([]);
    if (ending === 'can be cancelled') {
      await expect(hookPipeline.cancelQueuedHookPipeline(id)).resolves.toBe(
        true,
      );
      await until(() => !listed(id), 'the cancelled workflow to leave');
      expect((await queueOperation(id)).status).toBe('cancelled');
      expect(queueEvents('cancelled', id)).toHaveLength(1);
      await drainNothing(1);
    } else {
      boot.stopDaemon();
      rmSync(file, { recursive: true });
      renameSync(file + '.backup', file);
      await boot.startDaemon();
      mockRuntime = boot.runtime;
      await startsOnly(second, first);
      await drainNothing(2);
      expect(hookPipeline.listQueuedHookPipelines()).toEqual([]);
    }
    expect(queueEvents('failed', id)).toEqual([]);
  },
);

it('CAN-9907 keeps a workflow that waits for a failed recheck when its saved path cannot be opened either, and cancels it', async () => {
  const { first, second, boot, failRead } = await strandWorkflows();
  const id = queueId(first);
  const file = join(dir, 'initiated-work', 'hook-queue', id + '.json');
  failRead();
  await until(() => listed(id), 'the workflow that waits for its recheck');
  boot.stopDaemon();
  renameSync(file, file + '.backup');
  mkdirSync(file);
  await boot.startDaemon();
  mockRuntime = boot.runtime;
  await until(
    () =>
      queueEvents('failed', id).length > 0 ||
      hookPipeline
        .listQueuedHookPipelines()
        .some(
          (entry) =>
            entry.queueId === id && entry.reasonLabel.includes('paused'),
        ),
    'the workflow to say why it waits',
  );
  expect((await queueOperation(id)).status).toBe('paused');
  expect(queueEvents('failed', id)).toEqual([]);
  await startsOnly(second);
  await expect(hookPipeline.cancelQueuedHookPipeline(id)).resolves.toBe(true);
  expect(listed(id)).toBe(false);
  expect((await queueOperation(id)).status).toBe('cancelled');
  expect(queueEvents('cancelled', id)).toHaveLength(1);
  await drainNothing(1);
});

async function recoverWithHost(): Promise<{
  host: HookQueueHost;
  first: Awaited<ReturnType<typeof runIdentity>>;
  second: Awaited<ReturnType<typeof runIdentity>>;
  ref: Parameters<HookQueueHost['release']>[0];
}> {
  const first = await runIdentity();
  const second = await runIdentity();
  await launch(first);
  await launch(second);
  mockRuntime.operations.close();
  mockRuntime = createTestInitiatedWork(dir);
  loadPipeline();
  const register = jest.spyOn(mockRuntime.hookQueue, 'registerHost');
  hookPipeline.registerHookPipelineQueueHost(() => null);
  const host = register.mock.calls[0]?.[1];
  if (!host) throw new Error('Missing the workflow queue host');
  await mockRuntime.operations.whenReconciled();
  const operation = await queueOperation(queueId(first));
  expect(operation.status).toBe('queued');
  return {
    host,
    first,
    second,
    ref: {
      kind: 'pipeline',
      operationId: operation.operationId,
      queueId: queueId(first),
      operation,
    },
  };
}

it('CAN-9907 drops a workflow that waits for its access check when core-daemon can no longer read it', async () => {
  const { host, first, second, ref } = await recoverWithHost();
  mockAccessChecks = 0;
  mockAccessDecisions.push({ allow: true }, TEMPORARY_FAILURE);
  let checked = false;
  mockBeforeAuthorization = (): Promise<void> => {
    if (mockAccessChecks === 2) {
      checked = true;
      mockActive = true;
    }
    return Promise.resolve();
  };
  clearActivity();
  await until(() => checked && mockReservations.size === 0);
  mockBeforeAuthorization = undefined;
  expect(listed(queueId(first))).toBe(true);
  await mockRuntime.hookQueue.finishFailed(
    ref.operationId,
    ref.queueId,
    'core.initiatedWork.hookQueue.startFailed',
    'The saved details could not be read.',
  );
  host.release(ref);
  await until(() => !listed(queueId(first)), 'the workflow to be dropped');
  expect(queueEvents('failed', queueId(first))).toHaveLength(1);
  clearActivity();
  await until(
    async () => (await queueOperation(queueId(second))).status === 'completed',
    'the workflow behind it to start',
  );
  expect(mockStarts.map((start) => start.options.inputs?.subject)).toEqual([
    second.operationId,
  ]);
  expect(hookPipeline.listQueuedHookPipelines()).toEqual([]);
});

it('CAN-9907 drops a workflow the app holds when core-daemon asks for it again and cannot read it', async () => {
  const { host, first, second, ref } = await recoverWithHost();
  host.reserve(ref);
  await drainNothing(0);
  expect(listed(queueId(first))).toBe(true);
  await mockRuntime.hookQueue.finishFailed(
    ref.operationId,
    ref.queueId,
    'core.initiatedWork.hookQueue.startFailed',
    'The saved details could not be read.',
  );
  host.release(ref);
  await until(() => !listed(queueId(first)), 'the workflow to be dropped');
  expect(queueEvents('failed', queueId(first))).toHaveLength(1);
  await startsOnly(second);
});

it('CAN-9907 never reports a cancelled workflow as failed while its cleanup is tried again', async () => {
  const { host, first, ref } = await recoverWithHost();
  const id = queueId(first);
  const offline = new Error('Connection closed');
  jest
    .spyOn(mockRuntime.hookQueue, 'removeCancelledPipelinePayload')
    .mockRejectedValueOnce(offline)
    .mockRejectedValueOnce(offline);
  await expect(hookPipeline.cancelQueuedHookPipeline(id)).rejects.toThrow(
    offline,
  );
  host.release(ref);
  await until(() => !listed(id), 'the cleanup');
  expect(queueEvents('failed', id)).toEqual([]);
  expect(queueEvents('cancelled', id)).toHaveLength(1);
  expect((await queueOperation(id)).status).toBe('cancelled');
});

it('round 5 cancels a released workflow after path repair and never resumes it', async () => {
  await bootRoutedWorkflow();
  const identity = await runIdentity();
  await launch(identity);
  const id = queueId(identity);
  const file = join(dir, 'initiated-work', 'hook-queue', id + '.json');
  renameSync(file, file + '.backup');
  mkdirSync(file);
  await bootRoutedWorkflow();
  await mockRuntime.operations.whenReconciled();
  expect((await queueOperation(id)).status).toBe('paused');
  expect(hookPipeline.listQueuedHookPipelines()).toEqual([]);
  rmSync(file, { recursive: true });
  renameSync(file + '.backup', file);
  await expect(hookPipeline.cancelQueuedHookPipeline(id)).resolves.toBe(true);
  expect((await queueOperation(id)).status).toBe('cancelled');
  await bootRoutedWorkflow();
  await mockRuntime.operations.whenReconciled();
  clearActivity();
  expect((await queueOperation(id)).status).toBe('cancelled');
  expect(mockRevalidate).not.toHaveBeenCalled();
  expect(mockStarts).toHaveLength(0);
});

it.each(['still holds it', 'no longer holds it'])(
  'round 5 cancels a workflow whose saved file cannot be read while the app %s, and never runs it after a repair',
  async (held) => {
    await bootRoutedWorkflow();
    const identity = await runIdentity();
    await launch(identity);
    const id = queueId(identity);
    const file = join(dir, 'initiated-work', 'hook-queue', id + '.json');
    renameSync(file, file + '.backup');
    mkdirSync(file);
    await bootRoutedWorkflow();
    await mockRuntime.operations.whenReconciled();
    expect((await queueOperation(id)).status).toBe('paused');
    expect(hookPipeline.listQueuedHookPipelines()).toEqual([]);
    if (held === 'no longer holds it')
      hookPipeline.hookPipelineTestExports.resetQueueForTests();
    await expect(hookPipeline.cancelQueuedHookPipeline(id)).resolves.toBe(true);
    expect((await queueOperation(id)).status).toBe('cancelled');
    await expect(hookPipeline.cancelQueuedHookPipeline(id)).resolves.toBe(
      false,
    );
    rmSync(file, { recursive: true });
    renameSync(file + '.backup', file);
    await bootRoutedWorkflow();
    await mockRuntime.operations.whenReconciled();
    clearActivity();
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect((await queueOperation(id)).status).toBe('cancelled');
    expect(mockRevalidate).not.toHaveBeenCalled();
    expect(mockStarts).toHaveLength(0);
  },
);

it.each(['pending read', 'retry wait'])(
  'round 5 preserves a started workflow on shutdown during a %s',
  async (phase) => {
    await bootRoutedWorkflow();
    const identity = await runIdentity();
    const id = queueId(identity);
    await launch(identity, undefined, mockLegacyRow.uuid);
    const operation = await queueOperation(id);
    await mockRuntime.operations.transition(operation.operationId, 'running');
    mockExecutionState = true;
    const file = join(dir, 'initiated-work', 'hook-queue', id + '.json');
    const saved = z
      .looseObject({
        payload: z.looseObject({ worktreeId: z.string() }),
      })
      .parse(JSON.parse(readFileSync(file, 'utf8')));
    saved.payload.worktreeId = mockLegacyRow.storageKey;
    const original = JSON.stringify(saved);
    writeFileSync(file, original);
    const entered = Promise.withResolvers<void>();
    const read = Promise.withResolvers<void>();
    mockWorktreeRead = async (): Promise<never> => {
      entered.resolve();
      if (phase === 'pending read') await read.promise;
      throw new Error('EIO');
    };
    const timer = jest.spyOn(AbortSignal, 'timeout');
    try {
      await bootRoutedWorkflow();
      await entered.promise;
      if (phase === 'retry wait')
        await until(() => timer.mock.calls.some(([ms]) => ms === 1000));
      mockRoute?.queue.stopRecovery?.();
      read.resolve();
      await new Promise((resolve) => setImmediate(resolve));
      expect((await queueOperation(id)).status).toBe('paused');
      expect(readFileSync(file, 'utf8')).toBe(original);
    } finally {
      read.resolve();
      timer.mockRestore();
    }
    mockWorktreeRead = undefined;
    mockRoute?.close();
    await mockRuntime.operations.whenReconciled();
    await bootRoutedWorkflow();
    await mockRuntime.operations.whenReconciled();
    expect(await queueOperation(id)).toMatchObject({
      status: 'completed',
      outcome: {
        kind: 'pipeline',
        executionId: operation.scope.executionId,
        result: 'started',
      },
    });
    expect(mockStarts).toHaveLength(0);
  },
);

it('round 5 backs off after a rejected final workflow check', async () => {
  const identity = await runIdentity();
  await launch(identity);
  await restart();
  const current = mockRevalidate.getMockImplementation();
  if (!current) throw new Error('Missing workflow revalidation');
  mockRevalidate.mockImplementationOnce(async (...args) => ({
    ...(await current(...args)),
    confirm: (): Promise<never> =>
      Promise.reject(new Error('Owner unavailable')),
  }));
  const timer = jest.spyOn(AbortSignal, 'timeout');
  try {
    clearActivity();
    await new Promise((resolve) => setImmediate(resolve));
    expect(timer).toHaveBeenCalledWith(1000);
    expect(mockRevalidate).toHaveBeenCalledTimes(2);
    expect(mockStarts).toHaveLength(0);
    await until(
      async () =>
        (await queueOperation(queueId(identity))).status === 'completed',
    );
    expect(mockStarts).toHaveLength(1);
  } finally {
    timer.mockRestore();
  }
});

it('round 2 cancels a waiting workflow through the desktop route and daemon host', async () => {
  await bootRoutedWorkflow();
  const identity = await runIdentity();
  await launch(identity);
  const id = queueId(identity);
  const path = join(dir, 'initiated-work', 'hook-queue', id + '.json');
  const entered = Promise.withResolvers<void>();
  const stopped = Promise.withResolvers<void>();
  mockRevalidate.mockImplementation(async (_op, _index, _kind, signal) => {
    entered.resolve();
    signal.addEventListener('abort', () => stopped.resolve(), { once: true });
    await stopped.promise;
    return { status: 'invalidated', message: 'Cancelled' };
  });
  await bootRoutedWorkflow();
  await entered.promise;
  expect((await queueOperation(id)).status).toBe('paused');
  expect(existsSync(path)).toBe(true);
  await expect(hookPipeline.cancelQueuedHookPipeline(id)).resolves.toBe(true);
  expect((await queueOperation(id)).status).toBe('cancelled');
  await stopped.promise;
  await mockRuntime.operations.whenReconciled();
  await until(() => !existsSync(path));
  clearActivity();
  expect(mockStarts).toHaveLength(0);
});

it('round 2 stops a workflow paused after it recovered but before its turn', async () => {
  const identity = await runIdentity();
  await launch(identity);
  await restart();
  const mark = jest.spyOn(mockRuntime.hookQueue, 'markStarting');
  mockRevalidate.mockResolvedValue({
    status: 'invalidated',
    message: 'Paused while waiting',
  });
  clearActivity();
  await until(async () =>
    ['failed', 'completed'].includes(
      (await queueOperation(queueId(identity))).status,
    ),
  );
  expect(mark).not.toHaveBeenCalled();
  expect(mockStarts).toHaveLength(0);
  expect((await queueOperation(queueId(identity))).error?.message).toBe(
    'Paused while waiting',
  );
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

it('CAN-9907 starts a recovered hook pipeline in the verified worktree when its old name could not be looked up', async () => {
  const identity = await runIdentity();
  await launch(identity);
  const valid = await mockRevalidate(
    await queueOperation(queueId(identity)),
    0,
    'pipeline',
    new AbortController().signal,
  );
  if (valid.status !== 'valid') throw new Error('No revalidation');
  const uuid = '5b0d7c1e-3a2f-5e4d-9c8b-7a6f5e4d3c2b';
  mockRevalidate.mockResolvedValue({
    ...valid,
    worktree: { uuid, displayName: 'renamed', storageKey: 'w' },
  });
  await restart();
  expect((await queueOperation(queueId(identity))).scope.worktreeId).toBe('w');
  clearActivity();
  await until(
    async () =>
      (await queueOperation(queueId(identity))).status === 'completed',
  );
  expect(mockStarts.map((start) => start.options.worktreeId)).toEqual([uuid]);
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

const OWNER_WAIT =
  "Couldn't read this project's owner. Trying again. You can cancel it.";
async function holdAfterRestart(identity: {
  operationId: string;
}): Promise<{ operationId: string; file: string; settle: () => void }> {
  const id = queueId(identity);
  const { operationId } = await queueOperation(id);
  const file = join(dir, 'hook-queue', `${id}.json`);
  const answer = mockRevalidate.getMockImplementation();
  let waiting = true;
  mockRevalidate.mockImplementation((...args) =>
    waiting && args[0].operationId === operationId
      ? Promise.reject(
          Object.assign(new Error(OWNER_WAIT), {
            name: 'OperationRecoveryUnavailableError',
          }),
        )
      : (answer?.(...args) ?? Promise.reject(new Error('No answer'))),
  );
  await restart();
  expect(await queueOperation(id)).toMatchObject({
    status: 'paused',
    error: null,
  });
  expect(existsSync(file)).toBe(true);
  expect(hookPipeline.listQueuedHookPipelines()).toContainEqual(
    expect.objectContaining({ queueId: id, reasonLabel: OWNER_WAIT }),
  );
  return {
    operationId,
    file,
    settle: (): void => {
      waiting = false;
    },
  };
}

it('CAN-9907: a recovered workflow that has to wait holds up no other one and starts once', async () => {
  const waits = await runIdentity();
  const ready = await runIdentity();
  await launch(waits);
  await launch(ready);
  const held = await holdAfterRestart(waits);
  clearActivity();
  await until(() => mockStarts.length === 1, 'the ready workflow');
  await until(
    async () => (await queueOperation(queueId(ready))).status === 'completed',
  );
  clearActivity();
  const later = await runIdentity();
  expect(await launch(later)).toMatchObject({ status: 'started' });
  expect((await queueOperation(queueId(waits))).status).toBe('paused');

  held.settle();
  clearActivity();
  await mockRuntime.operations.recoverAgain(held.operationId);
  await until(
    async () => (await queueOperation(queueId(waits))).status === 'completed',
    'the workflow that waited',
  );
  await until(() => !existsSync(held.file));
  clearActivity();
  expect(mockStarts.map((start) => start.options.inputs?.subject)).toEqual([
    ready.operationId,
    later.operationId,
    waits.operationId,
  ]);
  expect(hookPipeline.listQueuedHookPipelines()).toEqual([]);
});

it('CAN-9907: a recovered workflow that waits can be cancelled and never starts', async () => {
  const identity = await runIdentity();
  await launch(identity);
  const id = queueId(identity);
  const held = await holdAfterRestart(identity);
  expect(await hookPipeline.cancelQueuedHookPipeline(id)).toBe(true);
  expect((await queueOperation(id)).status).toBe('cancelled');
  expect(existsSync(held.file)).toBe(false);
  expect(hookPipeline.listQueuedHookPipelines()).toEqual([]);
  expect(mockSendToWindow).toHaveBeenLastCalledWith(null, expect.any(String), {
    type: 'cancelled',
    queueId: id,
  });
  held.settle();
  await restart();
  clearActivity();
  expect((await queueOperation(id)).status).toBe('cancelled');
  expect(mockStarts).toHaveLength(0);
});

it('CAN-9907: a recovered workflow that waits ends without a start once its hook is known to be paused', async () => {
  const identity = await runIdentity();
  await launch(identity);
  const id = queueId(identity);
  const held = await holdAfterRestart(identity);
  const message = 'This hook is paused in this worktree.';
  mockRevalidate.mockResolvedValue({ status: 'invalidated', message });
  clearActivity();
  await mockRuntime.operations.recoverAgain(held.operationId);
  await until(async () => (await queueOperation(id)).status === 'failed');
  await until(() => !existsSync(held.file));
  expect(mockSendToWindow).toHaveBeenLastCalledWith(
    null,
    expect.any(String),
    expect.objectContaining({ type: 'failed', queueId: id, error: message }),
  );
  expect(hookPipeline.listQueuedHookPipelines()).toEqual([]);
  expect(mockStarts).toHaveLength(0);
});

const PULL_REQUEST = { repository: 'acme/app', number: 42 };
const TRACKED_PULL_REQUEST = JSON.stringify({
  version: 1,
  provider: 'github',
  capturedAt: '2026-11-05T10:00:00Z',
  includesComments: false,
  includesReviews: false,
  includesReviewComments: false,
  repository: { owner: 'acme', name: 'app', fullName: 'acme/app' },
  pr: { id: 1, number: PULL_REQUEST.number },
});
function checkSavedPullRequest(): string {
  const replaced = {
    '../lib/hook-runner': { resumedHookRunBody: jest.fn() },
    '../lib/hook-initiated-work': {
      getHookInitiatedWork: (): unknown => ({
        sourceHead: (): Promise<null> => Promise.resolve(null),
      }),
      getHookFiring: (): unknown => ({
        recoveredGates: (): Promise<unknown[]> => Promise.resolve([]),
      }),
      getHookQueue: (): unknown => ({}),
      readWorktreePause: (): Promise<ReadonlySet<string>> =>
        Promise.resolve(new Set<string>()),
      resolveHookProjectOwner: (): Promise<unknown> =>
        Promise.resolve({ kind: 'personal' }),
    },
    '../lib/workspace-persistence': {
      readWorkspaceConfigDetailed: (): Promise<unknown> =>
        Promise.resolve({ authority: 'ok', config: {}, ownerMalformed: false }),
      readWorkspaceWorktreesDetailed: (): Promise<unknown> =>
        Promise.resolve({ authority: 'ok', worktrees: [{ uuid: 'w' }] }),
    },
    '../services/hooks-service': {
      resolveHookForRun: (): Promise<unknown> =>
        Promise.resolve({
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
  let file = '';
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
  for (const path of Object.keys(replaced)) jest.dontMock(path);
  mkdirSync(dirname(file), { recursive: true });
  return file;
}

it.each(['damaged', 'unreadable', 'incomplete', 'nameless'] as const)(
  'CAN-9907: a recovered workflow waits while its saved pull request is %s, then starts once',
  async (fault) => {
    const pullRequest = checkSavedPullRequest();
    try {
      const identity = await runIdentity(PULL_REQUEST);
      await launch(identity);
      const id = queueId(identity);
      const file = join(dir, 'hook-queue', `${id}.json`);
      const input = readFileSync(file, 'utf8');
      if (fault === 'unreadable') mkdirSync(pullRequest);
      else
        writeFileSync(
          pullRequest,
          {
            damaged: '{ damaged',
            incomplete: '{"version":1}',
            nameless: TRACKED_PULL_REQUEST.replace(
              ',"fullName":"acme/app"',
              '',
            ),
          }[fault],
        );
      await restart();
      clearActivity();
      const { operationId, status, error } = await queueOperation(id);
      expect({ status, error }).toEqual({ status: 'paused', error: null });
      expect(readFileSync(file, 'utf8')).toBe(input);
      expect(hookPipeline.listQueuedHookPipelines()).toContainEqual(
        expect.objectContaining({
          queueId: id,
          reasonLabel: "Couldn't read this hook's pull request. Trying again.",
        }),
      );
      expect(mockStarts).toHaveLength(0);

      rmSync(pullRequest, { recursive: true });
      writeFileSync(pullRequest, TRACKED_PULL_REQUEST);
      await mockRuntime.operations.recoverAgain(operationId);
      await until(
        async () => (await queueOperation(id)).status === 'completed',
        'the workflow that waited',
      );
      await until(() => !existsSync(file));
      clearActivity();
      expect(mockStarts.map((start) => start.options.inputs?.subject)).toEqual([
        identity.operationId,
      ]);
      expect(hookPipeline.listQueuedHookPipelines()).toEqual([]);
    } finally {
      rmSync(dirname(pullRequest), { recursive: true, force: true });
    }
  },
);

it.each([
  ['is gone', 'This pull request is no longer tracked.'],
  [
    'names another one',
    'This worktree now tracks another pull request than the one this hook fired for.',
  ],
])(
  'CAN-9907: a recovered workflow still ends when its saved pull request %s',
  async (change, message) => {
    const pullRequest = checkSavedPullRequest();
    try {
      const identity = await runIdentity(PULL_REQUEST);
      await launch(identity);
      const id = queueId(identity);
      const file = join(dir, 'hook-queue', `${id}.json`);
      if (change === 'names another one')
        writeFileSync(
          pullRequest,
          TRACKED_PULL_REQUEST.replace('"number":42', '"number":43'),
        );
      await restart();
      clearActivity();
      expect(await queueOperation(id)).toMatchObject({
        status: 'failed',
        error: { message },
      });
      await until(() => !existsSync(file));
      expect(mockStarts).toHaveLength(0);
    } finally {
      rmSync(dirname(pullRequest), { recursive: true, force: true });
    }
  },
);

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

it('CAN-10760: takes a workflow it was offered but could not start off the list', async () => {
  const identity = await runIdentity();
  await launch(identity);
  mockRevalidate.mockResolvedValue({
    status: 'invalidated',
    message: 'This hook was removed, so the queued work was not run.',
  });
  await restart();
  expect((await queueOperation(queueId(identity))).status).toBe('failed');
  expect(queueEvents('cancelled', queueId(identity))).toHaveLength(1);
  expect(hookPipeline.listQueuedHookPipelines()).toEqual([]);
});

it('CAN-10760: keeps a workflow handed back while another one starts, and starts it next', async () => {
  const returned = await runIdentity();
  await launch(returned);
  const id = queueId(returned);
  const operation = await queueOperation(id);
  const read = await new HookQueuePayloadStore({
    directory: (): string => join(dir, 'hook-queue'),
    writeFileAtomically: (): Promise<void> => Promise.resolve(),
    quarantine: (): Promise<void> => Promise.resolve(),
  }).read(id);
  if (read.status !== 'ok') throw new Error('Queued details missing');
  loadPipeline();
  const hosts: HookQueueHost[] = [];
  jest
    .spyOn(mockRuntime.hookQueue, 'registerHost')
    .mockImplementationOnce((_kind, host) => {
      hosts.push(host);
    });
  hookPipeline.registerHookPipelineQueueHost(() => null);
  const starting = await runIdentity();
  await launch(starting);
  const held = Promise.withResolvers<void>();
  mockBeforeStart = (): Promise<void> => held.promise;
  clearActivity();
  await until(() => mockStarts.length === 1);
  const ref = {
    kind: 'pipeline' as const,
    operationId: operation.operationId,
    queueId: id,
    operation,
  };
  hosts[0].reserve(ref);
  expect(await hosts[0].resume(ref, read.entry, Promise.resolve())).toEqual({
    status: 'queued',
  });
  held.resolve();
  await until(
    async () =>
      (await queueOperation(queueId(starting))).status === 'completed',
  );
  expect(
    hookPipeline.listQueuedHookPipelines().map((entry) => entry.queueId),
  ).toEqual([id]);
  clearActivity();
  await until(async () => (await queueOperation(id)).status === 'completed');
  expect(mockStarts.map((start) => start.options.inputs?.subject)).toEqual([
    starting.operationId,
    returned.operationId,
  ]);
});

it('CAN-10760: cancels a workflow the background service still keeps while its own run is active', async () => {
  const identity = await runIdentity();
  await launch(identity);
  const id = queueId(identity);
  const payload = join(dir, 'hook-queue', `${id}.json`);
  await restart(() => {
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
  });
  expect((await queueOperation(id)).status).toBe('paused');
  await expect(hookPipeline.cancelQueuedHookPipeline(id)).resolves.toBe(true);
  expect((await queueOperation(id)).status).toBe('cancelled');
  await until(() => !existsSync(payload));
  expect(
    mockSendToWindow.mock.calls.filter(
      ([, , event]) => event.type === 'cancelled',
    ),
  ).toEqual([[null, expect.any(String), { type: 'cancelled', queueId: id }]]);
  const next = await runIdentity();
  await launch(next);
  clearActivity();
  await until(() => mockStarts.length === 1);
  expect(mockStarts[0].options.inputs).toEqual({ subject: next.operationId });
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

async function restartDaemonOnly(): Promise<void> {
  const registered = jest.spyOn(mockRuntime.hookQueue, 'registerHost');
  hookPipeline.registerHookPipelineQueueHost(() => null);
  const host = registered.mock.calls[0]?.[1];
  registered.mockRestore();
  if (!host) throw new Error('The workflow queue host is missing.');
  mockRuntime.operations.close();
  mockRuntime = createTestInitiatedWork(dir);
  mockRuntime.hookQueue.registerHost('pipeline', host);
  await mockRuntime.operations.runAsOwner('desktop');
  await mockRuntime.operations.whenReconciled();
}

const waitingIds = (): string[] =>
  hookPipeline.listQueuedHookPipelines().map((entry) => entry.queueId);

it.each([
  ['after', true],
  ['before', false],
])(
  'L0-R2-58 keeps one entry when only core-daemon restarts and the workflow was queued %s the app registered with it',
  async (_when, registeredFirst) => {
    if (registeredFirst) await mockRuntime.operations.runAsOwner('desktop');
    const identity = await runIdentity();
    await launch(identity);
    await restartDaemonOnly();
    expect((await queueOperation(queueId(identity))).restart).toEqual(
      registeredFirst
        ? null
        : expect.objectContaining({ disposition: 'resumed' }),
    );
    expect(waitingIds()).toEqual([queueId(identity)]);
    clearActivity();
    await until(
      async () =>
        (await queueOperation(queueId(identity))).status === 'completed',
    );
    expect(mockStarts).toHaveLength(1);
  },
);

it('L0-R2-58 starts a workflow once when core-daemon restarts while it waits and its first start cannot be recorded', async () => {
  const identity = await runIdentity();
  await launch(identity);
  await restartDaemonOnly();
  const finish = jest
    .spyOn(mockRuntime.hookQueue, 'finishStarted')
    .mockRejectedValueOnce(new Error('Ledger unavailable'));
  clearActivity();
  await until(() => finish.mock.calls.length === 1);
  expect((await queueOperation(queueId(identity))).status).toBe('running');
  clearActivity();
  await until(() => waitingIds().length === 0);
  expect(mockStarts.map((start) => start.options.executionId)).toEqual([
    (await queueOperation(queueId(identity))).scope.executionId,
  ]);
});

it('L0-R2-58 keeps a workflow the daemon already resumed when the reply that queued it is lost', async () => {
  hookPipeline.registerHookPipelineQueueHost(() => null);
  const identity = await runIdentity();
  const enqueue = mockRuntime.hookQueue.enqueue.bind(mockRuntime.hookQueue);
  jest
    .spyOn(mockRuntime.hookQueue, 'enqueue')
    .mockImplementationOnce(async (request) => {
      await enqueue(request);
      await mockRuntime.operations.runAsOwner('desktop');
      await mockRuntime.operations.whenReconciled();
      throw new Error('Reply lost');
    });
  await expect(launch(identity)).rejects.toThrow('Reply lost');
  expect(waitingIds()).toEqual([queueId(identity)]);
  clearActivity();
  await until(
    async () =>
      (await queueOperation(queueId(identity))).status === 'completed',
  );
  expect(mockStarts).toHaveLength(1);
});

function registeredWorkflowHost(): HookQueueHost {
  const registered = jest.spyOn(mockRuntime.hookQueue, 'registerHost');
  hookPipeline.registerHookPipelineQueueHost(() => null);
  const host = registered.mock.calls[0]?.[1];
  registered.mockRestore();
  if (!host) throw new Error('The workflow queue host is missing.');
  return host;
}

async function reserveAgain(
  host: HookQueueHost,
  identity: { operationId: string },
): Promise<{ resume(): Promise<() => void> }> {
  const id = queueId(identity);
  const operation = await queueOperation(id);
  const { operationId } = operation;
  const ref = {
    kind: 'pipeline' as const,
    operationId,
    queueId: id,
    operation,
  };
  host.reserve(ref);
  return {
    resume: async (): Promise<() => void> => {
      const released = Promise.withResolvers<void>();
      await expect(
        host.resume(
          ref,
          {
            version: 1,
            kind: 'pipeline',
            queueId: id,
            runOperationId: identity.operationId,
            actionIndex: 0,
            revision: 1,
            savedAt: '2026-12-25T08:00:00Z',
            payload: null,
          },
          released.promise,
        ),
      ).resolves.toEqual({ status: 'queued' });
      return released.resolve;
    },
  };
}

async function drainNothing(expected: number): Promise<void> {
  clearActivity();
  await new Promise<void>((resolve) => setTimeout(resolve, 50));
  expect(mockStarts).toHaveLength(expected);
}

async function startsOnly(
  ...identities: { operationId: string }[]
): Promise<void> {
  clearActivity();
  const last = identities.at(-1);
  if (!last) throw new Error('No workflow is expected.');
  await until(
    async () => (await queueOperation(queueId(last))).status === 'completed',
  );
  expect(mockStarts.map((start) => start.options.inputs?.subject)).toEqual(
    identities.map((identity) => identity.operationId),
  );
}

it('CAN-9907 starts a reused workflow once, after the release of the latest request', async () => {
  const host = registeredWorkflowHost();
  const identity = await runIdentity();
  await launch(identity);
  const first = await reserveAgain(host, identity);
  await drainNothing(0);
  const releaseFirst = await first.resume();
  const second = await reserveAgain(host, identity);
  const releaseSecond = await second.resume();
  releaseFirst();
  await drainNothing(0);
  expect(waitingIds()).toEqual([queueId(identity)]);
  releaseSecond();
  await startsOnly(identity);
  await drainNothing(1);
  expect(waitingIds()).toEqual([]);
});

it.each(['before the resume', 'before the release'])(
  'CAN-9907 cancels a reused workflow %s and never starts it',
  async (when) => {
    const host = registeredWorkflowHost();
    const identity = await runIdentity();
    await launch(identity);
    const asked = await reserveAgain(host, identity);
    const release =
      when === 'before the release' ? await asked.resume() : undefined;
    await expect(
      Promise.race([
        hookPipeline.cancelQueuedHookPipeline(queueId(identity)),
        new Promise((resolve) =>
          setTimeout(() => resolve('Cancel did not return'), 5_000),
        ),
      ]),
    ).resolves.toBe(true);
    release?.();
    await drainNothing(0);
    expect((await queueOperation(queueId(identity))).status).toBe('cancelled');
    expect(waitingIds()).toEqual([]);
    expect(queueEvents('cancelled', queueId(identity))).toHaveLength(1);
    expect(queueEvents('failed', queueId(identity))).toEqual([]);
  },
);

it.each(['asked for again', 'left as it was'])(
  'CAN-9907 starts an older workflow (%s) while a newer one it holds waits to be resumed',
  async (older) => {
    const host = registeredWorkflowHost();
    const first = await runIdentity();
    const second = await runIdentity();
    await launch(first);
    await launch(second);
    if (older === 'asked for again') {
      const asked = await reserveAgain(host, first);
      const newer = await reserveAgain(host, second);
      const release = await asked.resume();
      release();
      await startsOnly(first);
      await drainNothing(1);
      (await newer.resume())();
    } else {
      const newer = await reserveAgain(host, second);
      await startsOnly(first);
      await drainNothing(1);
      (await newer.resume())();
    }
    await startsOnly(first, second);
  },
);

it('CAN-9907 waits for the release when a workflow is asked for again during its last check', async () => {
  const identity = await runIdentity();
  await launch(identity);
  mockRuntime.operations.close();
  mockRuntime = createTestInitiatedWork(dir);
  loadPipeline();
  const host = registeredWorkflowHost();
  await mockRuntime.operations.whenReconciled();
  const current = mockRevalidate.getMockImplementation();
  if (!current) throw new Error('Missing workflow revalidation');
  const entered = Promise.withResolvers<void>();
  const checked = Promise.withResolvers<void>();
  mockRevalidate.mockImplementationOnce(async (...args) => {
    entered.resolve();
    await checked.promise;
    return current(...args);
  });
  clearActivity();
  await entered.promise;
  const release = await (await reserveAgain(host, identity)).resume();
  checked.resolve();
  await drainNothing(0);
  expect(waitingIds()).toEqual([queueId(identity)]);
  release();
  await startsOnly(identity);
});

it('CAN-9907 starts a workflow asked for again while its access check waits', async () => {
  const host = registeredWorkflowHost();
  const identity = await runIdentity();
  await launch(identity);
  mockAccessDecisions.push(TEMPORARY_FAILURE);
  clearActivity();
  await until(() => mockAccessChecks === 1 && mockReservations.size === 0);
  const release = await (await reserveAgain(host, identity)).resume();
  await new Promise<void>((resolve) => setTimeout(resolve, 1_200));
  await drainNothing(0);
  release();
  await startsOnly(identity);
  expect(mockAccessChecks).toBe(2);
  expect(queueEvents('failed', queueId(identity))).toEqual([]);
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

it.each(['during the restart', 'just before it starts'])(
  'round 10 keeps a queued workflow through a temporary authorization failure %s',
  async (timing) => {
    const identity = await runIdentity();
    await launch(identity);
    const id = queueId(identity);
    if (timing === 'just before it starts') await restart();
    let asked = 0;
    mockBeforeAuthorization = (): Promise<void> => {
      asked += 1;
      return Promise.resolve();
    };
    mockAccessUnavailable = true;
    const restarting =
      timing === 'during the restart' ? restart() : Promise.resolve();
    clearActivity();
    await until(async () => {
      expect((await queueOperation(id)).status).not.toBe('failed');
      return asked > 1;
    });
    expect(mockStarts).toHaveLength(0);
    mockAccessUnavailable = false;
    await restarting;
    clearActivity();
    await until(async () => (await queueOperation(id)).status === 'completed');
    expect(mockStarts).toHaveLength(1);
    expect(mockStarts[0]?.options.inputs?.subject).toBe(identity.operationId);
    expect(mockReservations.size).toBe(0);
  },
);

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

it('CAN-10760: keeps showing a workflow the app still holds when core-daemon releases it', async () => {
  const registered = jest.spyOn(mockRuntime.hookQueue, 'registerHost');
  hookPipeline.registerHookPipelineQueueHost(() => null);
  const host = registered.mock.calls[0]?.[1];
  registered.mockRestore();
  if (!host) throw new Error('The workflow queue host is missing.');
  const identity = await runIdentity();
  await launch(identity);
  const id = queueId(identity);
  const operation = await queueOperation(id);
  const ref = {
    kind: 'pipeline' as const,
    operationId: operation.operationId,
    queueId: id,
    operation,
  };
  host.reserve(ref);
  host.release(ref);
  expect(waitingIds()).toEqual([id]);
  expect(queueEvents('cancelled', id)).toEqual([]);
});

const TEMPORARY_FAILURE = {
  allow: false,
  reason: 'unknown-provenance',
  transient: true,
};
function payloadPath(identity: { operationId: string }): string {
  return join(dir, 'hook-queue', `${queueId(identity)}.json`);
}
function queueEvents(type: string, id: string): unknown[] {
  return mockSendToWindow.mock.calls
    .map(([, , event]) => event)
    .filter((event) => event.type === type && event.queueId === id);
}

it('keeps the saved input of a queued workflow through temporary access failures and starts it once', async () => {
  const identity = await runIdentity();
  await launch(identity);
  mockAccessDecisions.push(TEMPORARY_FAILURE, TEMPORARY_FAILURE);
  clearActivity();
  await until(() => mockAccessChecks === 1 && mockReservations.size === 0);
  expect((await queueOperation(queueId(identity))).status).toBe('queued');
  expect(existsSync(payloadPath(identity))).toBe(true);
  expect(
    hookPipeline.listQueuedHookPipelines().map((entry) => entry.queueId),
  ).toEqual([queueId(identity)]);
  expect(mockStarts).toHaveLength(0);
  hookPipeline.hookPipelineTestExports.scheduleDrain();
  await until(
    async () =>
      (await queueOperation(queueId(identity))).status === 'completed',
  );
  await until(() => !existsSync(payloadPath(identity)));
  expect(mockAccessChecks).toBe(3);
  clearActivity();
  hookPipeline.hookPipelineTestExports.scheduleDrain();
  await new Promise<void>((resolve) => setTimeout(resolve, 50));
  expect(mockStarts.map((start) => start.options.inputs)).toEqual([
    { subject: identity.operationId },
  ]);
  expect(queueEvents('started', queueId(identity))).toHaveLength(1);
  expect(queueEvents('failed', queueId(identity))).toHaveLength(0);
});

it('runs a ready workflow while an earlier one waits for its access check', async () => {
  const first = await runIdentity();
  const second = await runIdentity();
  await launch(first);
  await launch(second);
  mockAccessDecisions.push(TEMPORARY_FAILURE);
  clearActivity();
  await until(() => mockStarts.length === 1);
  expect((await queueOperation(queueId(first))).status).toBe('queued');
  clearActivity();
  await until(
    async () => (await queueOperation(queueId(first))).status === 'completed',
  );
  expect(mockStarts.map((start) => start.options.inputs?.subject)).toEqual([
    second.operationId,
    first.operationId,
  ]);
});

it.each([0, 1])(
  'ends a queued workflow on a final refusal after %s temporary access failures',
  async (failures) => {
    const identity = await runIdentity();
    await launch(identity);
    for (let index = 0; index < failures; index++)
      mockAccessDecisions.push(TEMPORARY_FAILURE);
    mockAccessDecisions.push({ allow: false, reason: 'access-removed' });
    clearActivity();
    await until(() => queueEvents('failed', queueId(identity)).length === 1);
    expect(mockAccessChecks).toBe(failures + 1);
    expect(await queueOperation(queueId(identity))).toMatchObject({
      status: 'failed',
      error: { code: 'core.initiatedWork.hookQueue.startFailed' },
    });
    expect(existsSync(payloadPath(identity))).toBe(false);
    expect(hookPipeline.listQueuedHookPipelines()).toEqual([]);
    expect(mockStarts).toHaveLength(0);
  },
);

it('never starts a workflow cancelled while it waits for its access check', async () => {
  const identity = await runIdentity();
  await launch(identity);
  mockAccessDecisions.push(TEMPORARY_FAILURE);
  clearActivity();
  await until(() => mockAccessChecks === 1 && mockReservations.size === 0);
  await expect(
    hookPipeline.cancelQueuedHookPipeline(queueId(identity)),
  ).resolves.toBe(true);
  await new Promise<void>((resolve) => setTimeout(resolve, 1_200));
  expect((await queueOperation(queueId(identity))).status).toBe('cancelled');
  expect(existsSync(payloadPath(identity))).toBe(false);
  expect(mockAccessChecks).toBe(1);
  expect(mockStarts).toHaveLength(0);
});

it.each(['cancel', 'drain'])(
  'retries only the cleanup of a cancelled workflow and runs the next one meanwhile (%s)',
  async (stage) => {
    const first = await runIdentity();
    const next = await runIdentity();
    await launch(first);
    await launch(next);
    const { operations, hookQueue } = mockRuntime;
    const offline = new Error('Connection closed');
    const remove = jest
      .spyOn(hookQueue, 'removeCancelledPipelinePayload')
      .mockRejectedValueOnce(offline)
      .mockRejectedValueOnce(offline);
    if (stage === 'drain')
      jest
        .spyOn(operations, 'cancelQueuedPipeline')
        .mockRejectedValueOnce(offline);
    await expect(
      hookPipeline.cancelQueuedHookPipeline(queueId(first)),
    ).rejects.toThrow(offline);
    if (stage === 'drain') {
      const { operationId } = await queueOperation(queueId(first));
      await operations.cancelQueuedPipeline(operationId, queueId(first));
    }
    clearActivity();
    await until(() => mockStarts.length === 1);
    expect(mockStarts[0]?.options.inputs?.subject).toBe(next.operationId);
    expect(existsSync(payloadPath(first))).toBe(true);
    await until(() => hookPipeline.listQueuedHookPipelines().length === 0);
    expect(remove).toHaveBeenCalledTimes(3);
    expect(existsSync(payloadPath(first))).toBe(false);
    expect(queueEvents('cancelled', queueId(first))).toHaveLength(1);
    clearActivity();
    await new Promise<void>((resolve) => setTimeout(resolve, 50));
    expect(mockStarts).toHaveLength(1);
    expect((await queueOperation(queueId(first))).status).toBe('cancelled');
  },
);

it.each(['failed', 'cancelled', 'completed'] as const)(
  'CAN-10760: tells the window once that core-daemon already ended a queued workflow as %s',
  async (status) => {
    const identity = await runIdentity();
    await launch(identity);
    const id = queueId(identity);
    const { operationId } = await queueOperation(id);
    const error = {
      kind: 'failed_precondition',
      code: 'core.initiatedWork.hookQueue.invalidated',
      message:
        "This hook's workflow can no longer be loaded, so it was not run.",
      retry: { kind: 'never' },
    } as const;
    if (status === 'cancelled')
      await mockRuntime.operations.cancelQueuedPipeline(operationId, id);
    else
      await mockRuntime.operations.finish(operationId, {
        status,
        ...(status === 'failed' && { error }),
      });
    expect(waitingIds()).toEqual([id]);
    clearActivity();
    await until(() => waitingIds().length === 0);
    await new Promise<void>((resolve) => setTimeout(resolve, 50));
    expect(queueEvents('failed', id)).toMatchObject(
      status === 'failed'
        ? [{ error: error.message, entry: { queueId: id, worktreeId: 'w' } }]
        : [],
    );
    expect(queueEvents('cancelled', id)).toHaveLength(
      status === 'cancelled' ? 1 : 0,
    );
    expect(queueEvents('started', id)).toHaveLength(
      status === 'completed' ? 1 : 0,
    );
    expect(mockStarts).toHaveLength(0);
    expect(mockReservations.size).toBe(0);
  },
);

it('CAN-10760: asks again how a queued workflow ended when core-daemon could not be read', async () => {
  const identity = await runIdentity();
  await launch(identity);
  const id = queueId(identity);
  const { operationId } = await queueOperation(id);
  await mockRuntime.operations.finish(operationId, { status: 'completed' });
  const read = jest
    .spyOn(mockRuntime.hookQueue, 'getOperation')
    .mockRejectedValueOnce(new Error('offline'));
  clearActivity();
  await until(() => read.mock.calls.length === 1);
  expect(waitingIds()).toEqual([id]);
  await until(() => waitingIds().length === 0);
  expect(queueEvents('started', id)).toHaveLength(1);
  expect(queueEvents('failed', id)).toEqual([]);
  expect(mockStarts).toHaveLength(0);
  expect(mockReservations.size).toBe(0);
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

    expect(broadcast).toEqual([
      { epoch: 'epoch-shared', sequence: 57 },
      { epoch: 'epoch-shared', sequence: 1 },
      { epoch: 'epoch-shared', sequence: 2 },
    ]);

    stream2.push({
      epoch: 'epoch-shared',
      sequence: 3,
      groups: [restartedGroup],
    });
    await until(
      () => broadcast.some((entry) => entry.sequence === 3),
      'the streamed projection',
    );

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

        streams[0]?.end();
        await until(
          () => initializeCalls === 2 && releaseHeldInitialize !== null,
          'the restart initialize',
        );

        streams[1]?.end();
        await until(
          () => client.openStream.mock.calls.length === 3,
          'the third event stream',
        );
        releaseHeldInitialize?.();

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
