import { CanopyOperationError } from '@canopy/core-runtime';
import {
  CLAUDE_WORKER_PROVIDER_ROUTING_ENV,
  isClaudeWorkerAccountEnvKey,
} from '@canopy/core-runtime/node/agent/claude-worker-launch';
import {
  IPC_CHANNELS,
  type WorkerCardData,
} from '@canopy/desktop-shared/types';
import type {
  CoreAgentClaudeWorkerEventsItem,
  CoreAgentClaudeWorkerSnapshot,
} from '@canopy/protocol/canopy-core';
import {
  createDaemonClaudeWorkerRunnerRoute,
  DAEMON_CLAUDE_WORKER_RUNNER_PLATFORMS,
  type DaemonClaudeWorkerRunnerClient,
  type DaemonClaudeWorkerRunnerRoute,
} from '../daemon-claude-worker-runner-route';
import {
  createDaemonWorkersIpcBridge,
  runDaemonClaudeWorker,
  type WorkerPushChannel,
  type WorkerPushPayload,
} from '../daemon-workers-ipc-bridge';
import { getFeatureFlagService } from '../../feature-flags';
import {
  getConfiguredClaudeWorkerConcurrencyLimit,
  getEffectiveClaudeWorkerConcurrencyLimit,
  isEligibleForDaemonClaudeWorkerRunner,
  DAEMON_CLAUDE_WORKER_HELPER_SWITCHOVER,
  setDaemonClaudeWorkerHelperSwitchoverForTests,
} from '../../lib/claude-tui-workers';
import {
  acquireDaemonClaudeWorkerSlot,
  configureClaudeWorkerSlots,
  daemonClaudeWorkerSlotsInUse,
  legacyClaudeWorkerLimit,
} from '../../lib/claude-worker-slots';

/** Runs `body` with no Claude account keys in process.env, then restores. */
function withCleanAccountEnv(body: () => void): void {
  const saved = new Map<string, string>();
  for (const name of Object.keys(process.env)) {
    if (isClaudeWorkerAccountEnvKey(name)) {
      const value = process.env[name];
      if (value !== undefined) saved.set(name, value);
      delete process.env[name];
    }
  }
  try {
    body();
  } finally {
    for (const name of Object.keys(process.env)) {
      if (isClaudeWorkerAccountEnvKey(name)) delete process.env[name];
    }
    for (const [name, value] of saved) process.env[name] = value;
  }
}

async function flushMicrotasks(): Promise<void> {
  for (let i = 0; i < 10; i += 1) {
    await new Promise<void>((resolveTick) => setImmediate(resolveTick));
  }
}

export function registerDaemonClaudeWorkerRunnerRouteSuite(): void {
  describe('daemon Claude worker runner route (CAN-9909 B4 Batch 1 + Batch 2)', () => {
    // The daemon helper path is exercised with the switchover gate on, which
    // is also the shipped default (pinned by its own test below).
    beforeEach(() => {
      setDaemonClaudeWorkerHelperSwitchoverForTests(true);
    });
    afterEach(() => {
      setDaemonClaudeWorkerHelperSwitchoverForTests(undefined);
    });

    it('routes eligible helpers to the daemon by default now that native transcript ports exist, and keeps them on the desktop worker when the gate is forced off', () => {
      expect(DAEMON_CLAUDE_WORKER_HELPER_SWITCHOVER).toBe(true);
      const flagSpy = jest
        .spyOn(getFeatureFlagService(), 'isEnabled')
        .mockReturnValue(true);
      try {
        withCleanAccountEnv(() => {
          const eligible = { settingSources: [], permission: { tools: [] } };
          setDaemonClaudeWorkerHelperSwitchoverForTests(undefined);
          expect(isEligibleForDaemonClaudeWorkerRunner(eligible)).toBe(true);
          setDaemonClaudeWorkerHelperSwitchoverForTests(false);
          expect(isEligibleForDaemonClaudeWorkerRunner(eligible)).toBe(false);
          expect(
            isEligibleForDaemonClaudeWorkerRunner({
              ...eligible,
              permission: { tools: ['Read'] },
              projectId: 'proj-1',
              worktreeId: 'wt-1',
            }),
          ).toBe(false);
          setDaemonClaudeWorkerHelperSwitchoverForTests(true);
          expect(isEligibleForDaemonClaudeWorkerRunner(eligible)).toBe(true);
        });
      } finally {
        flagSpy.mockRestore();
      }
    });

    it('enables darwin, linux, and win32 platforms', () => {
      expect(DAEMON_CLAUDE_WORKER_RUNNER_PLATFORMS).toEqual({
        darwin: true,
        linux: true,
        win32: true,
      });
    });

    it('routes all 8 operations over the proven owner session with idempotency keys on keyed instructions', async () => {
      const ensureOwnerSettlement = jest.fn(() => Promise.resolve());
      const instruction = jest.fn((op: string): Promise<unknown> => {
        if (op === 'core.agent.claudeWorker.stage') {
          return Promise.resolve({ workerRunId: 'run-1' });
        }
        if (op === 'worker.agent.claudeWorker.run') {
          return Promise.resolve({
            workerRunId: 'run-1',
            workerId: 'worker-1',
          });
        }
        if (op === 'core.agent.claudeWorker.cancel') {
          return Promise.resolve({
            workerId: 'worker-1',
            workerRunId: 'run-1',
            cancelled: true,
            status: 'cancelled',
          });
        }
        if (op === 'core.agent.claudeWorker.retry') {
          return Promise.resolve({
            workerId: 'worker-2',
            workerRunId: 'run-2',
            previousWorkerId: 'worker-1',
            previousWorkerRunId: 'run-1',
            worker: {
              workerId: 'worker-2',
              workerRunId: 'run-2',
              kind: 'branch_naming',
              label: 'Test worker',
              status: 'queued',
              startedAt: 1_700_000_000_100,
              canRetry: false,
            },
          });
        }
        return Promise.reject(new Error(`unexpected instruction ${op}`));
      });
      const query = jest.fn((op: string): Promise<unknown> => {
        if (op === 'worker.agent.claudeWorker.result') {
          return Promise.resolve({
            workerRunId: 'run-1',
            workerId: 'worker-1',
            status: 'running',
          });
        }
        if (op === 'core.agent.claudeWorker.get') {
          return Promise.resolve({
            worker: {
              workerId: 'worker-1',
              workerRunId: 'run-1',
              kind: 'branch_naming',
              label: 'Test worker',
              status: 'running',
              startedAt: 1_700_000_000_000,
              canRetry: false,
            },
          });
        }
        if (op === 'core.agent.claudeWorker.list') {
          return Promise.resolve({
            workers: [
              {
                workerId: 'worker-1',
                workerRunId: 'run-1',
                kind: 'branch_naming',
                label: 'Test worker',
                status: 'running',
                startedAt: 1_700_000_000_000,
                terminalId: 'term-1',
                canRetry: false,
              },
            ],
          });
        }
        return Promise.reject(new Error(`unexpected query ${op}`));
      });
      const openStream = jest.fn(
        (
          op: string,
          _params: unknown,
          opts: { onFrame: (frame: { kind: string; item?: unknown }) => void },
        ): Promise<unknown> => {
          if (op !== 'core.agent.claudeWorker.events') {
            return Promise.reject(new Error(`unexpected stream ${op}`));
          }
          opts.onFrame({
            kind: 'item',
            item: {
              type: 'exited',
              workerId: 'worker-1',
              workerRunId: 'run-1',
              status: 'success',
              canRetry: false,
            },
          });
          return Promise.resolve({ close: jest.fn() });
        },
      );

      const fakeClient: DaemonClaudeWorkerRunnerClient = {
        runtime: { agentCustody: 'desktop' },
        instruction:
          instruction as DaemonClaudeWorkerRunnerClient['instruction'],
        query: query as DaemonClaudeWorkerRunnerClient['query'],
        openStream: openStream as DaemonClaudeWorkerRunnerClient['openStream'],
      };

      for (const platform of ['darwin', 'linux', 'win32'] as const) {
        const route = createDaemonClaudeWorkerRunnerRoute({
          platform,
          ensureOwnerSettlement,
          getClient: () => Promise.resolve(fakeClient),
        });

        const staged = await route.stage(
          {
            kind: 'branch_naming',
            label: 'Test worker',
            scope: { projectId: 'proj-1', worktreeId: 'wt-1' },
            prompt: 'Generate name',
          },
          { idempotencyKey: 'stage-key-1' },
        );
        expect(staged).toEqual({ workerRunId: 'run-1' });

        const admitted = await route.run(
          {
            scope: { projectId: 'proj-1', worktreeId: 'wt-1' },
            workerRunId: 'run-1',
            kind: 'branch_naming',
          },
          { idempotencyKey: 'run-key-1' },
        );
        expect(admitted).toEqual({
          workerRunId: 'run-1',
          workerId: 'worker-1',
        });

        const res = await route.result({
          scope: {},
          workerRunId: 'run-1',
          waitMs: 500,
        });
        expect(res.status).toBe('running');

        const got = await route.get({ workerId: 'worker-1' });
        expect(got.worker.workerId).toBe('worker-1');

        const listed = await route.list({ includeSettled: false });
        expect(listed.workers).toHaveLength(1);

        const cancelled = await route.cancel({ workerId: 'worker-1' });
        expect(cancelled.cancelled).toBe(true);

        const retried = await route.retry(
          { workerId: 'worker-1' },
          { idempotencyKey: 'retry-key-1' },
        );
        expect(retried.workerId).toBe('worker-2');

        const streamed: CoreAgentClaudeWorkerEventsItem[] = [];
        const sub = await route.subscribeEvents((item) => {
          streamed.push(item);
        });
        expect(streamed).toEqual([
          {
            type: 'exited',
            workerId: 'worker-1',
            workerRunId: 'run-1',
            status: 'success',
            canRetry: false,
          },
        ]);
        sub.close();
      }

      expect(ensureOwnerSettlement).toHaveBeenCalledTimes(24);
      expect(instruction).toHaveBeenCalledWith(
        'core.agent.claudeWorker.stage',
        expect.objectContaining({ kind: 'branch_naming' }),
        expect.objectContaining({
          metadata: { idempotencyKey: 'stage-key-1' },
        }),
      );
      expect(instruction).toHaveBeenCalledWith(
        'worker.agent.claudeWorker.run',
        expect.objectContaining({ workerRunId: 'run-1' }),
        expect.objectContaining({
          metadata: { idempotencyKey: 'run-key-1' },
        }),
      );
      expect(instruction).toHaveBeenCalledWith(
        'core.agent.claudeWorker.retry',
        expect.objectContaining({ workerId: 'worker-1' }),
        expect.objectContaining({
          metadata: { idempotencyKey: 'retry-key-1' },
        }),
      );
    });

    it('bridges workers:list/cancel/retry and pushes started/updated/exited events to both windows', async () => {
      const pushed: Array<{
        channel: WorkerPushChannel;
        payload: WorkerPushPayload;
      }> = [];
      let emitFrame:
        | ((frame: { kind: string; item?: unknown }) => void)
        | undefined;
      let streamClosed = false;

      const localCard: WorkerCardData = {
        workerId: 'local-1',
        kind: 'pipeline_agent_prompt',
        label: 'Local pipeline worker',
        status: 'running',
        terminalId: 'local-term-1',
        startedAt: 1_700_000_000_000,
        linkTarget: {
          page: 'main',
          kind: 'worktree-chat',
          projectId: 'p',
          worktreeId: 'w',
          chatId: 'c',
        },
      };
      const localCancel = jest.fn(() => Promise.resolve());
      const localRetry = jest.fn(() => Promise.resolve());

      const fakeClient: DaemonClaudeWorkerRunnerClient = {
        instruction: jest.fn((op: string, params: { workerId?: string }) => {
          if (op === 'core.agent.claudeWorker.cancel') {
            if (params.workerId === 'missing-id') {
              return Promise.reject(
                new CanopyOperationError({
                  kind: 'not_found',
                  code: 'core.agent.claudeWorker.notFound',
                  message: 'not found',
                  retry: { kind: 'never' },
                }),
              );
            }
            return Promise.resolve({
              workerId: params.workerId ?? 'daemon-1',
              workerRunId: 'run-d1',
              cancelled: true,
              status: 'cancelled',
            });
          }
          if (op === 'core.agent.claudeWorker.retry') {
            return Promise.resolve({
              workerId: 'daemon-2',
              workerRunId: 'run-d2',
              previousWorkerId: params.workerId ?? 'daemon-1',
              previousWorkerRunId: 'run-d1',
              worker: {
                workerId: 'daemon-2',
                workerRunId: 'run-d2',
                kind: 'branch_naming',
                label: 'Daemon worker',
                status: 'queued',
                startedAt: 1_700_000_000_500,
                canRetry: false,
              },
            });
          }
          return Promise.reject(new Error(`unexpected ${op}`));
        }) as DaemonClaudeWorkerRunnerClient['instruction'],
        query: jest.fn((op: string) => {
          if (op === 'core.agent.claudeWorker.list') {
            return Promise.resolve({
              workers: [
                {
                  workerId: 'daemon-1',
                  workerRunId: 'run-d1',
                  kind: 'branch_naming',
                  label: 'Daemon worker',
                  status: 'running',
                  startedAt: 1_700_000_000_200,
                  terminalId: 'term-d1',
                  projectId: 'proj-1',
                  worktreeId: 'wt-1',
                  chatId: 'chat-1',
                  canRetry: false,
                },
              ],
            });
          }
          return Promise.reject(new Error(`unexpected ${op}`));
        }) as DaemonClaudeWorkerRunnerClient['query'],
        openStream: jest.fn(
          (
            _op: string,
            _params: unknown,
            opts: {
              onFrame: (frame: { kind: string; item?: unknown }) => void;
            },
          ): Promise<unknown> => {
            emitFrame = opts.onFrame;
            return Promise.resolve({
              close: () => {
                streamClosed = true;
              },
            });
          },
        ) as DaemonClaudeWorkerRunnerClient['openStream'],
      };

      const route = createDaemonClaudeWorkerRunnerRoute({
        platform: 'win32',
        ensureOwnerSettlement: () => Promise.resolve(),
        getClient: () => Promise.resolve(fakeClient),
      });

      const bridge = createDaemonWorkersIpcBridge({
        route,
        send: (channel, payload) => {
          pushed.push({ channel, payload });
        },
        local: {
          listWorkers: () => [localCard],
          cancel: localCancel,
          retry: localRetry,
        },
      });

      try {
        const cards = await bridge.listWorkers();
        expect(cards.map((c) => c.workerId)).toEqual(['local-1', 'daemon-1']);
        const daemonCard = cards.find((c) => c.workerId === 'daemon-1');
        // The private daemon PTY id is never handed to the terminal pane.
        expect(daemonCard?.terminalId).toBe('');
        expect(daemonCard?.liveOutput).toBe(false);
        // CAN-9909: live daemon cards restart in place (retry inPlace).
        expect(daemonCard?.restartable).toBe(true);
        expect(
          cards.find((c) => c.workerId === 'local-1')?.restartable,
        ).toBeUndefined();
        // Stream open reconciles the visible daemon cards with a snapshot.
        await flushMicrotasks();
        expect(pushed).toMatchObject([
          {
            channel: IPC_CHANNELS.workerStarted,
            payload: { worker: { workerId: 'daemon-1', status: 'running' } },
          },
        ]);
        pushed.length = 0;
        expect(daemonCard?.linkTarget).toEqual({
          page: 'main',
          kind: 'worktree-chat',
          projectId: 'proj-1',
          worktreeId: 'wt-1',
          chatId: 'chat-1',
        });

        // Push events flow from core.agent.claudeWorker.events -> workers:* channels.
        expect(emitFrame).toBeDefined();
        if (!emitFrame) {
          throw new Error('Expected daemon event stream frame handler');
        }
        emitFrame({
          kind: 'item',
          item: {
            type: 'started',
            worker: {
              workerId: 'daemon-2',
              workerRunId: 'run-d2',
              kind: 'branch_naming',
              label: 'Retried',
              status: 'queued',
              startedAt: 1_700_000_001_000,
              canRetry: false,
            },
          },
        });
        emitFrame({
          kind: 'item',
          item: {
            type: 'updated',
            workerId: 'daemon-2',
            workerRunId: 'run-d2',
            patch: { status: 'running', terminalId: 'term-d2' },
          },
        });
        emitFrame({
          kind: 'item',
          item: {
            type: 'exited',
            workerId: 'daemon-2',
            workerRunId: 'run-d2',
            status: 'success',
            canRetry: false,
          },
        });

        expect(pushed).toMatchObject([
          {
            channel: IPC_CHANNELS.workerStarted,
            payload: {
              worker: {
                workerId: 'daemon-2',
                status: 'queued',
              },
            },
          },
          {
            channel: IPC_CHANNELS.workerUpdated,
            payload: {
              workerId: 'daemon-2',
              patch: { status: 'running' },
            },
          },
          {
            channel: IPC_CHANNELS.workerExited,
            payload: {
              workerId: 'daemon-2',
              status: 'success',
            },
          },
        ]);

        // Local worker cancels/retries locally; daemon worker routes to daemon.
        await bridge.cancelWorker('local-1');
        expect(localCancel).toHaveBeenCalledWith('local-1');
        await bridge.retryWorker('local-1');
        expect(localRetry).toHaveBeenCalledWith('local-1');

        await bridge.cancelWorker('daemon-1');
        await bridge.cancelWorker('missing-id');
        // CAN-9909: workers:retry restarts a live daemon worker in place;
        // it only ever sends `inPlace`, which the daemon refuses for a
        // settled worker, so the paired-desktop tunnel never relaunches one.
        await bridge.retryWorker('daemon-1');
        const retryParams = jest
          .mocked(fakeClient.instruction)
          .mock.calls.filter(
            (call) => call[0] === 'core.agent.claudeWorker.retry',
          )
          .map((call) => call[1]);
        expect(retryParams).toEqual([{ workerId: 'daemon-1', inPlace: true }]);
        await expect(bridge.cancelWorker('   ')).rejects.toBeInstanceOf(
          CanopyOperationError,
        );
      } finally {
        bridge.dispose();
        expect(streamClosed).toBe(true);
      }
    });

    it('executes eligible plugin-free workers through runDaemonClaudeWorker without sending partial checkout scopes', async () => {
      let pollCount = 0;
      const stageSpy = jest.fn(() =>
        Promise.resolve({ workerRunId: 'run-e1' }),
      );
      const runSpy = jest.fn(() =>
        Promise.resolve({ workerRunId: 'run-e1', workerId: 'worker-e1' }),
      );
      const cancelSpy = jest.fn(() =>
        Promise.resolve({
          workerId: 'worker-e1',
          workerRunId: 'run-e1',
          cancelled: true,
          status: 'cancelled' as const,
        }),
      );
      const resultSpy = jest.fn(() => {
        pollCount += 1;
        if (pollCount === 1) {
          return Promise.resolve({
            workerRunId: 'run-e1',
            workerId: 'worker-e1',
            status: 'running' as const,
          });
        }
        return Promise.resolve({
          workerRunId: 'run-e1',
          workerId: 'worker-e1',
          status: 'success' as const,
          value: { branch: 'feat/test' },
          finalText: 'feat/test',
          usage: { inputTokens: 12, outputTokens: 8 },
          transcriptJsonl: '{"type":"user"}\n{"type":"assistant"}',
        });
      });

      const createdIds: string[] = [];
      const startedIds: string[] = [];
      const res = await runDaemonClaudeWorker<{ branch: string }>(
        {
          kind: 'branch_naming',
          label: 'Branch name',
          prompt: 'Pick a branch',
          schema: {
            type: 'object',
            properties: { branch: { type: 'string' } },
            required: ['branch'],
          },
          isResult: (value): value is { branch: string } => {
            if (typeof value !== 'object' || value === null) return false;
            const candidate = Object.entries(value).find(
              ([key]) => key === 'branch',
            );
            return candidate !== undefined && typeof candidate[1] === 'string';
          },
          // Partial scope (projectId without worktreeId) must be omitted so the
          // daemon receives an explicitly unscoped request instead of a partial checkout scope.
          projectId: 'proj-only',
          chatId: 'chat-1',
          onCreated: (id) => createdIds.push(id),
          onStarted: (id) => startedIds.push(id),
        },
        {
          pollWaitMs: 50,
          route: {
            stage: stageSpy,
            run: runSpy,
            result: resultSpy,
            cancel: cancelSpy,
            get: jest.fn(),
            list: jest.fn(),
            retry: jest.fn(),
            subscribeEvents: jest.fn(),
          },
        },
      );

      expect(stageSpy).toHaveBeenCalledWith(
        expect.objectContaining({
          scope: { chatId: 'chat-1' },
          settingSources: [],
        }),
        expect.anything(),
      );
      expect(createdIds).toEqual(['worker-e1']);
      expect(startedIds).toEqual(['worker-e1']);
      expect(res).toMatchObject({
        workerId: 'worker-e1',
        // The daemon run id is never a resumable Claude session.
        sessionId: '',
        sessionStarted: false,
        // The bounded session transcript reaches helper task records.
        transcriptJsonl: '{"type":"user"}\n{"type":"assistant"}',
        status: 'success',
        result: { branch: 'feat/test' },
        finalText: 'feat/test',
        usage: { inputTokens: 12, outputTokens: 8 },
      });
    });

    it('reconciles daemon cards after a stream gap: settled or evicted workers exit, live ones refresh, exits during the snapshot win', async () => {
      const pushed: Array<{
        channel: WorkerPushChannel;
        payload: WorkerPushPayload;
      }> = [];
      const onEnds: Array<() => void> = [];
      const frames: Array<(item: CoreAgentClaudeWorkerEventsItem) => void> = [];
      let listCall = 0;
      let releaseThirdList: (() => void) | undefined;
      let releaseHeldList: (() => void) | undefined;
      let nextSnapshot: CoreAgentClaudeWorkerSnapshot[] = [];
      const snapshot = (
        workerId: string,
        status: 'running' | 'failure' | 'queued',
      ): CoreAgentClaudeWorkerSnapshot => ({
        workerId,
        workerRunId: `run-${workerId}`,
        kind: 'branch_naming',
        label: workerId,
        status,
        startedAt: 1_700_000_000_000,
        canRetry: status === 'failure',
      });
      const list = jest.fn(async () => {
        listCall += 1;
        if (listCall === 1) {
          return {
            workers: [snapshot('a', 'running'), snapshot('b', 'running')],
          };
        }
        if (listCall === 2) {
          // After the gap: `a` failed, `b` was evicted, `c` started.
          return {
            workers: [snapshot('a', 'failure'), snapshot('c', 'running')],
          };
        }
        if (listCall === 3) {
          // Third snapshot is taken before `c` exits but returns after.
          await new Promise<void>((resolveList) => {
            releaseThirdList = resolveList;
          });
          return { workers: [snapshot('c', 'running')] };
        }
        if (listCall === 4) {
          // Seeds `e` as a known live card.
          return { workers: [snapshot('e', 'queued')] };
        }
        await new Promise<void>((resolveList) => {
          releaseHeldList = resolveList;
        });
        return { workers: nextSnapshot };
      });
      const route = {
        stage: jest.fn(),
        run: jest.fn(),
        result: jest.fn(),
        cancel: jest.fn(),
        get: jest.fn(),
        retry: jest.fn(),
        list,
        subscribeEvents: jest.fn(
          (
            onItem: (item: CoreAgentClaudeWorkerEventsItem) => void,
            opts: { onEnd?: () => void },
          ) => {
            frames.push(onItem);
            onEnds.push(() => opts.onEnd?.());
            return Promise.resolve({ close: () => undefined });
          },
        ),
      };
      const bridge = createDaemonWorkersIpcBridge({
        route,
        send: (channel, payload) => {
          pushed.push({ channel, payload });
        },
        reconnectBaseDelayMs: 1,
        maxReconnectDelayMs: 1,
      });
      try {
        bridge.ensureEventsSubscribed();
        await flushMicrotasks();
        expect(pushed.map((p) => p.channel)).toEqual([
          IPC_CHANNELS.workerStarted,
          IPC_CHANNELS.workerStarted,
        ]);
        pushed.length = 0;

        // Stream gap, then reconnect.
        onEnds[0]();
        await new Promise<void>((resolveTick) => setTimeout(resolveTick, 20));
        await flushMicrotasks();
        expect(pushed).toEqual(
          expect.arrayContaining([
            {
              channel: IPC_CHANNELS.workerExited,
              payload: { workerId: 'a', status: 'failure' },
            },
            {
              channel: IPC_CHANNELS.workerExited,
              payload: { workerId: 'b', status: 'interrupted' },
            },
          ]),
        );
        expect(pushed).toHaveLength(3);
        const startedC = pushed.find(
          (p) => p.channel === IPC_CHANNELS.workerStarted,
        );
        expect(
          startedC && 'worker' in startedC.payload
            ? startedC.payload.worker.workerId
            : undefined,
        ).toBe('c');
        pushed.length = 0;

        // Another gap; `c` exits on the new stream while the snapshot is in
        // flight, so the stale snapshot must not resurrect its card.
        onEnds[1]();
        await new Promise<void>((resolveTick) => setTimeout(resolveTick, 20));
        await flushMicrotasks();
        expect(releaseThirdList).toBeDefined();
        frames[2]({
          type: 'exited',
          workerId: 'c',
          workerRunId: 'run-c',
          status: 'success',
          canRetry: false,
        });
        releaseThirdList?.();
        await flushMicrotasks();
        expect(pushed).toEqual([
          {
            channel: IPC_CHANNELS.workerExited,
            payload: { workerId: 'c', status: 'success' },
          },
        ]);
        pushed.length = 0;

        // Another gap. While the (older) snapshot is in flight, `d` is
        // admitted and `e` moves to running: the snapshot predates both, so
        // reconcile must neither exit `d` nor roll `e` back to `queued`.
        // (First a reconnect that seeds `e` as a known live card.)
        onEnds[2]();
        await new Promise<void>((resolveTick) => setTimeout(resolveTick, 20));
        await flushMicrotasks();
        expect(pushed.map((p) => p.channel)).toEqual([
          IPC_CHANNELS.workerStarted,
        ]);
        pushed.length = 0;
        nextSnapshot = [snapshot('e', 'queued')];
        onEnds[3]();
        await new Promise<void>((resolveTick) => setTimeout(resolveTick, 20));
        await flushMicrotasks();
        expect(releaseHeldList).toBeDefined();
        expect(pushed).toEqual([]);
        frames[4]({ type: 'started', worker: snapshot('d', 'queued') });
        frames[4]({
          type: 'updated',
          workerId: 'e',
          workerRunId: 'run-e',
          patch: { status: 'running' },
        });
        releaseHeldList?.();
        await flushMicrotasks();
        expect(pushed.map((p) => p.channel)).toEqual([
          IPC_CHANNELS.workerStarted,
          IPC_CHANNELS.workerUpdated,
        ]);
      } finally {
        bridge.dispose();
      }
    });

    it('cancels by the staged workerRunId when Stop lands while daemon admission is in flight', async () => {
      let resolveRun:
        | ((value: { workerRunId: string; workerId: string }) => void)
        | undefined;
      const cancelCalls: unknown[] = [];
      const controller = new AbortController();
      const route = {
        stage: jest.fn(() => Promise.resolve({ workerRunId: 'run-x' })),
        run: jest.fn(
          (_params: unknown, opts: { signal?: AbortSignal }) =>
            new Promise<{ workerRunId: string; workerId: string }>(
              (resolveAdmission, rejectAdmission) => {
                resolveRun = resolveAdmission;
                opts.signal?.addEventListener('abort', () => {
                  rejectAdmission(new Error('reply abandoned'));
                });
              },
            ),
        ),
        cancel: jest.fn((params: unknown) => {
          cancelCalls.push(params);
          return Promise.reject(
            new CanopyOperationError({
              kind: 'not_found',
              code: 'core.agent.claudeWorker.notFound',
              message: 'not found',
              retry: { kind: 'never' },
            }),
          );
        }),
        // The revoked staged run is unknown to the daemon, so the slot hold
        // ends at once.
        result: jest.fn(() =>
          Promise.reject(
            new CanopyOperationError({
              kind: 'not_found',
              code: 'worker.agent.claudeWorkerNotFound',
              message: 'not found',
              retry: { kind: 'never' },
            }),
          ),
        ),
        get: jest.fn(),
        list: jest.fn(),
        retry: jest.fn(),
        subscribeEvents: jest.fn(),
      };
      const pending = runDaemonClaudeWorker(
        {
          kind: 'branch_naming',
          label: 'Stopped',
          prompt: 'x',
          signal: controller.signal,
        },
        {
          route: route as unknown as DaemonClaudeWorkerRunnerRoute,
        },
      );
      await flushMicrotasks();
      expect(resolveRun).toBeDefined();
      controller.abort();
      await expect(pending).rejects.toThrow('reply abandoned');
      // Cancel by run id at abort time, and again after the reply died.
      expect(cancelCalls).toEqual([
        { workerRunId: 'run-x' },
        { workerRunId: 'run-x' },
      ]);
      // Only the post-return settlement hold asks; the poll loop never ran.
      expect(
        route.result.mock.calls.every(
          (call: unknown[]) =>
            (call[0] as { workerRunId?: string }).workerRunId === 'run-x',
        ),
      ).toBe(true);
    });

    it('enforces one Maximum concurrent workers budget across the retained queue and daemon-routed helpers', async () => {
      const baseline = daemonClaudeWorkerSlotsInUse();
      let legacyActive = 1;
      const released: number[] = [];
      configureClaudeWorkerSlots({
        limit: () => Promise.resolve(1 + baseline),
        legacyActive: () => legacyActive,
        onDaemonSlotReleased: () => {
          released.push(daemonClaudeWorkerSlotsInUse());
        },
      });
      try {
        // A retained worker holds the only slot: the daemon helper waits.
        let acquired = false;
        const pendingSlot = acquireDaemonClaudeWorkerSlot().then((release) => {
          acquired = true;
          return release;
        });
        await new Promise<void>((resolveTick) => setTimeout(resolveTick, 300));
        expect(acquired).toBe(false);
        legacyActive = 0;
        const release = await pendingSlot;
        expect(daemonClaudeWorkerSlotsInUse()).toBe(baseline + 1);
        // The retained queue's share shrinks while the daemon helper runs.
        expect(legacyClaudeWorkerLimit(baseline + 1)).toBe(0);
        // A waiting helper can be stopped before it takes a slot.
        const stop = new AbortController();
        const waiting = acquireDaemonClaudeWorkerSlot(stop.signal);
        stop.abort();
        await expect(waiting).rejects.toThrow();
        release();
        release();
        expect(daemonClaudeWorkerSlotsInUse()).toBe(baseline);
        expect(legacyClaudeWorkerLimit(baseline + 1)).toBe(1);
        // Freeing the slot re-pumps the retained queue exactly once.
        expect(released).toEqual([baseline]);
      } finally {
        configureClaudeWorkerSlots(undefined);
      }
    });

    it('holds the shared worker slot until the daemon confirms settlement, even when result polling throws', async () => {
      configureClaudeWorkerSlots({
        limit: () => Promise.resolve(5),
        legacyActive: () => 0,
        onDaemonSlotReleased: () => undefined,
      });
      const baseline = daemonClaudeWorkerSlotsInUse();
      let settled = false;
      let resultCalls = 0;
      const route = {
        stage: jest.fn(() => Promise.resolve({ workerRunId: 'run-h' })),
        run: jest.fn(() =>
          Promise.resolve({ workerRunId: 'run-h', workerId: 'worker-h' }),
        ),
        result: jest.fn(() => {
          resultCalls += 1;
          if (resultCalls === 1) {
            // Owner connection blip while the worker keeps running.
            return Promise.reject(new Error('owner connection lost'));
          }
          return Promise.resolve(
            settled
              ? {
                  workerRunId: 'run-h',
                  workerId: 'worker-h',
                  status: 'cancelled' as const,
                  finalText: '',
                  usage: {},
                }
              : {
                  workerRunId: 'run-h',
                  workerId: 'worker-h',
                  status: 'running' as const,
                },
          );
        }),
        cancel: jest.fn(),
        get: jest.fn(),
        list: jest.fn(),
        retry: jest.fn(),
        subscribeEvents: jest.fn(),
      };
      try {
        await expect(
          runDaemonClaudeWorker(
            { kind: 'branch_naming', label: 'Held', prompt: 'x' },
            { route, pollWaitMs: 10, settleRetryMs: 5 },
          ),
        ).rejects.toThrow('owner connection lost');
        // The daemon worker is still running: its slot stays taken.
        await new Promise<void>((resolveTick) => setTimeout(resolveTick, 50));
        expect(daemonClaudeWorkerSlotsInUse()).toBe(baseline + 1);
        settled = true;
        for (
          let i = 0;
          i < 50 && daemonClaudeWorkerSlotsInUse() > baseline;
          i += 1
        ) {
          await new Promise<void>((resolveTick) => setTimeout(resolveTick, 10));
        }
        expect(daemonClaudeWorkerSlotsInUse()).toBe(baseline);
      } finally {
        configureClaudeWorkerSlots(undefined);
      }
    });

    it('uses the configured worker limit for the shared budget even when the retained host is off', () => {
      expect(
        getConfiguredClaudeWorkerConcurrencyLimit({
          workerConcurrencyLimit: 3,
        }),
      ).toBe(3);
      expect(
        getConfiguredClaudeWorkerConcurrencyLimit({
          workerConcurrencyLimit: 99,
        }),
      ).toBe(16);
      expect(getConfiguredClaudeWorkerConcurrencyLimit(null)).toBe(5);
      const unavailable = jest
        .spyOn(getFeatureFlagService(), 'isEnabled')
        .mockReturnValue(false);
      try {
        // The retained host's effective limit drops to 0; the configured one
        // (used for daemon-routed helpers) does not.
        expect(
          getEffectiveClaudeWorkerConcurrencyLimit({
            workerConcurrencyLimit: 3,
          }),
        ).toBe(0);
        expect(
          getConfiguredClaudeWorkerConcurrencyLimit({
            workerConcurrencyLimit: 3,
          }),
        ).toBe(3);
      } finally {
        unavailable.mockRestore();
      }
    });

    it('shows a worker missed during a stream gap even when only its update raced the snapshot', async () => {
      const pushed: Array<{
        channel: WorkerPushChannel;
        payload: WorkerPushPayload;
      }> = [];
      const onEnds: Array<() => void> = [];
      const frames: Array<(item: CoreAgentClaudeWorkerEventsItem) => void> = [];
      let listCall = 0;
      let releaseHeld: (() => void) | undefined;
      const route = {
        stage: jest.fn(),
        run: jest.fn(),
        result: jest.fn(),
        cancel: jest.fn(),
        get: jest.fn(),
        retry: jest.fn(),
        list: jest.fn(async () => {
          listCall += 1;
          if (listCall === 1) return { workers: [] };
          await new Promise<void>((resolveList) => {
            releaseHeld = resolveList;
          });
          return {
            workers: [
              {
                workerId: 'f',
                workerRunId: 'run-f',
                kind: 'branch_naming',
                label: 'f',
                status: 'queued' as const,
                startedAt: 1_700_000_000_000,
                canRetry: false,
              },
            ],
          };
        }),
        subscribeEvents: jest.fn(
          (
            onItem: (item: CoreAgentClaudeWorkerEventsItem) => void,
            opts: { onEnd?: () => void },
          ) => {
            frames.push(onItem);
            onEnds.push(() => opts.onEnd?.());
            return Promise.resolve({ close: () => undefined });
          },
        ),
      };
      const bridge = createDaemonWorkersIpcBridge({
        route,
        send: (channel, payload) => {
          pushed.push({ channel, payload });
        },
        reconnectBaseDelayMs: 1,
        maxReconnectDelayMs: 1,
      });
      try {
        bridge.ensureEventsSubscribed();
        await flushMicrotasks();
        expect(pushed).toEqual([]);
        // `f` started during the gap; only its update reaches the new stream
        // before the snapshot returns.
        onEnds[0]();
        await new Promise<void>((resolveTick) => setTimeout(resolveTick, 20));
        await flushMicrotasks();
        frames[1]({
          type: 'updated',
          workerId: 'f',
          workerRunId: 'run-f',
          patch: { status: 'running' },
        });
        releaseHeld?.();
        await flushMicrotasks();
        const started = pushed.find(
          (p) => p.channel === IPC_CHANNELS.workerStarted,
        );
        expect(
          started && 'worker' in started.payload
            ? [started.payload.worker.workerId, started.payload.worker.status]
            : undefined,
        ).toEqual(['f', 'running']);
      } finally {
        bridge.dispose();
      }
    });

    it('keeps helpers on the legacy path for every account/endpoint key the daemon launch drops (shared list)', () => {
      // Bedrock/Vertex/AWS/Google/OAuth selectors: the daemon's closed env
      // never carries them, so a helper relying on one must not switch.
      const dropped = [
        'CLAUDE_CODE_USE_BEDROCK',
        'CLAUDE_CODE_USE_VERTEX',
        'CLAUDE_CODE_SKIP_BEDROCK_AUTH',
        'CLAUDE_CODE_OAUTH_TOKEN',
        'AWS_PROFILE',
        'AWS_ACCESS_KEY_ID',
        'AWS_REGION',
        'ANTHROPIC_VERTEX_PROJECT_ID',
        'ANTHROPIC_MODEL',
        'CLOUD_ML_REGION',
        'VERTEX_REGION_CLAUDE_3_5_SONNET',
        'GOOGLE_APPLICATION_CREDENTIALS',
        'CLAUDE_CONFIG_DIR',
        'HTTPS_PROXY',
        'HTTP_PROXY',
        'NO_PROXY',
        'NODE_EXTRA_CA_CERTS',
        'SSL_CERT_FILE',
      ];
      for (const key of dropped) {
        expect(isClaudeWorkerAccountEnvKey(key)).toBe(true);
        expect(isClaudeWorkerAccountEnvKey(key.toLowerCase())).toBe(true);
      }
      // The caller-routed provider keys are account keys too (allowed only
      // when the forwarded override carries the same value).
      for (const key of CLAUDE_WORKER_PROVIDER_ROUTING_ENV) {
        if (key.startsWith('ANTHROPIC_')) {
          expect(isClaudeWorkerAccountEnvKey(key)).toBe(true);
        }
      }
      expect(isClaudeWorkerAccountEnvKey('PATH')).toBe(false);
      expect(isClaudeWorkerAccountEnvKey('MAX_THINKING_TOKENS')).toBe(false);

      const flagSpy = jest
        .spyOn(getFeatureFlagService(), 'isEnabled')
        .mockReturnValue(true);
      try {
        withCleanAccountEnv(() => {
          const base = { settingSources: [], permission: { tools: [] } };
          expect(isEligibleForDaemonClaudeWorkerRunner(base)).toBe(true);
          for (const key of dropped) {
            expect(
              isEligibleForDaemonClaudeWorkerRunner({
                ...base,
                profileEnvironment: { [key]: '1' },
              }),
            ).toBe(false);
            expect(
              isEligibleForDaemonClaudeWorkerRunner({
                ...base,
                claudeEnvOverride: { [key]: '1' },
              }),
            ).toBe(
              // Only caller-routed keys travel to the daemon in the override.
              CLAUDE_WORKER_PROVIDER_ROUTING_ENV.includes(key),
            );
            process.env[key] = '1';
            expect(isEligibleForDaemonClaudeWorkerRunner(base)).toBe(false);
            delete process.env[key];
          }
        });
      } finally {
        flagSpy.mockRestore();
      }
    });

    it('discards a reconcile snapshot from an older stream so a finished worker cannot come back as running', async () => {
      const pushed: Array<{
        channel: WorkerPushChannel;
        payload: WorkerPushPayload;
      }> = [];
      const onEnds: Array<() => void> = [];
      let listCall = 0;
      let releaseFirst: (() => void) | undefined;
      const route = {
        stage: jest.fn(),
        run: jest.fn(),
        result: jest.fn(),
        cancel: jest.fn(),
        get: jest.fn(),
        retry: jest.fn(),
        list: jest.fn(async () => {
          listCall += 1;
          if (listCall === 1) {
            // The first stream's snapshot is slow and stale.
            await new Promise<void>((resolveList) => {
              releaseFirst = resolveList;
            });
            return {
              workers: [
                {
                  workerId: 'old',
                  workerRunId: 'run-old',
                  kind: 'branch_naming',
                  label: 'old',
                  status: 'running' as const,
                  startedAt: 1_700_000_000_000,
                  canRetry: false,
                },
              ],
            };
          }
          // The newer stream's snapshot: `old` has finished and is gone.
          return { workers: [] };
        }),
        subscribeEvents: jest.fn(
          (
            _onItem: (item: CoreAgentClaudeWorkerEventsItem) => void,
            opts: { onEnd?: () => void },
          ) => {
            onEnds.push(() => opts.onEnd?.());
            return Promise.resolve({ close: () => undefined });
          },
        ),
      };
      const bridge = createDaemonWorkersIpcBridge({
        route,
        send: (channel, payload) => {
          pushed.push({ channel, payload });
        },
        reconnectBaseDelayMs: 1,
        maxReconnectDelayMs: 1,
      });
      try {
        bridge.ensureEventsSubscribed();
        await flushMicrotasks();
        onEnds[0]();
        await new Promise<void>((resolveTick) => setTimeout(resolveTick, 20));
        await flushMicrotasks();
        expect(listCall).toBe(2);
        releaseFirst?.();
        await flushMicrotasks();
        expect(pushed).toEqual([]);
      } finally {
        bridge.dispose();
      }
    });

    it('keeps local workers listed when the daemon lacks the Batch 2 list capability', async () => {
      const localCard: WorkerCardData = {
        workerId: 'local-only',
        kind: 'pipeline_agent_prompt',
        label: 'Local',
        status: 'running',
        terminalId: 'local-term',
        startedAt: 1_700_000_000_000,
        linkTarget: {
          page: 'main',
          kind: 'worktree-chat',
          projectId: 'p',
          worktreeId: 'w',
          chatId: 'c',
        },
      };
      const capabilityUnavailable = new CanopyOperationError({
        kind: 'capability_unavailable',
        message: 'core.agent.claudeWorker.list is not served',
        retry: { kind: 'never' },
      });
      const route = {
        stage: jest.fn(),
        run: jest.fn(),
        result: jest.fn(),
        cancel: jest.fn(),
        get: jest.fn(),
        retry: jest.fn(),
        list: jest.fn(() => Promise.reject(capabilityUnavailable)),
        subscribeEvents: jest.fn(() => Promise.reject(capabilityUnavailable)),
      };
      const bridge = createDaemonWorkersIpcBridge({
        route,
        local: {
          listWorkers: () => [localCard],
          cancel: jest.fn(() => Promise.resolve()),
          retry: jest.fn(() => Promise.resolve()),
        },
        reconnectBaseDelayMs: 60_000,
      });
      try {
        await expect(bridge.listWorkers()).resolves.toEqual([localCard]);
      } finally {
        bridge.dispose();
      }
    });

    it('keeps helpers that resolve a non-default Claude profile on the legacy path', () => {
      const flagSpy = jest
        .spyOn(getFeatureFlagService(), 'isEnabled')
        .mockReturnValue(true);
      try {
        withCleanAccountEnv(() => {
          const base = { settingSources: [], permission: { tools: [] } };
          expect(isEligibleForDaemonClaudeWorkerRunner(base)).toBe(true);
          expect(
            isEligibleForDaemonClaudeWorkerRunner({
              ...base,
              claudeEnvOverride: { CLAUDE_CONFIG_DIR: '/profiles/work' },
            }),
          ).toBe(false);
          expect(
            isEligibleForDaemonClaudeWorkerRunner({
              ...base,
              claudeEnvOverride: { HOME: '/home/other' },
            }),
          ).toBe(false);
          expect(
            isEligibleForDaemonClaudeWorkerRunner({
              ...base,
              profileEnvironment: {
                CLAUDE_CONFIG_DIR: '/workspace/assigned/claude',
              },
            }),
          ).toBe(false);
          expect(
            isEligibleForDaemonClaudeWorkerRunner({
              ...base,
              profileEnvironment: { HOME: process.env.HOME },
            }),
          ).toBe(true);
          // The daemon never inherits CLAUDE_CONFIG_DIR from the desktop or the
          // workspace, so any configured value (even the process-wide one, even
          // empty) keeps the helper on the legacy path.
          process.env.CLAUDE_CONFIG_DIR = '/profiles/desktop-wide';
          expect(isEligibleForDaemonClaudeWorkerRunner(base)).toBe(false);
          process.env.CLAUDE_CONFIG_DIR = '';
          expect(isEligibleForDaemonClaudeWorkerRunner(base)).toBe(false);
          delete process.env.CLAUDE_CONFIG_DIR;
          const refusedProfiles: Record<string, string | undefined>[] = [
            { CLAUDE_CONFIG_DIR: '' },
            { claude_config_dir: '/profiles/mixed-case' },
            { ANTHROPIC_API_KEY: 'sk-workspace' },
            { anthropic_auth_token: 'tok-workspace' },
            { ANTHROPIC_BASE_URL: 'https://proxy.example' },
            { USERPROFILE: 'C:\\Users\\other' },
            { userprofile: 'C:\\Users\\other' },
          ];
          for (const profileEnvironment of refusedProfiles) {
            expect(
              isEligibleForDaemonClaudeWorkerRunner({
                ...base,
                profileEnvironment,
              }),
            ).toBe(false);
          }
          // Provider routing the caller forwards in the override is carried to
          // the daemon, so the same workspace value is fine.
          expect(
            isEligibleForDaemonClaudeWorkerRunner({
              ...base,
              profileEnvironment: {
                ANTHROPIC_BASE_URL: 'https://proxy.example',
              },
              claudeEnvOverride: {
                ANTHROPIC_BASE_URL: 'https://proxy.example',
              },
            }),
          ).toBe(true);
          expect(
            isEligibleForDaemonClaudeWorkerRunner({
              ...base,
              claudeEnvOverride: { USERPROFILE: 'C:\\Users\\other' },
            }),
          ).toBe(false);
          process.env.ANTHROPIC_API_KEY = 'sk-desktop';
          expect(isEligibleForDaemonClaudeWorkerRunner(base)).toBe(false);
          delete process.env.ANTHROPIC_API_KEY;
          expect(
            isEligibleForDaemonClaudeWorkerRunner({
              ...base,
              claudeEnvOverride: { MAX_THINKING_TOKENS: '1024' },
            }),
          ).toBe(true);
        });
      } finally {
        flagSpy.mockRestore();
      }
    });

    it('splits a long result wait into short daemon waits so an abandoned poll never holds a daemon waiter for the whole wait', async () => {
      const waits: number[] = [];
      let calls = 0;
      const fakeClient: DaemonClaudeWorkerRunnerClient = {
        instruction: () => Promise.reject(new Error('unexpected instruction')),
        openStream: () => Promise.reject(new Error('unexpected stream')),
        query: ((_op: string, params: { readonly waitMs?: number }) => {
          calls += 1;
          waits.push(params.waitMs ?? -1);
          return Promise.resolve({
            workerRunId: 'run-1',
            workerId: 'worker-1',
            ...(calls < 3
              ? { status: 'running' }
              : {
                  status: 'success',
                  usage: {},
                  finalText: 'done',
                  value: null,
                }),
          });
        }) as DaemonClaudeWorkerRunnerClient['query'],
      };
      const route = createDaemonClaudeWorkerRunnerRoute({
        platform: 'linux',
        ensureOwnerSettlement: () => Promise.resolve(),
        getClient: () => Promise.resolve(fakeClient),
      });
      const res = await route.result({
        scope: {},
        workerRunId: 'run-1',
        waitMs: 30_000,
      });
      expect(res.status).toBe('success');
      expect(waits).toHaveLength(3);
      for (const wait of waits) expect(wait).toBeLessThanOrEqual(5_000);

      const aborted = new AbortController();
      aborted.abort();
      await expect(
        route.result(
          { scope: {}, workerRunId: 'run-1', waitMs: 30_000 },
          { signal: aborted.signal },
        ),
      ).rejects.toThrow();
    });

    it('explains the background service refusal before staging, starting or retrying a worker', async () => {
      const instruction = jest.fn();
      const client: DaemonClaudeWorkerRunnerClient = {
        runtime: { agentCustody: 'daemon' },
        instruction,
        query: jest.fn(),
        openStream: jest.fn(),
      };
      const route = createDaemonClaudeWorkerRunnerRoute({
        platform: 'linux',
        ensureOwnerSettlement: () => Promise.resolve(),
        getClient: () => Promise.resolve(client),
      });
      const refusal = {
        payload: {
          kind: 'capability_unavailable',
          message:
            'The background service cannot start workers with its own login.',
        },
      };
      await expect(
        route.stage({
          kind: 'branch_naming',
          label: 'Worker',
          scope: {},
          prompt: 'Go',
        }),
      ).rejects.toMatchObject(refusal);
      await expect(
        route.run({ kind: 'branch_naming', scope: {}, workerRunId: 'run-1' }),
      ).rejects.toMatchObject(refusal);
      await expect(route.retry({ workerId: 'worker-1' })).rejects.toMatchObject(
        refusal,
      );
      expect(instruction).not.toHaveBeenCalled();
    });

    it('fails closed with typed CanopyOperationError when platform is unserved or owner connection fails', async () => {
      const unserved = createDaemonClaudeWorkerRunnerRoute({
        platform: null,
        ensureOwnerSettlement: () => Promise.resolve(),
        getClient: () => Promise.reject(new Error('should not be called')),
      });

      await expect(
        unserved.stage({
          kind: 'branch_naming',
          label: 'Test',
          scope: {},
          prompt: 'Go',
        }),
      ).rejects.toMatchObject({
        payload: {
          kind: 'unavailable',
          code: 'core.agent.claudeWorker.unavailable',
        },
      });

      const unreachable = createDaemonClaudeWorkerRunnerRoute({
        platform: 'darwin',
        ensureOwnerSettlement: () => Promise.reject(new Error('socket closed')),
        getClient: () => Promise.reject(new Error('unreachable')),
      });

      await expect(unreachable.get({ workerId: 'w-1' })).rejects.toBeInstanceOf(
        CanopyOperationError,
      );
      await expect(unreachable.list()).rejects.toBeInstanceOf(
        CanopyOperationError,
      );
      await expect(
        unreachable.retry({ workerId: 'w-1' }),
      ).rejects.toBeInstanceOf(CanopyOperationError);
    });

    it('gates caller switchover fail-closed to plugin-free settingSources:[] requests with tool-free or full checkout scope', () => {
      const flagSpy = jest
        .spyOn(getFeatureFlagService(), 'isEnabled')
        .mockReturnValue(true);
      try {
        withCleanAccountEnv(() => {
          expect(
            isEligibleForDaemonClaudeWorkerRunner({
              settingSources: [],
              permission: { tools: [] },
            }),
          ).toBe(true);
          expect(
            isEligibleForDaemonClaudeWorkerRunner({
              settingSources: [],
              permission: { tools: ['Read', 'Grep'] },
              projectId: 'proj-1',
              worktreeId: 'wt-1',
            }),
          ).toBe(true);
          // Tool-using helper without full checkout scope must not fall back to dataRoot.
          expect(
            isEligibleForDaemonClaudeWorkerRunner({
              settingSources: [],
              permission: { tools: ['Read'] },
              projectId: 'proj-1',
            }),
          ).toBe(false);
          // Omitted or non-empty settingSources stay off the daemon runner until B3b.
          expect(
            isEligibleForDaemonClaudeWorkerRunner({
              permission: { tools: [] },
            }),
          ).toBe(false);
          expect(
            isEligibleForDaemonClaudeWorkerRunner({
              settingSources: ['user'],
              permission: { tools: [] },
            }),
          ).toBe(false);
          expect(
            isEligibleForDaemonClaudeWorkerRunner({
              settingSources: [],
              permission: { tools: [] },
              pluginSelections: { enabled: ['p1'] },
            }),
          ).toBe(false);
          expect(
            isEligibleForDaemonClaudeWorkerRunner({
              settingSources: [],
              permission: { tools: [] },
              mcpServers: { custom: {} },
            }),
          ).toBe(false);
          expect(
            isEligibleForDaemonClaudeWorkerRunner({
              settingSources: [],
              permission: { tools: [] },
              resumeSessionId: 'sess-1',
            }),
          ).toBe(false);
        });
      } finally {
        flagSpy.mockRestore();
      }
    });
  });
}
