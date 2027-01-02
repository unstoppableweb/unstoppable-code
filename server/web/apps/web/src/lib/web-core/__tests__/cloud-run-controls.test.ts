import {
  WorkerPipelineControlResultSchema,
  type CanopyErrorPayload,
  type WorkerPipelineControlResult,
  type WorkerPipelineExecution,
  type WorkerPipelineExecutionDetail,
  type WorkerPipelinePauseDetail,
  type WorkerPipelinePauseResponse,
} from '@canopy/protocol/canopy-core';
import { CloudRunnerCallError } from '../cloud-runner-binding';
import type { CloudRunnerControl } from '../cloud-runner-client';
import {
  cloudRunControlOperations,
  createCloudRunControls,
  type CloudRunControlDeps,
  type CloudRunControlReceipts,
} from '../cloud-run-controls';
import { CLOUD_RUN_SECRET_INTEGRATIONS } from '../cloud-run-supervisor-staging';
import { refuse, type WebCoreError } from '../operations';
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

jest.mock('@/lib/prisma', () => ({ prisma: {} }));

const [INTEGRATION] = CLOUD_RUN_SECRET_INTEGRATIONS;
const REASON = '6f1a2b3c-4d5e-4f60-8a7b-9c0d1e2f3a4b';
const OLD_REASON = '00000000-0000-4000-8000-000000000000';

function memoryReceipts() {
  const kept = new Map<
    string,
    { fingerprint: string; operation: WebCoreOperationView }
  >();
  const lost = { next: false };
  const receipts: CloudRunControlReceipts = {
    async claim({ run, caller, requestId, fingerprint }) {
      const key = `${caller} ${requestId}`;
      const found = kept.get(key);
      if (found) {
        if (found.fingerprint !== fingerprint)
          throw refuse('invalid_argument', 'The key was reused.');
        return { operation: found.operation, created: false };
      }
      const operation: WebCoreOperationView = {
        ...run,
        record: {
          ...run.record,
          operationId: key,
          status: 'running',
          outcome: null,
          error: null,
        },
      };
      kept.set(key, { fingerprint, operation });
      return { operation, created: true };
    },
    async finish({ operation, answer }) {
      if (lost.next) {
        lost.next = false;
        throw new Error('The receipt write was lost.');
      }
      const key = operation.record.operationId;
      const finished: WebCoreOperationView = {
        ...operation,
        record: {
          ...operation.record,
          status: answer.ok ? 'completed' : 'failed',
          outcome: answer.ok ? answer.result : null,
          error: answer.ok ? null : answer.error,
        },
      };
      const { fingerprint = '' } = kept.get(key) ?? {};
      kept.set(key, { fingerprint, operation: finished });
      return finished;
    },
  };
  return { receipts, lost };
}

const pause = (
  id: string,
  jobId: string,
  stepId: string,
  extra: Partial<WorkerPipelinePauseDetail> = {},
): WorkerPipelinePauseDetail => ({
  id,
  kind: 'input',
  jobId,
  logicalJobId: jobId,
  stepId,
  attempt: 0,
  iteration: 1,
  detectedAt: AT,
  ...extra,
});

const PAUSED: WorkerPipelineExecutionDetail = {
  ...runnerDetail(),
  pendingPauses: [
    pause('pause-input', 'build', 'ask', {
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
    }),
    pause('pause-action', 'deploy', 'hold', { kind: 'action' }),
    pause('pause-huge', 'docs', 'review', {
      requestUnavailableReason: 'too_large',
    }),
  ],
  statusReasons: [
    {
      id: REASON,
      kind: 'input_required',
      code: 'input_requested',
      detectedAt: AT,
      source: { jobId: 'build', stepId: 'ask', attempt: 0, iteration: 1 },
    },
  ],
};

type Answer = (
  run: WebCoreOperationView,
) => WorkerPipelineControlResult | Promise<WorkerPipelineControlResult>;
const started: Answer = (run) => ({
  outcome: 'started',
  execution: reported(run),
});

function world(options: Partial<CloudRunControlDeps> = {}) {
  const state = harness();
  const { receipts, lost } = memoryReceipts();
  const applied: CloudRunnerControl[] = [];
  const reruns: string[] = [];
  const fake: {
    status: WorkerPipelineExecution['status'];
    answer: Answer;
    fence: WebCoreError | null;
  } = { status: 'running', answer: started, fence: null };
  const operations = cloudRunControlOperations(async () =>
    createCloudRunControls({
      reads: state.reads,
      runners: { runnerOf: (id) => state.runners.get(id) ?? null },
      receipts,
      replay: {
        authorize: async () => {
          if (fake.fence) throw fake.fence;
        },
        rerun: async (_session, { operationId, idempotencyKey }) => {
          if (fake.fence) throw fake.fence;
          reruns.push(idempotencyKey);
          const source = state.store.runs.get(operationId);
          if (!source) throw new Error('No such run.');
          return { operation: state.store.add(source.record.owner) };
        },
      },
      now: () => new Date(AT),
      runnerTimeoutMs: 200,
      ...options,
    }),
  );
  function add(
    status: 'paused' | 'running' | 'cancelled' = 'running',
    { connected = true, seen = status } = {},
  ): string {
    const run = state.store.add(MINE, { status, dispatched: true });
    const id = run.record.operationId;
    fake.status = status;
    if (connected)
      state.runners.set(
        id,
        fakeRunner(
          () => ({
            execution: reported(run, { status: fake.status }),
            detail: PAUSED,
          }),
          async (control) => {
            applied.push(control);
            return fake.answer(run);
          },
        ),
      );
    else
      state.store.append(id, 'detail', {
        view: { execution: reported(run, { status: seen }), detail: PAUSED },
      });
    return id;
  }
  async function send(
    { operation: name, params }: CloudRunnerControl,
    who = ME,
  ): Promise<WorkerPipelineControlResult> {
    const { definition, handle } = operations[name];
    const answered = await outcome(
      Promise.resolve(
        handle({
          session: who,
          params: { ...params, _meta: { idempotencyKey: params.requestId } },
        }),
      ),
    );
    if (answered.ok)
      return WorkerPipelineControlResultSchema.parse(answered.result);
    definition.error.parse(answered.error);
    throw Object.assign(new Error('refused'), { payload: answered.error });
  }
  const refusalOf = (
    control: CloudRunnerControl,
    who = ME,
  ): Promise<CanopyErrorPayload> =>
    send(control, who).then(
      () => {
        throw new Error('should be refused');
      },
      (error: { payload: CanopyErrorPayload }) => error.payload,
    );
  return { state, fake, lost, applied, reruns, add, send, refusalOf };
}

type Resume = Extract<
  CloudRunnerControl,
  { operation: 'worker.pipeline.execution.resume' }
>['params'];
const resume = (
  executionId: string,
  requestId: string,
  extra: Partial<Resume> = {},
): CloudRunnerControl => ({
  operation: 'worker.pipeline.execution.resume',
  params: { requestId, executionId, initiationSource: 'user', ...extra },
});
const retry = (
  executionId: string,
  requestId: string,
  mode: 'failed_only' | 'from_start' = 'failed_only',
): CloudRunnerControl => ({
  operation: 'worker.pipeline.execution.retry',
  params: { requestId, executionId, mode },
});
type MatrixRetry = Extract<
  CloudRunnerControl,
  { operation: 'worker.pipeline.matrixJob.retry' }
>['params'];
const retryMatrix = (
  executionId: string,
  requestId: string,
  extra: Partial<MatrixRetry> = {},
): CloudRunnerControl => ({
  operation: 'worker.pipeline.matrixJob.retry',
  params: { requestId, executionId, jobId: 'test', mode: 'failed', ...extra },
});
const cancelVariant = (
  executionId: string,
  requestId: string,
): CloudRunnerControl => ({
  operation: 'worker.pipeline.matrixVariant.cancel',
  params: { requestId, executionId, jobId: 'test', variantJobId: 'test-22' },
});

const NOT_FOUND = {
  kind: 'not_found',
  code: 'worker.pipeline.executionNotFound',
};
const LAUNCH_UNAVAILABLE = {
  kind: 'failed_precondition',
  code: 'worker.pipeline.launchUnavailable',
};
const FAILED = {
  kind: 'failed_precondition',
  code: 'worker.pipeline.controlFailed',
};

describe('controlling a cloud run', () => {
  it('resumes, retries and cancels on the run’s own runner, and starts over as a new run', async () => {
    const { add, applied, fake, reruns, send } = world();
    const id = add('paused');
    const controls = [
      resume(id, 'resume', {
        statusReasonIds: [OLD_REASON, REASON],
        pauseResponses: [
          {
            checkpointId: 'pause-input',
            jobId: 'build',
            stepId: 'ask',
            answers: { ok: true, count: 2 },
          },
          { jobId: 'docs', stepId: 'review', answers: { anything: 'goes' } },
        ],
      }),
      retry(id, 'retry'),
      retryMatrix(id, 'all', { mode: 'all' }),
      retryMatrix(id, 'expansion', { mode: 'expansion' }),
      retryMatrix(id, 'variants', {
        mode: 'variants',
        variantJobIds: ['test-20'],
      }),
      cancelVariant(id, 'cancel'),
    ];
    for (const control of controls) {
      expect(await send(control)).toMatchObject({
        outcome: 'started',
        execution: { executionId: id, status: 'running' },
      });
      fake.status = 'running';
    }
    expect(applied).toEqual(controls);

    const rerun = await send(retry(id, 'rerun', 'from_start'));
    expect(rerun).toMatchObject({
      outcome: 'started',
      execution: { status: 'pending' },
    });
    expect(rerun.execution.executionId).not.toBe(id);
    expect(reruns).toEqual(['rerun']);
    expect(applied).toHaveLength(controls.length);
  });

  const ask = (
    answers: WorkerPipelinePauseResponse['answers'],
  ): WorkerPipelinePauseResponse => ({
    jobId: 'build',
    stepId: 'ask',
    answers,
  });
  it.each<[string, WorkerPipelinePauseResponse[]]>([
    ['ok is required', [ask({})]],
    ['ok must be true or false', [ask({ ok: 'yes' })]],
    ['region must be one of: eu, us', [ask({ ok: true, region: 'mars' })]],
    ['count must be between 1 and 3', [ask({ ok: true, count: 9 })]],
    ['extra is not an expected field', [ask({ ok: true, extra: 1 })]],
    [
      'Checkpoint "pause-action" does not accept answers',
      [{ jobId: 'deploy', stepId: 'hold', answers: { ok: true } }],
    ],
    [
      'Duplicate pause response for "build.ask"',
      [ask({ ok: true }), ask({ ok: false })],
    ],
  ])('refuses pause answers: %s', async (message, pauseResponses) => {
    const { add, applied, refusalOf } = world();
    const refused = await refusalOf(
      resume(add('paused'), 'bad', { pauseResponses }),
    );
    expect(refused).toMatchObject({
      kind: 'invalid_argument',
      code: 'worker.pipeline.controlFailed',
      details: { problems: [expect.objectContaining({ message })] },
    });
    expect(applied).toEqual([]);
  });

  it('leaves a run alone when the pause was already answered', async () => {
    const { add, applied, fake, send, refusalOf } = world();
    const id = add('paused');
    const old = { checkpointId: 'pause-old', jobId: 'build', stepId: 'ask' };
    const stale = [
      { pauseResponses: [old] },
      { statusReasonIds: [OLD_REASON] },
    ];
    for (const [index, extra] of stale.entries()) {
      expect(
        await refusalOf(resume(id, `stale-${index}`, extra)),
      ).toMatchObject(FAILED);
      expect(
        await send(
          resume(id, `noop-${index}`, { ...extra, allowStaleNoop: true }),
        ),
      ).toMatchObject({ outcome: 'stale_noop' });
    }
    fake.status = 'running';
    expect(await send(resume(id, 'running'))).toMatchObject({
      outcome: 'already_running',
    });
    fake.status = 'success';
    expect(await refusalOf(resume(id, 'ended'))).toMatchObject(FAILED);
    expect(applied).toEqual([]);
  });

  it('applies a control once per request id, however it was answered', async () => {
    const { add, applied, fake, send, refusalOf } = world();
    const id = add();
    const other = retryMatrix(id, 'one', { jobId: 'other' });
    const reused = { kind: 'invalid_argument' };
    fake.answer = async (run) => {
      expect(await refusalOf(other)).toMatchObject(reused);
      return started(run);
    };
    const first = await send(retryMatrix(id, 'one'));
    expect(await send(retryMatrix(id, 'one'))).toEqual(first);
    expect(await refusalOf(other)).toMatchObject(reused);
    fake.answer = () => {
      throw new CloudRunnerCallError({
        message: 'No such matrix job.',
        retry: { kind: 'never' },
        kind: 'not_found',
        code: 'worker.pipeline.executionNotFound',
      });
    };
    const refused = await refusalOf(retryMatrix(id, 'two'));
    expect(refused).toMatchObject(NOT_FOUND);
    fake.answer = started;
    expect(await refusalOf(retryMatrix(id, 'two'))).toEqual(refused);
    expect(applied.map(({ params }) => params.requestId)).toEqual([
      'one',
      'two',
    ]);
  });

  it('can be sent again when the runner was too slow or the answer was lost', async () => {
    const { add, applied, fake, lost, send, refusalOf } = world();
    const id = add();
    fake.answer = () => new Promise(() => undefined);
    expect(await refusalOf(retry(id, 'late'))).toMatchObject({
      kind: 'unavailable',
      retry: { kind: 'same_idempotency_key' },
    });
    fake.answer = started;
    lost.next = true;
    await expect(send(retry(id, 'late'))).rejects.toThrow('write was lost');
    const answered = await send(retry(id, 'late'));
    expect(answered).toMatchObject({ outcome: 'started' });
    expect(await send(retry(id, 'late'))).toEqual(answered);
    expect(applied.map(({ params }) => params.requestId)).toEqual([
      'late',
      'late',
      'late',
    ]);
  });

  it('keeps a resume for later when the paused run’s sandbox was released', async () => {
    const kept: [string, string, unknown][] = [];
    const { add, send, refusalOf } = world({
      deferResume: async ({ record }, { requestId, pauseResponses }) => {
        kept.push([record.operationId, requestId, pauseResponses]);
        return true;
      },
      resumeReplayed: async (_run, requestId) =>
        requestId === 'kept earlier' || requestId === 'kept offline',
    });
    const updated = { outcome: 'updated' };
    const pauseResponses = [ask({ ok: true })];
    const paused = add('paused', { connected: false });
    expect(
      await send(
        resume(paused, 'kept offline', { statusReasonIds: [OLD_REASON] }),
      ),
    ).toMatchObject(updated);
    const answered = resume(paused, 'answered', { pauseResponses });
    expect(await send(answered)).toMatchObject(updated);
    expect(
      await refusalOf(resume(paused, 'bad', { pauseResponses: [ask({})] })),
    ).toMatchObject({ kind: 'invalid_argument' });
    const lost = add('paused', { connected: false, seen: 'running' });
    expect(await send(resume(lost, 'host lost'))).toMatchObject(updated);
    const resumed = add('running');
    expect(await send(resume(resumed, 'kept earlier'))).toMatchObject(updated);
    expect(kept).toEqual([
      [paused, 'answered', pauseResponses],
      [lost, 'host lost', undefined],
    ]);
  });

  it('says why no runner can take a control', async () => {
    const { add, fake, refusalOf } = world();
    const away = add('paused', { connected: false });
    expect(await refusalOf(resume(away, 'away'))).toMatchObject(
      LAUNCH_UNAVAILABLE,
    );
    const ended = add('cancelled');
    expect(await refusalOf(retry(ended, 'a'))).toMatchObject(
      LAUNCH_UNAVAILABLE,
    );
    expect(await refusalOf(retryMatrix(ended, 'b'))).toMatchObject(
      LAUNCH_UNAVAILABLE,
    );
    expect(await refusalOf(cancelVariant(ended, 'c'))).toMatchObject(FAILED);
    const id = add();
    const source = {
      kind: 'integration-token',
      provider: INTEGRATION,
    } as const;
    expect(
      await refusalOf(
        retryMatrix(id, 'd', { secrets: [{ name: 'GITHUB_TOKEN', source }] }),
      ),
    ).toMatchObject({ kind: 'capability_unavailable' });
    fake.answer = () => {
      throw new CloudRunnerCallError({
        message: 'Unknown method.',
        retry: { kind: 'never' },
        kind: 'capability_unavailable',
      });
    };
    expect(await refusalOf(retry(id, 'old runner'))).toMatchObject(
      LAUNCH_UNAVAILABLE,
    );
  });

  it.each<[string, WebCoreError, object]>([
    [
      'moved to another organization',
      refuse('permission_denied', 'Moved.', {
        code: 'core.pipeline.contextMismatch',
      }),
      { ...NOT_FOUND, details: { reason: 'core.pipeline.contextMismatch' } },
    ],
    [
      'was deleted',
      refuse('not_found', 'Deleted.', {
        code: 'core.pipeline.definitionNotFound',
      }),
      NOT_FOUND,
    ],
    [
      'can’t be read right now',
      refuse('unavailable', 'Later.'),
      { kind: 'unavailable', retry: { kind: 'same_idempotency_key' } },
    ],
    ['can’t be replayed', refuse('failed_precondition', 'No.'), FAILED],
  ])(
    'refuses every replay when the workflow %s',
    async (_case, fence, expected) => {
      const { add, applied, fake, reruns, refusalOf } = world();
      const id = add('paused');
      fake.fence = fence;
      for (const control of [
        retry(id, 'over', 'from_start'),
        retry(id, 'retry'),
        retryMatrix(id, 'matrix'),
        resume(id, 'resume'),
      ])
        expect(await refusalOf(control)).toMatchObject(expected);
      expect([applied, reruns]).toEqual([[], []]);
    },
  );

  it('never controls another person’s run, or one of an organization the caller left', async () => {
    const { state, refusalOf } = world();
    const theirs = state.store.add({ kind: 'principal', id: 'user:u-2' });
    const ours = state.store.add(OURS, { status: 'paused' });
    for (const [who, { record }] of [
      [ME, theirs],
      [session(1), ours],
    ] as const)
      for (const control of [resume, retry, cancelVariant])
        expect(
          await refusalOf(control(record.operationId, 'x'), who),
        ).toMatchObject(NOT_FOUND);
  });
});
