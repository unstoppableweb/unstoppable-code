// Route bodies for `/api/v1/settings/telegram-links/**` (CAN-9005). The read,
// Connect and Change computer are not found unless Telegram is offered to the
// person (its flag is on and this deployment has the bot). Disconnect and
// Pause act only on the caller's own active link and stay available while the
// flag is off, so a person can always stop and end a link; Resume needs it
// on. An agent never calls these: an agent never grants its own access
// (agent-actions allowlist).

import 'server-only';
import {
  accountTelegramLinkMoveInputSchema,
  accountTelegramLinkPauseInputSchema,
  accountTelegramLinkStartInputSchema,
} from '@canopy/protocol/settings/account-telegram-link';
import { getCurrentSessionUser, jsonError } from '@/lib/session-user';
import { parseJsonBody } from '@/lib/teams/route-support';
import {
  moveAccountTelegramLink,
  readAccountTelegramLinks,
  removeAccountTelegramLink,
  setAccountTelegramLinkPaused,
  startAccountTelegramLink,
  telegramOffered,
  type TelegramLinkWriteResult,
} from './settings';

const NO_STORE = { 'cache-control': 'private, no-store' } as const;
const UUID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function bodyObject(body: unknown): object {
  return typeof body === 'object' && body !== null ? body : {};
}

function writeResponse(result: TelegramLinkWriteResult): Response {
  if (result.ok) return Response.json({ ok: true }, { headers: NO_STORE });
  switch (result.error) {
    case 'not_found':
      return jsonError(404, 'Not found');
    case 'ended':
      return jsonError(
        422,
        'This Telegram link has ended. Disconnect it, then connect Telegram again.',
      );
    case 'conflict':
      return jsonError(
        409,
        'This Telegram link changed. Refresh and try again.',
      );
  }
}

/** `account.telegram.link.read`. */
export async function handleTelegramLinksRead(
  request: Request,
): Promise<Response> {
  const auth = await getCurrentSessionUser(request);
  if (!auth.ok) return auth.response;
  if (!(await telegramOffered(auth.user))) return jsonError(404, 'Not found');
  return Response.json(await readAccountTelegramLinks(auth.user.id), {
    headers: NO_STORE,
  });
}

/**
 * `account.telegram.link.start`: Connect Telegram for one of the person's
 * computers. A refusal is a 200 result the dialog shows, not an error.
 */
export async function handleTelegramLinkStart(
  request: Request,
): Promise<Response> {
  const auth = await getCurrentSessionUser(request);
  if (!auth.ok) return auth.response;
  const body = await parseJsonBody(request, { maxBytes: 1024 });
  if (!body.ok) return body.response;
  const input = accountTelegramLinkStartInputSchema.safeParse(body.body);
  if (!input.success) return jsonError(400, 'Send the computer to connect.');
  const started = await startAccountTelegramLink({
    user: auth.user,
    userId: auth.user.id,
    sessionId: null,
    remoteId: input.data.remoteId,
  });
  if ('unavailable' in started) return jsonError(404, 'Not found');
  return Response.json(started, { headers: NO_STORE });
}

/** `account.telegram.link.remove`: Disconnect. */
export async function handleTelegramLinkRemove(
  request: Request,
  linkId: string,
): Promise<Response> {
  const auth = await getCurrentSessionUser(request);
  if (!auth.ok) return auth.response;
  if (!UUID_PATTERN.test(linkId)) return jsonError(404, 'Not found');
  return writeResponse(await removeAccountTelegramLink(auth.user.id, linkId));
}

/** `account.telegram.link.pause`: Pause or Resume. */
export async function handleTelegramLinkPause(
  request: Request,
  linkId: string,
): Promise<Response> {
  const auth = await getCurrentSessionUser(request);
  if (!auth.ok) return auth.response;
  if (!UUID_PATTERN.test(linkId)) return jsonError(404, 'Not found');
  const body = await parseJsonBody(request, { maxBytes: 1024 });
  if (!body.ok) return body.response;
  // The path names the link; the body can't.
  const input = accountTelegramLinkPauseInputSchema.safeParse({
    ...bodyObject(body.body),
    linkId,
  });
  if (!input.success) return jsonError(400, 'Send whether to pause.');
  if (!input.data.paused && !(await telegramOffered(auth.user)))
    return jsonError(404, 'Not found');
  return writeResponse(
    await setAccountTelegramLinkPaused(
      auth.user.id,
      input.data.linkId,
      input.data.paused,
    ),
  );
}

/** `account.telegram.link.move`: Change computer. */
export async function handleTelegramLinkMove(
  request: Request,
  linkId: string,
): Promise<Response> {
  const auth = await getCurrentSessionUser(request);
  if (!auth.ok) return auth.response;
  if (!(await telegramOffered(auth.user))) return jsonError(404, 'Not found');
  if (!UUID_PATTERN.test(linkId)) return jsonError(404, 'Not found');
  const body = await parseJsonBody(request, { maxBytes: 1024 });
  if (!body.ok) return body.response;
  const input = accountTelegramLinkMoveInputSchema.safeParse({
    ...bodyObject(body.body),
    linkId,
  });
  if (!input.success) return jsonError(400, 'Send the computer to move to.');
  const moved = await moveAccountTelegramLink(
    auth.user.id,
    input.data.linkId,
    input.data.remoteId,
  );
  if (!moved.ok && moved.reason === 'not_found')
    return jsonError(404, 'Not found');
  return Response.json(moved, { headers: NO_STORE });
}
