import 'server-only';
import { safeErrorMeta } from '@canopy/backend-logging';
import {
  SlackMessageSendResultSchema,
  type CanopyErrorPayload,
} from '@canopy/protocol/canopy-core';
import { loggerFor } from '@/lib/logger';
import {
  readBoundedRequestText,
  RequestBodyTooLargeError,
} from '@/lib/read-bounded-request-text';
import { resolveWebCoreSession } from '@/lib/web-core/connections';
import { WEB_CORE_ERROR_STATUS } from '@/lib/web-core/error-status';
import { callWebCoreOperation } from '@/lib/web-core/in-process';
import { WebCoreError } from '@/lib/web-core/operations';

const log = loggerFor('slack/agent-post');

const SEND_METHOD = 'core.slack.message.send';
const MAX_BODY_BYTES = 64 * 1024;
const HEADERS = {
  'cache-control': 'no-store',
  'x-content-type-options': 'nosniff',
} as const;

function failure(
  error: CanopyErrorPayload,
  status: number = WEB_CORE_ERROR_STATUS[error.kind],
): Response {
  return Response.json({ error }, { status, headers: HEADERS });
}

function refusal(
  kind: CanopyErrorPayload['kind'],
  message: string,
  status?: number,
): Response {
  return failure({ kind, message, retry: { kind: 'never' } }, status);
}

export async function handleSlackAgentPost(
  request: Request,
): Promise<Response> {
  const contentType = request.headers.get('content-type') ?? '';
  if (!/^application\/json(?:\s*;|$)/i.test(contentType))
    return refusal('invalid_argument', 'Expected JSON.', 415);
  const session = await resolveWebCoreSession(request);
  if (session instanceof Response)
    return session.status === 403
      ? refusal('permission_denied', 'Forbidden.')
      : refusal('unauthenticated', 'Unauthorized.');
  let params: unknown;
  try {
    params = JSON.parse(await readBoundedRequestText(request, MAX_BODY_BYTES));
  } catch (error) {
    return error instanceof RequestBodyTooLargeError
      ? refusal('invalid_argument', 'The request is too large.', 413)
      : refusal('invalid_argument', 'Invalid request.');
  }
  try {
    return Response.json(
      {
        result: await callWebCoreOperation(
          session,
          SEND_METHOD,
          params,
          SlackMessageSendResultSchema,
        ),
      },
      { headers: HEADERS },
    );
  } catch (error) {
    if (error instanceof WebCoreError) return failure(error.payload);
    log.error('slack.agent_post.failed', safeErrorMeta(error));
    return refusal('unavailable', "Slack messages can't be sent right now.");
  }
}
