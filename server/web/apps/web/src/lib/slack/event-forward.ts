import 'server-only';
import { loggerFor } from '@/lib/logger';

export const SLACK_FORWARDED_HEADER = 'x-canopy-slack-forwarded';
export const SLACK_EVENT_FORWARD_TIMEOUT_MS = 2_000;
export const SLACK_EVENT_FORWARD_BREAKER_MS = 10 * 60_000;

const RETRY_NUM_PATTERN = /^\d{1,2}$/;
const RETRY_REASON_PATTERN = /^[a-z_]{1,32}$/;

export type SlackEventForwardCause = number | 'unreachable' | 'timeout';

export type SlackEventForwardResult =
  | { readonly kind: 'forwarded'; readonly status: number }
  | {
      readonly kind: 'failed';
      readonly cause: SlackEventForwardCause;
      readonly status?: number;
      readonly breakerOpen: boolean;
    };

export interface SlackEventForwarder {
  forward(input: {
    readonly url: string;
    readonly body: Uint8Array<ArrayBuffer>;
    readonly headers: Headers;
  }): Promise<SlackEventForwardResult>;
}

const log = loggerFor('slack/event-forward');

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
      return {
        ok: false,
        cause: isTimeoutError(error) ? 'timeout' : 'unreachable',
      };
    }
    try {
      await response.body?.cancel();
    } catch {}
    const status = response.status;
    if (status >= 200 && status < 300) return { ok: true, status };
    if (status >= 400) return { ok: false, cause: status, status };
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
