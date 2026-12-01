// ---------------------------------------------------------------------------
// Forwarding one verified Slack event delivery to staging (CAN-7905).
//
// The Slack app has one Request URL, which points at production. Production
// forwards the events of the teams in `SLACK_EVENTS_FORWARD_TEAM_IDS` to
// staging unchanged: the exact verified bytes, Slack's signature and
// timestamp, the retry headers, and the `x-canopy-slack-forwarded` marker.
// Staging verifies them with the same signing secret.
//
// One attempt with a short timeout and no retries; Slack's own retry covers a
// failure. Staging's response body is never read, logged or relayed.
//
// A per-pod breaker keeps a staging outage from failing most of production's
// deliveries (Slack turns a subscription off when most deliveries fail):
// after `breakerMs` of failures with no success between them, failures are
// answered `200` instead of passed through. Events are still forwarded while
// the breaker is open, which is how recovery is detected. The state is soft:
// a restart starts back on the closed side.
//
// `forward()` never rejects.
// ---------------------------------------------------------------------------

import 'server-only';
import { loggerFor } from '@/lib/logger';

/** Marks a request production forwarded; controls logging and the loop guard only. */
export const SLACK_FORWARDED_HEADER = 'x-canopy-slack-forwarded';
/** The one attempt's timeout. */
export const SLACK_EVENT_FORWARD_TIMEOUT_MS = 2_000;
/** How long failures run, with no success between them, before the breaker opens. */
export const SLACK_EVENT_FORWARD_BREAKER_MS = 10 * 60_000;

const RETRY_NUM_PATTERN = /^\d{1,2}$/;
const RETRY_REASON_PATTERN = /^[a-z_]{1,32}$/;

export type SlackEventForwardCause = number | 'unreachable' | 'timeout';

export type SlackEventForwardResult =
  | { readonly kind: 'forwarded'; readonly status: number }
  | {
      readonly kind: 'failed';
      readonly cause: SlackEventForwardCause;
      /** Staging's status, when there was one. */
      readonly status?: number;
      /** The breaker's state after this failure was counted. */
      readonly breakerOpen: boolean;
    };

export interface SlackEventForwarder {
  forward(input: {
    readonly url: string;
    readonly body: Uint8Array<ArrayBuffer>;
    /** The incoming request's headers. */
    readonly headers: Headers;
  }): Promise<SlackEventForwardResult>;
}

const log = loggerFor('slack/event-forward');

/** Only these headers go to staging; never cookies or authorization. */
function forwardHeaders(incoming: Headers): Headers {
  const headers = new Headers();
  headers.set(
    'content-type',
    incoming.get('content-type') ?? 'application/json',
  );
  const signature = incoming.get('x-slack-signature');
  if (signature !== null) headers.set('x-slack-signature', signature);
  const timestamp = incoming.get('x-slack-request-timestamp');
  if (timestamp !== null) headers.set('x-slack-request-timestamp', timestamp);
  const retryNum = incoming.get('x-slack-retry-num');
  if (retryNum !== null && RETRY_NUM_PATTERN.test(retryNum)) {
    headers.set('x-slack-retry-num', retryNum);
  }
  const retryReason = incoming.get('x-slack-retry-reason');
  if (retryReason !== null && RETRY_REASON_PATTERN.test(retryReason)) {
    headers.set('x-slack-retry-reason', retryReason);
  }
  headers.set(SLACK_FORWARDED_HEADER, '1');
  return headers;
}

/**
 * `AbortSignal.timeout` rejects with a `DOMException` named `TimeoutError`.
 * Matched by name, not `instanceof`, since it may come from another realm.
 */
function isTimeoutError(error: unknown): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    Reflect.get(error, 'name') === 'TimeoutError'
  );
}

type Attempt =
  | { readonly ok: true; readonly status: number }
  | {
      readonly ok: false;
      readonly cause: SlackEventForwardCause;
      readonly status?: number;
    };

export function createSlackEventForwarder(
  options: {
    readonly fetch?: typeof fetch;
    readonly now?: () => Date;
    readonly timeoutMs?: number;
    readonly breakerMs?: number;
  } = {},
): SlackEventForwarder {
  const timeoutMs = options.timeoutMs ?? SLACK_EVENT_FORWARD_TIMEOUT_MS;
  const breakerMs = options.breakerMs ?? SLACK_EVENT_FORWARD_BREAKER_MS;
  const now = options.now ?? (() => new Date());
  let failingSince: number | null = null;
  let open = false;

  async function attempt(input: {
    readonly url: string;
    readonly body: Uint8Array<ArrayBuffer>;
    readonly headers: Headers;
  }): Promise<Attempt> {
    // Resolved per call so a test (or a later global patch) is honored.
    const fetchImpl = options.fetch ?? fetch;
    let response: Response;
    try {
      response = await fetchImpl(input.url, {
        method: 'POST',
        body: input.body,
        headers: forwardHeaders(input.headers),
        redirect: 'error',
        cache: 'no-store',
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (error) {
      // A synchronous throw lands here too, since it happens inside the
      // awaited call.
      return {
        ok: false,
        cause: isTimeoutError(error) ? 'timeout' : 'unreachable',
      };
    }
    // Never read; released so the connection can be reused.
    try {
      await response.body?.cancel();
    } catch {
      // Nothing to do: the body is discarded either way.
    }
    const status = response.status;
    if (status >= 200 && status < 300) return { ok: true, status };
    if (status >= 400) return { ok: false, cause: status, status };
    // A 3xx that `fetch` returned (no `Location`): not a delivery.
    return { ok: false, cause: 'unreachable', status };
  }

  return {
    async forward(input) {
      const result = await attempt(input);
      const at = now().getTime();
      if (result.ok) {
        failingSince = null;
        if (open) {
          open = false;
          log.info('Slack event forward breaker closed');
        }
        return { kind: 'forwarded', status: result.status };
      }
      if (failingSince === null) failingSince = at;
      if (!open && at - failingSince >= breakerMs) {
        open = true;
        log.warn('Slack event forward breaker opened', {
          failingForMs: at - failingSince,
        });
      }
      return {
        kind: 'failed',
        cause: result.cause,
        ...(result.status === undefined ? {} : { status: result.status }),
        breakerOpen: open,
      };
    },
  };
}
