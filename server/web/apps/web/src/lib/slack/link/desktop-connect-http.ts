import 'server-only';
import type { z } from 'zod';
import type { SlackDesktopConnectRefusal } from '@canopy/protocol/slack-link';
import { readBoundedRequestText } from '@/lib/read-bounded-request-text';
import {
  SLACK_DESKTOP_CONNECT_REFUSAL_STATUS,
  type DesktopConnectOutcome,
} from './desktop-connect';

const MAX_BODY_BYTES = 2 * 1024;

const NO_STORE = { 'Cache-Control': 'no-store' } as const;

/** The desktop-connect routes' JSON body, or `invalid_request`. */
export async function readDesktopConnectBody<T>(
  request: Request,
  schema: z.ZodType<T>,
): Promise<DesktopConnectOutcome<T>> {
  let text: string;
  try {
    text = await readBoundedRequestText(request, MAX_BODY_BYTES);
  } catch {
    // Too large (`RequestBodyTooLargeError`) or unreadable.
    return { ok: false, refusal: 'invalid_request' };
  }
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch {
    return { ok: false, refusal: 'invalid_request' };
  }
  const parsed = schema.safeParse(json);
  return parsed.success
    ? { ok: true, value: parsed.data }
    : { ok: false, refusal: 'invalid_request' };
}

export function desktopConnectRefusalResponse(
  refusal: SlackDesktopConnectRefusal,
): Response {
  // `code` is what the desktop cloud client reads a refusal from
  // (`serverCode`); `error` alone only reaches its prose message.
  return Response.json(
    { error: refusal, code: refusal },
    {
      status: SLACK_DESKTOP_CONNECT_REFUSAL_STATUS[refusal],
      headers: NO_STORE,
    },
  );
}

export function desktopConnectResponse<T>(
  outcome: DesktopConnectOutcome<T>,
): Response {
  return outcome.ok
    ? Response.json(outcome.value, { status: 200, headers: NO_STORE })
    : desktopConnectRefusalResponse(outcome.refusal);
}
