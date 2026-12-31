import {
  CANOPY_HOST_EXECUTION_MEMBER_OPERATIONS,
  CANOPY_NOT_ADMITTED_CODE,
  CANOPY_OUTCOME_UNKNOWN_CODE,
  CanopyCallerDescriptorSchema,
  CanopyErrorPayloadSchema,
  canopyErrorSchemaDeclaresCode,
  CanopyHostExecutionSchema,
  CanopyStreamCursorSchema,
  canopyOperationAcceptsHostExecution,
  CANOPY_HOST_RESERVED_METADATA,
  CANOPY_HOST_RESERVED_METADATA_GRANTS,
  CanopyQueryRequestMetadataSchema,
  CanopyRequestMetadataSchema,
  safeParseCanopySchema,
  type CanopyInstructionDefinitionMap,
  type CanopyInstructionDefinition,
  type CanopyQueryDefinitionMap,
  type CanopyQueryDefinition,
  type CanopyStreamDefinitionMap,
  type CanopyStreamDefinition,
  type CanopyErrorPayload,
  type CanopyHostExecution,
  type CanopyRetryDirective,
  type CanopyStreamCursor,
} from '@canopy/protocol/canopy-core';
import { operationAddressesPairedComputer } from '@canopy/protocol/authority-qualified-id';

import {
  CanopyOperationError,
  DAEMON_LEASE_REQUIRED_MESSAGE,
  canopyCancelledError,
  canopyCapabilityUnavailableError,
  canopyDeadlineExceededError,
  canopyInternalError,
  canopyUnexpectedError,
  canopyInvalidArgumentError,
  canopyInvalidHandlerResultError,
  canopyNotAdmittedError,
  canopyPermissionDeniedError,
  canopyStreamBufferExhaustedError,
  canopyUnauthenticatedError,
  canopyUnavailableError,
} from './errors';
import { refuseUnboundedArrays } from './array-bounds';
import {
  canopyScopedRefusal,
  markCanopyScopedCall,
  readCanopyScopedAccess,
  type CanopyScopedAdmission,
  type CanopyScopedItem,
} from './scoped-access';
import type {
  CanopyDispatcher,
  CanopyHandlerContext,
  CanopyInstructionOptions,
  CanopyQueryOptions,
  CanopyRuntimeProfile,
  CanopyRuntimeState,
  CanopyStreamFrame,
  CanopyStreamHandle,
  CanopyStreamOptions,
  CreateCanopyDispatcherOptions,
  CreateCanopyDispatcherKindOptions,
  CreateCanopyDispatcherLegacyOptions,
  CanopyRuntimeDefinitionMaps,
  CanopyRuntimeHandlerMaps,
} from './types';

export const CANOPY_DEFAULT_SHUTDOWN_TIMEOUT_MS = 5_000;
const MAX_SHUTDOWN_ABORT_GRACE_MS = 250;
const MAX_BUFFERED_STREAM_ITEMS = 1_024;
const MAX_TIMER_DELAY_MS = 2_147_483_647;
type AbortSource = 'caller' | 'deadline' | 'shutdown' | 'revoked';
type Definition =
  | CanopyQueryDefinition
  | CanopyInstructionDefinition
  | CanopyStreamDefinition;
type CallOptions = CanopyQueryOptions | CanopyInstructionOptions;
interface ActiveCall {
  readonly name: string;
  abort(source: AbortSource): void;
}
interface PreparedCall {
  params: unknown;
  context: CanopyHandlerContext;
  readonly scoped: CanopyScopedAdmission | undefined;
  deadlineAt: number | undefined;
  readonly abortSource: AbortSource | undefined;
  readonly dispatched: boolean;
  finish(running?: Promise<unknown>, releaseAtDeadline?: boolean): void;
  abort(source: AbortSource): void;
}
function hasUnrefTimer(timer: unknown): timer is { unref(): void } {
  return (
    typeof timer === 'object' &&
    timer !== null &&
    'unref' in timer &&
    typeof timer.unref === 'function'
  );
}
function unrefTimer(timer: unknown): void {
  if (hasUnrefTimer(timer)) timer.unref();
}
function profileAcceptsPlane(
  profile: CanopyRuntimeProfile,
  plane: 'core' | 'worker',
): boolean {
  return profile === 'core+worker' || profile === plane;
}
function validateRuntimeMaps(
  profile: CanopyRuntimeProfile,
  definitions: Readonly<Record<string, Definition>>,
  handlers: Readonly<Record<string, unknown>>,
): void {
  for (const [name, definition] of Object.entries(definitions)) {
    if (!profileAcceptsPlane(profile, definition.plane))
      throw new Error(
        `Canopy runtime profile ${profile} cannot register definition ${name}`,
      );
    if (!Object.prototype.hasOwnProperty.call(handlers, name))
      throw new Error(`Missing Canopy handler for definition ${name}`);
  }
  for (const name of Object.keys(handlers))
    if (!Object.prototype.hasOwnProperty.call(definitions, name))
      throw new Error(`Canopy handler has no definition: ${name}`);
}
function hostExecutionFor(
  name: string,
  execution: unknown,
): CanopyHostExecution | undefined {
  if (execution === undefined) return undefined;
  if (!canopyOperationAcceptsHostExecution(name))
    throw canopyInvalidArgumentError(
      'This operation does not accept host execution.',
    );
  const parsed = CanopyHostExecutionSchema.safeParse(execution);
  if (!parsed.success)
    throw canopyInvalidArgumentError('Invalid host execution.');
  const { childEnvironment, ...members } = parsed.data;
  const accepted: Record<string, unknown> = {};
  for (const [member, value] of Object.entries(members)) {
    if (value === undefined) continue;
    const rule = hostExecutionMemberRule(member);
    if (!rule)
      throw canopyInvalidArgumentError(
        'This operation does not accept that host execution member.',
      );
    if (!rule.operations.includes(name))
      throw canopyInvalidArgumentError(rule.refusal);
    accepted[member] = Object.freeze({ ...value });
  }
  return Object.freeze({
    childEnvironment: Object.freeze({ ...childEnvironment }),
    ...accepted,
  });
}

const HOST_EXECUTION_MEMBER_RULES: ReadonlyMap<
  string,
  { readonly operations: readonly string[]; readonly refusal: string }
> = new Map(Object.entries(CANOPY_HOST_EXECUTION_MEMBER_OPERATIONS));

function hostExecutionMemberRule(
  member: string,
):
  | { readonly operations: readonly string[]; readonly refusal: string }
  | undefined {
  return HOST_EXECUTION_MEMBER_RULES.get(member);
}
function retryForDefinition(
  definition: Definition | undefined,
): CanopyRetryDirective {
  if (definition?.idempotency === 'keyed')
    return { kind: 'same_idempotency_key' };
  if (definition?.idempotency === 'none') return { kind: 'never' };
  return { kind: 'same_request' };
}
function outcomeUnknownError(
  definition: Definition | undefined,
): CanopyOperationError {
  const declared =
    definition &&
    canopyErrorSchemaDeclaresCode(
      definition.error,
      CANOPY_OUTCOME_UNKNOWN_CODE,
    );
  return new CanopyOperationError({
    kind: 'unavailable',
    message: 'The outcome is unknown.',
    retry: { kind: 'never' },
    ...(declared && { code: CANOPY_OUTCOME_UNKNOWN_CODE }),
  });
}
const PRE_ADMISSION_TOKEN = Symbol('canopy.preAdmissionToken');

class PreAdmissionToken {
  public readonly brand = true;
}

export type CanopyPreAdmissionToken = PreAdmissionToken;

interface PreAdmissionProof {
  readonly token: PreAdmissionToken;
  readonly method: string;
  readonly payload: CanopyErrorPayload;
}

const isPlainOperationError = (error: CanopyOperationError): boolean => {
  const descriptor = Object.getOwnPropertyDescriptor(error, 'payload');
  return (
    descriptor !== undefined &&
    descriptor.get === undefined &&
    descriptor.set === undefined
  );
};

function frozenPayloadSnapshot(
  payload: CanopyErrorPayload,
): CanopyErrorPayload {
  const freeze = <T>(value: T): T => {
    if (typeof value === 'object' && value !== null) {
      for (const inner of Object.values(value)) freeze(inner);
      Object.freeze(value);
    }
    return value;
  };
  const copy: unknown = JSON.parse(JSON.stringify(payload));
  return freeze(CanopyErrorPayloadSchema.parse(copy));
}

function pinOperationError(
  error: CanopyOperationError,
  snapshot: CanopyErrorPayload,
): CanopyOperationError {
  if (
    isPlainOperationError(error) &&
    (error.payload === snapshot ||
      Reflect.defineProperty(error, 'payload', {
        value: snapshot,
        writable: false,
        enumerable: true,
        configurable: false,
      }))
  )
    return error;
  return new CanopyOperationError(snapshot, error.runtimeCause);
}

const activePreAdmissionTokens = new WeakSet<PreAdmissionToken>();
const dispatcherNotAdmitted = new WeakMap<
  CanopyOperationError,
  PreAdmissionProof
>();

function readPreAdmissionToken(
  callOptions: unknown,
): PreAdmissionToken | undefined {
  if (
    typeof callOptions !== 'object' ||
    callOptions === null ||
    !(PRE_ADMISSION_TOKEN in callOptions)
  )
    return undefined;
  const candidate: unknown = Reflect.get(callOptions, PRE_ADMISSION_TOKEN);
  return candidate instanceof PreAdmissionToken ? candidate : undefined;
}

export function attachDispatcherPreAdmissionToken<T extends object>(
  callOptions: T,
): readonly [T, CanopyPreAdmissionToken] {
  const token = new PreAdmissionToken();
  activePreAdmissionTokens.add(token);
  const tagged: T = { ...callOptions };
  Reflect.set(tagged, PRE_ADMISSION_TOKEN, token);
  return [tagged, token];
}

export function releaseDispatcherPreAdmissionToken(
  token: CanopyPreAdmissionToken,
): void {
  activePreAdmissionTokens.delete(token);
}

export function consumeDispatcherNotAdmittedError(
  error: unknown,
  token: CanopyPreAdmissionToken,
  method: string,
): CanopyErrorPayload | null {
  if (!(error instanceof CanopyOperationError)) return null;
  if (!activePreAdmissionTokens.has(token)) return null;
  const proof = dispatcherNotAdmitted.get(error);
  if (!proof || proof.token !== token || proof.method !== method) return null;
  dispatcherNotAdmitted.delete(error);
  activePreAdmissionTokens.delete(token);
  return proof.payload;
}

const tracksOutcomeUnknown = (d: Definition | undefined): boolean =>
  d?.kind === 'instruction' &&
  d.idempotency !== 'keyed' &&
  canopyErrorSchemaDeclaresCode(d.error, CANOPY_OUTCOME_UNKNOWN_CODE);
const isSpoofedNotAdmittedPayload = (payload: CanopyErrorPayload): boolean =>
  payload.code === CANOPY_NOT_ADMITTED_CODE ||
  (payload.kind === 'not_found' &&
    payload.message === DAEMON_LEASE_REQUIRED_MESSAGE);
const retryForDeadlineOp = (d: Definition | undefined): CanopyRetryDirective =>
  tracksOutcomeUnknown(d) ? { kind: 'never' } : retryForDefinition(d);
function abortError(
  source: AbortSource,
  definition: Definition,
): CanopyOperationError {
  if (source === 'revoked') return canopyScopedRefusal();
  return source === 'deadline'
    ? canopyDeadlineExceededError(undefined, retryForDeadlineOp(definition))
    : canopyCancelledError();
}
export function translateCanopyHandlerError(
  definition: Definition,
  error: unknown,
  validated?: CanopyErrorPayload,
): CanopyOperationError {
  if (error instanceof CanopyOperationError) {
    let snapshot = validated;
    if (snapshot === undefined) {
      const parsed = CanopyErrorPayloadSchema.safeParse(error.payload);
      if (!parsed.success)
        return canopyInternalError(
          'The operation returned an invalid error.',
          error,
        );
      snapshot = frozenPayloadSnapshot(parsed.data);
    }
    const base = pinOperationError(error, snapshot);
    let normalized =
      'idempotency' in definition &&
      definition.idempotency === 'keyed' &&
      (snapshot.kind === 'deadline_exceeded' ||
        snapshot.kind === 'unavailable') &&
      snapshot.retry.kind === 'same_request'
        ? new CanopyOperationError(
            {
              ...snapshot,
              retry: { ...snapshot.retry, kind: 'same_idempotency_key' },
            },
            error.runtimeCause,
          )
        : base;
    if (snapshot.code === CANOPY_OUTCOME_UNKNOWN_CODE)
      normalized = new CanopyOperationError(
        { ...snapshot, kind: 'unavailable', retry: { kind: 'never' } },
        error.runtimeCause,
      );
    return definition.error.safeParse(
      normalized === base ? snapshot : normalized.payload,
    ).success
      ? normalized
      : canopyInternalError('The operation returned an invalid error.', error);
  }
  return canopyUnexpectedError(error, definition.error);
}
function isDefinitionBundle(
  value:
    | CanopyQueryDefinitionMap
    | CanopyRuntimeDefinitionMaps<
        CanopyQueryDefinitionMap,
        CanopyInstructionDefinitionMap,
        CanopyStreamDefinitionMap
      >,
): value is CanopyRuntimeDefinitionMaps<
  CanopyQueryDefinitionMap,
  CanopyInstructionDefinitionMap,
  CanopyStreamDefinitionMap
> {
  return (
    Object.prototype.hasOwnProperty.call(value, 'queries') &&
    Object.prototype.hasOwnProperty.call(value, 'instructions') &&
    Object.prototype.hasOwnProperty.call(value, 'streams')
  );
}
function isHandlerBundle(
  value:
    | CanopyRuntimeHandlerMaps<
        CanopyQueryDefinitionMap,
        CanopyInstructionDefinitionMap,
        CanopyStreamDefinitionMap
      >
    | Readonly<Record<string, unknown>>,
): value is CanopyRuntimeHandlerMaps<
  CanopyQueryDefinitionMap,
  CanopyInstructionDefinitionMap,
  CanopyStreamDefinitionMap
> {
  return (
    Object.prototype.hasOwnProperty.call(value, 'queries') &&
    Object.prototype.hasOwnProperty.call(value, 'instructions') &&
    Object.prototype.hasOwnProperty.call(value, 'streams')
  );
}

export { CanopyOperationError } from './errors';

export function createCanopyDispatcher<
  const Q extends CanopyQueryDefinitionMap,
  const I extends CanopyInstructionDefinitionMap,
  const S extends CanopyStreamDefinitionMap,
>(
  options: CreateCanopyDispatcherKindOptions<Q, I, S>,
): CanopyDispatcher<Q, I, S>;
export function createCanopyDispatcher<
  const Q extends CanopyQueryDefinitionMap,
>(
  options: CreateCanopyDispatcherLegacyOptions<Q>,
): CanopyDispatcher<Q, Record<never, never>, Record<never, never>>;
export function createCanopyDispatcher(
  options: CreateCanopyDispatcherOptions<
    CanopyQueryDefinitionMap,
    CanopyInstructionDefinitionMap,
    CanopyStreamDefinitionMap
  >,
): CanopyDispatcher {
  const definitions = isDefinitionBundle(options.definitions)
    ? options.definitions
    : { queries: options.definitions, instructions: {}, streams: {} };
  const handlers = isHandlerBundle(options.handlers)
    ? options.handlers
    : { queries: options.handlers, instructions: {}, streams: {} };
  validateRuntimeMaps(options.profile, definitions.queries, handlers.queries);
  validateRuntimeMaps(
    options.profile,
    definitions.instructions,
    handlers.instructions,
  );
  validateRuntimeMaps(options.profile, definitions.streams, handlers.streams);
  const shutdownTimeoutMs =
    options.shutdownTimeoutMs ?? CANOPY_DEFAULT_SHUTDOWN_TIMEOUT_MS;
  const drainOnAbort = options.drainOnAbort ?? new Set<string>();
  if (
    !Number.isFinite(shutdownTimeoutMs) ||
    shutdownTimeoutMs < 0 ||
    shutdownTimeoutMs > MAX_TIMER_DELAY_MS
  )
    throw new Error(
      'shutdownTimeoutMs must be a non-negative finite number within the timer limit',
    );
  const shutdownAbortGraceMs = Math.min(
    MAX_SHUTDOWN_ABORT_GRACE_MS,
    Math.floor(shutdownTimeoutMs / 4),
  );

  let state: CanopyRuntimeState = 'accepting';
  let requestSequence = 0;
  let streamSequence = 0;
  const daemonEpoch = crypto.randomUUID();
  const activeCalls = new Set<ActiveCall>();
  const releasedCalls = new Set<ActiveCall>();
  const waitingOpens = new Set<() => void>();
  let shutdownPromise: Promise<void> | undefined;
  let resolveShutdown: (() => void) | undefined;
  const shutdownTimers: Array<ReturnType<typeof setTimeout>> = [];
  let shutdownDeadline: number | undefined;
  const resolveShutdownNow = (): void => {
    if (!resolveShutdown) return;
    for (const timer of shutdownTimers) clearTimeout(timer);
    const operations = Array.from(
      [...activeCalls, ...releasedCalls],
      (call) => call.name,
    );
    if (operations.length > 0)
      try {
        options.onShutdownAbandoned?.(operations);
      } catch {}
    releasedCalls.clear();
    resolveShutdown();
    resolveShutdown = undefined;
  };
  const finishShutdownIfDrained = (): void => {
    if (state === 'closed' && activeCalls.size === 0) resolveShutdownNow();
  };
  const abandonShutdown = (): void => {
    if (!resolveShutdown) return;
    for (const call of Array.from(activeCalls)) call.abort('shutdown');
    resolveShutdownNow();
  };
  const nextCursor = (): CanopyStreamCursor => ({
    daemonEpoch,
    sequence: ++streamSequence,
  });

  const prepareCall = (
    name: string,
    definition: Definition | undefined,
    params: unknown,
    callOptions: CallOptions,
    onAbort: (error: CanopyOperationError) => void,
  ): PreparedCall => {
    const token = readPreAdmissionToken(callOptions);
    if (
      state === 'closed' ||
      (state === 'draining' && definition?.kind === 'instruction')
    ) {
      const error = canopyNotAdmittedError(
        canopyUnavailableError(undefined, retryForDefinition(definition))
          .payload,
        definition !== undefined &&
          canopyErrorSchemaDeclaresCode(
            definition.error,
            CANOPY_NOT_ADMITTED_CODE,
          ),
      );
      if (token !== undefined && activePreAdmissionTokens.has(token)) {
        dispatcherNotAdmitted.set(error, {
          token,
          method: name,
          payload: frozenPayloadSnapshot(error.payload),
        });
      }
      throw error;
    }
    if (token !== undefined) activePreAdmissionTokens.delete(token);
    const access = readCanopyScopedAccess(callOptions);
    access?.assertReachable(name);
    if (!definition) throw canopyCapabilityUnavailableError();
    const metadataSchema =
      definition.kind === 'instruction'
        ? CanopyRequestMetadataSchema
        : CanopyQueryRequestMetadataSchema;
    const metadata = metadataSchema.safeParse(callOptions?.metadata ?? {});
    if (!metadata.success)
      throw canopyInvalidArgumentError('Invalid request metadata.');
    if (
      definition.kind === 'instruction' &&
      definition.idempotency === 'keyed' &&
      !('idempotencyKey' in metadata.data && metadata.data.idempotencyKey)
    )
      throw canopyInvalidArgumentError('An idempotency key is required.');
    if (
      definition.kind === 'instruction' &&
      definition.idempotency !== 'keyed' &&
      'idempotencyKey' in metadata.data
    )
      throw canopyInvalidArgumentError('An idempotency key is not allowed.');
    const execution = hostExecutionFor(name, callOptions.execution);
    refuseUnboundedArrays(definition.params, params);
    const parsedParams = safeParseCanopySchema(definition.params, params);
    if (!parsedParams.success)
      throw canopyInvalidArgumentError('Invalid operation parameters.');
    if (operationAddressesPairedComputer(parsedParams.data))
      throw canopyInvalidArgumentError('The parameters name another computer.');
    const parsedCaller = CanopyCallerDescriptorSchema.safeParse(
      access ? access.caller : callOptions?.caller,
    );
    if (!parsedCaller.success) throw canopyUnauthenticatedError();
    const caller = parsedCaller.data;
    const grants = new Set(caller.grants);
    if (
      !access &&
      definition.requiredGrants.some((grant) => !grants.has(grant))
    )
      throw canopyPermissionDeniedError();
    const sentMetadata: Readonly<Record<string, unknown>> = metadata.data;
    if (
      access &&
      (execution !== undefined ||
        CANOPY_HOST_RESERVED_METADATA.some(
          (key) => sentMetadata[key] !== undefined,
        ))
    )
      throw canopyScopedRefusal();
    const scoped = access?.admit(name, parsedParams.data);
    for (const key of CANOPY_HOST_RESERVED_METADATA) {
      const grant = CANOPY_HOST_RESERVED_METADATA_GRANTS[key];
      if (
        grant !== null &&
        sentMetadata[key] !== undefined &&
        !grants.has(grant)
      )
        throw canopyPermissionDeniedError();
    }
    if (callOptions.signal?.aborted) throw canopyCancelledError();
    const deadlineAt = metadata.data.deadlineAt
      ? Date.parse(metadata.data.deadlineAt)
      : undefined;
    if (deadlineAt !== undefined && deadlineAt <= Date.now())
      throw canopyDeadlineExceededError(
        undefined,
        retryForDeadlineOp(definition),
      );
    const controller = new AbortController();
    let abortSource: AbortSource | undefined;
    let dispatched = false;
    let deadlineTimer: ReturnType<typeof setTimeout> | undefined;
    const activeCall: ActiveCall = {
      name,
      abort(source): void {
        if (abortSource) return;
        abortSource = source;
        controller.abort(source);
        onAbort(
          dispatched
            ? outcomeUnknownError(definition)
            : abortError(source, definition),
        );
      },
    };
    const onCallerAbort = (): void => activeCall.abort('caller');
    callOptions.signal?.addEventListener('abort', onCallerAbort, {
      once: true,
    });
    if (callOptions.signal?.aborted) activeCall.abort('caller');
    const onRevoked = (): void => activeCall.abort('revoked');
    scoped?.signal.addEventListener('abort', onRevoked, { once: true });
    if (deadlineAt !== undefined) {
      const scheduleDeadline = (): void => {
        const remaining = deadlineAt - Date.now();
        deadlineTimer = setTimeout(
          remaining <= MAX_TIMER_DELAY_MS
            ? (): void => activeCall.abort('deadline')
            : scheduleDeadline,
          Math.max(0, Math.min(remaining, MAX_TIMER_DELAY_MS)),
        );
        unrefTimer(deadlineTimer);
      };
      scheduleDeadline();
    }
    activeCalls.add(activeCall);
    const context: CanopyHandlerContext = {
      requestId: `canopy-request-${Date.now()}-${++requestSequence}`,
      caller,
      metadata: metadata.data,
      signal: controller.signal,
      ...(execution === undefined ? {} : { execution }),
      ...(definition.kind === 'instruction' &&
      (definition.idempotency === 'keyed' || tracksOutcomeUnknown(definition))
        ? {
            markDispatched: (): void => {
              if (!abortSource) dispatched = true;
            },
          }
        : {}),
      ...(callOptions.lease === undefined
        ? {}
        : { lease: Object.freeze({ leaseId: callOptions.lease.leaseId }) }),
    };
    if (scoped) markCanopyScopedCall(context, scoped.call);
    return {
      params: parsedParams.data,
      context,
      scoped,
      deadlineAt,
      get abortSource(): AbortSource | undefined {
        return abortSource;
      },
      get dispatched(): boolean {
        return dispatched;
      },
      finish(running?: Promise<unknown>, releaseAtDeadline = false): void {
        if (deadlineTimer) clearTimeout(deadlineTimer);
        callOptions.signal?.removeEventListener('abort', onCallerAbort);
        scoped?.signal.removeEventListener('abort', onRevoked);
        if (running && releaseAtDeadline && abortSource === 'deadline') {
          activeCalls.delete(activeCall);
          releasedCalls.add(activeCall);
          const release = (): void => {
            releasedCalls.delete(activeCall);
          };
          void running.then(release, release);
          finishShutdownIfDrained();
          return;
        }
        const settle = (): void => {
          if (
            shutdownDeadline !== undefined &&
            performance.now() >= shutdownDeadline
          )
            abandonShutdown();
          activeCalls.delete(activeCall);
          finishShutdownIfDrained();
        };
        if (running) void running.then(settle, settle);
        else settle();
      },
      abort(source: AbortSource): void {
        activeCall.abort(source);
      },
    };
  };
  const invoke = async (
    name: string,
    definition: Definition | undefined,
    params: unknown,
    callOptions: CallOptions,
    handler:
      | ((params: unknown, context: CanopyHandlerContext) => unknown)
      | undefined,
  ): Promise<unknown> => {
    let rejectAbort: (error: CanopyOperationError) => void = () => undefined;
    const abortPromise = new Promise<never>((_resolve, reject) => {
      rejectAbort = reject;
    });
    let call: PreparedCall | undefined;
    let running: Promise<unknown> | undefined;
    let handlerSettled = false;
    try {
      call = prepareCall(name, definition, params, callOptions, rejectAbort);
      const preparedCall = call;
      if (!handler) throw canopyCapabilityUnavailableError();
      running = Promise.resolve().then(() => {
        preparedCall.scoped?.call.assertLive();
        return handler(preparedCall.params, preparedCall.context);
      });
      const markSettled = (): void => {
        handlerSettled = true;
      };
      void running.then(markSettled, markSettled);
      const raw = await Promise.race([running, abortPromise]);
      if (call.deadlineAt !== undefined && call.deadlineAt <= Date.now())
        throw call.dispatched
          ? outcomeUnknownError(definition)
          : canopyDeadlineExceededError(
              undefined,
              retryForDeadlineOp(definition),
            );
      if (!definition || !('result' in definition))
        throw canopyCapabilityUnavailableError();
      const result = safeParseCanopySchema(definition.result, raw);
      if (!result.success) throw canopyInvalidHandlerResultError();
      return call.scoped ? call.scoped.result(result.data) : result.data;
    } catch (error) {
      if (running && drainOnAbort.has(name))
        await running.then(
          () => undefined,
          () => undefined,
        );
      if (
        !running &&
        error instanceof CanopyOperationError &&
        dispatcherNotAdmitted.has(error)
      )
        throw error;
      const rawParsed =
        error instanceof CanopyOperationError
          ? CanopyErrorPayloadSchema.safeParse(error.payload)
          : null;
      const snapshot =
        rawParsed?.success === true
          ? frozenPayloadSnapshot(rawParsed.data)
          : undefined;
      const rawSpoofed =
        snapshot !== undefined && isSpoofedNotAdmittedPayload(snapshot);
      const safeError =
        snapshot !== undefined && error instanceof CanopyOperationError
          ? pinOperationError(error, snapshot)
          : error;
      const translated = definition
        ? translateCanopyHandlerError(definition, safeError, snapshot)
        : safeError instanceof CanopyOperationError
          ? safeError
          : canopyCapabilityUnavailableError();
      const p = translated.payload;
      const tracked = tracksOutcomeUnknown(definition);
      const spoofed = rawSpoofed || isSpoofedNotAdmittedPayload(p);
      throw (running && tracked && spoofed) ||
        (call?.dispatched &&
          (p.kind === 'cancelled' ||
            p.kind === 'deadline_exceeded' ||
            spoofed ||
            (tracked &&
              (p.retry.kind === 'same_request' ||
                p.retry.kind === 'same_idempotency_key'))))
        ? outcomeUnknownError(definition)
        : translated;
    } finally {
      call?.finish(handlerSettled ? undefined : running, true);
    }
  };
  const query = (
    name: string,
    params: unknown,
    callOptions: CanopyQueryOptions,
  ): Promise<unknown> =>
    invoke(
      name,
      Object.prototype.hasOwnProperty.call(definitions.queries, name)
        ? definitions.queries[name]
        : undefined,
      params,
      callOptions,
      handlers.queries[name],
    );
  const instruction = (
    name: string,
    params: unknown,
    callOptions: CanopyInstructionOptions,
  ): Promise<unknown> =>
    invoke(
      name,
      Object.prototype.hasOwnProperty.call(definitions.instructions, name)
        ? definitions.instructions[name]
        : undefined,
      params,
      callOptions,
      handlers.instructions[name],
    );

  const openStream = async (
    name: string,
    params: unknown,
    callOptions: CanopyStreamOptions,
  ): Promise<CanopyStreamHandle<unknown, unknown>> => {
    const definition = Object.prototype.hasOwnProperty.call(
      definitions.streams,
      name,
    )
      ? definitions.streams[name]
      : undefined;
    const queue: CanopyStreamFrame<unknown, unknown>[] = [];
    let liveness:
      | WeakMap<CanopyStreamFrame<unknown, unknown>, () => boolean>
      | undefined;
    const withdrawn = (frame: CanopyStreamFrame<unknown, unknown>): boolean => {
      const live = liveness?.get(frame);
      if (!live) return false;
      try {
        return !live();
      } catch {
        return true;
      }
    };
    let wake: (() => void) | undefined;
    let terminal = false;
    let cleanup: (() => void) | void;
    let cleanupReady = false;
    let cleanupDone = false;
    const callHolder: { value?: PreparedCall } = {};
    let finished = false;
    let lastCursor: CanopyStreamCursor = {
      daemonEpoch,
      sequence: streamSequence,
    };
    let cursorSource: 'allocated' | 'supplied' | undefined;
    const runCleanup = (): void => {
      if (cleanupDone || !cleanupReady) return;
      cleanupDone = true;
      try {
        cleanup?.();
      } catch {}
    };
    let settleSetup: () => void = () => undefined;
    const setupSettled = new Promise<void>((resolve) => {
      settleSetup = resolve;
    });
    let answerOpen: () => void = () => undefined;
    const openAnswered = new Promise<void>((resolve) => {
      answerOpen = resolve;
    });
    const finish = (): void => {
      if (finished || !callHolder.value) return;
      finished = true;
      callHolder.value.finish(setupSettled);
    };
    const listeners = new Set<
      (frame: CanopyStreamFrame<unknown, unknown>) => void
    >();
    let consumption: 'pull' | 'push' | undefined;
    let draining = false;
    const deliver = (frame: CanopyStreamFrame<unknown, unknown>): void => {
      for (const listener of Array.from(listeners)) {
        try {
          listener({ ...frame, cursor: { ...frame.cursor } });
        } catch {}
      }
    };
    if (callOptions.onFrame) {
      consumption = 'push';
      listeners.add(callOptions.onFrame);
    }
    const revoked = (): boolean =>
      callHolder.value?.scoped?.call.live === false;
    const withheld = (frame: CanopyStreamFrame<unknown, unknown>): boolean =>
      frame.kind === 'item' && revoked();
    const drain = (): void => {
      if (draining) return;
      draining = true;
      try {
        while (listeners.size > 0 && queue.length > 0) {
          const frame = queue.shift();
          if (frame && !withheld(frame) && !withdrawn(frame)) deliver(frame);
        }
      } finally {
        draining = false;
      }
    };
    const append = (frame: CanopyStreamFrame<unknown, unknown>): void => {
      queue.push(frame);
      if (listeners.size > 0) {
        drain();
        return;
      }
      wake?.();
      wake = undefined;
    };
    const end = (
      outcome: 'completed' | 'cancelled' | 'error',
      error?: CanopyErrorPayload,
    ): void => {
      if (terminal) return;
      terminal = true;
      answerOpen();
      if (revoked()) queue.length = 0;
      const cursor = { ...lastCursor };
      const frame = {
        kind: 'end' as const,
        cursor,
        outcome,
        error: error ?? null,
      };
      const parsed = definition
        ? safeParseCanopySchema(definition.end, {
            cursor,
            outcome,
            error: error ?? null,
          })
        : undefined;
      if (!parsed?.success || typeof parsed.data !== 'object' || !parsed.data) {
        append({
          kind: 'end',
          cursor,
          outcome: 'error',
          error: canopyInvalidHandlerResultError().payload,
        });
      } else append({ ...frame, ...parsed.data, kind: 'end' });
      finish();
      runCleanup();
    };
    const call = prepareCall(name, definition, params, callOptions, (error) => {
      end(
        error.payload.kind === 'cancelled' ? 'cancelled' : 'error',
        error.payload,
      );
    });
    callHolder.value = call;
    if (terminal) finish();
    const resumeCursor =
      typeof call.params === 'object' &&
      call.params !== null &&
      'cursor' in call.params
        ? CanopyStreamCursorSchema.safeParse(call.params.cursor)
        : null;
    const acceptedCursor = resumeCursor?.success ? resumeCursor.data : null;
    if (acceptedCursor) lastCursor = { ...acceptedCursor };
    const emitWith = (
      item: unknown,
      assignCursor: () => CanopyStreamCursor | null,
      onCursorAssigned?: (cursor: CanopyStreamCursor) => void,
      live?: () => boolean,
    ): CanopyStreamCursor | null => {
      if (terminal || call.context.signal.aborted) return null;
      const parsed = definition
        ? safeParseCanopySchema(definition.item, item)
        : undefined;
      let seen: CanopyScopedItem = { kind: 'item', item: parsed?.data };
      if (parsed?.success && call.scoped)
        try {
          seen = call.scoped.item(parsed.data);
        } catch {
          end('error', canopyScopedRefusal().payload);
          return null;
        }
      const cursor = parsed?.success ? assignCursor() : null;
      if (!parsed?.success || !cursor) {
        end('error', canopyInvalidHandlerResultError().payload);
        return null;
      }
      lastCursor = cursor;
      onCursorAssigned?.({ ...cursor });
      if (seen.kind === 'skip') return { ...cursor };
      const frame: CanopyStreamFrame<unknown, unknown> = {
        kind: 'item',
        cursor: { ...cursor },
        item: seen.item,
      };
      if (live) (liveness ??= new WeakMap()).set(frame, live);
      append(frame);
      if (queue.length > MAX_BUFFERED_STREAM_ITEMS)
        end('error', canopyStreamBufferExhaustedError().payload);
      return { ...cursor };
    };
    const endDeclared = (
      outcome: 'completed' | 'cancelled' | 'error',
      error?: CanopyErrorPayload,
    ): void => {
      const declared =
        !error || !definition || definition.error.safeParse(error).success;
      end(
        outcome,
        declared
          ? error
          : canopyInternalError('The operation returned an invalid error.')
              .payload,
      );
    };
    const sink = {
      buffered: (): number => queue.length,
      emit(
        item: unknown,
        onCursorAssigned?: (cursor: CanopyStreamCursor) => void,
        live?: () => boolean,
      ): CanopyStreamCursor | null {
        return emitWith(
          item,
          () => {
            if (cursorSource === 'supplied') return null;
            cursorSource = 'allocated';
            return nextCursor();
          },
          onCursorAssigned,
          live,
        );
      },
      emitAt(
        cursor: CanopyStreamCursor,
        item: unknown,
      ): CanopyStreamCursor | null {
        return emitWith(item, () => {
          const parsed = CanopyStreamCursorSchema.safeParse(cursor);
          if (!parsed.success || cursorSource === 'allocated') return null;
          if (
            (cursorSource === 'supplied' || acceptedCursor !== null) &&
            (parsed.data.daemonEpoch !== lastCursor.daemonEpoch ||
              parsed.data.sequence <= lastCursor.sequence)
          )
            return null;
          cursorSource = 'supplied';
          return parsed.data;
        });
      },
      end: endDeclared,
      endAt(
        cursor: CanopyStreamCursor,
        outcome: 'completed' | 'cancelled' | 'error',
        error?: CanopyErrorPayload,
      ): void {
        if (terminal) return;
        const parsed = CanopyStreamCursorSchema.safeParse(cursor);
        if (
          !parsed.success ||
          cursorSource === 'allocated' ||
          ((cursorSource === 'supplied' || acceptedCursor !== null) &&
            (parsed.data.daemonEpoch !== lastCursor.daemonEpoch ||
              parsed.data.sequence < lastCursor.sequence))
        ) {
          end('error', canopyInvalidHandlerResultError().payload);
          return;
        }
        cursorSource = 'supplied';
        lastCursor = parsed.data;
        endDeclared(outcome, error);
      },
    };
    const handler = handlers.streams[name];
    const onHandlerError = (error: unknown): void => {
      end(
        'error',
        definition
          ? translateCanopyHandlerError(definition, error).payload
          : canopyCapabilityUnavailableError().payload,
      );
      cleanupReady = true;
      runCleanup();
    };
    try {
      if (!handler) throw canopyCapabilityUnavailableError();
      const setup = Promise.resolve(handler(call.params, call.context, sink));
      void setup.then((returnedCleanup) => {
        cleanup = returnedCleanup;
        cleanupReady = true;
        if (terminal) runCleanup();
      }, onHandlerError);
      void setup.then(settleSetup, settleSetup);
    } catch (error) {
      settleSetup();
      onHandlerError(error);
    }
    if (definition?.opensAfterSetup && state !== 'closed') {
      waitingOpens.add(answerOpen);
      void setupSettled.then(answerOpen);
      await openAnswered;
      waitingOpens.delete(answerOpen);
    } else await Promise.resolve();
    return {
      requestId: call.context.requestId,
      openResult: { subscriptionId: call.context.requestId, acceptedCursor },
      frames: {
        async *[Symbol.asyncIterator](): AsyncGenerator<
          CanopyStreamFrame<unknown, unknown>
        > {
          if (consumption === 'push')
            throw new Error('Stream frames are consumed by onFrame.');
          consumption = 'pull';
          while (true) {
            if (queue.length === 0)
              await new Promise<void>((resolve) => {
                wake = resolve;
              });
            while (queue.length) {
              const frame = queue.shift();
              if (!frame || withheld(frame) || withdrawn(frame)) continue;
              yield frame;
              if (frame.kind === 'end') return;
            }
          }
        },
      },
      onFrame(listener): () => void {
        if (consumption === 'pull')
          throw new Error('Stream frames are consumed by the frames iterator.');
        consumption = 'push';
        listeners.add(listener);
        drain();
        return (): void => {
          listeners.delete(listener);
        };
      },
      close(): void {
        call.abort('caller');
      },
    };
  };
  const shutdown = (): Promise<void> => {
    if (shutdownPromise) return shutdownPromise;
    state = 'closed';
    for (const answerOpen of Array.from(waitingOpens)) answerOpen();
    shutdownPromise = new Promise<void>((resolve) => {
      resolveShutdown = resolve;
    });
    if (activeCalls.size === 0) finishShutdownIfDrained();
    else {
      shutdownDeadline = performance.now() + shutdownTimeoutMs;
      shutdownTimers.push(
        setTimeout(() => {
          for (const call of Array.from(activeCalls)) call.abort('shutdown');
        }, shutdownTimeoutMs - shutdownAbortGraceMs),
        setTimeout(abandonShutdown, shutdownTimeoutMs),
      );
      for (const timer of shutdownTimers) unrefTimer(timer);
    }
    return shutdownPromise;
  };
  return {
    profile: options.profile,
    definitions: definitions.queries,
    get state(): CanopyRuntimeState {
      return state;
    },
    query,
    instruction,
    openStream,
    drainInstructions(): void {
      if (state === 'accepting') state = 'draining';
    },
    shutdown,
  };
}
