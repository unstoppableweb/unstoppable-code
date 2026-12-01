// CAN-6214 (cloud pipelines CP-21): the web core serves a cloud run's reads,
// live events and cancel from its records, to its owner only. The run
// records are an in-memory store with the run records' semantics; a runner
// this pod holds is a fake with the runner client's shape.
jest.mock('@/lib/prisma', () => ({ prisma: {} }));

import { randomUUID } from 'node:crypto';
import {
  CORE_INSTRUCTION_DEFINITIONS,
  CORE_PIPELINE_CLOUD_RUN_OPERATIONS,
  CORE_PIPELINE_RUN_READ_QUERY_DEFINITIONS,
  CORE_PIPELINE_STEP_LOG_READ_LIMIT_MAX,
  CORE_QUERY_DEFINITIONS,
  WORKER_PIPELINE_INSTRUCTION_DEFINITIONS,
  WORKER_PIPELINE_QUERY_DEFINITIONS,
} from '@canopy/protocol/canopy-core';
import {
  CLOUD_RUN_EVENTS_SLOTS,
  cloudRunEventsEpoch,
  cloudRunReadOperations,
} from '../cloud-run-reads';
import { cancelWebCoreOperation, getWebCoreOperation } from '../operation-get';
import {
  WEB_CORE_STEP_LOG_EVENTS_TAKE_MAX,
  WebCoreEventPayloadSchema,
} from '../run-records';
import {
  AT,
  MINE,
  ME,
  ORG,
  OTHER_ORG,
  OURS,
  Observer,
  fakeRunner,
  harness,
  reported,
  runnerDetail,
  session,
} from './cloud-run-fixtures';
import { outcome } from './outcome';

/** A job child's step log index base (CAN-7046), from when it was recorded. */
function baseOf(
  parent: { readonly record: { readonly createdAt: string } },
  child: { readonly record: { readonly createdAt: string } },
): number {
  return (
    ((Date.parse(child.record.createdAt) -
      Date.parse(parent.record.createdAt)) /
      1000) *
    2 ** 31
  );
}

describe('cloud run reads through the web core (CAN-6214)', () => {
  it('serves every cloud run operation behind the flag, with the grants they need', () => {
    const operations = cloudRunReadOperations(() =>
      Promise.resolve(harness().reads),
    );
    // The start (CAN-6187) and the controls (cloud-run-controls.ts) serve
    // the rest of the group.
    for (const name of Object.keys(operations))
      expect(CORE_PIPELINE_CLOUD_RUN_OPERATIONS).toContain(name);
    expect(
      operations['worker.pipeline.execution.get'].definition.requiredGrants,
    ).toEqual(['worker.pipeline.read']);
    expect(
      operations['worker.pipeline.execution.cancel'].definition.requiredGrants,
    ).toEqual(['worker.pipeline.write']);
    expect(
      operations['core.pipeline.execution.stepLog.read'].definition
        .requiredGrants,
    ).toEqual(['core.pipeline.read']);
  });

  it('reads a run no runner reported yet from its operation and pinned definition', async () => {
    const { store, wire } = harness();
    const run = store.add(MINE);
    const { execution, detail } = await wire.get(ME, {
      executionId: run.record.operationId,
      detail: true,
    });
    WORKER_PIPELINE_QUERY_DEFINITIONS[
      'worker.pipeline.execution.get'
    ].result.parse({ execution, detail });
    expect(execution).toMatchObject({
      executionId: run.record.operationId,
      pipelineId: 'shared:canopy-cloud:1',
      name: 'Nightly',
      status: 'pending',
      runScope: 'global',
      definitionSource: 'shared',
      owner: 'personal',
      workspaceId: null,
      completedAt: null,
    });
    expect(detail?.definition.contentHash).toBe('c'.repeat(64));
    expect(
      detail?.jobs.map(({ jobId, kind, status, needs }) => ({
        jobId,
        kind,
        status,
        needs,
      })),
    ).toEqual([
      { jobId: 'build', kind: 'single', status: 'pending', needs: [] },
      { jobId: 'test', kind: 'matrix', status: 'pending', needs: ['build'] },
    ]);
  });

  it("reports the runner's newest report while the run is live, and its operation once it ended", async () => {
    const { store, wire } = harness();
    const run = store.add(MINE, { status: 'running' });
    const id = run.record.operationId;
    store.append(id, 'execution', {
      item: { kind: 'execution', event: 'started', execution: reported(run) },
    });
    const paused = reported(run, {
      status: 'paused',
      pendingPauseCount: 1,
      statusReasonKinds: ['input_required'],
    });
    store.append(id, 'detail', {
      view: { execution: paused, detail: runnerDetail() },
    });
    const report = store.store(id, 'report', null, null, '# Done\n');
    expect(report).toBeTruthy();
    const live = await wire.get(ME, { executionId: id, detail: true });
    expect(live.execution).toMatchObject({
      status: 'paused',
      pendingPauseCount: 1,
      statusReasonKinds: ['input_required'],
    });
    expect(live.detail?.pendingPauses.map((pause) => pause.id)).toEqual([
      'pause-1',
    ]);
    // The pin is the run's, and a stored report is listed beside the runner's.
    expect(live.detail?.definition.contentHash).toBe('c'.repeat(64));
    expect(live.detail?.artifacts).toEqual(
      expect.arrayContaining([
        { kind: 'report_json', jobId: 'build', stepId: 'ask' },
        { kind: 'report', jobId: null, stepId: null },
      ]),
    );
    await store.finish(id, 'failed', 'The runner was lost.');
    const ended = await wire.get(ME, { executionId: id, detail: true });
    expect(ended.execution).toMatchObject({
      status: 'failure',
      pendingPauseCount: 0,
      error: 'The runner was lost.',
    });
    expect(ended.execution.statusReasonKinds).toBeUndefined();
    expect(ended.execution.completedAt).not.toBeNull();
    expect(ended.detail?.pendingPauses).toEqual([]);
    expect(ended.detail?.revision).not.toBe(live.detail?.revision);
  });

  // CAN-6868: a run's child workflow reads as a run of its own, under its parent.
  it('reads a child workflow’s run as its own workflow and place, naming the run that started it', async () => {
    const { store, wire, reads } = harness();
    const run = store.add(MINE, { status: 'running' });
    const parentId = run.record.operationId;
    const child = store.add(MINE, {
      status: 'running',
      child: {
        parentOperationId: parentId,
        startParams: {
          child: {
            parentExecutionId: parentId,
            rootExecutionId: parentId,
            placement: 'parent_host',
          },
          pipelineId: 'code-review-multi-provider.yaml',
          runScope: 'worktree',
          location: { projectId: 'project-1', worktreeId: 'tree-1' },
        },
      },
    });
    const id = child.record.operationId;
    // Before the runner's report reaches its log, the child reads from its start.
    const started = await wire.get(ME, { executionId: id });
    expect(started.execution).toMatchObject({
      executionId: id,
      pipelineId: 'code-review-multi-provider.yaml',
      name: 'code-review-multi-provider.yaml',
      runScope: 'worktree',
      workspaceId: 'project-1',
      worktreeId: 'tree-1',
      parentExecutionId: parentId,
    });
    store.append(id, 'execution', {
      item: {
        kind: 'execution',
        event: 'execution.updated',
        execution: {
          ...reported(child),
          name: 'Code Review (Multi-Provider)',
          status: 'running',
        },
      },
    });
    const live = await wire.get(ME, { executionId: id });
    expect(live.execution).toMatchObject({
      name: 'Code Review (Multi-Provider)',
      status: 'running',
      parentExecutionId: parentId,
    });
    // The run itself still names no parent.
    expect(
      (await wire.get(ME, { executionId: parentId })).execution
        .parentExecutionId,
    ).toBeNull();
    // Listed under its workflow too.
    expect(
      (
        await wire.list(ME, { pipelineId: 'code-review-multi-provider.yaml' })
      ).executions.map((view) => view.execution.executionId),
    ).toEqual([id]);
    // It has no runner of its own to stop: it ends with the run that started it.
    expect(
      await outcome(reads.cancel(ME, { operationId: id, idempotencyKey: 'k' })),
    ).toMatchObject({
      ok: false,
      error: { kind: 'failed_precondition', retry: { kind: 'never' } },
    });
    expect(store.runs.get(id)?.record.cancellation ?? null).toBeNull();
  });

  it('answers from a runner this pod holds, and from the records when it is slow or failing', async () => {
    const { store, runners, wire } = harness();
    const run = store.add(MINE, {
      status: 'running',
      dispatched: true,
    });
    const id = run.record.operationId;
    const asked: boolean[] = [];
    runners.set(
      id,
      fakeRunner((_executionId, detail) => {
        asked.push(detail);
        return {
          execution: reported(run, { status: 'paused', pendingPauseCount: 1 }),
          ...(detail ? { detail: runnerDetail() } : {}),
        };
      }),
    );
    const live = await wire.get(ME, { executionId: id, detail: true });
    expect(asked).toEqual([true]);
    expect(live.execution.status).toBe('paused');
    expect(live.detail?.jobs[0]?.variants[0]?.steps[0]?.stepId).toBe('ask');
    runners.set(
      id,
      fakeRunner(() => Promise.reject(new Error('detached'))),
    );
    const recorded = await wire.get(ME, { executionId: id });
    expect(recorded.execution.status).toBe('running');
  });

  it('lists only runs the caller may read, newest first, a page at a time', async () => {
    const { store, wire } = harness();
    const personal = store.add(MINE);
    const organization = store.add(OURS, {
      status: 'running',
      definitionId: 'shared:canopy-cloud:2',
    });
    store.add({ kind: 'organization', id: OTHER_ORG });
    store.add({ kind: 'principal', id: 'user:u-2' });
    const listed = await wire.list(ME, {});
    WORKER_PIPELINE_QUERY_DEFINITIONS[
      'worker.pipeline.execution.list'
    ].result.parse(listed);
    expect(
      listed.executions.map(({ execution }) => execution.executionId),
    ).toEqual([organization.record.operationId, personal.record.operationId]);
    const first = await wire.list(ME, { limit: 1 });
    expect(first.executions).toHaveLength(1);
    expect(first.nextCursor).not.toBeNull();
    const second = await wire.list(ME, {
      limit: 1,
      cursor: first.nextCursor ?? undefined,
    });
    expect(second.executions[0]?.execution.executionId).toBe(
      personal.record.operationId,
    );
    expect(second.nextCursor).toBeNull();
    expect(
      (await wire.list(ME, { owner: `org:${ORG}` })).executions,
    ).toHaveLength(1);
    expect(
      (await wire.list(ME, { owner: `org:${OTHER_ORG}` })).executions,
    ).toHaveLength(0);
    expect(
      (await wire.list(ME, { pipelineId: 'shared:canopy-cloud:2' })).executions,
    ).toHaveLength(1);
    // A live run's status is its runner's.
    store.append(personal.record.operationId, 'execution', {
      item: {
        kind: 'execution',
        event: 'started',
        execution: reported(personal),
      },
    });
    expect(
      (await wire.list(ME, { statuses: ['running'] })).executions.map(
        ({ execution }) => execution.executionId,
      ),
    ).toEqual([organization.record.operationId, personal.record.operationId]);
    expect((await wire.list(ME, { statuses: ['pending'] })).executions).toEqual(
      [],
    );
    // Cloud runs run on the cloud target.
    expect(
      (await wire.list(ME, { scope: { targetId: 'cloud_sandbox_worker' } }))
        .executions,
    ).toHaveLength(2);
    expect(
      (await wire.list(ME, { scope: { workspaceId: 'ws-1' } })).executions,
    ).toEqual([]);
    expect(
      (await wire.list(ME, { runScopes: ['worktree'] })).executions,
    ).toEqual([]);
    // A run in a project or worktree (CAN-6672) is listed for its place,
    // and reads as a run of that project and worktree.
    const PROJECT = '00000000-0000-4000-8000-0000000000a1';
    const WORKTREE = '00000000-0000-4000-8000-0000000000b1';
    const inWorktree = store.add(MINE, {
      location: { kind: 'worktree', projectId: PROJECT, worktreeId: WORKTREE },
    });
    const inFolder = store.add(MINE, {
      location: { kind: 'cowork', projectId: PROJECT },
    });
    const ids = async (
      params: Parameters<typeof wire.list>[1],
    ): Promise<string[]> =>
      (await wire.list(ME, params)).executions.map(
        ({ execution }) => execution.executionId,
      );
    expect(await ids({ runScopes: ['worktree'] })).toEqual([
      inWorktree.record.operationId,
    ]);
    expect(
      await ids({ scope: { workspaceId: PROJECT.toUpperCase() } }),
    ).toEqual([inFolder.record.operationId, inWorktree.record.operationId]);
    expect(
      await ids({ scope: { workspaceId: PROJECT, worktreeId: WORKTREE } }),
    ).toEqual([inWorktree.record.operationId]);
    expect(await ids({ runScopes: ['global'] })).toEqual([
      organization.record.operationId,
      personal.record.operationId,
    ]);
    const shown = await wire.get(ME, {
      executionId: inWorktree.record.operationId,
    });
    expect(shown.execution).toMatchObject({
      runScope: 'worktree',
      workspaceId: PROJECT,
      worktreeId: WORKTREE,
    });
    expect(
      await outcome(
        wire.list(ME, { scope: { targetId: 'in_process_worker' } }),
      ),
    ).toMatchObject({
      ok: false,
      error: {
        kind: 'capability_unavailable',
        code: 'worker.pipeline.targetUnavailable',
      },
    });
    expect(await outcome(wire.list(ME, { cursor: 'nope' }))).toMatchObject({
      ok: false,
      error: { code: 'worker.pipeline.invalidCursor' },
    });
  });

  it("never serves another person's run or one of an organization the caller left, and nothing with the flag off", async () => {
    const state = harness();
    const { store, reads, wire } = state;
    const theirs = store.add({ kind: 'principal', id: 'user:u-2' });
    const ours = store.add(OURS);
    const notFound = {
      ok: false,
      error: { kind: 'not_found', code: 'worker.pipeline.executionNotFound' },
    };
    expect(
      await outcome(wire.get(ME, { executionId: theirs.record.operationId })),
    ).toMatchObject(notFound);
    expect(
      await outcome(
        wire.get(session(1), { executionId: ours.record.operationId }),
      ),
    ).toMatchObject(notFound);
    expect(
      await outcome(
        reads.openEvents(ME, { executionId: theirs.record.operationId }),
      ),
    ).toMatchObject(notFound);
    expect(
      await reads.cancel(ME, {
        operationId: theirs.record.operationId,
        idempotencyKey: 'k',
      }),
    ).toBeNull();
    state.enabled = false;
    expect(
      await outcome(wire.get(ME, { executionId: ours.record.operationId })),
    ).toMatchObject({ ok: false, error: { kind: 'capability_unavailable' } });
    expect(await outcome(wire.list(ME, {}))).toMatchObject({
      ok: false,
      error: { kind: 'capability_unavailable' },
    });
    expect(await reads.operation(ME, ours.record.operationId)).toBeNull();
  });

  it("reads a step's full log by position, past the events stream's bounds", async () => {
    const { store, wire } = harness();
    const run = store.add(MINE, { status: 'running' });
    const id = run.record.operationId;
    store.output(id, 'build', 'compile', ['one', 'two', 'three']);
    // A line carrying a secret value was never stored.
    store.append(id, 'redaction.rejected', { kind: 'output' });
    store.output(id, 'build', 'compile', ['four', 'five']);
    const read = (fromIndex: number, limit: number) =>
      wire.stepLog(ME, {
        executionId: id,
        jobId: 'build',
        stepId: 'compile',
        fromIndex,
        limit,
      });
    const first = await read(0, 2);
    CORE_PIPELINE_RUN_READ_QUERY_DEFINITIONS[
      'core.pipeline.execution.stepLog.read'
    ].result.parse(first);
    expect(first.entries.map(({ index, text }) => [index, text])).toEqual([
      [0, 'one'],
      [1, 'two'],
    ]);
    expect(first).toMatchObject({ nextIndex: 2, complete: false });
    const rest = await read(first.nextIndex, 10);
    expect(rest.entries.map(({ text }) => text)).toEqual([
      'three',
      'four',
      'five',
    ]);
    // Still running: more may come.
    expect(rest).toMatchObject({ nextIndex: 5, complete: false });
    await store.finish(id, 'completed');
    expect(await read(5, 10)).toEqual({
      entries: [],
      nextIndex: 5,
      complete: true,
    });
    expect(
      await outcome(
        wire.stepLog(session(2), {
          executionId: id,
          jobId: 'build',
          stepId: 'compile',
        }),
      ),
    ).toMatchObject({
      ok: false,
      error: { code: 'core.pipeline.executionNotFound' },
    });
  });

  // CAN-7046: a read-only job's variant that ran as a `job` child of its
  // run (CAN-6892) keeps its steps' output in the child's log, under the
  // variant's job id in its parent's workflow.
  it("reads a read-only job variant's step log from its parent's variant job and from its own run", async () => {
    const { store, wire } = harness();
    const parent = store.add(MINE, { status: 'running' });
    const parentId = parent.record.operationId;
    const jobChild = (
      kind: 'job' | 'pipeline',
      status: 'running' | 'completed' = 'completed',
    ): ReturnType<typeof store.add> =>
      store.add(MINE, {
        status,
        child: {
          parentOperationId: parentId,
          startParams: {
            version: 1,
            child: {
              parentExecutionId: parentId,
              rootExecutionId: parentId,
              hostExecutionId: parentId,
              placement: 'own_sandbox',
              kind,
            },
            ...(kind === 'job'
              ? {
                  isolatedJob: {
                    prefix: 'web-core-runs/d/1/isolated-jobs/v/',
                    commit: 'a'.repeat(40),
                    request: { sha256: 'b'.repeat(64), byteSize: 1 },
                    logicalJobId: 'shard',
                  },
                }
              : {}),
          },
        },
      });
    // A child workflow of another kind with the same ids is not a variant.
    const other = jobChild('pipeline');
    store.output(other.record.operationId, '__matrix__shard__0', 'probe', [
      'not the variant',
    ]);
    // A shard that ran in the parent's sandbox keeps its own log there.
    store.output(parentId, '__matrix__shard__1', 'probe', ['shard b\n']);
    const read = (
      executionId: string,
      jobId: string,
      fromIndex?: number,
      limit?: number,
    ) =>
      wire.stepLog(ME, {
        executionId,
        jobId,
        stepId: 'probe',
        ...(fromIndex === undefined ? {} : { fromIndex }),
        ...(limit === undefined ? {} : { limit }),
      });

    const withdrawn = jobChild('job', 'running');
    store.output(withdrawn.record.operationId, '__matrix__shard__0', 'probe', [
      'one',
      'two',
    ]);
    const before = await read(parentId, '__matrix__shard__0');
    CORE_PIPELINE_RUN_READ_QUERY_DEFINITIONS[
      'core.pipeline.execution.stepLog.read'
    ].result.parse(before);
    const withdrawnBase = baseOf(parent, withdrawn);
    expect(before).toMatchObject({
      entries: [
        { index: withdrawnBase, text: 'one' },
        { index: withdrawnBase + 1, text: 'two' },
      ],
      nextIndex: withdrawnBase + 2,
    });
    // Sent again after a withdrawal, the variant runs in a newer child,
    // whose indexes start at a base of its own, from when it was recorded:
    // its newest attempt is the one shown, and a reader paging on reads it
    // from its first line.
    const variant = jobChild('job');
    const variantId = variant.record.operationId;
    const base = baseOf(parent, variant);
    expect(base).toBeGreaterThan(withdrawnBase);
    store.output(variantId, '__matrix__shard__0', 'probe', ['shard a\n']);
    store.output(withdrawn.record.operationId, '__matrix__shard__0', 'probe', [
      'cancelled',
    ]);
    expect(
      await read(parentId, '__matrix__shard__0', before.nextIndex),
    ).toEqual({
      entries: [expect.objectContaining({ index: base, text: 'shard a\n' })],
      nextIndex: base + 1,
      // The parent still runs, so it may send the variant again.
      complete: false,
    });
    // The older attempt's log stays on its own run.
    expect(
      (await read(withdrawn.record.operationId, 'shard')).entries.map(
        ({ text }) => text,
      ),
    ).toEqual(['one', 'two', 'cancelled']);
    await store.finish(withdrawn.record.operationId, 'cancelled');
    await store.finish(parentId, 'completed');
    // Once the parent and the attempt shown ended, the log is whole.
    expect(await read(parentId, '__matrix__shard__0', base + 1)).toEqual({
      entries: [],
      nextIndex: base + 1,
      complete: true,
    });
    // Its own run names the variant's job by its parent's logical id.
    const own = await read(variantId, 'shard');
    expect(own).toMatchObject({
      entries: [{ index: 0, text: 'shard a\n' }],
      complete: true,
    });
    expect(await read(variantId, '__matrix__shard__0')).toEqual(own);
    expect(await read(parentId, '__matrix__shard__1')).toMatchObject({
      entries: [{ index: 0, text: 'shard b\n' }],
      complete: true,
    });
    // Nothing is read for a job no variant ran.
    expect(await read(parentId, 'build')).toEqual({
      entries: [],
      nextIndex: 0,
      complete: true,
    });
    // Another person reads neither run.
    expect(
      await outcome(
        wire.stepLog(session(2), {
          executionId: parentId,
          jobId: '__matrix__shard__0',
          stepId: 'probe',
        }),
      ),
    ).toMatchObject({
      ok: false,
      error: { code: 'core.pipeline.executionNotFound' },
    });
  });

  it("reads each variant's step log while its sibling variants still run", async () => {
    const { store, wire } = harness();
    const parent = store.add(MINE, { status: 'running' });
    const parentId = parent.record.operationId;
    const variantChild = () =>
      store.add(MINE, {
        status: 'running',
        child: {
          parentOperationId: parentId,
          startParams: {
            version: 1,
            child: {
              parentExecutionId: parentId,
              rootExecutionId: parentId,
              hostExecutionId: parentId,
              placement: 'own_sandbox',
              kind: 'job',
            },
            isolatedJob: {
              prefix: 'web-core-runs/d/1/isolated-jobs/v/',
              commit: 'a'.repeat(40),
              request: { sha256: 'b'.repeat(64), byteSize: 1 },
              logicalJobId: 'shard',
            },
          },
        },
      });
    const read = (jobId: string) =>
      wire.stepLog(ME, { executionId: parentId, jobId, stepId: 'probe' });
    const first = variantChild();
    const second = variantChild();
    store.output(first.record.operationId, '__matrix__shard__0', 'probe', [
      'shard a',
    ]);
    store.output(second.record.operationId, '__matrix__shard__1', 'probe', [
      'shard b',
    ]);
    const secondBase = baseOf(parent, second);
    expect(await read('__matrix__shard__1')).toEqual({
      entries: [
        expect.objectContaining({ index: secondBase, text: 'shard b' }),
      ],
      nextIndex: secondBase + 1,
      complete: false,
    });
    const firstBase = baseOf(parent, first);
    expect(await read('__matrix__shard__0')).toEqual({
      entries: [expect.objectContaining({ index: firstBase, text: 'shard a' })],
      nextIndex: firstBase + 1,
      complete: false,
    });
    // A variant child that hasn't written yet keeps the log open after its
    // parent ended.
    const third = variantChild();
    await store.finish(first.record.operationId, 'completed');
    await store.finish(second.record.operationId, 'completed');
    await store.finish(parentId, 'completed');
    expect(await read('__matrix__shard__2')).toEqual({
      entries: [],
      nextIndex: 0,
      complete: false,
    });
    await store.finish(third.record.operationId, 'completed');
    expect(await read('__matrix__shard__2')).toEqual({
      entries: [],
      nextIndex: 0,
      complete: true,
    });
  });

  it('downloads a stored report by offset', async () => {
    const { store, wire } = harness();
    const run = store.add(MINE, { status: 'completed' });
    const id = run.record.operationId;
    store.store(id, 'report', null, null, 'hello world');
    const read = await wire.artifact(ME, {
      executionId: id,
      artifact: { kind: 'report', jobId: null, stepId: null },
      offset: 6,
      length: 3,
    });
    CORE_PIPELINE_RUN_READ_QUERY_DEFINITIONS[
      'core.pipeline.execution.artifact.read'
    ].result.parse(read);
    expect(Buffer.from(read.data, 'base64').toString('utf8')).toBe('wor');
    expect(read).toMatchObject({
      contentType: 'text/markdown',
      sizeBytes: 11,
      offset: 6,
      eof: false,
    });
    const rest = await wire.artifact(ME, {
      executionId: id,
      artifact: { kind: 'report', jobId: null, stepId: null },
      offset: 9,
    });
    expect(Buffer.from(rest.data, 'base64').toString('utf8')).toBe('ld');
    expect(rest.eof).toBe(true);
    expect(
      await outcome(
        wire.artifact(ME, {
          executionId: id,
          artifact: { kind: 'report_json', jobId: 'build', stepId: 'ask' },
        }),
      ),
    ).toMatchObject({
      ok: false,
      error: { code: 'core.pipeline.artifactNotFound' },
    });
  });

  it('streams a run live to two clients, and either one cancels it for both', async () => {
    const { store, reads, released } = harness();
    const alice = session(1, [ORG]);
    const bob = session(2, [ORG]);
    const run = store.add(OURS);
    const id = run.record.operationId;
    const first = await Observer.open(reads, alice, id);
    const second = await Observer.open(reads, bob, id);
    await first.until(1);
    await second.until(1);
    for (const observer of [first, second])
      expect(observer.items()[0]).toMatchObject({
        kind: 'execution',
        event: 'snapshot',
        execution: { executionId: id, status: 'pending' },
      });
    store.output(id, 'build', 'compile', ['hello']);
    store.append(id, 'notification', {
      item: {
        kind: 'notification',
        stepId: 'compile',
        title: 'Hi',
        body: 'there',
      },
    });
    await first.until(3);
    await second.until(3);
    for (const observer of [first, second]) {
      expect(observer.items().slice(1)).toEqual([
        {
          kind: 'output',
          jobId: 'build',
          stepId: 'compile',
          stream: 'stdout',
          text: 'hello',
          truncated: false,
        },
        { kind: 'notification', stepId: 'compile', title: 'Hi', body: 'there' },
      ]);
      // Recorded events are sent at their log position.
      expect(observer.cursors().slice(1)).toEqual([
        {
          daemonEpoch: cloudRunEventsEpoch(id),
          sequence: CLOUD_RUN_EVENTS_SLOTS,
        },
        {
          daemonEpoch: cloudRunEventsEpoch(id),
          sequence: 2 * CLOUD_RUN_EVENTS_SLOTS,
        },
      ]);
    }
    // Bob cancels through core.operation.cancel: no runner took the run yet.
    const cancelled = await cancelWebCoreOperation(
      bob,
      { operationId: id, reason: 'Not needed' },
      {
        readRecord: () => Promise.resolve(null),
        git: { resolveTarget: jest.fn(), read: jest.fn(), cancel: jest.fn() },
        combine: { findCombine: () => Promise.resolve(null) } as never,
        cancelRun: async (who, params) => {
          const answer = await reads.cancel(who, {
            operationId: params.operationId,
            idempotencyKey: 'bob',
            reason: params.reason,
          });
          return (
            answer && { operation: answer.run.record, outcome: answer.outcome }
          );
        },
      },
    );
    CORE_INSTRUCTION_DEFINITIONS['core.operation.cancel'].result.parse(
      cancelled,
    );
    expect(cancelled.outcome).toBe('cancelled');
    expect(cancelled.operation.cancellation).toMatchObject({
      requestedBy: bob.principalId,
      reason: 'Not needed',
    });
    expect(released).toEqual([id]);
    await first.done;
    await second.done;
    for (const observer of [first, second]) {
      expect(observer.items().at(-1)).toMatchObject({
        kind: 'execution',
        execution: { status: 'cancelled' },
      });
      expect(observer.ended()).toEqual({
        kind: 'end',
        outcome: 'completed',
        error: null,
      });
    }
    // Alice reads the cancelled run through core.operation.get.
    const read = await getWebCoreOperation(
      alice,
      { operationId: id },
      {
        readRecord: () => Promise.resolve(null),
        readWorktree: jest.fn(),
        readRepository: jest.fn(),
        readCombine: () => Promise.resolve(null),
        git: { resolveTarget: jest.fn(), read: jest.fn(), cancel: jest.fn() },
        readRun: (who, operationId) => reads.operation(who, operationId),
      },
    );
    CORE_QUERY_DEFINITIONS['core.operation.get'].result.parse(read);
    expect(read.operation).toMatchObject({
      operationId: id,
      kind: 'core.pipeline.run',
      status: 'cancelled',
    });
  });

  it('ends an organization run’s stream once the caller leaves the organization', async () => {
    const { store, reads, removed } = harness();
    const run = store.add(OURS, { status: 'running' });
    const id = run.record.operationId;
    const observer = await Observer.open(reads, ME, id);
    await observer.until(1);
    removed.add(`1:${ORG}`);
    store.output(id, 'build', 'compile', ['secret plan']);
    await observer.done;
    expect(observer.items().map((item) => item.kind)).toEqual(['execution']);
    expect(observer.ended()).toMatchObject({
      kind: 'end',
      outcome: 'error',
      error: { code: 'worker.pipeline.executionNotFound' },
    });
  });

  it('cancels on the runner that holds the run, or leaves the request for whoever holds it', async () => {
    const { store, reads, runners, released, wire } = harness();
    const held = store.add(MINE, {
      status: 'running',
      dispatched: true,
    });
    const runner = fakeRunner(() => ({ execution: reported(held) }));
    runners.set(held.record.operationId, runner);
    const operations = cloudRunReadOperations(
      () => Promise.resolve(reads),
      (_session, _key, _params, run) => run(),
    );
    const answer = await operations['worker.pipeline.execution.cancel'].handle({
      session: ME,
      params: {
        executionId: held.record.operationId,
        _meta: { idempotencyKey: 'cancel-1' },
      },
    });
    const { execution } =
      WORKER_PIPELINE_INSTRUCTION_DEFINITIONS[
        'worker.pipeline.execution.cancel'
      ].result.parse(answer);
    expect(execution.status).toBe('cancelled');
    expect(runner.cancels).toEqual(['cancel:cancel-1']);
    expect(store.runs.get(held.record.operationId)?.record.status).toBe(
      'cancelled',
    );
    expect(released).toEqual([held.record.operationId]);

    // Dispatched, but its runner is on no pod here: the request waits.
    const away = store.add(MINE, {
      status: 'running',
      dispatched: true,
    });
    const requested = await reads.cancel(ME, {
      operationId: away.record.operationId,
      idempotencyKey: 'cancel-2',
    });
    expect(requested?.outcome).toBe('requested');
    expect(requested?.run.record.status).toBe('running');
    const asked = requested?.run.record.cancellation;
    expect(asked?.requestedBy).toBe(ME.principalId);
    const again = await reads.cancel(ME, {
      operationId: away.record.operationId,
      idempotencyKey: 'cancel-3',
    });
    expect(again?.run.record.cancellation).toEqual(asked);
    expect(released).toEqual([held.record.operationId]);
    // A runner still stopping keeps the run until it reports it ended.
    const stopping = store.add(MINE, {
      status: 'running',
      dispatched: true,
    });
    const slow = fakeRunner(() => ({ execution: reported(stopping) }));
    slow.cancelled = 'running';
    runners.set(stopping.record.operationId, slow);
    expect(
      (
        await reads.cancel(ME, {
          operationId: stopping.record.operationId,
          idempotencyKey: 'cancel-4',
        })
      )?.outcome,
    ).toBe('requested');
    // An ended run answers as it is, and frees its slot again in case the
    // cancel that ended it lost its release; a stale revision is refused.
    expect(
      (
        await reads.cancel(ME, {
          operationId: held.record.operationId,
          idempotencyKey: 'cancel-5',
        })
      )?.outcome,
    ).toBe('already-terminal');
    expect(released).toEqual([
      held.record.operationId,
      held.record.operationId,
    ]);
    expect(
      await outcome(
        reads.cancel(ME, {
          operationId: away.record.operationId,
          idempotencyKey: 'cancel-6',
          expectedRevision: 1,
        }),
      ),
    ).toMatchObject({
      ok: false,
      error: { kind: 'conflict', code: 'core.operation.revisionConflict' },
    });
    // A runner that answers the run had already failed keeps its error.
    const failing = store.add(MINE, { status: 'running', dispatched: true });
    const failed = fakeRunner(() => ({
      execution: reported(failing, { error: 'Step build failed.' }),
    }));
    failed.cancelled = 'failure';
    runners.set(failing.record.operationId, failed);
    expect(
      (
        await reads.cancel(ME, {
          operationId: failing.record.operationId,
          idempotencyKey: 'cancel-failed',
        })
      )?.outcome,
    ).toBe('already-terminal');
    runners.delete(failing.record.operationId);
    expect(
      (await wire.get(ME, { executionId: failing.record.operationId }))
        .execution,
    ).toMatchObject({ status: 'failure', error: 'Step build failed.' });
  });

  it("cancels any person's run for an administrator through the same cancel, recording who asked (CAN-6377)", async () => {
    const h = harness();
    const { store, reads, runners, released } = h;
    const theirs = store.add(
      { kind: 'principal', id: 'user:someone-else' },
      { status: 'running', dispatched: true },
    );
    const runner = fakeRunner(() => ({ execution: reported(theirs) }));
    runners.set(theirs.record.operationId, runner);
    // The owner's cancel can't reach another person's run.
    expect(
      await reads.cancel(ME, {
        operationId: theirs.record.operationId,
        idempotencyKey: 'not-mine',
      }),
    ).toBeNull();
    // The rollout flag hides runs from people, never from administrators.
    h.enabled = false;
    const cancelled = await reads.adminCancel({
      operationId: theirs.record.operationId,
      idempotencyKey: 'admin-1',
      requestedBy: 'user:admin-1',
      reason: 'Support: stuck run.',
    });
    expect(cancelled?.outcome).toBe('cancelled');
    expect(runner.cancels).toEqual(['cancel:admin-1']);
    expect(cancelled?.run.record.cancellation).toMatchObject({
      requestedBy: 'user:admin-1',
      reason: 'Support: stuck run.',
    });
    expect(released).toEqual([theirs.record.operationId]);
    // A run nothing was dispatched for ends at once and frees its slot.
    const queued = store.add(OURS);
    expect(
      (
        await reads.adminCancel({
          operationId: queued.record.operationId,
          idempotencyKey: 'admin-2',
          requestedBy: 'user:admin-1',
          reason: 'Support: stuck run.',
        })
      )?.outcome,
    ).toBe('cancelled');
    expect(store.runs.get(queued.record.operationId)?.record.status).toBe(
      'cancelled',
    );
    // An unknown id is no run.
    expect(
      await reads.adminCancel({
        operationId: randomUUID(),
        idempotencyKey: 'admin-3',
        requestedBy: 'user:admin-1',
        reason: 'Support: stuck run.',
      }),
    ).toBeNull();
  });

  // CAN-6868 part 3b: a delegated child its parent ended without
  // withdrawing is cancelled through the same cancel, as its parent's ask.
  it('cancels a delegated child for the run that started it, and no other run', async () => {
    const { store, reads, runners } = harness();
    const run = store.add(MINE, { status: 'running' });
    const parentId = run.record.operationId;
    const delegated = (placement: 'own_sandbox' | 'parent_host') =>
      store.add(MINE, {
        status: 'running',
        dispatched: true,
        child: {
          parentOperationId: parentId,
          startParams: {
            child: {
              parentExecutionId: parentId,
              rootExecutionId: parentId,
              hostExecutionId: parentId,
              placement,
            },
            pipelineId: 'child.yaml',
            runScope: 'global',
          },
        },
      });
    const child = delegated('own_sandbox');
    const id = child.record.operationId;
    const runner = fakeRunner(() => ({ execution: reported(child) }));
    runners.set(id, runner);
    // Another run can't cancel it, nor is a child in its parent's host one.
    expect(
      await reads.cancelDelegated({
        operationId: id,
        parentExecutionId: randomUUID(),
      }),
    ).toBeNull();
    expect(
      await reads.cancelDelegated({
        operationId: delegated('parent_host').record.operationId,
        parentExecutionId: parentId,
      }),
    ).toBeNull();
    // Nor a run whose host didn't raise it.
    expect(
      await reads.cancelDelegated({
        operationId: id,
        parentExecutionId: parentId,
        hostExecutionId: randomUUID(),
      }),
    ).toBeNull();
    const cancelled = await reads.cancelDelegated({
      operationId: id,
      parentExecutionId: parentId,
    });
    expect(runner.cancels).toEqual([`cancel:parent-ended:${id}`]);
    expect(cancelled?.run.record.cancellation).toMatchObject({
      requestedBy: parentId,
    });
  });

  it('refuses a replayed cancel key once the caller left the run’s organization', async () => {
    const { store, reads } = harness();
    const run = store.add(OURS);
    const stored = new Map<string, unknown>();
    const operations = cloudRunReadOperations(
      () => Promise.resolve(reads),
      // A keyed store that replays an answered key without running it.
      async (_session, key, _params, effect) => {
        if (stored.has(key))
          return stored.get(key) as Awaited<ReturnType<typeof effect>>;
        const answer = await effect();
        stored.set(key, answer);
        return answer;
      },
    );
    const cancel = (who = ME) =>
      operations['worker.pipeline.execution.cancel'].handle({
        session: who,
        params: {
          executionId: run.record.operationId,
          _meta: { idempotencyKey: 'cancel-once' },
        },
      });
    await cancel();
    // A later request carries the caller's memberships as they are now.
    expect(await outcome(cancel(session(1)))).toMatchObject({
      ok: false,
      error: { kind: 'not_found', code: 'worker.pipeline.executionNotFound' },
    });
  });

  it('finds no cloud run to cancel with the flag off, so an unknown id is not found', async () => {
    const state = harness();
    const run = state.store.add(MINE);
    state.enabled = false;
    expect(
      await state.reads.cancel(ME, {
        operationId: run.record.operationId,
        idempotencyKey: 'k',
      }),
    ).toBeNull();
    expect(
      await outcome(
        cancelWebCoreOperation(
          ME,
          { operationId: randomUUID(), reason: 'Stop' },
          {
            readRecord: () => Promise.resolve(null),
            git: {
              resolveTarget: jest.fn(),
              read: jest.fn(),
              cancel: jest.fn(),
            },
            combine: { findCombine: () => Promise.resolve(null) } as never,
            cancelRun: async (who, params) => {
              const answer = await state.reads.cancel(who, {
                operationId: params.operationId,
                idempotencyKey: 'k',
              });
              return (
                answer && {
                  operation: answer.run.record,
                  outcome: answer.outcome,
                }
              );
            },
          },
        ),
      ),
    ).toMatchObject({
      ok: false,
      error: { code: 'core.operation.notFound' },
    });
    expect(state.store.runs.get(run.record.operationId)?.record.status).toBe(
      'queued',
    );
  });

  it('pages a step log past the largest read, and reads one past it from the records', async () => {
    const { store, wire } = harness();
    const run = store.add(MINE, { status: 'running' });
    const id = run.record.operationId;
    const lines = Array.from(
      { length: CORE_PIPELINE_STEP_LOG_READ_LIMIT_MAX + 1 },
      (_, index) => `line ${String(index)}`,
    );
    store.output(id, 'build', 'compile', lines);
    await store.finish(id, 'completed');
    const read = (fromIndex: number) =>
      wire.stepLog(ME, {
        executionId: id,
        jobId: 'build',
        stepId: 'compile',
        fromIndex,
        limit: CORE_PIPELINE_STEP_LOG_READ_LIMIT_MAX,
      });
    const first = await read(0);
    expect(first.entries).toHaveLength(CORE_PIPELINE_STEP_LOG_READ_LIMIT_MAX);
    expect(first.complete).toBe(false);
    const rest = await read(first.nextIndex);
    expect(rest.entries.map(({ text }) => text)).toEqual([
      `line ${String(CORE_PIPELINE_STEP_LOG_READ_LIMIT_MAX)}`,
    ]);
    expect(rest.complete).toBe(true);
    // The run records take one more line than the largest read returns.
    expect(WEB_CORE_STEP_LOG_EVENTS_TAKE_MAX).toBeGreaterThan(
      CORE_PIPELINE_STEP_LOG_READ_LIMIT_MAX,
    );
  });

  it('refuses a cancel at a revision the run moved past, even while it is being cancelled', async () => {
    const { store, reads } = harness();
    const run = store.add(MINE);
    const id = run.record.operationId;
    const original = store.cancelUndispatched.bind(store);
    // Something else changes the run between the caller's read and the cancel.
    jest
      .spyOn(store, 'cancelUndispatched')
      .mockImplementationOnce(async (input) => {
        const current = store.runs.get(id);
        if (!current) throw new Error('No run.');
        await store.update({
          operationId: id,
          expectedRevision: current.record.revision,
          status: 'queued',
          statusReason: 'admission_limit',
        });
        return original(input);
      });
    expect(
      await outcome(
        reads.cancel(ME, {
          operationId: id,
          idempotencyKey: 'k',
          expectedRevision: run.record.revision,
        }),
      ),
    ).toMatchObject({
      ok: false,
      error: { kind: 'conflict', code: 'core.operation.revisionConflict' },
    });
    expect(store.runs.get(id)?.record).toMatchObject({
      status: 'queued',
      cancellation: null,
    });
  });

  it('lists a live run its runner reported ended under the ended status', async () => {
    const { store, wire } = harness();
    const run = store.add(MINE, { status: 'running' });
    store.append(run.record.operationId, 'execution', {
      item: {
        kind: 'execution',
        event: 'completed',
        execution: reported(run, { status: 'success', completedAt: AT }),
      },
    });
    expect(
      (await wire.list(ME, { statuses: ['success'] })).executions.map(
        ({ execution }) => execution.executionId,
      ),
    ).toEqual([run.record.operationId]);
  });

  it('keeps the newest full detail when a later read was too large to record', async () => {
    const { store, wire } = harness();
    const run = store.add(MINE, { status: 'running' });
    const id = run.record.operationId;
    const paused = reported(run, { status: 'paused', pendingPauseCount: 1 });
    store.append(id, 'detail', {
      view: { execution: paused, detail: runnerDetail() },
    });
    store.append(id, 'detail.summary', { view: { execution: paused } });
    const { execution, detail } = await wire.get(ME, {
      executionId: id,
      detail: true,
    });
    expect(execution.status).toBe('paused');
    expect(detail?.pendingPauses.map((pause) => pause.id)).toEqual(['pause-1']);
  });

  it('sends events recorded just before the run ended, then ends', async () => {
    const { store, reads } = harness();
    const run = store.add(MINE, { status: 'running' });
    const id = run.record.operationId;
    const observer = await Observer.open(reads, ME, id);
    await observer.until(1);
    // The last output commits between the stream's log read and its read
    // of the ended run.
    // Each pass reads the run twice: for access, then after the log read.
    // The output lands as the second read of the ended run happens.
    const original = store.getRun.bind(store);
    let endedReads = 0;
    let raced = false;
    jest.spyOn(store, 'getRun').mockImplementation(async (operationId) => {
      const found = await original(operationId);
      if (found?.record.status === 'completed' && operationId === id) {
        endedReads += 1;
        if (endedReads === 2) {
          raced = true;
          store.output(id, 'build', 'compile', ['last words']);
        }
      }
      return found;
    });
    await store.finish(id, 'completed');
    await observer.done;
    expect(raced).toBe(true);
    expect(observer.items().filter((item) => item.kind === 'output')).toEqual([
      expect.objectContaining({ text: 'last words' }),
    ]);
    expect(observer.ended()).toMatchObject({ outcome: 'completed' });
  });

  it('records a run read whose detail is past the generic JSON bound', () => {
    const big = runnerDetail();
    const jobs = Array.from({ length: 200 }, (_, index) => ({
      ...big.jobs[0],
      jobId: `job_${String(index)}`,
      name: 'x'.repeat(200),
    }));
    const payload = { view: { detail: { ...big, jobs } } };
    expect(JSON.stringify(payload).length).toBeGreaterThan(32_768);
    expect(WebCoreEventPayloadSchema.safeParse(payload).success).toBe(true);
  });

  it('resumes a stream after its last cursor with a snapshot, and refuses another run’s cursor', async () => {
    const { store, reads } = harness();
    const run = store.add(MINE, { status: 'running' });
    const id = run.record.operationId;
    store.output(id, 'build', 'compile', ['a', 'b', 'c']);
    const observer = await Observer.open(reads, ME, id);
    // A new stream starts after what was recorded.
    await observer.until(1);
    store.output(id, 'build', 'compile', ['d']);
    await observer.until(2);
    expect(observer.items()[1]).toMatchObject({ kind: 'output', text: 'd' });
    const at = observer.cursors()[1];
    if (at === undefined) throw new Error('No cursor.');
    observer.close();
    await observer.done;
    store.output(id, 'build', 'compile', ['e']);
    const resumed = new Observer(reads, ME, id, at);
    await resumed.until(2);
    expect(resumed.items()[0]).toMatchObject({
      kind: 'execution',
      event: 'snapshot',
    });
    expect(resumed.cursors()[0]?.sequence).toBe(at.sequence + 1);
    expect(resumed.items()[1]).toMatchObject({ kind: 'output', text: 'e' });
    resumed.close();
    await resumed.done;
    expect(
      await outcome(
        reads.openEvents(ME, {
          executionId: id,
          cursor: { daemonEpoch: 'web-core-run:other', sequence: 1 },
        }),
      ),
    ).toMatchObject({
      ok: false,
      error: { code: 'worker.pipeline.snapshotRequired' },
    });
  });

  it('opens the events stream on the caller’s connection', async () => {
    const { store, reads } = harness();
    const run = store.add(MINE);
    const operations = cloudRunReadOperations(() => Promise.resolve(reads));
    const subscribe = jest.fn().mockResolvedValue('subscription-1');
    const opened = await operations['worker.pipeline.execution.events'].handle({
      session: ME,
      params: { executionId: run.record.operationId },
      connection: { id: 1, externalId: 'connection-1', subscribe },
    });
    expect(opened).toEqual({
      subscriptionId: 'subscription-1',
      acceptedCursor: null,
    });
    expect(subscribe).toHaveBeenCalledWith(
      expect.objectContaining({
        method: 'worker.pipeline.execution.events',
        first: expect.objectContaining({
          item: expect.objectContaining({ event: 'snapshot' }),
        }),
      }),
    );
  });
});
