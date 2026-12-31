import { CanopyClientError } from '@canopy/core-client';
import type { CanopyHandlerContext } from '@canopy/core-runtime';
import type { AgentSessionOptions } from '@canopy/core-runtime/node/agent/session';
import { isManagedDelegationOffered } from '@canopy/core-runtime/storage';
import type {
  AgentDelegationSnapshot,
  AgentDelegationStatus,
} from '@canopy/protocol/delegation';
import {
  DaemonDelegationSession,
  type TurnDelegationCalls,
} from '../../agents/delegation/daemon-session';
import {
  delegatesThroughDaemon,
  managedDelegationEnabled,
} from '../../agents/delegation/gate';
import { createCoreManagedDelegationAdapter } from '../../canopy-runtime/core-managed-delegation-adapter';

const chat: AgentSessionOptions = {
  projectId: 'ws',
  worktreeId: 'wt',
  chatId: 'chat',
  cwd: '/work/wt',
  providerType: 'claude',
  managedDelegationMode: 'explicit-only',
  managedDelegationSurface: 'worktree-chat',
} as unknown as AgentSessionOptions;

const snapshot = (status: AgentDelegationStatus): AgentDelegationSnapshot =>
  ({
    delegationId: 'delegate-1',
    runGeneration: 1,
    sequence: 1,
    status,
    executionMode: 'background',
    isolation: 'shared_worktree',
    description: 'Inspect',
    modelId: 'gpt-6.1-sol',
    outputTruncated: false,
  }) as unknown as AgentDelegationSnapshot;

const output = {
  delegationId: 'delegate-1',
  currentRunGeneration: 1,
  currentStatus: 'completed',
  latestResultIndex: 1,
  result: {
    resultIndex: 1,
    runGeneration: 1,
    status: 'completed',
    finalText: 'Found it.',
    outputTruncated: false,
  },
} as const;

interface Played {
  readonly session: DaemonDelegationSession;
  readonly calls: jest.Mocked<TurnDelegationCalls>;
  readonly delegate: (
    input?: Record<string, unknown>,
  ) => ReturnType<DaemonDelegationSession['parent']['invokeClaude']>;
}

function play(
  statuses: readonly AgentDelegationStatus[] = ['running', 'completed'],
  waitMs?: number,
): Played {
  let read = 0;
  const calls: jest.Mocked<TurnDelegationCalls> = {
    spawn: jest.fn<
      ReturnType<TurnDelegationCalls['spawn']>,
      Parameters<TurnDelegationCalls['spawn']>
    >((): Promise<AgentDelegationSnapshot> =>
      Promise.resolve(snapshot('running')),
    ),
    output: jest.fn<
      ReturnType<TurnDelegationCalls['output']>,
      Parameters<TurnDelegationCalls['output']>
    >((): ReturnType<TurnDelegationCalls['output']> => Promise.resolve(output)),
    get: jest.fn<
      ReturnType<TurnDelegationCalls['get']>,
      Parameters<TurnDelegationCalls['get']>
    >((): Promise<AgentDelegationSnapshot> => {
      const status = statuses[Math.min(read, statuses.length - 1)];
      read += 1;
      return Promise.resolve(snapshot(status));
    }),
    list: jest.fn<
      ReturnType<TurnDelegationCalls['list']>,
      Parameters<TurnDelegationCalls['list']>
    >((): ReturnType<TurnDelegationCalls['list']> =>
      Promise.resolve([snapshot('running')]),
    ),
    models: jest.fn<
      ReturnType<TurnDelegationCalls['models']>,
      Parameters<TurnDelegationCalls['models']>
    >((): ReturnType<TurnDelegationCalls['models']> =>
      Promise.resolve({ models: [], truncated: false }),
    ),
  };
  const session = new DaemonDelegationSession({
    currentOptions: (): AgentSessionOptions => chat,
    currentTurn: (): string => 'message-1',
    calls,
    ...(waitMs !== undefined && { waitMs }),
  });
  return {
    session,
    calls,
    delegate: (input = {}) => {
      const bound = session.parent.bindClaude(
        'DelegateTask',
        {
          model: 'gpt-6.1-sol',
          description: 'Inspect',
          prompt: 'Inspect the checkout.',
          run_in_background: false,
          ...input,
        },
        'toolu_1',
      );
      if (!bound.ok) return Promise.resolve(bound);
      return session.parent.invokeClaude('DelegateTask', bound.value);
    },
  };
}

export function registerDaemonDelegationSessionSuite(): void {
  describe('a Claude turn in main uses the delegates of core-daemon (CAN-9909)', () => {
    it('offers the delegate tools to a Claude chat and to no other agent', () => {
      expect(managedDelegationEnabled(chat)).toBe(true);
      expect(delegatesThroughDaemon(chat)).toBe(true);
      expect(isManagedDelegationOffered()).toBe(true);
      for (const change of [
        { providerType: 'codex' },
        { providerType: 'cursor' },
        { managedDelegationMode: 'off' },
        { managedDelegationSurface: undefined },
      ] as const)
        expect(managedDelegationEnabled({ ...chat, ...change })).toBe(false);

      const { session } = play();
      expect(session.mcpTools.map(({ name }) => name).sort()).toEqual([
        'DelegateTask',
        'GetDelegateOutput',
        'InspectDelegate',
        'ListDelegates',
      ]);
      expect(session.ownsTool('mcp__canopy__DelegateTask')).toBe(true);
      expect(session.ownsTool('mcp__canopy__StopDelegate')).toBe(false);
    });

    it('run_in_background: false returns the result once the delegate has finished', async () => {
      const { calls, delegate } = play(['pending', 'running', 'completed']);
      await expect(
        delegate({ permissions: { writePaths: ['.'] } }),
      ).resolves.toEqual({ ok: true, value: output });
      expect(calls.get).toHaveBeenCalledTimes(3);
      expect(calls.spawn).toHaveBeenCalledTimes(1);
      const [target, task, callId] = calls.spawn.mock.calls[0];
      expect(target).toMatchObject({
        projectId: 'ws',
        worktreeId: 'wt',
        chatId: 'chat',
      });
      expect(task).toMatchObject({
        modelId: 'gpt-6.1-sol',
        permissions: { writePaths: ['.'] },
      });
      expect(callId).toBe('toolu_1');
    });

    it('a delegate in the background returns its ID at once', async () => {
      const { calls, delegate } = play();
      await expect(
        delegate({ run_in_background: true }),
      ).resolves.toMatchObject({
        ok: true,
        value: { delegationId: 'delegate-1', status: 'running' },
      });
      expect(calls.get).not.toHaveBeenCalled();
    });

    it('a delegate that outlasts the wait returns its ID and says how to read the result', async () => {
      const { delegate, calls } = play(['running'], 300);
      const answer = await delegate();
      expect(answer).toMatchObject({
        ok: true,
        value: { delegationId: 'delegate-1' },
      });
      expect(JSON.stringify(answer)).toContain('GetDelegateOutput');
      expect(calls.output).not.toHaveBeenCalled();
    });

    it('a stopped turn ends the wait', async () => {
      const { session, delegate } = play(['running']);
      const waiting = delegate();
      await new Promise((resolve) => setTimeout(resolve, 20));
      session.retireTurn();
      await expect(waiting).resolves.toMatchObject({
        ok: false,
        error: { code: 'parent_unavailable' },
      });
    });

    it("gives the agent core-daemon's reason for a refusal", async () => {
      const { calls, delegate } = play();
      calls.spawn.mockRejectedValueOnce(
        new CanopyClientError({
          kind: 'failed_precondition',
          code: 'core.managedDelegation.authRequired',
          message: 'Log in to the selected child provider first.',
          retry: { kind: 'never' },
        }),
      );
      await expect(delegate()).resolves.toEqual({
        ok: false,
        error: {
          code: 'auth_required',
          message: 'Log in to the selected child provider first.',
          retryable: false,
        },
      });
      expect(calls.get).not.toHaveBeenCalled();
    });

    it("never forwards another caller's spawn to core-daemon", async () => {
      const spawn =
        createCoreManagedDelegationAdapter().instructions?.[
          'core.managedDelegation.spawn'
        ];
      const params = {
        scope: { workspaceId: 'ws', worktreeId: 'wt' },
        chatId: 'chat',
        modelId: 'gpt-6.1-sol',
        description: 'Inspect',
        prompt: 'Inspect the checkout.',
        _meta: { idempotencyKey: 'key' },
      };
      const context: CanopyHandlerContext = {
        requestId: 'request',
        caller: {
          principalId: 'remote-device:device-1',
          clientInstanceId: 'remote-bridge:7',
          authorityId: 'authority',
          interfaceKind: 'desktop',
          grants: [],
        },
        metadata: {},
        signal: new AbortController().signal,
      };
      await expect(
        Promise.resolve().then(() => spawn?.(params, context)),
      ).rejects.toMatchObject({
        payload: {
          kind: 'capability_unavailable',
          message: expect.stringContaining("an agent's own turn") as unknown,
        },
      });
    });
  });
}
