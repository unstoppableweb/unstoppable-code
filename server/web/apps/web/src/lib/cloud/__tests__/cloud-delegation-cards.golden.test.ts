// CAN-6303: a cloud chat shows its delegates on the shared managed card.
// A Delegate Task call whose result started a delegation folds into that
// card (live and on reload, whichever of call and result comes first), and
// any other call, an error or a refusal stays a tool call; the web core
// thread's projection of persisted rows makes the same card. A card reads the
// delegation's current snapshot over its first one and keeps the task. The
// browser's store keeps a stopped delegate's final snapshot, which Core's
// open-only list leaves out, and stops reading once nothing is live. A chat
// whose delegation tree spent its wake budget shows paused replies for it.
// A card, its tray row and its Subagents node name the delegate's model by
// the name the web core sends, not Core's definition id (CAN-6786).
// The web core is faked at its connection.
jest.mock('@/lib/prisma', () => ({ prisma: {} }));

import { buildSubagentTree } from '@canopy/agent-transcript';
import { delegatedAgentRouteMetadata } from '@canopy/ui-shared/components';
import {
  delegateAgentMeta,
  overlayManagedDelegationSnapshot,
} from '@canopy/ui-app';
import {
  isAgentDelegationCardData,
  type AgentDelegationSnapshot,
} from '@canopy/protocol/delegation';
import type { RemoteControlChatPart } from '@canopy/protocol/remote-control/shell';
import { delegatedAgentUsageText } from '@canopy/ui-shared/components';
import {
  EMPTY_TOOL_PART_FOLD,
  foldToolActivity,
  foldToolActivityHistory,
} from '@/lib/cloud/core-event-mapper';
import type { CloudCoreToolActivity } from '@/lib/cloud/core-wire';
import { projectWebCoreCloudChatMessages } from '@/lib/web-core-client/cloud-chat-threads';
import { createCloudWakeStore } from '@/lib/cloud-client/agent-tasks/cloud-wake-store';
import {
  LIVE_DELEGATION_POLL_MS,
  cloudManagedDelegationStore,
} from '@/lib/cloud-client/managed-delegations/cloud-managed-delegations';
import {
  CloudDelegationStopError,
  createCloudManagedDelegationStore,
  type CoreCoworkInvoker,
} from '@canopy/app-state/core-cowork';

const D1 = '0b7a3f8e-2c4d-4e6f-9a1b-3c5d7e9f1a2b';
const TOOL = 'mcp__canopy__DelegateTask';
const INPUT = JSON.stringify({
  description: 'Survey the repo',
  prompt: 'List every package and its owner.',
});
const STARTED: AgentDelegationSnapshot = {
  delegationId: D1,
  status: 'pending',
  phase: 'queued',
  runGeneration: 1,
  requestedModelId: 'model-def-1',
  queue: { id: 'default', name: 'Delegates', waitingFor: 'slot' },
  outputTruncated: false,
};

const call: CloudCoreToolActivity = {
  kind: 'call',
  call: { toolCallId: 'toolu_1', toolName: TOOL, input: INPUT },
};
const result = (output: string, isError = false): CloudCoreToolActivity => ({
  kind: 'result',
  result: { toolCallId: 'toolu_1', output, isError },
});
const started = result(JSON.stringify({ ok: true, value: STARTED }));

function cardOf(
  part: RemoteControlChatPart | undefined,
): Record<string, unknown> {
  expect(part?.kind).toBe('agent');
  const data: unknown = part?.data;
  if (typeof data !== 'object' || data === null || !('delegation' in data))
    throw new Error('not a managed card');
  const card: unknown = data.delegation;
  if (!isAgentDelegationCardData(card)) throw new Error('not a valid card');
  return { ...card };
}

describe('cloud Delegate Task cards (CAN-6303)', () => {
  it('a started delegation folds into the managed card, either order, and a replay changes nothing', () => {
    for (const order of [
      [call, started],
      [started, call],
    ]) {
      const [part, ...rest] = foldToolActivityHistory(order);
      expect(rest).toEqual([]);
      expect(cardOf(part)).toMatchObject({
        delegationId: D1,
        status: 'pending',
        queue: { waitingFor: 'slot' },
        description: 'Survey the repo',
        prompt: 'List every package and its owner.',
        executionMode: 'background',
        parentHarnessId: 'Cloud chat',
        transcriptStore: 'chat-stream-v2',
      });
    }
    let fold = foldToolActivity(EMPTY_TOOL_PART_FOLD, call);
    expect(fold?.parts[0]?.kind).toBe('tool_use');
    fold = fold === null ? null : foldToolActivity(fold, started);
    expect(fold?.parts[0]?.kind).toBe('agent');
    expect(fold === null ? 'none' : foldToolActivity(fold, started)).toBeNull();
  });

  it('the web core thread projects the same card from its persisted rows', () => {
    const [message] = projectWebCoreCloudChatMessages({
      chatKey: 'cloud:chat-1',
      tasks: [],
      messages: [
        {
          id: 'm-1',
          role: 'assistant',
          timestamp: 1_000,
          blocks: [
            {
              type: 'tool_use',
              toolUseId: 'toolu_1',
              toolName: TOOL,
              input: INPUT,
            },
            {
              type: 'tool_result',
              toolUseId: 'toolu_1',
              output: JSON.stringify({ ok: true, value: STARTED }),
              isError: false,
            },
          ],
        },
      ],
    });
    const part = message?.parts?.find((each) => each.kind !== 'text');
    expect(cardOf(part)).toMatchObject({
      delegationId: D1,
      description: 'Survey the repo',
    });
  });

  it('reads the answer from an MCP content list too', () => {
    const [part] = foldToolActivityHistory([
      call,
      result(
        JSON.stringify([
          { type: 'text', text: JSON.stringify({ ok: true, value: STARTED }) },
        ]),
      ),
    ]);
    expect(cardOf(part).delegationId).toBe(D1);
  });

  it('an error, a refusal, another tool or a malformed answer stays a tool call', () => {
    const refusal = JSON.stringify({
      ok: false,
      error: { code: 'policy_blocked', message: 'No', retryable: true },
    });
    for (const activity of [
      [call, result(JSON.stringify({ ok: true, value: STARTED }), true)],
      [call, result(refusal)],
      [call, result('{"ok":true,"value":{"status":"running"}}')],
      [
        { kind: 'call', call: { ...call.call, toolName: 'mcp__x__Other' } },
        started,
      ],
    ] as const) {
      const [part] = foldToolActivityHistory(activity);
      expect(part?.kind).toBe('tool_use');
    }
  });

  it("a card reads the delegation's current snapshot and keeps its task", () => {
    const [part] = foldToolActivityHistory([call, started]);
    const card = cardOf(part);
    if (!isAgentDelegationCardData(card)) throw new Error('no card');
    const settled = overlayManagedDelegationSnapshot(card, {
      delegationId: D1,
      status: 'completed',
      phase: 'idle',
      runGeneration: 1,
      resultIndex: 1,
      requestedModelId: 'model-def-1',
      outputTruncated: false,
    });
    expect(settled).toMatchObject({
      status: 'completed',
      resultIndex: 1,
      description: 'Survey the repo',
      transcriptStore: 'chat-stream-v2',
    });
    expect(settled.queue).toBeUndefined();
    // An older run's snapshot, or another delegation's, changes nothing.
    expect(
      overlayManagedDelegationSnapshot(
        { ...card, runGeneration: 2 },
        { ...STARTED, status: 'completed' },
      ).status,
    ).toBe('pending');
    expect(
      overlayManagedDelegationSnapshot(card, {
        ...STARTED,
        delegationId: 'other',
        status: 'failed',
      }),
    ).toBe(card);
  });

  it("names the delegate's model, not its definition id (CAN-6786)", () => {
    const named = result(
      JSON.stringify({
        ok: true,
        value: { ...STARTED, requestedModelLabel: 'Claude Haiku 4.5' },
      }),
    );
    const [part] = foldToolActivityHistory([call, named]);
    const card = cardOf(part);
    if (!isAgentDelegationCardData(card)) throw new Error('no card');
    expect(card).toMatchObject({
      requestedModelId: 'model-def-1',
      requestedModelLabel: 'Claude Haiku 4.5',
    });
    expect(delegateAgentMeta(card)).toBe('Delegate · Claude Haiku 4.5');
    const tree = buildSubagentTree({
      root: { id: 'cloud:chat-1', title: 'Chat' },
      managed: [
        {
          delegationId: D1,
          runGeneration: 1,
          sequence: 1,
          snapshot: card,
          description: 'Survey the repo',
        },
      ],
    });
    expect([...tree.nodes.values()].map((node) => node.modelLabel)).toEqual([
      'Claude Haiku 4.5',
    ]);
    // Without a name, the id still says which model it is.
    expect(delegateAgentMeta(STARTED)).toBe('Delegate · model-def-1');
  });

  it("names the delegate's harness from the web core's report (CAN-6787)", () => {
    const reported = result(
      JSON.stringify({
        ok: true,
        value: { ...STARTED, reportedRoute: { harnessId: 'claude' } },
      }),
    );
    const [part] = foldToolActivityHistory([call, reported]);
    const card = cardOf(part);
    if (!isAgentDelegationCardData(card)) throw new Error('no card');
    expect(card).toMatchObject({ reportedRoute: { harnessId: 'claude' } });
    const tree = buildSubagentTree({
      root: { id: 'cloud:chat-1', title: 'Chat' },
      managed: [
        {
          delegationId: D1,
          runGeneration: 1,
          sequence: 1,
          snapshot: card,
          description: 'Survey the repo',
        },
      ],
    });
    expect([...tree.nodes.values()].map((node) => node.harnessId)).toEqual([
      'claude',
    ]);
  });
});

describe("a cloud delegate's runtime model (CAN-6787)", () => {
  const NAMED: AgentDelegationSnapshot = {
    ...STARTED,
    status: 'completed',
    requestedModelLabel: 'Sonnet 4.5',
    usage: { inputTokens: 1200, outputTokens: 300, costUsd: 0.42 },
  };
  const folded = (
    snapshot: AgentDelegationSnapshot,
  ): AgentDelegationSnapshot => {
    const [part] = foldToolActivityHistory([
      call,
      result(JSON.stringify({ ok: true, value: snapshot })),
    ]);
    const card = cardOf(part);
    if (!isAgentDelegationCardData(card)) throw new Error('no card');
    return card;
  };
  const treeModel = (snapshot: AgentDelegationSnapshot) =>
    [
      ...buildSubagentTree({
        root: { id: 'cloud:chat-1', title: 'Chat' },
        managed: [
          {
            delegationId: D1,
            runGeneration: 1,
            sequence: 1,
            snapshot,
            description: 'Survey the repo',
          },
        ],
      }).nodes.values(),
    ].map((node) => node.modelLabel);

  it('matches Model when the delegate ran on the model it asked for', () => {
    const card = folded({
      ...NAMED,
      reportedRoute: {
        harnessId: 'claude',
        runtimeModelId: 'model-def-1',
        runtimeModelLabel: 'Sonnet 4.5',
      },
    });
    expect(card.usage).toEqual(NAMED.usage);
    const route = delegatedAgentRouteMetadata(card);
    // The same name and id: the card shows Model alone.
    expect(route).toEqual({
      selected: 'Sonnet 4.5',
      selectedId: 'model-def-1',
      runtime: 'Sonnet 4.5',
      runtimeId: 'model-def-1',
    });
    expect(treeModel(card)).toEqual(['Sonnet 4.5']);
  });

  it('shows the runtime model when it differs, named by its gateway id', () => {
    const card = folded({
      ...NAMED,
      reportedRoute: {
        runtimeModelId: 'model-def-2',
        runtimeModelLabel: 'openai/gpt-5',
      },
    });
    expect(delegatedAgentRouteMetadata(card)).toMatchObject({
      runtime: 'openai/gpt-5',
      runtimeId: 'model-def-2',
    });
    expect(treeModel(card)).toEqual(['openai/gpt-5']);
  });

  it('says Not reported when the web core reports no runtime model', () => {
    expect(delegatedAgentRouteMetadata(folded(NAMED)).runtime).toBe(
      'Not reported',
    );
  });
});

describe('the cloud delegation store (CAN-6303)', () => {
  it("keeps a stopped delegate's final snapshot once the list stops returning it, and reads while the parent's turn runs", async () => {
    jest.useFakeTimers();
    try {
      const calls: string[] = [];
      const stopped: AgentDelegationSnapshot = {
        ...STARTED,
        status: 'cancelled',
        phase: 'idle',
        queue: undefined,
        stopReason: 'user_cancelled',
        cancelledByUser: true,
      };
      let listed: readonly AgentDelegationSnapshot[] = [
        { ...STARTED, status: 'running', phase: 'running', queue: undefined },
      ];
      const connection = {
        invoker: {
          request: (method: string) => {
            calls.push(method);
            if (method === 'core.managedDelegation.list')
              return Promise.resolve({
                ok: true,
                value: { items: listed, nextCursor: null },
              });
            if (method === 'core.managedDelegation.get')
              return Promise.resolve({ ok: true, value: stopped });
            return Promise.resolve({ ok: true, value: { accepted: true } });
          },
        },
      } as never;
      const scope = {
        workspaceId: 'workspace-1',
        worktreeId: 'chat-1',
        chatId: 'chat-1',
      };
      // A view with no cards of its own (the Subagents panel) tracks nothing:
      // a delegate the list showed is still read after it closes.
      const release = cloudManagedDelegationStore.watch(connection, scope);
      await jest.advanceTimersByTimeAsync(0);
      const live = cloudManagedDelegationStore.view(scope);
      expect(live.snapshots.get(D1)?.status).toBe('running');
      // Stopped: Core's list leaves closed delegations out.
      listed = [];
      await cloudManagedDelegationStore.stop(connection, scope, D1);
      await jest.advanceTimersByTimeAsync(0);
      const view = cloudManagedDelegationStore.view(scope);
      expect(view.snapshots.get(D1)?.status).toBe('cancelled');
      expect(view.epochs.get(D1) ?? 0).toBeGreaterThan(
        live.epochs.get(D1) ?? 0,
      );
      expect(calls).toContain('core.managedDelegation.get');
      // Nothing is live, so the store stops reading.
      const reads = calls.length;
      await jest.advanceTimersByTimeAsync(LIVE_DELEGATION_POLL_MS * 3);
      expect(calls).toHaveLength(reads);
      // While the parent's turn runs, its agent may start a new run: read on.
      const releaseActive = cloudManagedDelegationStore.holdActive(scope);
      await jest.advanceTimersByTimeAsync(LIVE_DELEGATION_POLL_MS * 2);
      expect(calls.length).toBeGreaterThan(reads);
      releaseActive();
      release();
    } finally {
      jest.useRealTimers();
    }
  });

  it("keeps a delegate's last snapshot when its reads keep failing, retries on a refresh, and reloads its child pages only when its state changes", async () => {
    jest.useFakeTimers();
    try {
      const running: AgentDelegationSnapshot = {
        ...STARTED,
        status: 'running',
        phase: 'running',
        queue: undefined,
      };
      let listed: readonly AgentDelegationSnapshot[] = [running];
      let getOk = false;
      const gets: string[] = [];
      const connection = {
        invoker: {
          request: (method: string) => {
            if (method === 'core.managedDelegation.list')
              return Promise.resolve({
                ok: true,
                value: { items: listed, nextCursor: null },
              });
            if (method === 'core.managedDelegation.get') {
              gets.push(method);
              return Promise.resolve(
                getOk
                  ? {
                      ok: true,
                      value: { ...running, status: 'completed', phase: 'idle' },
                    }
                  : {
                      ok: false,
                      error: { kind: 'unavailable', message: 'down' },
                    },
              );
            }
            return Promise.resolve({ ok: true, value: { accepted: true } });
          },
        },
      } as never;
      const scope = {
        workspaceId: 'workspace-2',
        worktreeId: 'chat-2',
        chatId: 'chat-2',
      };
      const release = cloudManagedDelegationStore.watch(connection, scope);
      await jest.advanceTimersByTimeAsync(0);
      const first = cloudManagedDelegationStore.view(scope).epochs.get(D1);
      // Usage alone changes nothing a child page reloads for.
      listed = [{ ...running, usage: { costUsd: 0.5 } }];
      await jest.advanceTimersByTimeAsync(LIVE_DELEGATION_POLL_MS);
      expect(cloudManagedDelegationStore.view(scope).epochs.get(D1)).toBe(
        first,
      );
      // The list leaves it out and every read of it fails: it keeps what
      // was last read, and reading stops once the retries are spent.
      listed = [];
      await jest.advanceTimersByTimeAsync(LIVE_DELEGATION_POLL_MS * 8);
      expect(
        cloudManagedDelegationStore.view(scope).snapshots.get(D1)?.status,
      ).toBe('running');
      const spent = gets.length;
      await jest.advanceTimersByTimeAsync(LIVE_DELEGATION_POLL_MS * 3);
      expect(gets).toHaveLength(spent);
      // A refresh (a new card, a turn) reads it again.
      getOk = true;
      cloudManagedDelegationStore.refresh(scope);
      await jest.advanceTimersByTimeAsync(0);
      const view = cloudManagedDelegationStore.view(scope);
      expect(view.snapshots.get(D1)?.status).toBe('completed');
      expect(view.epochs.get(D1) ?? 0).toBeGreaterThan(first ?? 0);
      release();
    } finally {
      jest.useRealTimers();
    }
  });
});

describe('the shared cloud delegation store (CAN-7133)', () => {
  it("reads and stops a chat's delegates over any core invoker, and starts over on a new one", async () => {
    jest.useFakeTimers();
    try {
      const requests: { method: string; params: Record<string, unknown> }[] =
        [];
      let refuseStop = false;
      const invoker = (name: string): CoreCoworkInvoker => ({
        request: (method, params) => {
          requests.push({ method: `${name} ${method}`, params });
          if (method === 'core.managedDelegation.list')
            return Promise.resolve({
              ok: true,
              value: {
                items: [
                  {
                    ...STARTED,
                    status: 'running',
                    phase: 'running',
                    queue: undefined,
                  },
                ],
                nextCursor: null,
              },
            });
          if (method === 'core.managedDelegation.stop' && refuseStop)
            return Promise.resolve({
              ok: false,
              error: {
                kind: 'not_found',
                message: 'The chat was not found.',
                retry: { kind: 'never' },
              },
            });
          if (method === 'core.managedDelegation.stopAll')
            return Promise.resolve({ ok: true, value: { stopped: 1 } });
          return Promise.resolve({ ok: true, value: { accepted: true } });
        },
        openStream: () => Promise.reject(new Error('No streams here.')),
      });
      const store = createCloudManagedDelegationStore();
      const scope = {
        workspaceId: 'workspace-1',
        worktreeId: 'chat-1',
        chatId: 'chat-1',
      };
      const first = invoker('first');
      const release = store.watch(first, scope);
      await jest.advanceTimersByTimeAsync(0);
      expect(store.view(scope).snapshots.get(D1)?.status).toBe('running');
      expect(requests[0]).toEqual({
        method: 'first core.managedDelegation.list',
        params: {
          scope: { workspaceId: 'workspace-1', worktreeId: 'chat-1' },
          chatId: 'chat-1',
        },
      });
      await store.stop(first, scope, D1);
      const stop = requests.find(
        (request) => request.method === 'first core.managedDelegation.stop',
      );
      expect(stop?.params).toMatchObject({
        scope: { workspaceId: 'workspace-1', worktreeId: 'chat-1' },
        chatId: 'chat-1',
        delegationId: D1,
        _meta: { idempotencyKey: expect.any(String) },
      });
      await expect(store.stopAll(first, scope)).resolves.toBe(1);
      refuseStop = true;
      await expect(store.stop(first, scope, D1)).rejects.toEqual(
        expect.objectContaining({ kind: 'not_found' }),
      );
      await expect(store.stop(first, scope, D1)).rejects.toBeInstanceOf(
        CloudDelegationStopError,
      );
      release();
      // Another connection's invoker reads the chat afresh on that invoker.
      const second = invoker('second');
      const releaseSecond = store.watch(second, scope);
      await jest.advanceTimersByTimeAsync(0);
      expect(
        requests.some(
          (request) => request.method === 'second core.managedDelegation.list',
        ),
      ).toBe(true);
      releaseSecond();
    } finally {
      jest.useRealTimers();
    }
  });
});

describe("the delegation tree's wake budget (CAN-6303)", () => {
  it('shows paused replies for delegates, and a reason it does not know as generic', () => {
    const store = createCloudWakeStore();
    store.publish(
      'cloud:chat-1',
      { reason: 'delegation_limit', since: '2026-11-12T00:00:00Z' },
      true,
    );
    expect(store.parked('cloud:chat-1')?.reason).toBe('delegation_limit');
    store.publish(
      'cloud:chat-2',
      { reason: 'some_new_limit', since: '2026-11-12T00:00:00Z' },
      true,
    );
    expect(store.parked('cloud:chat-2')?.reason).toBe('other');
  });
});

describe("a delegate's Usage line (CAN-7043)", () => {
  it('shows token counts only once they are reported, never zeros for counts not reported yet', () => {
    // A cloud delegate before its first message reports tokens: cost only.
    expect(delegatedAgentUsageText({ costUsd: 0.42 })).toBe(
      'Tokens not reported yet · $0.4200',
    );
    expect(
      delegatedAgentUsageText({
        inputTokens: 1200,
        outputTokens: 300,
        costUsd: 0.42,
      }),
    ).toBe('1200 input · 300 output · $0.4200');
    // Only the count that was reported shows.
    expect(delegatedAgentUsageText({ inputTokens: 1200 })).toBe('1200 input');
    // Nothing known: the card hides the line.
    expect(delegatedAgentUsageText({})).toBeUndefined();
    expect(delegatedAgentUsageText(undefined)).toBeUndefined();
  });
});
