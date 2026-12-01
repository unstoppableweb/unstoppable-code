// CAN-6214 (cloud pipelines CP-21): every control the desktop run rows offer
// (PipelineRunRows: cancel, resume with pause answers, retry, rerun / start
// over, and the matrix retry and variant cancel of run detail) works on a
// cloud run through the web core, against a fake runner that serves the
// CAN-4141 controls as CP-72 (CAN-6103) does. Pause answers are checked with
// the executor's own validation before anything reaches the runner; each
// answered control is receipted by its request id.
jest.mock('@/lib/prisma', () => ({ prisma: {} }));

import {
  CORE_PIPELINE_CLOUD_RUN_OPERATIONS,
  EXECUTION_SECRET_INTEGRATIONS,
  WorkerPipelineControlResultSchema,
  type CanopyErrorPayload,
  type WorkerPipelineControlResult,
  type WorkerPipelineExecution,
  type WorkerPipelineExecutionDetail,
} from '@canopy/protocol/canopy-core';
import { CloudRunnerCallError } from '../cloud-runner-binding';
import type { CloudRunnerControl } from '../cloud-runner-client';
import {
  cloudRunControlOperations,
  createCloudRunControls,
  type CloudRunControlReceipts,
  type CloudRunControls,
} from '../cloud-run-controls';
import { cloudRunReadOperations } from '../cloud-run-reads';
import { WebCoreError } from '../operations';
import type { WebCoreOperationView } from '../run-records';
import {
  AT,
  ME,
  MINE,
  OURS,
  fakeRunner,
  harness,
  reported,
  runnerDetail,
  session,
} from './cloud-run-fixtures';
import { outcome } from './outcome';

const [INTEGRATION] = EXECUTION_SECRET_INTEGRATIONS;

/** Receipts with the run records' semantics, in memory. */
function memoryReceipts(): CloudRunControlReceipts & {
  readonly recorded: Map<string, WebCoreOperationView>;
  /** Fails the next finish, as a lost write would. */
  failNextFinish: boolean;
} {
  const recorded = new Map<string, WebCoreOperationView>();
  const fingerprints = new Map<string, string>();
  const receipts = {
    recorded,
    failNextFinish: false,
    async claim({
      run,
      caller,
      requestId,
      fingerprint,
    }: Parameters<CloudRunControlReceipts['claim']>[0]) {
      const key = `${caller}\u0000${requestId}`;
      const kept = recorded.get(key);
      if (kept) {
        if (fingerprints.get(key) !== fingerprint) throw refuseReused();
        return { operation: kept, created: false };
      }
      const operation: WebCoreOperationView = {
        ...run,
        record: {
          ...run.record,
          operationId: `control-${requestId}`,
          kind: 'core.pipeline.control',
          parentOperationId: run.record.operationId,
          status: 'running',
          outcome: null,
          error: null,
        },
      };
      recorded.set(key, operation);
      fingerprints.set(key, fingerprint);
      return { operation, created: true };
    },
    async finish({
      operation,
      answer,
    }: Parameters<CloudRunControlReceipts['finish']>[0]) {
      if (receipts.failNextFinish) {
        receipts.failNextFinish = false;
        throw new Error('The receipt write was lost.');
      }
      const key = [...recorded.entries()].find(
        ([, kept]) => kept.record.operationId === operation.record.operationId,
      )?.[0];
      if (key === undefined) throw new Error('No such receipt.');
      const finished: WebCoreOperationView = {
        ...operation,
        record: {
          ...operation.record,
          status: answer.ok ? 'completed' : 'failed',
          outcome: answer.ok ? answer.result : null,
          error: answer.ok ? null : answer.error,
        },
      };
      recorded.set(key, finished);
      return finished;
    },
  };
  return receipts;
}

function refuseReused(): Error {
  return new WebCoreError({
    kind: 'invalid_argument',
    message: 'The idempotency key was used with different params.',
    retry: { kind: 'never' },
  });
}

/** A runner that serves the controls, recording each one it applies. */
function controllingRunner(
  run: WebCoreOperationView,
  status: () => WorkerPipelineExecution['status'],
  answer: (
    control: CloudRunnerControl,
  ) => WorkerPipelineControlResult | Promise<WorkerPipelineControlResult> = (
    control,
  ) => ({
    outcome:
      control.operation === 'worker.pipeline.matrixVariant.cancel'
        ? 'updated'
        : 'started',
    execution: reported(run, { status: 'running' }),
  }),
) {
  const applied: CloudRunnerControl[] = [];
  const runner = fakeRunner(
    () => ({
      execution: reported(run, {
        status: status(),
        ...(status() === 'paused'
          ? { pendingPauseCount: 1, statusReasonKinds: ['input_required'] }
          : {}),
      }),
      detail: pausedDetail(),
    }),
    async (control) => {
      applied.push(control);
      return answer(control);
    },
  );
  return { runner, applied };
}

/** A paused run's detail: one input pause, one action pause and a status reason. */
function pausedDetail(): WorkerPipelineExecutionDetail {
  const detail = runnerDetail();
  return {
    ...detail,
    pendingPauses: [
      {
        id: 'pause-input',
        kind: 'input',
        jobId: 'build',
        logicalJobId: 'build',
        stepId: 'ask',
        attempt: 0,
        iteration: 1,
        detectedAt: AT,
        request: {
          title: 'Ship it?',
          fields: [
            { key: 'ok', label: 'OK', type: 'boolean', required: true },
            {
              key: 'region',
              label: 'Region',
              type: 'choice',
              options: ['eu', 'us'],
              default: 'eu',
              required: true,
            },
            { key: 'count', label: 'Count', type: 'number', min: 1, max: 3 },
          ],
        },
      },
      {
        id: 'pause-action',
        kind: 'action',
        jobId: 'deploy',
        logicalJobId: 'deploy',
        stepId: 'hold',
        attempt: 0,
        iteration: 1,
        detectedAt: AT,
      },
      {
        id: 'pause-huge',
        kind: 'input',
        jobId: 'docs',
        logicalJobId: 'docs',
        stepId: 'review',
        attempt: 0,
        iteration: 1,
        detectedAt: AT,
        requestUnavailableReason: 'too_large',
      },
    ],
    statusReasons: [
      {
        id: '6f1a2b3c-4d5e-4f60-8a7b-9c0d1e2f3a4b',
        kind: 'input_required',
        code: 'input_requested',
        detectedAt: AT,
        source: { jobId: 'build', stepId: 'ask', attempt: 0, iteration: 1 },
      },
    ],
  };
}

interface Controls {
  readonly state: ReturnType<typeof harness>;
  readonly controls: CloudRunControls;
  readonly receipts: ReturnType<typeof memoryReceipts>;
  readonly fenced: Array<{ operationId: string; control: string }>;
  readonly reruns: string[];
  /** A refusal the replay fence and the rerun answer with, when set. */
  readonly fence: { refusal: WebCoreError | null };
}

function controlHarness(): Controls {
  const state = harness();
  const receipts = memoryReceipts();
  const fenced: Array<{ operationId: string; control: string }> = [];
  const reruns: string[] = [];
  const fence: { refusal: WebCoreError | null } = { refusal: null };
  const controls = createCloudRunControls({
    reads: state.reads,
    runners: { runnerOf: (id) => state.runners.get(id) ?? null },
    receipts,
    replay: {
      authorize: async (_session, request) => {
        fenced.push(request);
        if (fence.refusal) throw fence.refusal;
      },
      rerun: async (_session, request) => {
        if (fence.refusal) throw fence.refusal;
        reruns.push(request.idempotencyKey);
        const source = state.store.runs.get(request.operationId);
        if (!source) throw new Error('No such run.');
        return { operation: state.store.add(source.record.owner) };
      },
    },
    now: () => new Date(AT),
    runnerTimeoutMs: 200,
  });
  return { state, controls, receipts, fenced, reruns, fence };
}

const resume = (
  executionId: string,
  requestId: string,
  extra: Partial<
    Extract<
      CloudRunnerControl,
      { operation: 'worker.pipeline.execution.resume' }
    >['params']
  > = {},
): CloudRunnerControl => ({
  operation: 'worker.pipeline.execution.resume',
  params: { requestId, executionId, initiationSource: 'user', ...extra },
});

/**
 * A control as a client sends it: through its production handler, which
 * validates the params, keyed by its request id, with the answer parsed by
 * the protocol's result schema.
 */
async function send(
  controls: CloudRunControls,
  who: Parameters<CloudRunControls['control']>[0],
  request: CloudRunnerControl,
): Promise<WorkerPipelineControlResult> {
  const operations = cloudRunControlOperations(() => Promise.resolve(controls));
  const operation = operations[request.operation];
  try {
    return WorkerPipelineControlResultSchema.parse(
      await operation.handle({
        session: who,
        params: {
          ...request.params,
          _meta: { idempotencyKey: request.params.requestId },
        },
      }),
    );
  } catch (error) {
    // Every refusal fits the operation's declared error contract.
    if (error instanceof WebCoreError)
      operation.definition.error.parse(error.payload);
    throw error;
  }
}

function refusal(answer: { ok: boolean; error?: CanopyErrorPayload }) {
  return answer.ok ? null : answer.error;
}

describe('cloud run controls through the web core (CAN-6214)', () => {
  it('serves every control in the cloud run group, behind the same flag as the reads', () => {
    const { state } = controlHarness();
    const operations = {
      ...cloudRunReadOperations(() => Promise.resolve(state.reads)),
      ...cloudRunControlOperations(() =>
        Promise.resolve(controlHarness().controls),
      ),
    };
    // With the start (CAN-6187), the whole group.
    expect(
      [...Object.keys(operations), 'core.pipeline.execution.start'].sort(),
    ).toEqual([...CORE_PIPELINE_CLOUD_RUN_OPERATIONS].sort());
  });

  it("runs the desktop run rows' controls on a cloud run", async () => {
    const { state, controls, fenced, reruns } = controlHarness();
    let status: WorkerPipelineExecution['status'] = 'paused';
    const run = state.store.add(MINE, {
      status: 'paused',
      dispatched: true,
    });
    const id = run.record.operationId;
    const { runner, applied } = controllingRunner(run, () => status);
    state.runners.set(id, runner);
    const operations = cloudRunControlOperations(() =>
      Promise.resolve(controls),
    );
    const call = async (
      name: keyof typeof operations,
      params: Record<string, unknown>,
    ) =>
      WorkerPipelineControlResultSchema.parse(
        await operations[name].handle({
          session: ME,
          params: {
            ...params,
            _meta: { idempotencyKey: `key-${String(params.requestId)}` },
          },
        }),
      );

    // Resume with pause answers (the pause form).
    const resumed = await call('worker.pipeline.execution.resume', {
      requestId: 'resume-1',
      executionId: id,
      initiationSource: 'user',
      pauseResponses: [
        {
          checkpointId: 'pause-input',
          jobId: 'build',
          stepId: 'ask',
          answers: { ok: true, count: 2 },
        },
      ],
    });
    expect(resumed).toMatchObject({
      outcome: 'started',
      execution: { executionId: id, status: 'running' },
    });
    status = 'running';
    // Retry the failed work, retry a matrix job every way, cancel a variant.
    await call('worker.pipeline.execution.retry', {
      requestId: 'retry-1',
      executionId: id,
      mode: 'failed_only',
    });
    for (const mode of ['all', 'failed', 'variants', 'expansion'] as const)
      await call('worker.pipeline.matrixJob.retry', {
        requestId: `matrix-${mode}`,
        executionId: id,
        jobId: 'test',
        mode,
        ...(mode === 'variants' ? { variantJobIds: ['test-node-20'] } : {}),
      });
    expect(
      await call('worker.pipeline.matrixVariant.cancel', {
        requestId: 'variant-1',
        executionId: id,
        jobId: 'test',
        variantJobId: 'test-node-22',
      }),
    ).toMatchObject({ outcome: 'updated' });
    expect(applied.map((control) => control.operation)).toEqual([
      'worker.pipeline.execution.resume',
      'worker.pipeline.execution.retry',
      'worker.pipeline.matrixJob.retry',
      'worker.pipeline.matrixJob.retry',
      'worker.pipeline.matrixJob.retry',
      'worker.pipeline.matrixJob.retry',
      'worker.pipeline.matrixVariant.cancel',
    ]);
    // The pause answers reach the runner as the user gave them.
    expect(applied[0]?.params).toMatchObject({
      pauseResponses: [{ answers: { ok: true, count: 2 } }],
    });
    // Rerun from the snapshot (start over): a new run, admitted as a start is.
    const rerun = await call('worker.pipeline.execution.retry', {
      requestId: 'rerun-1',
      executionId: id,
      mode: 'from_start',
    });
    expect(rerun.outcome).toBe('started');
    expect(rerun.execution.executionId).not.toBe(id);
    expect(rerun.execution.status).toBe('pending');
    expect(reruns).toEqual(['rerun-1']);
    // Resume, retry and rerun pass the replay fence; a variant cancel needs none.
    expect(fenced.map(({ control }) => control)).toEqual([
      'resume',
      'retry',
      'retry',
      'retry',
      'retry',
      'retry',
    ]);
  });

  it('checks pause answers as the executor does before the runner sees them', async () => {
    const { state, controls } = controlHarness();
    const run = state.store.add(MINE, {
      status: 'paused',
      dispatched: true,
    });
    const id = run.record.operationId;
    const { runner, applied } = controllingRunner(run, () => 'paused');
    state.runners.set(id, runner);
    const answer = (requestId: string, answers: Record<string, unknown>) =>
      outcome(
        send(
          controls,
          ME,
          resume(id, requestId, {
            pauseResponses: [
              {
                jobId: 'build',
                stepId: 'ask',
                answers: answers as Record<string, string | number | boolean>,
              },
            ],
          }),
        ),
      );
    for (const [answers, message] of [
      [{}, 'ok is required'],
      [{ ok: 'yes' }, 'ok must be true or false'],
      [{ ok: true, region: 'mars' }, 'region must be one of: eu, us'],
      [{ ok: true, count: 9 }, 'count must be between 1 and 3'],
      [{ ok: true, extra: 1 }, 'extra is not an expected field'],
    ] as const) {
      const refused = refusal(await answer(`bad-${message}`, answers));
      expect(refused).toMatchObject({
        kind: 'invalid_argument',
        code: 'worker.pipeline.controlFailed',
        details: {
          problems: expect.arrayContaining([
            expect.objectContaining({ checkpointId: 'pause-input', message }),
          ]),
        },
      });
    }
    // An action pause takes no answers; a request too large to cross is the
    // runner's to check.
    expect(
      refusal(
        await outcome(
          send(
            controls,
            ME,
            resume(id, 'action-answers', {
              pauseResponses: [
                { jobId: 'deploy', stepId: 'hold', answers: { ok: true } },
              ],
            }),
          ),
        ),
      ),
    ).toMatchObject({
      kind: 'invalid_argument',
      details: {
        problems: [
          expect.objectContaining({
            message: 'Checkpoint "pause-action" does not accept answers',
          }),
        ],
      },
    });
    expect(
      refusal(
        await outcome(
          send(
            controls,
            ME,
            resume(id, 'duplicate', {
              pauseResponses: [
                { jobId: 'build', stepId: 'ask', answers: { ok: true } },
                { jobId: 'build', stepId: 'ask', answers: { ok: false } },
              ],
            }),
          ),
        ),
      ),
    ).toMatchObject({ kind: 'invalid_argument' });
    expect(applied).toEqual([]);
    // A default fills a required field; the huge request goes through as is.
    await send(
      controls,
      ME,
      resume(id, 'ok', {
        pauseResponses: [
          { jobId: 'build', stepId: 'ask', answers: { ok: false } },
          { jobId: 'docs', stepId: 'review', answers: { anything: 'goes' } },
        ],
      }),
    );
    expect(applied).toHaveLength(1);
  });

  it('answers a stale or needless resume without the runner', async () => {
    const { state, controls } = controlHarness();
    let status: WorkerPipelineExecution['status'] = 'paused';
    const run = state.store.add(MINE, {
      status: 'running',
      dispatched: true,
    });
    const id = run.record.operationId;
    const { runner, applied } = controllingRunner(run, () => status);
    state.runners.set(id, runner);
    // An answer to a pause that is no longer pending.
    expect(
      refusal(
        await outcome(
          send(
            controls,
            ME,
            resume(id, 'stale', {
              pauseResponses: [
                { checkpointId: 'pause-old', jobId: 'build', stepId: 'ask' },
              ],
            }),
          ),
        ),
      ),
    ).toMatchObject({
      kind: 'failed_precondition',
      code: 'worker.pipeline.controlFailed',
    });
    expect(
      await send(
        controls,
        ME,
        resume(id, 'stale-ok', {
          allowStaleNoop: true,
          statusReasonIds: ['00000000-0000-4000-8000-000000000000'],
        }),
      ),
    ).toMatchObject({ outcome: 'stale_noop' });
    status = 'running';
    expect(await send(controls, ME, resume(id, 'running'))).toMatchObject({
      outcome: 'already_running',
    });
    expect(applied).toEqual([]);
  });

  it('replays an answered control by its request id and never applies it twice', async () => {
    const { state, controls, receipts } = controlHarness();
    const run = state.store.add(MINE, {
      status: 'running',
      dispatched: true,
    });
    const id = run.record.operationId;
    let refuseNext = false;
    const { runner, applied } = controllingRunner(
      run,
      () => 'running',
      (control) => {
        if (refuseNext) {
          refuseNext = false;
          throw new CloudRunnerCallError({
            kind: 'not_found',
            message: 'No such matrix job.',
            code: 'worker.pipeline.executionNotFound',
            retry: { kind: 'never' },
          });
        }
        return { outcome: 'started', execution: reported(run) };
      },
    );
    state.runners.set(id, runner);
    const retry = (requestId: string, jobId = 'test') =>
      send(controls, ME, {
        operation: 'worker.pipeline.matrixJob.retry',
        params: { requestId, executionId: id, jobId, mode: 'failed' },
      });
    const first = await retry('matrix-1');
    expect(await retry('matrix-1')).toEqual(first);
    expect(applied).toHaveLength(1);
    expect(receipts.recorded.size).toBe(1);
    // The same request id with other params is refused.
    expect(refusal(await outcome(retry('matrix-1', 'other')))).toMatchObject({
      kind: 'invalid_argument',
    });
    // The runner's own refusal is the answer, replayed as it was.
    refuseNext = true;
    const refused = refusal(await outcome(retry('matrix-2')));
    expect(refused).toMatchObject({
      code: 'worker.pipeline.executionNotFound',
    });
    expect(refusal(await outcome(retry('matrix-2')))).toEqual(refused);
    expect(applied).toHaveLength(2);
  });

  it('keeps a control the runner did not answer in time open to a resend', async () => {
    const { state, controls, receipts } = controlHarness();
    const run = state.store.add(MINE, {
      status: 'running',
      dispatched: true,
    });
    const id = run.record.operationId;
    let hang = true;
    const { runner, applied } = controllingRunner(
      run,
      () => 'running',
      () =>
        hang
          ? new Promise<never>(() => undefined)
          : { outcome: 'started', execution: reported(run) },
    );
    state.runners.set(id, runner);
    const retry = () =>
      send(controls, ME, {
        operation: 'worker.pipeline.execution.retry',
        params: {
          requestId: 'retry-late',
          executionId: id,
          mode: 'failed_only',
        },
      });
    expect(refusal(await outcome(retry()))).toMatchObject({
      kind: 'unavailable',
      retry: { kind: 'same_idempotency_key' },
    });
    // The receipt is claimed and still open.
    expect(
      [...receipts.recorded.values()].map(({ record }) => record.status),
    ).toEqual(['running']);
    hang = false;
    expect(await retry()).toMatchObject({ outcome: 'started' });
    // Both attempts reached the runner under the same request id, which it
    // deduplicates.
    expect(applied.map((control) => control.params.requestId)).toEqual([
      'retry-late',
      'retry-late',
    ]);
  });

  it('claims the request id first, so a conflicting request never acts', async () => {
    const { state, controls } = controlHarness();
    const run = state.store.add(MINE, { status: 'running', dispatched: true });
    const id = run.record.operationId;
    let release = (): void => undefined;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    const { runner, applied } = controllingRunner(
      run,
      () => 'running',
      async () => {
        await held;
        return { outcome: 'started', execution: reported(run) };
      },
    );
    state.runners.set(id, runner);
    const retry = (jobId: string) =>
      send(controls, ME, {
        operation: 'worker.pipeline.matrixJob.retry',
        params: {
          requestId: 'same-id',
          executionId: id,
          jobId,
          mode: 'failed',
        },
      });
    const first = retry('test');
    const second = outcome(retry('other'));
    expect(refusal(await second)).toMatchObject({ kind: 'invalid_argument' });
    release();
    await first;
    expect(applied.map(({ params }) => params)).toEqual([
      expect.objectContaining({ jobId: 'test' }),
    ]);
  });

  it('completes a control whose receipt write was lost when it is sent again', async () => {
    const { state, controls, receipts } = controlHarness();
    const run = state.store.add(MINE, { status: 'running', dispatched: true });
    const id = run.record.operationId;
    const { runner, applied } = controllingRunner(run, () => 'running');
    state.runners.set(id, runner);
    const retry = () =>
      send(controls, ME, {
        operation: 'worker.pipeline.execution.retry',
        params: {
          requestId: 'lost-write',
          executionId: id,
          mode: 'failed_only',
        },
      });
    receipts.failNextFinish = true;
    await expect(retry()).rejects.toThrow('The receipt write was lost.');
    expect(await retry()).toMatchObject({ outcome: 'started' });
    expect(
      [...receipts.recorded.values()].map(({ record }) => record.status),
    ).toEqual(['completed']);
    // Applied again under the same request id, which the runner deduplicates;
    // a third send replays the receipt.
    expect(await retry()).toMatchObject({ outcome: 'started' });
    expect(applied.map(({ params }) => params.requestId)).toEqual([
      'lost-write',
      'lost-write',
    ]);
  });

  it('keeps a resume of a paused run with no sandbox for the run supervisor (CAN-6619)', async () => {
    const base = controlHarness();
    const deferred: Array<{
      operationId: string;
      requestId: string;
      answers: unknown;
    }> = [];
    const controls = createCloudRunControls({
      reads: base.state.reads,
      runners: { runnerOf: () => null },
      receipts: base.receipts,
      replay: {
        authorize: async () => undefined,
        rerun: async () => {
          throw new Error('No rerun.');
        },
      },
      now: () => new Date(AT),
      runnerTimeoutMs: 200,
      deferResume: async (run, params) => {
        deferred.push({
          operationId: run.record.operationId,
          requestId: params.requestId,
          answers: params.pauseResponses,
        });
        return true;
      },
      // A resume kept earlier whose receipt write was lost.
      resumeReplayed: async (_run, requestId) =>
        requestId === 'kept-resume' || requestId === 'kept-later',
    });
    const paused = base.state.store.add(MINE, {
      status: 'paused',
      dispatched: true,
    });
    base.state.store.append(paused.record.operationId, 'detail', {
      view: {
        execution: reported(paused, { status: 'paused', pendingPauseCount: 1 }),
        detail: pausedDetail(),
      },
    });
    const answered = await send(
      controls,
      ME,
      resume(paused.record.operationId, 'deferred-resume'),
    );
    expect(answered).toMatchObject({ outcome: 'updated' });
    expect(deferred).toEqual([
      {
        operationId: paused.record.operationId,
        requestId: 'deferred-resume',
        answers: undefined,
      },
    ]);
    // Its retry is answered as kept, though the pause it named is gone.
    await expect(
      send(
        controls,
        ME,
        resume(paused.record.operationId, 'kept-resume', {
          statusReasonIds: ['0b6c5b0e-6a5f-4c39-9a1e-000000000999'],
        }),
      ),
    ).resolves.toMatchObject({ outcome: 'updated' });
    expect(deferred).toHaveLength(1);
    // A run its host loss paused, whose runner's last report still says
    // running: its record is what says it waits for a resume.
    const lost = base.state.store.add(MINE, {
      status: 'paused',
      dispatched: true,
    });
    base.state.store.append(lost.record.operationId, 'detail', {
      view: { execution: reported(lost, { status: 'running' }) },
    });
    await expect(
      send(controls, ME, resume(lost.record.operationId, 'after-host-loss')),
    ).resolves.toMatchObject({ outcome: 'updated' });
    expect(deferred.at(-1)).toMatchObject({
      operationId: lost.record.operationId,
      requestId: 'after-host-loss',
    });
    // The kept resume's retry once the run resumed and is running again:
    // answered as kept, with nothing forwarded.
    const resumed = base.state.store.add(MINE, {
      status: 'running',
      dispatched: true,
    });
    const before = deferred.length;
    await expect(
      send(controls, ME, resume(resumed.record.operationId, 'kept-later')),
    ).resolves.toMatchObject({ outcome: 'updated' });
    expect(deferred).toHaveLength(before);
  });

  it('refuses a control no runner can take now with a typed reason', async () => {
    const { state, controls } = controlHarness();
    const typed = {
      kind: 'failed_precondition',
      code: 'worker.pipeline.launchUnavailable',
    };
    // A live run whose runner this pod doesn't hold.
    const away = state.store.add(MINE, {
      status: 'paused',
      dispatched: true,
    });
    state.store.append(away.record.operationId, 'detail', {
      view: {
        execution: reported(away, { status: 'paused', pendingPauseCount: 1 }),
        detail: pausedDetail(),
      },
    });
    expect(
      refusal(
        await outcome(send(controls, ME, resume(away.record.operationId, 'a'))),
      ),
    ).toMatchObject(typed);
    // A runner from before CP-72 (CAN-6103) refuses the method.
    const old = state.store.add(MINE, {
      status: 'running',
      dispatched: true,
    });
    state.runners.set(
      old.record.operationId,
      fakeRunner(
        () => ({ execution: reported(old) }),
        () =>
          Promise.reject(
            new CloudRunnerCallError({
              kind: 'capability_unavailable',
              message: 'Unknown method.',
              retry: { kind: 'never' },
            }),
          ),
      ),
    );
    expect(
      refusal(
        await outcome(
          send(controls, ME, {
            operation: 'worker.pipeline.execution.retry',
            params: {
              requestId: 'b',
              executionId: old.record.operationId,
              mode: 'failed_only',
            },
          }),
        ),
      ),
    ).toMatchObject(typed);
    // An ended run runs again only as a new run until CP-19.
    const ended = state.store.add(MINE, { status: 'failed' });
    expect(
      refusal(
        await outcome(
          send(controls, ME, {
            operation: 'worker.pipeline.execution.retry',
            params: {
              requestId: 'c',
              executionId: ended.record.operationId,
              mode: 'failed_only',
            },
          }),
        ),
      ),
    ).toMatchObject(typed);
    // Secret bindings never reach a cloud run yet.
    expect(
      refusal(
        await outcome(
          send(controls, ME, {
            operation: 'worker.pipeline.matrixJob.retry',
            params: {
              requestId: 'd',
              executionId: old.record.operationId,
              jobId: 'test',
              mode: 'all',
              secrets: [
                {
                  name: 'GITHUB_TOKEN',
                  source: { kind: 'integration-token', provider: INTEGRATION },
                },
              ],
            },
          }),
        ),
      ),
    ).toMatchObject({ kind: 'capability_unavailable' });
  });

  it('answers the replay fence’s refusals on the control’s own error contract', async () => {
    const { state, controls, fence } = controlHarness();
    const run = state.store.add(MINE, { status: 'failed' });
    const id = run.record.operationId;
    const rerun = (requestId: string) =>
      outcome(
        send(controls, ME, {
          operation: 'worker.pipeline.execution.retry',
          params: { requestId, executionId: id, mode: 'from_start' },
        }),
      );
    for (const [requestId, refused, answer] of [
      [
        'moved',
        new WebCoreError({
          kind: 'permission_denied',
          message: 'The workflow moved to another organization.',
          code: 'core.pipeline.contextMismatch',
          details: { reason: 'context-mismatch' },
          retry: { kind: 'never' },
        }),
        {
          kind: 'not_found',
          code: 'worker.pipeline.executionNotFound',
          details: { reason: 'core.pipeline.contextMismatch' },
        },
      ],
      [
        'gone',
        new WebCoreError({
          kind: 'not_found',
          message: 'The workflow was deleted.',
          code: 'core.pipeline.definitionNotFound',
          retry: { kind: 'never' },
        }),
        { kind: 'not_found', code: 'worker.pipeline.executionNotFound' },
      ],
      [
        'later',
        new WebCoreError({
          kind: 'unavailable',
          message: 'Try again in a moment.',
          code: 'core.pipeline.sourceUnavailable',
          retry: { kind: 'same_request', delayMs: 1_000 },
        }),
        { kind: 'unavailable', retry: { kind: 'same_idempotency_key' } },
      ],
      [
        'invalid',
        new WebCoreError({
          kind: 'failed_precondition',
          message: "This run can't be replayed.",
          retry: { kind: 'never' },
        }),
        {
          kind: 'failed_precondition',
          code: 'worker.pipeline.controlFailed',
        },
      ],
    ] as const) {
      fence.refusal = refused;
      expect(refusal(await rerun(requestId))).toMatchObject(answer);
    }
  });

  it("never controls another person's run, or one of an organization the caller left", async () => {
    const { state, controls } = controlHarness();
    const theirs = state.store.add({ kind: 'principal', id: 'user:u-2' });
    const ours = state.store.add(OURS, { status: 'paused' });
    for (const [who, run] of [
      [ME, theirs],
      [session(1), ours],
    ] as const)
      expect(
        refusal(
          await outcome(
            send(controls, who, resume(run.record.operationId, 'x')),
          ),
        ),
      ).toMatchObject({
        kind: 'not_found',
        code: 'worker.pipeline.executionNotFound',
      });
  });
});
