import { WORKER_SCRIPT_INSTRUCTION_DEFINITIONS } from '@canopy/protocol/canopy-core';
import type {
  CloudWorktreeSetupStatus,
  CloudWorktreeSummaryDto,
} from '@/lib/cloud/cloud-worktree-contracts';
import {
  cancelWebCoreScript,
  executeWebCoreScript,
  type WebCoreScriptDeps,
} from '@/lib/web-core/scripts';
import { cloudWorktreeSummary, outcome, webCoreTestSession } from './outcome';

jest.mock('server-only', () => ({}));
// The refusal mapping loads billing, which would open Prisma.
jest.mock('@/lib/cloud/cloud-billing', () => ({
  CloudBillingError: class CloudBillingError extends Error {},
}));

// A cloud setup run reads as `blocked` between Core's terminal status write
// and its lease release (terminal, termination not yet confirmed), so a Run
// or Stop that sees it while waiting waits on (CAN-6093).

const SESSION = webCoreTestSession(7);
const WORKSPACE = '11111111-1111-4111-8111-111111111111';
const WORKTREE = '22222222-2222-4222-8222-222222222222';
const SCOPE = { workspaceId: WORKSPACE, worktreeId: WORKTREE };
const META = { idempotencyKey: 'key-1' };
const STARTED = Date.UTC(2026, 10, 13, 18, 0, 0);
const COMMAND = 'bun install';
const EARLIER = 'run-earlier';
const OURS = '33333333-3333-4333-8333-333333333333';
const EXECUTE = WORKER_SCRIPT_INSTRUCTION_DEFINITIONS['worker.script.execute'];
const CANCEL =
  WORKER_SCRIPT_INSTRUCTION_DEFINITIONS['worker.script.execution.cancel'];

const setup = (
  overrides: Partial<CloudWorktreeSetupStatus> = {},
): CloudWorktreeSetupStatus => ({
  status: 'succeeded',
  command: COMMAND,
  exitCode: 0,
  output: 'done',
  startedAtMs: STARTED,
  finishedAtMs: STARTED + 2_000,
  durationMs: 2_000,
  timedOut: false,
  canCancel: false,
  runKey: EARLIER,
  ...overrides,
});
const running = (runKey: string) =>
  setup({ status: 'running', runKey, finishedAtMs: null, canCancel: true });
// As setupFromSandbox projects a terminal run whose lease is not released.
const unconfirmed = (runKey: string) =>
  setup({ status: 'blocked', runKey, exitCode: null });

const worktree = (status: CloudWorktreeSetupStatus): CloudWorktreeSummaryDto =>
  cloudWorktreeSummary({
    externalId: WORKTREE,
    workspaceId: WORKSPACE,
    setup: status,
  });

/** Cloud services over a queue of reads; the last one repeats. */
function fake(reads: CloudWorktreeSetupStatus[]) {
  let clock = STARTED + 60_000;
  const calls: string[] = [];
  const queue = reads.map(worktree);
  const deps: WebCoreScriptDeps = {
    readWorktree: async () => {
      calls.push('readWorktree');
      return (queue.length > 1 ? queue.shift() : queue[0]) ?? null;
    },
    runSetup: async () => {
      calls.push('runSetup');
    },
    cancelSetup: async () => {
      calls.push('cancelSetup');
      return true;
    },
    withIdempotency: async (_session, _operation, _key, _params, run) => run(),
    now: () => clock,
    sleep: async (ms) => {
      clock += ms;
    },
  };
  return { deps, calls };
}

const execute = (deps: WebCoreScriptDeps) =>
  outcome(
    executeWebCoreScript(
      deps,
      SESSION,
      EXECUTE.params.parse({
        scope: SCOPE,
        executionId: OURS,
        context: { kind: 'project' },
        command: COMMAND,
        shellStartup: 'interactive',
        timeoutMs: null,
        priority: 'normal',
        record: {
          script: {
            scriptKey: 'project:setup',
            scriptName: 'setup',
            label: 'Setup',
            command: COMMAND,
            lifecycle: 'setup',
            target: 'project',
          },
          invocation: 'manual-run',
        },
      }),
      META,
    ),
  );

const blockedRefusal = {
  ok: false,
  error: {
    kind: 'failed_precondition',
    code: 'worker.script.contextUnavailable',
    details: { reason: 'setup_blocked' },
  },
};

describe('a setup run blocked between its end and its lease release (CAN-6093)', () => {
  it('answers a Run whose run reads blocked on its way to success as that success', async () => {
    const { deps, calls } = fake([
      setup(),
      running(OURS),
      unconfirmed(OURS),
      setup({ runKey: OURS }),
    ]);
    const answer = await execute(deps);
    expect(answer).toMatchObject({
      ok: true,
      result: { executionId: OURS, status: 'success', exitCode: 0 },
    });
    expect(calls.filter((call) => call === 'runSetup')).toHaveLength(1);
  });

  it('refuses a Run whose run stays blocked only once the wait ends', async () => {
    const { deps, calls } = fake([setup(), unconfirmed(OURS)]);
    const answer = await execute(deps);
    expect(answer).toMatchObject(blockedRefusal);
    if (!answer.ok) EXECUTE.error.parse(answer.error);
    // It kept reading through the 20 s wait, then answered why.
    expect(
      calls.filter((call) => call === 'readWorktree').length,
    ).toBeGreaterThan(5);
  });

  it('refuses a Run on a setup already blocked at once, starting nothing', async () => {
    const { deps, calls } = fake([unconfirmed(EARLIER)]);
    expect(await execute(deps)).toMatchObject(blockedRefusal);
    expect(calls).toEqual(['readWorktree']);
  });

  it('answers a Stop whose run reads blocked on its way to stopped as that stop', async () => {
    const { deps } = fake([
      running(EARLIER),
      unconfirmed(EARLIER),
      setup({ status: 'failed', exitCode: null }),
    ]);
    const answer = await outcome(
      cancelWebCoreScript(
        deps,
        SESSION,
        CANCEL.params.parse({ scope: SCOPE, scriptKey: 'project:setup' }),
        META,
      ),
    );
    expect(answer).toMatchObject({ ok: true });
  });
});
