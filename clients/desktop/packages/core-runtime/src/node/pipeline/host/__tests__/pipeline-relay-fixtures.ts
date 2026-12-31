import { EventEmitter } from 'node:events';
import {
  WORKER_PIPELINE_INSTRUCTION_DEFINITIONS,
  WORKER_PIPELINE_QUERY_DEFINITIONS,
  WORKER_PIPELINE_STREAM_DEFINITIONS,
  CanopyJsonRpcMessageSchema,
  type CanopyCallerDescriptor,
  type CanopyErrorPayload,
  type CanopyStreamCursor,
  type WorkerPipelineExecutionEventsItem,
  type CanopyJsonRpcMessage,
  type WorkerPipelineControlResult,
  type WorkerPipelineExecution,
  type WorkerPipelineExecutionStartParams,
  type WorkerPipelineExecutionView,
  type WorkerPipelineHostLaunch,
  type WorkerPipelineHostRequest,
  type WorkerPipelinePortableLaunch,
  type WorkerPipelineRecoveryCheckpointResult,
  type WorkerPipelineRecoverySweepResult,
} from '@canopy/protocol/canopy-core';
import { createCanopyDispatcher } from '../../../../runtime/dispatcher';
import { canopyUnavailableError } from '../../../../runtime/errors';
import { serveLocalWorkerBinding } from '../../../../runtime/local-worker-binding-server';
import type { WorkerBindingConnection } from '../../../../runtime/local-worker-binding-wire';
import type { CanopyRuntimeHandlerMaps } from '../../../../runtime/types';
import {
  executionSecretNotGrantedError,
  type ExecutionSecretSource,
  type RedeemedExecutionSecrets,
} from '../../../execution-secrets';
import {
  createWorkerPipelineHandlers,
  isTerminalPipelineExecution,
  pipelineExecutionNotFoundError,
  pipelineLaunchUnavailableError,
  pipelineOwnerUnavailableError,
  pipelinePortableLaunchRefusedError,
  type PipelineExecutionListPage,
  type PipelineExecutionListQuery,
  type PipelineExecutionObserver,
  type PipelineExecutionWorker,
  type PipelineOwnerChannel,
} from '../../execution';
import {
  PipelineEventJournal,
  withPipelineEventJournal,
} from '../../execution/event-journal';
import { createPipelineOwnerChannel } from '../../execution/owner-channel';
import {
  PipelineHostSupervisor,
  servePipelineRelayLeg,
  type PipelineHostLaunch,
  type PipelineHostMessage,
  type PipelineHostProcess,
  type PipelineHostRequestMessage,
  type PipelineHostSettlement,
  type PipelineRemoteOwner,
} from '..';

export const RELAY_DEFINITIONS = {
  queries: {
    'worker.pipeline.execution.get':
      WORKER_PIPELINE_QUERY_DEFINITIONS['worker.pipeline.execution.get'],
    'worker.pipeline.execution.list':
      WORKER_PIPELINE_QUERY_DEFINITIONS['worker.pipeline.execution.list'],
  },
  instructions: {
    'worker.pipeline.execution.start':
      WORKER_PIPELINE_INSTRUCTION_DEFINITIONS[
        'worker.pipeline.execution.start'
      ],
    'worker.pipeline.execution.cancel':
      WORKER_PIPELINE_INSTRUCTION_DEFINITIONS[
        'worker.pipeline.execution.cancel'
      ],
    'worker.pipeline.hostRequest.respond':
      WORKER_PIPELINE_INSTRUCTION_DEFINITIONS[
        'worker.pipeline.hostRequest.respond'
      ],
  },
  streams: {
    'worker.pipeline.execution.events':
      WORKER_PIPELINE_STREAM_DEFINITIONS['worker.pipeline.execution.events'],
    'worker.pipeline.hostRequests':
      WORKER_PIPELINE_STREAM_DEFINITIONS['worker.pipeline.hostRequests'],
  },
};

export const RELAY_CALLER: CanopyCallerDescriptor = {
  principalId: 'web-core',
  clientInstanceId: 'web-core:pipeline-runs',
  authorityId: 'web-core-authority',
  interfaceKind: 'worker',
  grants: [
    'worker.pipeline.read',
    'worker.pipeline.write',
    'worker.pipeline.host',
  ],
};

export const RUNNER_PATHS = Object.freeze({
  checkout: '/runner/checkout',
  bundledActionsDir: '/runner/actions',
  dataRoot: '/runner/data',
  node: '/runner/node/bin/node',
});

export const SECRET_CANARY = 'relay-secret-canary-6161';

export function canarySecrets(): ExecutionSecretSource {
  const redeemed = new Set<string>();
  return {
    redeem: ({ audience, bindings }) => {
      const key = `${audience.operation}:${audience.key}`;
      if (redeemed.has(key))
        return Promise.reject(executionSecretNotGrantedError());
      redeemed.add(key);
      return Promise.resolve({
        env: Object.fromEntries(
          bindings.map((binding) => [binding.name, SECRET_CANARY]),
        ),
      });
    },
  };
}

export const LEASE_TTL_MS = 5 * 60_000;

export function portableLaunch(
  overrides: Partial<WorkerPipelinePortableLaunch> = {},
): WorkerPipelinePortableLaunch {
  return {
    definition: {
      pin: { contentHash: 'a'.repeat(64), packageDigest: null },
      snapshot: { name: 'relay', on: 'dispatch', jobs: { j: { steps: [] } } },
    },
    inputs: { greeting: 'hello' },
    env: { STEP_VALUE: 'from-start' },
    delegationLease: { leaseTtlMs: LEASE_TTL_MS },
    ...overrides,
  };
}

export function portableStart(
  executionId: string,
  launch: WorkerPipelinePortableLaunch = portableLaunch(),
): WorkerPipelineExecutionStartParams {
  return {
    executionId,
    pipelineId: 'relay-pipeline',
    definitionSource: 'shared',
    runScope: 'worktree',
    workspaceId: 'workspace',
    worktreeId: 'worktree',
    owner: 'personal',
    initiationSource: 'automation',
    portableLaunch: launch,
  };
}

export function runnerLaunchOf(
  params: WorkerPipelineExecutionStartParams & {
    portableLaunch: WorkerPipelinePortableLaunch;
  },
  secrets: RedeemedExecutionSecrets,
): PipelineHostLaunch {
  const { portableLaunch: portable, secrets: _bindings, ...rest } = params;
  void _bindings;
  const { definition, delegationLease: _lease, ...members } = portable;
  void _lease;
  const launch: WorkerPipelineHostLaunch = {
    ...members,
    pipeline: definition.snapshot,
    cwd: RUNNER_PATHS.checkout,
    repoPath: RUNNER_PATHS.checkout,
    bundledActionsDir: RUNNER_PATHS.bundledActionsDir,
    nodeProcess: { command: RUNNER_PATHS.node },
    secretEnv: { ...secrets.env },
  };
  return {
    params: rest,
    launch,
    processEnvironment: { PATH: '/usr/bin:/bin' },
  };
}

function projectionOf(
  params: Pick<
    WorkerPipelineExecutionStartParams,
    | 'executionId'
    | 'pipelineId'
    | 'runScope'
    | 'definitionSource'
    | 'owner'
    | 'workspaceId'
    | 'worktreeId'
  >,
): WorkerPipelineExecution {
  return {
    executionId: params.executionId,
    pipelineId: params.pipelineId,
    name: 'relay',
    status: 'running',
    runScope: params.runScope,
    definitionSource: params.definitionSource,
    owner: params.owner,
    workspaceId: params.workspaceId,
    worktreeId: params.worktreeId,
    parentExecutionId: null,
    startedAt: new Date().toISOString(),
    completedAt: null,
    pendingPauseCount: 0,
    error: null,
  };
}

function journalOf(options: RelayRunnerOptions): PipelineEventJournal | null {
  if (options.journal === false) return null;
  return new PipelineEventJournal({
    ...(options.journal?.maxEntries !== undefined && {
      maxEntries: options.journal.maxEntries,
    }),
    ...(options.journal?.retainMs !== undefined && {
      retainMs: options.journal.retainMs,
    }),
    ...(options.journal?.expiry && {
      expireAfter: options.journal.expiry.expireAfter,
    }),
  });
}

export class ManualJournalExpiry {
  private readonly armed = new Set<() => void>();

  private readonly waiting = new Set<() => void>();

  public readonly expireAfter = (expire: () => void): (() => void) => {
    const fire = (): void => {
      this.armed.delete(fire);
      expire();
    };
    this.armed.add(fire);
    for (const resolve of [...this.waiting]) resolve();
    this.waiting.clear();
    return () => {
      this.armed.delete(fire);
    };
  };

  public whenArmed(): Promise<void> {
    if (this.armed.size > 0) return Promise.resolve();
    return new Promise((resolve) => this.waiting.add(resolve));
  }

  public async expire(): Promise<void> {
    await this.whenArmed();
    for (const fire of [...this.armed]) fire();
  }
}

function settled(
  execution: WorkerPipelineExecution,
  status: WorkerPipelineExecution['status'],
): WorkerPipelineExecution {
  return {
    ...execution,
    status,
    completedAt: isTerminalPipelineExecution({ ...execution, status })
      ? new Date().toISOString()
      : null,
  };
}

export interface RelayStreamEnd {
  readonly outcome: string;
  readonly error: CanopyErrorPayload | null;
}

export interface RelayEventsStream {
  readonly acceptedCursor: CanopyStreamCursor | null;
  readonly items: WorkerPipelineExecutionEventsItem[];
  readonly cursors: CanopyStreamCursor[];
  readonly ended: Promise<RelayStreamEnd>;
  close(): void;
}

export interface RelayRunner {
  readonly name: string;
  readonly handlers: CanopyRuntimeHandlerMaps<
    (typeof RELAY_DEFINITIONS)['queries'],
    (typeof RELAY_DEFINITIONS)['instructions'],
    (typeof RELAY_DEFINITIONS)['streams']
  >;
  launched(executionId: string): PipelineHostLaunch | undefined;
  rehandled(): RelayRunner;
  output(executionId: string, text: string): Promise<void>;
  notify(executionId: string, title: string): Promise<void>;
  child(
    executionId: string,
    child: WorkerPipelineExecution,
    event?: string,
  ): Promise<void>;
  update(
    executionId: string,
    patch: Partial<WorkerPipelineExecution>,
  ): Promise<void>;
  readonly raise?: (
    request: WorkerPipelineHostRequest,
  ) => Promise<PipelineHostSettlement>;
  readonly paused?: () => readonly string[];
  readonly ownerDeadlines?: () => readonly number[];
  readonly runningExecutionIds?: () => readonly string[];
  readonly releaseStarts?: () => void;
  readonly observeOwnerLease?: (
    observation: Parameters<PipelineHostSupervisor['observeOwnerLease']>[0],
  ) => void;
  finish(
    executionId: string,
    status: WorkerPipelineExecution['status'],
  ): Promise<void>;
  stop(): Promise<void>;
}

export interface RelayRunnerOptions {
  readonly remoteOwner?: PipelineRemoteOwner;
  readonly portable?: boolean;
  readonly journal?:
    | false
    | {
        readonly maxEntries?: number;
        readonly retainMs?: number;
        readonly expiry?: ManualJournalExpiry;
      };
  readonly secrets?: ExecutionSecretSource;
  readonly holdStarts?: boolean;
}

interface HostedRun {
  launch: PipelineHostLaunch;
  execution: WorkerPipelineExecution;
}

class FakePipelineHost extends EventEmitter implements PipelineHostProcess {
  readonly runs = new Map<string, HostedRun>();

  readonly paused: string[] = [];

  readonly ownerDeadlines: number[] = [];

  readonly heldStarts: Array<() => void> = [];

  constructor(private readonly holdStarts = false) {
    super();
  }

  private readonly settlements = new Map<
    string,
    (settlement: PipelineHostSettlement) => void
  >();

  raise(request: WorkerPipelineHostRequest): Promise<PipelineHostSettlement> {
    return new Promise((resolve) => {
      this.settlements.set(request.requestId, resolve);
      this.send({ kind: 'hostRequest', request });
    });
  }

  postMessage({ id, request }: PipelineHostRequestMessage): void {
    switch (request.op) {
      case 'hostSettled':
        this.settlements.get(request.requestId)?.(request.settlement);
        this.settlements.delete(request.requestId);
        this.reply(id, null);
        return;
      case 'pause':
        this.paused.push(...request.executionIds);
        this.reply(id, null);
        return;
      case 'configure':
        if (request.ownerRequestDeadlineMs !== undefined)
          this.ownerDeadlines.push(request.ownerRequestDeadlineMs);
        this.reply(id, null);
        return;
      case 'start': {
        const { params } = request.start;
        const execution = projectionOf(params);
        this.runs.set(params.executionId, { launch: request.start, execution });
        if (this.holdStarts)
          this.heldStarts.push(() => this.reply(id, execution));
        else this.reply(id, execution);
        return;
      }
      case 'get': {
        const run = this.runs.get(request.executionId);
        if (!run) this.reply(id, null);
        else
          this.reply(
            id,
            request.detail ? { execution: run.execution } : run.execution,
          );
        return;
      }
      case 'list':
        this.reply(id, {
          executions: [...this.runs.values()].map(({ execution }) => ({
            execution,
          })),
          more: false,
        });
        return;
      case 'cancel': {
        const run = this.runs.get(request.executionId);
        if (!run) {
          this.send({
            kind: 'response',
            id,
            ok: false,
            error: { code: 'not_found', message: 'No such run.' },
          });
          return;
        }
        this.finish(request.executionId, 'cancelled');
        this.reply(id, run.execution);
        return;
      }
      case 'sweep':
        this.reply(id, { failureCount: 0 });
        return;
      case 'checkpoint':
        this.reply(id, { checkpointedCount: 0 });
        return;
      case 'ownerDeadline':
        this.ownerDeadlines.push(request.ownerRequestDeadlineMs);
        this.reply(id, null);
        return;
      case 'exit':
        this.reply(id, null);
        queueMicrotask(() => this.emit('exit', 0));
        return;
    }
  }

  kill(): boolean {
    queueMicrotask(() => this.emit('exit', 137));
    return true;
  }

  update(executionId: string, patch: Partial<WorkerPipelineExecution>): void {
    const run = this.runs.get(executionId);
    if (!run) throw new Error(`No run ${executionId}.`);
    run.execution = { ...run.execution, ...patch };
    this.send({
      kind: 'execution',
      executionId,
      event: 'execution.updated',
      execution: run.execution,
    });
  }

  notify(executionId: string, title: string): void {
    this.send({
      kind: 'notification',
      executionId,
      stepId: 's',
      title,
      body: '',
    });
  }

  output(executionId: string, text: string): void {
    this.send({
      kind: 'output',
      executionId,
      jobId: 'j',
      stepId: 's',
      stream: 'stdout',
      text,
    });
  }

  child(
    executionId: string,
    child: WorkerPipelineExecution,
    event: string,
  ): void {
    this.send({ kind: 'child', executionId, event, execution: child });
  }

  finish(executionId: string, status: WorkerPipelineExecution['status']): void {
    const run = this.runs.get(executionId);
    if (!run) throw new Error(`No run ${executionId}.`);
    run.execution = settled(run.execution, status);
    this.send({
      kind: 'execution',
      executionId,
      event: 'execution.completed',
      execution: run.execution,
    });
  }

  private reply(id: number, value: unknown): void {
    this.send({ kind: 'response', id, ok: true, value });
  }

  private send(message: PipelineHostMessage): void {
    queueMicrotask(() => this.emit('message', message));
  }
}

function handlersOf(
  worker: PipelineExecutionWorker,
  owner: PipelineOwnerChannel,
  journal: PipelineEventJournal | null,
  secrets: ExecutionSecretSource = canarySecrets(),
): RelayRunner['handlers'] {
  const all = createWorkerPipelineHandlers(
    journal ? withPipelineEventJournal(worker, journal) : worker,
    { secrets, ...(journal && { journal }) },
  );
  return {
    queries: {
      'worker.pipeline.execution.get':
        all.queries['worker.pipeline.execution.get'],
      'worker.pipeline.execution.list':
        all.queries['worker.pipeline.execution.list'],
    },
    instructions: {
      'worker.pipeline.execution.start':
        all.instructions['worker.pipeline.execution.start'],
      'worker.pipeline.execution.cancel':
        all.instructions['worker.pipeline.execution.cancel'],
      'worker.pipeline.hostRequest.respond':
        owner.handlers.instructions['worker.pipeline.hostRequest.respond'],
    },
    streams: {
      'worker.pipeline.execution.events':
        all.streams['worker.pipeline.execution.events'],
      'worker.pipeline.hostRequests':
        owner.handlers.streams['worker.pipeline.hostRequests'],
    },
  };
}

export function supervisorRunner(
  options: RelayRunnerOptions = {},
): RelayRunner {
  const owner = createPipelineOwnerChannel();
  const hosts: FakePipelineHost[] = [];
  const supervisor = new PipelineHostSupervisor({
    launch: (): PipelineHostProcess => {
      const host = new FakePipelineHost(options.holdStarts === true);
      hosts.push(host);
      return host;
    },
    configure: { dataRoot: RUNNER_PATHS.dataRoot },
    resolveLaunch: (): Promise<PipelineHostLaunch> =>
      Promise.reject(pipelinePortableLaunchRefusedError()),
    ...(options.portable !== false && {
      resolvePortableLaunch: (params, secrets): Promise<PipelineHostLaunch> =>
        Promise.resolve(runnerLaunchOf(params, secrets)),
    }),
    idleStopMs: 3_600_000,
    owner,
    ...(options.remoteOwner && { remoteOwner: options.remoteOwner }),
  });
  const hostOf = (executionId: string): FakePipelineHost | undefined =>
    hosts.find((host) => host.runs.has(executionId));
  const journal = journalOf(options);
  const runner: RelayRunner = {
    name: 'supervisor runner',
    handlers: handlersOf(supervisor, owner, journal, options.secrets),
    rehandled: () => ({
      ...runner,
      handlers: handlersOf(supervisor, owner, journal, options.secrets),
    }),
    output: async (executionId, text) => {
      const host = hostOf(executionId);
      if (!host) throw new Error(`No run ${executionId}.`);
      host.output(executionId, text);
      await settle();
    },
    notify: async (executionId, title) => {
      const host = hostOf(executionId);
      if (!host) throw new Error(`No run ${executionId}.`);
      host.notify(executionId, title);
      await settle();
    },
    child: async (executionId, child, event = 'execution.updated') => {
      const host = hostOf(executionId);
      if (!host) throw new Error(`No run ${executionId}.`);
      host.child(executionId, child, event);
      await settle();
    },
    update: async (executionId, patch) => {
      const host = hostOf(executionId);
      if (!host) throw new Error(`No run ${executionId}.`);
      host.update(executionId, patch);
      await settle();
    },
    raise: (request) => {
      const host = hostOf(request.executionId);
      if (!host) throw new Error(`No run ${request.executionId}.`);
      return host.raise(request);
    },
    launched: (executionId) =>
      hostOf(executionId)?.runs.get(executionId)?.launch,
    paused: () => hosts.flatMap((host) => host.paused),
    ownerDeadlines: () => hosts.flatMap((host) => host.ownerDeadlines),
    runningExecutionIds: () => supervisor.runningExecutionIds(),
    releaseStarts: () => {
      for (const host of hosts)
        for (const answer of host.heldStarts.splice(0)) answer();
    },
    observeOwnerLease: (observation) =>
      supervisor.observeOwnerLease(observation),
    finish: async (executionId, status) => {
      const host = hostOf(executionId);
      if (!host) throw new Error(`No run ${executionId}.`);
      host.finish(executionId, status);
      await settle();
    },
    stop: async () => {
      journal?.close();
      await supervisor.stop();
    },
  };
  return runner;
}

export class FakeRunnerWorker implements PipelineExecutionWorker {
  readonly runs = new Map<string, HostedRun>();

  private readonly observers = new Map<
    string,
    Set<PipelineExecutionObserver>
  >();

  constructor(
    private readonly owner: PipelineOwnerChannel,
    private readonly options: RelayRunnerOptions,
  ) {}

  get portableLaunches(): boolean {
    return this.options.portable !== false;
  }

  admitStart(
    params: WorkerPipelineExecutionStartParams,
  ): Promise<WorkerPipelineExecution | null> {
    const { portableLaunch: portable } = params;
    if (!portable) return Promise.reject(pipelineLaunchUnavailableError());
    const running = this.runs.get(params.executionId);
    if (running) return Promise.resolve(running.execution);
    if (portable.ownerBound === true && !this.owner.ownerSubscribed())
      return Promise.reject(
        pipelineOwnerUnavailableError({
          retryable: this.options.remoteOwner !== undefined,
        }),
      );
    return Promise.resolve(null);
  }

  start(
    params: WorkerPipelineExecutionStartParams,
    _signal: AbortSignal,
    secrets: RedeemedExecutionSecrets,
  ): Promise<WorkerPipelineExecution> {
    void _signal;
    const { portableLaunch: portable } = params;
    if (!portable) return Promise.reject(pipelineLaunchUnavailableError());
    const running = this.runs.get(params.executionId);
    if (running) return Promise.resolve(running.execution);
    const execution = projectionOf(params);
    this.runs.set(params.executionId, {
      launch: runnerLaunchOf({ ...params, portableLaunch: portable }, secrets),
      execution,
    });
    return Promise.resolve(execution);
  }

  control(): Promise<WorkerPipelineControlResult> {
    return Promise.reject(pipelineLaunchUnavailableError());
  }

  sweep(): Promise<WorkerPipelineRecoverySweepResult> {
    return Promise.resolve({ failureCount: 0 });
  }

  checkpoint(): Promise<WorkerPipelineRecoveryCheckpointResult> {
    return Promise.resolve({ checkpointedCount: 0 });
  }

  get(executionId: string): Promise<WorkerPipelineExecution | null> {
    return Promise.resolve(this.runs.get(executionId)?.execution ?? null);
  }

  inspect(executionId: string): Promise<WorkerPipelineExecutionView | null> {
    const run = this.runs.get(executionId);
    return Promise.resolve(run ? { execution: run.execution } : null);
  }

  list(_query: PipelineExecutionListQuery): Promise<PipelineExecutionListPage> {
    void _query;
    return Promise.resolve({
      executions: [...this.runs.values()].map(({ execution }) => ({
        execution,
      })),
      more: false,
    });
  }

  cancel(executionId: string): Promise<WorkerPipelineExecution> {
    if (!this.runs.has(executionId))
      return Promise.reject(pipelineExecutionNotFoundError());
    return Promise.resolve(this.finish(executionId, 'cancelled'));
  }

  observe(
    executionId: string,
    observer: PipelineExecutionObserver,
  ): (() => void) | null {
    const run = this.runs.get(executionId);
    if (!run || isTerminalPipelineExecution(run.execution)) return null;
    const set = this.observers.get(executionId) ?? new Set();
    set.add(observer);
    this.observers.set(executionId, set);
    return () => {
      set.delete(observer);
    };
  }

  output(executionId: string, text: string): void {
    for (const observer of [...(this.observers.get(executionId) ?? [])])
      observer.onOutput({ jobId: 'j', stepId: 's', stream: 'stdout', text });
  }

  notify(executionId: string, title: string): void {
    for (const observer of [...(this.observers.get(executionId) ?? [])])
      observer.onNotification?.({ stepId: 's', title, body: '' });
  }

  child(
    executionId: string,
    child: WorkerPipelineExecution,
    event: string,
  ): void {
    for (const observer of [...(this.observers.get(executionId) ?? [])])
      observer.onChild?.(event, child);
  }

  update(executionId: string, patch: Partial<WorkerPipelineExecution>): void {
    const run = this.runs.get(executionId);
    if (!run) throw new Error(`No run ${executionId}.`);
    run.execution = { ...run.execution, ...patch };
    for (const observer of [...(this.observers.get(executionId) ?? [])])
      observer.onExecution('execution.updated', run.execution);
  }

  finish(
    executionId: string,
    status: WorkerPipelineExecution['status'],
  ): WorkerPipelineExecution {
    const run = this.runs.get(executionId);
    if (!run) throw new Error(`No run ${executionId}.`);
    run.execution = settled(run.execution, status);
    for (const observer of [...(this.observers.get(executionId) ?? [])])
      observer.onExecution('execution.completed', run.execution);
    return run.execution;
  }
}

export function fakeRunner(options: RelayRunnerOptions = {}): RelayRunner {
  const owner = createPipelineOwnerChannel();
  const worker = new FakeRunnerWorker(owner, options);
  const journal = journalOf(options);
  const runner: RelayRunner = {
    name: 'fake runner',
    handlers: handlersOf(worker, owner, journal, options.secrets),
    rehandled: () => ({
      ...runner,
      handlers: handlersOf(worker, owner, journal, options.secrets),
    }),
    output: async (executionId, text) => {
      worker.output(executionId, text);
      await settle();
    },
    notify: async (executionId, title) => {
      worker.notify(executionId, title);
      await settle();
    },
    child: async (executionId, child, event = 'execution.updated') => {
      worker.child(executionId, child, event);
      await settle();
    },
    update: async (executionId, patch) => {
      worker.update(executionId, patch);
      await settle();
    },
    launched: (executionId) => worker.runs.get(executionId)?.launch,
    finish: async (executionId, status) => {
      worker.finish(executionId, status);
      await settle();
    },
    stop: () => {
      journal?.close();
      return Promise.resolve();
    },
  };
  return runner;
}

export async function settle(): Promise<void> {
  for (let index = 0; index < 8; index += 1)
    await new Promise((resolve) => setImmediate(resolve));
}

export interface RelayTextEnd {
  send(text: string): void;
  listen(listener: { message(text: string): void; close(): void }): void;
  close(): void;
  readonly frames: readonly string[];
}

export function serveRunnerOverText(runner: RelayRunner): RelayTextEnd {
  const controller = new AbortController();
  const frames: string[] = [];
  const inbound: CanopyJsonRpcMessage[] = [];
  let waiting:
    | {
        resolve(message: CanopyJsonRpcMessage): void;
        reject(error: Error): void;
      }
    | undefined;
  let listener: { message(text: string): void; close(): void } | undefined;
  const pending: string[] = [];
  const stop = (): void => {
    if (controller.signal.aborted) return;
    controller.abort();
    waiting?.reject(canopyUnavailableError());
    waiting = undefined;
    queueMicrotask(() => listener?.close());
  };
  const connection: WorkerBindingConnection = {
    signal: controller.signal,
    send: (message) =>
      Promise.resolve().then(() => {
        if (controller.signal.aborted) throw canopyUnavailableError();
        const text = JSON.stringify(message);
        frames.push(text);
        if (listener) listener.message(text);
        else pending.push(text);
      }),
    receive: () => {
      if (controller.signal.aborted)
        return Promise.reject(canopyUnavailableError());
      const next = inbound.shift();
      if (next) return Promise.resolve(next);
      return new Promise((resolve, reject) => {
        waiting = { resolve, reject };
      });
    },
    close: stop,
  };
  serveLocalWorkerBinding({
    dispatcher: createCanopyDispatcher({
      profile: 'worker',
      definitions: RELAY_DEFINITIONS,
      handlers: runner.handlers,
    }),
    definitions: RELAY_DEFINITIONS,
    caller: RELAY_CALLER,
    connection,
  });
  return {
    frames,
    send: (text) => {
      if (controller.signal.aborted) return;
      frames.push(text);
      const message = CanopyJsonRpcMessageSchema.parse(JSON.parse(text));
      queueMicrotask(() => {
        const receiver = waiting;
        waiting = undefined;
        if (receiver) receiver.resolve(message);
        else inbound.push(message);
      });
    },
    listen: (next) => {
      listener = next;
      for (const text of pending.splice(0)) next.message(text);
      if (controller.signal.aborted) queueMicrotask(() => next.close());
    },
    close: stop,
  };
}

export const RELAY_SESSION_KEY = Buffer.alloc(32, 0x5a);

export interface RelayLegEnd {
  receive(text: string): void;
  listen(listener: { message(text: string): void; close(): void }): void;
  close(): void;
  readonly envelopes: readonly string[];
  readonly leases: readonly { leaseEpoch: number; expiresAt: number }[];
}

export function serveRunnerOverRelayLeg(
  runner: RelayRunner,
  sessionKey: Uint8Array = RELAY_SESSION_KEY,
): RelayLegEnd {
  const envelopes: string[] = [];
  const leases: { leaseEpoch: number; expiresAt: number }[] = [];
  const pending: string[] = [];
  let listener: { message(text: string): void; close(): void } | undefined;
  let closed = false;
  const ended = (): void => {
    if (closed) return;
    closed = true;
    queueMicrotask(() => listener?.close());
  };
  const leg = servePipelineRelayLeg({
    dispatcher: createCanopyDispatcher({
      profile: 'worker',
      definitions: RELAY_DEFINITIONS,
      handlers: runner.handlers,
    }),
    definitions: RELAY_DEFINITIONS,
    caller: RELAY_CALLER,
    sessionKey,
    send: (text) => {
      if (closed) return false;
      const to = listener;
      if (to) queueMicrotask(() => to.message(text));
      else pending.push(text);
      return true;
    },
    onEnded: ended,
    onLease: (lease): void => {
      leases.push(lease);
    },
    trace: (_direction, envelope) => envelopes.push(envelope),
  });
  return {
    envelopes,
    leases,
    receive: (text) => {
      if (!closed) queueMicrotask(() => leg.receive(text));
    },
    listen: (next) => {
      listener = next;
      for (const text of pending.splice(0)) next.message(text);
      if (closed) queueMicrotask(() => next.close());
    },
    close: () => {
      leg.close();
      ended();
    },
  };
}
