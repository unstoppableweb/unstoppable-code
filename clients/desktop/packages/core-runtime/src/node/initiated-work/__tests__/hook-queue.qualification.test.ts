import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import {
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  rename,
  rm,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  CORE_HOOK_QUEUE_STREAM_DEFINITIONS,
  CORE_HOOK_RUN_FIRING_REVISION,
  CORE_HOOK_RUN_GATE_OUTCOME_REVISION,
  CORE_HOOK_RUN_INSTRUCTION_DEFINITIONS,
  CORE_HOOK_RUN_MANUAL_FIRING_REVISION,
  CORE_HOOK_RUN_SCHEMA_REVISIONS,
  CORE_INITIATED_WORK_RUN_KIND,
  CoreHookQueuePipelinePayloadSchema,
  CoreHookQueueHostAnswerSchema,
  CoreHookQueueHostRequestSchema,
  CoreHookQueueHostRequestsParamsSchema,
  type CoreHookQueueHostAnswer,
  CoreHookRunStartParamsSchema,
  type CoreHookRunStartParams,
  type CoreHookRunStartResult,
} from '@canopy/protocol/canopy-core';
import { OperationService } from '../../operations';
import { OperationLedger } from '../../operations/ledger';
import { InitiatedWorkEngine } from '../engine';
import {
  HookQueue,
  type HookQueueEnqueueRequest,
  type HookQueueHost,
  type HookQueueResumption,
  type HookQueueReconciliation,
  type HookQueueEntryRef,
} from '../hook-queue';
import { planHookAction } from '../hook-action-plan';
import { HookQueuePayloadStore } from '../hook-queue-store';
import type { CanopyHandlerContext } from '../../../runtime/types';
import { createDaemonHookQueue } from '../daemon-hook-queue';
import { toPortableHookQueuePayload } from '../hook-queue-portable';
import { githubPrStateSnapshotPaths } from '../../github/pr-state-store';
import { worktreeStorageKey } from '../../w5/worktree-storage-keys';
import type * as DaemonHookRunsModule from '../daemon-hook-runs';
import type { DaemonHookRunsService } from '../daemon-hook-runs';
import type {
  DaemonHookActionRequest,
  DaemonHookHostActions,
  DaemonHookManualRun,
} from '../daemon-hook-queue';

let dir: string;
let now: number;
let operations: OperationService;
let queue: HookQueue;
let payloads: HookQueuePayloadStore;
let request: HookQueueEnqueueRequest;

function host(): jest.Mocked<HookQueueHost> {
  return {
    reserve: jest.fn(),
    release: jest.fn(),
    resume: jest
      .fn<Promise<HookQueueResumption>, Parameters<HookQueueHost['resume']>>()
      .mockResolvedValue({ status: 'queued' }),
    reconcile: jest
      .fn<
        Promise<HookQueueReconciliation>,
        Parameters<HookQueueHost['reconcile']>
      >()
      .mockResolvedValue({ status: 'lost' }),
    cancel: jest
      .fn<Promise<void>, [HookQueueEntryRef]>()
      .mockResolvedValue(undefined),
  };
}
function open(): void {
  operations = new OperationService({
    openLedger: (): OperationLedger =>
      OperationLedger.open(join(dir, 'operations.sqlite'), {
        clock: (): number => now,
        retryWindowMs: 1_000,
      }),
    clock: (): number => now,
  });
  new InitiatedWorkEngine({ operations });
  payloads = new HookQueuePayloadStore({
    directory: (): string => join(dir, 'hook-queue'),
    writeFileAtomically: (path, text): Promise<void> => writeFile(path, text),
    quarantine: (path): Promise<void> => rename(path, `${path}.damaged-${now}`),
  });
  queue = new HookQueue({
    operations,
    payloads,
    cancelPipeline: (operationId, queueId): Promise<boolean> =>
      operations.cancelQueuedPipeline(operationId, queueId),
  });
}
async function enqueue(input = request): Promise<string> {
  const result = await queue.enqueue(input);
  if (result.status !== 'queued') throw new Error('Expected a new entry');
  return result.operationId;
}
async function restart(nextHost = host()): Promise<jest.Mocked<HookQueueHost>> {
  operations.close();
  open();
  queue.registerHost('chat', nextHost);
  await operations.whenReconciled();
  await queue.sweep();
  return nextHost;
}
beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), 'hook-queue-'));
  now = Date.parse('2026-11-05T08:00:00Z');
  open();
  const run = await operations.admit({
    kind: CORE_INITIATED_WORK_RUN_KIND,
    status: 'running',
    origin: {
      kind: 'hook',
      sourceId: 'project:pr:create',
      occurrenceKey: 'occ-1',
    },
    owner: { kind: 'principal', id: 'local' },
    scope: { workspaceId: 'p', worktreeId: 'a' },
  });
  request = {
    kind: 'chat',
    queueId: 'queued-hook-op-1-0',
    runOperationId: run.operation.operationId,
    actionIndex: 0,
    scope: { workspaceId: 'p', worktreeId: 'a', chatId: 'chat-hook-op-1-0' },
    payload: { prompt: 'Private queued prompt' },
  };
});
afterEach(() => {
  operations.close();
  rmSync(dir, { recursive: true, force: true });
});

it('commits a queued entry after its details are saved', async () => {
  const admit = operations.admit.bind(operations);
  jest.spyOn(operations, 'admit').mockImplementation(async (input) => {
    expect(await payloads.read(request.queueId)).toMatchObject({
      status: 'ok',
      entry: { revision: 1 },
    });
    return admit(input);
  });
  const id = await enqueue();
  const operation = await operations.get(id);
  expect(operation).toMatchObject({
    status: 'queued',
    kind: 'core.initiatedWork.queuedHookChat',
    scope: request.scope,
    parentOperationId: null,
    origin: { kind: 'hook', sourceId: 'project:pr:create' },
    owner: { kind: 'principal', id: 'local' },
  });
  expect(operation?.origin.occurrenceKey).toBeUndefined();
  expect(JSON.stringify(operation)).not.toContain('Private queued prompt');
});
it('answers a repeated enqueue with the existing entry and keeps its edited details', async () => {
  const id = await enqueue();
  const saved = await payloads.read(request.queueId);
  if (saved.status !== 'ok') throw new Error('Missing details');
  await queue.saveEdit({
    ...saved.entry,
    revision: 2,
    payload: { prompt: 'Edited' },
  });
  expect(await queue.enqueue(request)).toMatchObject({
    status: 'existing',
    operation: { operationId: id },
  });
  expect(await payloads.read(request.queueId)).toMatchObject({
    status: 'ok',
    entry: { revision: 2, payload: { prompt: 'Edited' } },
  });
});
it('removes the saved details when the ledger refuses the entry', async () => {
  jest
    .spyOn(operations, 'admit')
    .mockRejectedValueOnce(new Error('Ledger refused'));
  await expect(queue.enqueue(request)).rejects.toThrow('Ledger refused');
  expect(await payloads.read(request.queueId)).toEqual({ status: 'missing' });
});
it.each([false, true])(
  'preserves accepted edits during a concurrent retry (conflicting: %s)',
  async (conflicting) => {
    const editsSaved = Promise.withResolvers<void>();
    const lookup = queue.lookup.bind(queue);
    let calls = 0;
    jest.spyOn(queue, 'lookup').mockImplementation(async (...args) => {
      const call = ++calls;
      const result = await lookup(...args);
      if (call === 2) await editsSaved.promise;
      return result;
    });
    const first = queue.enqueue(request);
    const retry = queue.enqueue({
      ...request,
      actionIndex: conflicting ? 1 : 0,
    });
    const accepted = await first;
    expect(accepted.status).toBe('queued');
    const saved = await payloads.read(request.queueId);
    if (saved.status !== 'ok') throw new Error('Missing accepted details');
    await queue.saveEdit({
      ...saved.entry,
      revision: 2,
      payload: { prompt: 'Edited after acceptance' },
    });
    editsSaved.resolve();
    if (conflicting)
      await expect(retry).rejects.toMatchObject({ refusal: 'key-reused' });
    else expect(await retry).toMatchObject({ status: 'existing' });
    expect(await payloads.read(request.queueId)).toMatchObject({
      status: 'ok',
      entry: { revision: 2, payload: { prompt: 'Edited after acceptance' } },
    });
  },
);
it.each(['started', 'invalidated'])(
  'keeps recovery details when the terminal ledger write fails (%s)',
  async (disposition) => {
    const id = await enqueue();
    if (disposition === 'started') await queue.markStarting(id);
    operations.close();
    open();
    const ledger = await operations.ready();
    const finish = ledger.finish.bind(ledger);
    const failingFinish = jest
      .spyOn(ledger, 'finish')
      .mockImplementation((operationId, terminal) => {
        if (operationId === id)
          throw new Error('Simulated terminal write failure');
        return finish(operationId, terminal);
      });
    const nextHost = host();
    nextHost.reconcile.mockResolvedValue({
      status: 'started',
      outcome: { kind: 'chat', chatId: 'chat-hook-op-1-0', result: 'started' },
    });
    nextHost.resume.mockResolvedValue({
      status: 'invalidated',
      message: 'The recorded target is gone.',
    });
    queue.registerHost('chat', nextHost);
    await operations.whenReconciled();
    expect(await operations.get(id)).toMatchObject({ status: 'paused' });
    expect(await payloads.read(request.queueId)).toMatchObject({
      status: 'ok',
    });
    failingFinish.mockRestore();
    await restart(nextHost);
    expect(await operations.get(id)).toMatchObject(
      disposition === 'started'
        ? { status: 'completed', outcome: { result: 'started' } }
        : {
            status: 'failed',
            error: { code: 'core.initiatedWork.hookQueue.invalidated' },
          },
    );
    if (disposition === 'started')
      expect(nextHost.resume.mock.calls).toHaveLength(0);
    await queue.sweep();
    expect(await payloads.read(request.queueId)).toEqual({ status: 'missing' });
  },
);
it('resumes a queued entry after a restart, in accepted order', async () => {
  const ids = [
    await enqueue(),
    await enqueue({
      ...request,
      queueId: 'queued-hook-op-1-1',
      actionIndex: 1,
    }),
    await enqueue({
      ...request,
      queueId: 'queued-hook-op-1-2',
      actionIndex: 2,
      scope: { workspaceId: 'p', worktreeId: 'b' },
    }),
  ];
  const nextHost = host();
  const releases: Promise<void>[] = [];
  nextHost.resume.mockImplementation(async (ref, _saved, released) => {
    expect(nextHost.reserve.mock.calls).toHaveLength(3);
    let releasedAlready = false;
    void released.then(() => {
      releasedAlready = true;
    });
    await Promise.resolve();
    expect(releasedAlready).toBe(false);
    releases.push(
      released.then(async () => {
        expect(await operations.get(ref.operationId)).toMatchObject({
          status: 'queued',
          restart: { disposition: 'resumed' },
        });
      }),
    );
    return { status: 'queued' };
  });
  await restart(nextHost);
  expect(nextHost.reserve.mock.calls.map(([ref]) => ref.operationId)).toEqual(
    ids,
  );
  await Promise.all(releases);
  for (const id of ids) {
    expect((await operations.ready()).statusBeforeRestart(id)).toBe('queued');
    expect(await operations.get(id)).toMatchObject({
      status: 'queued',
      restart: { disposition: 'resumed' },
    });
  }
});
it('ends an entry cancelled before the restart as cancelled and never resumes it', async () => {
  const id = await enqueue();
  queue.registerHost('chat', host());
  await operations.cancel(id, { requestedBy: 'client', reason: 'Stop' });
  const nextHost = await restart();
  expect(nextHost.resume.mock.calls).toHaveLength(0);
  expect(
    await queue.lookup('chat', request.queueId, request.runOperationId, 0),
  ).toMatchObject({ status: 'ended', operation: { status: 'cancelled' } });
});
it('reconciles an entry that may have started instead of resuming it', async () => {
  const id = await enqueue();
  const lost = await enqueue({
    ...request,
    queueId: 'queued-hook-op-1-1',
    actionIndex: 1,
  });
  expect(await queue.markStarting(id)).toBe('started');
  expect(await queue.markStarting(lost)).toBe('started');
  const nextHost = host();
  nextHost.reconcile.mockImplementation(
    (ref): Promise<HookQueueReconciliation> =>
      Promise.resolve(
        ref.operationId === id
          ? {
              status: 'started',
              outcome: {
                kind: 'chat',
                chatId: 'chat-hook-op-1-0',
                result: 'started',
              },
            }
          : { status: 'lost' },
      ),
  );
  await restart(nextHost);
  expect((await operations.get(id))?.error).toBeNull();
  expect(nextHost.resume.mock.calls).toHaveLength(0);
  expect(nextHost.reconcile.mock.calls).toHaveLength(2);
  expect(await operations.get(id)).toMatchObject({
    status: 'completed',
    outcome: { result: 'started' },
  });
  expect(await operations.get(lost)).toMatchObject({
    status: 'failed',
    error: { code: 'core.operation.interrupted' },
  });
  expect(await payloads.list()).toEqual([]);
});
it('ends an entry whose details are damaged or missing as invalidated', async () => {
  const id = await enqueue();
  const missing = await enqueue({
    ...request,
    queueId: 'queued-hook-op-1-1',
    actionIndex: 1,
  });
  await writeFile(join(dir, 'hook-queue', `${request.queueId}.json`), '{');
  await rm(join(dir, 'hook-queue', 'queued-hook-op-1-1.json'));
  const nextHost = await restart();
  for (const op of [id, missing])
    expect(await operations.get(op)).toMatchObject({
      status: 'failed',
      error: { code: 'core.initiatedWork.hookQueue.invalidated' },
    });
  expect(nextHost.release.mock.calls).toHaveLength(2);
  expect(
    (await readdir(join(dir, 'hook-queue'))).some((name) =>
      name.includes('.damaged-'),
    ),
  ).toBe(true);
});
it('leaves a newer saved entry untouched', async () => {
  const id = await enqueue();
  const path = join(dir, 'hook-queue', `${request.queueId}.json`);
  const newer = JSON.stringify({ version: 2, future: 'data' });
  await writeFile(path, newer);
  await restart();
  await queue.sweep();
  expect(await operations.get(id)).toMatchObject({
    status: 'failed',
    error: {
      message:
        'This queued hook work was saved by a newer version of the app, so it was not run.',
    },
  });
  expect(await readFile(path, 'utf8')).toBe(newer);
});
it('invalidates a saved entry whose action index was tampered with', async () => {
  const id = await enqueue();
  const saved = await payloads.read(request.queueId);
  if (saved.status !== 'ok') throw new Error('Missing details');
  await payloads.write({
    ...saved.entry,
    actionIndex: saved.entry.actionIndex + 1,
  });
  const nextHost = await restart();
  expect(await operations.get(id)).toMatchObject({
    status: 'failed',
    error: { code: 'core.initiatedWork.hookQueue.invalidated' },
  });
  expect(nextHost.resume.mock.calls).toHaveLength(0);
  expect(nextHost.reconcile.mock.calls).toHaveLength(0);
  expect(nextHost.release.mock.calls).toHaveLength(1);
});
it('waits for its host before recovering', async () => {
  await enqueue();
  operations.close();
  open();
  let settled = false;
  const reconciled = operations.whenReconciled().then(() => {
    settled = true;
  });
  await new Promise((resolve) => setTimeout(resolve, 50));
  expect(settled).toBe(false);
  queue.registerHost('chat', host());
  await reconciled;
  expect(settled).toBe(true);
});
it('sweeps saved details whose entry is finished or absent', async () => {
  const id = await enqueue();
  const saved = await payloads.read(request.queueId);
  if (saved.status !== 'ok') throw new Error('Missing details');
  await payloads.write({ ...saved.entry, queueId: 'orphan' });
  await enqueue({ ...request, queueId: 'waiting', actionIndex: 1 });
  await operations.finish(id, { status: 'cancelled' });
  await queue.sweep();
  expect(await payloads.list()).toEqual(['waiting']);
});
it('does not sweep replacement details while their admission is pending', async () => {
  await payloads.write({
    version: 1,
    kind: request.kind,
    queueId: request.queueId,
    runOperationId: request.runOperationId,
    actionIndex: request.actionIndex,
    revision: 1,
    savedAt: new Date(now).toISOString(),
    payload: { prompt: 'Orphan' },
  });
  const reading = Promise.withResolvers<void>();
  const releaseRead = Promise.withResolvers<void>();
  const releaseAdmission = Promise.withResolvers<void>();
  const read = payloads.read.bind(payloads);
  jest.spyOn(payloads, 'read').mockImplementationOnce(async (queueId) => {
    const result = await read(queueId);
    reading.resolve();
    await releaseRead.promise;
    return result;
  });
  jest.spyOn(payloads, 'write').mockImplementation((entry): Promise<void> => {
    writeFileSync(
      join(dir, 'hook-queue', `${entry.queueId}.json`),
      JSON.stringify(entry),
    );
    return Promise.resolve();
  });
  const admit = operations.admit.bind(operations);
  jest.spyOn(operations, 'admit').mockImplementation(async (input) => {
    await releaseAdmission.promise;
    return admit(input);
  });
  const sweeping = queue.sweep();
  await reading.promise;
  const admission = queue.enqueue(request);
  await new Promise<void>((resolve) => setImmediate(resolve));
  releaseRead.resolve();
  await sweeping;
  releaseAdmission.resolve();
  const accepted = await admission;
  expect(accepted.status).toBe('queued');
  expect(await payloads.read(request.queueId)).toMatchObject({
    status: 'ok',
    entry: { payload: request.payload },
  });
});
it('keeps a cancelled identity after its outcome expired', async () => {
  const id = await enqueue();
  queue.registerHost('chat', host());
  await operations.cancel(id, { requestedBy: 'client', reason: 'Stop' });
  now += 1_001;
  (await operations.ready()).compact();
  expect(
    await queue.lookup('chat', request.queueId, request.runOperationId, 0),
  ).toMatchObject({ status: 'ended', operation: { status: 'cancelled' } });
});

describe('core-daemon hook queue (CAN-9909 H2 A)', () => {
  type Item = Record<string, unknown> & { step: string };
  type Daemon = ReturnType<typeof createDaemonHookQueue>;
  let daemon: Daemon;
  let runId: string;
  const checkout = (): string => join(dir, 'checkout');
  const definitions = (): Record<string, Record<string, unknown>> =>
    daemon.module.definitions as never;
  const handlers = (): Record<string, Record<string, unknown>> =>
    daemon.module.handlers as never;
  const context = (
    clientInstanceId = 'owner-1',
    signal = new AbortController().signal,
  ): never =>
    ({
      requestId: 'r',
      caller: { principalId: 'owner', clientInstanceId },
      metadata: {},
      signal,
    }) as never;
  /** Calls one operation through its strict params and result schemas. */
  async function call(
    name: string,
    params: Record<string, unknown>,
    clientInstanceId = 'owner-1',
  ): Promise<Record<string, unknown>> {
    const kind = name in definitions().queries ? 'queries' : 'instructions';
    const definition = (definitions()[kind] as never)[name] as {
      params: { parse(value: unknown): unknown };
      result: { parse(value: unknown): unknown };
    };
    const handler = (handlers()[kind] as never)[name] as (
      params: unknown,
      context: unknown,
    ) => Promise<unknown>;
    return definition.result.parse(
      await handler(definition.params.parse(params), context(clientInstanceId)),
    ) as Record<string, unknown>;
  }
  function attach(
    ownerRun: string,
    clientInstanceId = 'owner-1',
    revision?: 2 | 3 | 4,
    accepts: () => boolean = () => true,
  ): { items: Item[]; detach: () => void } {
    const items: Item[] = [];
    const abort = new AbortController();
    const item = (definitions().streams as never)[
      'core.initiatedWork.queue.hostRequests'
    ] as { item: { parse(value: unknown): unknown } };
    void (
      (handlers().streams as never)[
        'core.initiatedWork.queue.hostRequests'
      ] as (...args: unknown[]) => Promise<unknown>
    )(
      { ownerRun, ...(revision && { revision }) },
      context(clientInstanceId, abort.signal),
      {
        emit: (value: unknown) => {
          if (!accepts()) return null;
          items.push(item.item.parse(value) as Item);
          return { epoch: 'e', sequence: items.length };
        },
        end: jest.fn(),
      },
    );
    return { items, detach: (): void => abort.abort() };
  }
  const settle = async (): Promise<void> => {
    for (let index = 0; index < 20; index++)
      await new Promise((resolve) => setImmediate(resolve));
  };
  /** Recovery waits on the host's answer, so poll for what the host sees. */
  const until = async (
    check: () => boolean | Promise<boolean>,
  ): Promise<void> => {
    for (let index = 0; index < 400 && !(await check()); index++)
      await new Promise((resolve) => setTimeout(resolve, 10));
    expect(await check()).toBe(true);
  };
  function boot(): void {
    operations = new OperationService({
      openLedger: (): OperationLedger =>
        OperationLedger.open(join(dir, 'operations.sqlite'), {
          clock: (): number => now,
          retryWindowMs: 1_000,
        }),
      clock: (): number => now,
    });
    new InitiatedWorkEngine({ operations });
    daemon = createDaemonHookQueue({
      dataRoot: dir,
      operations,
      checkoutDir: (): Promise<string> => Promise.resolve(checkout()),
    });
  }
  const pipeline = (cwd: string): Record<string, unknown> => ({
    identity: { operationId: runId, actionIndex: 1 },
    projectId: 'p',
    worktreeId: 'a',
    cwd,
    action: {
      type: 'pipeline',
      source: 'project',
      id: 'ship',
      allowPipelineConcurrency: false,
    },
    pipelineId: 'ship',
    pipelineName: 'Ship',
    executionId: 'exec-1',
    codexSpeed: 'standard',
    triggerSource: {
      kind: 'hook',
      hook_key: 'project:pr:create',
      hook_label: 'PR',
      trigger_name: 'pr:create',
      target: 'project',
      action_index: 1,
      triggered_at: '2026-11-05T08:00:00Z',
    },
    enqueuedAt: '2026-11-05T08:00:00Z',
  });
  const enqueuePipeline = async (path = 'repos/r1'): Promise<string> => {
    const payload = toPortableHookQueuePayload(
      'pipeline',
      pipeline(join(checkout(), ...path.split('/'))),
      checkout(),
    );
    const { admission } = await call('core.initiatedWork.queue.enqueue', {
      kind: 'pipeline',
      queueId: 'queued-pipeline-1',
      runOperationId: runId,
      actionIndex: 1,
      scope: { workspaceId: 'p', worktreeId: 'a', executionId: 'exec-1' },
      payload,
    });
    return (admission as { operationId: string }).operationId;
  };
  beforeEach(async () => {
    operations.close();
    boot();
    runId = (
      await operations.admit({
        kind: CORE_INITIATED_WORK_RUN_KIND,
        status: 'running',
        origin: {
          kind: 'hook',
          sourceId: 'project:pr:create',
          occurrenceKey: 'occ-2',
        },
        owner: { kind: 'principal', id: 'local' },
        scope: { workspaceId: 'p', worktreeId: 'a' },
      })
    ).operation.operationId;
  });

  it('refuses every call until the proven owner attaches its host subscription', async () => {
    await expect(
      call('core.initiatedWork.queue.lookup', {
        kind: 'chat',
        queueId: 'q',
        runOperationId: runId,
        actionIndex: 0,
      }),
    ).rejects.toMatchObject({
      payload: { code: 'core.initiatedWork.hookQueue.ownerUnavailable' },
    });
    attach('run-1');
    await expect(
      call(
        'core.initiatedWork.queue.lookup',
        { kind: 'chat', queueId: 'q', runOperationId: runId, actionIndex: 0 },
        'another-client',
      ),
    ).rejects.toMatchObject({ payload: { kind: 'unavailable' } });
  });

  it('saves path-free details, binds start and finish to the entry and cleans up', async () => {
    attach('run-1');
    const id = await enqueuePipeline();
    const file = await readFile(
      join(dir, 'initiated-work', 'hook-queue', 'queued-pipeline-1.json'),
      'utf8',
    );
    expect(file).not.toContain(checkout());
    const stored = JSON.parse(file) as { payload: { location: unknown } };
    expect(stored.payload.location).toEqual({
      kind: 'worktree',
      path: 'repos/r1',
    });
    await expect(
      call('core.initiatedWork.queue.markStarting', {
        kind: 'pipeline',
        operationId: id,
        queueId: 'other',
      }),
    ).rejects.toMatchObject({
      payload: { code: 'core.initiatedWork.hookQueue.refused' },
    });
    await expect(
      call('core.initiatedWork.queue.markStarting', {
        kind: 'chat',
        operationId: id,
        queueId: 'queued-pipeline-1',
      }),
    ).rejects.toMatchObject({
      payload: { code: 'core.initiatedWork.hookQueue.refused' },
    });
    expect(
      await call('core.initiatedWork.queue.markStarting', {
        kind: 'pipeline',
        operationId: id,
        queueId: 'queued-pipeline-1',
      }),
    ).toEqual({ status: 'started' });
    await call('core.initiatedWork.queue.finish', {
      kind: 'pipeline',
      operationId: id,
      queueId: 'queued-pipeline-1',
      result: {
        kind: 'started',
        outcome: { kind: 'pipeline', executionId: 'exec-1', result: 'started' },
      },
    });
    expect(await operations.get(id)).toMatchObject({ status: 'completed' });
    await expect(
      readdir(join(dir, 'initiated-work', 'hook-queue')),
    ).resolves.toEqual([]);
  });

  it('refuses details that name a location outside the worktree', () => {
    expect(
      toPortableHookQueuePayload(
        'pipeline',
        pipeline('/elsewhere/repo'),
        checkout(),
      ),
    ).toBeNull();
    expect(
      CoreHookQueuePipelinePayloadSchema.safeParse({
        ...(
          toPortableHookQueuePayload(
            'pipeline',
            pipeline(checkout()),
            checkout(),
          ) as { pipeline: object }
        ).pipeline,
        location: { kind: 'worktree', path: '../escape' },
      }).success,
    ).toBe(false);
  });

  it('records hook chat claims and refuses a finish for another chat', async () => {
    attach('run-1');
    const request = {
      runOperationId: runId,
      chatId: 'chat-hook-1',
      userMessageId: 'msg-hook-1',
      scope: { workspaceId: 'p', worktreeId: 'a' },
    };
    const { claim } = (await call(
      'core.initiatedWork.chatClaim.claim',
      request,
    )) as {
      claim: { status: string; claimOperationId: string };
    };
    expect(claim.status).toBe('claimed');
    expect(
      await call('core.initiatedWork.chatClaim.lookup', request),
    ).toMatchObject({
      claim: { state: 'pending' },
    });
    await expect(
      call('core.initiatedWork.chatClaim.finish', {
        claimOperationId: claim.claimOperationId,
        chatId: 'chat-other',
        result: { kind: 'accepted', userMessageId: 'msg-hook-1' },
      }),
    ).rejects.toMatchObject({
      payload: { code: 'core.initiatedWork.hookQueue.refused' },
    });
    await call('core.initiatedWork.chatClaim.finish', {
      claimOperationId: claim.claimOperationId,
      chatId: 'chat-hook-1',
      result: { kind: 'accepted', userMessageId: 'msg-hook-1' },
    });
    expect(
      await call('core.initiatedWork.chatClaim.lookup', request),
    ).toMatchObject({
      claim: { state: 'accepted' },
    });
  });

  it('recovers after a daemon restart in order, answers once and redelivers an unanswered step', async () => {
    attach('run-1');
    const id = await enqueuePipeline();
    operations.close();
    boot();
    const first = attach('run-1');
    await until(() => first.items.length >= 2);
    expect(first.items.map((item) => item.step)).toEqual(['reserve', 'resume']);
    const resume = first.items[1] as Item & {
      requestId: string;
      generation: number;
      saved: { payload: unknown };
    };
    expect(JSON.stringify(resume.saved.payload)).not.toContain(checkout());
    // The owner reconnects before it answers: the same step comes again.
    first.detach();
    const second = attach('run-1');
    await settle();
    expect(second.items.map((item) => item.step)).toEqual(['resume']);
    expect(second.items[0]).toMatchObject({ requestId: resume.requestId });
    expect(
      await call('core.initiatedWork.queue.resume', {
        requestId: resume.requestId,
        generation: resume.generation,
        answer: { status: 'queued' },
      }),
    ).toEqual({ status: 'stale' });
    await expect(
      call('core.initiatedWork.queue.resume', {
        requestId: resume.requestId,
        generation: (second.items[0] as unknown as { generation: number })
          .generation,
        answer: {
          status: 'started',
          outcome: {
            kind: 'pipeline',
            executionId: 'exec-1',
            result: 'started',
          },
        },
      }),
    ).rejects.toMatchObject({ payload: { kind: 'invalid_argument' } });
    expect(
      await call('core.initiatedWork.queue.resume', {
        requestId: resume.requestId,
        generation: (second.items[0] as unknown as { generation: number })
          .generation,
        answer: { status: 'queued' },
      }),
    ).toEqual({ status: 'ack' });
    await until(() => second.items.some((item) => item.step === 'released'));
    expect(second.items.map((item) => item.step)).toEqual([
      'resume',
      'released',
    ]);
    expect(await operations.get(id)).toMatchObject({ status: 'queued' });
  });

  it('reconciles a possibly started entry after a restart instead of resuming it', async () => {
    attach('run-1');
    const id = await enqueuePipeline();
    await call('core.initiatedWork.queue.markStarting', {
      kind: 'pipeline',
      operationId: id,
      queueId: 'queued-pipeline-1',
    });
    operations.close();
    boot();
    const owner = attach('run-1');
    await until(() => owner.items.some((item) => item.step === 'reconcile'));
    const reconcile = owner.items.find(
      (item) => item.step === 'reconcile',
    ) as Item & { requestId: string; generation: number };
    expect(owner.items.some((item) => item.step === 'resume')).toBe(false);
    await call('core.initiatedWork.queue.resume', {
      requestId: reconcile.requestId,
      generation: reconcile.generation,
      answer: { status: 'lost' },
    });
    await until(async () => (await operations.get(id))?.status === 'failed');
  });

  it('accepts a legacy absolute path only below the checkout', async () => {
    attach('run-1');
    const id = await enqueuePipeline();
    const path = join(
      dir,
      'initiated-work',
      'hook-queue',
      'queued-pipeline-1.json',
    );
    const saved = JSON.parse(await readFile(path, 'utf8')) as Record<
      string,
      unknown
    >;
    await writeFile(
      path,
      JSON.stringify({
        ...saved,
        payload: pipeline(join(checkout(), 'repos', 'r1')),
      }),
    );
    operations.close();
    boot();
    const owner = attach('run-1');
    await until(() => owner.items.some((item) => item.step === 'resume'));
    const resume = owner.items.find(
      (item) => item.step === 'resume',
    ) as Item & { saved: { payload: { pipeline: unknown } } };
    expect(resume.saved.payload.pipeline).toMatchObject({
      location: { kind: 'worktree', path: 'repos/r1' },
    });
    expect(
      (resume.saved.payload.pipeline as { action: unknown }).action,
    ).not.toHaveProperty('allowPipelineConcurrency');
    // Outside the checkout: invalidated without asking the owner.
    owner.detach();
    await writeFile(
      path,
      JSON.stringify({ ...saved, payload: pipeline('/elsewhere/repo') }),
    );
    operations.close();
    boot();
    const next = attach('run-1');
    await until(async () => (await operations.get(id))?.status === 'failed');
    expect(next.items.some((item) => item.step === 'resume')).toBe(false);
    expect(await operations.get(id)).toMatchObject({
      status: 'failed',
      error: { code: 'core.initiatedWork.hookQueue.invalidated' },
    });
  });

  it('gives a new desktop process the reservation before an unanswered step', async () => {
    attach('run-1');
    const id = await enqueuePipeline();
    operations.close();
    boot();
    const first = attach('run-1');
    await until(() => first.items.length >= 2);
    first.detach();
    const next = attach('run-2', 'owner-2');
    expect(next.items.map((item) => item.step)).toEqual(['reserve', 'resume']);
    expect(next.items[1]).toMatchObject({
      operationId: id,
      requestId: first.items[1]?.requestId,
    });
  });

  it('routes a cancel to the owner, keeps its refusal and cancels queued work with no owner', async () => {
    const owner = attach('run-1');
    const id = await enqueuePipeline();
    const cancelling = operations.cancel(id, {
      reason: 'test',
      requestedBy: 'user',
    });
    await settle();
    const cancel = owner.items.find(
      (item) => item.step === 'cancel',
    ) as Item & { requestId: string; generation: number };
    await call('core.initiatedWork.queue.resume', {
      requestId: cancel.requestId,
      generation: cancel.generation,
      answer: {
        status: 'cancel_refused',
        message: 'This workflow already started.',
      },
    });
    await expect(cancelling).rejects.toThrow('This workflow already started.');
    owner.detach();
    await expect(
      operations.cancel(id, { reason: 'test', requestedBy: 'user' }),
    ).resolves.toMatchObject({
      operation: { status: 'cancelled' },
    });
    const back = attach('run-1');
    await settle();
    expect(back.items.map((item) => item.step)).toContain('cancelled');
  });

  const hookAction = {
    kind: 'chat' as const,
    runOperationId: 'op-run',
    actionIndex: 1,
    runId: 'run-1',
    hookKey: 'project:pr:create',
    scope: { workspaceId: 'p', worktreeId: 'a' },
  };

  it('H1, H2b, H3a: advertises revision 4 of hostRequests and 3 of resume, with no new operation', () => {
    expect(daemon.module.schemaRevisions).toEqual({
      'core.initiatedWork.queue.hostRequests': 4,
      'core.initiatedWork.queue.resume': 3,
    });
    expect(
      CORE_HOOK_QUEUE_STREAM_DEFINITIONS[
        'core.initiatedWork.queue.hostRequests'
      ].version,
    ).toBe(4);
    expect(Object.keys(definitions().streams)).toEqual([
      'core.initiatedWork.queue.hostRequests',
    ]);
  });

  it('H1: asks only a revision-2 owner to launch a hook action and settles on its finished answer', async () => {
    const signal = new AbortController().signal;
    expect(daemon.hostActions.available()).toBe(false);
    await expect(
      daemon.hostActions.ask(hookAction, signal),
    ).rejects.toMatchObject({
      payload: { code: 'core.initiatedWork.hookQueue.ownerUnavailable' },
    });
    const older = attach('run-1');
    expect(daemon.hostActions.available()).toBe(false);
    await expect(
      daemon.hostActions.ask(hookAction, signal),
    ).rejects.toMatchObject({ payload: { kind: 'unavailable' } });
    expect(older.items).toHaveLength(0);

    const current = attach('run-1', 'owner-1', 2);
    expect(daemon.hostActions.available()).toBe(true);
    const asked = daemon.hostActions.ask(hookAction, signal);
    await settle();
    const item = current.items[0] as Item & {
      requestId: string;
      generation: number;
    };
    expect(item).toMatchObject({ step: 'hookAction', ...hookAction });
    await expect(
      call('core.initiatedWork.queue.resume', {
        requestId: item.requestId,
        generation: item.generation,
        answer: { status: 'queued' },
      }),
    ).rejects.toMatchObject({ payload: { kind: 'invalid_argument' } });
    const finished = {
      status: 'finished',
      result: { success: true, exitCode: 0, timedOut: false, durationMs: 2 },
      lines: ['Started workflow "Ship".'],
    };
    await expect(
      call('core.initiatedWork.queue.resume', {
        requestId: item.requestId,
        generation: item.generation,
        answer: finished,
      }),
    ).resolves.toEqual({ status: 'ack' });
    await expect(asked).resolves.toEqual(finished);
  });

  it('H1: fails a pending hook action typed when its owner leaves or is replaced, and never redelivers it', async () => {
    const signal = new AbortController().signal;
    const first = attach('run-1', 'owner-1', 2);
    const dropped = daemon.hostActions.ask(hookAction, signal);
    first.detach();
    await expect(dropped).rejects.toMatchObject({
      payload: {
        kind: 'unavailable',
        code: 'core.initiatedWork.hookQueue.ownerUnavailable',
      },
    });
    attach('run-1', 'owner-1', 2);
    const replaced = daemon.hostActions.ask(hookAction, signal);
    const next = attach('run-2', 'owner-2', 2);
    await expect(replaced).rejects.toMatchObject({
      payload: { code: 'core.initiatedWork.hookQueue.ownerUnavailable' },
    });
    await settle();
    expect(next.items.filter((item) => item.step === 'hookAction')).toEqual([]);
    // A stop while waiting settles the ask; a late answer is stale.
    const stop = new AbortController();
    const stopped = daemon.hostActions.ask(hookAction, stop.signal);
    await settle();
    const late = next.items.at(-1) as Item & {
      requestId: string;
      generation: number;
    };
    stop.abort();
    await expect(stopped).rejects.toThrow('Hook run cancelled.');
    await expect(
      call(
        'core.initiatedWork.queue.resume',
        {
          requestId: late.requestId,
          generation: late.generation,
          answer: { status: 'invalidated', message: 'late' },
        },
        'owner-2',
      ),
    ).resolves.toEqual({ status: 'stale' });
  });

  const terminalAction = { ...hookAction, kind: 'terminal' as const };
  type Asked = Item & { requestId: string; generation: number };
  const answer = (
    item: Asked,
    value: Record<string, unknown>,
    clientInstanceId = 'owner-1',
  ): Promise<Record<string, unknown>> =>
    call(
      'core.initiatedWork.queue.resume',
      {
        requestId: item.requestId,
        generation: item.generation,
        answer: value,
      },
      clientInstanceId,
    );
  const exited = {
    status: 'finished',
    result: {
      success: true,
      exitCode: 0,
      timedOut: false,
      durationMs: 5,
      output: 'a\r\nb\n',
    },
    lines: [],
  };

  it('H2 never sends a terminal hookAction below owner revision 3', async () => {
    const signal = new AbortController().signal;
    const terminalFrames = (items: Item[]): Item[] =>
      items.filter(
        (item) => item.step === 'hookAction' && item.kind === 'terminal',
      );
    // H2b advertises revision 3 (H3a: 4); an owner still opens below it.
    expect(daemon.module.schemaRevisions).toEqual({
      'core.initiatedWork.queue.hostRequests': 4,
      'core.initiatedWork.queue.resume': 3,
    });
    expect(daemon.hostActions.available('terminal')).toBe(false);
    await expect(
      daemon.hostActions.ask(terminalAction, signal),
    ).rejects.toMatchObject({
      payload: { code: 'core.initiatedWork.hookQueue.ownerUnavailable' },
    });
    for (const revision of [undefined, 2] as const) {
      const older = attach('run-1', 'owner-1', revision);
      expect(daemon.hostActions.available('terminal')).toBe(false);
      await expect(
        daemon.hostActions.ask(terminalAction, signal),
      ).rejects.toMatchObject({
        payload: { code: 'core.initiatedWork.hookQueue.ownerUnavailable' },
      });
      await settle();
      expect(terminalFrames(older.items)).toEqual([]);
      older.detach();
    }
    // A revision-2 owner still launches chats.
    const chatOwner = attach('run-1', 'owner-1', 2);
    expect(daemon.hostActions.available()).toBe(true);
    const chat = daemon.hostActions.ask(hookAction, signal);
    await settle();
    const chatAsk = chatOwner.items.at(-1) as Asked;
    expect(chatAsk).toMatchObject({ step: 'hookAction', kind: 'chat' });
    expect(chatAsk).not.toHaveProperty('cancel');
    // Terminal-only answers never fit a chat ask.
    for (const misfit of [
      { status: 'terminalOutput', sequence: 0, lines: ['x'] },
      { ...exited },
    ])
      await expect(answer(chatAsk, misfit)).rejects.toMatchObject({
        payload: { kind: 'invalid_argument' },
      });
    const plain = {
      ...exited,
      result: { success: true, exitCode: 0, timedOut: false, durationMs: 5 },
    };
    await expect(answer(chatAsk, plain)).resolves.toEqual({ status: 'ack' });
    await expect(chat).resolves.toEqual(plain);
    chatOwner.detach();

    // Positive control: an owner opened at revision 3 is asked once.
    const capable = attach('run-1', 'owner-1', 3);
    expect(daemon.hostActions.available('terminal')).toBe(true);
    const terminal = daemon.hostActions.ask(terminalAction, signal);
    await settle();
    expect(terminalFrames(capable.items)).toEqual([
      expect.objectContaining({ ...terminalAction, step: 'hookAction' }),
    ]);
    const asked = capable.items[0] as Asked;
    // A stale generation is not this ask.
    await expect(
      answer({ ...asked, generation: asked.generation - 1 }, exited),
    ).resolves.toEqual({ status: 'stale' });
    await expect(answer(asked, exited)).resolves.toEqual({ status: 'ack' });
    await expect(terminal).resolves.toEqual(exited);

    // Strict contracts: no other revision, kind, command, path or size.
    for (const revision of [1, 5, 2.5])
      expect(
        CoreHookQueueHostRequestsParamsSchema.safeParse({
          ownerRun: 'run-1',
          revision,
        }).success,
      ).toBe(false);
    const wire = { ...asked };
    for (const forged of [
      { kind: 'shell' },
      { command: 'rm -rf /' },
      { cwd: '/etc' },
      { path: '../x' },
      { cancel: false },
      { action: { type: 'shell', command: 'x' } },
    ])
      expect(
        CoreHookQueueHostRequestSchema.safeParse({ ...wire, ...forged })
          .success,
      ).toBe(false);
    const big = 'x'.repeat(262_145);
    for (const oversized of [
      { status: 'terminalOutput', sequence: 0, lines: Array(501).fill('') },
      { status: 'terminalOutput', sequence: 0, lines: [big, big] },
      { status: 'terminalOutput', sequence: -1, lines: ['x'] },
      { ...exited, result: { ...exited.result, output: big } },
    ])
      expect(CoreHookQueueHostAnswerSchema.safeParse(oversized).success).toBe(
        false,
      );
  });

  it('H2a: logs terminal output in order, acks a repeat once, refuses a gap and settles after the last write', async () => {
    const owner = attach('run-1', 'owner-1', 3);
    const logged: string[][] = [];
    let release: () => void = () => undefined;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    const asked = daemon.hostActions.ask(
      terminalAction,
      new AbortController().signal,
      async (lines) => {
        if (logged.length === 1) await held;
        logged.push([...lines]);
      },
    );
    await settle();
    const item = owner.items[0] as Asked;
    const output = (
      sequence: number,
      lines: string[],
    ): Promise<Record<string, unknown>> =>
      answer(item, { status: 'terminalOutput', sequence, lines });
    await expect(output(0, ['one', ''])).resolves.toEqual({ status: 'ack' });
    await expect(output(0, ['one', ''])).resolves.toEqual({ status: 'ack' });
    expect(logged).toEqual([['one', '']]);
    await expect(output(2, ['gap'])).rejects.toMatchObject({
      payload: { kind: 'invalid_argument' },
    });
    const second = output(1, ['two']);
    const finished = answer(item, exited);
    let settled = false;
    void asked.then(() => {
      settled = true;
    });
    await settle();
    // Nothing settles before the held write lands.
    expect(settled).toBe(false);
    release();
    await expect(second).resolves.toEqual({ status: 'ack' });
    await expect(finished).resolves.toEqual({ status: 'ack' });
    await expect(asked).resolves.toEqual(exited);
    expect(logged).toEqual([['one', ''], ['two']]);
    // After settlement the ask is gone.
    await expect(output(2, ['late'])).resolves.toEqual({ status: 'stale' });
    // Other steps never take terminal output.
    const chat = daemon.hostActions.ask(
      hookAction,
      new AbortController().signal,
    );
    await settle();
    await expect(
      answer(owner.items.at(-1) as Asked, {
        status: 'terminalOutput',
        sequence: 0,
        lines: ['x'],
      }),
    ).rejects.toMatchObject({ payload: { kind: 'invalid_argument' } });
    owner.detach();
    await expect(chat).rejects.toMatchObject({
      payload: { code: 'core.initiatedWork.hookQueue.ownerUnavailable' },
    });
  });

  it('H2a: a stop sends its owner one matching cancel and waits for the terminal to exit', async () => {
    const owner = attach('run-1', 'owner-1', 3);
    const stop = new AbortController();
    const asked = daemon.hostActions.ask(terminalAction, stop.signal);
    await settle();
    const item = owner.items[0] as Asked;
    stop.abort();
    stop.abort();
    await settle();
    expect(owner.items).toEqual([item, { ...item, cancel: true }]);
    let settled = false;
    void asked.then(() => {
      settled = true;
    });
    await settle();
    expect(settled).toBe(false);
    const closed = {
      status: 'finished',
      result: {
        success: false,
        exitCode: null,
        timedOut: false,
        durationMs: 9,
      },
      lines: [],
    };
    await expect(answer(item, closed)).resolves.toEqual({ status: 'ack' });
    await expect(asked).resolves.toEqual(closed);
    // Stopped before it was asked: nothing is sent.
    const early = new AbortController();
    early.abort();
    await expect(
      daemon.hostActions.ask(terminalAction, early.signal),
    ).rejects.toThrow('Hook run cancelled.');
    expect(owner.items).toHaveLength(2);
  });

  it('H2a: a terminal fails typed when its owner leaves, is replaced or cannot take its cancel, and is never asked again', async () => {
    const typed = {
      payload: {
        kind: 'unavailable',
        code: 'core.initiatedWork.hookQueue.ownerUnavailable',
      },
    };
    const first = attach('run-1', 'owner-1', 3);
    const dropped = daemon.hostActions.ask(
      terminalAction,
      new AbortController().signal,
    );
    first.detach();
    await expect(dropped).rejects.toMatchObject(typed);

    attach('run-1', 'owner-1', 3);
    const replaced = daemon.hostActions.ask(
      terminalAction,
      new AbortController().signal,
    );
    const next = attach('run-2', 'owner-2', 3);
    await expect(replaced).rejects.toMatchObject(typed);
    await settle();
    expect(next.items.filter((item) => item.step === 'hookAction')).toEqual([]);
    next.detach();

    let open = true;
    const busy = attach('run-2', 'owner-2', 3, () => open);
    const stop = new AbortController();
    const unsent = daemon.hostActions.ask(terminalAction, stop.signal);
    await settle();
    const item = busy.items[0] as Asked;
    open = false;
    stop.abort();
    await expect(unsent).rejects.toMatchObject(typed);
    // Its late answer is stale.
    open = true;
    await expect(answer(item, exited, 'owner-2')).resolves.toEqual({
      status: 'stale',
    });
    // An ask its owner cannot take is not held for a later one.
    open = false;
    await expect(
      daemon.hostActions.ask(terminalAction, new AbortController().signal),
    ).rejects.toMatchObject(typed);
    open = true;
    const later = attach('run-3', 'owner-3', 3);
    await settle();
    expect(later.items.filter((entry) => entry.step === 'hookAction')).toEqual(
      [],
    );
  });

  it('H2a: a takeover stops the old owner terminal, and a lost or failed write never settles it as finished', async () => {
    const typed = {
      payload: { code: 'core.initiatedWork.hookQueue.ownerUnavailable' },
    };
    const old = attach('run-1', 'owner-1', 3);
    const taken = daemon.hostActions.ask(
      terminalAction,
      new AbortController().signal,
    );
    await settle();
    const first = old.items[0] as Asked;
    const current = attach('run-2', 'owner-2', 3);
    await expect(taken).rejects.toMatchObject(typed);
    expect(old.items).toEqual([first, { ...first, cancel: true }]);

    // A repeat waits for the first write; a failed write fails the ask.
    let fail: (error: Error) => void = () => undefined;
    const failing = daemon.hostActions.ask(
      terminalAction,
      new AbortController().signal,
      () =>
        new Promise<void>((_resolve, reject) => {
          fail = reject;
        }),
    );
    await settle();
    const item = current.items.at(-1) as Asked;
    const output = { status: 'terminalOutput', sequence: 0, lines: ['x'] };
    const sent = answer(item, output, 'owner-2');
    const repeat = answer(item, output, 'owner-2');
    let early = false;
    void repeat.then(() => {
      early = true;
    });
    await settle();
    expect(early).toBe(false);
    fail(new Error('disk full'));
    await expect(failing).rejects.toThrow('disk full');
    await expect(sent).resolves.toEqual({ status: 'stale' });
    await expect(repeat).resolves.toEqual({ status: 'stale' });
    await expect(answer(item, exited, 'owner-2')).resolves.toEqual({
      status: 'stale',
    });

    // The owner leaves while its last write drains: finished is stale.
    let land: () => void = () => undefined;
    const draining = daemon.hostActions.ask(
      terminalAction,
      new AbortController().signal,
      () =>
        new Promise<void>((resolve) => {
          land = resolve;
        }),
    );
    await settle();
    const last = current.items.at(-1) as Asked;
    const pendingWrite = answer(last, output, 'owner-2');
    await settle();
    const finishing = answer(last, exited, 'owner-2');
    await settle();
    current.detach();
    // H2b: it fails once the write under way lands.
    land();
    await expect(draining).rejects.toMatchObject(typed);
    await expect(pendingWrite).resolves.toEqual({ status: 'stale' });
    await expect(finishing).resolves.toEqual({ status: 'stale' });
  });

  it('H3a: sends the planned action only to an owner opened at revision 4', async () => {
    const planned = {
      ...hookAction,
      action: { type: 'chat' as const, prompt: 'review', model: 'm' },
    };
    const older = attach('run-1', 'owner-1', 3);
    void daemon.hostActions
      .ask(planned, new AbortController().signal)
      .catch(() => undefined);
    await settle();
    expect(older.items[0]).toMatchObject({ step: 'hookAction', ...hookAction });
    expect(older.items[0]).not.toHaveProperty('action');
    const current = attach('run-1', 'owner-1', 4);
    void daemon.hostActions
      .ask(planned, new AbortController().signal)
      .catch(() => undefined);
    await settle();
    expect(current.items[current.items.length - 1]).toMatchObject({
      step: 'hookAction',
      ...planned,
    });
  });

  it('H3a: a terminal batch whose run-log write fails stops the terminal and fails the ask', async () => {
    const owner = attach('run-1', 'owner-1', 3);
    const asked = daemon.hostActions.ask(
      terminalAction,
      new AbortController().signal,
      () => Promise.reject(new Error('disk full')),
    );
    const failed = expect(asked).rejects.toThrow('disk full');
    await settle();
    const item = owner.items[0] as Asked;
    await expect(
      answer(item, { status: 'terminalOutput', sequence: 0, lines: ['x'] }),
    ).resolves.toEqual({ status: 'stale' });
    await failed;
    expect(owner.items).toEqual([item, { ...item, cancel: true }]);
  });

  describe('CAN-9913 H2b: terminal owner loss', () => {
    it('H2b: an owner that leaves fails its terminal only after the write under way lands', async () => {
      const owner = attach('run-1', 'owner-1', 3);
      let land: () => void = () => undefined;
      const order: string[] = [];
      const asked = daemon.hostActions.ask(
        terminalAction,
        new AbortController().signal,
        () =>
          new Promise<void>((resolve) => {
            land = (): void => {
              order.push('written');
              resolve();
            };
          }),
      );
      asked.catch(() => order.push('failed'));
      await settle();
      const item = owner.items[0] as Asked;
      const write = answer(item, {
        status: 'terminalOutput',
        sequence: 0,
        lines: ['last'],
      });
      await settle();
      owner.detach();
      await settle();
      // The run does not move on while its last line is still being written.
      expect(order).toEqual([]);
      land();
      await expect(asked).rejects.toMatchObject({
        payload: { code: 'core.initiatedWork.hookQueue.ownerUnavailable' },
      });
      expect(order).toEqual(['written', 'failed']);
      await expect(write).resolves.toEqual({ status: 'stale' });
    });
  });

  it('H1b: records a manual run operation a hook chat can be claimed under, and ends it', async () => {
    attach('run-1');
    const openRun = daemon.hostActions.openRun;
    if (!openRun) throw new Error('The daemon records no manual runs.');
    const run = await openRun({
      origin: { kind: 'hook', sourceId: 'project:pr:create' },
      owner: { kind: 'system', id: 'local-desktop' },
      scope: { workspaceId: 'p', worktreeId: 'a' },
    });
    expect(await operations.get(run.operationId)).toMatchObject({
      kind: CORE_INITIATED_WORK_RUN_KIND,
      status: 'running',
      owner: { kind: 'system', id: 'local-desktop' },
    });
    await expect(
      call('core.initiatedWork.chatClaim.claim', {
        runOperationId: run.operationId,
        chatId: 'chat-1',
        userMessageId: 'msg-1',
        scope: { workspaceId: 'p', worktreeId: 'a' },
      }),
    ).resolves.toMatchObject({ claim: { status: 'claimed' } });
    const record = {
      disposition: 'ran' as const,
      gates: [],
      artifacts: [{ kind: 'runLog' as const, id: 'run-1' }],
      result: { status: 'succeeded' as const, exitCode: 0, durationMs: 4 },
    };
    await run.finish(record);
    expect(await operations.get(run.operationId)).toMatchObject({
      status: 'completed',
      outcome: record,
    });
    const stopped = await openRun({
      origin: { kind: 'hook', sourceId: 'project:pr:create' },
      owner: { kind: 'system', id: 'local-desktop' },
      scope: { workspaceId: 'p', worktreeId: 'a' },
    });
    await stopped.finish(null);
    expect(await operations.get(stopped.operationId)).toMatchObject({
      status: 'cancelled',
    });
  });

  it('refuses an older desktop that still claims the moved kinds', async () => {
    await expect(
      operations.registerOwnerDomains(
        [
          {
            domain: 'core.initiatedWork.hookQueue',
            kinds: ['core.initiatedWork.queuedHookChat'],
            restartClass: 'resumable',
          },
        ],
        { ownerRun: 'old-desktop' },
      ),
    ).rejects.toThrow('claimed by both');
  });
});

/*
 * CAN-9909 H1: `hookRun.start` with an admitted automatic `firing` runs the
 * command hook under the caller's operation, carries the caller's trigger
 * variables, and needs a PR snapshot only when the firing has one. The
 * daemon runner's file and process seams are mocked for this block only.
 */
describe('daemon hookRun.start firing (CAN-9909 H1)', () => {
  interface FakeScriptRequest {
    readonly script: string;
    readonly env: Record<string, string>;
    readonly onChunk: (lines: string[]) => void;
  }

  interface FakeScriptOutcome {
    readonly success: boolean;
    readonly exitCode: number;
    readonly output: string;
    readonly timedOut: boolean;
    readonly durationMs: number;
  }

  const sourceHooks: { current: Record<string, unknown[]> } = { current: {} };
  /** The local config's hooks, overlays included, bound as stored (H3a). */
  const localHooks: { current?: Record<string, unknown[]> } = {};
  const spawned: Array<{ script: string; env: Record<string, string> }> = [];
  /** Scripted outcomes, in order; a success once they run out. */
  const outcomes: Array<Partial<FakeScriptOutcome>> = [];

  let createDaemonHookRunsService: typeof DaemonHookRunsModule.createDaemonHookRunsService;

  beforeAll(async () => {
    await jest.isolateModulesAsync(async () => {
      jest.doMock(
        '../daemon-hook-sources',
        (): Record<string, unknown> => ({
          ...jest.requireActual<Record<string, unknown>>(
            '../daemon-hook-sources',
          ),
          createDaemonHookSourceHost: (): {
            readLayers: () => Promise<Record<string, unknown>>;
          } => ({
            readLayers: (): Promise<Record<string, unknown>> =>
              Promise.resolve({
                layers: {
                  scope: 'project',
                  sourceHooks: sourceHooks.current,
                  localHooks: localHooks.current,
                },
                bindLocalHooks: () =>
                  Promise.resolve({ hooks: localHooks.current }),
              }),
          }),
        }),
      );

      jest.doMock(
        '../../w5/record-image-repositories',
        (): Record<string, unknown> => ({
          createW5RecordImageReaders: (): {
            manifest: () => { read: () => Promise<unknown> };
          } => ({
            manifest: (): { read: () => Promise<unknown> } => ({
              read: (): Promise<unknown> => Promise.resolve({}),
            }),
          }),
        }),
      );

      jest.doMock(
        '../../script/execution',
        (): Record<string, unknown> => ({
          ...jest.requireActual<Record<string, unknown>>(
            '../../script/execution',
          ),
          runScriptProcess: (
            _host: unknown,
            _registry: unknown,
            request: FakeScriptRequest,
          ): Promise<FakeScriptOutcome> => {
            spawned.push({ script: request.script, env: request.env });
            request.onChunk(['ran']);
            return Promise.resolve({
              success: true,
              exitCode: 0,
              output: 'ran',
              timedOut: false,
              durationMs: 5,
              ...outcomes.shift(),
            });
          },
        }),
      );

      ({ createDaemonHookRunsService } = await import('../daemon-hook-runs'));
    });
  });

  const workspaceId = 'ws-firing';
  const worktreeId = 'wt-firing';
  let dataRoot: string;

  const context = {
    caller: { principalId: 'local-desktop-user', clientInstanceId: 'main' },
    execution: {
      childEnvironment: {
        PATH: '/usr/bin',
        CANOPY_WORKTREE_PRECOMMIT_FAILURE_ERROR: 'lint failed',
      },
    },
  } as unknown as CanopyHandlerContext;

  /** The services a test built, drained before its data root goes. */
  const services: DaemonHookRunsService[] = [];
  function service(hostActions?: DaemonHookHostActions): DaemonHookRunsService {
    const built = createDaemonHookRunsService({
      ...(hostActions && { hostActions }),
      dataRoot,
      canopyJson: {} as never,
      normalizer: {
        normalizeWorkspaceConfig: () => ({
          config: { type: 'single-repo', repos: [] },
        }),
      } as never,
      processHost: {} as never,
      environment: {},
    });
    services.push(built);
    return built;
  }

  function worktreeDataDir(): string {
    return join(
      dataRoot,
      'workspaces',
      workspaceId,
      'worktree-data',
      worktreeStorageKey(workspaceId, worktreeId),
    );
  }

  async function seedPrSnapshot(): Promise<void> {
    const { currentSnapshotPath } = githubPrStateSnapshotPaths(
      worktreeDataDir(),
      'project-root',
    );
    await mkdir(join(currentSnapshotPath, '..'), { recursive: true });
    await writeFile(
      currentSnapshotPath,
      JSON.stringify({
        branch: { headRefName: 'feat/h1', baseRefName: 'develop' },
        repository: { owner: 'acme', name: 'app', fullName: 'acme/app' },
        pr: { number: 7, htmlUrl: 'https://github.com/acme/app/pull/7' },
      }),
    );
  }

  async function runMeta(runId: string): Promise<Record<string, unknown>> {
    return JSON.parse(
      await readFile(
        join(worktreeDataDir(), 'hook-invocations', runId, 'meta.json'),
        'utf8',
      ),
    ) as Record<string, unknown>;
  }

  function startParams(
    triggerName: string,
    runId: string,
    firing?: CoreHookRunStartParams['firing'],
  ): CoreHookRunStartParams {
    return CoreHookRunStartParamsSchema.parse({
      runId,
      target: { kind: 'project', workspaceId, worktreeId },
      triggerName,
      timeoutSeconds: 30,
      ...(firing ? { firing } : {}),
      _meta: { idempotencyKey: `key-${runId}` },
    });
  }

  beforeEach(async () => {
    dataRoot = await mkdtemp(join(tmpdir(), 'hook-firing-'));
    spawned.length = 0;
    outcomes.length = 0;
    localHooks.current = undefined;
    sourceHooks.current = {
      'pr:create': [{ type: 'command', command: 'echo pr' }],
      'worktree:precommit-failure': [{ type: 'command', command: 'echo fix' }],
    };
  });

  afterEach(async () => {
    const root = dataRoot;
    // A command's output chunk is logged fire-and-forget, so its meta
    // rewrite (tmp file + rename) can land after `start` settles and race
    // the `rm` below (ENOTEMPTY). `list` waits for the writes already queued
    // for each hook key it finds on disk, which covers that rewrite.
    const drained = await Promise.allSettled(
      services
        .splice(0)
        .map((built) => built.list({ workspaceId, worktreeId })),
    );
    await rm(root, { recursive: true, force: true });
    const failed = drained.find((result) => result.status === 'rejected');
    if (failed) throw failed.reason;
  });

  it('advertises the firing revision on hookRun.start', () => {
    expect(CORE_HOOK_RUN_FIRING_REVISION).toBe(2);
    expect(CORE_HOOK_RUN_MANUAL_FIRING_REVISION).toBe(3);
    expect(CORE_HOOK_RUN_GATE_OUTCOME_REVISION).toBe(4);
    expect(CORE_HOOK_RUN_SCHEMA_REVISIONS).toEqual({
      'core.initiatedWork.hookRun.start': 4,
    });
    expect(
      CORE_HOOK_RUN_INSTRUCTION_DEFINITIONS['core.initiatedWork.hookRun.start']
        .version,
    ).toBe(3);
  });

  it('G1: runs an automatic PR firing under the caller operation with the PR env', async () => {
    await seedPrSnapshot();
    const result = await service().start(
      startParams('pr:create', 'run-pr', {
        invocation: 'automatic',
        operationId: 'op-accepted-1',
        pullRequest: true,
      }),
      context,
    );
    expect(result.runId).toBe('run-pr');
    expect(result.result.success).toBe(true);
    expect(spawned).toHaveLength(1);
    expect(spawned[0]?.env.CANOPY_PR_NUMBER).toBe('7');
    expect(spawned[0]?.env.CANOPY_PR_CURRENT_FILE).toContain(
      join('hook-invocations', 'run-pr', 'snapshots', 'current.json'),
    );
    const meta = await runMeta('run-pr');
    expect(meta.invocation).toBe('automatic');
    expect(meta.operationId).toBe('op-accepted-1');
    expect(meta.status).toBe('success');
  });

  it('runs a firing without a PR, carrying the caller variables and no PR env', async () => {
    const result = await service().start(
      startParams('worktree:precommit-failure', 'run-precommit', {
        invocation: 'automatic',
        operationId: 'op-precommit',
        pullRequest: false,
      }),
      context,
    );
    expect(result.result.success).toBe(true);
    expect(spawned[0]?.env.CANOPY_WORKTREE_PRECOMMIT_FAILURE_ERROR).toBe(
      'lint failed',
    );
    expect(spawned[0]?.env.CANOPY_PR_NUMBER).toBeUndefined();
    expect(spawned[0]?.env.CANOPY_PR_CURRENT_FILE).toBeUndefined();
    expect(
      await readdir(
        join(worktreeDataDir(), 'hook-invocations', 'run-precommit'),
      ),
    ).not.toContain('snapshots');
    expect((await runMeta('run-precommit')).operationId).toBe('op-precommit');
  });

  it('still refuses a PR firing without a snapshot before any log or spawn', async () => {
    await expect(
      service().start(
        startParams('pr:create', 'run-nopr', {
          invocation: 'automatic',
          operationId: 'op-nopr',
          pullRequest: true,
        }),
        context,
      ),
    ).rejects.toMatchObject({
      payload: { code: 'core.initiatedWork.hookRun.noActivePr' },
    });
    expect(spawned).toHaveLength(0);
  });

  /** An attached revision-2 owner that answers each ask in turn. */
  function owner(
    answers: Array<CoreHookQueueHostAnswer | Error> = [],
    available = true,
  ): DaemonHookHostActions & { asked: DaemonHookActionRequest[] } {
    const asked: DaemonHookActionRequest[] = [];
    return {
      asked,
      available: () => available,
      ask: (request) => {
        asked.push(request);
        const answer = answers.shift() ?? {
          status: 'finished',
          result: {
            success: true,
            exitCode: 0,
            timedOut: false,
            durationMs: 3,
          },
          lines: [`launched ${request.kind}`],
        };
        return answer instanceof Error
          ? Promise.reject(answer)
          : Promise.resolve(answer);
      },
    };
  }
  const firing = (operationId: string): CoreHookRunStartParams['firing'] => ({
    invocation: 'automatic',
    operationId,
    pullRequest: true,
  });
  async function runLog(runId: string): Promise<string> {
    return readFile(
      join(worktreeDataDir(), 'hook-invocations', runId, 'output.log'),
      'utf8',
    ).catch(() => '');
  }

  it('G4: runs a mixed firing, asking the owner to launch its chat after the command', async () => {
    sourceHooks.current = {
      'pr:create': [
        { type: 'command', command: 'echo a' },
        { type: 'chat', prompt: 'review' },
      ],
    };
    await seedPrSnapshot();
    const host = owner();
    const result = await service(host).start(
      startParams('pr:create', 'run-mixed', firing('op-mixed')),
      context,
    );
    expect(result.result).toMatchObject({ success: true, exitCode: 0 });
    expect(spawned.map(({ script }) => script)).toEqual(['echo a']);
    expect(host.asked).toEqual([
      {
        kind: 'chat',
        runOperationId: 'op-mixed',
        actionIndex: 1,
        runId: 'run-mixed',
        hookKey: 'project:pr:create',
        scope: { workspaceId, worktreeId },
        action: { type: 'chat', prompt: 'review' },
      },
    ]);
    const meta = await runMeta('run-mixed');
    expect(meta).toMatchObject({ operationId: 'op-mixed', status: 'success' });
  });

  it('H3a: plans the action main resolves, local overlays applied', async () => {
    const SELECTIONS = { collectionIds: ['c'], skillRefs: [], pluginRefs: [] };
    sourceHooks.current = {
      'pr:create': [
        { type: 'command', command: 'echo a' },
        { type: 'chat', prompt: 'review' },
      ],
    };
    // Overlay-only local entries: a plugin selection and an execution context
    // for the unchanged source chat, as source-control setup keeps them.
    localHooks.current = {
      'pr:create': [
        {
          type: 'chat',
          prompt: 'review',
          pluginSelections: SELECTIONS,
          localPluginSelectionOverlay: true,
          localPluginSelectionOverlayKey: 'chat:review',
        },
        {
          type: 'chat',
          prompt: 'review',
          executionContext: 'personal',
          localExecutionContextOverlay: true,
        },
      ],
    };
    await seedPrSnapshot();
    const host = owner();
    const result = await service(host).start(
      startParams('pr:create', 'run-overlay', firing('op-overlay')),
      context,
    );
    expect(result.result).toMatchObject({ success: true, exitCode: 0 });
    // The source command runs, not dropped behind the overlay entries.
    expect(spawned.map(({ script }) => script)).toEqual(['echo a']);
    expect(
      host.asked.map(({ actionIndex, action }) => [actionIndex, action]),
    ).toEqual([
      [
        1,
        {
          type: 'chat',
          prompt: 'review',
          pluginSelections: SELECTIONS,
          executionContext: 'personal',
        },
      ],
    ]);
  });

  it('H3a: a chat too large to carry whole keeps its gate and goes with its digest', async () => {
    const big = {
      type: 'chat',
      prompt: 'x'.repeat(40_000),
      'if-command': 'true',
    };
    sourceHooks.current = { 'pr:create': [big] };
    await seedPrSnapshot();
    const host = owner();
    const result = await service(host).start(
      startParams('pr:create', 'run-big', firing('op-big')),
      context,
    );
    expect(result.result).toMatchObject({ success: true });
    // The gate ran on the daemon before the ask.
    expect(spawned.map(({ script }) => script)).toEqual(['true']);
    expect(host.asked).toHaveLength(1);
    expect(host.asked[0]?.action).toEqual({
      type: 'chat',
      'if-command': 'true',
    });
    expect(host.asked[0]?.actionDigest).toBe(planHookAction(big).actionDigest);
    expect(host.asked[0]?.actionDigest).toMatch(/^[0-9a-f]{64}$/);
  });

  it('H3a: an if-command too large for the wire still gates the chat (fails closed)', async () => {
    // Over the 32,768-char wire bound: the planned action drops the gate.
    const gate = `exit 2 # ${'x'.repeat(40_000)}`;
    const big = { type: 'chat', prompt: 'review', 'if-command': gate };
    expect(planHookAction(big).action).not.toHaveProperty('if-command');
    sourceHooks.current = { 'pr:create': [big] };
    await seedPrSnapshot();
    outcomes.push({ success: false, exitCode: 2, output: '' });
    const host = owner();
    const stopped = await service(host).start(
      startParams('pr:create', 'run-big-stop', firing('op-big-stop')),
      context,
    );
    expect(spawned.map(({ script }) => script)).toEqual([gate]);
    expect(host.asked).toHaveLength(0);
    expect(stopped.result).toMatchObject({ stopped: true, exitCode: 2 });
    outcomes.push({ success: false, exitCode: 1, output: '' });
    const failed = await service(host).start(
      startParams('pr:create', 'run-big-fail', firing('op-big-fail')),
      context,
    );
    expect(host.asked).toHaveLength(0);
    expect(failed.result).toMatchObject({ success: false, exitCode: 1 });
  });

  it('G4b: launches a workflow action through the owner and logs its lines', async () => {
    sourceHooks.current = {
      'pr:create': [{ type: 'pipeline', source: 'project', id: 'ship' }],
    };
    await seedPrSnapshot();
    const host = owner([
      {
        status: 'finished',
        result: { success: true, exitCode: 0, timedOut: false, durationMs: 4 },
        lines: ['Started workflow "Ship".'],
      },
    ]);
    const result = await service(host).start(
      startParams('pr:create', 'run-pipe', firing('op-pipe')),
      context,
    );
    expect(result.result.success).toBe(true);
    expect(spawned).toHaveLength(0);
    expect(host.asked.map(({ kind }) => kind)).toEqual(['pipeline']);
    const log = await runLog('run-pipe');
    expect(log).toContain('Workflow action (project/ship)');
    expect(log).toContain('Started workflow "Ship".');
  });

  it('G4c: runs the chat if-command gate on the daemon; exit 2 stops the hook before any ask', async () => {
    sourceHooks.current = {
      'pr:create': [
        { type: 'chat', prompt: 'review', 'if-command': 'exit 2' },
        { type: 'command', command: 'echo never' },
      ],
    };
    await seedPrSnapshot();
    outcomes.push({ success: false, exitCode: 2, output: '' });
    const host = owner();
    const result = await service(host).start(
      startParams('pr:create', 'run-gate', firing('op-gate')),
      context,
    );
    expect(spawned.map(({ script }) => script)).toEqual(['exit 2']);
    expect(host.asked).toHaveLength(0);
    expect(result.result).toMatchObject({
      success: false,
      stopped: true,
      exitCode: 2,
    });
    expect(await runMeta('run-gate')).toMatchObject({
      stoppedBy: 'commandGate',
    });
  });

  it('H3a: returns the command gate that ended an automatic run only when asked for it', async () => {
    await seedPrSnapshot();
    const gated = (gate: string): void => {
      sourceHooks.current = {
        'pr:create': [
          { type: 'command', command: 'echo a' },
          { type: 'chat', prompt: 'review', 'if-command': gate },
        ],
      };
    };
    const start = (
      runId: string,
      gateOutcome?: true,
    ): Promise<CoreHookRunStartResult> =>
      service(owner()).start(
        CoreHookRunStartParamsSchema.parse({
          ...startParams('pr:create', runId, firing(`op-${runId}`)),
          ...(gateOutcome && { gateOutcome }),
        }),
        context,
      );
    gated('exit 2');
    outcomes.push({}, { success: false, exitCode: 2, output: 'no review' });
    expect(await start('run-g1', true)).toMatchObject({
      gate: { actionIndex: 1, decision: 'skipped', message: 'no review' },
    });
    outcomes.push({}, { success: false, exitCode: 2, output: '' });
    expect(await start('run-g2')).not.toHaveProperty('gate');
    gated('exit 1');
    outcomes.push({}, { success: false, exitCode: 1, output: '' });
    expect((await start('run-g3', true)).gate).toEqual({
      actionIndex: 1,
      decision: 'failed',
      message: 'Chat if-command failed with exit code 1.',
    });
    // A gate that passed is recorded by main when it launches the chat.
    gated('true');
    expect(await start('run-g4', true)).not.toHaveProperty('gate');
  });

  it('G4d: an owner that leaves mid-run fails the action typed and starts nothing after it', async () => {
    sourceHooks.current = {
      'pr:create': [
        { type: 'chat', prompt: 'review' },
        { type: 'command', command: 'echo after' },
      ],
    };
    await seedPrSnapshot();
    const { CanopyOperationError } = await import('../../../runtime/errors');
    const left = new CanopyOperationError({
      kind: 'unavailable',
      code: 'core.initiatedWork.hookQueue.ownerUnavailable',
      message: 'The desktop is not attached to the hook queue.',
      retry: { kind: 'same_request', delayMs: 1_000 },
    });
    const result = await service(owner([left])).start(
      startParams('pr:create', 'run-left', firing('op-left')),
      context,
    );
    expect(result.result).toMatchObject({
      success: false,
      stopped: false,
      output: 'The desktop is not attached to the hook queue.',
    });
    expect(spawned).toHaveLength(0);
    expect(await runMeta('run-left')).toMatchObject({ status: 'failed' });
  });

  it('G4e: an invalidated answer fails the action with its message', async () => {
    sourceHooks.current = { 'pr:create': [{ type: 'chat', prompt: 'review' }] };
    await seedPrSnapshot();
    const result = await service(
      owner([{ status: 'invalidated', message: 'Not running here.' }]),
    ).start(startParams('pr:create', 'run-inv', firing('op-inv')), context);
    expect(result.result).toMatchObject({
      success: false,
      output: 'Not running here.',
    });
  });

  it('G4f: keeps refusing hostActionRequired before any log or spawn without a launching owner, for a manual run, and for an interactive terminal (R5)', async () => {
    await seedPrSnapshot();
    const cases: Array<{
      hooks: unknown[];
      host?: DaemonHookHostActions;
      firing?: CoreHookRunStartParams['firing'];
    }> = [
      // Older desktop: no owner opened the stream at revision 2.
      {
        hooks: [{ type: 'chat', prompt: 'review' }],
        host: owner([], false),
        firing: firing('op-r5'),
      },
      // Older daemon wiring: no host actions at all.
      { hooks: [{ type: 'chat', prompt: 'review' }], firing: firing('op-r5') },
      // A manual run holds no run operation in main.
      {
        hooks: [{ type: 'pipeline', source: 'project', id: 'ship' }],
        host: owner(),
      },
      // H2b: an owner below revision 3 runs no terminal, even after a
      // plain command; a revision-3 owner runs it (CAN-9913 H2b block).
      {
        hooks: [
          { type: 'command', command: 'echo a' },
          { type: 'command', command: 'vim', interactive: true },
        ],
        host: { ...owner(), available: (kind) => kind !== 'terminal' },
        firing: firing('op-tty'),
      },
    ];
    for (const [index, entry] of cases.entries()) {
      sourceHooks.current = { 'pr:create': entry.hooks };
      await expect(
        service(entry.host).start(
          startParams('pr:create', `run-r5-${index}`, entry.firing),
          context,
        ),
      ).rejects.toMatchObject({
        payload: { code: 'core.initiatedWork.hookRun.hostActionRequired' },
      });
      // H2b: no run log either.
      expect(await runLog(`run-r5-${index}`)).toBe('');
    }
    expect(spawned).toHaveLength(0);
  });

  /** A launching owner whose daemon records manual runs (CAN-9913 H1b). */
  function manualOwner(
    answers: Array<CoreHookQueueHostAnswer | Error> = [],
  ): DaemonHookHostActions & {
    asked: DaemonHookActionRequest[];
    opened: unknown[];
    finished: unknown[];
  } {
    const opened: unknown[] = [];
    const finished: unknown[] = [];
    return {
      ...owner(answers),
      opened,
      finished,
      openRun: (run): Promise<DaemonHookManualRun> => {
        opened.push(run);
        return Promise.resolve({
          operationId: 'op-manual',
          finish: (record) => {
            finished.push(record);
            return Promise.resolve();
          },
        });
      },
    };
  }
  const manualFiring = (
    projectOwner:
      | { kind: 'personal' }
      | { kind: 'organization'; organizationId: string } = {
      kind: 'personal',
    },
  ): CoreHookRunStartParams['firing'] => ({
    invocation: 'manual',
    projectOwner,
  });

  it('H1b: a manual chat run records its run operation and asks the owner to launch the chat under it', async () => {
    sourceHooks.current = {
      'pr:create': [
        { type: 'command', command: 'echo a' },
        { type: 'chat', prompt: 'review' },
      ],
    };
    await seedPrSnapshot();
    const host = manualOwner();
    const result = await service(host).start(
      startParams('pr:create', 'run-mchat', manualFiring()),
      context,
    );
    expect(result.result).toMatchObject({ success: true, exitCode: 0 });
    expect(spawned.map(({ script }) => script)).toEqual(['echo a']);
    expect(host.opened).toEqual([
      {
        origin: {
          kind: 'hook',
          sourceId: 'project:pr:create',
          context: {
            triggerName: 'pr:create',
            target: 'project',
            invocation: 'manual',
            pause: 'bypass',
            projectOwner: { kind: 'personal' },
          },
        },
        owner: { kind: 'system', id: 'local-desktop' },
        scope: { workspaceId, worktreeId },
      },
    ]);
    expect(host.asked).toEqual([
      {
        kind: 'chat',
        runOperationId: 'op-manual',
        actionIndex: 1,
        runId: 'run-mchat',
        hookKey: 'project:pr:create',
        scope: { workspaceId, worktreeId },
        action: { type: 'chat', prompt: 'review' },
      },
    ]);
    expect(await runMeta('run-mchat')).toMatchObject({
      invocation: 'manual',
      operationId: 'op-manual',
      status: 'success',
    });
    expect(host.finished).toEqual([
      {
        disposition: 'ran',
        gates: [],
        artifacts: [{ kind: 'runLog', id: 'run-mchat' }],
        result: { status: 'succeeded', exitCode: 0, durationMs: 3 },
      },
    ]);
  });

  it('H3a: a manual run records its command gates on its run operation', async () => {
    sourceHooks.current = {
      'pr:create': [
        { type: 'chat', prompt: 'review', 'if-command': 'true' },
        { type: 'chat', prompt: 'again', 'if-command': 'exit 2' },
      ],
    };
    await seedPrSnapshot();
    outcomes.push({}, { success: false, exitCode: 2, output: '' });
    const host = manualOwner();
    await service(host).start(
      startParams('pr:create', 'run-mgate', manualFiring()),
      context,
    );
    const decidedAt: unknown = expect.any(String);
    expect(host.finished).toEqual([
      expect.objectContaining({
        disposition: 'skipped',
        gates: [
          {
            gate: 'commandGate',
            decision: 'passed',
            actionIndex: 0,
            decidedAt,
          },
          {
            gate: 'commandGate',
            decision: 'skipped',
            actionIndex: 1,
            decidedAt,
            message:
              'Chat if-command exited with code 2 and intentionally stopped the hook.',
          },
        ],
      }),
    ]);
  });

  it('H1b: a manual workflow run asks the owner under an organization-owned run operation', async () => {
    sourceHooks.current = {
      'pr:create': [{ type: 'pipeline', source: 'project', id: 'ship' }],
    };
    await seedPrSnapshot();
    const host = manualOwner();
    const result = await service(host).start(
      startParams(
        'pr:create',
        'run-mpipe',
        manualFiring({ kind: 'organization', organizationId: 'org-1' }),
      ),
      context,
    );
    expect(result.result.success).toBe(true);
    expect(spawned).toHaveLength(0);
    expect(host.opened).toMatchObject([
      { owner: { kind: 'organization', id: 'org-1' } },
    ]);
    expect(host.asked).toMatchObject([
      { kind: 'pipeline', runOperationId: 'op-manual', actionIndex: 0 },
    ]);
  });

  it('H1b: an owner that leaves mid-run fails a manual run typed, runs nothing in its place and ends its operation failed', async () => {
    sourceHooks.current = {
      'pr:create': [
        { type: 'chat', prompt: 'review' },
        { type: 'command', command: 'echo after' },
      ],
    };
    await seedPrSnapshot();
    const { CanopyOperationError } = await import('../../../runtime/errors');
    const host = manualOwner([
      new CanopyOperationError({
        kind: 'unavailable',
        code: 'core.initiatedWork.hookQueue.ownerUnavailable',
        message: 'The desktop is not attached to the hook queue.',
        retry: { kind: 'same_request', delayMs: 1_000 },
      }),
    ]);
    const result = await service(host).start(
      startParams('pr:create', 'run-mleft', manualFiring()),
      context,
    );
    expect(result.result).toMatchObject({
      success: false,
      stopped: false,
      output: 'The desktop is not attached to the hook queue.',
    });
    expect(spawned).toHaveLength(0);
    expect(await runMeta('run-mleft')).toMatchObject({ status: 'failed' });
    expect(host.finished).toMatchObject([
      { disposition: 'ran', result: { status: 'failed', exitCode: 1 } },
    ]);
  });

  it('H1b: keeps refusing a manual chat hostActionRequired, with no operation, where the daemon cannot record or launch it (R5), and keeps command-only manual runs operation-free', async () => {
    await seedPrSnapshot();
    const chat = [{ type: 'chat', prompt: 'review' }];
    const noOpenRun = owner();
    const away = { ...manualOwner(), available: (): boolean => false };
    const tty = {
      ...manualOwner(),
      available: (kind?: string): boolean => kind !== 'terminal',
    };
    for (const [index, [hooks, host]] of (
      [
        [chat, noOpenRun],
        [chat, away],
        [[{ type: 'command', command: 'vim', interactive: true }], tty],
      ] as const
    ).entries()) {
      sourceHooks.current = { 'pr:create': [...hooks] };
      await expect(
        service(host).start(
          startParams('pr:create', `run-mr5-${index}`, manualFiring()),
          context,
        ),
      ).rejects.toMatchObject({
        payload: { code: 'core.initiatedWork.hookRun.hostActionRequired' },
      });
    }
    expect(spawned).toHaveLength(0);
    expect([...away.opened, ...tty.opened]).toEqual([]);

    sourceHooks.current = {
      'pr:create': [{ type: 'command', command: 'echo c' }],
    };
    const commands = manualOwner();
    await service(commands).start(
      startParams('pr:create', 'run-mcmd', manualFiring()),
      context,
    );
    expect(commands.opened).toEqual([]);
    expect(await runMeta('run-mcmd')).toMatchObject({ invocation: 'manual' });
    expect((await runMeta('run-mcmd')).operationId).toBeUndefined();
  });

  it('H1b: the manual firing schema needs the saved owner and takes no operation', () => {
    const parse = (firing: unknown): boolean =>
      CoreHookRunStartParamsSchema.safeParse({
        target: { kind: 'project', workspaceId, worktreeId },
        triggerName: 'pr:create',
        firing,
        _meta: { idempotencyKey: 'k' },
      }).success;
    expect(parse(manualFiring())).toBe(true);
    expect(parse({ invocation: 'manual' })).toBe(false);
    expect(
      parse({
        invocation: 'manual',
        projectOwner: { kind: 'personal' },
        operationId: 'x',
      }),
    ).toBe(false);
  });

  describe('CAN-9913 H2b: interactive terminal actions run on the owner', () => {
    interface TerminalAsk {
      readonly request: DaemonHookActionRequest;
      readonly signal: AbortSignal;
      readonly output: (lines: string[]) => Promise<void>;
      readonly finish: (answer: CoreHookQueueHostAnswer | Error) => void;
    }
    /** A revision-3 owner whose terminals wait until the test ends them. */
    function terminalOwner<T extends ReturnType<typeof owner>>(
      base: T,
    ): T & { terminals: TerminalAsk[] } {
      const terminals: TerminalAsk[] = [];
      return {
        ...base,
        terminals,
        ask: (request, signal, onOutput) => {
          if (request.kind !== 'terminal') return base.ask(request, signal);
          base.asked.push(request);
          return new Promise((resolve, reject) => {
            terminals.push({
              request,
              signal,
              output: (lines) => onOutput?.(lines) ?? Promise.resolve(),
              finish: (answer) =>
                answer instanceof Error ? reject(answer) : resolve(answer),
            });
          });
        },
      };
    }
    const exit = (
      exitCode: number | null,
      success = exitCode === 0,
    ): CoreHookQueueHostAnswer => ({
      status: 'finished',
      result: {
        success,
        exitCode,
        timedOut: false,
        durationMs: 7,
        output: 'raw',
      },
      lines: [],
    });
    const waitFor = async (check: () => boolean): Promise<void> => {
      for (let index = 0; index < 400 && !check(); index++)
        await new Promise((resolve) => setTimeout(resolve, 5));
      expect(check()).toBe(true);
    };
    const tty = { type: 'command', command: 'vim', interactive: true };

    it('H2b: plain -> terminal -> workflow asks the owner once for the terminal, logs its lines in order and completes after exit, manual and automatic', async () => {
      await seedPrSnapshot();
      for (const manual of [false, true]) {
        sourceHooks.current = {
          'pr:create': [
            { type: 'command', command: 'echo a' },
            tty,
            { type: 'pipeline', source: 'project', id: 'ship' },
          ],
        };
        spawned.length = 0;
        const manualHost = manual ? manualOwner() : undefined;
        const host = terminalOwner(manualHost ?? owner());
        const runId = manual ? 'run-tty-m' : 'run-tty-a';
        const runs = service(host);
        const events: string[] = [];
        await runs.subscribeEvents({ workspaceId, worktreeId }, {
          emit: (event: { kind: string }) => {
            events.push(event.kind);
            return { epoch: 'e', sequence: events.length };
          },
          end: () => undefined,
        } as never);
        let done = false;
        const started = runs.start(
          startParams(
            'pr:create',
            runId,
            manual ? manualFiring() : firing('op-tty'),
          ),
          context,
        );
        void started.then(() => {
          done = true;
        });
        await waitFor(() => host.terminals.length === 1);
        const [terminal] = host.terminals;
        expect(terminal.request).toEqual({
          kind: 'terminal',
          runOperationId: manual ? 'op-manual' : 'op-tty',
          actionIndex: 1,
          runId,
          hookKey: 'project:pr:create',
          scope: { workspaceId, worktreeId },
          action: tty,
        });
        // The daemon spawns no terminal of its own.
        expect(spawned.map(({ script }) => script)).toEqual(['echo a']);
        await terminal.output(['first', '']);
        await terminal.output(['ünï 😀']);
        await new Promise((resolve) => setTimeout(resolve, 20));
        expect(done).toBe(false);
        terminal.finish(exit(0));
        const result = await started;
        expect(result.result).toMatchObject({ success: true, exitCode: 0 });
        expect(host.asked.map(({ kind }) => kind)).toEqual([
          'terminal',
          'pipeline',
        ]);
        expect(spawned).toHaveLength(1);
        const log = await runLog(runId);
        const at = (text: string): number => log.indexOf(text);
        expect(at('$ [2/3] vim')).toBeGreaterThan(at('echo a'));
        expect(at('first')).toBeGreaterThan(at('$ [2/3] vim'));
        expect(at('ünï 😀')).toBeGreaterThan(at('first'));
        expect(at('[3/3]')).toBeGreaterThan(at('ünï 😀'));
        expect(await runMeta(runId)).toMatchObject({ status: 'success' });
        expect(events.filter((kind) => kind === 'complete')).toHaveLength(1);
        if (manualHost)
          expect(manualHost.finished).toEqual([
            {
              disposition: 'ran',
              gates: [],
              artifacts: [{ kind: 'runLog', id: runId }],
              result: { status: 'succeeded', exitCode: 0, durationMs: 3 },
            },
          ]);
      }
    });

    it('H2b: maps a terminal exit 0, a failing exit (2 too), a closed terminal and a failed launch, and stops later actions unless it succeeded', async () => {
      await seedPrSnapshot();
      const cases: Array<[CoreHookQueueHostAnswer, Record<string, unknown>]> = [
        [exit(0), { success: true, exitCode: 0, output: 'raw' }],
        [
          exit(2),
          { success: false, stopped: false, exitCode: 2, output: 'raw' },
        ],
        [exit(null), { success: false, stopped: true, exitCode: null }],
        [
          { status: 'invalidated', message: 'The hook terminal failed.' },
          {
            success: false,
            stopped: false,
            exitCode: 1,
            output: 'The hook terminal failed.',
          },
        ],
      ];
      for (const [index, [answer, expected]] of cases.entries()) {
        sourceHooks.current = {
          'pr:create': [tty, { type: 'command', command: 'echo after' }],
        };
        spawned.length = 0;
        const host = terminalOwner(owner());
        const started = service(host).start(
          startParams('pr:create', `run-out-${index}`, firing(`op-${index}`)),
          context,
        );
        await waitFor(() => host.terminals.length === 1);
        host.terminals[0].finish(answer);
        const { result } = await started;
        if (index === 0) {
          // The last action's result wins.
          expect(result).toMatchObject({ success: true, output: 'ran' });
          expect(spawned.map(({ script }) => script)).toEqual(['echo after']);
          continue;
        }
        expect(result).toMatchObject(expected);
        expect(spawned).toEqual([]);
        const meta = await runMeta(`run-out-${index}`);
        expect(meta.stoppedBy).toBeUndefined();
        expect(meta.status).toBe(index === 2 ? 'cancelled' : 'failed');
      }
    });

    it('H2b: a daemon Stop reaches the terminal and wins over a success it races with', async () => {
      await seedPrSnapshot();
      sourceHooks.current = {
        'pr:create': [tty, { type: 'command', command: 'echo after' }],
      };
      const host = terminalOwner(owner());
      const runs = service(host);
      const started = runs.start(
        startParams('pr:create', 'run-stop', firing('op-stop')),
        context,
      );
      await waitFor(() => host.terminals.length === 1);
      const [terminal] = host.terminals;
      expect(terminal.signal.aborted).toBe(false);
      const stopping = runs.stop(
        {
          workspaceId,
          worktreeId,
          hookKey: 'project:pr:create',
          _meta: { idempotencyKey: 'stop-tty' },
        },
        context,
      );
      await waitFor(() => terminal.signal.aborted);
      terminal.finish(exit(0));
      await stopping;
      const { result } = await started;
      expect(result).toMatchObject({ success: false, stopped: true });
      expect(spawned).toEqual([]);
      expect(await runMeta('run-stop')).toMatchObject({ status: 'cancelled' });

      // Main may answer a Stop it saw first as invalidated: still cancelled.
      const racing = service(host);
      const again = racing.start(
        startParams('pr:create', 'run-stop-2', firing('op-stop-2')),
        context,
      );
      await waitFor(() => host.terminals.length === 2);
      const stopped = racing.stop(
        {
          workspaceId,
          worktreeId,
          hookKey: 'project:pr:create',
          _meta: { idempotencyKey: 'stop-tty-2' },
        },
        context,
      );
      await waitFor(() => host.terminals[1].signal.aborted);
      host.terminals[1].finish({
        status: 'invalidated',
        message: 'Hook run cancelled.',
      });
      await stopped;
      expect((await again).result).toMatchObject({
        success: false,
        stopped: true,
        exitCode: null,
      });
      expect(await runMeta('run-stop-2')).toMatchObject({
        status: 'cancelled',
      });
    });

    it('H2b: an owner lost mid-terminal fails the run typed after its lines, and nothing runs after it', async () => {
      await seedPrSnapshot();
      sourceHooks.current = {
        'pr:create': [tty, { type: 'command', command: 'echo after' }],
      };
      const { CanopyOperationError } = await import('../../../runtime/errors');
      const host = terminalOwner(owner());
      const started = service(host).start(
        startParams('pr:create', 'run-lost', firing('op-lost')),
        context,
      );
      await waitFor(() => host.terminals.length === 1);
      await host.terminals[0].output(['partial']);
      host.terminals[0].finish(
        new CanopyOperationError({
          kind: 'unavailable',
          code: 'core.initiatedWork.hookQueue.ownerUnavailable',
          message: 'The desktop is not attached to the hook queue.',
          retry: { kind: 'same_request', delayMs: 1_000 },
        }),
      );
      const { result } = await started;
      expect(result).toMatchObject({
        success: false,
        stopped: false,
        exitCode: 1,
        output: 'The desktop is not attached to the hook queue.',
      });
      expect(spawned).toEqual([]);
      const log = await runLog('run-lost');
      expect(log.indexOf('The desktop is not attached')).toBeGreaterThan(
        log.indexOf('partial'),
      );
      expect(await runMeta('run-lost')).toMatchObject({ status: 'failed' });
    });

    it('H3a: a terminal batch that cannot be written to the run log fails its ask', async () => {
      await seedPrSnapshot();
      sourceHooks.current = { 'pr:create': [tty] };
      const host = terminalOwner(owner());
      const started = service(host).start(
        startParams('pr:create', 'run-unwritable', firing('op-unwritable')),
        context,
      );
      await waitFor(() => host.terminals.length === 1);
      expect(host.asked[0]?.action).toEqual(tty);
      const logPath = join(
        worktreeDataDir(),
        'hook-invocations',
        'run-unwritable',
        'output.log',
      );
      await rm(logPath, { force: true });
      await mkdir(logPath);
      await expect(host.terminals[0].output(['lost'])).rejects.toThrow();
      host.terminals[0].finish(exit(0));
      await started;
    });
  });

  it('keeps a manual run manual, with no operation', async () => {
    await seedPrSnapshot();
    await service().start(startParams('pr:create', 'run-manual'), context);
    const meta = await runMeta('run-manual');
    expect(meta.invocation).toBe('manual');
    expect(meta.operationId).toBeUndefined();
  });

  it('rejects an unknown firing invocation at the schema', () => {
    expect(
      CoreHookRunStartParamsSchema.safeParse({
        target: { kind: 'project', workspaceId, worktreeId },
        triggerName: 'pr:create',
        firing: { invocation: 'manual', operationId: 'x', pullRequest: true },
        _meta: { idempotencyKey: 'k' },
      }).success,
    ).toBe(false);
  });
});
