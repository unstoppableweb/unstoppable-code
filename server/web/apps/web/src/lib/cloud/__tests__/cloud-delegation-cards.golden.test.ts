import { buildSubagentTree } from '@canopy/agent-transcript';
import {
  createCloudManagedDelegationStore,
  type CoreCoworkInvoker,
} from '@canopy/app-state/core-cowork';
import {
  isAgentDelegationCardData,
  type AgentDelegationCardData,
  type AgentDelegationSnapshot,
} from '@canopy/protocol/delegation';
import type { RemoteControlChatPart } from '@canopy/protocol/remote-control/shell';
import {
  delegateAgentMeta,
  overlayManagedDelegationSnapshot,
} from '@canopy/ui-app';
import {
  delegatedAgentRouteMetadata,
  delegatedAgentUsageText,
} from '@canopy/ui-shared/components';
import {
  EMPTY_TOOL_PART_FOLD,
  foldToolActivity,
  foldToolActivityHistory,
} from '@/lib/cloud/core-event-mapper';
import type { CloudCoreToolActivity } from '@/lib/cloud/core-wire';
import { createCloudWakeStore } from '@/lib/cloud-client/agent-tasks/cloud-wake-store';
import { LIVE_DELEGATION_POLL_MS } from '@/lib/cloud-client/managed-delegations/cloud-managed-delegations';
import { projectWebCoreCloudChatMessages } from '@/lib/web-core-client/cloud-chat-threads';

jest.mock('@/lib/prisma', () => ({ prisma: {} }));

const D1 = '0b7a3f8e-2c4d-4e6f-9a1b-3c5d7e9f1a2b';
const TOOL = 'mcp__canopy__DelegateTask';
const TASK = {
  description: 'Survey the repo',
  prompt: 'List every package and its owner.',
};
const INPUT = JSON.stringify(TASK);
const STARTED: AgentDelegationSnapshot = {
  delegationId: D1,
  status: 'pending',
  phase: 'queued',
  runGeneration: 1,
  requestedModelId: 'model-def-1',
  queue: { id: 'default', name: 'Delegates', waitingFor: 'slot' },
  outputTruncated: false,
};
const answer = (value: object): string => JSON.stringify({ ok: true, value });
const call = (toolName = TOOL): CloudCoreToolActivity => ({
  kind: 'call',
  call: { toolCallId: 'toolu_1', toolName, input: INPUT },
});
const result = (output: string, isError = false): CloudCoreToolActivity => ({
  kind: 'result',
  result: { toolCallId: 'toolu_1', output, isError },
});
const started = result(answer(STARTED));

function cardOf(
  part: RemoteControlChatPart | undefined,
): AgentDelegationCardData {
  const data: unknown = part?.data;
  if (part?.kind !== 'agent' || typeof data !== 'object' || data === null)
    throw new Error('not a delegate');
  const card: unknown = Reflect.get(data, 'delegation');
  if (!isAgentDelegationCardData(card)) throw new Error('not a valid card');
  return card;
}
const folded = (snapshot: object): AgentDelegationCardData =>
  cardOf(foldToolActivityHistory([call(), result(answer(snapshot))])[0]);

describe('a delegate in a cloud chat', () => {
  it('shows on one card, whichever of its call and result arrives first', () => {
    const inList = result(
      JSON.stringify([{ type: 'text', text: answer(STARTED) }]),
    );
    for (const activity of [
      [call(), started],
      [started, call()],
      [call(), inList],
    ]) {
      const parts = foldToolActivityHistory(activity);
      expect(parts).toHaveLength(1);
      expect(cardOf(parts[0])).toMatchObject({
        ...STARTED,
        ...TASK,
        executionMode: 'background',
        transcriptStore: 'chat-stream-v2',
      });
    }
    const calling = foldToolActivity(EMPTY_TOOL_PART_FOLD, call());
    expect(calling?.parts[0]?.kind).toBe('tool_use');
    const shown = calling && foldToolActivity(calling, started);
    expect(shown?.parts[0]?.kind).toBe('agent');
    expect(shown && foldToolActivity(shown, started)).toBeNull();
  });

  it('shows on the same card when the chat is reloaded', () => {
    const toolUseId = 'toolu_1';
    const [message] = projectWebCoreCloudChatMessages({
      chatKey: 'cloud:chat-1',
      tasks: [],
      messages: [
        {
          id: 'm-1',
          role: 'assistant',
          timestamp: 1_000,
          blocks: [
            { type: 'tool_use', toolUseId, toolName: TOOL, input: INPUT },
            {
              type: 'tool_result',
              toolUseId,
              output: answer(STARTED),
              isError: false,
            },
          ],
        },
      ],
    });
    expect(
      cardOf(message?.parts?.find(({ kind }) => kind !== 'text')),
    ).toMatchObject({ delegationId: D1, ...TASK });
  });

  it.each<[string, CloudCoreToolActivity[]]>([
    ['failed', [call(), result(answer(STARTED), true)]],
    [
      'was refused',
      [
        call(),
        result(
          JSON.stringify({
            ok: false,
            error: { code: 'policy_blocked', message: 'No', retryable: true },
          }),
        ),
      ],
    ],
    ['answered nonsense', [call(), result(answer({ status: 'running' }))]],
    ['was another tool', [call('mcp__x__Other'), started]],
  ])('stays a tool call when it %s', (_case, activity) => {
    expect(foldToolActivityHistory(activity)[0]?.kind).toBe('tool_use');
  });

  it('follows its own current run, never an older one or another delegate', () => {
    const card = folded(STARTED);
    const { queue: _queue, ...ran } = STARTED;
    const done = { ...ran, status: 'completed', phase: 'idle' } as const;
    const settled = overlayManagedDelegationSnapshot(card, {
      ...done,
      resultIndex: 1,
    });
    expect(settled).toMatchObject({ ...done, ...TASK, resultIndex: 1 });
    expect(settled.queue).toBeUndefined();
    const rerun = { ...card, runGeneration: 2 };
    expect(overlayManagedDelegationSnapshot(rerun, done).status).toBe(
      'pending',
    );
    expect(
      overlayManagedDelegationSnapshot(card, { ...done, delegationId: 'x' }),
    ).toBe(card);
  });

  const ASKED = { selected: 'Sonnet 4.5', selectedId: 'model-def-1' };
  it.each<[string, AgentDelegationSnapshot['reportedRoute'], object, object]>([
    [
      'the model it asked for',
      {
        harnessId: 'claude',
        runtimeModelId: 'model-def-1',
        runtimeModelLabel: 'Sonnet 4.5',
      },
      { ...ASKED, runtime: 'Sonnet 4.5', runtimeId: 'model-def-1' },
      { modelLabel: 'Sonnet 4.5', harnessId: 'claude' },
    ],
    [
      'a different model',
      { runtimeModelId: 'model-def-2', runtimeModelLabel: 'openai/gpt-5' },
      { ...ASKED, runtime: 'openai/gpt-5', runtimeId: 'model-def-2' },
      { modelLabel: 'openai/gpt-5' },
    ],
    [
      'a model nobody reported',
      undefined,
      { ...ASKED, runtime: 'Not reported' },
      { modelLabel: 'Sonnet 4.5' },
    ],
  ])('names %s', (_case, reportedRoute, route, node) => {
    const card = folded({
      ...STARTED,
      status: 'completed',
      requestedModelLabel: 'Sonnet 4.5',
      ...(reportedRoute && { reportedRoute }),
    });
    expect(delegateAgentMeta(card)).toBe('Delegate · Sonnet 4.5');
    expect(delegatedAgentRouteMetadata(card)).toMatchObject(route);
    const { nodes } = buildSubagentTree({
      root: { id: 'cloud:chat-1', title: 'Chat' },
      managed: [
        {
          delegationId: D1,
          runGeneration: 1,
          sequence: 1,
          snapshot: card,
          description: TASK.description,
        },
      ],
    });
    expect([...nodes.values()]).toMatchObject([node]);
  });

  it('shows token counts only once they are reported', () => {
    const counts = { inputTokens: 1200, outputTokens: 300 };
    expect(
      [
        { costUsd: 0.42 },
        { ...counts, costUsd: 0.42 },
        { inputTokens: 1200 },
        {},
        undefined,
      ].map(delegatedAgentUsageText),
    ).toEqual([
      'Tokens not reported yet · $0.4200',
      '1200 input · 300 output · $0.4200',
      '1200 input',
      undefined,
      undefined,
    ]);
  });

  it('says when replies are paused, even for a reason it does not know', () => {
    const store = createCloudWakeStore();
    const since = '2026-11-12T00:00:00Z';
    for (const reason of ['delegation_limit', 'some_new_limit'])
      store.publish(reason, { reason, since }, true);
    expect(store.parked('delegation_limit')?.reason).toBe('delegation_limit');
    expect(store.parked('some_new_limit')?.reason).toBe('other');
  });
});

describe('a chat’s live delegates', () => {
  const { queue: _queued, ...ran } = STARTED;
  const RUNNING = { ...ran, status: 'running', phase: 'running' } as const;
  const scope = {
    workspaceId: 'workspace-1',
    worktreeId: 'chat-1',
    chatId: 'chat-1',
  };
  const down = {
    ok: false,
    error: { kind: 'unavailable', message: 'down', retry: { kind: 'never' } },
  } as const;

  function watched() {
    const core: {
      listed: readonly AgentDelegationSnapshot[];
      get: object | null;
      refuseStop: boolean;
      requests: { method: string; params: object }[];
    } = {
      listed: [RUNNING],
      get: { ...RUNNING, status: 'cancelled' },
      refuseStop: false,
      requests: [],
    };
    const invoker: CoreCoworkInvoker = {
      request: async (name, params) => {
        const method = name.replace('core.managedDelegation.', '');
        core.requests.push({ method, params });
        if (method === 'get')
          return core.get ? { ok: true, value: core.get } : down;
        if (method === 'stop' && core.refuseStop) return down;
        const value = {
          list: { items: core.listed, nextCursor: null },
          stopAll: { stopped: 1 },
        }[method];
        return { ok: true, value: value ?? { accepted: true } };
      },
      openStream: () => Promise.reject(new Error('No streams here.')),
    };
    const store = createCloudManagedDelegationStore();
    const release = store.watch(invoker, scope);
    const now = () => {
      const { snapshots, epochs } = store.view(scope);
      return {
        status: snapshots.get(D1)?.status,
        epoch: epochs.get(D1) ?? 0,
      };
    };
    return { core, invoker, store, now, release };
  }
  const polls = (count: number): Promise<void> =>
    jest.advanceTimersByTimeAsync(LIVE_DELEGATION_POLL_MS * count);

  beforeEach(() => jest.useFakeTimers());
  afterEach(() => jest.useRealTimers());

  it('keep their final state once stopped, and are read only while something runs', async () => {
    const { core, invoker, store, now, release } = watched();
    await polls(0);
    const live = now();
    expect(live.status).toBe('running');
    const named = {
      scope: { workspaceId: 'workspace-1', worktreeId: 'chat-1' },
      chatId: 'chat-1',
    };
    expect(core.requests).toEqual([{ method: 'list', params: named }]);
    core.listed = [];
    await store.stop(invoker, scope, D1);
    await polls(0);
    expect(core.requests).toContainEqual({
      method: 'stop',
      params: expect.objectContaining({
        ...named,
        delegationId: D1,
        _meta: { idempotencyKey: expect.any(String) },
      }),
    });
    expect(now().status).toBe('cancelled');
    expect(now().epoch).toBeGreaterThan(live.epoch);

    const reads = core.requests.length;
    await polls(3);
    expect(core.requests).toHaveLength(reads);
    const turnEnds = store.holdActive(scope);
    await polls(2);
    expect(core.requests.length).toBeGreaterThan(reads);
    turnEnds();
    release();
  });

  it('keep their last state while reads fail, until a refresh, and reload only when it changes', async () => {
    const { core, store, now, release } = watched();
    await polls(0);
    const live = now();
    core.listed = [{ ...RUNNING, usage: { costUsd: 0.5 } }];
    await polls(1);
    expect(now()).toEqual(live);
    core.listed = [];
    core.get = null;
    await polls(8);
    expect(now()).toEqual(live);
    const reads = core.requests.length;
    await polls(3);
    expect(
      core.requests.slice(reads).filter(({ method }) => method === 'get'),
    ).toEqual([]);
    core.get = { ...RUNNING, status: 'completed', phase: 'idle' };
    store.refresh(scope);
    await polls(0);
    expect(now().status).toBe('completed');
    expect(now().epoch).toBeGreaterThan(live.epoch);
    release();
  });

  it('say when a stop was refused, and how many a stop of all of them ended', async () => {
    const { core, invoker, store, release } = watched();
    expect(await store.stopAll(invoker, scope)).toBe(1);
    core.refuseStop = true;
    await expect(store.stop(invoker, scope, D1)).rejects.toMatchObject({
      kind: 'unavailable',
    });
    release();
  });
});
