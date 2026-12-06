// ---------------------------------------------------------------------------
// Ending a Slack account link (CAN-7606). One place for the three ways a link
// ends, each inside the caller's transaction so the link and its "Slack"
// connection always change together:
// - `unlinked`: Disconnect in the Slack section (`account.slack.link.remove`);
// - `superseded`: a new link took its Slack user or its account+workspace;
// - `connection_removed`: Remove on External agents.
// ---------------------------------------------------------------------------

import { revokeConnectionInTx } from '@/lib/oauth-server/connections';
import type { OAuthDb } from '@/lib/oauth-server/contract';
import { Prisma } from '../../../../generated/client';
import { mirrorLinks } from '../channel-tables/mirror-sql';

export type SlackLinkUnlinkReason =
  | 'unlinked'
  | 'superseded'
  | 'connection_removed';

/**
 * Marks the active link unlinked and revokes its connection. With
 * `revokeConnection: false` (the caller is already revoking it, as External
 * agents' Remove does) only the link changes. A link that is already
 * unlinked is left as is. Returns whether an active link was ended.
 */
export async function unlinkSlackLinkInTx(
  tx: OAuthDb,
  input: {
    readonly linkId: number;
    readonly reason: SlackLinkUnlinkReason;
    readonly now: Date;
    readonly revokeConnection?: boolean;
  },
): Promise<boolean> {
  const link = await tx.slackAccountLink.findUnique({
    where: { id: input.linkId },
    select: {
      userId: true,
      unlinkedAt: true,
      agentConnection: { select: { externalId: true, userId: true } },
    },
  });
  if (!link || link.unlinkedAt !== null) return false;
  // Lock the connection row before the link row, the order External agents'
  // Remove takes, so the two removal paths can't deadlock each other.
  if (input.revokeConnection !== false) {
    const revoked = await revokeConnectionInTx(tx, {
      connectionExternalId: link.agentConnection.externalId,
      ownerUserId: link.agentConnection.userId,
      now: input.now,
    });
    if (!revoked.ok) {
      throw new Error(`Slack link connection revoke failed: ${revoked.error}`);
    }
  }
  const ended = await tx.slackAccountLink.updateMany({
    where: { id: input.linkId, unlinkedAt: null },
    data: { unlinkedAt: input.now, unlinkReason: input.reason },
  });
  // Its copy on the channel tables ends with it (CAN-9008).
  await mirrorLinks(tx, 'slack', Prisma.sql`s."id" = ${input.linkId}`);
  return ended.count === 1;
}

/** Ends the active link that owns `agentConnectionId`, if there is one. */
export async function unlinkSlackLinkForConnectionInTx(
  tx: OAuthDb,
  input: {
    readonly agentConnectionId: number;
    readonly reason: SlackLinkUnlinkReason;
    readonly now: Date;
    readonly revokeConnection?: boolean;
  },
): Promise<boolean> {
  const link = await tx.slackAccountLink.findUnique({
    where: { agentConnectionId: input.agentConnectionId },
    select: { id: true },
  });
  if (!link) return false;
  return unlinkSlackLinkInTx(tx, {
    linkId: link.id,
    reason: input.reason,
    now: input.now,
    revokeConnection: input.revokeConnection,
  });
}
