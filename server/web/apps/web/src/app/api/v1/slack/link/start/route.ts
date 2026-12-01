import { v1Route } from '@/lib/observability/api-route';
import {
  readBoundedRequestText,
  RequestBodyTooLargeError,
} from '@/lib/read-bounded-request-text';
import {
  getCurrentBrowserSessionRowId,
  getCurrentSessionUser,
} from '@/lib/session-user';
import {
  resolveSlackLinkRouting,
  startSlackLinkForRequest,
} from '@/lib/slack/link/http';
import {
  parseSlackLinkStartBody,
  serializeSlackLinkStateCookie,
  type SlackLinkStartRefusal,
} from '@/lib/slack/link/start';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

const MAX_BODY_BYTES = 1024;

const NO_STORE = { 'cache-control': 'no-store' } as const;

const REFUSAL_STATUS: Record<SlackLinkStartRefusal, number> = {
  unavailable: 403,
  intent_invalid: 409,
  computer_not_paired: 409,
  too_many_attempts: 429,
};

function errorJson(status: number, code: string, extra: object = {}): Response {
  return Response.json(
    { error: code, code, ...extra },
    { status, headers: NO_STORE },
  );
}

/**
 * Starts Sign in with Slack (CAN-7606). Body `{ remoteId }` or `{ intent }`,
 * exactly one. The session decides the account; the server derives where
 * Slack returns and the frontend to come back to (the same origin and host
 * decision as GitHub for cloud's Connect). In a split deployment the browser
 * calls this on the backend host with credentials, so the host-only state
 * cookie lands where the callback runs.
 *
 * 200 `{ authorizeUrl, remoteId }` with the state cookie; 400
 * `invalid_request`; 401 signed out; 403 `origin_not_allowed` or
 * `unavailable`; 409 `intent_invalid` or `computer_not_paired` (with the
 * intent's `remoteId` when it named one); 429 `too_many_attempts`.
 */
export const POST = v1Route(
  'slack/link/start',
  async (request: Request): Promise<Response> => {
    const auth = await getCurrentSessionUser(request);
    if (!auth.ok) return auth.response;
    const routing = await resolveSlackLinkRouting(request);
    if (!routing.ok) {
      return routing.reason === 'origin-not-allowed'
        ? errorJson(403, 'origin_not_allowed')
        : errorJson(400, 'invalid_request');
    }
    let raw: string;
    try {
      raw = await readBoundedRequestText(request, MAX_BODY_BYTES);
    } catch (error) {
      if (error instanceof RequestBodyTooLargeError) {
        return errorJson(413, 'payload_too_large');
      }
      throw error;
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      return errorJson(400, 'invalid_request');
    }
    const body = parseSlackLinkStartBody(parsed);
    if (!body) return errorJson(400, 'invalid_request');
    const sessionId = await getCurrentBrowserSessionRowId(
      request,
      auth.user.id,
    );
    if (sessionId === null) return errorJson(401, 'unauthorized');

    const result = await startSlackLinkForRequest(request, {
      user: auth.user,
      sessionId: String(sessionId),
      body,
      routing: routing.routing,
    });
    if (!result.ok) {
      return errorJson(
        REFUSAL_STATUS[result.reason],
        result.reason,
        result.remoteId === undefined ? {} : { remoteId: result.remoteId },
      );
    }
    const headers = new Headers(NO_STORE);
    headers.append('set-cookie', serializeSlackLinkStateCookie(result.cookie));
    return Response.json(
      { authorizeUrl: result.authorizeUrl, remoteId: result.remoteId },
      { status: 200, headers },
    );
  },
);
