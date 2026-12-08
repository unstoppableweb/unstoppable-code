// ---------------------------------------------------------------------------
// The public workflow webhook API (see docs/workflow-webhook-api.md).
//
// Start: `POST /api/v1/webhook/workflows/{bindingId}/runs` with
// `Authorization: Bearer cwh_…`, a required `Idempotency-Key` and
// `{ inputs?, callbackUrl? }`. Every refusal starts no work and records
// nothing. An accepted request is written once, with its `run.queued` event,
// under the binding's lock, and answered `202` with a stable run ID; the same
// canonical request with the same key answers `200` with the same receipt,
// and a different one `409 idempotency_conflict`.
//
// Status: `GET /api/v1/webhook/runs/{runId}` with the token that started it.
// Polling and callbacks share one projection (`projection.ts`).
//
// Nothing here logs a token, key, input, result or callback URL.
// ---------------------------------------------------------------------------

import 'server-only';
import { createHash } from 'node:crypto';
import { validateWorkflowWebhookRequestInputs } from '@canopy/pipeline-interop/workflow-webhook';
import {
  WORKFLOW_WEBHOOK_LIMITS,
  workflowWebhookEventBody,
  workflowWebhookEventFor,
  workflowWebhookStartBodySchema,
  serializeWorkflowWebhookRun,
  type WorkflowWebhookInputValue,
} from '@canopy/protocol/workflow-webhooks';
import { checkWebhookCallbackUrl } from '@/lib/messaging-channels/webhook/callbacks';
import { consumeWebhookStatusRead } from '@/lib/messaging-channels/webhook/messages';
import {
  apiError,
  authorizeWorkflowToken,
  INVALID_WORKFLOW_TOKEN,
  isWorkflowBearerShape,
  loadWorkflowToken,
  type WorkflowWebhookApiResponse,
} from './auth';
import { openNamedValues, sealJson } from './crypto';
import type { WorkflowWebhookDeps } from './deps';
import { callbackSummaryOf, runViewOf, statusUrlOf } from './projection';
import type { BindingRecord, RequestRecord } from './store';

const IDEMPOTENCY_KEY_PATTERN = /^[\x21-\x7e]{1,128}$/;
const UUID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const MINUTE_MS = 60_000;
const DAY_MS = 24 * 60 * MINUTE_MS;
/**
 * Start attempts per token per minute, per web instance. The accepted-start
 * limits count stored requests only; this backstop also counts refusals and
 * replays, which cost lookups without storing anything. It's in memory: the
 * real limit scales with the number of instances and resets on deploy, so
 * it bounds lookup cost and is not a security control.
 */
export const WORKFLOW_WEBHOOK_START_ATTEMPTS_PER_MINUTE = 60;

const startAttempts = new Map<
  number,
  { count: number; windowStartedAt: number }
>();

/** Counts one start attempt for a real token: false once over the limit. */
function consumeStartAttempt(tokenId: number, now: number): boolean {
  if (startAttempts.size > 10_000)
    for (const [id, bucket] of startAttempts)
      if (now - bucket.windowStartedAt >= MINUTE_MS) startAttempts.delete(id);
  const bucket = startAttempts.get(tokenId);
  if (bucket === undefined || now - bucket.windowStartedAt >= MINUTE_MS) {
    startAttempts.set(tokenId, { count: 1, windowStartedAt: now });
    return true;
  }
  if (bucket.count >= WORKFLOW_WEBHOOK_START_ATTEMPTS_PER_MINUTE) return false;
  bucket.count += 1;
  return true;
}

/** The body as the route read it, bounded before parsing. */
export type StartBodyRead =
  | { readonly kind: 'json'; readonly body: unknown }
  | { readonly kind: 'too_large' }
  | { readonly kind: 'invalid' };

export interface WorkflowWebhookStartRequest {
  readonly bearer: string | null;
  readonly bindingId: string;
  readonly idempotencyKey: string | null;
  /** Read only once the token and the binding it names passed their checks. */
  readBody(): Promise<StartBodyRead>;
}

function sha256(value: string): string {
  return createHash('sha256').update(value, 'utf8').digest('hex');
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** JSON with object keys sorted, so equal requests hash equally. */
export function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  if (isPlainObject(value)) {
    const entries = Object.entries(value)
      .filter(([, v]) => v !== undefined)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    return `{${entries
      .map(([k, v]) => `${JSON.stringify(k)}:${canonicalJson(v)}`)
      .join(',')}}`;
  }
  return JSON.stringify(value);
}

function bindingRefusal(
  binding: BindingRecord,
): WorkflowWebhookApiResponse | null {
  switch (binding.state) {
    case 'enabled':
      return binding.revision === null
        ? apiError('binding_disabled', "This binding isn't enabled yet.")
        : null;
    case 'pending':
      return apiError('binding_disabled', "This binding isn't enabled yet.");
    case 'disabled':
      return apiError(
        'binding_disabled',
        'This binding is disabled. New requests are refused.',
      );
    case 'needs_review':
      return apiError(
        'binding_needs_review',
        'The workflow changed. Its owner must review the binding before new requests can run.',
      );
  }
}

/**
 * A start request's fingerprint: its inputs and callback URL exactly as
 * sent, so a retry matches whatever the binding's manifest is by then.
 */
function startFingerprint(body: {
  readonly inputs?: unknown;
  readonly callbackUrl?: string;
}): string {
  // Hashed; the request is never stored or logged in the clear.
  return sha256(
    canonicalJson({
      inputs: body.inputs ?? {},
      callbackUrl: body.callbackUrl ?? null,
    }),
  );
}

/** A start body checked against the binding's manifest. */
function checkedStart(
  manifest: BindingRecord['manifest'],
  body: { readonly inputs?: unknown; readonly callbackUrl?: string },
):
  | {
      readonly ok: true;
      readonly inputs: Readonly<Record<string, WorkflowWebhookInputValue>>;
      readonly callbackUrl: string | null;
    }
  | { readonly ok: false; readonly response: WorkflowWebhookApiResponse } {
  if (manifest === null)
    return {
      ok: false,
      response: apiError('binding_disabled', "This binding isn't enabled yet."),
    };
  const inputs = validateWorkflowWebhookRequestInputs(manifest, body.inputs);
  if (!inputs.ok)
    return {
      ok: false,
      response: apiError('invalid_inputs', "Some inputs aren't valid.", {
        fields: inputs.errors,
      }),
    };
  let callbackUrl: string | null = null;
  if (body.callbackUrl !== undefined) {
    const checked = checkWebhookCallbackUrl(body.callbackUrl);
    if (!checked.ok)
      return {
        ok: false,
        response: apiError(
          'callback_url_not_allowed',
          'A callback URL must be HTTPS, to a public address, with no user name or password.',
        ),
      };
    callbackUrl = checked.url;
  }
  return { ok: true, inputs: inputs.values, callbackUrl };
}

const IDEMPOTENCY_CONFLICT = apiError(
  'idempotency_conflict',
  'This idempotency key was already used for a different request. Use a new key.',
);

function receipt(
  status: 200 | 202,
  request: RequestRecord,
): WorkflowWebhookApiResponse {
  return {
    status,
    body: {
      runId: request.externalId,
      status: request.state,
      statusUrl: statusUrlOf(request.externalId),
    },
  };
}

/** `POST /api/v1/webhook/workflows/{bindingId}/runs`. */
export async function startWorkflowWebhookRun(
  input: WorkflowWebhookStartRequest,
  deps: WorkflowWebhookDeps,
): Promise<WorkflowWebhookApiResponse> {
  if (!isWorkflowBearerShape(input.bearer)) return INVALID_WORKFLOW_TOKEN;
  const loaded = await loadWorkflowToken(deps.store, input.bearer);
  if (
    loaded !== null &&
    loaded.purpose === 'workflow' &&
    !consumeStartAttempt(loaded.id, deps.now().getTime())
  )
    return apiError(
      'rate_limited',
      `A token can send ${WORKFLOW_WEBHOOK_START_ATTEMPTS_PER_MINUTE} start requests a minute.`,
      { headers: { 'retry-after': '60' } },
    );
  // The token alone first: a retry of a request already accepted replays
  // its receipt below, whatever changed since. New work checks the rest.
  const known = await authorizeWorkflowToken(loaded, deps.gate, {
    requireComputer: false,
  });
  if (!known.ok) return known.response;
  const { token } = known;
  const notFound = apiError(
    'not_found',
    'This token has no binding with this ID.',
  );
  if (!UUID_PATTERN.test(input.bindingId)) return notFound;
  const binding = await deps.store.loadBindingByExternalId(
    input.bindingId.toLowerCase(),
  );
  if (binding === null || binding.id !== token.workflowBindingId)
    return notFound;
  if (input.idempotencyKey === null)
    return apiError(
      'idempotency_key_required',
      'Send an Idempotency-Key header with every workflow start.',
    );
  if (!IDEMPOTENCY_KEY_PATTERN.test(input.idempotencyKey))
    return apiError(
      'invalid_idempotency_key',
      'An idempotency key is 1 to 128 printable characters with no spaces.',
    );
  const read = await input.readBody();
  if (read.kind === 'too_large')
    return apiError(
      'payload_too_large',
      `A request body is at most ${WORKFLOW_WEBHOOK_LIMITS.requestBodyBytes / 1024} KiB.`,
    );
  const parsed =
    read.kind === 'json'
      ? workflowWebhookStartBodySchema.safeParse(read.body ?? {})
      : null;
  if (parsed === null || !parsed.success)
    return apiError(
      'invalid_request',
      'Send JSON with optional `inputs` (an object) and `callbackUrl`.',
    );
  // The key is hashed; it is never stored or logged.
  const keyHash = sha256(input.idempotencyKey);
  const fingerprint = startFingerprint(parsed.data);
  const prior = await deps.store.loadRequestByKey(
    token.id,
    binding.id,
    keyHash,
  );
  if (prior !== null)
    return prior.fingerprint === fingerprint
      ? receipt(200, prior)
      : IDEMPOTENCY_CONFLICT;
  const auth = await authorizeWorkflowToken(token, deps.gate, {
    requireComputer: true,
  });
  if (!auth.ok) return auth.response;
  const stateRefusal = bindingRefusal(binding);
  if (stateRefusal !== null) return stateRefusal;
  const checked = checkedStart(binding.manifest, parsed.data);
  if (!checked.ok) return checked.response;
  const { inputs, callbackUrl } = checked;
  const computer = await deps.store.loadBindingComputer(binding.id);
  const online =
    computer === null || computer.relayDeviceId === null || !computer.paired
      ? false
      : await deps.isOnline(binding.userId, computer.relayDeviceId);
  const now = deps.now();

  const outcome = await deps.store.withBinding(binding.id, async (tx) => {
    const existing = await tx.findRequestByKey(token.id, keyHash);
    if (existing !== null)
      return existing.fingerprint === fingerprint
        ? ({ kind: 'replay', request: existing } as const)
        : ({ kind: 'conflict' } as const);
    // Re-read under the lock: a disable or refresh may have just landed.
    const current = await tx.binding();
    const refusal = bindingRefusal(current);
    if (refusal !== null)
      return { kind: 'refused', response: refusal } as const;
    if (current.revision === null || current.revision !== binding.revision)
      return {
        kind: 'refused',
        response: apiError(
          'binding_needs_review',
          'The binding changed while this request arrived. Send it again.',
        ),
      } as const;
    const [lastMinute, lastDay] = await Promise.all([
      tx.countTokenRequestsSince(token.id, new Date(now.getTime() - MINUTE_MS)),
      tx.countTokenRequestsSince(token.id, new Date(now.getTime() - DAY_MS)),
    ]);
    if (lastMinute >= WORKFLOW_WEBHOOK_LIMITS.startsPerMinute)
      return {
        kind: 'refused',
        response: apiError(
          'rate_limited',
          `A token can start ${WORKFLOW_WEBHOOK_LIMITS.startsPerMinute} runs a minute.`,
          { headers: { 'retry-after': '60' } },
        ),
      } as const;
    if (lastDay >= WORKFLOW_WEBHOOK_LIMITS.startsPerDay)
      return {
        kind: 'refused',
        response: apiError(
          'rate_limited',
          `A token can start ${WORKFLOW_WEBHOOK_LIMITS.startsPerDay} runs a day.`,
          { headers: { 'retry-after': '3600' } },
        ),
      } as const;
    const queued = await tx.countQueued();
    const busy = current.activeRequestId !== null || queued > 0;
    if (busy && current.queue.busy === 'reject')
      return {
        kind: 'refused',
        response: apiError(
          'binding_busy',
          'A run of this binding is already active, and it refuses new requests while busy.',
        ),
      } as const;
    if (queued >= WORKFLOW_WEBHOOK_LIMITS.maxPendingPerBinding)
      return {
        kind: 'refused',
        response: apiError(
          'queue_full',
          `At most ${WORKFLOW_WEBHOOK_LIMITS.maxPendingPerBinding} requests can wait for one binding.`,
          { headers: { 'retry-after': '60' } },
        ),
      } as const;
    if (!online && current.queue.offline === 'refuse')
      return {
        kind: 'refused',
        response: apiError(
          'computer_unavailable',
          "The binding's computer is offline, and the binding refuses requests while it is.",
        ),
      } as const;
    const runId = deps.newId();
    const created = await tx.insertRequest({
      externalId: runId,
      bindingId: current.id,
      tokenId: token.id,
      keyHash,
      fingerprint,
      bindingRevision: current.revision,
      state: 'queued',
      queueReason: !online ? 'offline' : busy ? 'busy' : null,
      pauseReasons: [],
      sequence: 1,
      inputs: sealJson(deps.codec, 'inputs', runId, inputs),
      callbackUrl:
        callbackUrl === null
          ? null
          : deps.codec.seal('callback-url', runId, callbackUrl),
      deadlineAt: new Date(now.getTime() + current.queue.deadlineMs),
      executionId: null,
      executionStatus: null,
      executionRevision: null,
      projectId: null,
      worktreeId: null,
      outputsState: 'pending',
      outputs: null,
      resultsExpiredAt: null,
      errorCode: null,
      errorMessage: null,
      startAttempts: 0,
      nextPollAt: null,
      startedAt: null,
      finishedAt: null,
      createdAt: now,
    });
    const type = workflowWebhookEventFor(null, 'queued');
    if (type !== null) {
      const eventId = deps.newId();
      const view = runViewOf({
        request: created,
        bindingExternalId: current.externalId,
        outputs: null,
        callback: { state: 'none', attempts: 0, lastError: null },
      });
      await tx.insertEvent({
        externalId: eventId,
        requestId: created.id,
        sequence: 1,
        type,
        body: sealJson(
          deps.codec,
          'event-body',
          eventId,
          workflowWebhookEventBody(type, eventId, view, now.toISOString()),
        ),
        callbackStatus: callbackUrl === null ? 'none' : 'pending',
        callbackNextAt: callbackUrl === null ? null : now,
        createdAt: now,
      });
    }
    return { kind: 'accepted', request: created } as const;
  });

  switch (outcome.kind) {
    case 'conflict':
      return IDEMPOTENCY_CONFLICT;
    case 'refused':
      return outcome.response;
    case 'replay':
      return receipt(200, outcome.request);
    case 'accepted':
      await deps.store.markTokenUsed(token.id, now).catch(() => undefined);
      deps.log?.('workflow_webhook.accepted', {
        bindingId: binding.externalId,
        runId: outcome.request.externalId,
        queueReason: outcome.request.queueReason,
      });
      // Best effort: the sweep recovers a lost wake, and the run is accepted.
      await deps.wake(binding.externalId).catch(() => undefined);
      return receipt(202, outcome.request);
  }
}

/** `GET /api/v1/webhook/runs/{runId}`. */
export async function readWorkflowWebhookRun(
  input: { readonly bearer: string | null; readonly runId: string },
  deps: WorkflowWebhookDeps,
): Promise<WorkflowWebhookApiResponse> {
  if (!isWorkflowBearerShape(input.bearer)) return INVALID_WORKFLOW_TOKEN;
  const token = await loadWorkflowToken(deps.store, input.bearer);
  if (token === null) return INVALID_WORKFLOW_TOKEN;
  // The message webhook's per-instance status limiter, keyed by real token.
  if (!consumeWebhookStatusRead(token.id, deps.now().getTime()))
    return apiError('rate_limited', 'Poll less often.', {
      headers: { 'retry-after': '60' },
    });
  const auth = await authorizeWorkflowToken(token, deps.gate, {
    requireComputer: false,
  });
  if (!auth.ok) return auth.response;
  const notFound = apiError(
    'not_found',
    'No run with this ID was started with this token.',
  );
  if (!UUID_PATTERN.test(input.runId)) return notFound;
  const request = await deps.store.loadRequestByExternalId(
    input.runId.toLowerCase(),
  );
  if (request === null || request.tokenId !== token.id) return notFound;
  if (request.resultsExpiredAt !== null)
    return apiError(
      'expired',
      "This run's results are kept for 24 hours after it settles and are no longer available.",
    );
  const binding = await deps.store.loadBindingById(request.bindingId);
  if (binding === null) return notFound;
  let outputs: Record<string, WorkflowWebhookInputValue> | null = null;
  if (request.outputsState === 'exported' && request.outputs !== null) {
    try {
      outputs = openNamedValues(
        deps.codec,
        'outputs',
        request.externalId,
        request.outputs,
      );
    } catch (error) {
      // A key or envelope problem: say so in the logs, by name only.
      deps.log?.('workflow_webhook.outputs_unreadable', {
        runId: request.externalId,
        errorName: error instanceof Error ? error.name : 'unknown',
      });
      outputs = null;
    }
  }
  const events = await deps.store.listEventsForRequest(request.id);
  const view = runViewOf({
    request,
    bindingExternalId: binding.externalId,
    outputs,
    // Retention clears a settled run's callback URL once delivery is done;
    // its events still show it had one.
    callback: callbackSummaryOf(
      request.callbackUrl !== null ||
        events.some((event) => event.callbackStatus !== 'none'),
      events,
    ),
  });
  return { status: 200, body: serializeWorkflowWebhookRun(view) };
}
