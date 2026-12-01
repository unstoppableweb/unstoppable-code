import { CanonicalCoreError } from '../../../../../../../packages/core-client/src/__tests__/fixtures/canonical-core';
import { FakeLeaseCore } from '../../../../../../../packages/core-client/src/__tests__/fixtures/lease-core';
import { createHttpTestServer } from '../../../../../../../packages/core-transport/src/__tests__/fixtures/http-pair';
import type { CanopyErrorPayload } from '@canopy/protocol/canopy-core';
import {
  createWebCoreConnection,
  type WebCoreConnection,
} from '@/lib/web-core-client/web-core-connection';
import { readChatTasksForReconcile } from '../cloud-agent-task-reconciler';
import {
  CloudAgentTaskStopError,
  readCloudAgentTaskControls,
  requestCloudAgentTaskStop,
  requestCloudAgentTaskStopAll,
} from '../cloud-agent-task-stop-requests';
import {
  CloudBackgroundWorkExtendError,
  requestCloudBackgroundWorkExtend,
} from '../cloud-background-work-store';
import {
  CloudSubagentReadError,
  readCloudChatAgentTasks,
  readCloudChatSubagentTasks,
  readCloudSubagentRoots,
  readCloudTaskTranscriptPage,
} from '../cloud-subagent-reads';
import { requestCloudWakeResume } from '../cloud-wake-store';
import { parseCoreAgentTask } from '@/lib/cloud/core-wire';

// The browser's agent task reads and commands (CAN-6107): with a web core
// connection (canopy-web-core-client on) they go over core.chat.agentTask.*,
// agentWork.get, backgroundWork.extend and wake.resume on the real browser
// connection against a test web core, answering what their routes answer;
// without one, over their /api/cloud routes, unchanged.

const CHAT = '11111111-1111-4111-8111-111111111111';
const LOCAL_CHAT = `cloud:${CHAT}`;
const WORKTREE = '22222222-2222-4222-8222-222222222222';
const TASK = '33333333-3333-4333-8333-333333333333';
const OTHER_TASK = '44444444-4444-4444-8444-444444444444';

const TASK_ROW = {
  taskId: TASK,
  stateVersion: '3',
  kind: 'subagent',
  status: 'running',
  title: 'Survey the repo',
  createdAt: '2026-11-10T00:00:00.000Z',
  usage: {
    inputTokens: 10,
    inputTokenDetails: { cacheReadTokens: 4 },
    outputTokenDetails: { reasoningTokens: 2 },
  },
};
// The web core sends each row as it parsed it from Core, as JSON.
function sentRow(): unknown {
  const parsed = parseCoreAgentTask(TASK_ROW);
  if (!parsed.ok) throw new Error('fixture row did not parse');
  const sent: unknown = JSON.parse(JSON.stringify(parsed.value));
  return sent;
}
const SENT_ROW = sentRow();
const ROOT = {
  chatId: CHAT,
  title: 'Root',
  closed: false,
  subagentTotal: 2,
  subagentLive: 1,
  backgroundLive: 0,
  lastActivityAt: '2026-11-10T00:00:00.000Z',
};
const MESSAGE = {
  id: 'message-1',
  role: 'assistant',
  content: [{ type: 'text', text: 'Done.' }],
  createdAt: '2026-11-10T00:00:00.000Z',
};
const BACKGROUND_WORK = {
  liveTaskCount: 1,
  capExpiresAt: '2026-11-10T01:00:00.000Z',
  warnAt: '2026-11-10T00:50:00.000Z',
  extendable: true,
};

const routes: { path: string; method: string }[] = [];
jest.mock('@/lib/backend-api/base', () => ({
  backendApiUrl: (path: string) => `https://example.com/api${path}`,
  fetchBackendUrl: (path: string, init: RequestInit): Promise<Response> => {
    routes.push({ path, method: init.method ?? 'GET' });
    const body: unknown = path.includes('/subagent-roots')
      ? { available: true, roots: [ROOT] }
      : path.includes('/transcript')
        ? { available: true, messages: [], events: [], before: null }
        : path.endsWith('/controls')
          ? { stop: true, stopAll: false }
          : path.endsWith('/stop-all')
            ? { stopped: [TASK], sessionEnded: false }
            : path.endsWith('/stop')
              ? { outcome: 'stopped' }
              : path.endsWith('/extend')
                ? BACKGROUND_WORK
                : path.endsWith('/wake/resume')
                  ? { wakeParked: null }
                  : { available: true, tasks: [TASK_ROW], nextCursor: null };
    return Promise.resolve(Response.json(body));
  },
}));

const calls: { method: string; params: Record<string, unknown> }[] = [];
const refusals = new Map<string, CanopyErrorPayload>();
const owners: WebCoreConnection[] = [];

const RESULTS: Record<string, (params: Record<string, unknown>) => unknown> = {
  'core.chat.agentTask.list': (params) => ({
    tasks: [SENT_ROW],
    // Two pages for the subagent list, so the cursor is passed back.
    nextCursor:
      params.kind === 'subagent' && params.cursor === undefined
        ? 'page-2'
        : null,
    snapshotId: 'snapshot-1',
  }),
  'core.chat.agentTask.transcript.page': () => ({
    task: SENT_ROW,
    messages: [MESSAGE],
    events: [],
    before: 'older',
  }),
  'core.chat.agentWork.get': () => ({
    controls: { stop: true, stopAll: true },
    backgroundWork: null,
    wakeParked: null,
  }),
  'core.chat.agentTask.stop': (params) =>
    params.taskId === undefined
      ? { stopped: [TASK], alreadyFinished: [OTHER_TASK], sessionEnded: true }
      : { outcome: 'already-finished' },
  'core.chat.backgroundWork.extend': () => BACKGROUND_WORK,
  'core.chat.wake.resume': () => ({ wakeParked: null }),
  'core.chat.agentTask.roots.list': () => ({ roots: [ROOT] }),
};

function open(): WebCoreConnection {
  const core = new FakeLeaseCore();
  const http = createHttpTestServer((server) => {
    core.serve(server, {
      handlers: Object.fromEntries(
        Object.entries(RESULTS).map(([method, result]) => [
          method,
          async (params: Record<string, unknown>): Promise<unknown> => {
            calls.push({ method, params });
            const refusal = refusals.get(method);
            if (refusal) throw new CanonicalCoreError(refusal);
            return result(params);
          },
        ]),
      ),
      initialize: {
        capabilities: {
          operations: [
            'core.client.lease.acquire',
            'core.client.lease.renew',
            'core.client.lease.release',
            ...Object.keys(RESULTS),
          ],
          events: [],
          streams: [],
        },
        runtime: {
          runtimeId: 'helm-release',
          hostId: 'cluster',
          authorityId: 'web-core-authority',
          profile: 'core+worker',
          daemonEpoch: 'web-core-cursor-1',
          protocolVersions: [1],
          state: 'ready',
          buildVersion: 'test',
        },
      },
    });
    return true;
  });
  const owner = createWebCoreConnection({
    fetch: (path, init) => http.fetch(`/api${path}`, init),
  });
  owners.push(owner);
  return owner;
}

function online(owner: WebCoreConnection): Promise<WebCoreConnection> {
  return new Promise((resolve) => {
    if (owner.getSnapshot().state === 'online') return resolve(owner);
    const stop = owner.subscribe(() => {
      if (owner.getSnapshot().state !== 'online') return;
      stop();
      resolve(owner);
    });
  });
}

function refuse(
  method: string,
  kind: CanopyErrorPayload['kind'],
  extra: Partial<CanopyErrorPayload> = {},
): void {
  refusals.set(method, {
    kind,
    message: `refused ${kind}`,
    retry: { kind: 'never' },
    ...extra,
  });
}

const sent = () =>
  calls.map(({ method, params }) => {
    const { _meta, ...rest } = params;
    return { method, params: rest, ...(_meta === undefined ? {} : { _meta }) };
  });

beforeEach(() => {
  calls.length = 0;
  routes.length = 0;
  refusals.clear();
});

afterEach(async () => {
  await Promise.all(owners.splice(0).map((owner) => owner.close()));
});

describe('cloud agent task reads and commands over the web core (CAN-6107)', () => {
  it('reads every subagent task page over agentTask.list, passing the cursor back', async () => {
    const webCore = await online(open());
    const read = await readCloudChatSubagentTasks(CHAT, undefined, webCore);
    expect(read).toMatchObject({
      kind: 'ok',
      value: { complete: true },
    });
    expect(read.kind === 'ok' ? read.value.tasks : []).toEqual([
      expect.objectContaining({ taskId: TASK }),
      expect.objectContaining({ taskId: TASK }),
    ]);
    // The row keeps what the web core parsed: its times and its usage.
    expect(read.kind === 'ok' ? read.value.tasks[0] : undefined).toMatchObject({
      createdAtMs: Date.parse('2026-11-10T00:00:00.000Z'),
      usage: { inputTokens: 10, cacheReadTokens: 4, reasoningTokens: 2 },
    });
    expect(sent()).toEqual([
      {
        method: 'core.chat.agentTask.list',
        params: { chatId: CHAT, kind: 'subagent' },
      },
      {
        method: 'core.chat.agentTask.list',
        params: { chatId: CHAT, kind: 'subagent', cursor: 'page-2' },
      },
    ]);
    expect(routes).toEqual([]);
  });

  it('reads named tasks with taskIds and answers capability_unavailable as unavailable', async () => {
    const webCore = await online(open());
    await expect(
      readCloudChatAgentTasks(
        CHAT,
        { status: 'all', taskIds: [TASK, OTHER_TASK] },
        undefined,
        webCore,
      ),
    ).resolves.toEqual({
      kind: 'ok',
      value: [expect.objectContaining({ taskId: TASK })],
    });
    expect(sent()).toEqual([
      {
        method: 'core.chat.agentTask.list',
        params: { chatId: CHAT, status: 'all', taskIds: [TASK, OTHER_TASK] },
      },
    ]);
    refuse('core.chat.agentTask.list', 'capability_unavailable', {
      details: { reason: 'agent_tasks_off' },
    });
    await expect(
      readCloudChatAgentTasks(CHAT, { status: 'live' }, undefined, webCore),
    ).resolves.toEqual({ kind: 'unavailable' });
    expect(routes).toEqual([]);
  });

  it('gives the reconciler the route’s 404 for not_found, so it leaves the chat alone', async () => {
    const webCore = await online(open());
    refuse('core.chat.agentTask.list', 'not_found');
    await expect(
      readChatTasksForReconcile(LOCAL_CHAT, { status: 'live' }, webCore),
    ).resolves.toBeNull();
    refuse('core.chat.agentTask.list', 'invalid_argument');
    await expect(
      readCloudChatAgentTasks(CHAT, { status: 'live' }, undefined, webCore),
    ).rejects.toEqual(new CloudSubagentReadError(400));
    expect(routes).toEqual([]);
  });

  it('pages a task transcript with the opaque before, dropping the extra task', async () => {
    const webCore = await online(open());
    const read = await readCloudTaskTranscriptPage(
      CHAT,
      TASK,
      'newer',
      undefined,
      webCore,
    );
    expect(read).toMatchObject({
      kind: 'ok',
      value: { before: 'older', messageRowIds: ['message-1'] },
    });
    await readCloudTaskTranscriptPage(CHAT, TASK, null, undefined, webCore);
    expect(sent()).toEqual([
      {
        method: 'core.chat.agentTask.transcript.page',
        params: { chatId: CHAT, taskId: TASK, before: 'newer' },
      },
      {
        method: 'core.chat.agentTask.transcript.page',
        params: { chatId: CHAT, taskId: TASK },
      },
    ]);
    refuse('core.chat.agentTask.transcript.page', 'capability_unavailable');
    await expect(
      readCloudTaskTranscriptPage(CHAT, TASK, null, undefined, webCore),
    ).resolves.toEqual({ kind: 'unavailable' });
    expect(routes).toEqual([]);
  });

  it('lists subagent roots, unavailable for capability_unavailable and the route’s 404 for not_found', async () => {
    const webCore = await online(open());
    await expect(
      readCloudSubagentRoots(WORKTREE, undefined, webCore),
    ).resolves.toEqual({
      kind: 'ok',
      value: [
        {
          chatId: CHAT,
          title: 'Root',
          closed: false,
          subagentTotal: 2,
          subagentLive: 1,
          backgroundLive: 0,
          lastActivityAtMs: Date.parse('2026-11-10T00:00:00.000Z'),
        },
      ],
    });
    expect(sent()).toEqual([
      {
        method: 'core.chat.agentTask.roots.list',
        params: { worktreeId: WORKTREE },
      },
    ]);
    refuse('core.chat.agentTask.roots.list', 'capability_unavailable');
    await expect(
      readCloudSubagentRoots(WORKTREE, undefined, webCore),
    ).resolves.toEqual({ kind: 'unavailable' });
    refuse('core.chat.agentTask.roots.list', 'not_found');
    await expect(
      readCloudSubagentRoots(WORKTREE, undefined, webCore),
    ).rejects.toEqual(new CloudSubagentReadError(404));
    expect(routes).toEqual([]);
  });

  it('reads stop controls from agentWork.get', async () => {
    const webCore = await online(open());
    await expect(
      readCloudAgentTaskControls(LOCAL_CHAT, webCore),
    ).resolves.toEqual({ stop: true, stopAll: true });
    expect(sent()).toEqual([
      { method: 'core.chat.agentWork.get', params: { chatId: CHAT } },
    ]);
    refuse('core.chat.agentWork.get', 'not_found');
    await expect(
      readCloudAgentTaskControls(LOCAL_CHAT, webCore),
    ).rejects.toMatchObject({
      name: 'CloudAgentTaskStopError',
      status: 404,
      message: "The task wasn't stopped.",
    });
    expect(routes).toEqual([]);
  });

  it('stops one task and all tasks over agentTask.stop, answering the routes’ shapes and refusals', async () => {
    const webCore = await online(open());
    await expect(
      requestCloudAgentTaskStop(LOCAL_CHAT, TASK, webCore),
    ).resolves.toBe('already-finished');
    await expect(
      requestCloudAgentTaskStopAll(LOCAL_CHAT, webCore),
    ).resolves.toEqual({ stopped: [TASK], sessionEnded: true });
    expect(sent()).toEqual([
      {
        method: 'core.chat.agentTask.stop',
        params: { chatId: CHAT, taskId: TASK },
      },
      { method: 'core.chat.agentTask.stop', params: { chatId: CHAT } },
    ]);
    refuse('core.chat.agentTask.stop', 'failed_precondition', {
      message: "This task can't be stopped.",
      code: 'core.chat.agentTask.notStoppable',
    });
    await expect(
      requestCloudAgentTaskStop(LOCAL_CHAT, TASK, webCore),
    ).rejects.toEqual(
      new CloudAgentTaskStopError(
        409,
        "This task can't be stopped.",
        'AGENT_TASK_NOT_STOPPABLE',
      ),
    );
    await expect(
      requestCloudAgentTaskStopAll(LOCAL_CHAT, webCore),
    ).rejects.toEqual(
      new CloudAgentTaskStopError(
        409,
        "This work can't be stopped.",
        'AGENT_TASK_NOT_STOPPABLE',
      ),
    );
    refuse('core.chat.agentTask.stop', 'not_found');
    await expect(
      requestCloudAgentTaskStop(LOCAL_CHAT, TASK, webCore),
    ).rejects.toEqual(
      new CloudAgentTaskStopError(404, "The task wasn't stopped."),
    );
    expect(routes).toEqual([]);
  });

  it('extends background work with an idempotency key, refusing as the route does', async () => {
    const webCore = await online(open());
    await expect(
      requestCloudBackgroundWorkExtend(LOCAL_CHAT, webCore),
    ).resolves.toEqual(BACKGROUND_WORK);
    expect(sent()).toEqual([
      {
        method: 'core.chat.backgroundWork.extend',
        params: { chatId: CHAT },
        _meta: { idempotencyKey: expect.any(String) },
      },
    ]);
    refuse('core.chat.backgroundWork.extend', 'failed_precondition', {
      message: 'No background work is waiting to stop.',
      code: 'core.chat.backgroundWork.notExtendable',
      retry: { kind: 'never' },
    });
    await expect(
      requestCloudBackgroundWorkExtend(LOCAL_CHAT, webCore),
    ).rejects.toEqual(
      new CloudBackgroundWorkExtendError(
        409,
        'No background work is waiting to stop.',
      ),
    );
    expect(routes).toEqual([]);
  });

  it('sends one Keep running action under one key, a new action under a new one (CAN-7194)', async () => {
    const webCore = await online(open());
    const cap = Date.parse(BACKGROUND_WORK.capExpiresAt);
    const keys = () =>
      calls.map(({ params }) =>
        Reflect.get(Object(params._meta), 'idempotencyKey'),
      );
    refuse('core.chat.backgroundWork.extend', 'unavailable', {
      retry: { kind: 'same_idempotency_key' },
    });
    await expect(
      requestCloudBackgroundWorkExtend(LOCAL_CHAT, webCore, cap),
    ).rejects.toBeInstanceOf(CloudBackgroundWorkExtendError);
    refusals.clear();
    // Try again is the same action: the web core replays it if it landed.
    await expect(
      requestCloudBackgroundWorkExtend(LOCAL_CHAT, webCore, cap),
    ).resolves.toEqual(BACKGROUND_WORK);
    // Landed: pressing it again, or against a moved cap, is a new action.
    await requestCloudBackgroundWorkExtend(LOCAL_CHAT, webCore, cap);
    await requestCloudBackgroundWorkExtend(LOCAL_CHAT, webCore, cap + 60_000);
    const [first, retry, again, moved] = keys();
    expect(typeof first).toBe('string');
    expect(retry).toBe(first);
    expect(again).not.toBe(first);
    expect(moved).not.toBe(again);
    expect(calls).toHaveLength(4);
  });

  it('resumes wakes, failing as the route’s 404 when agent tasks are off', async () => {
    const webCore = await online(open());
    await expect(
      requestCloudWakeResume(LOCAL_CHAT, webCore),
    ).resolves.toBeUndefined();
    expect(sent()).toEqual([
      { method: 'core.chat.wake.resume', params: { chatId: CHAT } },
    ]);
    refuse('core.chat.wake.resume', 'capability_unavailable', {
      details: { reason: 'agent_tasks_off' },
    });
    await expect(requestCloudWakeResume(LOCAL_CHAT, webCore)).rejects.toThrow(
      'Wake resume failed with status 404',
    );
    expect(routes).toEqual([]);
  });

  it('keeps every call on its route without a connection', async () => {
    await readCloudChatSubagentTasks(CHAT);
    await readCloudChatAgentTasks(CHAT, {
      status: 'all',
      taskIds: [TASK, OTHER_TASK],
    });
    await readChatTasksForReconcile(LOCAL_CHAT, { status: 'live' }, null);
    await readCloudTaskTranscriptPage(CHAT, TASK, 'newer');
    await readCloudSubagentRoots(WORKTREE, undefined, null);
    await expect(readCloudAgentTaskControls(LOCAL_CHAT, null)).resolves.toEqual(
      { stop: true, stopAll: false },
    );
    await expect(requestCloudAgentTaskStop(LOCAL_CHAT, TASK)).resolves.toBe(
      'stopped',
    );
    await expect(requestCloudAgentTaskStopAll(LOCAL_CHAT)).resolves.toEqual({
      stopped: [TASK],
      sessionEnded: false,
    });
    await requestCloudBackgroundWorkExtend(LOCAL_CHAT, null);
    await requestCloudWakeResume(LOCAL_CHAT);
    expect(routes).toEqual([
      { path: `/cloud/chats/${CHAT}/agent-tasks?kind=subagent`, method: 'GET' },
      {
        path: `/cloud/chats/${CHAT}/agent-tasks?status=all&taskId=${TASK}&taskId=${OTHER_TASK}`,
        method: 'GET',
      },
      { path: `/cloud/chats/${CHAT}/agent-tasks?status=live`, method: 'GET' },
      {
        path: `/cloud/chats/${CHAT}/agent-tasks/${TASK}/transcript?before=newer`,
        method: 'GET',
      },
      { path: `/cloud/worktrees/${WORKTREE}/subagent-roots`, method: 'GET' },
      { path: `/cloud/chats/${CHAT}/agent-tasks/controls`, method: 'GET' },
      {
        path: `/cloud/chats/${CHAT}/agent-tasks/${TASK}/stop`,
        method: 'POST',
      },
      { path: `/cloud/chats/${CHAT}/agent-tasks/stop-all`, method: 'POST' },
      { path: `/cloud/chats/${CHAT}/background-work/extend`, method: 'POST' },
      { path: `/cloud/chats/${CHAT}/wake/resume`, method: 'POST' },
    ]);
    expect(calls).toEqual([]);
  });
});
