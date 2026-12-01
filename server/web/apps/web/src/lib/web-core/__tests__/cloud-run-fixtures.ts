// The cloud run goldens' fixtures (CAN-6214): the run records' semantics in
// memory, a fake runner with the runner client's shape, and a client that
// drives a run's events stream as the push pump does.
import { randomUUID } from 'node:crypto';
import {
  CORE_PIPELINE_RUN_READ_QUERY_DEFINITIONS,
  OperationRecordSchema,
  WORKER_PIPELINE_INSTRUCTION_DEFINITIONS,
  WORKER_PIPELINE_QUERY_DEFINITIONS,
  isTerminalOperationStatus,
  type CanopyJsonValue,
  type CanopyStreamCursor,
  type CorePipelineArtifactReadParams,
  type CorePipelineArtifactReadResult,
  type CorePipelineStepLogReadParams,
  type CorePipelineStepLogReadResult,
  type OperationCancellation,
  type OperationOwner,
  type OperationStatus,
  type WorkerPipelineArtifact,
  type WorkerPipelineExecution,
  type WorkerPipelineExecutionDetail,
  type WorkerPipelineExecutionGetParams,
  type WorkerPipelineExecutionListParams,
  type WorkerPipelineExecutionListResult,
  type WorkerPipelineExecutionView,
} from '@canopy/protocol/canopy-core';
import type { WebCoreSession } from '../connections';
import {
  cloudRunReadOperations,
  createCloudRunReads,
  type CloudRunReadStore,
  type CloudRunReads,
} from '../cloud-run-reads';
import type { CloudRunWatcher } from '../cloud-run-watch';
import type { CloudRunRunner } from '../cloud-runner-registry';
import type { WebCoreStreamFrame } from '../operations';
import {
  WEB_CORE_PIPELINE_RUN_KIND,
  WebCoreRunRecordError,
  type WebCoreExecutionArtifactRecord,
  type WebCoreExecutionEventRecord,
  type WebCoreOperationUpdate,
  type WebCoreOperationView,
} from '../run-records';
import { outcome, webCoreTestSession } from './outcome';

export const ORG = '00000000-0000-4000-8000-00000000000a';
export const OTHER_ORG = '00000000-0000-4000-8000-00000000000b';
export const AT = '2026-11-10T10:00:00.000Z';
export const DOCUMENT = `name: Nightly
scope: global
on: dispatch
jobs:
  build:
    steps:
      - run: echo build
  test:
    needs: build
    strategy:
      matrix:
        node: [20, 22]
    steps:
      - run: echo test
`;

export function session(
  userId: number,
  organizations: readonly string[] = [],
): WebCoreSession {
  const base = webCoreTestSession(userId);
  return {
    ...base,
    user: { ...base.user, organizationExternalIds: [...organizations] },
  };
}

export interface Watcher {
  wake(): void;
}

/** The run records' semantics, in memory. */
/** A child run's kind, as its start records it (CAN-6868). */
function childKindOf(startParams: CanopyJsonValue | null): unknown {
  if (typeof startParams !== 'object' || startParams === null) return undefined;
  if (Array.isArray(startParams)) return undefined;
  const child = startParams.child;
  if (typeof child !== 'object' || child === null || Array.isArray(child))
    return undefined;
  return child.kind;
}

export class MemoryRuns implements CloudRunReadStore {
  readonly runs = new Map<string, WebCoreOperationView>();
  /** Runs a delegation names. */
  readonly dispatched = new Set<string>();
  readonly log = new Map<string, WebCoreExecutionEventRecord[]>();
  readonly artifacts = new Map<
    string,
    { operationId: string; record: WebCoreExecutionArtifactRecord }
  >();
  readonly objects = new Map<string, Uint8Array>();
  readonly watchers = new Map<string, Set<Watcher>>();
  private clock = Date.parse(AT);

  tick(): string {
    this.clock += 1000;
    return new Date(this.clock).toISOString();
  }

  add(
    owner: OperationOwner,
    overrides: {
      readonly status?: OperationStatus;
      /** A delegation names it: a runner took it. */
      readonly dispatched?: boolean;
      readonly definitionId?: string;
      /** A folder or worktree run's place (CAN-6672); global without. */
      readonly location?:
        | { readonly kind: 'cowork'; readonly projectId: string }
        | {
            readonly kind: 'worktree';
            readonly projectId: string;
            readonly worktreeId: string;
          };
      /** A child workflow's run (CAN-6868): its parent and its own start. */
      readonly child?: {
        readonly parentOperationId: string;
        readonly startParams: CanopyJsonValue;
      };
    } = {},
  ): WebCoreOperationView {
    const operationId = randomUUID();
    const at = this.tick();
    const view: WebCoreOperationView = {
      record: OperationRecordSchema.parse({
        operationId,
        kind: WEB_CORE_PIPELINE_RUN_KIND,
        status: overrides.status ?? 'queued',
        revision: 1,
        parentOperationId: overrides.child?.parentOperationId ?? null,
        rootOperationId:
          overrides.child === undefined
            ? operationId
            : (this.runs.get(overrides.child.parentOperationId)?.record
                .rootOperationId ?? operationId),
        authorityId: null,
        executionTargetId: null,
        runtimeDelegationId: null,
        scope: {},
        origin: { kind: 'client', sourceId: 'user:u-1' },
        owner,
        receipt: {
          idempotencyKey: `start-${operationId}`,
          acceptedAt: at,
          outcome: 'pending',
        },
        createdAt: at,
        updatedAt: at,
        completedAt: null,
        progress: null,
        outcome: null,
        error: null,
        cancellation: null,
        restart: null,
      }),
      statusReason: null,
      initiatorId: 'user:u-1',
      definition: { contentHash: 'c'.repeat(64), packageDigest: null },
      startParams: overrides.child?.startParams ?? {
        version: 1,
        definitionId: overrides.definitionId ?? 'shared:canopy-cloud:1',
        source: 'shared',
        owner: owner.kind === 'principal' ? 'personal' : `org:${owner.id}`,
        eventName: 'dispatch',
        inputs: {},
        runScope:
          overrides.location === undefined
            ? 'global'
            : overrides.location.kind === 'worktree'
              ? 'worktree'
              : 'directory',
        ...(overrides.location === undefined
          ? {}
          : { location: overrides.location }),
        document: DOCUMENT,
      },
      retainUntil: null,
    };
    this.runs.set(operationId, view);
    this.log.set(operationId, []);
    if (overrides.dispatched === true) this.dispatched.add(operationId);
    return view;
  }

  /** Records an event, as the events ingest does, and wakes its streams. */
  append(
    operationId: string,
    type: string,
    payload: CanopyJsonValue,
    extra: Partial<
      Pick<WebCoreExecutionEventRecord, 'jobId' | 'stepId' | 'stepLogIndex'>
    > = {},
  ): WebCoreExecutionEventRecord {
    const log = this.log.get(operationId) ?? [];
    const event: WebCoreExecutionEventRecord = {
      sequence: BigInt(log.length + 1),
      delegationId: 'delegation-1',
      leaseEpoch: 1,
      sourceRuntime: 'runner-1',
      sourceEventId: `event-${String(log.length + 1)}`,
      type,
      jobId: extra.jobId ?? null,
      stepId: extra.stepId ?? null,
      stepLogIndex: extra.stepLogIndex ?? null,
      payload,
      occurredAt: this.tick(),
    };
    log.push(event);
    this.log.set(operationId, log);
    this.wake(operationId);
    return event;
  }

  /** Stores a step log chunk and its output events, as the ingest does. */
  output(
    operationId: string,
    jobId: string,
    stepId: string,
    texts: readonly string[],
  ): void {
    const start = (this.log.get(operationId) ?? []).filter(
      (event) => event.stepId === stepId && event.stepLogIndex !== null,
    ).length;
    const artifactId = this.store(
      operationId,
      'step_log',
      jobId,
      stepId,
      texts
        .map((text) =>
          JSON.stringify({ stream: 'stdout', text, truncated: false }),
        )
        .join('\n') + '\n',
    );
    texts.forEach((text, line) =>
      this.append(
        operationId,
        'output',
        {
          item: {
            kind: 'output',
            jobId,
            stepId,
            stream: 'stdout',
            truncated: false,
            textLength: text.length,
          },
          log: { artifactId, line },
        },
        { jobId, stepId, stepLogIndex: start + line },
      ),
    );
  }

  store(
    operationId: string,
    kind: string,
    jobId: string | null,
    stepId: string | null,
    text: string,
  ): string {
    const artifactId = randomUUID();
    const objectKey = `web-core-runs/d/1/${kind}/${artifactId}`;
    const bytes = Buffer.from(text, 'utf8');
    this.objects.set(objectKey, bytes);
    this.artifacts.set(artifactId, {
      operationId,
      record: {
        artifactId,
        kind,
        jobId,
        stepId,
        name: null,
        contentType:
          kind === 'report' ? 'text/markdown' : 'application/x-ndjson',
        objectKey,
        byteSize: BigInt(bytes.byteLength),
        sha256: `sha256:${'d'.repeat(64)}`,
        createdAt: this.tick(),
      },
    });
    return artifactId;
  }

  wake(operationId: string): void {
    this.watchers.get(operationId)?.forEach((watcher) => watcher.wake());
  }

  watch(operationId: string): CloudRunWatcher {
    let pending = false;
    let resolve: (() => void) | null = null;
    const watcher: Watcher = {
      wake: () => {
        pending = true;
        resolve?.();
      },
    };
    const set = this.watchers.get(operationId) ?? new Set();
    set.add(watcher);
    this.watchers.set(operationId, set);
    return {
      next: async (signal) => {
        if (!pending && !signal.aborted)
          await new Promise<void>((done) => {
            const finish = (): void => {
              resolve = null;
              done();
            };
            resolve = finish;
            signal.addEventListener('abort', finish, { once: true });
          });
        pending = false;
      },
      close: () => set.delete(watcher),
    };
  }

  async getRun(operationId: string) {
    return this.runs.get(operationId) ?? null;
  }

  async listRuns(query: Parameters<CloudRunReadStore['listRuns']>[0]) {
    const sorted = [...this.runs.values()]
      .filter((run) =>
        query.owners.some(
          (owner) =>
            owner.kind === run.record.owner.kind &&
            owner.id === run.record.owner.id,
        ),
      )
      .filter(
        (run) =>
          query.statuses === undefined ||
          query.statuses.includes(run.record.status),
      )
      .filter(
        (run) =>
          query.definitionId === undefined ||
          // A child run's start names its workflow by `pipelineId` (CAN-6868).
          (run.startParams as { definitionId?: string; pipelineId?: string })
            .definitionId === query.definitionId ||
          (run.startParams as { pipelineId?: string }).pipelineId ===
            query.definitionId,
      )
      .sort((a, b) =>
        a.record.createdAt === b.record.createdAt
          ? b.record.operationId.localeCompare(a.record.operationId)
          : b.record.createdAt.localeCompare(a.record.createdAt),
      );
    const after = query.after;
    const start =
      after === undefined
        ? 0
        : sorted.findIndex(
            (run) => run.record.operationId === after.operationId,
          ) + 1;
    return sorted.slice(start, start + query.limit);
  }

  private newest(operationId: string, types: readonly string[] | null) {
    const log = this.log.get(operationId) ?? [];
    return (
      [...log]
        .reverse()
        .find((event) => types === null || types.includes(event.type)) ?? null
    );
  }

  async latestReport(operationId: string) {
    return this.newest(operationId, [
      'execution',
      'refresh',
      'detail',
      'refresh.summary',
      'detail.summary',
    ]);
  }

  async latestDetail(operationId: string) {
    return this.newest(operationId, ['refresh', 'detail']);
  }

  async lastEvent(operationId: string) {
    return this.newest(operationId, null);
  }

  async events(operationId: string, after: bigint, limit: number) {
    return (this.log.get(operationId) ?? [])
      .filter((event) => event.sequence > after)
      .slice(0, limit);
  }

  async stepLog(query: Parameters<CloudRunReadStore['stepLog']>[0]) {
    return (this.log.get(query.operationId) ?? [])
      .filter(
        (event) =>
          event.jobId === query.jobId &&
          event.stepId === query.stepId &&
          event.stepLogIndex !== null &&
          event.stepLogIndex >= query.fromIndex,
      )
      .sort((a, b) => (a.stepLogIndex ?? 0) - (b.stepLogIndex ?? 0))
      .slice(0, query.limit);
  }

  async jobChildren(
    query: Parameters<CloudRunReadStore['jobChildren']>[0],
  ): Promise<{ view: WebCoreOperationView; holdsStep: boolean }[]> {
    return [...this.runs.values()]
      .filter(
        (run) =>
          run.record.parentOperationId === query.parentOperationId &&
          childKindOf(run.startParams) === 'job',
      )
      .sort((a, b) => a.record.createdAt.localeCompare(b.record.createdAt))
      .map((view) => ({
        view,
        holdsStep: (this.log.get(view.record.operationId) ?? []).some(
          (event) =>
            event.jobId === query.jobId &&
            event.stepId === query.stepId &&
            event.stepLogIndex !== null,
        ),
      }));
  }

  async stepLogJobIds(
    query: Parameters<CloudRunReadStore['stepLogJobIds']>[0],
  ): Promise<string[]> {
    const jobIds = (this.log.get(query.operationId) ?? []).flatMap((event) =>
      event.stepId === query.stepId &&
      event.stepLogIndex !== null &&
      event.jobId !== null
        ? [event.jobId]
        : [],
    );
    return [...new Set(jobIds)].slice(0, query.limit);
  }

  async reports(operationId: string): Promise<WorkerPipelineArtifact[]> {
    return [...this.artifacts.values()]
      .filter(
        ({ operationId: id, record }) =>
          id === operationId &&
          (record.kind === 'report' || record.kind === 'report_json'),
      )
      .map(({ record }) => ({
        kind: record.kind === 'report' ? 'report' : 'report_json',
        jobId: record.jobId,
        stepId: record.stepId,
      }));
  }

  async artifact(operationId: string, artifactId: string) {
    const found = this.artifacts.get(artifactId);
    return found?.operationId === operationId ? found.record : null;
  }

  async findArtifact(query: Parameters<CloudRunReadStore['findArtifact']>[0]) {
    return (
      [...this.artifacts.values()]
        .filter(
          ({ operationId, record }) =>
            operationId === query.operationId &&
            record.kind === query.kind &&
            record.jobId === query.jobId &&
            record.stepId === query.stepId,
        )
        .at(-1)?.record ?? null
    );
  }

  async readObject(objectKey: string) {
    const bytes = this.objects.get(objectKey);
    if (!bytes) throw new Error('No such object.');
    return bytes;
  }

  async update(input: WebCoreOperationUpdate) {
    const current = this.runs.get(input.operationId);
    if (!current) throw new WebCoreRunRecordError('not_found', 'No such run.');
    if (
      current.record.revision !== input.expectedRevision ||
      isTerminalOperationStatus(current.record.status)
    )
      throw new WebCoreRunRecordError('conflict', 'It changed.');
    const at = this.tick();
    const terminal = isTerminalOperationStatus(input.status);
    const next: WebCoreOperationView = {
      ...current,
      ...(input.statusReason === undefined
        ? {}
        : { statusReason: input.statusReason }),
      record: {
        ...current.record,
        status: input.status,
        revision: current.record.revision + 1,
        updatedAt: at,
        ...(terminal ? { completedAt: at } : {}),
        ...(input.error === undefined ? {} : { error: input.error }),
        ...(input.cancellation === undefined
          ? {}
          : { cancellation: input.cancellation }),
      },
    };
    this.runs.set(input.operationId, next);
    return next;
  }

  async cancelUndispatched(input: {
    readonly operationId: string;
    readonly cancellation: OperationCancellation;
    readonly expectedRevision?: number;
    readonly now: Date;
  }) {
    const current = this.runs.get(input.operationId);
    if (!current) return null;
    if (isTerminalOperationStatus(current.record.status))
      return { outcome: 'ended' as const, operation: current };
    if (
      input.expectedRevision !== undefined &&
      input.expectedRevision !== current.record.revision
    )
      return { outcome: 'changed' as const, operation: current };
    if (this.dispatched.has(input.operationId))
      return { outcome: 'dispatched' as const, operation: current };
    const operation = await this.update({
      operationId: input.operationId,
      expectedRevision: current.record.revision,
      status: 'cancelled',
      cancellation: input.cancellation,
    });
    return { outcome: 'cancelled' as const, operation };
  }

  /** Ends a run as its supervisor would. */
  async finish(
    operationId: string,
    status: 'completed' | 'failed' | 'cancelled',
    error: string | null = null,
  ): Promise<void> {
    const current = this.runs.get(operationId);
    if (!current) throw new Error('No such run.');
    await this.update({
      operationId,
      expectedRevision: current.record.revision,
      status,
      ...(error === null
        ? {}
        : {
            error: {
              kind: 'internal',
              message: error,
              retry: { kind: 'never' },
            },
          }),
    });
    this.wake(operationId);
  }
}

export function fakeRunner(
  answer: (
    executionId: string,
    detail: boolean,
  ) => WorkerPipelineExecutionView | Promise<WorkerPipelineExecutionView>,
  control: CloudRunRunner['runControl'] = () =>
    Promise.reject(new Error('This runner takes no controls.')),
): CloudRunRunner & {
  readonly cancels: string[];
  cancelled: WorkerPipelineExecution['status'];
} {
  const cancels: string[] = [];
  const runner = {
    attached: { credentialId: 'credential-1', leaseEpoch: 1 },
    closed: false,
    cancels,
    cancelled: 'cancelled' as WorkerPipelineExecution['status'],
    get: async (
      executionId: string,
      _signal?: AbortSignal,
      options: { readonly detail?: true } = {},
    ) => answer(executionId, options.detail === true),
    cancel: async (executionId: string, key: string) => {
      cancels.push(key);
      const { execution } = await answer(executionId, false);
      return { execution: { ...execution, status: runner.cancelled } };
    },
    runControl: control,
  };
  return runner;
}

export function reported(
  run: WebCoreOperationView,
  overrides: Partial<WorkerPipelineExecution> = {},
): WorkerPipelineExecution {
  return {
    executionId: run.record.operationId,
    pipelineId: 'shared:canopy-cloud:1',
    name: 'Nightly',
    status: 'running',
    runScope: 'global',
    definitionSource: 'shared',
    owner: 'personal',
    workspaceId: null,
    worktreeId: null,
    parentExecutionId: null,
    startedAt: AT,
    completedAt: null,
    pendingPauseCount: 0,
    error: null,
    ...overrides,
  };
}

export function runnerDetail(): WorkerPipelineExecutionDetail {
  const step = {
    stepId: 'ask',
    name: 'Ask',
    status: 'paused' as const,
    conclusion: null,
    outcome: null,
    startedAt: AT,
    completedAt: null,
    exitCode: null,
    error: null,
    recoveryCount: 0,
    childExecutionId: null,
    agent: null,
  };
  return {
    revision: 'f'.repeat(64),
    definition: { contentHash: 'runner', revision: null, packageDigest: null },
    initiation: {
      source: 'user',
      initiator: { kind: 'user' },
      hook: null,
      event: 'dispatch',
      rerunSourceId: null,
      parentStep: null,
    },
    rerun: {
      inputsPersisted: true,
      planReadyText: false,
      taskReadyText: false,
    },
    hidden: false,
    pausedAt: AT,
    pausedMs: 0,
    plan: null,
    artifacts: [{ kind: 'report_json', jobId: 'build', stepId: 'ask' }],
    jobs: [
      {
        jobId: 'build',
        name: 'build',
        kind: 'single',
        status: 'paused',
        conclusion: null,
        outcome: null,
        needs: [],
        expansion: 'expanded',
        expansionError: null,
        startedAt: AT,
        completedAt: null,
        maxParallel: null,
        variants: [
          {
            jobId: 'build',
            name: 'build',
            status: 'paused',
            conclusion: null,
            outcome: null,
            startedAt: AT,
            completedAt: null,
            attempt: 0,
            iteration: 1,
            matrix: null,
            steps: [step],
          },
        ],
      },
    ],
    pendingPauses: [
      {
        id: 'pause-1',
        kind: 'input',
        jobId: 'build',
        logicalJobId: 'build',
        stepId: 'ask',
        attempt: 0,
        iteration: 1,
        detectedAt: AT,
        request: {
          title: 'Ship it?',
          fields: [{ key: 'ok', label: 'OK', type: 'boolean', required: true }],
        },
      },
    ],
    statusReasons: [],
  };
}

/**
 * The run operations as a client calls them: through their production
 * handlers, which validate the params against the protocol definitions,
 * with each answer parsed by its definition's result schema.
 */
export interface CloudRunWire {
  get(
    who: WebCoreSession,
    params: WorkerPipelineExecutionGetParams,
  ): Promise<WorkerPipelineExecutionView>;
  list(
    who: WebCoreSession,
    params: WorkerPipelineExecutionListParams,
  ): Promise<WorkerPipelineExecutionListResult>;
  stepLog(
    who: WebCoreSession,
    params: CorePipelineStepLogReadParams,
  ): Promise<CorePipelineStepLogReadResult>;
  artifact(
    who: WebCoreSession,
    params: CorePipelineArtifactReadParams,
  ): Promise<CorePipelineArtifactReadResult>;
  cancel(
    who: WebCoreSession,
    params: { readonly executionId: string; readonly idempotencyKey: string },
  ): Promise<{ readonly execution: WorkerPipelineExecution }>;
}

function wireOf(reads: CloudRunReads): CloudRunWire {
  const operations = cloudRunReadOperations(
    () => Promise.resolve(reads),
    // Each test key is used once; the keyed store is the idempotency golden's.
    (_session, _key, _params, run) => run(),
  );
  const call = async <Result>(
    name: keyof typeof operations,
    schema: { parse(value: unknown): Result },
    who: WebCoreSession,
    params: unknown,
  ): Promise<Result> =>
    schema.parse(await operations[name].handle({ session: who, params }));
  const queries = WORKER_PIPELINE_QUERY_DEFINITIONS;
  const reads_ = CORE_PIPELINE_RUN_READ_QUERY_DEFINITIONS;
  return {
    get: (who, params) =>
      call(
        'worker.pipeline.execution.get',
        queries['worker.pipeline.execution.get'].result,
        who,
        params,
      ),
    list: (who, params) =>
      call(
        'worker.pipeline.execution.list',
        queries['worker.pipeline.execution.list'].result,
        who,
        params,
      ),
    stepLog: (who, params) =>
      call(
        'core.pipeline.execution.stepLog.read',
        reads_['core.pipeline.execution.stepLog.read'].result,
        who,
        params,
      ),
    artifact: (who, params) =>
      call(
        'core.pipeline.execution.artifact.read',
        reads_['core.pipeline.execution.artifact.read'].result,
        who,
        params,
      ),
    cancel: (who, { executionId, idempotencyKey }) =>
      call(
        'worker.pipeline.execution.cancel',
        WORKER_PIPELINE_INSTRUCTION_DEFINITIONS[
          'worker.pipeline.execution.cancel'
        ].result,
        who,
        { executionId, _meta: { idempotencyKey } },
      ),
  };
}

export interface Harness {
  readonly store: MemoryRuns;
  readonly reads: CloudRunReads;
  readonly wire: CloudRunWire;
  readonly runners: Map<string, CloudRunRunner>;
  readonly released: string[];
  /** `<userId>:<organizationId>` memberships removed since sessions began. */
  readonly removed: Set<string>;
  enabled: boolean;
}

export function harness(): Harness {
  const store = new MemoryRuns();
  const runners = new Map<string, CloudRunRunner>();
  const released: string[] = [];
  const state: Harness = {
    get wire(): CloudRunWire {
      return wireOf(state.reads);
    },
    store,
    runners,
    released,
    removed: new Set(),
    enabled: true,
    reads: createCloudRunReads({
      store,
      runners: { runnerOf: (id) => runners.get(id) ?? null },
      enabled: () => Promise.resolve(state.enabled),
      release: (operationId) => {
        released.push(operationId);
        return Promise.resolve([]);
      },
      watch: (operationId) => store.watch(operationId),
      member: (userId, organizationId) =>
        Promise.resolve(
          !state.removed.has(`${String(userId)}:${organizationId}`),
        ),
      wake: (operationId) => store.wake(operationId),
      now: () => new Date(store.tick()),
      runnerTimeoutMs: 1_000,
    }),
  };
  return state;
}

export const ME = session(1, [ORG]);
export const MINE: OperationOwner = { kind: 'principal', id: ME.principalId };
export const OURS: OperationOwner = { kind: 'organization', id: ORG };

export type Item = Extract<WebCoreStreamFrame, { readonly kind: 'item' }>;

/** One client's stream of a run, as the push pump drives it. */
export class Observer {
  readonly frames: WebCoreStreamFrame[] = [];
  readonly done: Promise<void>;
  private readonly controller = new AbortController();
  private waiters: Array<() => void> = [];

  constructor(
    reads: CloudRunReads,
    who: WebCoreSession,
    executionId: string,
    from: CanopyStreamCursor,
    first?: Item,
  ) {
    const frames = reads.events({
      session: who,
      params: { executionId },
      from,
      signal: this.controller.signal,
      ...(first === undefined ? {} : { first }),
    });
    this.done = (async () => {
      for await (const frame of frames) {
        // As the push pump does: an item whose check refuses ends the stream unsent.
        if (frame.kind === 'item' && frame.ready !== undefined) {
          const refused = await outcome(frame.ready());
          if (!refused.ok) {
            this.frames.push({
              kind: 'end',
              outcome: 'error',
              error: refused.error,
            });
            break;
          }
        }
        this.frames.push(frame);
        for (const wake of this.waiters.splice(0)) wake();
      }
      for (const wake of this.waiters.splice(0)) wake();
    })();
  }

  static async open(
    reads: CloudRunReads,
    who: WebCoreSession,
    executionId: string,
  ): Promise<Observer> {
    const start = await reads.openEvents(who, { executionId });
    return new Observer(reads, who, executionId, start.from, start.first);
  }

  items(): Array<Record<string, unknown>> {
    return this.frames.flatMap((frame) =>
      frame.kind === 'item' ? [frame.item as Record<string, unknown>] : [],
    );
  }

  cursors(): CanopyStreamCursor[] {
    return this.frames.flatMap((frame) =>
      frame.kind === 'item' ? [frame.cursor] : [],
    );
  }

  ended(): WebCoreStreamFrame | undefined {
    return this.frames.find((frame) => frame.kind === 'end');
  }

  /** Resolves once the stream holds `count` frames. */
  async until(count: number): Promise<void> {
    for (let turn = 0; this.frames.length < count && turn < 200; turn += 1)
      await Promise.race([
        new Promise<void>((resolve) => this.waiters.push(resolve)),
        new Promise<void>((resolve) => setTimeout(resolve, 20)),
      ]);
    expect(this.frames.length).toBeGreaterThanOrEqual(count);
  }

  close(): void {
    this.controller.abort();
  }
}
