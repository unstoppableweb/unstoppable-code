// ---------------------------------------------------------------------------
// Workflow webhook callbacks. Each lifecycle event of a run that named a
// callback URL is delivered as an HTTPS POST of its immutable body, signed
// exactly like the message webhook's callbacks: `webhook-id` (the event ID,
// the same on every retry), `webhook-timestamp` (fresh on every attempt) and
// `webhook-signature` (`v1,` and the base64 HMAC-SHA256 of
// `{id}.{timestamp}.{body}` under the token-derived callback key).
//
// The same protections as the message callbacks apply: the URL was checked
// when the request was accepted, and every delivery resolves it again and
// refuses any non-public address; redirects are never followed; 10 seconds
// per attempt; a 2xx is delivered whatever its body; 3xx and most 4xx give
// up at once; others retry after 30 s, 2 min, 10 min, 1 h and 3 h. Delivery
// is at least once and may arrive out of order: receivers dedupe by
// `eventId` and order by `sequence`. A revoked token, or the feature turned
// off for the account, stops delivery. Retrying a callback never touches the
// run: delivery state lives only on the event row.
// ---------------------------------------------------------------------------

import 'server-only';
import {
  WEBHOOK_CALLBACK_MAX_ATTEMPTS,
  WEBHOOK_CALLBACK_TIMEOUT_MS,
  webhookCallbackRetryDelayMs,
} from '@/lib/messaging-channels/webhook/callbacks';
import {
  fetchPublicHttpsStream,
  PublicHttpsFetchError,
  type PublicHttpsFetchDependencies,
} from '@/lib/plugin-marketplaces/public-https-fetch';
import { readWebhookCallbackKey } from '@/lib/messaging-channels/webhook/tokens';
import { signWebhookCallback } from '@/lib/messaging-channels/webhook/token-secrets';
import { flagUserOfToken } from './gate';
import type { WorkflowWebhookDeps } from './deps';
import type { ClaimedEvent } from './store';

export const WORKFLOW_WEBHOOK_CALLBACK_BATCH = 10;
const CALLBACK_LEASE_MS = 60_000;
const RETRYABLE_CLIENT_ERRORS = new Set([
  'http_408',
  'http_409',
  'http_425',
  'http_429',
]);

export type WorkflowCallbackOutcome =
  | 'delivered'
  | 'retry'
  | 'failed'
  | 'skipped'
  | 'superseded';

/** Sends one signed request; the golden injects a fake. */
export type CallbackSender = (input: {
  readonly url: string;
  readonly headers: Record<string, string>;
  readonly body: string;
  readonly signal: AbortSignal;
}) => Promise<{ readonly status: number }>;

/** The production sender: public HTTPS only, no redirects, body dropped. */
export function publicHttpsCallbackSender(
  network?: PublicHttpsFetchDependencies,
): CallbackSender {
  return async ({ url, headers, body, signal }) => {
    const response = await fetchPublicHttpsStream(
      url,
      { method: 'POST', headers, body },
      { signal, ...(network === undefined ? {} : { dependencies: network }) },
    );
    await response.body?.cancel().catch(() => undefined);
    return { status: response.status };
  };
}

function failureCode(error: unknown, aborted: boolean): string {
  if (aborted) return 'timeout';
  if (error instanceof PublicHttpsFetchError && /public IP/.test(error.message))
    return 'address_not_public';
  return 'request_failed';
}

async function deliverOne(
  claim: ClaimedEvent,
  deps: WorkflowWebhookDeps,
  send: CallbackSender,
): Promise<WorkflowCallbackOutcome> {
  const { store } = deps;
  const loaded = await store.loadEventForDelivery(claim.id);
  if (loaded === null) return 'skipped';
  const { event, request, token } = loaded;
  let stopped: string | null = null;
  if (token === null || token.revokedAt !== null) stopped = 'token_revoked';
  else if (
    token.user.status !== 'ACTIVE' ||
    token.user.isAnonymous ||
    token.user.isServiceAccount
  )
    stopped = 'account_inactive';
  else {
    const flag = await deps.gate.flagState(flagUserOfToken(token));
    if (flag === 'off') stopped = 'not_enabled';
    else if (flag === 'unknown') {
      // A flag lookup that failed isn't "off": try again later, as for a
      // receiver that didn't answer.
      const delay = webhookCallbackRetryDelayMs(claim.attempts);
      const settled = await store.settleEvent(
        claim,
        delay === null
          ? { callbackStatus: 'failed', callbackLastError: 'flag_unavailable' }
          : {
              callbackNextAt: new Date(deps.now().getTime() + delay),
              callbackLastError: 'flag_unavailable',
            },
      );
      if (!settled) return 'superseded';
      return delay === null ? 'failed' : 'retry';
    }
  }
  if (
    token === null ||
    stopped !== null ||
    request.callbackUrl === null ||
    event.body === null
  ) {
    const settled = await store.settleEvent(claim, {
      callbackStatus: 'failed',
      callbackLastError:
        stopped ?? (event.body === null ? 'expired' : 'no_url'),
    });
    return settled ? 'failed' : 'superseded';
  }
  const url = deps.codec.open(
    'callback-url',
    request.externalId,
    request.callbackUrl,
  );
  // The body is the event exactly as written with its transition.
  const body = deps.codec.open('event-body', event.externalId, event.body);
  const timestamp = Math.floor(deps.now().getTime() / 1000);
  const signature = signWebhookCallback(readWebhookCallbackKey(token), {
    id: event.externalId,
    timestamp,
    body,
  });
  const controller = new AbortController();
  const timer = setTimeout(
    () => controller.abort(),
    WEBHOOK_CALLBACK_TIMEOUT_MS,
  );
  let code: string | null = null;
  try {
    const response = await send({
      url,
      headers: {
        'content-type': 'application/json',
        'webhook-id': event.externalId,
        'webhook-timestamp': String(timestamp),
        'webhook-signature': signature,
      },
      body,
      signal: controller.signal,
    });
    if (response.status < 200 || response.status >= 300)
      code = `http_${response.status}`;
  } catch (error) {
    code = failureCode(error, controller.signal.aborted);
  } finally {
    clearTimeout(timer);
  }
  if (code === null) {
    const settled = await store.settleEvent(claim, {
      callbackStatus: 'delivered',
      callbackLastError: null,
    });
    return settled ? 'delivered' : 'superseded';
  }
  const terminal =
    /^http_3\d\d$/.test(code) ||
    (/^http_4\d\d$/.test(code) && !RETRYABLE_CLIENT_ERRORS.has(code));
  const delay = terminal ? null : webhookCallbackRetryDelayMs(claim.attempts);
  const settled = await store.settleEvent(
    claim,
    delay === null
      ? { callbackStatus: 'failed', callbackLastError: code }
      : {
          callbackNextAt: new Date(deps.now().getTime() + delay),
          callbackLastError: code,
        },
  );
  if (!settled) return 'superseded';
  return delay === null ? 'failed' : 'retry';
}

/**
 * One pass: fails deliveries a dead runner left on their last attempt,
 * claims due ones under a lease and delivers each. Never throws for one.
 */
export async function runWorkflowWebhookCallbackPass(
  deps: WorkflowWebhookDeps,
  send: CallbackSender = publicHttpsCallbackSender(),
): Promise<readonly WorkflowCallbackOutcome[]> {
  const now = deps.now();
  await deps.store.failAbandonedEvents(now, WEBHOOK_CALLBACK_MAX_ATTEMPTS);
  const claims = await deps.store.claimDueEvents(
    now,
    new Date(now.getTime() + CALLBACK_LEASE_MS),
    WEBHOOK_CALLBACK_MAX_ATTEMPTS,
    WORKFLOW_WEBHOOK_CALLBACK_BATCH,
  );
  return Promise.all(
    claims.map((claim) =>
      deliverOne(claim, deps, send).catch(async () => {
        const delay = webhookCallbackRetryDelayMs(claim.attempts);
        await deps.store
          .settleEvent(
            claim,
            delay === null
              ? { callbackStatus: 'failed', callbackLastError: 'internal' }
              : {
                  callbackNextAt: new Date(deps.now().getTime() + delay),
                  callbackLastError: 'internal',
                },
          )
          .catch(() => false);
        return delay === null ? ('failed' as const) : ('retry' as const);
      }),
    ),
  );
}
