/**
 * CAN-8769 golden: on macOS and Linux Electron main answers
 * `worker.pipeline.execution.list` from both hosts, through the real
 * worker.pipeline adapter and route over a daemon session double. Both
 * pages, read with the same params and cursor, merge newest first with a
 * run on both hosts listed once as the daemon holds it, and the merged page
 * ends at a position cursor both hosts accept. Windows, a latched or
 * unreachable daemon, a host that can't be set up, a dropped session and a
 * lapsed lease read in process; any other refusal is the answer.
 */
import type * as CorePlatform from '@canopy/core-platform';

const mockGet = jest.fn<Promise<{ client: unknown }>, [unknown, unknown]>();
const mockFilesContext = jest.fn<Promise<unknown>, []>();
jest.mock('../electron-daemon-access', () => ({
  getElectronDaemonConnections: (): unknown => ({
    get: (caller: unknown, signal: unknown) => mockGet(caller, signal),
  }),
  getElectronDaemonFilesContext: (): Promise<unknown> => mockFilesContext(),
}));
const mockNoteFallback = jest.fn();
let mockLatched = false;
jest.mock('../electron-daemon-health', () => ({
  getElectronDaemonHealth: (): unknown => ({
    setConsumerEnabled: (): void => undefined,
    isLatched: (): boolean => mockLatched,
    noteFallback: (...args: unknown[]): void => {
      mockNoteFallback(...args);
    },
  }),
}));
let mockPlatform = 'darwin';
jest.mock('@canopy/core-platform', () => ({
  ...jest.requireActual<typeof CorePlatform>('@canopy/core-platform'),
  hostPlatformOperatingSystem: (): string => mockPlatform,
}));
jest.mock('../../execution-secrets/owner', () => ({
  getDesktopExecutionSecrets: (): unknown =>
    jest.requireActual<{ refusingExecutionSecretSource: unknown }>(
      '@canopy/core-runtime/node/execution-secrets',
    ).refusingExecutionSecretSource,
}));

import { CanopyClientError } from '@canopy/core-client';
import {
  CanopyOperationError,
  canopyPermissionDeniedError,
  createCanopyDispatcher,
  type CanopyHandlerContext,
} from '@canopy/core-runtime';
import {
  pipelineListQueryOf,
  pipelineListResultOf,
  type PipelineExecutionListPage,
  type PipelineExecutionListQuery,
  type PipelineExecutionWorker,
} from '@canopy/core-runtime/node/pipeline';
import {
  resetWorkCounters,
  snapshotWorkCounters,
} from '@canopy/desktop-shared/node/work-counters';
import {
  CANOPY_IN_PROCESS_WORKER_TARGET_ID,
  WORKER_PIPELINE_QUERY_DEFINITIONS,
  type CanopyCallerDescriptor,
  type WorkerPipelineExecution,
  type WorkerPipelineExecutionListParams,
  type WorkerPipelineExecutionListResult,
  type WorkerPipelineExecutionView,
} from '@canopy/protocol/canopy-core';
import { remoteBridgeCaller } from '../desktop-ipc-caller';
import { LOCAL_DESKTOP_AUTHORITY_ID } from '../desktop-runtime-identity';
import { markUnreachable } from '../electron-daemon-connection';
import { createWorkerPipelineAdapter } from '../worker-pipeline-adapter';

function run(
  executionId: string,
  minute: number,
  status: WorkerPipelineExecution['status'] = 'success',
): WorkerPipelineExecutionView {
  return {
    execution: {
      executionId,
      pipelineId: 'pipeline',
      name: executionId,
      status,
      runScope: 'worktree',
      definitionSource: 'project',
      owner: null,
      workspaceId: 'project',
      worktreeId: 'task',
      parentExecutionId: null,
      startedAt: `2026-12-02T10:${String(minute).padStart(2, '0')}:00.000Z`,
      completedAt: null,
      pendingPauseCount: 0,
      error: null,
    },
  };
}

// Electron main's runs and the daemon's. run-shared is on both: main still
// reads it as running while the daemon holds it settled. The tie pair shares
// a start time, so the execution id orders them.
const LOCAL = [
  run('run-a', 5),
  run('run-shared', 4, 'running'),
  run('run-c', 3),
  run('run-tie-a', 2),
  run('run-d', 1),
];
const DAEMON = [
  run('run-b', 6),
  run('run-shared', 4),
  run('run-tie-b', 2),
  run('run-e', 0),
];
const MERGED = [
  'run-b',
  'run-a',
  'run-shared',
  'run-c',
  'run-tie-b',
  'run-tie-a',
  'run-d',
  'run-e',
];

/** Newest first, then by execution id, both descending, as the store pages. */
function newestFirst(
  left: WorkerPipelineExecutionView,
  right: WorkerPipelineExecutionView,
): number {
  const time =
    Date.parse(right.execution.startedAt) -
    Date.parse(left.execution.startedAt);
  if (time !== 0) return time;
  const [a, b] = [left.execution.executionId, right.execution.executionId];
  return a === b ? 0 : a > b ? -1 : 1;
}

function pageOf(
  views: readonly WorkerPipelineExecutionView[],
  query: PipelineExecutionListQuery,
): PipelineExecutionListPage {
  const { after } = query;
  const cursor = after && {
    execution: {
      ...run(after.executionId, 0).execution,
      startedAt: after.startedAt,
    },
  };
  const rest = [...views]
    .sort(newestFirst)
    .filter((view) => cursor === null || newestFirst(cursor, view) < 0);
  return {
    executions: rest.slice(0, query.limit),
    more: rest.length > query.limit,
  };
}

function unused(): Promise<never> {
  return Promise.reject(new Error('Not used by a list.'));
}

/** Each page query Electron main's worker read. */
const inProcessQueries: PipelineExecutionListQuery[] = [];
const worker: PipelineExecutionWorker = {
  start: unused,
  control: unused,
  sweep: unused,
  checkpoint: unused,
  cancel: unused,
  get: unused,
  inspect: unused,
  observe: (): null => null,
  list: (query) => {
    inProcessQueries.push(query);
    return Promise.resolve(pageOf(LOCAL, query));
  },
};

/** The daemon session double: each list it got, and how it answers. */
const daemonQueries: Array<{ name: string; params: unknown }> = [];
let daemonAnswer: (
  params: WorkerPipelineExecutionListParams,
) => Promise<WorkerPipelineExecutionListResult>;

/** The daemon's real list handler shape over its own runs. */
function daemonPage(
  params: WorkerPipelineExecutionListParams,
): Promise<WorkerPipelineExecutionListResult> {
  let page: PipelineExecutionListPage;
  try {
    page = pageOf(
      DAEMON,
      pipelineListQueryOf(params, CANOPY_IN_PROCESS_WORKER_TARGET_ID),
    );
  } catch (error) {
    if (!(error instanceof CanopyOperationError)) throw error;
    return Promise.reject(new CanopyClientError(error.payload));
  }
  return Promise.resolve(pipelineListResultOf(page));
}

function sessionWith(signal: AbortSignal): unknown {
  return {
    signal,
    query: (
      name: string,
      params: WorkerPipelineExecutionListParams,
    ): Promise<unknown> => {
      daemonQueries.push({ name, params });
      return daemonAnswer(params);
    },
  };
}

/** Main's own renderer window, the one caller the route may send. */
const WINDOW_CALLER: CanopyCallerDescriptor = {
  principalId: 'local-desktop-user',
  clientInstanceId: 'electron-web-contents:1',
  authorityId: LOCAL_DESKTOP_AUTHORITY_ID,
  interfaceKind: 'desktop',
  grants: ['worker.pipeline.read'],
};

function context(
  caller: CanopyCallerDescriptor = WINDOW_CALLER,
): CanopyHandlerContext {
  return {
    requestId: 'list',
    caller,
    metadata: {},
    signal: new AbortController().signal,
  };
}

const adapter = createWorkerPipelineAdapter(() => Promise.resolve(worker));
function list(
  params: WorkerPipelineExecutionListParams = {},
  caller: CanopyCallerDescriptor = WINDOW_CALLER,
): Promise<WorkerPipelineExecutionListResult> {
  return Promise.resolve(
    adapter.queries['worker.pipeline.execution.list'](params, context(caller)),
  );
}
function ids(result: WorkerPipelineExecutionListResult): string[] {
  return result.executions.map(({ execution }) => execution.executionId);
}
function routes(): Record<string, number> {
  return Object.fromEntries(
    Object.entries(snapshotWorkCounters().route).filter(([key]) =>
      key.startsWith('pipelines.'),
    ),
  );
}

beforeEach(() => {
  resetWorkCounters();
  inProcessQueries.length = 0;
  daemonQueries.length = 0;
  mockNoteFallback.mockReset();
  mockLatched = false;
  mockPlatform = 'darwin';
  mockFilesContext
    .mockReset()
    .mockResolvedValue({ authorityId: 'local', canonicalDataRoot: '/data' });
  mockGet.mockReset();
  mockGet.mockResolvedValue({
    client: sessionWith(new AbortController().signal),
  });
  daemonAnswer = daemonPage;
});

describe('desktop pipeline execution list on both hosts (CAN-8769)', () => {
  it.each(['darwin', 'linux'])(
    "merges both hosts' runs newest first, a shared run once as the daemon holds it (%s)",
    async (platform) => {
      mockPlatform = platform;
      const result = await list();
      expect(ids(result)).toEqual(MERGED);
      expect(
        result.executions.find(
          ({ execution }) => execution.executionId === 'run-shared',
        )?.execution.status,
      ).toBe('success');
      expect(result.nextCursor).toBeNull();
      expect(daemonQueries).toEqual([
        { name: 'worker.pipeline.execution.list', params: {} },
      ]);
      expect(inProcessQueries).toHaveLength(1);
      expect(routes()).toEqual({ 'pipelines.list.daemon.served': 1 });
    },
  );

  it('pages to the end with no run lost or repeated, though the hosts hold different counts', async () => {
    const seen: string[][] = [];
    let cursor: string | undefined;
    do {
      const result = await list({ limit: 3, ...(cursor && { cursor }) });
      seen.push(ids(result));
      cursor = result.nextCursor ?? undefined;
    } while (cursor);
    expect(seen).toEqual([
      ['run-b', 'run-a', 'run-shared'],
      ['run-c', 'run-tie-b', 'run-tie-a'],
      ['run-d', 'run-e'],
    ]);
  });

  it('answers a null nextCursor only when nothing is left on either host', async () => {
    const exact = await list({ limit: 8 });
    expect(ids(exact)).toEqual(MERGED);
    expect(exact.nextCursor).toBeNull();
    const short = await list({ limit: 7 });
    expect(ids(short)).toEqual(MERGED.slice(0, 7));
    expect(short.nextCursor).not.toBeNull();
    const rest = await list({ limit: 7, cursor: short.nextCursor ?? '' });
    expect(ids(rest)).toEqual(['run-e']);
    expect(rest.nextCursor).toBeNull();
  });

  it('sends the filters, detail, limit and cursor unchanged to both hosts', async () => {
    const first = await list({ limit: 2 });
    const params: WorkerPipelineExecutionListParams = {
      scope: { workspaceId: 'project', worktreeId: 'task' },
      owner: 'personal',
      pipelineId: 'pipeline',
      runScopes: ['worktree'],
      statuses: ['success', 'running'],
      detail: true,
      limit: 2,
      cursor: first.nextCursor ?? '',
    };
    daemonQueries.length = 0;
    inProcessQueries.length = 0;
    await list(params);
    expect(daemonQueries).toEqual([
      { name: 'worker.pipeline.execution.list', params },
    ]);
    expect(inProcessQueries).toEqual([
      expect.objectContaining({
        workspaceId: 'project',
        worktreeId: 'task',
        owner: 'personal',
        pipelineId: 'pipeline',
        runScopes: ['worktree'],
        statuses: ['success', 'running'],
        detail: true,
        limit: 2,
        after: { startedAt: '2026-12-02T10:05:00.000Z', executionId: 'run-a' },
      }),
    ]);
  });

  it("lists the target both hosts serve, and answers the daemon's refusal for another", async () => {
    await expect(
      list({ scope: { targetId: CANOPY_IN_PROCESS_WORKER_TARGET_ID } }),
    ).resolves.toMatchObject({ nextCursor: null });
    await expect(
      list({ scope: { targetId: 'another-worker' } }),
    ).rejects.toMatchObject({
      payload: {
        kind: 'capability_unavailable',
        code: 'worker.pipeline.targetUnavailable',
      },
    });
  });

  const LOCAL_ONLY = ['run-a', 'run-shared', 'run-c', 'run-tie-a', 'run-d'];

  it('lists in process only on Windows, asking the daemon nothing', async () => {
    mockPlatform = 'win32';
    expect(ids(await list())).toEqual(LOCAL_ONLY);
    expect(mockGet).not.toHaveBeenCalled();
    expect(routes()).toEqual({ 'pipelines.list.direct': 1 });
  });

  it('lists in process only while the daemon is latched unreachable, asking it nothing', async () => {
    mockLatched = true;
    expect(ids(await list())).toEqual(LOCAL_ONLY);
    expect(mockGet).not.toHaveBeenCalled();
    expect(routes()).toEqual({ 'pipelines.list.direct': 1 });
  });

  it('lists in process when the daemon is unreachable, and notes the fallback', async () => {
    mockGet.mockRejectedValue(
      markUnreachable(new Error('down'), 'connection_lost'),
    );
    expect(ids(await list())).toEqual(ids(await listLocal()));
    expect(mockNoteFallback).toHaveBeenCalledWith(
      'pipelines',
      'connection_lost',
    );
    expect(routes()).toEqual({ 'pipelines.list.daemon.fallback': 1 });
  });

  it('lists in process when the daemon host cannot be set up, and notes the fallback', async () => {
    mockFilesContext.mockRejectedValue(new Error('no prepared data root'));
    expect(ids(await list())).toEqual(ids(await listLocal()));
    expect(mockGet).not.toHaveBeenCalled();
    expect(mockNoteFallback).toHaveBeenCalledWith(
      'pipelines',
      'host_unavailable',
    );
    expect(routes()).toEqual({ 'pipelines.list.daemon.fallback': 1 });
  });

  it('lists in process when the session closes under the read', async () => {
    const dropped = new AbortController();
    mockGet.mockResolvedValue({ client: sessionWith(dropped.signal) });
    daemonAnswer = (): Promise<never> => {
      dropped.abort();
      return Promise.reject(new Error('closed'));
    };
    expect(ids(await list())).toEqual(ids(await listLocal()));
    expect(mockNoteFallback).toHaveBeenCalledWith(
      'pipelines',
      'connection_lost',
    );
  });

  it('lists in process when the daemon refuses the read for a lapsed lease', async () => {
    daemonAnswer = (): Promise<never> =>
      Promise.reject(
        new CanopyClientError({
          kind: 'not_found',
          message:
            'This operation requires a live client lease on this connection.',
          retry: { kind: 'never' },
        }),
      );
    expect(ids(await list())).toEqual(ids(await listLocal()));
    expect(routes()).toEqual({ 'pipelines.list.daemon.fallback': 1 });
  });

  it("answers the daemon's refusal, never a page from one host alone", async () => {
    daemonAnswer = (): Promise<never> =>
      Promise.reject(
        new CanopyClientError(
          canopyPermissionDeniedError('Not allowed.').payload,
        ),
      );
    await expect(list()).rejects.toMatchObject({
      payload: { kind: 'permission_denied' },
    });
    expect(routes()).toEqual({ 'pipelines.list.daemon.refused': 1 });
  });
});

/** Electron main's own page, as the route reads it in process. */
async function listLocal(): Promise<WorkerPipelineExecutionListResult> {
  return pipelineListResultOf(
    await worker.list(
      pipelineListQueryOf({}, CANOPY_IN_PROCESS_WORKER_TARGET_ID),
    ),
  );
}

describe('daemon-held runs, listed for every caller holding the read grant', () => {
  const READ_GRANTS: CanopyCallerDescriptor['grants'] = [
    'worker.pipeline.read',
  ];
  const BRIDGE = remoteBridgeCaller(
    { controllerDeviceId: 'phone-1', bridgeId: 7 },
    READ_GRANTS,
  );

  it.each([
    ["a remote device's bridge", BRIDGE],
    [
      'an agent action',
      {
        ...WINDOW_CALLER,
        clientInstanceId: 'agent-action:chat-1',
        interfaceKind: 'mcp',
        grants: READ_GRANTS,
      },
    ],
  ] as Array<[string, CanopyCallerDescriptor]>)(
    "lists both hosts' runs for %s, as main's window gets them",
    async (_label, caller) => {
      expect(ids(await list({}, caller))).toEqual(MERGED);
      expect(daemonQueries).toEqual([
        { name: 'worker.pipeline.execution.list', params: {} },
      ]);
      expect(routes()).toEqual({ 'pipelines.list.daemon.served': 1 });
    },
  );

  it('pages a bridge through both hosts with a cursor', async () => {
    const first = await list({ limit: 3 }, BRIDGE);
    expect(ids(first)).toEqual(['run-b', 'run-a', 'run-shared']);
    const next = await list(
      { limit: 3, cursor: first.nextCursor ?? undefined },
      BRIDGE,
    );
    expect(ids(next)).toEqual(['run-c', 'run-tie-b', 'run-tie-a']);
    expect(daemonQueries).toHaveLength(2);
  });

  it('refuses a caller without the read grant before anything is listed', async () => {
    const dispatcher = createCanopyDispatcher({
      profile: 'worker',
      definitions: {
        queries: {
          'worker.pipeline.execution.list':
            WORKER_PIPELINE_QUERY_DEFINITIONS['worker.pipeline.execution.list'],
        },
        instructions: {},
        streams: {},
      },
      handlers: {
        queries: {
          'worker.pipeline.execution.list':
            adapter.queries['worker.pipeline.execution.list'],
        },
        instructions: {},
        streams: {},
      },
    });
    const caller = remoteBridgeCaller(
      { controllerDeviceId: 'phone-1', bridgeId: 7 },
      [],
    );

    await expect(
      dispatcher.query('worker.pipeline.execution.list', {}, { caller }),
    ).rejects.toMatchObject({ payload: { kind: 'permission_denied' } });
    expect(mockGet).not.toHaveBeenCalled();
    expect(daemonQueries).toEqual([]);
    expect(inProcessQueries).toEqual([]);
    expect(routes()).toEqual({});
  });
});
