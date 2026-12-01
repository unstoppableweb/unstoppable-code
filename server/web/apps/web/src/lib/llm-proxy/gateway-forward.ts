import * as zlib from 'node:zlib';
import {
  AI_CREDITS_ATTRIBUTION_WORKSPACE_HEADER,
  AI_CREDITS_ATTRIBUTION_WORKTREE_HEADER,
  AI_CREDITS_CODEX_MULTI_AGENT_V2_HEADER,
  AI_CREDITS_PIPELINE_ROUTE_HEADER,
  AI_CREDITS_CONCURRENCY_GUARD,
  AI_CREDITS_CORRELATION_HEADER,
  AI_CREDITS_GATEWAY_DELIVERY,
  AI_CREDITS_NO_BILLING_SOURCE_MESSAGE,
  AI_CREDITS_ORG_PROJECT_HEADER,
  AI_CREDITS_PROXY_ERROR_MARKER,
  AI_CREDITS_SESSION_BUDGET_EXHAUSTED_MESSAGE,
  AI_CREDITS_WORK_OWNER_HEADER,
  formatGuestAllowedModelLabels,
  isGuestAllowedModelId,
  parseWorkspaceContext,
  serializeWorkspaceContext,
  type AiCreditsNoBillingSourceReason,
  type CanopyProxyErrorCode,
} from '@canopy/protocol';
import { loggerFor } from '@/lib/logger';
import {
  getRequestId,
  markRequestRejected,
} from '@/lib/observability/request-context';
import { creditsFromUsd } from '@/lib/billing/ledger-service';
import { debitWithOrgFallback } from '@/lib/billing/debit-with-org-fallback';
import { AI_CREDIT_USD_PER_CREDIT } from '@/lib/billing/catalog';
import { Prisma } from '../../../generated/client';
import {
  isModelBlockedForUser,
  resolvePolicyOwner,
} from '@/lib/model-policy/model-policy-service';
import { isCanopyOrgProjectsEnabledForApiUser } from '@/lib/feature-flags/org-projects';
import type { BilledSource } from './billing-source';
import { cloudRunOfAiCreditsSession } from '@/lib/web-core/cloud-run-session-id';
import {
  workOwnerRefusalStatus,
  type WorkOwnerRefusal,
  type WorkOwnerResolution,
} from '@/lib/work-owner/verified-work-owner';
import {
  scanBodyPrefix,
  guardRoutingFields,
  DuplicateRoutingFieldError,
} from './body-prefix';
import { measureProxyPreFetch, finishProxyPreFetch } from './pre-fetch';
import {
  GatewayCostExtractor,
  readGatewayCostUsdFromCompletion,
  type ExtractedGatewayCost,
  type GatewayWireApi,
} from './cost-extractor';
import {
  cancelSessionAdmission,
  finalizeSessionSpendWithoutDebit,
  recordPendingSessionGeneration,
  markPendingSessionDebitDisposition,
  PENDING_SESSION_DEBIT_DISPOSITION,
  recordProxyAdmissionReceipt,
  reserveSessionSpendWithReceipt,
  settlePendingSessionDebit,
  updatePendingSessionDebitReceipt,
} from './pending-session-debits';
import { GATEWAY_RECOVERY_CREDENTIAL_REF } from './generation-recovery';
import {
  observeInlineToolDefinitions,
  rewordInlineToolDefinitionRejection,
} from './anthropic-inline-tools';
import { isStrictToolSchemaGatewayModel } from '@/lib/ai-gateway-models/strict-tool-schemas';
import { MAX_PROXY_REQUEST_BODY_BYTES } from '@/lib/pipelines/pipeline-size-limits';
import {
  createStrictResponsesJsonTransform,
  createStrictResponsesSseTransform,
  readBodyText,
  RequestBodyTooLargeError,
  rewriteResponsesRequestTools,
  type StrictToolSchemaIndex,
} from './strict-tool-schemas';
import {
  isGeminiGatewayModel,
  rewriteGeminiMessagesRequestTools,
  rewriteGeminiResponsesRequestTools,
} from './gemini-tool-schemas';
import { stringifyJson } from './responses-tool-schemas';
import {
  forwardToOwnModelUpstream,
  resolveCloudGatewayRoute,
} from './cloud-gateway-forward';
import {
  canonicalizeResponsesRequestHistory,
  isGatewayTranslatedResponsesModel,
} from './responses-history-order';
import {
  createOpenAiRoutingBodyEditor,
  planOpenAiRoutingEdits,
} from './openai-routing';
import {
  isDefinitiveGatewayRejection,
  readGatewayErrorIdentity,
  readGatewayErrorPayload,
} from './gateway-rejection';
import {
  getSessionConcurrencyLimit,
  getSessionMissingUsageFloorCredits,
  getUserConcurrencyLimit,
} from './session-token-config';
import { gatewayBaseUrl } from './gateway-base-url';

const logger = loggerFor('llm-proxy-gateway');
const AI_CREDITS_UPSTREAM_HEADERS_TIMEOUT_MS = 150_000;
// Per-instance in-flight guard only: these counters do not coordinate across
// replicas, so an account's real ceiling is its limit times the replica count.
// User keys are namespaced `canopy:<userId>`: guests stay at one, signed-in
// users get the configurable user limit. Cowork keys use their token hash and
// the configurable high-water backstop.
const inFlightGatewayRequestsByKey = new Map<string, number>();

/**
 * Stamp the AI Credits correlation header onto a response so a desktop
 * diagnostic can be joined back to this request's server logs. Exported so the
 * route-level early returns (billing-source rejection, 402 no_billing_source)
 * carry it too — they return before `proxyToGateway` runs, and a failure the
 * client cannot correlate is the exact gap this header exists to close.
 */
export function withGatewayCorrelation(response: Response): Response {
  // Same fallback as the main proxy path: outside a request-log scope there is
  // no ambient id, and an unstamped response would be uncorrelatable.
  return withCorrelation(response, getRequestId() ?? crypto.randomUUID());
}

/**
 * Correlated error boundary for an LLM-proxy route.
 *
 * `v1Route` is deliberately pass-through: it logs a thrown error and rethrows,
 * so Next renders a 500 carrying no `x-canopy-request-id`. Everything before
 * the guarded upstream `fetch` can reject that way — billing-source resolution
 * (auth, Prisma, entitlements, balance), model-policy evaluation, missing
 * gateway configuration — which leaves exactly the failures this correlation
 * work exists to join impossible to join. Convert them into a correlated 502
 * instead, logged under the same request id handed to the client.
 */
export async function runCorrelatedProxyRoute(
  run: (marker: GatewayDeliveryMarker) => Promise<Response>,
): Promise<Response> {
  const marker: GatewayDeliveryMarker = { transmitted: false };
  try {
    return await measureProxyPreFetch(() => run(marker));
  } catch (error) {
    const requestId = getRequestId() ?? crypto.randomUUID();
    logger.error('LLM proxy route failed before forwarding', {
      requestId,
      error,
    });
    // Provenance is TRACKED here, not assumed. Every throw this catch actually
    // sees today happens before the upstream fetch — billing-source resolution,
    // model policy, missing gateway config, route params — and those are
    // provably never-sent, so they must stay recoverable.
    //
    // Guessing `ambiguous` for them is not merely conservative, it is a
    // regression: `ambiguous` maps to `proxy_internal_error`, which the
    // classifier SUPPRESSes (no turn-level retry) and whose notice offers only
    // `copy-id` (no Retry button). A transient DB blip during billing-source
    // resolution — exactly what this change exists to recover — would then
    // recover at no layer and give the user no way to retry.
    //
    // So `proxyToGateway` flips the marker immediately before `await fetch`, and
    // anything that throws at or after that point still fails CLOSED.
    const delivery = marker.transmitted
      ? AI_CREDITS_GATEWAY_DELIVERY.ambiguous
      : AI_CREDITS_GATEWAY_DELIVERY.notSent;
    return withCorrelation(
      new Response(
        proxyFailureBody({
          code:
            delivery === AI_CREDITS_GATEWAY_DELIVERY.notSent
              ? 'upstream_unavailable'
              : 'proxy_internal_error',
          message: 'AI Credits request could not be processed.',
          correlationId: requestId,
        }),
        {
          status: 502,
          headers: {
            'content-type': 'application/json',
            [AI_CREDITS_GATEWAY_DELIVERY.header]: delivery,
          },
        },
      ),
      requestId,
    );
  }
}

/**
 * Tracks whether the upstream `fetch` was actually attempted for this request.
 *
 * Exists so `runCorrelatedProxyRoute` can distinguish "threw before we sent
 * anything" (recoverable) from "threw at or after transmission" (must not be
 * replayed) instead of guessing one for both. `proxyToGateway` flips it
 * immediately before `await fetch`.
 */
export interface GatewayDeliveryMarker {
  transmitted: boolean;
}

/**
 * Connection error codes that prove the gateway never received the request.
 *
 * Deliberately the same set the desktop proxy uses for its own socket
 * (`RETRYABLE_CONNECTION_CODES`): DNS, refused, unroutable, connect timeout.
 * Anything else — a mid-flight reset, a socket or headers timeout, or a cause we
 * do not recognize — could have fired AFTER the request was transmitted, which
 * means the gateway may already have started a billed turn.
 */
const PRE_TRANSMISSION_ERROR_CODES = new Set([
  'EAI_AGAIN',
  'ENOTFOUND',
  'ECONNREFUSED',
  'ENETDOWN',
  'ENETUNREACH',
  'UND_ERR_CONNECT_TIMEOUT',
]);

/**
 * Decide whether a rejected gateway `fetch` provably never reached the gateway.
 *
 * Fails CLOSED: an unrecognized rejection is reported as ambiguous, because for
 * a billed non-idempotent replay "cannot prove it was not sent" must not be
 * treated as "safe to send again".
 */
function classifyGatewayDelivery(
  error: unknown,
): (typeof AI_CREDITS_GATEWAY_DELIVERY)['notSent' | 'ambiguous'] {
  const code = readGatewayErrorCode(error);
  return code && PRE_TRANSMISSION_ERROR_CODES.has(code)
    ? AI_CREDITS_GATEWAY_DELIVERY.notSent
    : AI_CREDITS_GATEWAY_DELIVERY.ambiguous;
}

function isDuplicateRoutingFieldError(error: unknown, budget = 4): boolean {
  let current: unknown = error;
  for (let hop = 0; hop < budget && current instanceof Error; hop += 1) {
    if (current instanceof DuplicateRoutingFieldError) return true;
    current = current.cause;
  }
  return false;
}

/**
 * Bounded walk for the error code, matching the depth the desktop proxy's
 * `readErrorCode` uses so the two ends of one decision cannot disagree.
 *
 * Reading only `error.cause` was not enough for the headline case: undici
 * reports a connect failure against a host with several A records as an
 * `AggregateError` whose per-address errors carry the code, so the most common
 * real `ECONNREFUSED` was classified `ambiguous`. That direction is safe but it
 * silently withholds the recovery this change exists to provide.
 */
function readGatewayErrorCode(
  error: unknown,
  // Shared across BOTH hop kinds. An `errors[0]` hop must consume the same
  // budget as a `cause` hop — recursing with a fresh budget would make the
  // advertised bound meaningless (arbitrarily deep nesting would still
  // resolve). `seen` is shared for the same reason and additionally stops a
  // self-referential chain from recursing until the stack overflows.
  budget = 4,
  seen = new WeakSet<object>(),
): string | undefined {
  let current: unknown = error;
  let remaining = budget;
  while (remaining > 0) {
    if (!current || typeof current !== 'object') return undefined;
    if (seen.has(current)) return undefined;
    seen.add(current);
    remaining -= 1;
    // `Reflect.get` rather than a spread: `cause` from `new Error(msg, {cause})`
    // is non-enumerable, so spreading would silently end the walk at depth 1.
    const code: unknown = Reflect.get(current, 'code');
    if (typeof code === 'string') return code;
    // Multi-address connect failures nest the real codes one level down.
    const nestedErrors: unknown = Reflect.get(current, 'errors');
    if (Array.isArray(nestedErrors) && nestedErrors.length > 0) {
      const nested = readGatewayErrorCode(nestedErrors[0], remaining, seen);
      if (nested) return nested;
    }
    current = Reflect.get(current, 'cause');
  }
  return undefined;
}

/**
 * Build a proxy-synthesized failure body in the SAME marked shape the desktop
 * proxy's `writeProxyError` emits.
 *
 * The delivery header stops the desktop proxy from replaying the request, but
 * the proxy relays this body to Codex verbatim, so the body has to carry
 * provenance too or the protection stops at that one layer:
 *
 *  - Without `canopy_proxy`, `parseCanopyProxyError` returns null, no notice
 *    renders, and the user reads raw JSON — the exact failure CAN-2413 removes.
 *  - Without a `code`, the classifier falls back to `unexpected status 502` and
 *    returns `provider_temporarily_unavailable`, which
 *    `transient-error-retry-service` AUTO-RETRIES — replaying the billed turn at
 *    the turn level that the proxy just refused to replay.
 *
 * So the code is chosen by delivery state: `upstream_unavailable` is transient
 * and stays eligible for turn-level recovery (nothing was sent), while
 * `proxy_internal_error` is SUPPRESS in the classifier, which refuses the
 * auto-retry and shows the report-the-id notice instead.
 *
 * Field order is load-bearing for the same reason it is in `writeProxyError`:
 * Codex embeds this inside `unexpected status <code>: <body>` and truncates it,
 * so the marker, the code, and the id the user is asked to report go first.
 */
/**
 * Codes only this hop emits. They stay out of the shared closed set because
 * every client renders a code-specific notice; clients that do not know one
 * render the generic `proxy_internal_error` notice and never auto-retry it,
 * while the body's `message` still reaches diagnostics.
 */
type HostedProxyErrorCode =
  | CanopyProxyErrorCode
  | 'strict_tool_schema_route_unsupported';

function proxyFailureBody(options: {
  code: HostedProxyErrorCode;
  message: string;
  correlationId: string;
  reason?: AiCreditsNoBillingSourceReason;
}): string {
  return JSON.stringify({
    error: {
      canopy_proxy: AI_CREDITS_PROXY_ERROR_MARKER,
      code: options.code,
      correlation_id: options.correlationId,
      ...(options.reason ? { reason: options.reason } : {}),
      message: options.message,
    },
  });
}

/**
 * Refusal copy for a guest reaching a model outside the cheap allowlist.
 *
 * Built once at module load, which is correct because `GUEST_ALLOWED_MODELS` is
 * a static compile-time constant. If that table ever becomes runtime
 * configurable this must become a function call at refusal time.
 */
const GUEST_MODEL_NOT_ALLOWED_MESSAGE = `Guest access is limited to ${formatGuestAllowedModelLabels()}. Sign in to use other models.`;

/**
 * Build the hosted, MARKED 403 returned when a guest names a model outside the
 * cheap allowlist (CAN-3026).
 *
 * Marked, not a plain `{ error, code }` body like the `model_policy_blocked`
 * 403 beside it, because the two failures have different recovery stories. An
 * org-policy refusal already has a desktop-side pre-turn gate
 * (`isModelBlockedByStoredPolicy` in `agents/session-manager.ts`) that tears
 * the session down before a turn is ever dispatched, so its hosted body is a
 * backstop almost nobody sees. The guest allowlist has no such pre-turn gate:
 * the picker row gate deliberately skips `model === currentModel`, and nothing
 * repairs a model a guest persisted before this shipped. That user's FIRST
 * signal is this response — and an unmarked body is invisible to
 * `parseCanopyProxyError`, so it would surface as a raw upstream 403 from the
 * Claude SDK / Codex app-server with no route to the sign-in gate CAN-3026
 * built. Marking it is what turns the gate into a gate instead of a dead end.
 */
export function guestModelNotAllowedResponse(correlationId?: string): Response {
  // The forward path already minted a correlation id for this request; reuse it
  // so the header and the body's `correlation_id` cannot disagree. Standalone
  // callers fall back to the same derivation the sibling helpers use.
  const requestId = correlationId ?? getRequestId() ?? crypto.randomUUID();
  return withCorrelation(
    new Response(
      proxyFailureBody({
        code: 'guest_model_not_allowed',
        correlationId: requestId,
        message: GUEST_MODEL_NOT_ALLOWED_MESSAGE,
      }),
      {
        status: 403,
        headers: { 'content-type': 'application/json' },
      },
    ),
    requestId,
  );
}

/**
 * Build the hosted, marked refusal returned when a request's work owner cannot
 * be verified (CAN-3462): 403 `work_owner_not_member` when the owner is an
 * organization the principal is not in, 400 `invalid_request` when the claim
 * is malformed. Marked so the desktop banner can name it.
 */
export function workOwnerRefusedResponse(
  refusal: WorkOwnerRefusal,
  correlationId?: string,
): Response {
  const requestId = correlationId ?? getRequestId() ?? crypto.randomUUID();
  return withCorrelation(
    new Response(
      proxyFailureBody({
        code: refusal.code,
        correlationId: requestId,
        message: refusal.message,
      }),
      {
        status: workOwnerRefusalStatus(refusal.code),
        headers: { 'content-type': 'application/json' },
      },
    ),
    requestId,
  );
}

/** Build the hosted, marked 402 returned when no spendable ledger is found. */
export function noBillingSourceResponse(options?: {
  reason?: AiCreditsNoBillingSourceReason;
}): Response {
  const requestId = getRequestId() ?? crypto.randomUUID();
  return withCorrelation(
    new Response(
      proxyFailureBody({
        code: 'no_billing_source',
        correlationId: requestId,
        reason: options?.reason,
        message: AI_CREDITS_NO_BILLING_SOURCE_MESSAGE,
      }),
      {
        status: 402,
        headers: { 'content-type': 'application/json' },
      },
    ),
    requestId,
  );
}

/** Build the marked 402 returned when a cowork token reaches its hard ceiling. */
export function sessionBudgetExhaustedResponse(): Response {
  const requestId = getRequestId() ?? crypto.randomUUID();
  return withCorrelation(
    new Response(
      proxyFailureBody({
        code: 'session_budget_exhausted',
        correlationId: requestId,
        message: AI_CREDITS_SESSION_BUDGET_EXHAUSTED_MESSAGE,
      }),
      {
        status: 402,
        headers: { 'content-type': 'application/json' },
      },
    ),
    requestId,
  );
}

/** Build the marked 404 returned when a catch-all route path is not allowed. */
export function proxyPathNotFoundResponse(): Response {
  const requestId = getRequestId() ?? crypto.randomUUID();
  return withCorrelation(
    new Response(
      proxyFailureBody({
        code: 'invalid_request',
        correlationId: requestId,
        message: 'The requested LLM proxy path is not available.',
      }),
      {
        status: 404,
        headers: { 'content-type': 'application/json' },
      },
    ),
    requestId,
  );
}

const STRICT_TOOL_SCHEMA_ROUTE_UNSUPPORTED_MESSAGE =
  'This model works only with the Codex harness. Start a new chat with Codex to use it.';

/**
 * Build the marked 400 returned when a model flagged `strictToolSchemas` is
 * requested on a wire API whose tool schemas this proxy does not rewrite. The
 * gateway would reject the request anyway, so it is never sent.
 */
export function strictToolSchemaRouteUnsupportedResponse(
  correlationId?: string,
): Response {
  const requestId = correlationId ?? getRequestId() ?? crypto.randomUUID();
  return withCorrelation(
    new Response(
      proxyFailureBody({
        code: 'strict_tool_schema_route_unsupported',
        correlationId: requestId,
        message: STRICT_TOOL_SCHEMA_ROUTE_UNSUPPORTED_MESSAGE,
      }),
      {
        status: 400,
        headers: { 'content-type': 'application/json' },
      },
    ),
    requestId,
  );
}

/** Build the marked 413 returned when a request body cannot be buffered. */
function bufferedRequestTooLargeResponse(requestId: string): Response {
  return withCorrelation(
    new Response(
      proxyFailureBody({
        code: 'invalid_request',
        correlationId: requestId,
        message: 'The request is too large to send to this model.',
      }),
      {
        status: 413,
        headers: { 'content-type': 'application/json' },
      },
    ),
    requestId,
  );
}

interface BufferedRequest {
  body: ReadableStream<Uint8Array> | null;
  strictTools: StrictToolSchemaIndex | null;
}

/** The request body rewrites a buffered request needs. */
interface BufferedRequestRewrites {
  /** Responses only: a strict model's tool schemas move into strict form. */
  strictTools: boolean;
  /** Responses only: a gateway-translated model's history order is repaired. */
  historyOrder: boolean;
  /** A Gemini model's tool schemas move into the subset Gemini accepts. */
  gemini: boolean;
}

/**
 * Buffer a request that this proxy rewrites before forwarding. On the
 * Responses route a strict model's tool schemas move into strict form, a
 * Gemini model's tool schemas move into the subset its function declarations
 * accept, and a gateway-translated model's history is put back into response
 * output order. On the Anthropic Messages route a Gemini model's tool
 * `input_schema`s are converted the same way. An unchanged body is forwarded
 * byte for byte. The prefix-scanned body still runs through the duplicate
 * routing field guard, so the authorized model cannot change.
 */
async function prepareBufferedRequest(
  request: Request,
  wireApi: GatewayWireApi,
  bodyScanMode: 'prefix' | 'full',
  requestId: string,
  modelId: string | undefined,
  rewrites: BufferedRequestRewrites,
): Promise<
  { ok: true; request: BufferedRequest } | { ok: false; response: Response }
> {
  let text: string;
  try {
    text = await readBodyText(
      bodyScanMode === 'prefix'
        ? guardRoutingFields(request.body)
        : request.body,
      MAX_PROXY_REQUEST_BODY_BYTES,
    );
  } catch (error) {
    if (error instanceof RequestBodyTooLargeError) {
      return {
        ok: false,
        response: bufferedRequestTooLargeResponse(requestId),
      };
    }
    if (isDuplicateRoutingFieldError(error)) {
      return {
        ok: false,
        response: withCorrelation(
          Response.json(
            { error: 'Duplicate LLM routing field' },
            { status: 400 },
          ),
          requestId,
        ),
      };
    }
    throw error;
  }
  let payload: unknown;
  try {
    payload = JSON.parse(text);
  } catch {
    payload = undefined;
  }
  if (!isRecord(payload)) {
    return {
      ok: false,
      response: withCorrelation(
        Response.json(
          { error: 'LLM proxy requests must be JSON with stream: true.' },
          { status: 400 },
        ),
        requestId,
      ),
    };
  }
  const reorderedItems = rewrites.historyOrder
    ? canonicalizeResponsesRequestHistory(payload)
    : 0;
  if (reorderedItems > 0) {
    logger.info('responses_history_reordered', {
      requestId,
      model: modelId,
      reorderedItems,
    });
  }
  const strictTools = rewrites.strictTools
    ? rewriteResponsesRequestTools(payload, (report) => {
        logger.warn('strict_tool_schema_lossy', {
          requestId,
          model: modelId,
          ...report,
        });
      })
    : null;
  const rewriteGeminiTools =
    wireApi === 'responses'
      ? rewriteGeminiResponsesRequestTools
      : rewriteGeminiMessagesRequestTools;
  const geminiSchemas = rewrites.gemini
    ? rewriteGeminiTools(payload, (report) => {
        logger.warn('gemini_tool_schema_lossy', {
          requestId,
          model: modelId,
          ...report,
        });
      })
    : 0;
  return {
    ok: true,
    request: {
      body: new Response(
        strictTools !== null || reorderedItems > 0 || geminiSchemas > 0
          ? stringifyJson(payload)
          : text,
      ).body,
      strictTools,
    },
  };
}

function strictResponsesTransform(
  headers: Headers,
  tools: StrictToolSchemaIndex,
): TransformStream<Uint8Array, Uint8Array> | null {
  // A still-encoded body cannot be read as text; pass it through untouched.
  if (tools.size === 0 || headers.has('content-encoding')) return null;
  const contentType = headers.get('content-type')?.toLowerCase() ?? '';
  if (contentType.includes('text/event-stream')) {
    return createStrictResponsesSseTransform(tools);
  }
  if (contentType.includes('application/json')) {
    return createStrictResponsesJsonTransform(tools);
  }
  return null;
}

// Deliberately independent of the concurrency guard's jittered backoff: the
// desktop Codex proxy honors Retry-After on this (non-guard) 503.
const SESSION_RECEIPT_RETRY_AFTER_SECONDS = 1;

/** Receipt persistence is mandatory admission state for cowork generation. */
function sessionReceiptUnavailableResponse(requestId: string): Response {
  return withCorrelation(
    new Response(
      proxyFailureBody({
        code: 'proxy_internal_error',
        correlationId: requestId,
        message: 'AI Credits billing is temporarily unavailable.',
      }),
      {
        status: 503,
        headers: {
          'content-type': 'application/json',
          'Retry-After': String(SESSION_RECEIPT_RETRY_AFTER_SECONDS),
        },
      },
    ),
    requestId,
  );
}

function headersTimeoutResponse(
  requestId: string,
  bodyAdmitted: boolean,
): Response {
  return withCorrelation(
    new Response(
      proxyFailureBody({
        code: bodyAdmitted ? 'proxy_internal_error' : 'upstream_unavailable',
        message:
          'AI Credits gateway did not send response headers before the deadline. [canopy:gateway_headers_timeout]',
        correlationId: requestId,
      }),
      {
        status: 502,
        headers: {
          'content-type': 'application/json',
          'cache-control': 'no-store',
          [AI_CREDITS_GATEWAY_DELIVERY.header]: bodyAdmitted
            ? AI_CREDITS_GATEWAY_DELIVERY.ambiguous
            : AI_CREDITS_GATEWAY_DELIVERY.notSent,
        },
      },
    ),
    requestId,
  );
}

function withCorrelation(response: Response, requestId: string): Response {
  const headers = new Headers(response.headers);
  headers.set(AI_CREDITS_CORRELATION_HEADER, requestId);
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}

interface InFlightPolicy {
  key: string;
  limit: number;
  /** Which limit applied. Logged in place of `key`, which can carry a token hash. */
  scope: 'cowork-session' | 'guest' | 'user';
}

/**
 * Cowork keys get an isolated high backstop per token. Guests serialize by
 * user. Signed-in users share the configurable per-user limit.
 */
function inFlightPolicy(source: BilledSource): InFlightPolicy {
  if (source.session) {
    return {
      key: `cowork-token:${source.session.tokenHash}`,
      limit: getSessionConcurrencyLimit(),
      scope: 'cowork-session',
    };
  }
  if (source.isGuest) {
    return { key: `canopy:${source.userId}`, limit: 1, scope: 'guest' };
  }
  return {
    key: `canopy:${source.userId}`,
    limit: getUserConcurrencyLimit(),
    scope: 'user',
  };
}

/** USAGE ledger `reason` marker for a Canopy-billed proxy debit. */
const CANOPY_PROXY_USAGE_REASON = 'llm_proxy_usage';

/**
 * Attribution a routed desktop session attached to the proxy request, persisted
 * on the USAGE ledger row. Display names are optional. The work-owner claim is
 * explicitly null when absent or malformed so old/non-desktop callers remain
 * observable without the claim affecting billing or policy.
 */
export interface ProxyAttribution {
  workspaceName?: string;
  worktreeName?: string;
  organizationProjectId?: string;
  claimedWorkOwner: string | null;
  /** The cloud workflow run step a pipeline route names (CP-68). */
  pipelineRun?: PipelineRunAttribution;
}

/** The run, job, step and attempt a cloud workflow run's route was issued for. */
interface PipelineRunAttribution {
  operationId: string;
  jobId: string;
  stepId: string;
  attempt: number;
}

const PIPELINE_ROUTE_ID = /^route_[A-Za-z0-9_-]{8,128}$/;

/**
 * The step a cloud workflow run's request names by its route (CP-68), when
 * the request's AI Credits session is the run's own and holds the route.
 * Never fails the request: an unknown route, or a lookup that fails, only
 * leaves the usage without step attribution.
 */
async function readPipelineRunAttribution(
  request: Request,
  source: BilledSource,
): Promise<PipelineRunAttribution | undefined> {
  const routeId = request.headers.get(AI_CREDITS_PIPELINE_ROUTE_HEADER);
  const sessionId = source.session?.coreSessionId ?? null;
  if (
    routeId === null ||
    !PIPELINE_ROUTE_ID.test(routeId) ||
    cloudRunOfAiCreditsSession(sessionId) === null ||
    sessionId === null
  )
    return undefined;
  try {
    const { PRISMA_CLOUD_RUN_MODEL_ROUTE_STORE } =
      await import('@/lib/web-core/cloud-run-model-routes');
    return (
      (await PRISMA_CLOUD_RUN_MODEL_ROUTE_STORE.attribution(
        sessionId,
        routeId,
      )) ?? undefined
    );
  } catch {
    return undefined;
  }
}

/** Gateway reporting tags for a cloud workflow run step's usage. */
function pipelineRunTags(run: PipelineRunAttribution | undefined): string[] {
  if (run === undefined) return [];
  return [
    `pipeline-job:${encodeURIComponent(run.jobId)}`,
    `pipeline-step:${encodeURIComponent(run.stepId)}`,
    `pipeline-attempt:${run.attempt}`,
  ];
}

/** Ledger metadata for a cloud workflow run step's usage. */
function pipelineRunMetadata(
  attribution: ProxyAttribution,
): Prisma.InputJsonObject {
  const run = attribution.pipelineRun;
  return run === undefined
    ? {}
    : {
        pipelineRun: {
          operationId: run.operationId,
          jobId: run.jobId,
          stepId: run.stepId,
          attempt: run.attempt,
        },
      };
}

/**
 * Decode + sanitize one attribution header value: percent-decoded (the desktop
 * `encodeURIComponent`-encodes it to stay ASCII-safe), control characters and
 * runs of whitespace collapsed, and capped to a sane length. Returns undefined
 * for an absent/empty value so it is simply omitted from the ledger metadata.
 */
function sanitizeAttribution(raw: string | null): string | undefined {
  if (!raw) {
    return undefined;
  }
  let decoded: string;
  try {
    decoded = decodeURIComponent(raw);
  } catch {
    decoded = raw;
  }
  const cleaned = decoded
    // Collapse control chars (incl. the encoded newlines/tabs) so the label stays
    // display-safe, then collapse the remaining whitespace runs.
    .replace(/[\x00-\x1f\x7f]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  return cleaned === '' ? undefined : cleaned.slice(0, 80);
}

/** Read the workspace/worktree attribution a routed desktop session attached. */
function readProxyAttribution(request: Request): ProxyAttribution {
  const workspaceName = sanitizeAttribution(
    request.headers.get(AI_CREDITS_ATTRIBUTION_WORKSPACE_HEADER),
  );
  const worktreeName = sanitizeAttribution(
    request.headers.get(AI_CREDITS_ATTRIBUTION_WORKTREE_HEADER),
  );
  const organizationProjectId = sanitizeAttribution(
    request.headers.get(AI_CREDITS_ORG_PROJECT_HEADER),
  );
  const workOwnerContext = parseWorkspaceContext(
    request.headers.get(AI_CREDITS_WORK_OWNER_HEADER) ?? '',
  );
  return {
    ...(workspaceName ? { workspaceName } : {}),
    ...(worktreeName ? { worktreeName } : {}),
    ...(organizationProjectId ? { organizationProjectId } : {}),
    claimedWorkOwner:
      workOwnerContext === null
        ? null
        : serializeWorkspaceContext(workOwnerContext),
  };
}

/**
 * Default Vercel AI Gateway base. The per-wire-API path the binary appends is
 * preserved by the route ([...path]) and concatenated onto this base. Override
 * with AI_GATEWAY_BASE_URL for local/staging gateways.
 */

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function normalizeUpstreamPath(
  wireApi: GatewayWireApi,
  pathSegments: readonly string[],
): readonly string[] {
  // The desktop Codex adapter captures `['responses']`; agentic-core's adapter
  // includes the provider-relative version as `['v1', 'responses']`. The
  // gateway base already owns `/v1`, so normalize only the Responses wire API
  // before composing the URL. Anthropic keeps its established path behavior.
  return wireApi === 'responses' && pathSegments[0] === 'v1'
    ? pathSegments.slice(1)
    : pathSegments;
}

function buildUpstreamUrl(
  wireApi: GatewayWireApi,
  pathSegments: string[],
  search: string,
): string {
  const base = gatewayBaseUrl();
  const normalizedPathSegments = normalizeUpstreamPath(wireApi, pathSegments);
  const basePathSegments = new URL(`${base}/`).pathname
    .split('/')
    .filter(Boolean);
  const baseVersion = basePathSegments.at(-1);
  const suffixSegments =
    baseVersion && normalizedPathSegments[0] === baseVersion
      ? normalizedPathSegments.slice(1)
      : normalizedPathSegments;
  const suffix = suffixSegments.map(encodeURIComponent).join('/');
  return suffix ? `${base}/${suffix}${search}` : `${base}${search}`;
}

function isUnbilledCountTokensPath(pathSegments: readonly string[]): boolean {
  return (
    pathSegments.length >= 2 &&
    pathSegments.at(-2) === 'messages' &&
    pathSegments.at(-1) === 'count_tokens'
  );
}

function requireGatewayApiKey(): string {
  const key = process.env.AI_GATEWAY_API_KEY?.trim();
  if (!key) {
    throw new Error('AI_GATEWAY_API_KEY is not set');
  }
  return key;
}

export interface ProxyToGatewayOptions {
  request: Request;
  wireApi: GatewayWireApi;
  /** Path segments captured by the route's [...path], e.g. ['v1','messages']. */
  pathSegments: string[];
  /** Resolved billing source pinned for the whole request (attribution + debit). */
  source: BilledSource;
  /** Optional attribution tags forwarded to the gateway. */
  attributionTags?: string[];
  /**
   * Flipped immediately before the upstream `fetch` so a throw escaping to
   * `runCorrelatedProxyRoute` can be classified as never-sent vs ambiguous
   * rather than guessed.
   *
   * REQUIRED, and it must stay required. `runCorrelatedProxyRoute` owns the
   * marker and seeds it `{ transmitted: false }`, so a caller that dropped it
   * would leave it false forever — and a throw from `tee()` or header
   * construction, AFTER the request reached the gateway, would then be reported
   * as `not-sent`. The desktop proxy replays that on status and the turn-level
   * service auto-retries on top: fail-OPEN into the double charge this whole
   * design exists to prevent.
   *
   * The boundary cannot tell "never reached `proxyToGateway`" (safe) from
   * "reached it with the marker dropped" (unsafe), so this cannot be made safe
   * by documentation — only by the type.
   */
  deliveryMarker: GatewayDeliveryMarker;
}

/**
 * Forwarding headers we strip before relaying the client request to the
 * gateway (hop-by-hop + Canopy auth that must not leak upstream).
 */
export const STRIPPED_REQUEST_HEADERS = new Set([
  // Connection-management / hop-by-hop headers must not be relayed to the
  // upstream gateway (a leaked `transfer-encoding` in particular can trigger
  // upstream 400s/spec violations); undici/Next handle some of these, but we
  // strip the full set defensively.
  'host',
  'connection',
  'content-length',
  'transfer-encoding',
  'te',
  'trailer',
  'upgrade',
  'keep-alive',
  'proxy-authorization',
  // Canopy auth headers must never leak upstream; the service key is injected
  // server-side after stripping.
  'authorization',
  'x-api-key',
  'cookie',
  // Canopy workspace/worktree attribution is consumed here for the ledger
  // description; it must never be forwarded to the upstream gateway.
  AI_CREDITS_ATTRIBUTION_WORKSPACE_HEADER,
  AI_CREDITS_ATTRIBUTION_WORKTREE_HEADER,
  AI_CREDITS_ORG_PROJECT_HEADER,
  AI_CREDITS_WORK_OWNER_HEADER,
  // A proxy instruction, answered in the body; see `openai-routing.ts`.
  AI_CREDITS_CODEX_MULTI_AGENT_V2_HEADER,
  // A cloud workflow run's route, consumed here for attribution (CP-68).
  AI_CREDITS_PIPELINE_ROUTE_HEADER,
]);

// Codex marks its private Responses Lite request profile with this header.
// Preserve it explicitly because the accompanying `additional_tools` input item
// is not part of the public OpenResponses schema and must reach the upstream
// OpenAI provider unchanged.
const CODEX_RESPONSES_LITE_HEADER = 'x-openai-internal-codex-responses-lite';

function buildUpstreamHeaders(
  request: Request,
  apiKey: string,
  email: string,
  attributionTags?: string[],
): Headers {
  const headers = new Headers();
  request.headers.forEach((value, key) => {
    if (!STRIPPED_REQUEST_HEADERS.has(key.toLowerCase())) {
      headers.set(key, value);
    }
  });
  const responsesLite = request.headers.get(CODEX_RESPONSES_LITE_HEADER);
  if (responsesLite !== null) {
    headers.set(CODEX_RESPONSES_LITE_HEADER, responsesLite);
  }
  // Service-scoped gateway key. Per-user billing attribution is sent below.
  headers.set('authorization', `Bearer ${apiKey}`);
  // Per-user attribution headers.
  headers.set('ai-reporting-user', email);
  if (attributionTags && attributionTags.length > 0) {
    headers.set('ai-reporting-tags', attributionTags.join(','));
  }
  return headers;
}

async function readStreamingPayload(
  request: Request,
  allowNonStreaming: boolean,
): Promise<
  | {
      ok: true;
      payload: Record<string, unknown>;
      bodyScanMode: 'prefix' | 'full';
    }
  | { ok: false; response: Response }
> {
  try {
    const prefix = await scanBodyPrefix(request);
    if (!prefix)
      logger.warn('llm_proxy_body_prefix_miss', { requestId: getRequestId() });
    const payload = prefix ?? (await request.clone().json());
    if (
      isRecord(payload) &&
      (allowNonStreaming || payload['stream'] === true)
    ) {
      return { ok: true, payload, bodyScanMode: prefix ? 'prefix' : 'full' };
    }
  } catch (error) {
    return {
      ok: false,
      response: Response.json(
        {
          error:
            error instanceof DuplicateRoutingFieldError
              ? error.message
              : 'LLM proxy requests must be JSON with stream: true.',
        },
        { status: 400 },
      ),
    };
  }
  return {
    ok: false,
    response: Response.json(
      { error: 'LLM proxy requests must set stream: true.' },
      { status: 400 },
    ),
  };
}

/**
 * Take one in-flight slot, or return the guard rejection. A rejection leaves
 * the count untouched, so its caller must not release a slot for it.
 */
function acquireInFlightGatewaySlot(
  policy: InFlightPolicy,
  context: {
    requestId: string;
    userId: BilledSource['userId'];
    wireApi: GatewayWireApi;
    /** Null for a cowork session with no bound core session; absent otherwise. */
    coreSessionId?: string | null;
  },
): Response | null {
  const inFlight = inFlightGatewayRequestsByKey.get(policy.key) ?? 0;
  if (inFlight >= policy.limit) {
    // Transient per-account concurrency collision — NOT a usage limit. Reject
    // with the shared guard status (503, never 429) plus Retry-After so the
    // harness SDK backs off and retries for a slot, and so the desktop on-quota
    // fallback never misclassifies this as a provider usage limit (CAN-838).
    // See AI_CREDITS_CONCURRENCY_GUARD for the full rationale.
    //
    // Retry-After is a random integer in the guard's inclusive range, so
    // clients that collided together do not all retry on the same second.
    const retryAfterSeconds =
      AI_CREDITS_CONCURRENCY_GUARD.retryAfterMinSeconds +
      Math.floor(
        Math.random() *
          (AI_CREDITS_CONCURRENCY_GUARD.retryAfterMaxSeconds -
            AI_CREDITS_CONCURRENCY_GUARD.retryAfterMinSeconds +
            1),
      );
    // A deliberate throttle, not a server failure: tell the route wrapper so
    // its terminal line is `request_rejected` (warn), not `request_failed`.
    markRequestRejected(AI_CREDITS_CONCURRENCY_GUARD.bodyCode);
    // `policy.key` is deliberately absent: for a cowork session it carries the
    // token hash, which no llm-proxy log line emits.
    logger.warn('ai_credits_concurrency_guard_rejected', {
      requestId: context.requestId,
      userId: context.userId,
      coreSessionId: context.coreSessionId,
      guardScope: policy.scope,
      wireApi: context.wireApi,
      inFlight,
      limit: policy.limit,
      retryAfterSeconds,
    });
    return Response.json(
      {
        error: 'Too many AI Credits requests are in progress for this account',
        code: AI_CREDITS_CONCURRENCY_GUARD.bodyCode,
      },
      {
        status: AI_CREDITS_CONCURRENCY_GUARD.httpStatus,
        headers: {
          'Retry-After': String(retryAfterSeconds),
          [AI_CREDITS_CONCURRENCY_GUARD.markerHeader]:
            AI_CREDITS_CONCURRENCY_GUARD.markerValue,
        },
      },
    );
  }
  inFlightGatewayRequestsByKey.set(policy.key, inFlight + 1);
  return null;
}

function releaseInFlightGatewaySlot(key: string): void {
  const inFlight = inFlightGatewayRequestsByKey.get(key) ?? 0;
  if (inFlight <= 1) {
    inFlightGatewayRequestsByKey.delete(key);
  } else {
    inFlightGatewayRequestsByKey.set(key, inFlight - 1);
  }
}

/**
 * Parse SSE bytes incrementally and feed each `data:` JSON payload into the
 * cost extractor. Designed to run on a teed copy of the response body so the
 * client passthrough is never blocked.
 */
async function captureCostFromStream(
  stream: ReadableStream<Uint8Array>,
  extractor: GatewayCostExtractor,
  onGeneration?: (generationId: string) => Promise<void>,
): Promise<void> {
  const reader = stream.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  let recordedGeneration: string | undefined;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      let newlineIndex: number;
      while ((newlineIndex = buffer.indexOf('\n')) !== -1) {
        const line = buffer.slice(0, newlineIndex).trimEnd();
        buffer = buffer.slice(newlineIndex + 1);
        if (!line.startsWith('data:')) continue;
        const payload = line.slice('data:'.length).trim();
        if (!payload || payload === '[DONE]') continue;
        try {
          extractor.observe(JSON.parse(payload));
        } catch {
          // Non-JSON SSE data lines are expected for some events; ignore.
          continue;
        }
        const generationId = extractor.result.gatewayGenerationId;
        if (
          generationId &&
          generationId !== recordedGeneration &&
          onGeneration
        ) {
          try {
            await onGeneration(generationId);
            recordedGeneration = generationId;
          } catch (error) {
            logger.error('Failed to persist gateway generation identity', {
              generationId,
              error,
            });
          }
        }
      }
    }
  } finally {
    reader.releaseLock();
  }
}

/**
 * Debit a Canopy-billed turn: personal wallet first (FIFO), then spill any
 * uncovered remainder onto the verified work-owner org pool (CAN-3463).
 * Distinct `usageRequestId` idempotency keys per ledger (the column is globally
 * unique). Every debit goes through `debitAndMaybeAutoTopUp`, so the auto-top-up
 * trigger fires for each ledger actually debited as that debit lands, rather
 * than being re-derived at this call site (CAN-1838).
 * When there is no org fallback this is the pre-T12 single personal-wallet debit
 * (bare `usageRequestId`), preserving that path's idempotency byte-for-byte.
 */
async function debitCanopyWithFallback(
  source: BilledSource,
  cost: ExtractedGatewayCost,
  wireApi: GatewayWireApi,
  usageRequestId: string,
  attribution: ProxyAttribution,
  replayable = false,
): Promise<Awaited<ReturnType<typeof debitWithOrgFallback>> | null> {
  if (cost.gatewayCostUsd === undefined) {
    return null;
  }
  const { amountCredits, metadata } = capturedDebitDetails(
    cost,
    wireApi,
    attribution,
    source,
  );
  return debitWithOrgFallback({
    owner: { userId: source.userId },
    fundingOrganizationId: source.fundingOrganizationId,
    actorUserId: source.userId,
    amountCredits,
    reason: CANOPY_PROXY_USAGE_REASON,
    usageRequestId,
    metadata,
    replayable,
  });
}

export function capturedDebitDetails(
  cost: ExtractedGatewayCost,
  wireApi: GatewayWireApi,
  attribution: ProxyAttribution,
  source: BilledSource,
): { amountCredits: Prisma.Decimal; metadata: Prisma.InputJsonObject } {
  if (cost.gatewayCostUsd === undefined) {
    throw new Error('Cannot capture a debit without an authoritative cost');
  }
  const gatewayCostUsd = cost.gatewayCostUsd;
  return {
    amountCredits: new Prisma.Decimal(
      creditsFromUsd(gatewayCostUsd),
    ).toDecimalPlaces(6),
    metadata: {
      gatewayCostUsd,
      ...(cost.gatewayGenerationId
        ? { gatewayGenerationId: cost.gatewayGenerationId }
        : {}),
      usdPerCredit: AI_CREDIT_USD_PER_CREDIT,
      wireApi,
      attributionUserId: source.userId,
      // The Core session a Cowork harness turn ran in, so a cloud task's
      // cost can read it (CAN-6180).
      ...(source.session?.coreSessionId
        ? { coreAgentSessionId: source.session.coreSessionId }
        : {}),
      ...(cost.inputTokens !== undefined
        ? { inputTokens: cost.inputTokens }
        : {}),
      ...(cost.outputTokens !== undefined
        ? { outputTokens: cost.outputTokens }
        : {}),
      ...(cost.cacheReadInputTokens !== undefined
        ? { cacheReadInputTokens: cost.cacheReadInputTokens }
        : {}),
      ...(cost.cacheCreationInputTokens !== undefined
        ? { cacheCreationInputTokens: cost.cacheCreationInputTokens }
        : {}),
      ...(cost.modelVersion ? { modelVersion: cost.modelVersion } : {}),
      ...(attribution.workspaceName
        ? { workspaceName: attribution.workspaceName }
        : {}),
      ...(attribution.worktreeName
        ? { worktreeName: attribution.worktreeName }
        : {}),
      ...(attribution.organizationProjectId
        ? { organizationProjectId: attribution.organizationProjectId }
        : {}),
      claimedWorkOwner: attribution.claimedWorkOwner,
      ...pipelineRunMetadata(attribution),
      ...fundingAuditMetadata(source),
    },
  };
}

interface ConservativeModelRate {
  match: string;
  inputUsdPerMillion: number;
  outputUsdPerMillion: number;
  cacheReadUsdPerMillion: number;
  cacheCreationUsdPerMillion: number;
}

/**
 * Ceiling-only fallback rates. These intentionally sit at the expensive end of
 * the supported model families; estimates never become ledger debits.
 */
const CONSERVATIVE_MODEL_RATES: readonly ConservativeModelRate[] = [
  {
    match: 'claude-opus',
    inputUsdPerMillion: 15,
    outputUsdPerMillion: 75,
    cacheReadUsdPerMillion: 15,
    cacheCreationUsdPerMillion: 18.75,
  },
  {
    match: 'claude-sonnet',
    inputUsdPerMillion: 6,
    outputUsdPerMillion: 30,
    cacheReadUsdPerMillion: 6,
    cacheCreationUsdPerMillion: 7.5,
  },
  {
    match: 'gpt-5',
    inputUsdPerMillion: 15,
    outputUsdPerMillion: 120,
    cacheReadUsdPerMillion: 15,
    cacheCreationUsdPerMillion: 15,
  },
] as const;

function maxConservativeRate(): ConservativeModelRate {
  return {
    match: 'unknown',
    inputUsdPerMillion: Math.max(
      ...CONSERVATIVE_MODEL_RATES.map((rate) => rate.inputUsdPerMillion),
    ),
    outputUsdPerMillion: Math.max(
      ...CONSERVATIVE_MODEL_RATES.map((rate) => rate.outputUsdPerMillion),
    ),
    cacheReadUsdPerMillion: Math.max(
      ...CONSERVATIVE_MODEL_RATES.map((rate) => rate.cacheReadUsdPerMillion),
    ),
    cacheCreationUsdPerMillion: Math.max(
      ...CONSERVATIVE_MODEL_RATES.map(
        (rate) => rate.cacheCreationUsdPerMillion,
      ),
    ),
  };
}

function estimateMissingCostCredits(
  cost: ExtractedGatewayCost,
  requestedModel: string | undefined,
): Prisma.Decimal {
  const model = (cost.modelVersion ?? requestedModel ?? '').toLowerCase();
  const rate =
    CONSERVATIVE_MODEL_RATES.find((candidate) =>
      model.includes(candidate.match),
    ) ?? maxConservativeRate();
  const cacheRead = cost.cacheReadInputTokens ?? 0;
  const cacheCreation = cost.cacheCreationInputTokens ?? 0;
  const uncachedInput = Math.max(
    0,
    (cost.inputTokens ?? 0) - cacheRead - cacheCreation,
  );
  const estimatedUsd =
    (uncachedInput * rate.inputUsdPerMillion +
      (cost.outputTokens ?? 0) * rate.outputUsdPerMillion +
      cacheRead * rate.cacheReadUsdPerMillion +
      cacheCreation * rate.cacheCreationUsdPerMillion) /
    1_000_000;
  return new Prisma.Decimal(creditsFromUsd(estimatedUsd)).toDecimalPlaces(6);
}

function hasUsableTokenCounts(cost: ExtractedGatewayCost): boolean {
  return [
    cost.inputTokens,
    cost.outputTokens,
    cost.cacheReadInputTokens,
    cost.cacheCreationInputTokens,
  ].some((count) => count !== undefined && Number.isFinite(count) && count > 0);
}

function sessionReservationCredits(): Prisma.Decimal {
  return new Prisma.Decimal(
    getSessionMissingUsageFloorCredits(),
  ).toDecimalPlaces(6);
}

function admissionReceiptMetadata(
  wireApi: GatewayWireApi,
  requestedModel: string | undefined,
  attribution: ProxyAttribution,
  source: BilledSource,
): Prisma.InputJsonObject {
  return {
    wireApi,
    estimateBasis: 'admission-floor',
    attributionUserId: source.userId,
    ...(requestedModel ? { requestedModel } : {}),
    ...(attribution.workspaceName
      ? { workspaceName: attribution.workspaceName }
      : {}),
    ...(attribution.worktreeName
      ? { worktreeName: attribution.worktreeName }
      : {}),
    ...(attribution.organizationProjectId
      ? { organizationProjectId: attribution.organizationProjectId }
      : {}),
    claimedWorkOwner: attribution.claimedWorkOwner,
    ...(source.session?.coreSessionId
      ? { coreAgentSessionId: source.session.coreSessionId }
      : {}),
    ...pipelineRunMetadata(attribution),
    ...fundingAuditMetadata(source),
  };
}

function fundingAuditMetadata(source: BilledSource): Prisma.InputJsonObject {
  const verified =
    source.workOwner?.status === 'verified' ? source.workOwner.owner : null;
  return {
    verifiedWorkOwner:
      verified?.kind === 'organization'
        ? `org:${verified.externalId}`
        : verified?.kind === 'personal'
          ? 'personal'
          : 'missing',
    fundingOrganizationId: source.fundingOrganizationId,
  };
}

async function removePendingDebitReceipt(
  source: BilledSource,
  usageRequestId: string,
  requestId: string,
): Promise<void> {
  try {
    await settlePendingSessionDebit({ usageRequestId });
  } catch (error) {
    logger.error('Failed to remove proxy debit receipt', {
      error,
      requestId,
      usageRequestId,
      coreSessionId: source.session?.coreSessionId,
    });
  }
}

/** Cancel a never-generated receipt and any session reservation atomically. */
async function cancelNeverDeliveredAdmission(
  source: BilledSource,
  credits: Prisma.Decimal | null,
  usageRequestId: string,
  requestId: string,
): Promise<void> {
  if (!credits) return;
  try {
    const cancelled = await cancelSessionAdmission({
      usageRequestId,
      userId: source.userId,
      apiKeyId: source.session?.apiKeyId ?? null,
      coreSessionId: source.session?.coreSessionId ?? null,
      reservedCredits: credits,
    });
    if (!cancelled) {
      logger.error('Proxy admission receipt missing during cancel', {
        requestId,
        usageRequestId,
        coreSessionId: source.session?.coreSessionId,
      });
    }
  } catch (error) {
    // The transaction rolls back both the receipt deletion and reservation
    // decrement. Never attempt either write separately after this failure.
    logger.error('Failed to atomically cancel proxy admission', {
      error,
      requestId,
      usageRequestId,
      coreSessionId: source.session?.coreSessionId,
      reservedCredits: credits.toString(),
    });
    try {
      await markPendingSessionDebitDisposition({
        usageRequestId,
        disposition: PENDING_SESSION_DEBIT_DISPOSITION.cancelNotSent,
        sessionSpendAdjustmentCredits: null,
        failure: error,
      });
    } catch (markError) {
      logger.error(
        'CRITICAL: failed to mark never-sent cowork receipt after cancellation failure',
        {
          error: markError,
          cancellationError: error,
          requestId,
          usageRequestId,
          coreSessionId: source.session?.coreSessionId,
        },
      );
    }
  }
}

/**
 * Deliver-then-debit: charge the captured cost to the resolved billing source
 * after the turn has streamed. Never throws into the request path — billing
 * failures are logged for out-of-band reconciliation so a delivered turn is
 * never bounced and a missing cost is never billed as zero.
 *
 * Canopy routes through `debitAndMaybeAutoTopUp`, i.e. the T10 `debit()`
 * (owner-locked atomic check-and-debit, overdraft-allowed for
 * deliver-then-debit, idempotent on `usageRequestId`) plus the owner's
 * auto-refill trigger, skipping when the gateway cost is missing.
 */
async function debitCapturedCost(
  source: BilledSource,
  cost: ExtractedGatewayCost,
  wireApi: GatewayWireApi,
  usageRequestId: string,
  attribution: ProxyAttribution,
  requestId: string,
  requestedModel: string | undefined,
  reservedCredits: Prisma.Decimal | null,
): Promise<void> {
  if (cost.gatewayCostUsd === undefined) {
    if (source.session) {
      const hasUsage = hasUsableTokenCounts(cost);
      const estimatedCredits = hasUsage
        ? estimateMissingCostCredits(cost, requestedModel)
        : new Prisma.Decimal(
            getSessionMissingUsageFloorCredits(),
          ).toDecimalPlaces(6);
      const sessionSpendCredits = estimatedCredits.minus(
        reservedCredits ?? new Prisma.Decimal(0),
      );
      try {
        if (cost.gatewayGenerationId) {
          await updatePendingSessionDebitReceipt({
            usageRequestId,
            userId: source.userId,
            apiKeyId: source.session.apiKeyId,
            coreSessionId: source.session.coreSessionId,
            amountCredits: estimatedCredits,
            metadata: {
              ...admissionReceiptMetadata(
                wireApi,
                requestedModel,
                attribution,
                source,
              ),
              gatewayCredentialRef: GATEWAY_RECOVERY_CREDENTIAL_REF,
              gatewayGenerationId: cost.gatewayGenerationId,
              estimateBasis: hasUsage ? 'token-rates' : 'missing-usage-floor',
              ...(cost.inputTokens !== undefined
                ? { inputTokens: cost.inputTokens }
                : {}),
              ...(cost.outputTokens !== undefined
                ? { outputTokens: cost.outputTokens }
                : {}),
            },
            unpriced: true,
            sessionSpendCredits,
          });
        } else {
          // Without a generation ID no lookup can ever price this turn, so a
          // retained receipt would only be retried and then written off by the
          // sweep. Remove it now and count the same estimate against the
          // session ceiling, in one transaction.
          await finalizeSessionSpendWithoutDebit({
            usageRequestId,
            userId: source.userId,
            apiKeyId: source.session.apiKeyId,
            coreSessionId: source.session.coreSessionId,
            sessionSpendCredits,
          });
        }
      } catch (error) {
        // Admission was already UNPRICED. Even a failed write cannot make its
        // reservation billable: a captured generation ID can be swept later,
        // and an ID-less admission floor is written off by the sweep. The
        // failed transaction also rolls back the ceiling adjustment, so the
        // session keeps only its reservation and the difference between the
        // estimate and that reservation is never counted.
        logger.error('Failed to persist unpriced session usage', {
          error,
          requestId,
          usageRequestId,
          coreSessionId: source.session.coreSessionId,
        });
      }
      logger.error(
        hasUsage
          ? 'Gateway cost missing after stream; applying session-only conservative estimate'
          : 'Gateway cost and usage missing; applying session-only floor estimate',
        {
          source: 'canopy',
          requestId,
          usageRequestId,
          userId: source.userId,
          apiKeyId: source.session.apiKeyId,
          coreSessionId: source.session.coreSessionId,
          modelVersion: cost.modelVersion ?? requestedModel,
          lastEventType: cost.lastEventType,
          inputTokens: cost.inputTokens,
          outputTokens: cost.outputTokens,
          cacheReadInputTokens: cost.cacheReadInputTokens,
          cacheCreationInputTokens: cost.cacheCreationInputTokens,
          estimatedCredits: estimatedCredits.toString(),
          estimateBasis: hasUsage ? 'token-rates' : 'missing-usage-floor',
        },
      );
      return;
    }
    if (cost.gatewayGenerationId) {
      try {
        await recordPendingSessionGeneration(usageRequestId, {
          ...admissionReceiptMetadata(
            wireApi,
            requestedModel,
            attribution,
            source,
          ),
          gatewayCredentialRef: GATEWAY_RECOVERY_CREDENTIAL_REF,
          gatewayGenerationId: cost.gatewayGenerationId,
        });
      } catch (error) {
        logger.error(
          'Failed to persist gateway generation identity at stream completion',
          {
            error,
            requestId,
            usageRequestId,
            gatewayGenerationId: cost.gatewayGenerationId,
          },
        );
      }
      logger.warn(
        'Gateway cost missing after stream; retaining receipt for generation recovery',
        {
          source: 'canopy',
          requestId,
          usageRequestId,
          userId: source.userId,
          wireApi,
          modelVersion: cost.modelVersion ?? requestedModel,
          lastEventType: cost.lastEventType,
          inputTokens: cost.inputTokens,
          outputTokens: cost.outputTokens,
          cacheReadInputTokens: cost.cacheReadInputTokens,
          cacheCreationInputTokens: cost.cacheCreationInputTokens,
          gatewayGenerationId: cost.gatewayGenerationId,
        },
      );
      return;
    }
    await removePendingDebitReceipt(source, usageRequestId, requestId);
    // Nothing can price this turn later, so the log is its only record.
    logger.error('Gateway cost missing after stream; skipping debit', {
      source: 'canopy',
      userId: source.userId,
      wireApi,
      modelVersion: cost.modelVersion ?? requestedModel,
      lastEventType: cost.lastEventType,
      inputTokens: cost.inputTokens,
      outputTokens: cost.outputTokens,
      cacheReadInputTokens: cost.cacheReadInputTokens,
      cacheCreationInputTokens: cost.cacheCreationInputTokens,
      requestId,
      usageRequestId,
    });
    return;
  }
  const capturedDetails = capturedDebitDetails(
    cost,
    wireApi,
    attribution,
    source,
  );
  try {
    await updatePendingSessionDebitReceipt({
      usageRequestId,
      userId: source.userId,
      apiKeyId: source.session?.apiKeyId ?? null,
      coreSessionId: source.session?.coreSessionId ?? null,
      ...capturedDetails,
      sessionSpendCredits: source.session
        ? capturedDetails.amountCredits.minus(
            reservedCredits ?? new Prisma.Decimal(0),
          )
        : new Prisma.Decimal(0),
    });
  } catch (error) {
    // Do not attempt a ledger write whose durable receipt still carries only
    // the admission floor. The sweep must recover the authoritative cost;
    // charging an unmatched actual here could double-debit on replay.
    logger.error('Failed to update proxy debit receipt', {
      source: 'canopy',
      error,
      requestId,
      usageRequestId,
      coreSessionId: source.session?.coreSessionId,
      amountCredits: capturedDetails.amountCredits.toString(),
    });
    return;
  }
  try {
    await debitCanopyWithFallback(
      source,
      cost,
      wireApi,
      usageRequestId,
      attribution,
      true,
    );
  } catch (error) {
    logger.error('Failed to debit AI credits after delivered turn', {
      source: 'canopy',
      error,
      requestId,
      usageRequestId,
      debitRecoverable: true,
    });
    return;
  }
  await removePendingDebitReceipt(source, usageRequestId, requestId);
}

/**
 * True for the error a client disconnect surfaces as. Deliberately excludes
 * `TimeoutError`, which is an upstream fault and must stay at error level.
 *
 * `AbortError` is safe to match here: by the time cost capture runs, the only
 * signal still able to abort the upstream body is the client's. The proxy's own
 * `upstreamAbort` fires only on pre-delivery refusals, which return before the
 * capture pipeline is armed.
 */
function isClientAbortError(error: unknown): boolean {
  return (
    error instanceof Error &&
    (error.name === 'ResponseAborted' || error.name === 'AbortError')
  );
}

/**
 * Preserve billing when a delivered session stream aborts before its terminal
 * cost event. Authoritative cost can settle immediately. With a generation ID
 * the receipt remains unpriced for recovery; without one it cannot be priced,
 * so it is removed. Either way the reservation keeps constraining session spend.
 * Every billed proxy request has a durable receipt, including legacy keys.
 *
 * A client disconnect is expected and its receipt is reconciled below, so it
 * logs at warn; any other capture failure stays at error.
 */
async function handleCostCaptureFailure(
  source: BilledSource,
  extractor: GatewayCostExtractor,
  wireApi: GatewayWireApi,
  usageRequestId: string,
  attribution: ProxyAttribution,
  requestId: string,
  requestedModel: string | undefined,
  reservedCredits: Prisma.Decimal | null,
  error: unknown,
  clientAborted: boolean,
): Promise<void> {
  // Same message and fields at both levels so existing queries keep working.
  const message = 'Stream cost capture failed; reconciling durable receipt';
  const fields = {
    source: 'canopy',
    error,
    clientAborted,
    requestId,
    usageRequestId,
    coreSessionId: source.session?.coreSessionId,
  };
  if (clientAborted) {
    logger.warn(message, fields);
  } else {
    logger.error(message, fields);
  }
  await debitCapturedCost(
    source,
    extractor.result,
    wireApi,
    usageRequestId,
    attribution,
    requestId,
    requestedModel,
    reservedCredits,
  );
}

/**
 * Forward a streaming LLM request to the Vercel AI Gateway, piping the SSE body
 * straight through to the client while teeing a copy to capture authoritative
 * cost, then deliver-then-debit on stream end.
 */
function gateRequestBody(
  body: ReadableStream<Uint8Array>,
  admission: Promise<boolean>,
): ReadableStream<Uint8Array> {
  const reader = body.getReader();
  return new ReadableStream<Uint8Array>(
    {
      async pull(controller) {
        if (!(await admission)) {
          void reader.cancel().catch(() => {});
          controller.close();
          return;
        }
        const { value, done } = await reader.read();
        if (done) controller.close();
        else controller.enqueue(value);
      },
      cancel(reason) {
        return reader.cancel(reason);
      },
    },
    { highWaterMark: 0 },
  );
}

type UpstreamResult = { response: Response } | { error: unknown };

async function discardUpstream(
  upstream: Promise<UpstreamResult>,
): Promise<void> {
  const result = await upstream;
  if ('response' in result)
    await result.response.body?.cancel().catch(() => {});
}

export function proxyToGateway(
  options: ProxyToGatewayOptions,
): Promise<Response> {
  return measureProxyPreFetch(() => forwardToGateway(options));
}

async function forwardToGateway(
  options: ProxyToGatewayOptions,
): Promise<Response> {
  const { request, wireApi, pathSegments, source, attributionTags } = options;
  const requestId = getRequestId() ?? crypto.randomUUID();
  const unbilledCountTokens = isUnbilledCountTokensPath(pathSegments);

  // Pin the source for the whole request: the attribution email, in-flight guard
  // key, and the idempotency key for a Canopy debit are all derived once here.
  const attributionEmail = source.email;
  const guardPolicy = inFlightPolicy(source);
  // One idempotency key per request; only the Canopy debit branch consumes it.
  const usageRequestId = crypto.randomUUID();
  // Workspace/worktree the routed desktop session came from, for the ledger
  // "AI usage" description. Read once here; only the Canopy debit branch uses it.
  const pipelineRun = await readPipelineRunAttribution(request, source);
  const attribution: ProxyAttribution = {
    ...readProxyAttribution(request),
    ...(pipelineRun !== undefined ? { pipelineRun } : {}),
  };

  const parsed = await readStreamingPayload(request, unbilledCountTokens);
  if (!parsed.ok) return withCorrelation(parsed.response, requestId);
  // Deferred funding sources enforce policy behind the request-body gate
  // below, while fetch establishes its connection. No prompt bytes pass it
  // until both funding and model policy allow the request.
  //
  // `modelId` is deliberately left `undefined` for a body that omits `model` or
  // sends a non-string, and passed through as such: this proxy has no trusted
  // client in front of it, so an unnameable model is REFUSED (403) rather than
  // forwarded whenever the user has an enforcing org. `isModelBlockedForUser`
  // owns that fail-closed rule; a user with no policy is unaffected.
  const modelId =
    typeof parsed.payload.model === 'string' ? parsed.payload.model : undefined;

  // Cloud chats on the owner's AI gateway (CAN-5810) or the person's own
  // provider key (`byok/`) leave before the library lock, funding admission,
  // reservation and debit; only the slot is shared.
  const cloudGateway = await resolveCloudGatewayRoute({
    source,
    wireApi,
    modelId,
    requestId,
  });
  if (cloudGateway.kind === 'refused')
    return withCorrelation(cloudGateway.response, requestId);
  if (cloudGateway.kind === 'owner_refused')
    return workOwnerRefusedResponse(cloudGateway.refusal, requestId);
  if (cloudGateway.kind === 'byog' || cloudGateway.kind === 'provider_key') {
    request.signal.throwIfAborted();
    const slotError = acquireInFlightGatewaySlot(guardPolicy, {
      requestId,
      userId: source.userId,
      wireApi,
      coreSessionId: source.session?.coreSessionId,
    });
    if (slotError) return withCorrelation(slotError, requestId);
    return withCorrelation(
      await forwardToOwnModelUpstream({
        target:
          cloudGateway.kind === 'byog'
            ? { kind: 'gateway', ...cloudGateway.target }
            : { kind: 'provider_key', ...cloudGateway.target },
        request,
        wireApi,
        pathSegments,
        bodyScanMode: parsed.bodyScanMode,
        requestId,
        release: () => releaseInFlightGatewaySlot(guardPolicy.key),
        onTransmit: () => {
          options.deliveryMarker.transmitted = true;
        },
      }),
      requestId,
    );
  }

  // Guest model allowlist (CAN-3026), enforced BEFORE the org policy check
  // below. This gate is pure; `isModelBlockedForUser` is a DB round-trip, and
  // an anonymous principal should not make the proxy hit the database on a
  // request it is going to refuse. A guest who PASSES still goes through org
  // policy unchanged on the very next line.
  //
  // Still ahead of `requireGatewayApiKey()`, `acquireInFlightGatewaySlot`, the
  // session reservation, and the upstream fetch — so a refused turn costs
  // nothing, holds no concurrency slot, and leaves `deliveryMarker.transmitted`
  // false.
  //
  // `modelId` is READ, never rewritten. Normalizing the forwarded id would
  // change what the gateway bills and what lands in receipt metadata. An absent
  // or non-string `model` arrives here as `undefined` and fails closed, same as
  // the org-policy rule directly below.
  //
  // This also covers `count_tokens`, the unbilled path: a guest who cannot run
  // the model gains nothing from counting its tokens but a free
  // model-existence oracle.
  let accessOwnerPromise: Promise<WorkOwnerResolution> | undefined;
  if (
    !source.isGuest &&
    !isGuestAllowedModelId(modelId) &&
    (!source.modelLibraryRequiresPurchase ||
      (await source.modelLibraryRequiresPurchase()))
  ) {
    accessOwnerPromise = source.resolveWorkOwner
      ? source.resolveWorkOwner()
      : Promise.resolve(
          source.workOwner ?? { status: 'missing', reason: 'no-claim' },
        );
    const owner = await accessOwnerPromise;
    if (owner.status === 'refused')
      return workOwnerRefusedResponse(owner, requestId);
    source.workOwner = owner;
    const access = await source.resolveModelLibraryAccess(
      owner.status === 'verified' ? owner.owner : { kind: 'personal' },
    );
    if (access !== 'unlocked')
      return withCorrelation(
        Response.json(
          {
            error: {
              canopy_proxy: AI_CREDITS_PROXY_ERROR_MARKER,
              code: 'model_locked',
              recovery: 'add_credits',
              message: 'This model needs an AI Credit purchase.',
              correlation_id: requestId,
            },
          },
          { status: 403 },
        ),
        requestId,
      );
  }
  if (source.isGuest && !isGuestAllowedModelId(modelId)) {
    return guestModelNotAllowedResponse(requestId);
  }

  if (
    !source.resolveFunding &&
    (await isModelBlockedForUser(
      source.userId,
      modelId,
      source.user
        ? await resolvePolicyOwner(
            source.user,
            source.workOwner?.status === 'verified'
              ? source.workOwner.owner
              : undefined,
          )
        : undefined,
    ))
  ) {
    return withCorrelation(
      Response.json(
        {
          error: 'This model is blocked by your organization policy.',
          code: 'model_policy_blocked',
        },
        { status: 403 },
      ),
      requestId,
    );
  }

  // A model flagged `strictToolSchemas` and every gateway-translated model
  // leave the streaming path below on the Responses route: the body is
  // buffered so its tool schemas and history order can be rewritten. A Gemini
  // model is buffered on the Anthropic Messages route too, so its tool
  // schemas can be rewritten. A strict model on another wire API is refused
  // because the gateway would reject it.
  const strictTools = await isStrictToolSchemaGatewayModel(modelId);
  if (strictTools && wireApi !== 'responses') {
    logger.warn('strict_tool_schema_route_unsupported', {
      requestId,
      wireApi,
      model: modelId,
    });
    return strictToolSchemaRouteUnsupportedResponse(requestId);
  }
  const historyOrder =
    wireApi === 'responses' && isGatewayTranslatedResponsesModel(modelId);
  const gemini = isGeminiGatewayModel(modelId);
  let bufferedRequest: BufferedRequest | undefined;
  if (strictTools || historyOrder || gemini) {
    const prepared = await prepareBufferedRequest(
      request,
      wireApi,
      parsed.bodyScanMode,
      requestId,
      modelId,
      { strictTools, historyOrder, gemini },
    );
    if (!prepared.ok) return prepared.response;
    bufferedRequest = prepared.request;
  }

  request.signal.throwIfAborted();
  const apiKey = requireGatewayApiKey();

  const inFlightError = acquireInFlightGatewaySlot(guardPolicy, {
    requestId,
    userId: source.userId,
    wireApi,
    coreSessionId: source.session?.coreSessionId,
  });
  if (inFlightError) return withCorrelation(inFlightError, requestId);

  let slotReleased = false;
  const releaseSlot = (): void => {
    if (slotReleased) return;
    slotReleased = true;
    releaseInFlightGatewaySlot(guardPolicy.key);
  };
  const admissionCredits = !unbilledCountTokens
    ? sessionReservationCredits()
    : null;
  const reservedCredits = source.session ? admissionCredits : null;
  const upstreamAbort = new AbortController();
  const headersAbort = new AbortController();
  const terminationSignal = AbortSignal.any([
    request.signal,
    headersAbort.signal,
  ]);
  const forwardingSignal = AbortSignal.any([
    terminationSignal,
    upstreamAbort.signal,
  ]);
  const headersTimeout = new DOMException(
    'AI Credits upstream headers deadline exceeded',
    'TimeoutError',
  );
  let headersTimer: ReturnType<typeof setTimeout> | undefined;
  let admissionTimer: ReturnType<typeof setTimeout> | undefined;
  const clearHeadersTimer = (): void => {
    clearTimeout(headersTimer);
    headersTimer = undefined;
  };
  const clearAdmissionTimer = (): void => {
    clearTimeout(admissionTimer);
    admissionTimer = undefined;
  };
  let terminal = false;
  let releaseBody: (allowed: boolean) => void = () => {};
  const needsAdmission = Boolean(
    source.resolveFunding || source.resolveWorkOwner || admissionCredits,
  );
  let bodyAdmitted = !needsAdmission;
  const bodyAdmission = new Promise<boolean>((resolve) => {
    releaseBody = resolve;
  });
  const scannedBody = bufferedRequest
    ? bufferedRequest.body
    : parsed.bodyScanMode === 'prefix'
      ? guardRoutingFields(request.body)
      : request.body;
  const routingEdits = planOpenAiRoutingEdits({
    request,
    wireApi,
    modelId,
    userExternalId: source.user?.externalId,
  });
  const body =
    routingEdits && scannedBody
      ? scannedBody.pipeThrough(
          createOpenAiRoutingBodyEditor(routingEdits, (report) => {
            if (report.skipReason)
              logger.warn('llm_proxy_openai_routing_skipped', {
                requestId,
                model: modelId,
                ...report,
              });
          }),
        )
      : scannedBody;
  const inlineToolObserver =
    wireApi === 'anthropic-messages' && body
      ? observeInlineToolDefinitions(body)
      : null;
  const observedBody = inlineToolObserver?.body ?? body;
  const gatedBody =
    needsAdmission && observedBody
      ? gateRequestBody(observedBody, bodyAdmission)
      : observedBody;
  // Everything between acquiring the slot and the fetch must release it on the
  // way out. `buildUpstreamHeaders` throws a TypeError on an email carrying a
  // non-Latin-1 or CR/LF character, and `buildUpstreamUrl` throws on a
  // misconfigured `AI_GATEWAY_BASE_URL` — either would otherwise hold the
  // per-account slot for the life of the process, permanently 503-ing that user
  // on this replica. That leak predates this change, but its blast radius does
  // not: the proxy now retries the resulting 502 within its budget and the
  // turn-level service retries on top, so every attempt would bounce off a slot
  // that can never be released.
  let upstreamUrl: string;
  let upstreamInit: RequestInit & { duplex?: 'half' };
  try {
    const search = new URL(request.url).search;
    upstreamUrl = buildUpstreamUrl(wireApi, pathSegments, search);

    // `duplex: 'half'` is required by undici when streaming a request body but is
    // missing from the lib DOM RequestInit type; widen the init type instead of
    // casting the value.
    upstreamInit = {
      method: request.method,
      headers: buildUpstreamHeaders(request, apiKey, attributionEmail, [
        ...(attributionTags ?? []),
        ...pipelineRunTags(attribution.pipelineRun),
        ...(source.session?.coreSessionId
          ? [encodeURIComponent(source.session.coreSessionId)]
          : []),
      ]),
      body: gatedBody,
      duplex: 'half',
      // Propagate client cancellation: if the caller disconnects mid-stream,
      // abort upstream generation. The capture branch settles observed partial
      // usage or retains an unpriced receipt if the terminal cost never arrives.
      signal: forwardingSignal,
    };
  } catch (error) {
    releaseSlot();
    releaseBody(false);
    void gatedBody?.cancel().catch(() => {});
    throw error;
  }
  let admissionReserved = false;
  const reserve = async (): Promise<Response | null> => {
    if (!admissionCredits) return null;
    try {
      if (!source.session) {
        await recordProxyAdmissionReceipt({
          usageRequestId,
          userId: source.userId,
          amountCredits: admissionCredits,
          metadata: admissionReceiptMetadata(
            wireApi,
            modelId,
            attribution,
            source,
          ),
          fundingOrganizationId: source.fundingOrganizationId,
        });
        admissionReserved = true;
        return null;
      }
      const reserved =
        source.session.ceilingCredits !== null &&
        (await reserveSessionSpendWithReceipt({
          usageRequestId,
          userId: source.userId,
          apiKeyId: source.session.apiKeyId,
          coreSessionId: source.session.coreSessionId,
          amountCredits: admissionCredits,
          ceilingCredits: new Prisma.Decimal(source.session.ceilingCredits),
          metadata: admissionReceiptMetadata(
            wireApi,
            modelId,
            attribution,
            source,
          ),
          fundingOrganizationId: source.fundingOrganizationId,
        }));
      if (reserved) {
        admissionReserved = true;
        return null;
      }
      upstreamAbort.abort();
      return sessionBudgetExhaustedResponse();
    } catch (error) {
      upstreamAbort.abort();
      logger.error('Failed to persist proxy admission receipt', {
        error,
        requestId,
        usageRequestId,
        coreSessionId: source.session?.coreSessionId,
      });
      return sessionReceiptUnavailableResponse(requestId);
    }
  };
  let cancellation: Promise<void> | undefined;
  const cancelUnsentAdmission = (): Promise<void> | undefined => {
    if (!admissionReserved || bodyAdmitted) return undefined;
    cancellation ??= cancelNeverDeliveredAdmission(
      source,
      admissionCredits,
      usageRequestId,
      requestId,
    );
    return cancellation;
  };
  const admit = async (): Promise<Response | null> => {
    try {
      if (source.resolveFunding || source.resolveWorkOwner) {
        const ownerPromise =
          accessOwnerPromise ??
          (source.resolveWorkOwner
            ? source.resolveWorkOwner()
            : Promise.resolve(
                source.workOwner ?? {
                  status: 'missing' as const,
                  reason: 'no-claim' as const,
                },
              ));
        const orgProjectsEnabledPromise = source.user
          ? isCanopyOrgProjectsEnabledForApiUser(source.user)
          : Promise.resolve(false);
        const policyOwnerPromise = Promise.all([
          ownerPromise,
          orgProjectsEnabledPromise,
        ]).then(([resolution, enabled]) =>
          source.user
            ? resolvePolicyOwner(
                source.user,
                resolution.status === 'verified' ? resolution.owner : undefined,
                enabled,
              )
            : undefined,
        );
        const [funded, blocked, workOwner] = await Promise.all([
          source.resolveFunding
            ? source.resolveFunding(ownerPromise)
            : {
                funded: true as const,
                fundingOrganizationId: source.fundingOrganizationId,
              },
          source.resolveFunding
            ? policyOwnerPromise.then((owner) =>
                isModelBlockedForUser(source.userId, modelId, owner),
              )
            : false,
          ownerPromise,
        ]);
        forwardingSignal.throwIfAborted();
        // A refused owner wins over funding: the request is not this
        // principal's to bill at all (CAN-3462).
        if (workOwner?.status === 'refused') {
          return workOwnerRefusedResponse(workOwner, requestId);
        }
        source.workOwner = workOwner;
        if (!funded.funded || blocked) {
          if (!funded.funded) {
            logger.warn('ai_credits_funding_refused', {
              requestId,
              userId: source.userId,
              reason: funded.reason,
              workOwner,
            });
          }
          return !funded.funded
            ? noBillingSourceResponse({ reason: funded.reason })
            : withCorrelation(
                Response.json(
                  {
                    error: 'This model is blocked by your organization policy.',
                    code: 'model_policy_blocked',
                  },
                  { status: 403 },
                ),
                requestId,
              );
        }
        source.fundingOrganizationId = funded.fundingOrganizationId;
      }
      forwardingSignal.throwIfAborted();
      const reservationError = await reserve();
      if (terminal) forwardingSignal.throwIfAborted();
      if (reservationError) return reservationError;
      // Connection setup overlaps admission, but no generation can start until
      // funding, policy, and the durable session ceiling reservation all pass.
      forwardingSignal.throwIfAborted();
      bodyAdmitted = true;
      releaseBody(true);
      return null;
    } finally {
      clearAdmissionTimer();
      // A reservation may commit after the route returns. This continuation
      // owns its compensating transaction; the gate can never reopen.
      if (terminal) await cancelUnsentAdmission();
    }
  };
  let upstreamResponse: Response;
  let upstream: Promise<UpstreamResult> | undefined;
  let onTermination = (): void => {};
  try {
    const preFetch = finishProxyPreFetch();
    const remainingMs =
      AI_CREDITS_UPSTREAM_HEADERS_TIMEOUT_MS - preFetch.preFetchMs;
    if (remainingMs <= 0) headersAbort.abort(headersTimeout);
    terminationSignal.throwIfAborted();
    const terminated = new Promise<never>((_resolve, reject) => {
      onTermination = (): void => {
        terminal = true;
        releaseBody(false);
        releaseSlot();
        reject(terminationSignal.reason);
      };
      terminationSignal.addEventListener('abort', onTermination, {
        once: true,
      });
    });
    void terminated.catch(() => {});
    headersTimer = setTimeout(() => {
      headersAbort.abort(headersTimeout);
    }, remainingMs);
    // Early upstream headers can precede body admission. Keep that wait bounded
    // independently, without extending the headers timer into a healthy stream.
    admissionTimer = setTimeout(() => {
      headersAbort.abort(headersTimeout);
    }, remainingMs);
    // From fetch onward delivery may be ambiguous; only the closed body gate
    // or the existing connection-failure allowlist can prove it was not sent.
    options.deliveryMarker.transmitted = true;
    logger.info('llm_proxy_pre_fetch', {
      requestId,
      ...preFetch,
      bodyScanMode: parsed.bodyScanMode,
      ...attribution,
    });
    upstream = fetch(upstreamUrl, upstreamInit).then(
      (response) => {
        clearHeadersTimer();
        return { response };
      },
      (error: unknown) => {
        clearHeadersTimer();
        return { error };
      },
    );
    const upstreamFailure = upstream.then((result): Promise<never> => {
      if ('error' in result) return Promise.reject(result.error);
      return new Promise(() => {});
    });
    const refusal = await Promise.race([admit(), terminated, upstreamFailure]);
    if (refusal) {
      terminal = true;
      upstreamAbort.abort();
      releaseBody(false);
      releaseSlot();
      void discardUpstream(upstream);
      return refusal;
    }
    const result = await Promise.race([upstream, terminated]);
    if ('error' in result) throw result.error;
    upstreamResponse = result.response;
  } catch (error) {
    terminal = true;
    clearHeadersTimer();
    releaseSlot();
    const timedOut = error === headersTimeout;
    if (timedOut) {
      logger.warn('AI Credits gateway headers deadline exceeded', {
        requestId,
        usageRequestId,
        delivery:
          bodyAdmitted && options.deliveryMarker.transmitted
            ? AI_CREDITS_GATEWAY_DELIVERY.ambiguous
            : AI_CREDITS_GATEWAY_DELIVERY.notSent,
      });
    }

    if (!bodyAdmitted) {
      // The admission gate never released a byte, so no model request
      // could complete. Preserve the route's recoverable pre-admission error.
      options.deliveryMarker.transmitted = false;
      upstreamAbort.abort();
      releaseBody(false);
      if (upstream) void discardUpstream(upstream);
      // Deadline delivery cannot wait for a database cancellation. Both this
      // path and late admission share the same observed, idempotent cleanup.
      if (timedOut) void cancelUnsentAdmission();
      else await cancelUnsentAdmission();
      if (timedOut) return headersTimeoutResponse(requestId, false);
      throw error;
    }
    if (timedOut) {
      if (upstream) void discardUpstream(upstream);
      return headersTimeoutResponse(
        requestId,
        options.deliveryMarker.transmitted,
      );
    }
    if (isDuplicateRoutingFieldError(error)) {
      // The guarded body cut the request off at a duplicate routing key in the
      // tail, so no generation can exist for the reservation to settle against.
      await cancelNeverDeliveredAdmission(
        source,
        admissionCredits,
        usageRequestId,
        requestId,
      );
      logger.warn('Gateway request rejected for a duplicate routing field', {
        requestId,
      });
      return withCorrelation(
        Response.json(
          { error: 'Duplicate LLM routing field' },
          { status: 400 },
        ),
        requestId,
      );
    }
    const delivery = classifyGatewayDelivery(error);
    if (delivery === AI_CREDITS_GATEWAY_DELIVERY.notSent) {
      await cancelNeverDeliveredAdmission(
        source,
        admissionCredits,
        usageRequestId,
        requestId,
      );
    }
    logger.error('Gateway request failed before response', {
      requestId,
      delivery,
      error,
    });
    // Return a correlated 502 rather than rethrowing. `v1Route` is pass-through,
    // so a thrown error becomes a Next-generated response that carries no
    // `x-canopy-request-id` — leaving the one failure mode this correlation work
    // exists for (the gateway being unreachable) impossible to join from a
    // desktop diagnostic back to this log line.
    //
    // The delivery header is what keeps that 502 from becoming a double-charge:
    // the desktop proxy retries this billed, non-idempotent POST on status
    // alone, so it needs to know whether the request could already have reached
    // the gateway. See `AI_CREDITS_GATEWAY_DELIVERY`.
    return withCorrelation(
      new Response(
        proxyFailureBody({
          code:
            delivery === AI_CREDITS_GATEWAY_DELIVERY.notSent
              ? 'upstream_unavailable'
              : 'proxy_internal_error',
          message: 'AI Credits gateway is unreachable.',
          correlationId: requestId,
        }),
        {
          status: 502,
          headers: {
            'content-type': 'application/json',
            [AI_CREDITS_GATEWAY_DELIVERY.header]: delivery,
          },
        },
      ),
      requestId,
    );
  } finally {
    clearHeadersTimer();
    clearAdmissionTimer();
    terminationSignal.removeEventListener('abort', onTermination);
  }

  // Header cloning runs while the slot is still held, so it belongs inside the
  // release guard too: `new Headers(upstreamResponse.headers)` throws on a
  // malformed upstream header, and an escape here would 503-guard the account
  // for the life of the replica.
  let responseHeaders: Headers;
  try {
    responseHeaders = new Headers(upstreamResponse.headers);
    responseHeaders.delete('content-length');
    responseHeaders.set('cache-control', 'no-cache, no-transform');
    // Node fetch decodes supported encoding chains but retains their headers.
    const encodings = responseHeaders
      .get('content-encoding')
      ?.toLowerCase()
      .split(',')
      .map((value) => value.trim());
    if (
      upstreamResponse.body &&
      encodings?.every(
        (encoding) =>
          ['gzip', 'x-gzip', 'deflate', 'br'].includes(encoding) ||
          (encoding === 'zstd' && 'createZstdDecompress' in zlib),
      )
    ) {
      responseHeaders.delete('content-encoding');
    }
    // The contract is that this header means "synthesized by THIS hop", so its
    // absence tells the desktop the status came from the gateway. Relaying an
    // upstream-set value would let a gateway or intermediary silently disable
    // the desktop's retry — enforce the invariant rather than assume it, the
    // same way `withCorrelation` overwrites the correlation id.
    responseHeaders.delete(AI_CREDITS_GATEWAY_DELIVERY.header);
  } catch (error) {
    releaseSlot();
    // Transmission already happened. Keep its UNPRICED receipt and ceiling
    // reservation until authoritative reconciliation establishes the cost.
    throw error;
  }

  if (!upstreamResponse.ok || !upstreamResponse.body) {
    releaseSlot();
    if (upstreamResponse.ok && !upstreamResponse.body && !source.session) {
      await removePendingDebitReceipt(source, usageRequestId, requestId);
    }
    // Status alone is not evidence of zero usage. Inspect only a bounded copy,
    // independently of client delivery. Definitive validation/auth/rate rejections
    // cancel atomically; ambiguous failures and empty successes keep their
    // receipt and hold. The sweep prices a receipt that carries a generation ID
    // and writes off one that does not. Neither outcome frees the hold.
    const session = source.session;
    const reservation = admissionCredits;
    // One line per non-OK response whose admission receipt stays unpriced, for
    // session and non-session requests alike. Status, error type, and code
    // only: the body and its message can quote request content.
    const logRetainedRejection = (
      detail:
        | { body: 'empty' | 'non-json' | 'unreadable' }
        | {
            body: 'parsed';
            errorType?: string;
            errorCode?: string;
            hasGenerationId: boolean;
          },
    ): void => {
      logger.warn('Gateway rejection retained as unpriced receipt', {
        requestId,
        usageRequestId,
        status: upstreamResponse.status,
        hasGenerationId: false,
        ...detail,
      });
    };
    if (
      !upstreamResponse.ok &&
      upstreamResponse.body &&
      reservation &&
      upstreamResponse.headers.get('content-type')?.includes('application/json')
    ) {
      try {
        void readGatewayErrorPayload(upstreamResponse.clone())
          .then(async (payload) => {
            if (payload === undefined) {
              logRetainedRejection({ body: 'unreadable' });
              return;
            }
            if (
              isDefinitiveGatewayRejection(upstreamResponse.status, payload)
            ) {
              await cancelNeverDeliveredAdmission(
                source,
                reservation,
                usageRequestId,
                requestId,
              );
              return;
            }
            const errorCost = new GatewayCostExtractor(wireApi);
            errorCost.observe(payload);
            const cost = errorCost.result;
            const gatewayCostUsd = readGatewayCostUsdFromCompletion(payload);
            if (gatewayCostUsd === undefined || gatewayCostUsd < 0) {
              // Before the write below, so its failure cannot lose the line.
              logRetainedRejection({
                body: 'parsed',
                ...readGatewayErrorIdentity(payload),
                hasGenerationId: Boolean(cost.gatewayGenerationId),
              });
              if (cost.gatewayGenerationId) {
                await recordPendingSessionGeneration(usageRequestId, {
                  ...admissionReceiptMetadata(
                    wireApi,
                    modelId,
                    attribution,
                    source,
                  ),
                  gatewayCredentialRef: GATEWAY_RECOVERY_CREDENTIAL_REF,
                  gatewayGenerationId: cost.gatewayGenerationId,
                });
              }
              return;
            }
            const details = capturedDebitDetails(
              { ...cost, gatewayCostUsd },
              wireApi,
              attribution,
              source,
            );
            // Authoritative error-response cost is recoverable by the normal ledger
            // sweep, including zero. Keep the historical debtor and usage id.
            await updatePendingSessionDebitReceipt({
              usageRequestId,
              userId: source.userId,
              apiKeyId: session?.apiKeyId ?? null,
              coreSessionId: session?.coreSessionId ?? null,
              ...details,
              sessionSpendCredits: session
                ? details.amountCredits.minus(reservation)
                : new Prisma.Decimal(0),
            });
          })
          .catch((error) => {
            logger.error('Failed to reconcile gateway rejection receipt', {
              requestId,
              usageRequestId,
              error,
            });
          });
      } catch (error) {
        logger.error('Failed to inspect gateway rejection response', {
          requestId,
          usageRequestId,
          error,
        });
      }
    } else if (!upstreamResponse.ok && reservation) {
      logRetainedRejection({
        body: upstreamResponse.body ? 'non-json' : 'empty',
      });
    }
    const relayed = new Response(upstreamResponse.body, {
      status: upstreamResponse.status,
      headers: responseHeaders,
    });
    if (inlineToolObserver?.sawInlineToolDefinition()) {
      const reworded = await rewordInlineToolDefinitionRejection(
        relayed,
        responseHeaders,
      );
      if (reworded !== relayed) {
        logger.info('anthropic_inline_tool_rejection_reworded', {
          requestId,
          model: modelId,
        });
      }
      return withCorrelation(reworded, requestId);
    }
    return withCorrelation(relayed, requestId);
  }

  if (unbilledCountTokens) {
    releaseSlot();
    return withCorrelation(
      new Response(upstreamResponse.body, {
        status: upstreamResponse.status,
        headers: responseHeaders,
      }),
      requestId,
    );
  }

  // `tee()` and the extractor run while the slot is still held and before the
  // cost-capture pipeline arms its `.finally()` release. A throw in this window
  // would 503-guard the account for the life of the process — the same leak the
  // pre-fetch guard above closes, on the far side of the fetch.
  let clientStream: ReadableStream<Uint8Array>;
  let captureStream: ReadableStream<Uint8Array>;
  let extractor: GatewayCostExtractor;
  try {
    extractor = new GatewayCostExtractor(wireApi);
    [clientStream, captureStream] = upstreamResponse.body.tee();
  } catch (error) {
    releaseSlot();
    // Transmission already happened. Keep its UNPRICED receipt and ceiling
    // reservation until authoritative reconciliation establishes the cost.
    throw error;
  }

  // Capture + debit runs independently of the client passthrough.
  void captureCostFromStream(
    captureStream,
    extractor,
    async (gatewayGenerationId) => {
      await recordPendingSessionGeneration(usageRequestId, {
        ...admissionReceiptMetadata(wireApi, modelId, attribution, source),
        gatewayCredentialRef: GATEWAY_RECOVERY_CREDENTIAL_REF,
        gatewayGenerationId,
      });
    },
  )
    .then(() =>
      debitCapturedCost(
        source,
        extractor.result,
        wireApi,
        usageRequestId,
        attribution,
        requestId,
        modelId,
        reservedCredits,
      ),
    )
    .catch((error) =>
      handleCostCaptureFailure(
        source,
        extractor,
        wireApi,
        usageRequestId,
        attribution,
        requestId,
        modelId,
        reservedCredits,
        error,
        // The signal is the direct evidence of a disconnect; the name covers
        // the case where the error arrives before the signal reports it.
        //
        // The signal test classifies by co-occurrence, not cause: this catch
        // also receives anything the debit step above throws, so an unrelated
        // failure on a request whose client has already gone logs at warn
        // too. That is accepted. The error itself is in the line's fields, and
        // the receipt is reconciled the same way at either level.
        request.signal.aborted || isClientAbortError(error),
      ),
    )
    .finally(() => {
      releaseSlot();
    });

  // Cost capture reads the untouched branch; only the client sees cleaned
  // function-call arguments.
  const strictTransform = bufferedRequest?.strictTools
    ? strictResponsesTransform(responseHeaders, bufferedRequest.strictTools)
    : null;
  return withCorrelation(
    new Response(
      strictTransform
        ? clientStream.pipeThrough(strictTransform)
        : clientStream,
      {
        status: upstreamResponse.status,
        headers: responseHeaders,
      },
    ),
    requestId,
  );
}
