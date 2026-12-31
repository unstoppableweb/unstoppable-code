import 'server-only';
import { accountSlackLinkPauseInputSchema } from '@canopy/protocol/settings/account-slack-link';
import { prisma } from '@/lib/prisma';
import {
  pauseConnection,
  resumeConnection,
} from '@/lib/oauth-server/connections';
import { getCurrentSessionUser, jsonError } from '@/lib/session-user';
import { findActiveChannelSlackLink } from '@/lib/slack/channel-tables/links';
import { slackOffered } from '@/lib/slack/link/offered';
import { parseJsonBody } from '@/lib/teams/route-support';
import { AgentConnectionStatus } from '../../../generated/client';

const NO_STORE = { 'cache-control': 'private, no-store' } as const;
const UUID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export type SlackLinkPauseResult =
  | { readonly ok: true }
  | {
      readonly ok: false;
      readonly error: 'not_found' | 'conflict' | 'ended';
    };

export async function setAccountSlackLinkPaused(
  userId: number,
  linkExternalId: string,
  paused: boolean,
): Promise<SlackLinkPauseResult> {
  const link = await findActiveChannelSlackLink(prisma, userId, linkExternalId);
  if (link === null || link.agentConnection.userId !== userId)
    return { ok: false, error: 'not_found' };
  const connection = link.agentConnection;
  const target = paused
    ? AgentConnectionStatus.PAUSED
    : AgentConnectionStatus.ACTIVE;
  if (connection.status === target) return { ok: true };
  if (
    connection.status !== AgentConnectionStatus.ACTIVE &&
    connection.status !== AgentConnectionStatus.PAUSED
  )
    return { ok: false, error: 'not_found' };
  const transition = paused ? pauseConnection : resumeConnection;
  const result = await transition({
    connectionExternalId: connection.externalId,
    ownerUserId: userId,
    expectedRevision: connection.revision,
    now: new Date(),
  });
  if (result.ok) return { ok: true };
  switch (result.error) {
    case 'not_found':
      return { ok: false, error: 'not_found' };
    case 'failed_precondition':
      return { ok: false, error: 'ended' };
    default:
      return { ok: false, error: 'conflict' };
  }
}

export async function handleSlackLinkPause(
  request: Request,
  linkId: string,
): Promise<Response> {
  const auth = await getCurrentSessionUser(request);
  if (!auth.ok) return auth.response;
  if (!UUID_PATTERN.test(linkId)) return jsonError(404, 'Not found');
  const body = await parseJsonBody(request, { maxBytes: 1024 });
  if (!body.ok) return body.response;
  const input = accountSlackLinkPauseInputSchema.safeParse({
    ...(typeof body.body === 'object' && body.body !== null ? body.body : {}),
    linkId,
  });
  if (!input.success) return jsonError(400, 'Send whether to pause.');
  if (!input.data.paused && !(await slackOffered(auth.user)))
    return jsonError(404, 'Not found');
  const result = await setAccountSlackLinkPaused(
    auth.user.id,
    input.data.linkId,
    input.data.paused,
  );
  if (result.ok) return Response.json({ ok: true }, { headers: NO_STORE });
  switch (result.error) {
    case 'not_found':
      return jsonError(404, 'Not found');
    case 'ended':
      return jsonError(
        422,
        'This Slack link has ended. Disconnect it, then connect Slack again.',
      );
    case 'conflict':
      return jsonError(409, 'This Slack link changed. Refresh and try again.');
  }
}
