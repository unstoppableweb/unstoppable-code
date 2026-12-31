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

export class WebCoreError extends Error {
  constructor(
    readonly payload: CanopyErrorPayload,
    options?: { readonly cause?: unknown },
  ) {
    super(payload.message, options);
  }
}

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

export const WEB_CORE_KEY_REUSED_MESSAGE =
  'The idempotency key was used with different params.';

export const WEB_CORE_KEYED_META = {
  _meta: CanopyRequestMetadataSchema.required({ idempotencyKey: true }),
};

export type WebCoreKeyed<Params> = Params & {
  readonly _meta: {
    readonly idempotencyKey: string;
    readonly deadlineAt?: string;
  };
};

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
  readonly session: WebCoreSession;
  readonly params: Params;
  readonly connection?: WebCoreCallConnection;
}

export interface WebCoreCallConnection {
  readonly id: number;
  readonly externalId: string;
  readonly subscribe: (
    stream: WebCoreStreamStart & {
      readonly method: string;
      readonly params: unknown;
    },
  ) => Promise<string>;
}

export interface WebCoreDomainOperation {
  readonly definition: CanopyOperationDefinition | CanopyStreamDefinition;
  readonly handle: (context: WebCoreHandlerContext) => Promise<unknown>;
  readonly available?: (session: WebCoreSession) => boolean | Promise<boolean>;
  readonly refusal?: CanopyErrorPayload;
  readonly requiresLease?: boolean;
  readonly stream?: WebCoreStreamSource;
}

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

export type WebCoreStreamFrame =
  | {
      readonly kind: 'item';
      readonly cursor: CanopyStreamCursor;
      readonly itemId: string;
      readonly occurredAt: string;
      readonly item: unknown;
      readonly ready?: () => Promise<void>;
    }
  | {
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
  frames(context: {
    readonly session: WebCoreSession;
    readonly params: unknown;
    readonly from: CanopyStreamCursor;
    readonly signal: AbortSignal;
    readonly first?: Extract<WebCoreStreamFrame, { readonly kind: 'item' }>;
  }): AsyncIterable<WebCoreStreamFrame>;
}

export interface WebCoreStreamStart {
  readonly from: CanopyStreamCursor;
  readonly acceptedCursor: CanopyStreamCursor | null;
  readonly maxInFlight: number;
  readonly first?: Extract<WebCoreStreamFrame, { readonly kind: 'item' }>;
  readonly storedParams?: Readonly<Record<string, unknown>>;
}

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
