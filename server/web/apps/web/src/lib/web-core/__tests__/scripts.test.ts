import {
  WORKER_SCRIPT_INSTRUCTION_DEFINITIONS,
  WORKER_SCRIPT_QUERY_DEFINITIONS,
} from '@canopy/protocol/canopy-core';
import type {
  CloudWorktreeSetupStatus,
  CloudWorktreeSummaryDto,
} from '@/lib/cloud/cloud-worktree-contracts';
import { CloudWorktreeError } from '@/lib/cloud/cloud-worktree-errors';
import { CoreApiError } from '@/lib/agentic-core/core-facade';
import {
  cancelWebCoreScript,
  executeWebCoreScript,
  getWebCoreScriptExecution,
  listWebCoreScriptExecutions,
  WEB_CORE_SCRIPT_OPERATIONS,
  type WebCoreScriptDeps,
} from '@/lib/web-core/scripts';
import { cloudWorktreeSummary, outcome, webCoreTestSession } from './outcome';

jest.mock('server-only', () => ({}));

const getCloudWorktree = jest.fn<Promise<unknown>, unknown[]>();
// The default deps' cloud read and key store, for the dispatch wiring tests.
jest.mock('@/lib/cloud/cloud-worktrees', () => ({
  getCloudWorktree: (...args: unknown[]) => getCloudWorktree(...args),
}));
// The refusal mapping loads billing, which would open Prisma.
jest.mock('@/lib/cloud/cloud-billing', () => ({
  CloudBillingError: class CloudBillingError extends Error {},
}));
jest.mock('@/lib/web-core/idempotency', () => ({
  withIdempotency: (...args: unknown[]) => {
    const run = args[4];
    if (typeof run !== 'function') throw new Error('no run');
    return run();
  },
}));

const SESSION = webCoreTestSession(7);
const WORKSPACE = '11111111-1111-4111-8111-111111111111';
const WORKTREE = '22222222-2222-4222-8222-222222222222';
const SCOPE = { workspaceId: WORKSPACE, worktreeId: WORKTREE };
const META = { idempotencyKey: 'key-1' };
const STARTED = Date.UTC(2026, 10, 4, 10, 0, 0);
const COMMAND = 'pnpm install';
// Core's key for the run before the call, and for the run the call starts:
// execute's executionId.
const EARLIER = 'run-earlier';
const OURS = '33333333-3333-4333-8333-333333333333';

const EXECUTE = WORKER_SCRIPT_INSTRUCTION_DEFINITIONS['worker.script.execute'];
const CANCEL =
  WORKER_SCRIPT_INSTRUCTION_DEFINITIONS['worker.script.execution.cancel'];
const GET = WORKER_SCRIPT_QUERY_DEFINITIONS['worker.script.execution.get'];
const LIST = WORKER_SCRIPT_QUERY_DEFINITIONS['worker.script.execution.list'];

function setup(
  overrides: Partial<CloudWorktreeSetupStatus> = {},
): CloudWorktreeSetupStatus {
  return {
    status: 'succeeded',
    command: COMMAND,
    exitCode: 0,
    output: 'one\ntwo\nthree',
    startedAtMs: STARTED,
    finishedAtMs: STARTED + 4_000,
    durationMs: 4_000,
    timedOut: false,
    canCancel: false,
    runKey: EARLIER,
    ...overrides,
  };
}

function worktree(
  setupStatus: CloudWorktreeSetupStatus | null,
): CloudWorktreeSummaryDto {
  return cloudWorktreeSummary({
    externalId: WORKTREE,
    workspaceId: WORKSPACE,
    setup: setupStatus,
  });
}

/** Two repositories, the second's setup as given. */
function multi(second: CloudWorktreeSetupStatus): CloudWorktreeSummaryDto {
  const base = worktree(null);
  const [first] = base.repositories;
  if (first === undefined) throw new Error('fixture has a repository');
  return {
    ...base,
    repositories: [
      { ...first, setup: setup() },
      {
        ...first,
        externalId: 'repo-row-2',
        fullName: 'acme/api',
        setup: second,
      },
    ],
  };
}

/**
 * Cloud services over a queue of reads (the last one repeats; `then` queues
 * more) and a key store that replays a stored outcome, as withIdempotency does.
 */
function fake(reads: (CloudWorktreeSummaryDto | null)[]) {
  let clock = STARTED + 60_000;
  const calls: { readonly method: string; readonly args: unknown[] }[] = [];
  const idempotency: unknown[][] = [];
  const queue = [...reads];
  const stored = new Map<string, unknown>();
  // What the cloud's cancel answers: false when the named run is not current.
  let cancels = true;
  const deps: WebCoreScriptDeps = {
    readWorktree: async (...args) => {
      calls.push({ method: 'readWorktree', args });
      return (queue.length > 1 ? queue.shift() : queue[0]) ?? null;
    },
    runSetup: async (...args) => {
      calls.push({ method: 'runSetup', args });
    },
    cancelSetup: async (...args) => {
      calls.push({ method: 'cancelSetup', args });
      return cancels;
    },
    withIdempotency: async (_session, operation, key, params, run) => {
      idempotency.push([operation.name, key, params]);
      const id = `${operation.name}:${key}`;
      if (stored.has(id)) return operation.result.parse(stored.get(id));
      const outcome = await run();
      stored.set(id, outcome);
      return outcome;
    },
    now: () => clock,
    sleep: async (ms) => {
      clock += ms;
    },
  };
  const then = (...next: (CloudWorktreeSummaryDto | null)[]) => {
    queue.splice(0, queue.length, ...next);
  };
  const runChanged = () => {
    cancels = false;
  };
  return { deps, calls, idempotency, then, runChanged };
}

/** The handler's outcome; a refusal must parse with its catalog error. */
async function answered<Result>(
  definition: { readonly error: { parse: (value: unknown) => unknown } },
  answer: Promise<Result>,
) {
  const result = await outcome(answer);
  if (!result.ok) definition.error.parse(result.error);
  return result;
}

const methods = (calls: { readonly method: string }[]) =>
  calls.map(({ method }) => method);

const executeParams = (extra: Record<string, unknown> = {}) =>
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
    ...extra,
  });

describe('worker.script.execution.list and .get', () => {
  it("reads each setup command's latest run with its tail, under a stable id", async () => {
    const { deps, calls } = fake([worktree(setup())]);
    const listed = await listWebCoreScriptExecutions(
      deps,
      SESSION,
      LIST.params.parse({ scope: SCOPE, tailLines: 2 }),
    );
    expect(LIST.result.parse(listed)).toEqual({
      runs: [
        {
          execution: {
            // Core's key for the run.
            executionId: EARLIER,
            script: {
              scriptKey: 'project:setup',
              scriptName: 'setup',
              label: 'Setup',
              command: COMMAND,
              lifecycle: 'setup',
              target: 'project',
            },
            invocation: 'automatic-setup',
            status: 'success',
            startedAt: new Date(STARTED).toISOString(),
            completedAt: new Date(STARTED + 4_000).toISOString(),
            exitCode: 0,
            timedOut: false,
            durationMs: 4_000,
          },
          lines: ['two', 'three'],
        },
      ],
    });
    expect(calls).toEqual([{ method: 'readWorktree', args: [7, WORKTREE] }]);
    const got = await getWebCoreScriptExecution(
      deps,
      SESSION,
      GET.params.parse({ scope: SCOPE, scriptKey: 'project:setup' }),
    );
    GET.result.parse(got);
    // The same run reads under the same id; no tail without tailLines.
    expect(got.run?.execution.executionId).toBe(
      listed.runs[0]?.execution.executionId,
    );
    expect(got.run?.lines).toEqual([]);
  });

  it('names a run recorded without its key by an id derived from its start', async () => {
    const { deps } = fake([worktree(setup({ runKey: undefined }))]);
    const { run } = await getWebCoreScriptExecution(
      deps,
      SESSION,
      GET.params.parse({ scope: SCOPE, scriptKey: 'project:setup' }),
    );
    expect(run?.execution.executionId).toMatch(/^[0-9a-f]{32}$/);
  });

  it('names a new run by a new id', async () => {
    const { deps, then } = fake([worktree(setup())]);
    const read = () =>
      getWebCoreScriptExecution(
        deps,
        SESSION,
        GET.params.parse({ scope: SCOPE, scriptKey: 'project:setup' }),
      ).then(({ run }) => run?.execution.executionId);
    const first = await read();
    await expect(read()).resolves.toBe(first);
    then(
      worktree(
        setup({
          status: 'running',
          runKey: 'run-b',
          startedAtMs: STARTED + 70_000,
          finishedAtMs: null,
        }),
      ),
    );
    const running = await read();
    // The same run keeps its id once it ends.
    then(worktree(setup({ runKey: 'run-b', startedAtMs: STARTED + 70_000 })));
    const second = await read();
    expect(second).toBe(running);
    expect(second).toBe('run-b');
    expect(second).not.toBe(first);
  });

  it('lists one run per repository of a multi-repository worktree', async () => {
    const { deps } = fake([
      multi(setup({ status: 'running', finishedAtMs: null, canCancel: true })),
    ]);
    const { runs } = await listWebCoreScriptExecutions(
      deps,
      SESSION,
      LIST.params.parse({ scope: SCOPE }),
    );
    expect(
      runs.map(({ execution }) => [
        execution.script.scriptKey,
        execution.script.label,
        execution.script.repoName,
        execution.status,
        execution.completedAt,
      ]),
    ).toEqual([
      [
        'workspace-repo:repo-row-1:setup',
        'acme/app: Setup',
        'acme/app',
        'success',
        new Date(STARTED + 4_000).toISOString(),
      ],
      [
        'workspace-repo:repo-row-2:setup',
        'acme/api: Setup',
        'acme/api',
        'running',
        null,
      ],
    ]);
  });

  it.each([
    ['a stopped run', setup({ status: 'failed', exitCode: null }), 'cancelled'],
    ['a non-zero exit', setup({ status: 'failed', exitCode: 1 }), 'failed'],
    [
      'a timeout',
      setup({ status: 'failed', exitCode: null, timedOut: true }),
      'failed',
    ],
    [
      'a refusal to start',
      setup({ status: 'failed', exitCode: null, startError: 'No sandbox' }),
      'failed',
    ],
  ])('reads %s as %s', async (_, run, status) => {
    const { deps } = fake([worktree(run)]);
    const { runs } = await listWebCoreScriptExecutions(
      deps,
      SESSION,
      LIST.params.parse({ scope: SCOPE }),
    );
    expect(runs[0]?.execution.status).toBe(status);
  });

  it('lists nothing for a command that has not run, and null for an unknown key', async () => {
    const { deps } = fake([
      worktree(setup({ status: 'pending', manual: true })),
    ]);
    await expect(
      listWebCoreScriptExecutions(
        deps,
        SESSION,
        LIST.params.parse({ scope: SCOPE }),
      ),
    ).resolves.toEqual({ runs: [] });
    await expect(
      getWebCoreScriptExecution(
        deps,
        SESSION,
        GET.params.parse({ scope: SCOPE, scriptKey: 'project:launch' }),
      ),
    ).resolves.toEqual({ run: null });
  });

  it.each([
    ['the caller cannot read the', [null], SCOPE],
    [
      "another project's",
      [worktree(setup())],
      { ...SCOPE, workspaceId: '33333333-3333-4333-8333-333333333333' },
    ],
    ['a malformed', [worktree(setup())], { ...SCOPE, worktreeId: 'wt-1' }],
  ])('is not_found when %s worktree', async (_, reads, scope) => {
    const answer = await answered(
      GET,
      getWebCoreScriptExecution(
        fake(reads).deps,
        SESSION,
        GET.params.parse({ scope, scriptKey: 'project:setup' }),
      ),
    );
    expect(answer).toMatchObject({ ok: false, error: { kind: 'not_found' } });
    if (!answer.ok) GET.error.parse(answer.error);
  });

  it('refuses an execution target: no cross-core delegation', async () => {
    const { deps, calls } = fake([worktree(setup())]);
    await expect(
      answered(
        LIST,
        listWebCoreScriptExecutions(
          deps,
          SESSION,
          LIST.params.parse({ scope: { ...SCOPE, targetId: 'other-core' } }),
        ),
      ),
    ).resolves.toMatchObject({
      ok: false,
      error: { kind: 'capability_unavailable' },
    });
    expect(calls).toEqual([]);
  });
});

describe('worker.script.execute', () => {
  it('runs the stored setup once per key and answers when it ended', async () => {
    const next = STARTED + 70_000;
    const { deps, calls, idempotency } = fake([
      worktree(setup()),
      // Still the previous run, then the new one running, then ended.
      worktree(setup()),
      worktree(
        setup({
          status: 'running',
          runKey: OURS,
          startedAtMs: next,
          finishedAtMs: null,
        }),
      ),
      worktree(
        setup({
          runKey: OURS,
          startedAtMs: next,
          finishedAtMs: next + 3_000,
          durationMs: 3_000,
          output: 'done',
        }),
      ),
    ]);
    const result = await executeWebCoreScript(
      deps,
      SESSION,
      executeParams(),
      META,
    );
    expect(EXECUTE.result.parse(result)).toEqual({
      executionId: OURS,
      status: 'success',
      exitCode: 0,
      timedOut: false,
      durationMs: 3_000,
      outputBytes: 4,
      outputTruncated: false,
      recorded: true,
    });
    expect(calls.filter(({ method }) => method === 'runSetup')).toEqual([
      // Under the run key the call's key names, so Core runs it once.
      { method: 'runSetup', args: [7, WORKTREE, undefined, OURS] },
    ]);
    // The outcome and the run current at the start, each under the key.
    expect(idempotency.map(([name, key]) => [name, key])).toEqual([
      ['worker.script.execute', 'key-1'],
      ['worker.script.execute#start', 'key-1'],
    ]);
  });

  it("runs one repository's setup for its workspace-repo context", async () => {
    const { deps, calls } = fake([
      multi(setup({ status: 'failed', exitCode: 2 })),
      multi(
        setup({
          status: 'failed',
          exitCode: 3,
          runKey: OURS,
          startedAtMs: STARTED + 70_000,
        }),
      ),
    ]);
    const result = await executeWebCoreScript(
      deps,
      SESSION,
      executeParams({
        context: { kind: 'workspace-repo', repoId: 'repo-row-2' },
        record: {
          script: {
            scriptKey: 'workspace-repo:repo-row-2:setup',
            scriptName: 'setup',
            label: 'acme/api: Setup',
            command: COMMAND,
            lifecycle: 'setup',
            target: 'workspace-repo',
            repoId: 'repo-row-2',
          },
          invocation: 'manual-run',
        },
      }),
      META,
    );
    expect(result).toMatchObject({ status: 'failed', exitCode: 3 });
    expect(calls.find(({ method }) => method === 'runSetup')?.args).toEqual([
      7,
      WORKTREE,
      'repo-row-2',
      OURS,
    ]);
  });

  it('asks for a retry with the same key while the run goes on, never starting another', async () => {
    const { deps, calls } = fake([
      worktree(setup()),
      worktree(
        setup({
          status: 'running',
          runKey: OURS,
          startedAtMs: STARTED + 70_000,
          finishedAtMs: null,
        }),
      ),
    ]);
    const answer = await answered(
      EXECUTE,
      executeWebCoreScript(deps, SESSION, executeParams(), META),
    );
    expect(answer).toMatchObject({
      ok: false,
      error: {
        kind: 'deadline_exceeded',
        retry: { kind: 'same_idempotency_key' },
      },
    });
    if (!answer.ok) EXECUTE.error.parse(answer.error);
    expect(calls.filter(({ method }) => method === 'runSetup')).toHaveLength(1);
    // 20 s of 2 s polls after the first read, not an unbounded wait.
    expect(
      calls.filter(({ method }) => method === 'readWorktree').length,
    ).toBeLessThanOrEqual(12);
  });

  it('joins the same run when retried with the same key', async () => {
    const next = STARTED + 70_000;
    const running = setup({
      status: 'running',
      runKey: OURS,
      startedAtMs: next,
      finishedAtMs: null,
    });
    const { deps, calls, then } = fake([worktree(setup()), worktree(running)]);
    await expect(
      answered(
        EXECUTE,
        executeWebCoreScript(deps, SESSION, executeParams(), META),
      ),
    ).resolves.toMatchObject({ error: { kind: 'deadline_exceeded' } });
    then(
      worktree(running),
      worktree(
        setup({ runKey: OURS, startedAtMs: next, finishedAtMs: next + 30_000 }),
      ),
    );
    await expect(
      executeWebCoreScript(deps, SESSION, executeParams(), META),
    ).resolves.toMatchObject({ executionId: OURS, status: 'success' });
    expect(calls.filter(({ method }) => method === 'runSetup')).toHaveLength(1);
  });

  it("never answers a later run's outcome under the key", async () => {
    const a = STARTED + 70_000;
    const b = STARTED + 200_000;
    const { deps, then } = fake([
      worktree(setup()),
      worktree(
        setup({
          status: 'running',
          runKey: OURS,
          startedAtMs: a,
          finishedAtMs: null,
        }),
      ),
    ]);
    await expect(
      answered(
        EXECUTE,
        executeWebCoreScript(deps, SESSION, executeParams(), META),
      ),
    ).resolves.toMatchObject({ error: { kind: 'deadline_exceeded' } });
    // A ended and B replaced it before the retry.
    then(
      worktree(
        setup({
          status: 'failed',
          exitCode: 17,
          runKey: 'run-b',
          startedAtMs: b,
        }),
      ),
    );
    await expect(
      answered(
        EXECUTE,
        executeWebCoreScript(deps, SESSION, executeParams(), META),
      ),
    ).resolves.toMatchObject({
      ok: false,
      error: {
        kind: 'failed_precondition',
        details: { reason: 'run_replaced' },
      },
    });
  });

  it('replays an answered outcome under the key, whatever runs later', async () => {
    const a = STARTED + 70_000;
    const { deps, then } = fake([
      worktree(setup()),
      worktree(
        setup({ runKey: OURS, startedAtMs: a, finishedAtMs: a + 1_000 }),
      ),
    ]);
    const first = await executeWebCoreScript(
      deps,
      SESSION,
      executeParams(),
      META,
    );
    then(
      worktree(
        setup({
          status: 'failed',
          exitCode: 17,
          runKey: 'run-b',
          startedAtMs: a + 9_000,
        }),
      ),
    );
    await expect(
      executeWebCoreScript(deps, SESSION, executeParams(), META),
    ).resolves.toEqual(first);
  });

  it('answers a setup that became blocked while it waited', async () => {
    const { deps } = fake([
      worktree(setup()),
      worktree(setup({ status: 'blocked', startedAtMs: null })),
    ]);
    await expect(
      answered(
        EXECUTE,
        executeWebCoreScript(deps, SESSION, executeParams(), META),
      ),
    ).resolves.toMatchObject({
      ok: false,
      error: {
        kind: 'failed_precondition',
        code: 'worker.script.contextUnavailable',
        details: { reason: 'setup_blocked' },
      },
    });
  });

  it('binds to the run it started, not another that started first', async () => {
    const { deps, calls } = fake([
      worktree(setup()),
      // The earlier run ended and someone else's started before the poll.
      worktree(
        setup({ status: 'running', runKey: 'run-b', finishedAtMs: null }),
      ),
    ]);
    await expect(
      answered(
        EXECUTE,
        executeWebCoreScript(deps, SESSION, executeParams(), META),
      ),
    ).resolves.toMatchObject({
      ok: false,
      error: { details: { reason: 'run_replaced' } },
    });
    expect(calls.filter(({ method }) => method === 'runSetup')).toHaveLength(1);
  });

  it('starts nothing again when a retry finds the start it lost an answer for', async () => {
    const next = STARTED + 70_000;
    const { deps, calls, then } = fake([worktree(setup())]);
    let lost = true;
    const uncertain: WebCoreScriptDeps = {
      ...deps,
      runSetup: async (...args) => {
        await deps.runSetup(...args);
        if (lost) {
          lost = false;
          throw new CoreApiError(504, 'The answer was lost.');
        }
      },
    };
    await expect(
      answered(
        EXECUTE,
        executeWebCoreScript(uncertain, SESSION, executeParams(), META),
      ),
    ).resolves.toMatchObject({
      ok: false,
      error: { kind: 'unavailable', retry: { kind: 'same_idempotency_key' } },
    });
    then(
      worktree(
        setup({
          status: 'running',
          runKey: OURS,
          startedAtMs: next,
          finishedAtMs: null,
        }),
      ),
      worktree(
        setup({ runKey: OURS, startedAtMs: next, finishedAtMs: next + 1_000 }),
      ),
    );
    await expect(
      executeWebCoreScript(uncertain, SESSION, executeParams(), META),
    ).resolves.toMatchObject({ executionId: OURS, status: 'success' });
    expect(calls.filter(({ method }) => method === 'runSetup')).toHaveLength(1);
  });

  it('asks again under its key for a start the cloud admitted but Core never took', async () => {
    const next = STARTED + 70_000;
    const pending = setup({
      status: 'pending',
      runKey: OURS,
      startedAtMs: null,
      finishedAtMs: null,
      exitCode: null,
    });
    const { deps, calls, then } = fake([worktree(setup()), worktree(pending)]);
    const unanswered: WebCoreScriptDeps = {
      ...deps,
      runSetup: async (...args) => {
        await deps.runSetup(...args);
        if (calls.filter(({ method }) => method === 'runSetup').length === 1)
          throw new CloudWorktreeError(
            'cloud-worktree-provisioning-in-progress',
          );
      },
    };
    // The admitted start is this call's run: it waits rather than refusing.
    await expect(
      answered(
        EXECUTE,
        executeWebCoreScript(unanswered, SESSION, executeParams(), META),
      ),
    ).resolves.toMatchObject({
      ok: false,
      error: {
        kind: 'deadline_exceeded',
        retry: { kind: 'same_idempotency_key' },
      },
    });
    then(
      worktree(pending),
      worktree(
        setup({ runKey: OURS, startedAtMs: next, finishedAtMs: next + 1_000 }),
      ),
    );
    await expect(
      executeWebCoreScript(unanswered, SESSION, executeParams(), META),
    ).resolves.toMatchObject({ executionId: OURS, status: 'success' });
    // Asked again, under the same key only.
    expect(
      calls
        .filter(({ method }) => method === 'runSetup')
        .map(({ args }) => args[3]),
    ).toEqual([OURS, OURS]);
  });

  it('refuses an executionId Core cannot take as its run key, before any read', async () => {
    const { deps, calls } = fake([worktree(setup())]);
    await expect(
      answered(
        EXECUTE,
        executeWebCoreScript(
          deps,
          SESSION,
          executeParams({ executionId: 'exec-1' }),
          META,
        ),
      ),
    ).resolves.toMatchObject({
      ok: false,
      error: {
        kind: 'capability_unavailable',
        details: { unsupported: ['executionId'] },
      },
    });
    expect(calls).toEqual([]);
  });

  it("names the run it started by the caller's executionId in get, list and cancel", async () => {
    const next = STARTED + 70_000;
    const ours = setup({
      status: 'running',
      runKey: OURS,
      startedAtMs: next,
      finishedAtMs: null,
      exitCode: null,
      canCancel: true,
    });
    const { deps, calls, then } = fake([worktree(setup()), worktree(ours)]);
    await expect(
      answered(
        EXECUTE,
        executeWebCoreScript(deps, SESSION, executeParams(), META),
      ),
    ).resolves.toMatchObject({ error: { kind: 'deadline_exceeded' } });
    then(worktree(ours));
    const read = { scope: SCOPE, scriptKey: 'project:setup' };
    await expect(
      getWebCoreScriptExecution(deps, SESSION, GET.params.parse(read)),
    ).resolves.toMatchObject({ run: { execution: { executionId: OURS } } });
    await expect(
      listWebCoreScriptExecutions(
        deps,
        SESSION,
        LIST.params.parse({ scope: SCOPE }),
      ),
    ).resolves.toMatchObject({ runs: [{ execution: { executionId: OURS } }] });
    // Another id stops nothing; execute's id stops that run.
    await expect(
      cancelWebCoreScript(
        deps,
        SESSION,
        CANCEL.params.parse({ ...read, executionId: EARLIER }),
        { idempotencyKey: 'stop-other' },
      ),
    ).resolves.toEqual({ stopped: [] });
    then(
      worktree(ours),
      worktree(
        setup({
          status: 'failed',
          exitCode: null,
          runKey: OURS,
          startedAtMs: next,
        }),
      ),
    );
    await expect(
      cancelWebCoreScript(
        deps,
        SESSION,
        CANCEL.params.parse({ ...read, executionId: OURS }),
        { idempotencyKey: 'stop-ours' },
      ),
    ).resolves.toMatchObject({
      stopped: [{ executionId: OURS, status: 'cancelled' }],
    });
    expect(
      calls
        .filter(({ method }) => method === 'cancelSetup')
        .map(({ args }) => args[3]),
    ).toEqual([OURS]);
  });

  it('reports output the cloud cut at its cap as truncated', async () => {
    const next = STARTED + 70_000;
    const cut = `…${'x'.repeat(128_000)}`;
    const { deps } = fake([
      worktree(setup()),
      worktree(setup({ runKey: OURS, startedAtMs: next, output: cut })),
    ]);
    await expect(
      executeWebCoreScript(deps, SESSION, executeParams(), META),
    ).resolves.toMatchObject({ outputTruncated: true });
  });

  it.each([
    ['shell', { shell: { mac: 'zsh' } }],
    ['shellStartup', { shellStartup: 'login' }],
    ['timeoutMs', { timeoutMs: 1_000 }],
    ['priority', { priority: 'background' }],
    ['terminal', { terminal: {} }],
    ['context', { context: { kind: 'workspace-root' } }],
    ['record', { record: undefined }],
  ])(
    'refuses %s the cloud cannot honour, before any read',
    async (field, extra) => {
      const { deps, calls } = fake([worktree(setup())]);
      const answer = await answered(
        EXECUTE,
        executeWebCoreScript(deps, SESSION, executeParams(extra), META),
      );
      expect(answer).toMatchObject({
        ok: false,
        error: {
          kind: 'capability_unavailable',
          details: { unsupported: [field] },
        },
      });
      if (!answer.ok) EXECUTE.error.parse(answer.error);
      expect(calls).toEqual([]);
    },
  );

  it('runs only the stored command', async () => {
    const { deps, calls } = fake([worktree(setup())]);
    await expect(
      answered(
        EXECUTE,
        executeWebCoreScript(
          deps,
          SESSION,
          executeParams({ command: 'rm -rf node_modules' }),
          META,
        ),
      ),
    ).resolves.toMatchObject({
      ok: false,
      error: {
        kind: 'capability_unavailable',
        details: { unsupported: ['command'] },
      },
    });
    expect(methods(calls)).toEqual(['readWorktree']);
  });

  it.each([
    [
      'while the setup runs',
      setup({ status: 'running', canCancel: true }),
      'conflict',
      'worker.script.executionInProgress',
    ],
    [
      'for a blocked setup',
      setup({ status: 'blocked' }),
      'failed_precondition',
      'worker.script.contextUnavailable',
    ],
  ])('refuses a run %s', async (_, run, kind, code) => {
    const { deps, calls } = fake([worktree(run)]);
    await expect(
      answered(
        EXECUTE,
        executeWebCoreScript(deps, SESSION, executeParams(), META),
      ),
    ).resolves.toMatchObject({ ok: false, error: { kind, code } });
    expect(methods(calls)).toEqual(['readWorktree']);
  });

  it("answers the cloud's refusal as contextUnavailable with its code", async () => {
    const { deps } = fake([worktree(setup())]);
    const refused: WebCoreScriptDeps = {
      ...deps,
      runSetup: () =>
        Promise.reject(
          new CloudWorktreeError('cloud-worktree-provisioning-in-progress'),
        ),
    };
    await expect(
      answered(
        EXECUTE,
        executeWebCoreScript(refused, SESSION, executeParams(), META),
      ),
    ).resolves.toMatchObject({
      ok: false,
      error: {
        kind: 'failed_precondition',
        code: 'worker.script.contextUnavailable',
        details: {
          reason: 'cloud_refused',
          cloudCode: 'cloud-worktree-provisioning-in-progress',
        },
      },
    });
  });
});

describe('worker.script.execution.cancel', () => {
  const running = setup({
    status: 'running',
    finishedAtMs: null,
    exitCode: null,
    canCancel: true,
  });
  const cancel = (extra: Record<string, unknown> = {}) =>
    CANCEL.params.parse({ scope: SCOPE, scriptKey: 'project:setup', ...extra });

  it('stops the running setup and answers once it ended', async () => {
    const { deps, calls, idempotency } = fake([
      worktree(running),
      worktree({ ...running, status: 'stopping', canCancel: false }),
      worktree(
        setup({
          status: 'failed',
          exitCode: null,
          finishedAtMs: STARTED + 9_000,
          durationMs: 9_000,
        }),
      ),
    ]);
    const result = await cancelWebCoreScript(deps, SESSION, cancel(), META);
    expect(CANCEL.result.parse(result)).toEqual({
      stopped: [
        expect.objectContaining({
          executionId: EARLIER,
          status: 'cancelled',
          exitCode: null,
          durationMs: 9_000,
        }),
      ],
    });
    expect(calls.filter(({ method }) => method === 'cancelSetup')).toEqual([
      // Bound to the run it checked, by that run's key.
      { method: 'cancelSetup', args: [7, WORKTREE, undefined, EARLIER] },
    ]);
    expect(idempotency.map(([name, key]) => [name, key])).toEqual([
      ['worker.script.execution.cancel', 'key-1'],
      ['worker.script.execution.cancel#target', 'key-1'],
      ['worker.script.execution.cancel#stop', 'key-1'],
    ]);
  });

  it('sends one stop when retried with the same key', async () => {
    const stopping = {
      ...running,
      status: 'stopping' as const,
      canCancel: false,
    };
    const { deps, calls, then } = fake([worktree(running), worktree(stopping)]);
    await expect(
      answered(CANCEL, cancelWebCoreScript(deps, SESSION, cancel(), META)),
    ).resolves.toMatchObject({ error: { kind: 'deadline_exceeded' } });
    then(
      // Still cancelable: only the stored stop keeps a second one away.
      worktree(running),
      worktree(setup({ status: 'failed', exitCode: null })),
    );
    await expect(
      cancelWebCoreScript(deps, SESSION, cancel(), META),
    ).resolves.toMatchObject({ stopped: [{ status: 'cancelled' }] });
    expect(calls.filter(({ method }) => method === 'cancelSetup')).toHaveLength(
      1,
    );
  });

  it.each([
    ['nothing runs', setup(), {}],
    ['another run is named', running, { executionId: 'not-this-run' }],
  ])('stops nothing when %s', async (_, run, extra) => {
    const { deps, calls } = fake([worktree(run)]);
    await expect(
      cancelWebCoreScript(deps, SESSION, cancel(extra), META),
    ).resolves.toEqual({ stopped: [] });
    expect(methods(calls)).toEqual(['readWorktree']);
  });

  it('stops a queued run that starts before the cloud reads it', async () => {
    const queued = { ...running, startedAtMs: null };
    const { deps, calls } = fake([
      worktree(queued),
      worktree(setup({ status: 'failed', exitCode: null })),
    ]);
    await expect(
      cancelWebCoreScript(deps, SESSION, cancel(), META),
    ).resolves.toMatchObject({ stopped: [{ status: 'cancelled' }] });
    expect(calls.find(({ method }) => method === 'cancelSetup')?.args).toEqual([
      7,
      WORKTREE,
      undefined,
      EARLIER,
    ]);
  });

  it('answers a later run that replaced the stopped one as replaced', async () => {
    const { deps } = fake([
      worktree(running),
      worktree({ ...running, runKey: 'run-b' }),
    ]);
    await expect(
      answered(CANCEL, cancelWebCoreScript(deps, SESSION, cancel(), META)),
    ).resolves.toMatchObject({
      ok: false,
      error: { details: { reason: 'run_replaced' } },
    });
  });

  it('never stops a later run when retried after a stop whose answer was lost', async () => {
    const { deps, calls, then } = fake([worktree(running)]);
    let lost = true;
    const uncertain: WebCoreScriptDeps = {
      ...deps,
      cancelSetup: async (...args) => {
        const asked = await deps.cancelSetup(...args);
        if (lost) {
          lost = false;
          // As the cloud answers when Core's answer was lost and the run still
          // reads active: the stop is not confirmed.
          throw new CloudWorktreeError(
            'cloud-worktree-provisioning-in-progress',
          );
        }
        return asked;
      },
    };
    await expect(
      answered(CANCEL, cancelWebCoreScript(uncertain, SESSION, cancel(), META)),
    ).resolves.toMatchObject({
      ok: false,
      error: {
        kind: 'unavailable',
        retry: { kind: 'same_idempotency_key' },
      },
    });
    // The stopped run ended and a later one, still cancelable, replaced it.
    then(worktree({ ...running, runKey: 'run-b' }));
    await expect(
      answered(CANCEL, cancelWebCoreScript(uncertain, SESSION, cancel(), META)),
    ).resolves.toMatchObject({
      ok: false,
      error: { details: { reason: 'run_replaced' } },
    });
    expect(
      calls
        .filter(({ method }) => method === 'cancelSetup')
        .map(({ args }) => args[3]),
    ).toEqual([EARLIER]);
  });

  it('asks the same run again when retried after a stop that never landed', async () => {
    const { deps, calls, then } = fake([worktree(running)]);
    let lost = true;
    const uncertain: WebCoreScriptDeps = {
      ...deps,
      cancelSetup: async (...args) => {
        const asked = await deps.cancelSetup(...args);
        if (lost) {
          lost = false;
          // As the cloud answers when Core's answer was lost and the run still
          // reads active: the stop is not confirmed.
          throw new CloudWorktreeError(
            'cloud-worktree-provisioning-in-progress',
          );
        }
        return asked;
      },
    };
    await expect(
      answered(CANCEL, cancelWebCoreScript(uncertain, SESSION, cancel(), META)),
    ).resolves.toMatchObject({
      ok: false,
      error: {
        kind: 'unavailable',
        retry: { kind: 'same_idempotency_key' },
      },
    });
    then(
      worktree(running),
      worktree(setup({ status: 'failed', exitCode: null })),
    );
    await expect(
      cancelWebCoreScript(uncertain, SESSION, cancel(), META),
    ).resolves.toMatchObject({ stopped: [{ status: 'cancelled' }] });
    expect(
      calls
        .filter(({ method }) => method === 'cancelSetup')
        .map(({ args }) => args[3]),
    ).toEqual([EARLIER, EARLIER]);
  });

  it('answers a retried stop the cloud refuses for an ended run as the first stop would', async () => {
    const stopped = setup({
      status: 'failed',
      exitCode: null,
      finishedAtMs: STARTED + 9_000,
      durationMs: 9_000,
    });
    // The answer an uninterrupted stop gives.
    const plain = fake([worktree(running), worktree(stopped)]);
    const expected = await cancelWebCoreScript(
      plain.deps,
      SESSION,
      cancel(),
      META,
    );
    const { deps, calls, then } = fake([worktree(running)]);
    let attempt = 0;
    const uncertain: WebCoreScriptDeps = {
      ...deps,
      cancelSetup: async (...args) => {
        await deps.cancelSetup(...args);
        attempt += 1;
        // The first stop landed but its answer was lost; the second finds
        // the run ended before Core confirmed it, which the cloud refuses.
        if (attempt === 1) throw new CoreApiError(504, 'The answer was lost.');
        throw new CloudWorktreeError('cloud-worktree-provisioning-in-progress');
      },
    };
    await expect(
      answered(CANCEL, cancelWebCoreScript(uncertain, SESSION, cancel(), META)),
    ).resolves.toMatchObject({ error: { kind: 'unavailable' } });
    // The cloud still read it running when the retry arrived.
    then(worktree(running), worktree(stopped));
    await expect(
      cancelWebCoreScript(uncertain, SESSION, cancel(), META),
    ).resolves.toEqual(expected);
    expect(
      calls
        .filter(({ method }) => method === 'cancelSetup')
        .map(({ args }) => args[3]),
    ).toEqual([EARLIER, EARLIER]);
  });

  it('stops nothing when the checked run ended before the cloud read it', async () => {
    const { deps, runChanged } = fake([worktree(running)]);
    runChanged();
    await expect(
      cancelWebCoreScript(deps, SESSION, cancel(), META),
    ).resolves.toEqual({ stopped: [] });
  });

  it('answers a setup that became blocked while the stop waited', async () => {
    const { deps } = fake([
      worktree(running),
      worktree(setup({ status: 'blocked', startedAtMs: null })),
    ]);
    await expect(
      answered(CANCEL, cancelWebCoreScript(deps, SESSION, cancel(), META)),
    ).resolves.toMatchObject({
      ok: false,
      error: { details: { reason: 'setup_blocked' } },
    });
  });

  it('refuses a setup that cannot be stopped yet', async () => {
    const { deps, calls } = fake([worktree({ ...running, canCancel: false })]);
    await expect(
      answered(CANCEL, cancelWebCoreScript(deps, SESSION, cancel(), META)),
    ).resolves.toMatchObject({
      ok: false,
      error: {
        kind: 'failed_precondition',
        code: 'worker.script.contextUnavailable',
        details: { reason: 'not_cancelable' },
      },
    });
    expect(methods(calls)).toEqual(['readWorktree']);
  });
});

describe('dispatch wiring', () => {
  beforeEach(() => {
    getCloudWorktree.mockReset();
    getCloudWorktree.mockResolvedValue(worktree(setup()));
  });

  it('reads through the cloud worktree service as the connection user', async () => {
    const operation = WEB_CORE_SCRIPT_OPERATIONS['worker.script.execution.get'];
    await expect(
      operation?.handle({
        session: SESSION,
        params: { scope: SCOPE, scriptKey: 'project:setup' },
      }),
    ).resolves.toMatchObject({ run: { execution: { status: 'success' } } });
    expect(getCloudWorktree).toHaveBeenCalledWith(7, WORKTREE);
  });

  it('takes a keyed instruction with its _meta, and refuses one without', async () => {
    const operation =
      WEB_CORE_SCRIPT_OPERATIONS['worker.script.execution.cancel'];
    await expect(
      operation?.handle({
        session: SESSION,
        params: { scope: SCOPE, scriptKey: 'project:setup', _meta: META },
      }),
    ).resolves.toEqual({ stopped: [] });
    await expect(
      operation?.handle({
        session: SESSION,
        params: { scope: SCOPE, scriptKey: 'project:setup' },
      }),
    ).rejects.toMatchObject({ payload: { kind: 'invalid_argument' } });
  });
});
