// ---------------------------------------------------------------------------
// Web core domain operations (CAN-4156).
//
// `serve` gates every call under its connection's row lock (the connection
// is live and initialized, the grants reach the method, the deadline has not
// passed), commits, and only then runs a domain operation's handler: domain
// handlers call Core and open their own transactions, so none of them holds
// the connection lock. Domains (chat, workspaces, files) register their
// operations in `manifest.ts`; `webCoreGrants` stays the one source of grants.
// ---------------------------------------------------------------------------

import 'server-only';
import type { z, ZodType } from 'zod';
import {
  CanopyRequestMetadataSchema,
  type CanopyErrorPayload,
  type CanopyOperationDefinition,
  type CanopyStreamCursor,
  type CanopyStreamDefinition,
  type CanopyWorkspaceScope,
} from '@canopy/protocol/canopy-core';
import type { WebCoreSession } from '@/lib/web-core/connections';
import { webCoreIdentity } from '@/lib/web-core/identity';

/** A typed error: the handler's call answers with it, not with a result. */
export class WebCoreError extends Error {
  /**
   * `options.cause` is the caught error behind the refusal. It never reaches
   * the wire payload; the dispatcher logs it once, through the sanitized
   * logger, so the failure that was turned into a refusal stays visible.
   */
  constructor(
    readonly payload: CanopyErrorPayload,
    options?: { readonly cause?: unknown },
  ) {
    super(payload.message, options);
  }
}

/**
 * A refusal as a step shows it: its message, then each reason it lists
 * (`details.refusals`, as a run start's refusal carries them), so a
 * workflow step says why, not only that, it can't run (CAN-6868).
 */
export function webCoreRefusalMessage(payload: CanopyErrorPayload): string {
  const { details } = payload;
  const listed =
    typeof details === 'object' &&
    details !== null &&
    !Array.isArray(details) &&
    Array.isArray(details.refusals)
      ? details.refusals
      : [];
  const reasons = listed.flatMap((item) =>
    typeof item === 'object' &&
    item !== null &&
    !Array.isArray(item) &&
    typeof item.message === 'string' &&
    item.message !== payload.message
      ? [item.message]
      : [],
  );
  return [payload.message, ...new Set(reasons)].join(' ');
}

/** The keyed store's key-reuse refusal, so an operation can map it to its own code. */
export const WEB_CORE_KEY_REUSED_MESSAGE =
  'The idempotency key was used with different params.';

// A keyed call keeps its `_meta`, which the params schema leaves to the
// wire envelope (`composeCanopyOperationEnvelopes`): extend a keyed
// definition's params with this to admit it.
export const WEB_CORE_KEYED_META = {
  _meta: CanopyRequestMetadataSchema.required({ idempotencyKey: true }),
};

/** A keyed call's params, as `WEB_CORE_KEYED_META` admits them. */
export type WebCoreKeyed<Params> = Params & {
  readonly _meta: {
    readonly idempotencyKey: string;
    readonly deadlineAt?: string;
  };
};

/**
 * A typed refusal to throw; it never retries unless `extra.retry` says so.
 * `extra.cause` is the caught error the refusal stands for (see
 * {@link WebCoreError}); it is kept off the payload.
 */
export function refuse(
  kind: CanopyErrorPayload['kind'],
  message: string,
  {
    cause,
    ...extra
  }: Partial<Pick<CanopyErrorPayload, 'code' | 'details' | 'retry'>> & {
    readonly cause?: unknown;
  } = {},
): WebCoreError {
  return new WebCoreError(
    {
      kind,
      message,
      retry: { kind: 'never' },
      ...extra,
    },
    cause === undefined ? undefined : { cause },
  );
}

type ScopeField = keyof CanopyWorkspaceScope;

/**
 * The refusal for a scope this web core cannot serve, or null: another
 * authority or any selector the operation does not filter by (an execution
 * target included: no cross-core delegation) is capability_unavailable, and
 * a missing `required` selector is invalid_argument. Whether the caller may
 * reach the resource it names stays with the domain's own lookup.
 */
export function unservedScope(
  session: WebCoreSession,
  scope: CanopyWorkspaceScope | undefined,
  served: readonly ScopeField[],
  required: readonly ScopeField[] = [],
): WebCoreError | null {
  const fields = scope ?? {};
  if (
    (fields.authorityId !== undefined &&
      fields.authorityId !== webCoreIdentity(session.brandId).authorityId) ||
    Object.keys(fields).some(
      (field) =>
        field !== 'authorityId' && !served.some((name) => name === field),
    )
  )
    return refuse(
      'capability_unavailable',
      'The selected scope is not served by this core.',
    );
  const missing = required.filter((field) => fields[field] === undefined);
  return missing.length === 0
    ? null
    : refuse('invalid_argument', `The scope needs ${missing.join(', ')}.`);
}

/**
 * A sandbox call refused because the sandbox sleeps. The call did not ask to
 * wake it: only the file operations that take `wake` do (CAN-6114).
 * `code: false` omits the invalidState code for a namespace whose catalog
 * defines none. `cloudCode` keeps REST's not-awake code, so a caller can tell
 * an expired, failed or stopping sandbox apart.
 */
export function sandboxSleeping(
  namespace: `${'core' | 'worker'}.${string}`,
  wakeAllowed: boolean,
  {
    code = true,
    cloudCode,
  }: { readonly code?: boolean; readonly cloudCode?: string } = {},
): WebCoreError {
  return refuse('failed_precondition', 'The sandbox is asleep.', {
    ...(code ? { code: `${namespace}.invalidState` } : {}),
    details: {
      reason: 'sandbox_sleeping',
      wakeAllowed,
      ...(cloudCode === undefined ? {} : { cloudCode }),
    },
    retry: { kind: 'after_refresh', resource: namespace },
  });
}

/**
 * A wake the spend gate refused, REST's 402: nothing changes until the user
 * adds funds. `code: false` as for {@link sandboxSleeping}.
 */
export function wakeUnfunded(
  namespace: `${'core' | 'worker'}.${string}`,
  error: { readonly code?: string; readonly message: string },
  { code = true }: { readonly code?: boolean } = {},
): WebCoreError {
  return refuse('failed_precondition', error.message, {
    ...(code ? { code: `${namespace}.invalidState` } : {}),
    details: { reason: 'insufficient_credits', cloudCode: error.code ?? null },
    retry: { kind: 'after_refresh', resource: namespace },
  });
}

export interface WebCoreHandlerContext<Params = unknown> {
  /** Server-side only: never put the user or request into a reply or push. */
  readonly session: WebCoreSession;
  /** Keyed operations keep their `_meta`; the others arrive without it. */
  readonly params: Params;
  /** The connection the call arrived on; absent outside the dispatcher. */
  readonly connection?: WebCoreCallConnection;
}

export interface WebCoreCallConnection {
  readonly id: number;
  readonly externalId: string;
  /** Records a stream opened on this connection; answers its id. */
  readonly subscribe: (
    stream: WebCoreStreamStart & {
      readonly method: string;
      readonly params: unknown;
    },
  ) => Promise<string>;
}

export interface WebCoreDomainOperation {
  readonly definition: CanopyOperationDefinition | CanopyStreamDefinition;
  /** Resolves to the result, or rejects with a `WebCoreError`. */
  readonly handle: (context: WebCoreHandlerContext) => Promise<unknown>;
  /**
   * Whether `session` may use it at all, such as behind a feature flag;
   * absent means available. Fail closed: resolve false rather than throw.
   */
  readonly available?: (session: WebCoreSession) => boolean | Promise<boolean>;
  /**
   * A standing refusal, fixed and free of I/O. The operation is unavailable to
   * every session without running `available`, and each dispatcher answers a
   * call with this payload once the grants pass, before any availability
   * predicate or handler runs, including the predicates of other operations.
   */
  readonly refusal?: CanopyErrorPayload;
  /**
   * Whether the catalog injects a client lease: the gate then refuses the
   * call, as the daemon does, unless this connection holds a live one.
   */
  readonly requiresLease?: boolean;
  /** A stream's items, which the connection's push stream pumps. */
  readonly stream?: WebCoreStreamSource;
}

/** Binds a handler to its definition, which validates the params first. */
export function defineWebCoreOperation<
  Params extends ZodType,
  Result extends ZodType,
>(
  name: string,
  definition: CanopyOperationDefinition<
    'query' | 'instruction',
    CanopyOperationDefinition['plane'],
    string,
    CanopyOperationDefinition['requiredGrants'],
    Params,
    Result
  >,
  handle: (
    context: WebCoreHandlerContext<z.output<Params>>,
  ) => Promise<z.input<Result>>,
  available?: WebCoreDomainOperation['available'],
  {
    requiresLease = false,
    refusal,
  }: {
    readonly requiresLease?: boolean;
    readonly refusal?: CanopyErrorPayload;
  } = {},
): WebCoreDomainOperation {
  return {
    definition,
    ...(available ? { available } : {}),
    ...(requiresLease ? { requiresLease } : {}),
    ...(refusal ? { refusal } : {}),
    // Async, so a validation failure is a rejected promise, never a throw.
    handle: async (context) => {
      const params = definition.params.safeParse(context.params);
      if (!params.success)
        throw new WebCoreError({
          kind: 'invalid_argument',
          message: `Invalid ${name} params.`,
          retry: { kind: 'never' },
        });
      return handle({ ...context, params: params.data });
    },
  };
}

/** One stream item or the stream's end, as its notification carries it. */
export type WebCoreStreamFrame =
  | {
      readonly kind: 'item';
      readonly cursor: CanopyStreamCursor;
      readonly itemId: string;
      readonly occurredAt: string;
      readonly item: unknown;
      /**
       * Runs right before the pump sends the item, after any wait for room;
       * a typed rejection (such as lost access) ends the stream unsent.
       */
      readonly ready?: () => Promise<void>;
    }
  | {
      /**
       * Opt-in: the source's next item, built only once the pump has room to
       * send it, so it is current at send time. The source decides which
       * pump of the subscription row sends it.
       * The pump sends the item `claim` answers; on `'skip'` (nothing changed
       * by then) it sends nothing, moves no cursor and keeps pumping; on null
       * (the row ended or is gone) it stops without a frame, as the stored
       * end frame (or the unsubscribe) stands. A typed rejection ends the
       * stream.
       */
      readonly kind: 'claim';
      readonly claim: (
        rowId: number,
      ) => Promise<
        Extract<WebCoreStreamFrame, { readonly kind: 'item' }> | 'skip' | null
      >;
    }
  | {
      readonly kind: 'end';
      readonly outcome: 'completed' | 'cancelled' | 'error';
      readonly error: CanopyErrorPayload | null;
    };

export interface WebCoreStreamSource {
  /**
   * The frames after `from` in cursor order, from the stream's own replay,
   * until an end frame, `signal`, or a pause the pump resumes later from the
   * last frame it sent. A typed rejection ends the stream with that error.
   */
  frames(context: {
    readonly session: WebCoreSession;
    readonly params: unknown;
    readonly from: CanopyStreamCursor;
    readonly signal: AbortSignal;
    /**
     * The stream's stored opening item while no acknowledgement has reached
     * it: the source yields it first, after its own checks (such as access).
     */
    readonly first?: Extract<WebCoreStreamFrame, { readonly kind: 'item' }>;
  }): AsyncIterable<WebCoreStreamFrame>;
}

/** Where a stream opened by `open` starts, and what its caller is told. */
export interface WebCoreStreamStart {
  /** The cursor the pump resumes after; acknowledgements move it. */
  readonly from: CanopyStreamCursor;
  /** The open result's cursor: the requested one, or null for "from now". */
  readonly acceptedCursor: CanopyStreamCursor | null;
  readonly maxInFlight: number;
  /**
   * An item the stream opens with, at a cursor after `from`: every pump
   * sends it before the replay until an acknowledgement reaches it.
   */
  readonly first?: Extract<WebCoreStreamFrame, { readonly kind: 'item' }>;
  /**
   * Opt-in: the params the row stores in place of the request's, so it keeps
   * only what the source serves; the pump resumes with them. Never read from
   * the request.
   */
  readonly storedParams?: Readonly<Record<string, unknown>>;
}

/**
 * Binds a stream to its definition. Opening validates the params, runs
 * `open` (authorization and the start cursor), records the subscription on
 * the call's connection, and answers `{ subscriptionId, acceptedCursor }`;
 * the connection's push stream then pumps `frames` as notifications.
 */
export function defineWebCoreStream<Params extends ZodType>(
  name: string,
  definition: CanopyStreamDefinition<
    CanopyStreamDefinition['plane'],
    string,
    CanopyStreamDefinition['requiredGrants'],
    Params
  >,
  open: (
    context: WebCoreHandlerContext<z.output<Params>>,
  ) => Promise<WebCoreStreamStart>,
  frames: WebCoreStreamSource['frames'],
  available?: WebCoreDomainOperation['available'],
): WebCoreDomainOperation {
  return {
    definition,
    ...(available ? { available } : {}),
    stream: { frames },
    handle: async (context) => {
      const params = definition.params.safeParse(context.params);
      if (!params.success)
        throw refuse('invalid_argument', `Invalid ${name} params.`);
      const { connection } = context;
      if (connection === undefined)
        throw refuse('internal', 'A stream opens on a connection.');
      const start = await open({ ...context, params: params.data });
      const subscriptionId = await connection.subscribe({
        method: name,
        params: params.data,
        ...start,
      });
      return { subscriptionId, acceptedCursor: start.acceptedCursor };
    },
  };
}
