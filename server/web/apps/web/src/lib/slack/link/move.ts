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
import { AgentConnectionStatus, Prisma } from '../../../../generated/client';
import {
  findActiveChannelSlackLink,
  moveChannelSlackLinkInTx,
} from '../channel-tables/links';
import { mirrorLinks } from '../channel-tables/mirror-sql';
import { readSlackTableMode } from '../channel-tables/mode';
import { buildSlackConnectionPolicy } from './connection-policy';
import {
  LINK_TRANSACTION,
  PRISMA_SLACK_LINK_STORE,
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
  /** The link rows the move reads and writes; `slack_account_links` when absent. */
  readonly links?: SlackLinkMoveRows;
}

/** The two link statements of a move, on one table set (CAN-9008). */
export interface SlackLinkMoveRows {
  findActive(
    tx: OAuthDb,
    userId: number,
    linkExternalId: string,
  ): Promise<{
    readonly id: number;
    readonly agentConnectionId: number;
  } | null>;
  /** Points the active link at the computer; false when it isn't active. */
  move(
    tx: OAuthDb,
    linkId: number,
    agentRemoteIdentityId: number,
  ): Promise<boolean>;
}

const SLACK_LINK_ROWS: SlackLinkMoveRows = {
  findActive: (tx, userId, linkExternalId) =>
    tx.slackAccountLink.findFirst({
      where: { externalId: linkExternalId, userId, unlinkedAt: null },
      select: { id: true, agentConnectionId: true },
    }),
  move: async (tx, linkId, agentRemoteIdentityId) => {
    const moved = await tx.slackAccountLink.updateMany({
      where: { id: linkId, unlinkedAt: null },
      data: { agentRemoteIdentityId },
    });
    return moved.count === 1;
  },
};

const CHANNEL_LINK_ROWS: SlackLinkMoveRows = {
  findActive: (tx, userId, linkExternalId) =>
    findActiveChannelSlackLink(tx, userId, linkExternalId),
  move: moveChannelSlackLinkInTx,
};

async function prismaTransaction<T>(
  fn: (tx: OAuthDb) => Promise<T>,
): Promise<T> {
  const { prisma } = await import('@/lib/prisma');
  return prisma.$transaction(fn, LINK_TRANSACTION);
}

/**
 * The production deps for one move, on the table set the flag names
 * (CAN-9008). On `slack_account_links` the transaction mirrors the moved link
 * before it commits; the channel rows mirror their own writes.
 */
async function defaultDeps(linkExternalId: string): Promise<SlackLinkMoveDeps> {
  if ((await readSlackTableMode()) === 'channel') {
    return {
      store: PRISMA_SLACK_LINK_STORE,
      transaction: prismaTransaction,
      catalog: MCP_POLICY_CATALOG,
      links: CHANNEL_LINK_ROWS,
    };
  }
  return {
    store: PRISMA_SLACK_LINK_STORE,
    transaction: (fn) =>
      prismaTransaction(async (tx) => {
        const result = await fn(tx);
        await mirrorLinks(
          tx,
          'slack',
          Prisma.sql`s."external_id" = ${linkExternalId}::uuid`,
        );
        return result;
      }),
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
  const deps = given ?? (await defaultDeps(linkExternalId));
  const links = deps.links ?? SLACK_LINK_ROWS;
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
      const link = await links.findActive(tx, userId, linkExternalId);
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
      const moved = await links.move(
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
