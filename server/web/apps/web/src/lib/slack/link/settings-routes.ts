import 'server-only';
import {
  accountSlackLinkIntentInputSchema,
  accountSlackLinkMoveInputSchema,
} from '@canopy/protocol/settings/account-slack-link';
import { getCurrentSessionUser, jsonError } from '@/lib/session-user';
import { parseJsonBody } from '@/lib/teams/route-support';
import { moveAccountSlackLink } from './move';
import { slackOffered } from './offered';
import {
  mintAccountSlackLinkIntent,
  readAccountSlackLinks,
  removeAccountSlackLink,
  type SlackLinkWriteResult,
} from './settings';

const NO_STORE = { 'cache-control': 'private, no-store' } as const;
const UUID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export async function handleSlackLinksRead(
  request: Request,
): Promise<Response> {
  const auth = await getCurrentSessionUser(request);
  if (!auth.ok) return auth.response;
  if (!(await slackOffered(auth.user))) return jsonError(404, 'Not found');
  return Response.json(await readAccountSlackLinks(auth.user.id), {
    headers: NO_STORE,
  });
}

function writeResponse(result: SlackLinkWriteResult): Response {
  if (result.ok) return Response.json({ ok: true }, { headers: NO_STORE });
  return result.error === 'not_found'
    ? jsonError(404, 'Not found')
    : jsonError(409, 'This Slack link changed. Refresh and try again.');
}

export async function handleSlackLinkRemove(
  request: Request,
  linkId: string,
): Promise<Response> {
  const auth = await getCurrentSessionUser(request);
  if (!auth.ok) return auth.response;
  if (!UUID_PATTERN.test(linkId)) return jsonError(404, 'Not found');
  return writeResponse(await removeAccountSlackLink(auth.user.id, linkId));
}

export async function handleSlackLinkIntent(
  request: Request,
): Promise<Response> {
  const auth = await getCurrentSessionUser(request);
  if (!auth.ok) return auth.response;
  if (!(await slackOffered(auth.user))) return jsonError(404, 'Not found');
  const body = await parseJsonBody(request, { maxBytes: 1024 });
  if (!body.ok) return body.response;
  const input = accountSlackLinkIntentInputSchema.safeParse(body.body);
  if (!input.success) return jsonError(400, 'Send the computer to connect.');
  return Response.json(
    await mintAccountSlackLinkIntent(auth.user.id, input.data.remoteId),
    { headers: NO_STORE },
  );
}

export async function handleSlackLinkMove(
  request: Request,
  linkId: string,
): Promise<Response> {
  const auth = await getCurrentSessionUser(request);
  if (!auth.ok) return auth.response;
  if (!(await slackOffered(auth.user))) return jsonError(404, 'Not found');
  if (!UUID_PATTERN.test(linkId)) return jsonError(404, 'Not found');
  const body = await parseJsonBody(request, { maxBytes: 1024 });
  if (!body.ok) return body.response;
  const input = accountSlackLinkMoveInputSchema.safeParse({
    ...(typeof body.body === 'object' && body.body !== null ? body.body : {}),
    linkId,
  });
  if (!input.success) return jsonError(400, 'Send the computer to move to.');
  const moved = await moveAccountSlackLink(
    auth.user.id,
    input.data.linkId,
    input.data.remoteId,
  );
  if (!moved.ok && moved.reason === 'not_found')
    return jsonError(404, 'Not found');
  return Response.json(moved, { headers: NO_STORE });
}
