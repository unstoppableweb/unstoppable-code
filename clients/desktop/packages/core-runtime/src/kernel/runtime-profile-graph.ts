import type {
  CanopyCallerDescriptor,
  CanopyInstructionDefinitionMap,
  CanopyQueryDefinitionMap,
  CanopyStreamDefinitionMap,
} from '@canopy/protocol/canopy-core';
import { createCanopyDispatcher } from '../runtime/dispatcher';
import type {
  CanopyDispatcher,
  CanopyDispatcherHandlerMap,
  CanopyDispatcherInstructionHandlerMap,
  CanopyDispatcherStreamHandlerMap,
  CanopyHandlerContext,
  CanopyRuntimeDefinitionMaps,
  CanopyRuntimeProfile,
  CanopyStreamSink,
} from '../runtime/types';
import {
  createCanopyRuntime,
  reportAbandonedAfter,
  type CanopyRuntime,
  type CanopyRuntimeIdentity,
  type CreateCanopyRuntimeOptions,
} from './canopy-runtime';
import {
  createOperationRegistry,
  type RuntimeOperationOwner,
} from './operation-registry';
import { runtimeProfileInstalls } from './runtime-profile-manifest';
import { scopeForwardedIdempotency } from './peer-scoped-idempotency';
import {
  digestKeyedInstructionKey,
  keyedInstructionReplay,
} from './keyed-instruction-fingerprint';
import {
  OPERATION_RECEIPT_QUERY,
  operationReceiptModule,
  routeOperationReceiptLookups,
  routeOperationReceiptSeals,
  OPERATION_RECEIPT_SEAL,
  scopeForwardedDispatchTags,
  type OperationReceiptState,
} from './operation-receipt-routing';
import {
  createWorkerOperationReceiptQuery,
  createWorkerOperationReceiptSeal,
} from '../runtime/worker-operation-receipts';
import {
  createInProcessWorkerBinding,
  localWorkerTransportOf,
  type WorkerBindingPair,
} from '../runtime/in-process-worker-binding';
import type { LocalWorkerTransport } from '../runtime/local-worker-transport';
import type { SupervisedLocalWorker } from '../runtime/supervised-local-worker';
import {
  createWorkerExecutorReceipts,
  type WorkerExecutorReceipts,
} from '../runtime/worker-executor-receipts';
import {
  createServiceContainer,
  type RuntimeService,
} from './service-container';
import {
  createShutdownSequence,
  type ShutdownPhase,
} from './shutdown-sequence';

type Plane = RuntimeService['plane'];
type ModuleHandler = {
  run(params: unknown, context: CanopyHandlerContext): unknown;
}['run'];
type ModuleStreamHandler = {
  run(
    params: unknown,
    context: CanopyHandlerContext,
    sink: CanopyStreamSink<unknown>,
  ): Promise<(() => void) | void>;
}['run'];

export type RuntimeModuleDefinitions = CanopyRuntimeDefinitionMaps<
  CanopyQueryDefinitionMap,
  CanopyInstructionDefinitionMap,
  CanopyStreamDefinitionMap
>;
export interface RuntimeModuleHandlers {
  queries: Readonly<Record<string, ModuleHandler>>;
  instructions: Readonly<Record<string, ModuleHandler>>;
  streams: Readonly<Record<string, ModuleStreamHandler>>;
}

export interface RuntimeModule {
  name: string;
  plane: Plane;
  providerSdk?: boolean;
  services?: readonly RuntimeService[];
  definitions: RuntimeModuleDefinitions;
  handlers: RuntimeModuleHandlers;
  schemaRevisions?: Readonly<Record<string, number>>;
}

export function defineRuntimeModule<
  const Q extends CanopyQueryDefinitionMap,
  const I extends CanopyInstructionDefinitionMap,
  const S extends CanopyStreamDefinitionMap,
>(
  module: Omit<RuntimeModule, 'definitions' | 'handlers'> & {
    definitions: CanopyRuntimeDefinitionMaps<Q, I, S>;
    handlers: {
      queries: CanopyDispatcherHandlerMap<Q>;
      instructions: CanopyDispatcherInstructionHandlerMap<I>;
      streams: CanopyDispatcherStreamHandlerMap<S>;
    };
  },
): RuntimeModule {
  return module;
}

export interface CreateRuntimeProfileGraphOptions {
  profile: CanopyRuntimeProfile;
  identity: CanopyRuntimeIdentity;
  daemonEpoch?: string;
  modules: readonly RuntimeModule[];
  phaseDeadlineMs: number;
  onServiceStart?: (name: string, durationMs: number) => void;
  shutdownTimeoutMs?: number;
  principalFor?: CreateCanopyRuntimeOptions<
    CanopyQueryDefinitionMap,
    CanopyInstructionDefinitionMap,
    CanopyStreamDefinitionMap,
    CanopyDispatcher
  >['principalFor'];
  workerCaller?: CanopyCallerDescriptor;
  workerBinding?: WorkerBindingPair;
  supervisedWorker?: {
    readonly modules: readonly SupervisedWorkerModule[];
    readonly worker: SupervisedLocalWorker;
  };
  peerScopedIdempotency?: ReadonlySet<string>;
  instructionGuard?: RuntimeInstructionGuard;
  prepareWorkerQuery?: Readonly<
    Record<string, (params: unknown, context: CanopyHandlerContext) => unknown>
  >;
  wrapWorkerQuery?: Readonly<Record<string, RuntimeWorkerQueryWrap>>;
  drainedQueries?: ReadonlySet<string>;
  streamGuard?: RuntimeStreamGuard;
  replayedKeyedInstructions?: ReadonlySet<string>;
  operationReceipts?: boolean;
  maxDispatchTagsForPrincipal?: (principal: string) => number | undefined;
  pooledDispatchTagPrincipal?: (principal: string) => boolean;
}

function withOperationReceipts(
  options: CreateRuntimeProfileGraphOptions,
  state: OperationReceiptState,
): CreateRuntimeProfileGraphOptions {
  if (!options.operationReceipts) return options;
  const { supervisedWorker } = options;
  if (supervisedWorker) {
    const declares = (
      kind: 'queries' | 'instructions',
      name: string,
    ): boolean =>
      supervisedWorker.modules.some(({ definitions }) =>
        Object.prototype.hasOwnProperty.call(definitions[kind], name),
      );
    if (
      !declares('queries', OPERATION_RECEIPT_QUERY) ||
      !declares('instructions', OPERATION_RECEIPT_SEAL)
    )
      throw new Error(
        `A supervised worker serving receipts must declare ${OPERATION_RECEIPT_QUERY} and ${OPERATION_RECEIPT_SEAL}`,
      );
    state.workerIncarnation = (): number =>
      supervisedWorker.worker.incarnation();
    return options;
  }
  const module = operationReceiptModule(state);
  return { ...options, modules: [...options.modules, module] };
}

function executorReceiptsFor(
  instructions: CanopyInstructionDefinitionMap,
  options: CreateRuntimeProfileGraphOptions,
): WorkerExecutorReceipts {
  const {
    replayedKeyedInstructions,
    maxDispatchTagsForPrincipal,
    pooledDispatchTagPrincipal,
  } = options;
  const digest = digestKeyedInstructionKey;
  const principalBound = {
    ...(maxDispatchTagsForPrincipal && { maxDispatchTagsForPrincipal }),
    ...(pooledDispatchTagPrincipal && { pooledDispatchTagPrincipal }),
  };
  if (replayedKeyedInstructions === undefined)
    return createWorkerExecutorReceipts(instructions, {
      digest,
      ...principalBound,
    });
  for (const name of replayedKeyedInstructions)
    if (instructions[name]?.idempotency !== 'keyed')
      throw new Error(`Replayed worker instruction ${name} must be keyed`);
  return createWorkerExecutorReceipts(instructions, {
    replay: keyedInstructionReplay(replayedKeyedInstructions),
    digest,
    ...principalBound,
  });
}

function serveOperationReceipts(
  options: CreateRuntimeProfileGraphOptions,
  state: OperationReceiptState,
  receipts: WorkerExecutorReceipts,
  instructions: CanopyInstructionDefinitionMap,
): void {
  if (!options.operationReceipts) return;
  const served = {
    receipts,
    instructions,
    daemonEpoch: (): string => state.daemonEpoch ?? 'worker',
  };
  state.query = createWorkerOperationReceiptQuery(served);
  state.seal = createWorkerOperationReceiptSeal(served);
}

function withExecutorReceipts(
  receipts: WorkerExecutorReceipts,
  instructions: RuntimeModuleHandlers['instructions'],
): RuntimeModuleHandlers['instructions'] {
  const { [OPERATION_RECEIPT_SEAL]: seal, ...recorded } = instructions;
  return {
    ...receipts.wrap(recorded),
    ...(seal && { [OPERATION_RECEIPT_SEAL]: seal }),
  };
}

export interface SupervisedWorkerModule {
  readonly name: string;
  readonly definitions: RuntimeModuleDefinitions;
  readonly schemaRevisions?: Readonly<Record<string, number>>;
}

interface ComposedModules {
  definitions: RuntimeModuleDefinitions;
  handlers: RuntimeModuleHandlers;
  owners: RuntimeOperationOwner[];
  services: RuntimeService[];
  schemaRevisions: Record<string, number>;
}

const KINDS = ['queries', 'instructions', 'streams'] as const;
const OPERATION_KINDS = {
  queries: 'query',
  instructions: 'instruction',
  streams: 'stream',
} as const;

function admitDefinitions(
  profile: CanopyRuntimeProfile,
  module: string,
  kind: (typeof KINDS)[number],
  declared: Readonly<Record<string, { kind: string }>>,
): string[] {
  for (const [operation, definition] of Object.entries(declared)) {
    if (definition.kind !== OPERATION_KINDS[kind])
      throw new Error(
        `Module ${module} declares ${operation} as a ${definition.kind} in its ${kind}`,
      );
    if (!runtimeProfileInstalls(profile, operation, OPERATION_KINDS[kind]))
      throw new Error(
        `Runtime profile ${profile} does not install ${operation}`,
      );
  }
  return Object.keys(declared);
}

function composeModules(
  profile: CanopyRuntimeProfile,
  modules: readonly RuntimeModule[],
): ComposedModules {
  const composed: ComposedModules = {
    definitions: { queries: {}, instructions: {}, streams: {} },
    handlers: { queries: {}, instructions: {}, streams: {} },
    owners: [],
    services: [],
    schemaRevisions: {},
  };
  for (const {
    name,
    plane,
    providerSdk,
    services = [],
    schemaRevisions = {},
    ...maps
  } of modules) {
    if (profile !== 'core+worker' && profile !== plane)
      throw new Error(
        `Runtime profile ${profile} cannot host ${plane} module ${name}`,
      );
    if (plane === 'core' && providerSdk === true)
      throw new Error(`Core module ${name} cannot carry a provider SDK`);
    for (const service of services)
      if (service.plane !== plane)
        throw new Error(
          `Module ${name} cannot host ${service.plane} service ${service.name}`,
        );
    const operations: string[] = [];
    for (const kind of KINDS) {
      const names = admitDefinitions(
        profile,
        name,
        kind,
        maps.definitions[kind],
      );
      const handled = Object.keys(maps.handlers[kind]);
      if (
        handled.length !== names.length ||
        !handled.every((op) => names.includes(op))
      )
        throw new Error(`Module ${name} must handle exactly its own ${kind}`);
      operations.push(...names);
      Object.assign(composed.definitions[kind], maps.definitions[kind]);
      Object.assign(composed.handlers[kind], maps.handlers[kind]);
    }
    for (const [operation, revision] of Object.entries(schemaRevisions)) {
      if (!operations.includes(operation))
        throw new Error(
          `Module ${name} cannot advertise a revision of ${operation}`,
        );
      composed.schemaRevisions[operation] = revision;
    }
    composed.owners.push({ name, plane, operations });
    composed.services.push(...services);
  }
  return composed;
}

function untilAborted(signal: AbortSignal): Promise<never> {
  return new Promise((_resolve, reject) => {
    const fail = (): void => reject(new Error('Shutdown phase aborted'));
    if (signal.aborted) fail();
    else signal.addEventListener('abort', fail, { once: true });
  });
}

function createWorkerRuntime(
  options: CreateRuntimeProfileGraphOptions,
  { definitions, handlers, owners, services }: ComposedModules,
  state: OperationReceiptState,
): CanopyRuntime<CanopyDispatcher> & { executor: WorkerExecutor } {
  const profile = 'worker';
  const operations = createOperationRegistry({ profile, definitions, owners });
  const container = createServiceContainer({ profile, services });
  const { shutdownTimeoutMs } = options;
  const abandoned = new Set<string>();
  const receipts = executorReceiptsFor(definitions.instructions, options);
  serveOperationReceipts(options, state, receipts, definitions.instructions);
  const dispatcher = createCanopyDispatcher({
    profile,
    definitions,
    handlers: {
      ...handlers,
      instructions: withExecutorReceipts(receipts, handlers.instructions),
    },
    shutdownTimeoutMs,
    ...(options.drainedQueries && { drainOnAbort: options.drainedQueries }),
    onShutdownAbandoned: (operations) => {
      for (const operation of operations) abandoned.add(operation);
    },
  });
  const phase = (
    id: ShutdownPhase['id'],
    name: string,
    run: ShutdownPhase['run'],
  ): ShutdownPhase => ({ id, name, deadlineMs: options.phaseDeadlineMs, run });
  const sequence = createShutdownSequence({
    phases: [
      phase(1, 'drain-instructions', () => dispatcher.drainInstructions()),
      phase(2, 'publish-stopping', () => container.markStopping()),
      phase(3, 'cancel-work', async (signal) => {
        try {
          await Promise.race([dispatcher.shutdown(), untilAborted(signal)]);
        } finally {
          await reportAbandonedAfter(abandoned, () =>
            container.stopPhase(3, signal),
          );
        }
      }),
      phase(4, 'stop-schedulers', (signal) => container.stopPhase(4, signal)),
      phase(5, 'stop-processes', (signal) => container.stopPhase(5, signal)),
      phase(6, 'flush', (signal) => container.stopPhase(6, signal)),
      phase(7, 'close-resources', (signal) => container.stopPhase(7, signal)),
    ],
  });
  return {
    dispatcher,
    operations,
    start: (signal) => container.start(signal),
    health: () => container.health(),
    shutdown: (reason) => sequence.run(reason),
    executor: { definitions, receipts },
  };
}

export type RuntimeInstructionGuardRelease = (() => void) & {
  readonly within?: <T>(run: () => T) => T;
  readonly awaitHandler?: boolean;
  readonly resolveResult?: (workerResult: unknown) => unknown;
};

export type RuntimeWorkerQueryWrap = (
  forward: (params: unknown, context: CanopyHandlerContext) => unknown,
  params: unknown,
  context: CanopyHandlerContext,
) => Promise<unknown>;

export type RuntimeInstructionGuard = (
  operation: string,
  params: unknown,
  context: CanopyHandlerContext,
) =>
  | void
  | RuntimeInstructionGuardRelease
  | Promise<void | RuntimeInstructionGuardRelease>;

function guardedInstructions(
  instructions: RuntimeModuleHandlers['instructions'],
  guard: RuntimeInstructionGuard | undefined,
): RuntimeModuleHandlers['instructions'] {
  if (!guard) return instructions;
  return Object.fromEntries(
    Object.entries(instructions).map(([operation, forward]) => [
      operation,
      async (params: unknown, context: CanopyHandlerContext) => {
        const release = await guard(operation, params, context);
        if (!release) return forward(params, context);
        const worker: { settled?: Promise<void> } = {};
        const within: <T>(run: () => T) => T =
          release.within ?? ((run) => run());
        try {
          const result = await within(() =>
            forward(params, {
              ...context,
              workerSettlement: (settled) => {
                worker.settled = settled;
              },
              ...(release.awaitHandler && { holdWorkerReply: true }),
            }),
          );
          return release.resolveResult ? release.resolveResult(result) : result;
        } finally {
          if (worker.settled) void worker.settled.then(release);
          else release();
        }
      },
    ]),
  );
}

export type RuntimeStreamGuard = (
  operation: string,
  params: unknown,
  context: CanopyHandlerContext,
  sink: CanopyStreamSink<unknown>,
) => void | (() => void);

function guardedStreams(
  streams: RuntimeModuleHandlers['streams'],
  guard: RuntimeStreamGuard | undefined,
): RuntimeModuleHandlers['streams'] {
  if (!guard) return streams;
  return Object.fromEntries(
    Object.entries(streams).map(([operation, forward]) => [
      operation,
      async (
        params: unknown,
        context: CanopyHandlerContext,
        sink: CanopyStreamSink<unknown>,
      ) => {
        const release = guard(operation, params, context, sink);
        if (!release) return forward(params, context, sink);
        let close: (() => void) | void;
        try {
          close = await forward(params, context, sink);
        } catch (error) {
          release();
          throw error;
        }
        return (): void => {
          release();
          close?.();
        };
      },
    ]),
  );
}

function scopedForwarders(
  forwarders: RuntimeModuleHandlers,
  options: CreateRuntimeProfileGraphOptions,
  receipts: {
    state: OperationReceiptState;
    instructions: CanopyInstructionDefinitionMap;
  },
): RuntimeModuleHandlers {
  const peerScopedIdempotency = options.peerScopedIdempotency ?? new Set();
  const instructions = scopeForwardedIdempotency(
    forwarders.instructions,
    peerScopedIdempotency,
  );
  const streams = guardedStreams(forwarders.streams, options.streamGuard);
  const queries = { ...forwarders.queries };
  for (const [name, prepare] of Object.entries(
    options.prepareWorkerQuery ?? {},
  )) {
    const forward = queries[name];
    if (!forward) throw new Error(`Missing worker query ${name}`);
    queries[name] = (params, context): unknown =>
      forward(prepare(params, context), context);
  }
  for (const name of options.drainedQueries ?? []) {
    const forward = queries[name];
    if (!forward) continue;
    queries[name] = async (params, context): Promise<unknown> => {
      let settled: Promise<void> | undefined;
      try {
        return await forward(params, {
          ...context,
          workerSettlement: (worker) => {
            settled = worker;
          },
        });
      } catch (error) {
        await settled;
        throw error;
      }
    };
  }
  for (const [name, wrap] of Object.entries(options.wrapWorkerQuery ?? {})) {
    const forward = queries[name];
    if (!forward) throw new Error(`Missing worker query ${name}`);
    queries[name] = (params, context): Promise<unknown> =>
      wrap(forward, params, context);
  }
  if (!options.operationReceipts)
    return {
      ...forwarders,
      queries,
      instructions: guardedInstructions(
        scopeForwardedDispatchTags(instructions),
        options.instructionGuard,
      ),
      streams,
    };
  return {
    ...forwarders,
    streams,
    queries: routeOperationReceiptLookups(queries, {
      instructions: receipts.instructions,
      peerScopedIdempotency,
      state: receipts.state,
    }),
    instructions: guardedInstructions(
      scopeForwardedDispatchTags(
        routeOperationReceiptSeals(instructions, {
          instructions: receipts.instructions,
          peerScopedIdempotency,
          state: receipts.state,
        }),
      ),
      options.instructionGuard,
    ),
  };
}

function supervisedInstructions(
  options: CreateRuntimeProfileGraphOptions,
): CanopyInstructionDefinitionMap {
  const instructions: Record<string, CanopyInstructionDefinitionMap[string]> =
    {};
  for (const { definitions } of options.supervisedWorker?.modules ?? [])
    Object.assign(instructions, definitions.instructions);
  return instructions;
}

function bindBundledWorker(
  options: CreateRuntimeProfileGraphOptions,
  state: OperationReceiptState,
  onShutdownAbandoned: (operations: readonly string[]) => void,
): {
  handlers: RuntimeModuleHandlers;
  worker: CanopyDispatcher | null;
  transport: LocalWorkerTransport | null;
  close: () => void;
} {
  const { supervisedWorker } = options;
  if (supervisedWorker)
    return {
      handlers: scopedForwarders(supervisedWorker.worker.forwarders, options, {
        state,
        instructions: supervisedInstructions(options),
      }),
      worker: null,
      transport: supervisedWorker.worker.transport,
      close: () => undefined,
    };
  const modules = options.modules.filter(({ plane }) => plane === 'worker');
  const { definitions, handlers } = composeModules('core+worker', modules);
  if (modules.length === 0)
    return {
      handlers: { queries: {}, instructions: {}, streams: {} },
      worker: null,
      transport: null,
      close: () => undefined,
    };
  if (options.workerCaller === undefined)
    throw new Error('Bundled worker modules require a workerCaller');
  if (options.workerBinding === undefined)
    throw new Error('Bundled worker modules require a workerBinding');
  const receipts = executorReceiptsFor(definitions.instructions, options);
  serveOperationReceipts(options, state, receipts, definitions.instructions);
  const worker = createCanopyDispatcher({
    profile: 'worker',
    definitions,
    handlers: {
      ...handlers,
      instructions: withExecutorReceipts(receipts, handlers.instructions),
    },
    shutdownTimeoutMs: options.shutdownTimeoutMs,
    ...(options.drainedQueries && { drainOnAbort: options.drainedQueries }),
    onShutdownAbandoned,
  });
  const binding = createInProcessWorkerBinding({
    dispatcher: worker,
    definitions,
    caller: options.workerCaller,
    pair: options.workerBinding,
    receipts,
  });
  return {
    handlers: scopedForwarders(binding.forwarders, options, {
      state,
      instructions: definitions.instructions,
    }),
    worker,
    transport: localWorkerTransportOf(binding, definitions.instructions),
    close: () => binding.close(),
  };
}

function supervisedModules(
  options: CreateRuntimeProfileGraphOptions,
  state: OperationReceiptState,
): RuntimeModule[] {
  const { supervisedWorker, profile } = options;
  if (supervisedWorker === undefined) return [];
  if (profile !== 'core+worker')
    throw new Error(`Runtime profile ${profile} cannot supervise a worker`);
  if (options.modules.some(({ plane }) => plane === 'worker'))
    throw new Error('A supervised worker hosts every worker module');
  const forwarders = scopedForwarders(
    supervisedWorker.worker.forwarders,
    options,
    { state, instructions: supervisedInstructions(options) },
  );
  const routes = <T>(
    from: Readonly<Record<string, T>>,
    names: Readonly<Record<string, unknown>>,
  ): Record<string, T> =>
    Object.fromEntries(
      Object.keys(names).map((name) => {
        const route = from[name];
        if (route === undefined)
          throw new Error(`The supervised worker does not serve ${name}`);
        return [name, route];
      }),
    );
  return supervisedWorker.modules.map(
    ({ name, definitions, schemaRevisions }) => ({
      name,
      plane: 'worker',
      definitions,
      ...(schemaRevisions && { schemaRevisions }),
      handlers: {
        queries: routes(forwarders.queries, definitions.queries),
        instructions: routes(forwarders.instructions, definitions.instructions),
        streams: routes(forwarders.streams, definitions.streams),
      },
    }),
  );
}

export interface WorkerExecutor {
  readonly definitions: RuntimeModuleDefinitions;
  readonly receipts: WorkerExecutorReceipts;
}

export interface RuntimeProfileGraph extends CanopyRuntime<CanopyDispatcher> {
  readonly localWorker: LocalWorkerTransport | null;
  readonly executor: WorkerExecutor | null;
}

export function createRuntimeProfileGraph(
  input: CreateRuntimeProfileGraphOptions,
): RuntimeProfileGraph {
  const state: OperationReceiptState = {};
  const options = withOperationReceipts(input, state);
  const { profile, shutdownTimeoutMs } = options;
  const composed = composeModules(profile, [
    ...options.modules,
    ...supervisedModules(options, state),
  ]);
  if (profile === 'worker')
    return {
      ...createWorkerRuntime(options, composed, state),
      localWorker: null,
    };
  let localWorker: LocalWorkerTransport | null = null;
  const graph = createCanopyRuntime({
    profile,
    identity: options.identity,
    daemonEpoch: options.daemonEpoch,
    definitions: composed.definitions,
    owners: composed.owners,
    services: composed.services,
    schemaRevisions: composed.schemaRevisions,
    principalFor: options.principalFor,
    phaseDeadlineMs: options.phaseDeadlineMs,
    ...(options.onServiceStart && { onServiceStart: options.onServiceStart }),
    createDispatcher: (input) => {
      state.daemonEpoch = input.daemonEpoch;
      const definitions: RuntimeModuleDefinitions = input.definitions;
      const runtime: RuntimeModuleHandlers = {
        ...input.runtimeHandlers,
        instructions: {},
      };
      const {
        handlers: bound,
        worker,
        transport,
        close: closeBinding,
      } = bindBundledWorker(options, state, input.onShutdownAbandoned);
      localWorker = transport;
      const core = composeModules(
        profile,
        options.modules.filter(({ plane }) => plane === 'core'),
      ).handlers;
      const bundle = createCanopyDispatcher({
        profile: input.profile,
        definitions,
        handlers: {
          queries: { ...core.queries, ...bound.queries, ...runtime.queries },
          instructions: { ...core.instructions, ...bound.instructions },
          streams: { ...core.streams, ...bound.streams, ...runtime.streams },
        },
        shutdownTimeoutMs,
        ...(options.drainedQueries && { drainOnAbort: options.drainedQueries }),
        onShutdownAbandoned: input.onShutdownAbandoned,
      });
      if (worker === null) return bundle;
      const drain = bundle.drainInstructions.bind(bundle);
      const close = bundle.shutdown.bind(bundle);
      return Object.assign(bundle, {
        drainInstructions: (): void => {
          drain();
          worker.drainInstructions();
        },
        shutdown: async (): Promise<void> => {
          try {
            await close();
          } finally {
            closeBinding();
            await worker.shutdown();
          }
        },
      });
    },
  });
  return Object.assign(graph, { localWorker, executor: null });
}
