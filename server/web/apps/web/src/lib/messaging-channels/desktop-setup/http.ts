import 'server-only';
import type { z } from 'zod';
import { readBoundedRequestText } from '@/lib/read-bounded-request-text';
import {
  MESSAGING_DESKTOP_SETUP_REFUSAL_STATUS,
  type DesktopSetupOutcome,
} from './service';

const MAX_BODY_BYTES = 2 * 1024;

const NO_STORE = { 'Cache-Control': 'no-store' } as const;

/** A desktop setup route's JSON body, or `invalid_request`. */
export async function readDesktopSetupBody<T>(
  request: Request,
  schema: z.ZodType<T>,
): Promise<DesktopSetupOutcome<T, 'invalid_request'>> {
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

/**
 * A refusal as `{ error, code }` with its status. `code` is what the desktop
 * cloud client reads a refusal from (`serverCode`); `error` alone only
 * reaches its prose message.
 */
export function desktopSetupRefusalResponse<R extends string>(
  refusal: R,
  status: Readonly<Record<R, number>>,
): Response {
  return Response.json(
    { error: refusal, code: refusal },
    { status: status[refusal], headers: NO_STORE },
  );
}

export function desktopSetupResponse<T, R extends string>(
  outcome: DesktopSetupOutcome<T, R>,
  status: Readonly<Record<R, number>>,
): Response {
  return outcome.ok
    ? Response.json(outcome.value, { status: 200, headers: NO_STORE })
    : desktopSetupRefusalResponse(outcome.refusal, status);
}

/** The messaging desktop setup routes' response. */
export function messagingDesktopSetupResponse<T>(
  outcome: DesktopSetupOutcome<T>,
): Response {
  return desktopSetupResponse(outcome, MESSAGING_DESKTOP_SETUP_REFUSAL_STATUS);
}
