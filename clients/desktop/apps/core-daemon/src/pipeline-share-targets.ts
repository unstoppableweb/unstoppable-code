import { setTimeout as delay } from 'node:timers/promises';
import {
  CanopyOperationError,
  defineRuntimeModule,
  type CanopyHandlerContext,
  type RuntimeModule,
} from '@canopy/core-runtime';
import {
  CloudAccountAuthorizationError,
  createCloudAccountAuthorizationPort,
  withCloudAccountRejection,
  type DaemonCloudAccountServices,
  type DaemonCloudEndpoint,
} from '@canopy/core-runtime/node/cloud-account/daemon';
import {
  CORE_PIPELINE_CLOUD_RUN_OPERATIONS,
  CORE_PIPELINE_SHARE_TARGET_QUERY_DEFINITIONS,
  CoreRuntimeManifestGetResultSchema,
  PipelineShareOrganizationSchema,
  PipelineShareTeamSchema,
  PipelineSharedOrganizationsListResultSchema,
  PipelineSharedTeamsListResultSchema,
  type CanopyErrorKind,
} from '@canopy/protocol/canopy-core';
import {
  callWebCoreJsonRpc,
  releaseFence,
  WEB_CORE_TEARDOWN_TIMEOUT_MS,
  type DaemonCatalogCloudCredentials,
} from './catalog-mcp-curated';

/*
 * CAN-9910: the workflow share dialogs' organization and team pickers and
 * the Run dialog's cloud runs availability, on the daemon's Cloud account
 * (CAN-6997 custody). Electron main admits each read as it admits the shared
 * workflow ops (daemon-shared-route.ts) and keeps no copy of the answer.
 * Refusals use the core.pipeline.shared.* codes, so main projects them the
 * same way.
 */

const CODE = 'core.pipeline.shared';
const READ_TIMEOUT_MS = 15_000;
const RETRY_DELAYS_MS = [400, 1_500] as const;
/**
 * The longest Retry-After a read waits out, as main's Cloud client had it.
 * Main then retried anyway; a longer one is this read's final failure.
 */
const MAX_RETRY_AFTER_MS = 5_000;
/** Node fires a longer timer at once. */
const MAX_TIMER_MS = 2 ** 31 - 1;
// A picker page is a few hundred rows at most.
const MAX_BODY_BYTES = 4 * 1024 * 1024;
const MAX_ERROR_BYTES = 16 * 1024;

type Refusal = 'signed-out' | 'session-expired' | 'stale-lease';

function mismatch(authorizationRefusal?: Refusal): CanopyOperationError {
  return new CanopyOperationError({
    kind: 'failed_precondition',
    code: `${CODE}.accountMismatch`,
    message: 'The signed-in account changed.',
    retry: { kind: 'never' },
    ...(authorizationRefusal && { details: { authorizationRefusal } }),
  });
}

function unavailable(networkFailure = false): CanopyOperationError {
  return new CanopyOperationError({
    kind: 'unavailable',
    code: `${CODE}.cloudUnavailable`,
    message: 'The workflow service is unavailable.',
    ...(networkFailure && { details: { networkFailure: true } }),
    retry: { kind: 'never' },
  });
}

function hostUnattached(): CanopyOperationError {
  return new CanopyOperationError({
    kind: 'unavailable',
    code: `${CODE}.hostUnattached`,
    message: 'Cloud account unavailable.',
    retry: { kind: 'never' },
  });
}

function refusalOf(error: unknown): Refusal | null {
  return error instanceof CloudAccountAuthorizationError &&
    (error.reason === 'signed-out' ||
      error.reason === 'session-expired' ||
      error.reason === 'stale-lease')
    ? error.reason
    : null;
}

function errorKind(status: number, validated: boolean): CanopyErrorKind {
  if (!validated || status >= 500 || status === 408 || status === 429)
    return 'unavailable';
  if (status === 401) return 'unauthenticated';
  if (status === 403) return 'permission_denied';
  if (status === 404) return 'not_found';
  return 'invalid_argument';
}

/**
 * Whether a refusal is the Cloud's own JSON error envelope, as the shared
 * workflow ops read it. A gateway or captive portal can answer any status,
 * so its page proves nothing about the account.
 */
function isCloudErrorEnvelope(response: Response, body: unknown): boolean {
  const type = response.headers.get('content-type') ?? '';
  if (
    type.toLowerCase().split(';')[0]?.trim() !== 'application/json' ||
    typeof body !== 'object' ||
    body === null ||
    !('error' in body)
  )
    return false;
  const { error } = body;
  const message =
    typeof error === 'object' && error !== null && 'message' in error
      ? error.message
      : error;
  return typeof message === 'string' && message.trim().length > 0;
}

/**
 * A hosted refusal, by status and whether the Cloud itself sent it: no
 * server text crosses, so nothing the cloud wrote (or a credential echoed in
 * it) reaches the desktop.
 */
function failure(
  status: number,
  validated: boolean,
  retryAfterMs?: number,
): CanopyOperationError {
  const kind = errorKind(status, validated);
  return new CanopyOperationError({
    kind,
    code:
      kind === 'not_found'
        ? `${CODE}.notFound`
        : kind === 'unavailable'
          ? `${CODE}.cloudUnavailable`
          : kind === 'invalid_argument'
            ? `${CODE}.invalidRequest`
            : `${CODE}.capabilityUnavailable`,
    message: 'The workflow service declined the request.',
    retry: { kind: 'never' },
    details: {
      httpStatus: status,
      validatedServerError: validated,
      ...(retryAfterMs !== undefined && { retryAfterMs }),
    },
  });
}

/** The delay a refusal asked for, in seconds or as a date. */
function retryAfterOf(response: Response): number | undefined {
  const value = response.headers.get('retry-after');
  if (!value) return undefined;
  const ms = /^\d+$/.test(value)
    ? Math.min(Number(value) * 1000, Number.MAX_SAFE_INTEGER)
    : Date.parse(value) - Date.now();
  return Number.isSafeInteger(ms) && ms >= 0 ? ms : undefined;
}

function invalidResult(): CanopyOperationError {
  return new CanopyOperationError({
    kind: 'internal',
    code: `${CODE}.failed`,
    message: 'The workflow service returned an invalid response.',
    retry: { kind: 'never' },
    details: { invalidCloudResult: true },
  });
}

async function readBody(response: Response, limit: number): Promise<unknown> {
  if (!response.body) return null;
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let length = 0;
  let text = '';
  try {
    for (;;) {
      const chunk = await reader.read();
      if (chunk.done) break;
      length += chunk.value.byteLength;
      if (length > limit) {
        // Not awaited: cancelling one branch of a cloned body settles only
        // once the other branch is read or cancelled.
        void reader.cancel().catch(() => undefined);
        return null;
      }
      text += decoder.decode(chunk.value, { stream: true });
    }
  } finally {
    reader.releaseLock();
  }
  try {
    const parsed: unknown = JSON.parse(text + decoder.decode());
    return parsed;
  } catch {
    return null;
  }
}

/**
 * `withCloudAccountRejection` for a read whose 401 may come from a gateway
 * or captive portal: only the Cloud's own error envelope rejects the
 * credential. The caller gets the answer itself, its body unread.
 */
export function withCloudEnvelopeRejection(
  authority: DaemonCloudAccountServices['authority'],
  fetcher: typeof fetch = globalThis.fetch,
): typeof fetch {
  return async (input, init) => {
    const received: { answer?: Response } = {};
    const judged = await withCloudAccountRejection(
      authority,
      async (sentInput, sentInit) => {
        const answer = await fetcher(sentInput, sentInit);
        received.answer = answer;
        if (answer.status !== 401) return answer;
        const copy = answer.clone();
        const body = await readBody(copy, MAX_ERROR_BYTES).catch(() => null);
        // Any other status leaves custody alone.
        return isCloudErrorEnvelope(copy, body)
          ? answer
          : new Response(null, { status: 502 });
      },
    )(input, init);
    return received.answer ?? judged;
  };
}

/**
 * How long to wait before sending a failed read again, or null when it is
 * final. A server that asks for longer than a read waits gets no early retry.
 */
function retryDelay(error: unknown, fallbackMs: number): number | null {
  if (!(error instanceof CanopyOperationError)) return null;
  const { details } = error.payload;
  if (!details || typeof details !== 'object' || Array.isArray(details))
    return null;
  if (
    details.networkFailure !== true &&
    details.httpStatus !== 502 &&
    details.httpStatus !== 503 &&
    details.httpStatus !== 504
  )
    return null;
  const ms =
    typeof details.retryAfterMs === 'number'
      ? details.retryAfterMs
      : fallbackMs;
  return ms > MAX_RETRY_AFTER_MS ? null : ms;
}

export interface DaemonShareTargetReads {
  /** One authenticated GET under `/api/v1/{apiNamespace}`; a 2xx body. */
  read(
    ctx: CanopyHandlerContext,
    credentialGeneration: number,
    path: '/organizations' | '/teams',
    query: URLSearchParams,
    /** A dialog's shorter limit for each attempt (CAN-9628). */
    attemptTimeoutMs?: number,
  ): Promise<unknown>;
}

/**
 * Signed GETs to the hosted organization and team lists, each under one
 * lease of the generation main admitted and fenced to the account it
 * expects: the account, generation and session are re-read after the
 * answer, and a validated 401 is recorded, once, against the credential it
 * was sent with. The fetcher must not record it too.
 */
export function createDaemonShareTargetReads(
  { authority }: DaemonCloudAccountServices,
  cloud: DaemonCloudEndpoint,
  fetcher: typeof fetch = globalThis.fetch,
): DaemonShareTargetReads {
  const auth = createCloudAccountAuthorizationPort(authority);
  const base = `${cloud.baseUrl}/api/v1/${cloud.apiNamespace}`;

  async function attempt(
    ctx: CanopyHandlerContext,
    generation: number,
    url: string,
    timeoutMs: number,
    signal: AbortSignal,
  ): Promise<unknown> {
    const expected = ctx.metadata.expectedCloudAccountId;
    if (!expected) throw mismatch();
    const probe = authority.beginProbe();
    const lease = await auth.lease(generation).catch((error: unknown) => {
      const refusal = refusalOf(error);
      throw refusal ? mismatch(refusal) : hostUnattached();
    });
    try {
      if (lease.accountId !== expected) throw mismatch();
      const headers = new Headers({ Accept: 'application/json' });
      try {
        lease.apply(headers);
      } catch (error) {
        if (refusalOf(error) === 'stale-lease') throw mismatch('stale-lease');
        throw hostUnattached();
      }
      let response: Response;
      try {
        response = await fetcher(url, {
          method: 'GET',
          headers,
          redirect: 'error',
          signal: AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)]),
        });
      } catch {
        throw unavailable(true);
      }
      let body: unknown = null;
      try {
        body = await readBody(
          response,
          response.ok ? MAX_BODY_BYTES : MAX_ERROR_BYTES,
        );
      } catch {
        // A refusal whose body failed to read keeps its status.
        if (response.ok) throw unavailable(true);
      }
      // The answer counts only for the account, generation and live session
      // it was sent under. A received refusal re-reads once past another
      // read's 401, which moves the account under this check; one 401
      // notifies more than once, so a second superseded read still keeps the
      // refusal, whose status is all that crosses.
      const superseded = (error: unknown): null => {
        const refusal = refusalOf(error);
        if (refusal === 'stale-lease' && !response.ok) return null;
        throw refusal ? mismatch(refusal) : unavailable();
      };
      const current =
        (await auth.current().catch(superseded)) ??
        (await auth.current().catch(superseded));
      if (current !== null) {
        if (current.kind !== 'ok') throw unavailable();
        if (
          current.credentialGeneration !== generation ||
          current.accountId !== expected
        )
          throw mismatch();
      }
      if (!response.ok) {
        const validated = isCloudErrorEnvelope(response, body);
        if (validated && response.status === 401)
          await authority
            .recordCredentialRejected(generation, 'rejected', probe)
            .catch(() => undefined);
        throw failure(response.status, validated, retryAfterOf(response));
      }
      if (current?.sessionExpired) throw mismatch('session-expired');
      return body;
    } catch (error) {
      if (error instanceof CanopyOperationError) throw error;
      throw unavailable();
    } finally {
      lease.release();
    }
  }

  return {
    async read(
      ctx,
      generation,
      path,
      query,
      attemptTimeoutMs = READ_TIMEOUT_MS,
    ) {
      const url = base + path + (query.size ? `?${query.toString()}` : '');
      // A client that stops waiting does not cancel a query here, so the
      // call's own deadline ends the read and its retries.
      const deadline = Date.parse(ctx.metadata.deadlineAt ?? '');
      const signal = Number.isNaN(deadline)
        ? ctx.signal
        : AbortSignal.any([
            ctx.signal,
            AbortSignal.timeout(
              Math.min(MAX_TIMER_MS, Math.max(0, deadline - Date.now())),
            ),
          ]);
      for (const wait of RETRY_DELAYS_MS) {
        try {
          return await attempt(ctx, generation, url, attemptTimeoutMs, signal);
        } catch (error) {
          const ms = retryDelay(error, wait);
          // No retry could answer in time: the caller gets this failure now.
          if (signal.aborted || ms === null || Date.now() + ms >= deadline)
            throw error;
          // A caller that leaves mid-wait gets the attempt's own failure.
          await delay(ms, undefined, { signal }).catch(() => {
            throw error;
          });
        }
      }
      return attempt(ctx, generation, url, attemptTimeoutMs, signal);
    },
  };
}

const AVAILABILITY_TTL_MS = 60_000;
/** As main's own read: a stalled web core reads unavailable in 30 s. */
const AVAILABILITY_TIMEOUT_MS = 30_000;

export interface DaemonCloudRunsAvailabilityOptions {
  readonly cloud: DaemonCloudEndpoint | null;
  readonly readCloudCredentials?: () => Promise<DaemonCatalogCloudCredentials | null>;
  readonly fetch?: typeof fetch;
  readonly buildVersion?: string;
  readonly now?: () => number;
}

/** The account and credential generation main admitted the read under. */
export interface CloudRunsAvailabilityFor {
  readonly accountId: string;
  readonly credentialGeneration: number;
}

/**
 * Whether the hosted web core serves every cloud run operation to the
 * daemon's Cloud account, from its runtime manifest, as Electron main read
 * it (pipelineCloudRunsFromManifest). One answer per account and credential
 * generation for about a minute; fails closed: signed out, another account
 * or generation than main admitted, an unreachable web core or a manifest
 * missing any of them reads false. A failed read is not kept: the next
 * dialog asks again, as main's did.
 */
export function createDaemonCloudRunsAvailability(
  options: DaemonCloudRunsAvailabilityOptions,
): (expected: CloudRunsAvailabilityFor) => Promise<boolean> {
  const now = options.now ?? Date.now;
  const group: readonly string[] = CORE_PIPELINE_CLOUD_RUN_OPERATIONS;
  let cached: {
    readonly key: string;
    readonly available: boolean;
    readonly at: number;
  } | null = null;
  let checking: {
    readonly key: string;
    readonly result: Promise<boolean>;
  } | null = null;

  return async (expected): Promise<boolean> => {
    const { cloud, readCloudCredentials } = options;
    if (!cloud || !readCloudCredentials) return false;
    const credentials = await readCloudCredentials().catch(() => null);
    if (!credentials) return false;
    const generation = credentials.fence?.credentialGeneration ?? null;
    if (
      credentials.accountId !== expected.accountId ||
      generation !== expected.credentialGeneration
    ) {
      releaseFence(credentials.fence);
      return false;
    }
    const key = JSON.stringify([credentials.accountId, generation]);
    if (cached?.key === key && now() - cached.at < AVAILABILITY_TTL_MS) {
      releaseFence(credentials.fence);
      return cached.available;
    }
    if (checking?.key === key) {
      releaseFence(credentials.fence);
      return checking.result;
    }
    const entry = {
      key,
      result: callWebCoreJsonRpc({
        cloud,
        credentials,
        method: 'core.runtime.manifest.get',
        params: {},
        fetcher: options.fetch ?? globalThis.fetch,
        teardownTimeoutMs: WEB_CORE_TEARDOWN_TIMEOUT_MS,
        clientVersion: options.buildVersion ?? '0.0.0',
        clientName: 'canopy-core-daemon-cloud-runs',
        timeoutMs: AVAILABILITY_TIMEOUT_MS,
        idempotency: 'none',
      })
        .then(
          (raw) => {
            // Custody moved on while the answer was in flight: not this
            // account's answer, so neither cached nor reported available.
            if (credentials.fence?.signal.aborted) return false;
            const manifest = CoreRuntimeManifestGetResultSchema.safeParse(raw);
            if (!manifest.success) return false;
            const served = new Set(
              manifest.data.operations
                .filter((operation) => operation.available)
                .map((operation) => operation.name),
            );
            const available =
              group.length > 0 && group.every((name) => served.has(name));
            if (checking === entry) cached = { key, available, at: now() };
            return available;
          },
          () => false,
        )
        .finally(() => {
          if (checking === entry) checking = null;
          releaseFence(credentials.fence);
        }),
    };
    checking = entry;
    return entry.result;
  };
}

export interface DaemonPipelineShareTargetsOptions {
  /** Absent without Cloud custody: the pickers' reads are refused. */
  readonly reads?: DaemonShareTargetReads;
  readonly cloudRunsAvailable: (
    expected: CloudRunsAvailabilityFor,
  ) => Promise<boolean>;
}

/**
 * The hosted rows as this build reads them. A role this build does not know
 * is dropped, never kept or guessed: consumers read an absent role as
 * MEMBER, the least, and the server checks the real one on every operation.
 */
const HostedOrganizationSchema = PipelineShareOrganizationSchema.extend({
  role: PipelineShareOrganizationSchema.shape.role.catch(undefined),
});
const HostedOrganizationsListSchema =
  PipelineSharedOrganizationsListResultSchema.extend({
    data: HostedOrganizationSchema.array(),
  });
const HostedTeamsListSchema = PipelineSharedTeamsListResultSchema.extend({
  data: PipelineShareTeamSchema.extend({
    organization: HostedOrganizationSchema,
  }).array(),
});

function setText(query: URLSearchParams, key: string, value?: string): void {
  if (value) query.set(key, value);
}

/**
 * `core.pipeline.shared.organizations.list`, `core.pipeline.shared.teams.list`
 * and `core.pipeline.cloudRuns.availability.get` (CAN-9910).
 */
export function createDaemonPipelineShareTargetsModule(
  options: DaemonPipelineShareTargetsOptions,
): RuntimeModule {
  const reads = (): DaemonShareTargetReads => {
    if (!options.reads) throw hostUnattached();
    return options.reads;
  };
  return defineRuntimeModule({
    name: 'core.pipeline.shareTargets',
    plane: 'core',
    definitions: {
      queries: CORE_PIPELINE_SHARE_TARGET_QUERY_DEFINITIONS,
      instructions: {},
      streams: {},
    },
    handlers: {
      queries: {
        'core.pipeline.shared.organizations.list': async (
          { q, limit, attemptTimeoutMs, credentialGeneration },
          ctx,
        ) => {
          const query = new URLSearchParams();
          if (limit !== undefined) query.set('limit', String(limit));
          setText(query, 'q', q);
          const parsed = HostedOrganizationsListSchema.safeParse(
            await reads().read(
              ctx,
              credentialGeneration,
              '/organizations',
              query,
              attemptTimeoutMs,
            ),
          );
          if (!parsed.success) throw invalidResult();
          return parsed.data;
        },
        'core.pipeline.shared.teams.list': async (
          { id, q, limit, attemptTimeoutMs, credentialGeneration },
          ctx,
        ) => {
          const query = new URLSearchParams();
          setText(query, 'id', id);
          if (limit !== undefined) query.set('limit', String(limit));
          setText(query, 'q', q);
          const parsed = HostedTeamsListSchema.safeParse(
            await reads().read(
              ctx,
              credentialGeneration,
              '/teams',
              query,
              attemptTimeoutMs,
            ),
          );
          if (!parsed.success) throw invalidResult();
          return parsed.data;
        },
        'core.pipeline.cloudRuns.availability.get': async (
          { credentialGeneration },
          ctx,
        ) => {
          const accountId = ctx.metadata.expectedCloudAccountId;
          if (!accountId) return { pipelineCloudRuns: false };
          return {
            pipelineCloudRuns: await options
              .cloudRunsAvailable({ accountId, credentialGeneration })
              .catch(() => false),
          };
        },
      },
      instructions: {},
      streams: {},
    },
  });
}
