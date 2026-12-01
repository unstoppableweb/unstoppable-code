import 'server-only';
import {
  SLACK_THREAD_CONTEXT_MAX_BODY_BYTES,
  SLACK_THREAD_CONTEXT_REFUSAL_STATUS,
  type SlackThreadContextRefusal,
} from '@canopy/protocol/slack-thread-context';
import { readBoundedRequestText } from '@/lib/read-bounded-request-text';
import type {
  SlackThreadContextBody,
  SlackThreadContextOutcome,
} from './thread-context';

const NO_STORE = { 'Cache-Control': 'no-store' } as const;

/**
 * The thread-context routes' JSON body, read before the service runs; the
 * service authenticates first, then validates the shape. Too large,
 * unreadable or not JSON reads as `{ ok: false }` (`invalid_request`).
 */
export async function readSlackThreadContextBody(
  request: Request,
): Promise<SlackThreadContextBody> {
  let text: string;
  try {
    text = await readBoundedRequestText(
      request,
      SLACK_THREAD_CONTEXT_MAX_BODY_BYTES,
    );
  } catch {
    return { ok: false };
  }
  try {
    const json: unknown = JSON.parse(text);
    return { ok: true, json };
  } catch {
    return { ok: false };
  }
}

export function slackThreadContextRefusalResponse(
  refusal: SlackThreadContextRefusal,
  retryAfterSeconds?: number,
): Response {
  const headers = new Headers(NO_STORE);
  const retry =
    refusal === 'rate_limited' && retryAfterSeconds !== undefined
      ? Math.max(1, Math.ceil(retryAfterSeconds))
      : undefined;
  if (retry !== undefined) headers.set('Retry-After', String(retry));
  // `code` is what the desktop cloud client reads a refusal from
  // (`serverCode`); `error` alone only reaches its prose message.
  return Response.json(
    {
      error: refusal,
      code: refusal,
      ...(retry === undefined ? {} : { retryAfterSeconds: retry }),
    },
    { status: SLACK_THREAD_CONTEXT_REFUSAL_STATUS[refusal], headers },
  );
}

export function slackThreadContextResponse<T>(
  outcome: SlackThreadContextOutcome<T>,
): Response {
  return outcome.ok
    ? Response.json(outcome.value, { status: 200, headers: NO_STORE })
    : slackThreadContextRefusalResponse(
        outcome.refusal,
        outcome.retryAfterSeconds,
      );
}
