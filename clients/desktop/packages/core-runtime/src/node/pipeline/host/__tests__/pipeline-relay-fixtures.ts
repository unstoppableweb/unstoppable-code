import { createHash } from 'node:crypto';
import { EventEmitter } from 'node:events';
import {
  WORKER_PIPELINE_INSTRUCTION_DEFINITIONS,
  WORKER_PIPELINE_QUERY_DEFINITIONS,
  WORKER_PIPELINE_STREAM_DEFINITIONS,
  CanopyJsonRpcMessageSchema,
  type CanopyCallerDescriptor,
  type CanopyErrorPayload,
  type CanopyJsonRpcMessage,
  type CanopyStreamCursor,
  type WorkerPipelineExecution,
  type WorkerPipelineExecutionDetail,
  type WorkerPipelineExecutionEventsItem,
  type WorkerPipelineExecutionStartParams,
  type WorkerPipelineHostRequest,
  type WorkerPipelinePortableLaunch,
} from '@canopy/protocol/canopy-core';
import { createCanopyDispatcher } from '../../../../runtime/dispatcher';
import { canopyUnavailableError } from '../../../../runtime/errors';
import { serveLocalWorkerBinding } from '../../../../runtime/local-worker-binding-server';
import type { CanopyDispatcher } from '../../../../runtime/types';
import {
  executionSecretNotGrantedError,
  type ExecutionSecretSource,
  type RedeemedExecutionSecrets,
} from '../../../execution-secrets';
import {
  createWorkerPipelineHandlers,
  isTerminalPipelineExecution,
  pipelinePortableLaunchRefusedError,
} from '../../execution';
import {
  PipelineEventJournal,
  withPipelineEventJournal,
  type PipelineEventJournalOptions,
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

const RELAY_DEFINITIONS = {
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

const RELAY_CALLER: CanopyCallerDescriptor = {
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

export const RUNNER_PATHS = {
  checkout: '/runner/checkout',
  bundledActionsDir: '/runner/actions',
  dataRoot: '/runner/data',
  node: '/runner/node/bin/node',
};

export const SECRET_CANARY = 'relay-secret-canary-6161';

function canarySecrets(): ExecutionSecretSource {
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

function runnerLaunchOf(
  params: WorkerPipelineExecutionStartParams & {
    portableLaunch: WorkerPipelinePortableLaunch;
  },
  secrets: RedeemedExecutionSecrets,
): PipelineHostLaunch {
  const { portableLaunch: portable, secrets: _bindings, ...rest } = params;
  void _bindings;
  const { definition, delegationLease: _lease, ...members } = portable;
  void _lease;
  return {
    params: rest,
    launch: {
      ...members,
      pipeline: definition.snapshot,
      cwd: RUNNER_PATHS.checkout,
      repoPath: RUNNER_PATHS.checkout,
      bundledActionsDir: RUNNER_PATHS.bundledActionsDir,
      nodeProcess: { command: RUNNER_PATHS.node },
      secretEnv: { ...secrets.env },
    },
    processEnvironment: { PATH: '/usr/bin:/bin' },
  };
}

const detailOf = (
  execution: WorkerPipelineExecution,
): WorkerPipelineExecutionDetail => ({
  revision: createHash('sha256')
    .update(JSON.stringify(execution))
    .digest('hex'),
  definition: { contentHash: null, revision: null, packageDigest: null },
  initiation: {
    source: 'automation',
    initiator: null,
    hook: null,
    event: null,
    rerunSourceId: null,
    parentStep: null,
  },
  rerun: { inputsPersisted: true, planReadyText: false, taskReadyText: false },
  hidden: false,
  pausedAt: null,
  pausedMs: 0,
  plan: null,
  artifacts: [],
  jobs: [],
  pendingPauses: [],
  statusReasons: [],
});

export interface RelayEventsStream {
  readonly acceptedCursor: CanopyStreamCursor | null;
  readonly items: WorkerPipelineExecutionEventsItem[];
  readonly cursors: CanopyStreamCursor[];
  readonly ended: Promise<{
    readonly outcome: string;
    readonly error: CanopyErrorPayload | null;
  }>;
  close(): void;
}

export interface RelayRunner {
  dispatcher(): CanopyDispatcher;
  launched(executionId: string): PipelineHostLaunch | undefined;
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
  raise(request: WorkerPipelineHostRequest): Promise<PipelineHostSettlement>;
  finish(
    executionId: string,
    status: WorkerPipelineExecution['status'],
  ): Promise<void>;
  stop(): Promise<void>;
}

export interface RelayRunnerOptions {
  readonly remoteOwner?: PipelineRemoteOwner;
  readonly portable?: boolean;
  readonly journal?: false | PipelineEventJournalOptions;
  readonly secrets?: ExecutionSecretSource;
}

class FakePipelineHost extends EventEmitter implements PipelineHostProcess {
  constructor(private readonly started: Set<string>) {
    super();
  }

  readonly runs = new Map<
    string,
    { launch: PipelineHostLaunch; execution: WorkerPipelineExecution }
  >();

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
        this.reply(id, null);
        return;
      case 'start': {
        const { params } = request.start;
        if (this.started.has(params.executionId))
          throw new Error(`Duplicate start for ${params.executionId}`);
        this.started.add(params.executionId);
        const execution: WorkerPipelineExecution = {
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
        this.runs.set(params.executionId, { launch: request.start, execution });
        this.reply(id, execution);
        return;
      }
      case 'get': {
        const execution = this.runs.get(request.executionId)?.execution;
        this.reply(
          id,
          execution && request.detail
            ? { execution, detail: detailOf(execution) }
            : (execution ?? null),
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
      case 'cancel':
        if (this.runs.has(request.executionId))
          this.reply(id, this.finish(request.executionId, 'cancelled'));
        else
          this.send({
            kind: 'response',
            id,
            ok: false,
            error: { code: 'not_found', message: 'No such run.' },
          });
        return;
      case 'exit':
        this.reply(id, null);
        queueMicrotask(() => this.emit('exit', 0));
        return;
      default:
        this.reply(id, null);
    }
  }

  kill(): boolean {
    queueMicrotask(() => this.emit('exit', 137));
    return true;
  }

  update(
    executionId: string,
    patch: Partial<WorkerPipelineExecution>,
    event = 'execution.updated',
  ): WorkerPipelineExecution {
    const run = this.runs.get(executionId);
    if (!run) throw new Error(`No run ${executionId}.`);
    run.execution = { ...run.execution, ...patch };
    const { execution } = run;
    this.send({ kind: 'execution', executionId, event, execution });
    return execution;
  }

  finish(
    executionId: string,
    status: WorkerPipelineExecution['status'],
  ): WorkerPipelineExecution {
    const patch = { status, completedAt: null };
    const run = this.runs.get(executionId);
    const ended =
      run && isTerminalPipelineExecution({ ...run.execution, ...patch });
    return this.update(
      executionId,
      { status, completedAt: ended ? new Date().toISOString() : null },
      'execution.completed',
    );
  }

  private reply(id: number, value: unknown): void {
    this.send({ kind: 'response', id, ok: true, value });
  }

  send(message: PipelineHostMessage): void {
    queueMicrotask(() => this.emit('message', message));
  }
}

export function supervisorRunner(
  options: RelayRunnerOptions = {},
): RelayRunner {
  const owner = createPipelineOwnerChannel();
  const hosts: FakePipelineHost[] = [];
  const started = new Set<string>();
  const supervisor = new PipelineHostSupervisor({
    launch: (): PipelineHostProcess => {
      const host = new FakePipelineHost(started);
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
  const journal =
    options.journal === false
      ? undefined
      : new PipelineEventJournal(options.journal);
  const hostOf = (executionId: string): FakePipelineHost => {
    const host = hosts.find(({ runs }) => runs.has(executionId));
    if (!host) throw new Error(`No run ${executionId}.`);
    return host;
  };
  return {
    dispatcher: () => {
      const all = createWorkerPipelineHandlers(
        journal ? withPipelineEventJournal(supervisor, journal) : supervisor,
        {
          secrets: options.secrets ?? canarySecrets(),
          ...(journal && { journal }),
        },
      );
      return createCanopyDispatcher({
        profile: 'worker',
        definitions: RELAY_DEFINITIONS,
        handlers: {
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
            ...owner.handlers.instructions,
          },
          streams: {
            'worker.pipeline.execution.events':
              all.streams['worker.pipeline.execution.events'],
            ...owner.handlers.streams,
          },
        },
      });
    },
    launched: (executionId) =>
      hosts.flatMap(({ runs }) => runs.get(executionId) ?? [])[0]?.launch,
    output: (executionId, text) => {
      hostOf(executionId).send({
        kind: 'output',
        executionId,
        jobId: 'j',
        stepId: 's',
        stream: 'stdout',
        text,
      });
      return settle();
    },
    notify: (executionId, title) => {
      hostOf(executionId).send({
        kind: 'notification',
        executionId,
        stepId: 's',
        title,
        body: '',
      });
      return settle();
    },
    child: (executionId, execution, event = 'execution.updated') => {
      hostOf(executionId).send({
        kind: 'child',
        executionId,
        event,
        execution,
      });
      return settle();
    },
    update: (executionId, patch) => {
      hostOf(executionId).update(executionId, patch);
      return settle();
    },
    raise: (request) => hostOf(request.executionId).raise(request),
    finish: (executionId, status) => {
      hostOf(executionId).finish(executionId, status);
      return settle();
    },
    stop: async () => {
      journal?.close();
      await supervisor.stop();
    },
  };
}

export { supervisorRunner as fakeRunner };

export async function settle(): Promise<void> {
  for (let index = 0; index < 8; index += 1)
    await new Promise((resolve) => setImmediate(resolve));
}

interface TextListener {
  message(text: string): void;
  close(): void;
}

function textOutbox(): {
  push: (text: string) => void;
  listen: (next: TextListener) => void;
  end: () => void;
  readonly ended: boolean;
} {
  const pending: string[] = [];
  let listener: TextListener | undefined;
  let ended = false;
  return {
    push: (text) => {
      const to = listener;
      if (to) queueMicrotask(() => to.message(text));
      else pending.push(text);
    },
    listen: (next) => {
      listener = next;
      for (const text of pending.splice(0)) next.message(text);
      if (ended) queueMicrotask(() => next.close());
    },
    end: () => {
      if (ended) return;
      ended = true;
      queueMicrotask(() => listener?.close());
    },
    get ended() {
      return ended;
    },
  };
}

export function serveRunnerOverText(runner: RelayRunner): {
  send(text: string): void;
  listen(listener: TextListener): void;
  close(): void;
  readonly frames: readonly string[];
} {
  const controller = new AbortController();
  const outbox = textOutbox();
  const frames: string[] = [];
  const inbound: CanopyJsonRpcMessage[] = [];
  let waiting: PromiseWithResolvers<CanopyJsonRpcMessage> | undefined;
  const stop = (): void => {
    controller.abort();
    waiting?.reject(canopyUnavailableError());
    waiting = undefined;
    outbox.end();
  };
  serveLocalWorkerBinding({
    dispatcher: runner.dispatcher(),
    definitions: RELAY_DEFINITIONS,
    caller: RELAY_CALLER,
    connection: {
      signal: controller.signal,
      send: (message) => {
        if (outbox.ended) return Promise.reject(canopyUnavailableError());
        const text = JSON.stringify(message);
        frames.push(text);
        outbox.push(text);
        return Promise.resolve();
      },
      receive: () => {
        if (outbox.ended) return Promise.reject(canopyUnavailableError());
        const next = inbound.shift();
        if (next) return Promise.resolve(next);
        waiting = Promise.withResolvers();
        return waiting.promise;
      },
      close: stop,
    },
  });
  return {
    frames,
    send: (text) => {
      if (outbox.ended) return;
      frames.push(text);
      const message = CanopyJsonRpcMessageSchema.parse(JSON.parse(text));
      queueMicrotask(() => {
        const receiver = waiting;
        waiting = undefined;
        if (receiver) receiver.resolve(message);
        else inbound.push(message);
      });
    },
    listen: outbox.listen,
    close: stop,
  };
}

export function serveRunnerOverRelayLeg(
  runner: RelayRunner,
  sessionKey: Uint8Array,
): {
  receive(text: string): void;
  listen(listener: TextListener): void;
  close(): void;
  readonly envelopes: readonly string[];
  readonly leases: readonly { leaseEpoch: number; expiresAt: number }[];
} {
  const envelopes: string[] = [];
  const leases: { leaseEpoch: number; expiresAt: number }[] = [];
  const outbox = textOutbox();
  const leg = servePipelineRelayLeg({
    dispatcher: runner.dispatcher(),
    definitions: RELAY_DEFINITIONS,
    caller: RELAY_CALLER,
    sessionKey,
    send: (text) => {
      if (outbox.ended) return false;
      outbox.push(text);
      return true;
    },
    onEnded: outbox.end,
    onLease: (lease): void => {
      leases.push(lease);
    },
    trace: (_direction, envelope) => envelopes.push(envelope),
  });
  return {
    envelopes,
    leases,
    receive: (text) => {
      if (!outbox.ended) queueMicrotask(() => leg.receive(text));
    },
    listen: outbox.listen,
    close: () => {
      leg.close();
      outbox.end();
    },
  };
}
