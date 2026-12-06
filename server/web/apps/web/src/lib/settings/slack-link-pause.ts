// ---------------------------------------------------------------------------
// `account.slack.link.pause` (CAN-9004): Pause and Resume for a Slack link
// from Settings → Connections → Messaging apps.
//
// Pausing a link pauses its own "Slack" connection, the transition External
// agents runs (`pauseConnection` / `resumeConnection`), so the mention
// resolver refuses a paused link's mentions and the link keeps its computer
// and access. Only the caller's own active link changes; the path names the
// link and the body can't. The route accepts Pause while the Slack gate is
// off, like Disconnect, and Resume only with it on. Settings shows no Slack
// rows while the gate is off; the resolver then refuses every mention
// (`not_enabled`), which is what keeps Slack stopped. An agent never calls
// this: an agent never grants its own access (agent-actions allowlist).
// ---------------------------------------------------------------------------

import 'server-only';
import { accountSlackLinkPauseInputSchema } from '@canopy/protocol/settings/account-slack-link';
import { prisma } from '@/lib/prisma';
import {
  pauseConnection,
  resumeConnection,
} from '@/lib/oauth-server/connections';
import { getCurrentSessionUser, jsonError } from '@/lib/session-user';
import { findActiveChannelSlackLink } from '@/lib/slack/channel-tables/links';
import { readSlackTableMode } from '@/lib/slack/channel-tables/mode';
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
      /**
       * `conflict`: the connection changed meanwhile, so a refresh helps.
       * `ended`: it can no longer change state (it expired while paused,
       * say), so only connecting Slack again helps.
       */
      readonly error: 'not_found' | 'conflict' | 'ended';
    };

/**
 * Pauses or resumes the caller's own active Slack link's connection. Asking
 * for the state the connection is already in succeeds with no write.
 */
export async function setAccountSlackLinkPaused(
  userId: number,
  linkExternalId: string,
  paused: boolean,
): Promise<SlackLinkPauseResult> {
  // The link is read from the table set the flag names (CAN-9008); the
  // write is to its connection, which both sets share.
  const link =
    (await readSlackTableMode()) === 'channel'
      ? await findActiveChannelSlackLink(prisma, userId, linkExternalId)
      : await prisma.slackAccountLink.findFirst({
          where: { externalId: linkExternalId, userId, unlinkedAt: null },
          select: {
            agentConnection: {
              select: {
                externalId: true,
                userId: true,
                status: true,
                revision: true,
              },
            },
          },
        });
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

/** `PUT /api/v1/settings/slack-links/{linkId}/paused`. */
export async function handleSlackLinkPause(
  request: Request,
  linkId: string,
): Promise<Response> {
  const auth = await getCurrentSessionUser(request);
  if (!auth.ok) return auth.response;
  if (!UUID_PATTERN.test(linkId)) return jsonError(404, 'Not found');
  const body = await parseJsonBody(request, { maxBytes: 1024 });
  if (!body.ok) return body.response;
  // The path names the link; the body can't.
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
