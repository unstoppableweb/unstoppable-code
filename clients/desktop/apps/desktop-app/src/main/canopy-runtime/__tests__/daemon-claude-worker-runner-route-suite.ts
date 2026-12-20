import { CanopyOperationError } from '@canopy/core-runtime';
import {
  createDaemonClaudeWorkerRunnerRoute,
  DAEMON_CLAUDE_WORKER_RUNNER_PLATFORMS,
  type DaemonClaudeWorkerRunnerClient,
} from '../daemon-claude-worker-runner-route';

export function registerDaemonClaudeWorkerRunnerRouteSuite(): void {
  describe('daemon Claude worker runner route (CAN-9909 B4 Batch 1)', () => {
    it('enables darwin, linux, and win32 platforms', () => {
      expect(DAEMON_CLAUDE_WORKER_RUNNER_PLATFORMS).toEqual({
        darwin: true,
        linux: true,
        win32: true,
      });
    });

    it('routes all 5 operations over the proven owner session with idempotency keys on keyed instructions', async () => {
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
        return Promise.reject(new Error(`unexpected query ${op}`));
      });

      const fakeClient: DaemonClaudeWorkerRunnerClient = {
        instruction:
          instruction as DaemonClaudeWorkerRunnerClient['instruction'],
        query: query as DaemonClaudeWorkerRunnerClient['query'],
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

        const cancelled = await route.cancel({ workerId: 'worker-1' });
        expect(cancelled.cancelled).toBe(true);
      }

      expect(ensureOwnerSettlement).toHaveBeenCalledTimes(15);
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
    });

    it('splits a long result wait into short daemon waits so an abandoned poll never holds a daemon waiter for the whole wait', async () => {
      const waits: number[] = [];
      let calls = 0;
      const fakeClient: DaemonClaudeWorkerRunnerClient = {
        instruction: () => Promise.reject(new Error('unexpected instruction')),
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
    });
  });
}
