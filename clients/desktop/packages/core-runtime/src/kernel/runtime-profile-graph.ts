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
// Method-derived signatures are bivariant, so the typed maps accepted by
// `defineRuntimeModule` widen without casts; the dispatcher still validates
// params and results against each definition's schemas.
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

/** One plane's domain slice: its operations, handlers, and services. */
export interface RuntimeModule {
  name: string;
  plane: Plane;
  /** Host-declared provider dependency; concrete composition roots must also check imports at build time. */
  providerSdk?: boolean;
  services?: readonly RuntimeService[];
  definitions: RuntimeModuleDefinitions;
  handlers: RuntimeModuleHandlers;
  /**
   * Minor schema revisions (protocol rule 5) the module serves above its
   * operations' version 1 schemas; advertised on the manifest and handshake.
   */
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
  /** Shared with a host journal's cursors; see `CreateCanopyRuntimeOptions`. */
  daemonEpoch?: string;
  modules: readonly RuntimeModule[];
  /**
   * Per shutdown phase; phase 3 must outlast `shutdownTimeoutMs` once per
   * dispatcher it closes (core then worker). The abort grace sits inside it.
   */
  phaseDeadlineMs: number;
  /** A core's service start timings; see `CreateCanopyRuntimeOptions`. */
  onServiceStart?: (name: string, durationMs: number) => void;
  shutdownTimeoutMs?: number;
  principalFor?: CreateCanopyRuntimeOptions<
    CanopyQueryDefinitionMap,
    CanopyInstructionDefinitionMap,
    CanopyStreamDefinitionMap,
    CanopyDispatcher
  >['principalFor'];
  /** Trusted owning-core identity and grants for the bundled worker boundary. */
  workerCaller?: CanopyCallerDescriptor;
  /** Required for bundled worker modules; the host supplies serialized envelopes. */
  workerBinding?: WorkerBindingPair;
  /**
   * Split composition: the worker modules run in a separate supervised
   * process, so the graph declares them and routes them through `worker`,
   * and `modules` holds no worker module. Only `core+worker` installs it.
   */
  supervisedWorker?: {
    readonly modules: readonly SupervisedWorkerModule[];
    readonly worker: SupervisedLocalWorker;
  };
  /**
   * Forwarded worker instructions whose idempotency keys are scoped to the
   * interface caller before they cross the worker binding (CAN-5629).
   */
  peerScopedIdempotency?: ReadonlySet<string>;
  /**
   * Runs on the core before every forwarded worker instruction reaches a
   * bundled or supervised worker, so a refusal it throws applies to every
   * caller in both modes (CAN-4730 E2-G). The worker never sees a refused
   * instruction.
   */
  instructionGuard?: RuntimeInstructionGuard;
  /** Narrow validated query inputs using the interface caller before the
   * worker binding replaces that caller with the owning core. */
  prepareWorkerQuery?: Readonly<
    Record<string, (params: unknown, context: CanopyHandlerContext) => unknown>
  >;
  /**
   * Queries whose cancel or deadline is answered only once their handler has
   * settled (CAN-9912), on the core and worker dispatchers alike. The core's
   * forwarder of each waits for the worker's own reply before rejecting.
   */
  drainedQueries?: ReadonlySet<string>;
  /**
   * Runs on the core before every forwarded worker stream opens on a bundled
   * or supervised worker, as `instructionGuard` does for instructions
   * (CAN-8039).
   */
  streamGuard?: RuntimeStreamGuard;
  /**
   * Keyed worker instructions whose repeated key replays the first
   * request's settlement instead of running again (CAN-4733). Applies to the
   * bundled worker and to a `worker` profile graph.
   */
  replayedKeyedInstructions?: ReadonlySet<string>;
  /**
   * Serve `worker.operation.receipt.get` and `.seal` over the worker's
   * executor receipts (CAN-4733), with each forwarded dispatch tag scoped to
   * its caller.
   */
  operationReceipts?: boolean;
  /**
   * Dispatch tags a caller principal may record or seal in one worker run,
   * across every peer it opens (CAN-4733), or undefined for a principal held
   * only by the run-wide bound, as every principal is when it is unset.
   */
  maxDispatchTagsForPrincipal?: (principal: string) => number | undefined;
  /**
   * Whether a tag principal draws on the worker receipts' pool, at most half
   * the run-wide bound for every pooled principal together. Unset, no
   * principal is pooled.
   */
  pooledDispatchTagPrincipal?: (principal: string) => boolean;
}

/**
 * The options with the receipt module where this composition hosts worker
 * modules. A supervised worker's binding forwards only what its host
 * declared, so that host must list the query and the seal among its modules.
 */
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

/** Lets the receipt module answer from this worker's receipts. */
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
    // The core's forwarder answers with its own epoch; this is the worker's view.
    daemonEpoch: (): string => state.daemonEpoch ?? 'worker',
  };
  state.query = createWorkerOperationReceiptQuery(served);
  state.seal = createWorkerOperationReceiptSeal(served);
}

/**
 * The worker's instruction handlers, each recording executor receipts except
 * the seal, which reads and seals receipts instead of being one.
 */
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

/** A worker module served by a supervised worker process: its name and operations. */
export interface SupervisedWorkerModule {
  readonly name: string;
  readonly definitions: RuntimeModuleDefinitions;
  /** The revisions the worker serves above version 1, for the core's manifest. */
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

/** Each definition must sit in its own kind's map and be installed by the profile. */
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

/** Operation ownership and planes are checked by the operation registry. */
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

/**
 * `core.runtime` is core-plane, so a worker graph mirrors its 7 phases. Its
 * instruction handlers record executor receipts, as a bundled worker's do.
 */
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

/**
 * Checks one forwarded instruction on the core; throws to refuse it. An
 * admitted instruction may return a release, called once the worker itself
 * has settled it, so the guard knows which admitted instructions are still
 * running. A cancel or deadline that rejects the call early does not release
 * it; the worker's own settlement, or the binding's stop, does. A release
 * may carry `within`, which the instruction is then forwarded inside, so the
 * guard can see a nested request it admitted.
 */
export type RuntimeInstructionGuardRelease = (() => void) & {
  readonly within?: <T>(run: () => T) => T;
  /**
   * Release only once the worker's handler settles: the forwarded call
   * carries no deadline or cancel to the worker (CAN-9221).
   */
  readonly awaitHandler?: boolean;
  /**
   * Optional core-side result resolver run once the worker accepts the call
   * (CAN-9912: lets `worker.git.action.cancel` resolve against the core's
   * repository-chain cancellation registry using the interface caller's
   * principal after the worker validates caller and scope selection).
   */
  readonly resolveResult?: (workerResult: unknown) => unknown;
};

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
          // Never sent, so nothing runs: release now.
          if (worker.settled) void worker.settled.then(release);
          else release();
        }
      },
    ]),
  );
}

/**
 * Checks one forwarded stream on the core before it opens; throws to refuse
 * it, which ends the stream with that error. An admitted stream may return a
 * release, called once the stream's cleanup runs. The guard may end an
 * admitted stream later through `sink`.
 */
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

/**
 * A binding's forwarders with the opted-in instructions' keys scoped per
 * caller, and with dispatch tags and receipt lookups scoped the same way
 * when the graph serves operation receipts (CAN-4733).
 */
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
    // A cancel or deadline rejects the forward at once; the worker's reply,
    // sent only after its handler settles, or the binding's stop ends it.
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
  // Dispatch tags are scoped on every forward, whether or not this graph
  // answers receipt lookups: the worker refuses a tag the core did not scope.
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

/** Every instruction the supervised worker's modules declare. */
function supervisedInstructions(
  options: CreateRuntimeProfileGraphOptions,
): CanopyInstructionDefinitionMap {
  const instructions: Record<string, CanopyInstructionDefinitionMap[string]> =
    {};
  for (const { definitions } of options.supervisedWorker?.modules ?? [])
    Object.assign(instructions, definitions.instructions);
  return instructions;
}

/**
 * Bundled worker modules run on a worker dispatcher behind the binding; the
 * core dispatcher holds only the binding's forwarders for their operations.
 */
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
  // The executor half of shared idempotency (CAN-4132).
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

/**
 * The supervised worker's modules as the registry sees them: worker-plane
 * owners whose handlers are only the core's routes to the worker process.
 */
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

/** What a core needs to serve a worker graph's dispatcher across a binding. */
export interface WorkerExecutor {
  readonly definitions: RuntimeModuleDefinitions;
  readonly receipts: WorkerExecutorReceipts;
}

export interface RuntimeProfileGraph extends CanopyRuntime<CanopyDispatcher> {
  /**
   * The core's transport to the bundled local worker, for dispatch records
   * (CAN-4132); null when the graph bundles no worker module.
   */
  readonly localWorker: LocalWorkerTransport | null;
  /** A `worker` graph's maps and receipts, for its binding; null otherwise. */
  readonly executor: WorkerExecutor | null;
}

/** Builds a `core`, `worker`, or bundled `core+worker` runtime from modules. */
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
    // Runs after the operation registry validated the whole graph.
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
      // Worker handlers never join this map, so a missing forwarder fails
      // dispatcher validation instead of reaching a worker handler directly.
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
