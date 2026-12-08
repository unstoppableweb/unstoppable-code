// ---------------------------------------------------------------------------
// Moving a Slack account link to another computer: `account.slack.link.move`.
//
// The Slack user stays proven by the link's Sign in with Slack, and both
// computers are the account's own, so a move needs no new Slack sign-in. It
// changes only which of the person's computers a mention runs on. In one
// transaction, in the lock order unlink uses (connection row, then link
// row), it:
// - locks the link's "Slack" connection and replaces its policy with the
//   one linking builds for the new computer (the policy's one connected
//   host is what the resolver re-checks), which records POLICY_CHANGED;
// - points the link at the new computer, only while it is still active.
// A link superseded or disconnected meanwhile has a revoked connection, so
// the policy replace refuses and nothing changes. A paused link stays where
// it is: Resume it on External agents first.
// ---------------------------------------------------------------------------

import 'server-only';
import type { AccountSlackLinkMoveResult } from '@canopy/protocol/settings/account-slack-link';
import { MCP_POLICY_CATALOG } from '@/lib/mcp-server/catalog';
import { lockAndLoadAgentConnection } from '@/lib/oauth-server/connection-lock';
import {
  OrganizationInclusionRefusal,
  replaceConnectionPolicy,
} from '@/lib/oauth-server/connections';
import type { OAuthDb, PolicyToolCatalog } from '@/lib/oauth-server/contract';
import { loggerFor } from '@/lib/logger';
import { AgentConnectionStatus } from '../../../../generated/client';
import {
  findActiveChannelSlackLink,
  moveChannelSlackLinkInTx,
} from '../channel-tables/links';
import { retrySlackWrite } from '../channel-tables/write';
import { buildSlackConnectionPolicy } from './connection-policy';
import {
  LINK_TRANSACTION,
  SLACK_LINK_HOST_READS,
  type SlackLinkStore,
} from './link-store';

const log = loggerFor('slack/link/move');

/** Ends without a write: the transaction rolls back. */
class MoveRefused extends Error {
  constructor(
    readonly reason: 'not_found' | 'failed',
    readonly detail: 'paused' | 'policy_refused' | null = null,
  ) {
    super(`Slack link move refused: ${reason}`);
    this.name = 'MoveRefused';
  }
}

export type SlackLinkMoveOutcome =
  | AccountSlackLinkMoveResult
  | { readonly ok: false; readonly reason: 'not_found' };

export interface SlackLinkMoveDeps {
  readonly store: Pick<SlackLinkStore, 'findComputer'>;
  readonly transaction: <T>(fn: (tx: OAuthDb) => Promise<T>) => Promise<T>;
  readonly catalog: PolicyToolCatalog;
  readonly now?: () => Date;
}

async function prismaTransaction<T>(
  fn: (tx: OAuthDb) => Promise<T>,
): Promise<T> {
  const { prisma } = await import('@/lib/prisma');
  return retrySlackWrite(() => prisma.$transaction(fn, LINK_TRANSACTION));
}

function defaultDeps(): SlackLinkMoveDeps {
  return {
    store: SLACK_LINK_HOST_READS,
    transaction: prismaTransaction,
    catalog: MCP_POLICY_CATALOG,
  };
}

/**
 * Points the caller's active link at another of their computers paired for
 * agents. `not_found` when the link isn't the caller's active link.
 */
export async function moveAccountSlackLink(
  userId: number,
  linkExternalId: string,
  remoteId: string,
  given?: SlackLinkMoveDeps,
): Promise<SlackLinkMoveOutcome> {
  const deps = given ?? defaultDeps();
  // Read before the transaction. A computer unpaired before the commit
  // leaves a link the resolver refuses as desktop_unpaired at the next
  // mention, which Change computer then fixes.
  const computer = await deps.store.findComputer(userId, { remoteId });
  if (computer === null || !computer.paired)
    return { ok: false, reason: 'computer_not_paired' };
  const policy = buildSlackConnectionPolicy(computer.remoteId, deps.catalog);
  if (policy === null) return { ok: false, reason: 'failed' };
  const now = deps.now?.() ?? new Date();
  try {
    await deps.transaction(async (tx) => {
      const link = await findActiveChannelSlackLink(tx, userId, linkExternalId);
      if (link === null) throw new MoveRefused('not_found');
      const connection = await lockAndLoadAgentConnection(
        tx,
        link.agentConnectionId,
      );
      if (connection === null || connection.userId !== userId)
        throw new MoveRefused('not_found');
      if (connection.status === AgentConnectionStatus.PAUSED)
        throw new MoveRefused('failed', 'paused');
      const replaced = await replaceConnectionPolicy(tx, {
        connection,
        policy,
        catalog: deps.catalog,
        now,
      });
      // failed_precondition: the connection was revoked or expired, so the
      // link was superseded or disconnected since it was read.
      if (!replaced.ok)
        throw replaced.error === 'failed_precondition'
          ? new MoveRefused('not_found')
          : new MoveRefused('failed', 'policy_refused');
      const moved = await moveChannelSlackLinkInTx(
        tx,
        link.id,
        computer.agentRemoteIdentityId,
      );
      if (!moved) throw new MoveRefused('not_found');
    });
  } catch (error) {
    // The Slack policy selects no organization, so staging can't refuse it
    // today; if a later policy did, the move fails rather than answering 500.
    if (error instanceof OrganizationInclusionRefusal) {
      log.warn('slack.link.move_failed', { reason: 'policy_refused' });
      return { ok: false, reason: 'failed' };
    }
    if (!(error instanceof MoveRefused)) throw error;
    if (error.detail !== null)
      log.warn('slack.link.move_failed', { reason: error.detail });
    return { ok: false, reason: error.reason };
  }
  return { ok: true };
}
