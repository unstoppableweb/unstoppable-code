import type {
  AgentRunnerAdapter,
  AgentRunRequest,
  DelegatedEventSink,
} from '@canopy/desktop-shared/node/delegation';
import type { CoreSubagentRunResult } from '@canopy/core-runtime/node/agent/turns';
import {
  createDelegationRunState,
  reduceDelegationEvent,
  type DelegationRunState,
} from '@canopy/core-runtime/node/chat/delegation/lifecycle';
import type { AgentDelegationEvent } from '@canopy/protocol/delegation';
import {
  createDaemonSubagentRunRoute,
  routesSubagentToDaemon,
} from '../../canopy-runtime/daemon-subagent-run-route';
import {
  recordDaemonLaunchedTurn,
  resetDaemonLaunchedTurns,
} from '../../canopy-runtime/daemon-launched-turns';
import * as desktopRuntime from '../../canopy-runtime/desktop-runtime';
import { beginSubagentRun } from '../subagent-runs';
import {
  daemonChildEvents,
  withSubagentWorkerRuns,
} from '../subagent-worker-runs';
import * as turnWorkerHost from '../turn-worker-host';

export function registerDaemonSubagentRoute(): void {
  describe('desktop subagent dispatch', () => {
    const params = {
      subagentRunId: 'run',
      delegationId: 'child',
      runGeneration: 1,
      harnessId: 'codex',
      scope: { workspaceId: 'ws', worktreeId: 'wt', chatId: 'chat' },
      delegationRef: {
        runtimeGeneration: 1,
        launchKey: 'key',
        toolCallId: 'tool',
        parentTurnId: 'message',
        parentDelegationId: null,
        parentRunGeneration: null,
        depth: 0,
      },
    };
    const signal = new AbortController().signal;
    it('dispatches by reference and uses a separate cancellation key on Windows', async () => {
      const reply = { subagentRunId: 'run', status: 'cancelled' };
      const instruction = jest.fn().mockResolvedValue(reply);
      const route = createDaemonSubagentRunRoute(
        () => Promise.resolve({ instruction }),
        () => 'win32',
      );
      await expect(route.run(params, signal)).resolves.toEqual(reply);
      const cancellation = { ...params, cancel: true as const };
      await expect(route.run(cancellation, signal)).resolves.toEqual(reply);
      expect(instruction).toHaveBeenNthCalledWith(
        1,
        'worker.agent.subagent.run',
        params,
        { metadata: { idempotencyKey: 'run' }, signal },
      );
      expect(instruction).toHaveBeenNthCalledWith(
        2,
        'worker.agent.subagent.run',
        { ...params, cancel: true },
        { metadata: { idempotencyKey: 'cancel:run' }, signal },
      );
    });
    it('fails closed on a lost reply or another child’s receipt, and asks the daemon to stop the child', async () => {
      const replies = [
        (): Promise<unknown> => Promise.reject(new Error('offline')),
        (): Promise<unknown> =>
          Promise.resolve({ subagentRunId: 'other', status: 'completed' }),
      ];
      const instruction = jest.fn<Promise<unknown>, [string, unknown, unknown]>(
        (_name, dispatched) =>
          typeof dispatched === 'object' &&
          dispatched !== null &&
          'cancel' in dispatched
            ? Promise.reject(new Error('offline'))
            : (replies.shift()?.() ?? Promise.reject(new Error('unexpected'))),
      );
      const route = createDaemonSubagentRunRoute(
        () => Promise.resolve({ instruction }),
        () => 'linux',
      );
      for (let i = 0; i < 2; i++)
        await expect(route.run(params, signal)).rejects.toMatchObject({
          payload: { kind: 'unavailable', retry: { kind: 'never' } },
        });
      // Each unconfirmed run is followed by a best-effort cancel; a cancel
      // that is itself lost sends nothing more.
      expect(
        instruction.mock.calls.map(([, dispatched]) => dispatched),
      ).toEqual([
        params,
        { ...params, cancel: true },
        params,
        { ...params, cancel: true },
      ]);
      const [, , options] = instruction.mock.lastCall ?? [];
      expect(options).toMatchObject({
        metadata: { idempotencyKey: 'cancel:run' },
      });
      instruction.mockClear();
      await expect(
        route.run({ ...params, cancel: true }, signal),
      ).rejects.toMatchObject({ payload: { kind: 'unavailable' } });
      expect(instruction).toHaveBeenCalledTimes(1);
    });
  });
  registerDaemonSubagentRouting();
}

/** A broker request for a depth-0 child of the chat turn of message `message`. */
function childRequest(
  overrides: {
    route?: Partial<AgentRunRequest['route']>;
    task?: Partial<AgentRunRequest['task']>;
    signal?: AbortSignal;
  } = {},
): AgentRunRequest {
  return {
    delegationId: 'child',
    runGeneration: 1,
    launchKey: 'key',
    cwd: '/repo',
    effectivePermission: 'read-only',
    signal: overrides.signal ?? new AbortController().signal,
    parent: {
      harnessId: 'claude',
      projectId: 'ws',
      worktreeId: 'wt',
      chatId: 'chat',
      sessionKey: 's',
      turnId: 'native',
      userMessageId: 'message',
      toolCallId: 'tool',
      runtimeGeneration: 1,
      depth: 0,
    },
    route: {
      selectedModelId: 'model',
      selectedModelLabel: 'Model',
      runtimeModelId: 'model',
      runtimeModelLabel: 'Model',
      harnessId: 'codex',
      runtimeKind: 'codex-app-server',
      runnerRegistrationId: 'local-delegation-codex-v1',
      runtimeVersion: '1',
      adapterVersion: '1',
      modelSource: 'native',
      providerType: 'codex',
      assignmentRevision: 'a',
      billingAuthority: 'native',
      aiCreditsRouted: false,
      capabilities: [],
      supportedThinkingLevels: [],
      capabilitySnapshotHash: 'hash',
      capabilityGeneration: 1,
      policyRevision: 'p',
      ...overrides.route,
    },
    task: {
      modelId: 'model',
      description: 'Read',
      prompt: 'inspect',
      executionMode: 'foreground',
      contextPolicy: 'task_only',
      isolation: 'shared_worktree',
      ...overrides.task,
    },
  };
}

const claudeRoute = {
  harnessId: 'claude',
  providerType: 'claude',
  runtimeKind: 'claude-agent-sdk',
  runnerRegistrationId: 'local-delegation-claude-v1',
};

function fakeRunner(harnessId: string): AgentRunnerAdapter & {
  start: jest.Mock;
  stop: jest.Mock;
  close: jest.Mock;
  steer: jest.Mock;
} {
  return {
    harnessId,
    runtimeKind: 'fake',
    adapterVersion: '1',
    canRun: jest.fn().mockResolvedValue({ available: true }),
    start: jest.fn(
      async (request: AgentRunRequest, sink: DelegatedEventSink) => {
        await sink({
          delegationId: request.delegationId,
          runGeneration: request.runGeneration,
          sequence: 1,
          occurredAt: 1,
          event: {
            type: 'terminal',
            status: 'completed',
            finalText: 'local answer',
          },
        });
        return { runId: 'native-run' };
      },
    ),
    stop: jest.fn().mockResolvedValue({ stopped: true }),
    close: jest.fn().mockResolvedValue(undefined),
    steer: jest.fn().mockResolvedValue({ kind: 'accepted', attemptId: 'a' }),
  };
}

export function registerDaemonSubagentRouting(): void {
  describe('delegated child routing (CAN-9909)', () => {
    afterEach(() => {
      resetDaemonLaunchedTurns();
      jest.restoreAllMocks();
    });
    const launched = (selectedModelId: string | null = 'model'): void =>
      recordDaemonLaunchedTurn(
        { workspaceId: 'ws', worktreeId: 'wt', chatId: 'chat' },
        { messageId: 'message', selectedModelId },
      );

    it('routes only a served Codex child of a daemon-launched turn, on every platform', () => {
      const linux = (): 'linux' => 'linux';
      expect(routesSubagentToDaemon(childRequest(), linux)).toBe(false);
      launched();
      expect(routesSubagentToDaemon(childRequest(), linux)).toBe(true);
      expect(routesSubagentToDaemon(childRequest(), () => 'win32')).toBe(true);
      expect(routesSubagentToDaemon(childRequest(), () => 'darwin')).toBe(true);
      for (const refused of [
        childRequest({ route: claudeRoute }),
        childRequest({ route: { selectedModelId: 'other' } }),
        childRequest({ route: { billingAuthority: 'gateway' } }),
        childRequest({ route: { authAccountKey: 'account' } }),
        childRequest({ task: { isolation: 'worktree' } }),
        childRequest({ task: { permissions: { writePaths: ['src'] } } }),
        childRequest({ task: { allowNestedDelegation: true } }),
        childRequest({ task: { capabilities: ['plugin'] } }),
        { ...childRequest(), resumeSessionId: 'thread' },
        {
          ...childRequest(),
          parent: { ...childRequest().parent, userMessageId: 'old' },
        },
        {
          ...childRequest(),
          parent: {
            ...childRequest().parent,
            depth: 1,
            parentDelegationId: 'parent',
            parentRunGeneration: 1,
          },
        },
        { ...childRequest(), surface: 'cowork-chat' as const },
      ])
        expect(routesSubagentToDaemon(refused, linux)).toBe(false);
      launched(null);
      expect(routesSubagentToDaemon(childRequest(), linux)).toBe(false);
    });

    it('keeps a Claude child on its own runner through the production wiring, with its answer and steering', async () => {
      launched();
      const runner = fakeRunner('claude');
      const begin = jest.fn();
      const execute = jest.fn(<T>(fn: () => T | Promise<T>) =>
        Promise.resolve(fn()),
      );
      const settle = jest.fn();
      const beginStaged = jest.fn().mockResolvedValue({
        subagentRunId: 'staged',
        execute,
        settle,
      });
      const wrapped = withSubagentWorkerRuns(runner, { begin, beginStaged });
      const sink = jest
        .fn<Promise<void>, Parameters<DelegatedEventSink>>()
        .mockResolvedValue(undefined);
      const request = childRequest({ route: claudeRoute });
      await expect(wrapped.start(request, sink)).resolves.toEqual({
        runId: 'native-run',
      });
      expect(begin).not.toHaveBeenCalled();
      expect(beginStaged).toHaveBeenCalledWith(
        expect.objectContaining({
          delegationId: 'child',
          harnessId: 'claude',
          parentTurnId: 'message',
        }),
      );
      expect(runner.start).toHaveBeenCalledWith(request, expect.any(Function));
      expect(sink.mock.calls[0]?.[0]).toMatchObject({
        event: { type: 'terminal', finalText: 'local answer' },
      });
      await expect(
        wrapped.steer?.(
          { runId: 'native-run' },
          {
            delegationId: 'child',
            runGeneration: 1,
            attemptId: 'a',
            message: 'go',
          },
        ),
      ).resolves.toEqual({ kind: 'accepted', attemptId: 'a' });
      await expect(
        wrapped.stop({ runId: 'native-run' }, 'user_cancelled'),
      ).resolves.toEqual({ stopped: true });
      await wrapped.close({ runId: 'native-run' });
      expect(runner.close).toHaveBeenCalledTimes(1);
      await Promise.resolve();
      await Promise.resolve();
      expect(settle).toHaveBeenCalledWith('cancelled');
    });

    it('returns a daemon Codex child’s answer to its parent and refuses its steering typed', async () => {
      launched();
      const runner = fakeRunner('codex');
      const settled = Promise.withResolvers<CoreSubagentRunResult>();
      const handle = {
        subagentRunId: 'daemon-run',
        settled: settled.promise,
        stop: jest.fn().mockResolvedValue(true),
      };
      const begin = jest.fn().mockResolvedValue(handle);
      const beginStaged = jest.fn();
      const wrapped = withSubagentWorkerRuns(runner, { begin, beginStaged });
      const delivered = Promise.withResolvers<void>();
      const events: unknown[] = [];
      const sink = jest.fn((event: { event: { type: string } }) => {
        events.push(event);
        if (event.event.type === 'terminal') delivered.resolve();
        return Promise.resolve();
      });
      await expect(wrapped.start(childRequest(), sink)).resolves.toEqual({
        runId: 'daemon-run',
      });
      expect(runner.start).not.toHaveBeenCalled();
      expect(beginStaged).not.toHaveBeenCalled();
      settled.resolve({
        status: 'completed',
        ref: {
          subagentRunId: 'daemon-run',
          operationId: 'op',
          delegationId: 'child',
          runGeneration: 1,
        },
        output: {
          finalText: 'It reads config.',
          items: [
            { type: 'thinking', text: 'Looking' },
            { type: 'text', text: 'It reads config.' },
          ],
          truncated: false,
        },
      });
      await delivered.promise;
      expect(events).toMatchObject([
        {
          delegationId: 'child',
          runGeneration: 1,
          sequence: 1,
          event: { type: 'started' },
        },
        {
          sequence: 2,
          event: {
            type: 'transcript',
            items: [
              { id: 'daemon-run:0', type: 'thinking', text: 'Looking' },
              { id: 'daemon-run:1', type: 'text', text: 'It reads config.' },
            ],
          },
        },
        {
          sequence: 3,
          event: {
            type: 'terminal',
            status: 'completed',
            finalText: 'It reads config.',
          },
        },
      ]);
      await expect(
        wrapped.steer?.(
          { runId: 'daemon-run' },
          {
            delegationId: 'child',
            runGeneration: 1,
            attemptId: 'a',
            message: 'go',
          },
        ),
      ).resolves.toMatchObject({ kind: 'rejected', attemptId: 'a' });
      expect(runner.steer).not.toHaveBeenCalled();
      await expect(
        wrapped.stop({ runId: 'daemon-run' }, 'user_cancelled'),
      ).resolves.toEqual({ stopped: true });
      handle.stop.mockResolvedValueOnce(false);
      await expect(
        wrapped.stop({ runId: 'daemon-run' }, 'user_cancelled'),
      ).resolves.toMatchObject({
        stopped: false,
        error: { code: 'launch_uncertain' },
      });
      await wrapped.close({ runId: 'daemon-run' });
      expect(runner.close).not.toHaveBeenCalled();
    });

    it('keeps a failed daemon child’s error and partial answer', () => {
      const ref = {
        subagentRunId: 'r',
        operationId: 'op',
        delegationId: 'child',
        runGeneration: 1,
      };
      expect(
        daemonChildEvents('r', {
          status: 'failed',
          ref,
          error: {
            kind: 'internal',
            code: 'worker.agent.subagentFailed',
            message: 'The subagent run ended with an error.',
            retry: { kind: 'never' },
          },
          output: { finalText: 'partial', items: [], truncated: true },
        }),
      ).toEqual([
        { type: 'started' },
        {
          type: 'terminal',
          status: 'failed',
          finalText: 'partial',
          error: {
            code: 'runtime_error',
            message: 'The subagent run ended with an error.',
            retryable: false,
          },
        },
      ]);
      expect(daemonChildEvents('r', { status: 'cancelled', ref })).toEqual([
        { type: 'started' },
        { type: 'terminal', status: 'cancelled' },
      ]);
    });

    it('records a daemon child’s transcript and truncation on its broker record', async () => {
      launched();
      const settled = Promise.withResolvers<CoreSubagentRunResult>();
      const begin = jest.fn().mockResolvedValue({
        subagentRunId: 'daemon-run',
        settled: settled.promise,
        stop: jest.fn().mockResolvedValue(true),
      });
      const wrapped = withSubagentWorkerRuns(fakeRunner('codex'), {
        begin,
        beginStaged: jest.fn(),
      });
      // The broker's own reducer, from the pending record it starts with.
      let state: DelegationRunState = createDelegationRunState('child', 1);
      const statuses: string[] = [];
      const delivered = Promise.withResolvers<void>();
      await wrapped.start(childRequest(), (event: AgentDelegationEvent) => {
        state = reduceDelegationEvent(state, event);
        statuses.push(state.status);
        if (event.event.type === 'terminal') delivered.resolve();
        return Promise.resolve();
      });
      expect(state.status).toBe('pending');
      settled.resolve({
        status: 'completed',
        ref: {
          subagentRunId: 'daemon-run',
          operationId: 'op',
          delegationId: 'child',
          runGeneration: 1,
        },
        output: {
          finalText: 'Clipped answer',
          items: [{ type: 'text', text: 'Clipped answer' }],
          truncated: true,
        },
      });
      await delivered.promise;
      expect(statuses).toEqual(['running', 'running', 'completed']);
      expect(typeof state.startedAt).toBe('number');
      expect(state).toMatchObject({
        status: 'completed',
        sequence: 3,
        outputTruncated: true,
        finalText: 'Clipped answer',
        transcript: [
          { id: 'daemon-run:0', type: 'text', text: 'Clipped answer' },
        ],
      });
    });

    it('sends the cancel when the broker aborts a daemon child, and a stop that raced completion is a stop', async () => {
      const settled = Promise.withResolvers<CoreSubagentRunResult>();
      const begin = jest
        .fn<Promise<{ settled: Promise<CoreSubagentRunResult> }>, [unknown]>()
        .mockResolvedValue({ settled: settled.promise });
      jest
        .spyOn(desktopRuntime, 'getActiveDesktopRuntimeIfAccepting')
        .mockReturnValue({
          subagentRuns: { begin, findLive: () => null },
          chatTurnRuns: { findLive: () => ({ operationId: 'parent-op' }) },
        } as unknown as ReturnType<
          typeof desktopRuntime.getActiveDesktopRuntimeIfAccepting
        >);
      const run = jest
        .spyOn(turnWorkerHost.desktopSubagentWorker, 'run')
        .mockResolvedValueOnce({ subagentRunId: 'x', status: 'completed' })
        .mockRejectedValueOnce(new Error('offline'))
        .mockResolvedValue({ subagentRunId: 'x', status: 'cancelled' });
      const controller = new AbortController();
      const handle = await beginSubagentRun(
        childRequest({ signal: controller.signal }),
      );
      expect(begin.mock.calls[0]?.[0]).toMatchObject({
        parentOperationId: 'parent-op',
        params: {
          delegationId: 'child',
          delegationRef: { parentTurnId: 'message' },
        },
      });
      // A stop answered with the finished run's result still stopped it.
      await expect(handle.stop()).resolves.toBe(true);
      expect(run).toHaveBeenLastCalledWith(
        expect.objectContaining({
          subagentRunId: handle.subagentRunId,
          cancel: true,
        }),
        expect.any(AbortSignal),
      );
      // The broker's abort alone (quarantine, close) reaches the daemon.
      const again = await beginSubagentRun(
        childRequest({ signal: controller.signal }),
      );
      controller.abort();
      await Promise.resolve();
      await Promise.resolve();
      expect(run).toHaveBeenLastCalledWith(
        expect.objectContaining({
          subagentRunId: again.subagentRunId,
          cancel: true,
        }),
        expect.any(AbortSignal),
      );
      // A stop the daemon never answered is not confirmed; a retry is sent.
      await expect(again.stop()).resolves.toBe(true);
      // An abort that lands while begin is still pending still reaches it.
      const late = new AbortController();
      begin.mockImplementationOnce(() => {
        late.abort();
        return Promise.resolve({ settled: settled.promise });
      });
      const raced = await beginSubagentRun(
        childRequest({ signal: late.signal }),
      );
      await Promise.resolve();
      expect(run).toHaveBeenLastCalledWith(
        expect.objectContaining({
          subagentRunId: raced.subagentRunId,
          cancel: true,
        }),
        expect.any(AbortSignal),
      );
      settled.resolve({
        status: 'completed',
        ref: {
          subagentRunId: 'x',
          operationId: 'op',
          delegationId: 'child',
          runGeneration: 1,
        },
      });
    });
  });
}
