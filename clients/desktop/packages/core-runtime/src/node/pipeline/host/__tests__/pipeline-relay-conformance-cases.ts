import type {
  CanopyStreamCursor,
  WorkerPipelineExecution,
  WorkerPipelineExecutionStartParams,
  WorkerPipelineExecutionView,
  WorkerPipelineHostRequestsItem,
  WorkerPipelineHostResult,
} from '@canopy/protocol/canopy-core';
import { PIPELINE_REMOTE_OWNER_RETRY_DELAY_MS } from '../../execution';
import {
  LEASE_TTL_MS,
  RUNNER_PATHS,
  SECRET_CANARY,
  portableLaunch,
  portableStart,
  settle,
  type RelayEventsStream,
  type RelayRunner,
  type RelayRunnerOptions,
} from './pipeline-relay-fixtures';

const SECRET_REF = `ssr1_${'b'.repeat(43)}`;

const withSecret = (
  params: WorkerPipelineExecutionStartParams,
): WorkerPipelineExecutionStartParams => ({
  ...params,
  secrets: [
    {
      name: 'API_TOKEN',
      source: {
        kind: 'stored-secret',
        family: 'environment',
        record: 'config',
        ref: SECRET_REF,
      },
    },
  ],
});

interface RelayCore {
  readonly runner: RelayRunner;
  start(
    params: WorkerPipelineExecutionStartParams,
  ): Promise<{ execution: WorkerPipelineExecution }>;
  get(executionId: string): Promise<WorkerPipelineExecutionView>;
  list(): Promise<{ executions: WorkerPipelineExecutionView[] }>;
  cancel(executionId: string): Promise<{ execution: WorkerPipelineExecution }>;
  events(
    executionId: string,
    cursor?: CanopyStreamCursor,
  ): Promise<RelayEventsStream>;
  own(
    answer: (
      item: Exclude<WorkerPipelineHostRequestsItem, { withdrawn: true }>,
    ) => WorkerPipelineHostResult,
  ): Promise<() => void>;
  wireText(): string;
  wireKeys(): Set<string>;
  close(): void;
}

const SNAPSHOT_REQUIRED = {
  outcome: 'error',
  error: {
    kind: 'failed_precondition',
    code: 'worker.pipeline.snapshotRequired',
    retry: { kind: 'after_refresh' },
  },
};

export function workerPipelineRelayConformanceCases(
  make: (options?: RelayRunnerOptions) => RelayRunner,
  connectCore: (runner: RelayRunner) => RelayCore,
): void {
  const open: RelayCore[] = [];
  const attach = (runner: RelayRunner): RelayCore => {
    const core = connectCore(runner);
    open.push(core);
    return core;
  };
  const connect = (options?: RelayRunnerOptions): RelayCore =>
    attach(make(options));
  const running = async (
    executionId: string,
    options?: RelayRunnerOptions,
  ): Promise<RelayCore> => {
    const core = connect(options);
    await core.start(portableStart(executionId));
    return core;
  };

  afterEach(async () => {
    for (const core of open.splice(0)) {
      core.close();
      await core.runner.stop();
    }
  });

  it('runs a portable start in the runner’s own paths, with secrets by reference only', async () => {
    const core = connect();
    const launch = portableLaunch();
    await expect(
      core.start(withSecret(portableStart('run-paths', launch))),
    ).resolves.toMatchObject({
      execution: {
        executionId: 'run-paths',
        status: 'running',
        runScope: 'worktree',
      },
    });
    const launched = core.runner.launched('run-paths');
    expect(launched?.params).toBeDefined();
    expect(launched?.params).not.toHaveProperty('portableLaunch');
    expect(launched?.params).not.toHaveProperty('secrets');
    expect(launched?.launch).toMatchObject({
      pipeline: launch.definition.snapshot,
      cwd: RUNNER_PATHS.checkout,
      env: { STEP_VALUE: 'from-start' },
      inputs: { greeting: 'hello' },
      secretEnv: { API_TOKEN: SECRET_CANARY },
    });
    expect(core.wireKeys().has('_execution')).toBe(false);
    const wire = core.wireText();
    for (const hidden of [SECRET_CANARY, ...Object.values(RUNNER_PATHS)])
      expect(wire).not.toContain(hidden);
    expect(wire).toContain(SECRET_REF);
  });

  it('serves get, list, cancel and events for its runs, and follows a paused run to its cancel', async () => {
    const core = await running('run-read');
    await core.start(portableStart('run-cancel'));
    await expect(core.get('run-read')).resolves.toMatchObject({
      execution: { executionId: 'run-read', status: 'running' },
    });
    expect(
      (await core.list()).executions
        .map(({ execution }) => execution.executionId)
        .sort(),
    ).toEqual(['run-cancel', 'run-read']);

    const read = await core.events('run-read');
    await core.runner.finish('run-read', 'success');
    await expect(read.ended).resolves.toMatchObject({ outcome: 'completed' });
    expect(read.items).toMatchObject([
      { kind: 'execution', event: 'snapshot' },
      { kind: 'execution', execution: { status: 'success' } },
    ]);

    const cancelled = await core.events('run-cancel');
    await core.runner.finish('run-cancel', 'paused');
    await expect(core.cancel('run-cancel')).resolves.toMatchObject({
      execution: { executionId: 'run-cancel' },
    });
    await expect(cancelled.ended).resolves.toMatchObject({
      outcome: 'completed',
    });
    expect(cancelled.items.at(-1)).toMatchObject({
      kind: 'execution',
      execution: { status: 'cancelled' },
    });
    await expect(core.cancel('missing')).rejects.toMatchObject({
      payload: { code: 'worker.pipeline.executionNotFound' },
    });
  });

  it('runs a start once and redeems its secrets once, however often it is resent', async () => {
    const core = connect();
    const params = withSecret(portableStart('run-replay'));
    const answers = await Promise.all([core.start(params), core.start(params)]);
    answers.push(await core.start(params));
    for (const { execution } of answers)
      expect(execution).toMatchObject({
        executionId: 'run-replay',
        status: 'running',
      });
    await core.runner.finish('run-replay', 'success');
    const settled = { execution: { status: 'success' } };
    await expect(core.start(params)).resolves.toMatchObject(settled);

    const restarted = attach(core.runner);
    await expect(
      restarted.start(portableStart('run-replay')),
    ).resolves.toMatchObject(settled);
    expect((await restarted.list()).executions).toHaveLength(1);
  });

  it('refuses a start with no launch, and a portable start where the worker maps none', async () => {
    const { portableLaunch: _launch, ...bare } = portableStart('run-bare');
    void _launch;
    await expect(connect().start(bare)).rejects.toMatchObject({
      payload: {
        code: 'worker.pipeline.launchUnavailable',
        retry: { kind: 'never' },
      },
    });
    const local = connect({ portable: false });
    await expect(local.start(portableStart('run-local'))).rejects.toMatchObject(
      {
        payload: {
          code: 'worker.pipeline.launchRefused',
          retry: { kind: 'never' },
        },
      },
    );
    expect(local.runner.launched('run-local')).toBeUndefined();
  });

  it('holds a run that needs its owner until one subscribes, and asks for a retry only from a remote owner', async () => {
    const params = withSecret(
      portableStart('run-bound', portableLaunch({ ownerBound: true })),
    );
    const refusal = (retry: object): object => ({
      payload: { code: 'worker.pipeline.ownerUnavailable', retry },
    });
    await expect(connect().start(params)).rejects.toMatchObject(
      refusal({ kind: 'never' }),
    );
    const core = connect({ remoteOwner: { leaseTtlMs: LEASE_TTL_MS } });
    await expect(core.start(params)).rejects.toMatchObject(
      refusal({
        kind: 'same_idempotency_key',
        delayMs: PIPELINE_REMOTE_OWNER_RETRY_DELAY_MS,
      }),
    );
    expect(core.runner.launched('run-bound')).toBeUndefined();

    await core.own(() => ({ status: 'success', outputs: {} }));
    await expect(core.start(params)).resolves.toMatchObject({
      execution: { executionId: 'run-bound', status: 'running' },
    });
    expect(core.runner.launched('run-bound')?.launch.secretEnv).toEqual({
      API_TOKEN: SECRET_CANARY,
    });
  });

  it('resumes events after the last cursor through repeated outages, losing and repeating nothing, to the run’s end', async () => {
    const core = await running('run-resume');
    const first = await core.events('run-resume');
    expect(first.acceptedCursor).toBeNull();
    await core.runner.output('run-resume', 'one');
    expect(first.items).toMatchObject([
      { kind: 'execution', event: 'snapshot' },
      { kind: 'output', text: 'one' },
    ]);
    first.close();
    await settle();
    await core.runner.output('run-resume', 'two');

    const second = await core.events('run-resume', first.cursors.at(-1));
    expect(second.acceptedCursor).toEqual(first.cursors.at(-1));
    await core.runner.output('run-resume', 'three');
    expect(second.items).toMatchObject([{ text: 'two' }, { text: 'three' }]);
    second.close();
    await settle();
    await core.runner.output('run-resume', 'late');
    await core.runner.finish('run-resume', 'failure');

    const third = await core.events('run-resume', second.cursors.at(-1));
    await expect(third.ended).resolves.toMatchObject({ outcome: 'completed' });
    expect(third.items).toMatchObject([
      { kind: 'output', text: 'late' },
      { kind: 'execution', execution: { status: 'failure' } },
    ]);
  });

  it('asks for a fresh read when the journal no longer holds a cursor’s events, and still serves the run', async () => {
    const core = await running('run-old', { journal: { maxEntries: 3 } });
    const first = await core.events('run-old');
    const [{ daemonEpoch }] = first.cursors;
    first.close();
    for (const text of ['a', 'b', 'c', 'd', 'e'])
      await core.runner.output('run-old', text);
    const unjournaled = await running('run-old', { journal: false });

    for (const [worker, cursor] of [
      [core, { daemonEpoch: 'another-incarnation', sequence: 1 }],
      [core, { daemonEpoch, sequence: 1 }],
      [unjournaled, { daemonEpoch, sequence: 1 }],
    ] as const) {
      const stream = await worker.events('run-old', cursor);
      await expect(stream.ended).resolves.toMatchObject(SNAPSHOT_REQUIRED);
      expect(stream.items).toEqual([]);
      const fresh = await worker.events('run-old');
      expect(fresh.items[0]).toMatchObject({
        kind: 'execution',
        event: 'snapshot',
      });
    }
  });

  it('ends a stream on a run left paused once its journal expires', async () => {
    let expire = (): void => undefined;
    const core = await running('run-paused', {
      journal: {
        expireAfter: (next) => {
          expire = next;
          return (): undefined => undefined;
        },
      },
    });
    await core.runner.finish('run-paused', 'paused');
    const stream = await core.events('run-paused');
    expect(stream.items[0]).toMatchObject({ execution: { status: 'paused' } });
    expire();
    await expect(stream.ended).resolves.toMatchObject(SNAPSHOT_REQUIRED);
    const resumed = await core.events('run-paused', stream.cursors[0]);
    await expect(resumed.ended).resolves.toMatchObject(SNAPSHOT_REQUIRED);
  });

  it('replays what a run did before its first stream, and opens a later one with its latest state', async () => {
    const core = await running('run-done');
    await core.runner.output('run-done', 'before any stream');
    await core.runner.update('run-done', { pendingPauseCount: 2 });
    const latest = { status: 'running', pendingPauseCount: 2 };
    const first = await core.events('run-done');
    expect(first.items).toMatchObject([
      { kind: 'output', text: 'before any stream' },
      { kind: 'execution', execution: latest },
      { kind: 'execution', event: 'snapshot', execution: latest },
    ]);
    const later = await core.events('run-done');
    expect(later.items).toMatchObject([
      { kind: 'execution', event: 'snapshot', execution: latest },
    ]);

    await core.start(portableStart('run-over'));
    await core.runner.output('run-over', 'unwatched');
    await core.runner.finish('run-over', 'success');
    for (const items of [
      [
        { kind: 'output', text: 'unwatched' },
        { event: 'execution.completed', execution: { status: 'success' } },
      ],
      [{ event: 'snapshot', execution: { status: 'success' } }],
    ]) {
      const stream = await core.events('run-over');
      await expect(stream.ended).resolves.toMatchObject({
        outcome: 'completed',
      });
      expect(stream.items).toMatchObject(items);
    }
  });

  it('gives a new stream only the notifications no stream received', async () => {
    const core = await running('run-notify');
    const first = await core.events('run-notify');
    await core.runner.notify('run-notify', 'seen');
    expect(first.items.at(-1)).toMatchObject({
      kind: 'notification',
      title: 'seen',
    });
    first.close();
    await settle();
    await core.runner.notify('run-notify', 'unseen');
    const second = await core.events('run-notify');
    expect(second.items).toMatchObject([
      { kind: 'notification', title: 'unseen' },
      { kind: 'execution', event: 'snapshot' },
    ]);
  });
}
